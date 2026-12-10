-- Zenalyst Mini MIS schema (PostgreSQL 14+)
-- Layers:
--   1. raw_*       : the CSV rows exactly as received (text), keyed by the source's own ID
--   2. clean tables: parties, invoices, vouchers, bank_lines with proper types
--   3. results     : recon_runs, match_links, exceptions, invoice_status, mis_monthly
-- Re-running the import upserts on the natural keys, so it never creates duplicates.

CREATE TABLE IF NOT EXISTS import_batches (
  id            BIGSERIAL PRIMARY KEY,
  source        TEXT NOT NULL CHECK (source IN ('sap', 'tally', 'bank')),
  file_name     TEXT NOT NULL,
  file_sha256   TEXT NOT NULL,
  row_count     INT  NOT NULL,
  inserted      INT  NOT NULL DEFAULT 0,
  updated       INT  NOT NULL DEFAULT 0,
  unchanged     INT  NOT NULL DEFAULT 0,
  deactivated   INT  NOT NULL DEFAULT 0,
  imported_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Opening balance of the bank account in Tally and at the bank (opening_balances.json).
-- The starting point of the bank reconciliation statement. Upserted on as_of, rewritten only when the file changes.
CREATE TABLE IF NOT EXISTS opening_balances (
  as_of          DATE PRIMARY KEY,
  tally_opening  NUMERIC(16,2) NOT NULL,
  bank_opening   NUMERIC(16,2) NOT NULL,
  file_name      TEXT NOT NULL,
  row_hash       TEXT NOT NULL,
  loaded_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- 1. raw layer ----------
CREATE TABLE IF NOT EXISTS raw_sap_invoices (
  document_no        TEXT PRIMARY KEY,
  posting_date       TEXT,
  document_type      TEXT,
  customer_vendor_id TEXT,
  customer_vendor_name TEXT,
  reference          TEXT,
  net_amount         TEXT,
  gst_amount         TEXT,
  gross_amount       TEXT,
  due_date           TEXT,
  row_hash           TEXT NOT NULL,
  batch_id           BIGINT REFERENCES import_batches(id),
  loaded_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS raw_tally_vouchers (
  voucher_no    TEXT PRIMARY KEY,
  date          TEXT,
  voucher_type  TEXT,
  party_ledger  TEXT,
  narration     TEXT,
  debit         TEXT,
  credit        TEXT,
  row_hash      TEXT NOT NULL,
  batch_id      BIGINT REFERENCES import_batches(id),
  loaded_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS raw_bank_lines (
  txn_id        TEXT PRIMARY KEY,
  txn_date      TEXT,
  value_date    TEXT,
  description   TEXT,
  ref_cheque_no TEXT,
  debit         TEXT,
  credit        TEXT,
  balance       TEXT,
  row_hash      TEXT NOT NULL,
  batch_id      BIGINT REFERENCES import_batches(id),
  loaded_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- 2. clean layer ----------
CREATE TABLE IF NOT EXISTS parties (
  party_code    TEXT PRIMARY KEY,               -- SAP Customer/Vendor ID
  name          TEXT NOT NULL,
  party_type    TEXT NOT NULL CHECK (party_type IN ('customer', 'vendor')),
  tds_rate_bp   INT,                            -- learned TDS rate, basis points (10 = 0.1%)
  ref_prefixes  TEXT[] NOT NULL DEFAULT '{}',   -- bill-number prefixes, e.g. {SBC}
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- How each system spells a party: Tally ledgers and bank-description names.
CREATE TABLE IF NOT EXISTS party_aliases (
  source        TEXT NOT NULL CHECK (source IN ('tally', 'bank')),
  alias         TEXT NOT NULL,
  party_code    TEXT REFERENCES parties(party_code),
  ledger_kind   TEXT NOT NULL,                  -- trade / salary / gst / tax / pf_esi / loan / rent / bank_charges / interest / unknown
  confidence    NUMERIC(4,3) NOT NULL DEFAULT 0,
  PRIMARY KEY (source, alias)
);

CREATE TABLE IF NOT EXISTS invoices (
  document_no    TEXT PRIMARY KEY REFERENCES raw_sap_invoices(document_no),
  document_type  TEXT NOT NULL CHECK (document_type IN ('sales', 'purchase')),
  party_code     TEXT REFERENCES parties(party_code),
  party_name     TEXT,                          -- name as written on this SAP row
  reference      TEXT,
  posting_date   DATE NOT NULL,
  due_date       DATE,
  net_amount     NUMERIC(14,2) NOT NULL,
  gst_amount     NUMERIC(14,2) NOT NULL DEFAULT 0,
  gross_amount   NUMERIC(14,2) NOT NULL,
  source_seq     INT NOT NULL,
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,  -- false when the latest full file no longer contains it
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_invoices_party_type_date ON invoices (party_code, document_type, posting_date);
CREATE INDEX IF NOT EXISTS ix_invoices_posting_date ON invoices (posting_date);
CREATE INDEX IF NOT EXISTS ix_invoices_reference ON invoices (upper(reference));

CREATE TABLE IF NOT EXISTS vouchers (
  voucher_no     TEXT PRIMARY KEY REFERENCES raw_tally_vouchers(voucher_no),
  voucher_date   DATE NOT NULL,
  voucher_type   TEXT NOT NULL,                 -- receipt / payment / journal
  party_ledger   TEXT NOT NULL,
  party_code     TEXT REFERENCES parties(party_code),
  ledger_kind    TEXT,
  narration      TEXT,
  direction      TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  amount         NUMERIC(14,2) NOT NULL CHECK (amount >= 0),
  source_seq     INT NOT NULL,
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_vouchers_date ON vouchers (voucher_date);
CREATE INDEX IF NOT EXISTS ix_vouchers_party_date ON vouchers (party_code, voucher_date);
CREATE INDEX IF NOT EXISTS ix_vouchers_amount ON vouchers (direction, amount);

CREATE TABLE IF NOT EXISTS bank_lines (
  txn_id         TEXT PRIMARY KEY REFERENCES raw_bank_lines(txn_id),
  txn_date       DATE NOT NULL,
  value_date     DATE,
  description    TEXT NOT NULL,
  ref_no         TEXT,
  direction      TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  amount         NUMERIC(14,2) NOT NULL CHECK (amount >= 0),
  balance        NUMERIC(16,2),
  category       TEXT,                          -- party / bank_charges / interest / salary / gst / tax / ...
  counterparty   TEXT,                          -- name parsed from the description
  source_seq     INT NOT NULL,
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_bank_lines_date ON bank_lines (txn_date, source_seq);
CREATE INDEX IF NOT EXISTS ix_bank_lines_amount ON bank_lines (direction, amount);

-- ---------- 3. results ----------
CREATE TABLE IF NOT EXISTS recon_runs (
  id             BIGSERIAL PRIMARY KEY,
  started_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at    TIMESTAMPTZ,
  status         TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  input_dir      TEXT,
  months         TEXT[] NOT NULL DEFAULT '{}',
  pass_stats     JSONB NOT NULL DEFAULT '[]',
  ingest_issues  JSONB NOT NULL DEFAULT '[]',
  error          TEXT
);

-- A link between two records. Sources are polymorphic (sap/tally/bank), so integrity is enforced
-- by CHECKs here and by the engine, not by foreign keys.
CREATE TABLE IF NOT EXISTS match_links (
  id             BIGSERIAL PRIMARY KEY,
  run_id         BIGINT NOT NULL REFERENCES recon_runs(id) ON DELETE CASCADE,
  match_id       TEXT NOT NULL,
  left_source    TEXT NOT NULL CHECK (left_source IN ('sap', 'tally')),
  left_id        TEXT NOT NULL,
  right_source   TEXT NOT NULL CHECK (right_source IN ('tally', 'bank')),
  right_id       TEXT NOT NULL,
  match_type     TEXT NOT NULL CHECK (match_type IN ('exact', 'fuzzy', 'review')),
  confidence     NUMERIC(3,2) NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  reason         TEXT NOT NULL,
  rule           TEXT NOT NULL,                 -- the engine rule that made the link, e.g. ST1_REFERENCE
  allocated_amount NUMERIC(14,2),               -- cash applied to the invoice (SAP links)
  tally_date     DATE,
  other_date     DATE,
  CHECK ((left_source = 'sap' AND right_source = 'tally') OR (left_source = 'tally' AND right_source = 'bank')),
  UNIQUE (run_id, left_source, left_id, right_source, right_id)
);
CREATE INDEX IF NOT EXISTS ix_links_left ON match_links (run_id, left_source, left_id);
CREATE INDEX IF NOT EXISTS ix_links_right ON match_links (run_id, right_source, right_id);
CREATE INDEX IF NOT EXISTS ix_links_match ON match_links (run_id, match_id);

CREATE TABLE IF NOT EXISTS exceptions (
  id             BIGSERIAL PRIMARY KEY,
  run_id         BIGINT NOT NULL REFERENCES recon_runs(id) ON DELETE CASCADE,
  source         TEXT NOT NULL CHECK (source IN ('sap', 'tally', 'bank')),
  record_id      TEXT NOT NULL,
  exception_type TEXT NOT NULL CHECK (exception_type IN ('unmatched', 'duplicate', 'amount_mismatch', 'needs_review')),
  note           TEXT NOT NULL,
  record_date    DATE,
  UNIQUE (run_id, source, record_id)            -- at most one exception per record
);
CREATE INDEX IF NOT EXISTS ix_exceptions_run_date ON exceptions (run_id, record_date);

-- Cash received/paid against each invoice, and the date it became fully settled (null = still open).
CREATE TABLE IF NOT EXISTS invoice_status (
  run_id         BIGINT NOT NULL REFERENCES recon_runs(id) ON DELETE CASCADE,
  document_no    TEXT NOT NULL,
  tds_rate_bp    INT,
  cash_applied   NUMERIC(14,2) NOT NULL DEFAULT 0,
  expected_cash  NUMERIC(14,2),
  settled_on     DATE,
  PRIMARY KEY (run_id, document_no)
);

CREATE TABLE IF NOT EXISTS mis_monthly (
  run_id                  BIGINT NOT NULL REFERENCES recon_runs(id) ON DELETE CASCADE,
  month                   CHAR(7) NOT NULL,     -- "2026-07"
  revenue                 NUMERIC(16,2) NOT NULL,
  expenses                NUMERIC(16,2) NOT NULL,
  net_cash_flow           NUMERIC(16,2) NOT NULL,
  closing_bank_balance    NUMERIC(16,2),
  receivables_outstanding NUMERIC(16,2) NOT NULL,
  payables_outstanding    NUMERIC(16,2) NOT NULL,
  top_5_vendors           JSONB NOT NULL,
  unreconciled_count      INT NOT NULL,
  unreconciled_amount     NUMERIC(16,2) NOT NULL,
  PRIMARY KEY (run_id, month)
);

-- ---------- 4. bonus: rule engine ----------
-- One row per compiled rules file. rules_hash = sha256(prompt version + model + rules text), so the same
-- rules are compiled by the LLM only once; the compiled JSON is what a person reviews and what is applied.
CREATE TABLE IF NOT EXISTS rule_sets (
  id               BIGSERIAL PRIMARY KEY,
  rules_hash       TEXT NOT NULL UNIQUE,
  rules_file       TEXT,
  rules_text       TEXT NOT NULL,
  compiled         JSONB NOT NULL,
  issues           JSONB NOT NULL DEFAULT '[]',
  stats            JSONB,
  model            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_applied_at  TIMESTAMPTZ
);

-- Every record in the standard format (standard_records.csv), keyed on the source record.
-- Every run re-checks all records (it is fast); a row is only rewritten when its result changed
-- (row_hash) or new rules produced it (rule_set_id), so nothing is ever duplicated.
CREATE TABLE IF NOT EXISTS standard_records (
  source        TEXT NOT NULL CHECK (source IN ('sap', 'tally', 'bank')),
  source_id     TEXT NOT NULL,
  txn_date      DATE,
  party_id      TEXT,
  direction     TEXT CHECK (direction IN ('in', 'out')),
  amount        NUMERIC(14,2) NOT NULL,
  category      TEXT,
  reference     TEXT,
  flags         TEXT,
  rule_set_id   BIGINT NOT NULL REFERENCES rule_sets(id),
  row_hash      TEXT NOT NULL,
  rule_trace    JSONB NOT NULL DEFAULT '{}',
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source, source_id)
);
CREATE INDEX IF NOT EXISTS ix_std_category ON standard_records (category);
CREATE INDEX IF NOT EXISTS ix_std_rule_set ON standard_records (rule_set_id);

-- The run the API serves.
CREATE OR REPLACE VIEW latest_run AS
  SELECT * FROM recon_runs WHERE status = 'succeeded' ORDER BY id DESC LIMIT 1;
