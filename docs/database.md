# Database

PostgreSQL. The full definition is `src/db/schema.sql`; it is applied on every start and only ever adds tables, columns and indexes (`CREATE … IF NOT EXISTS`), so deploying never loses data.

## Three layers

| Layer | Tables | Purpose |
| --- | --- | --- |
| **Raw** | `import_batches`, `raw_sap_invoices`, `raw_tally_vouchers`, `raw_bank_lines` | Every CSV row exactly as received, as text, keyed by the source's own ID. Lets any number be traced back to the original row. |
| **Clean** | `parties`, `party_aliases`, `invoices`, `vouchers`, `bank_lines`, `opening_balances` | Typed, validated records the engine reads: real dates, exact amounts, in/out direction, foreign keys. |
| **Results** | `recon_runs`, `match_links`, `exceptions`, `invoice_status`, `mis_monthly` | The output of one reconciliation run. Kept for the last 10 runs, so two runs can be compared. |
| **Bonus** | `rule_sets`, `standard_records` | The rule engine's compiled rules and standard records. |

## Relationships

**From file to clean tables**

```mermaid
erDiagram
  IMPORT_BATCHES ||--o{ RAW_SAP_INVOICES : "last changed"
  IMPORT_BATCHES ||--o{ RAW_TALLY_VOUCHERS : "last changed"
  IMPORT_BATCHES ||--o{ RAW_BANK_LINES : "last changed"
  RAW_SAP_INVOICES ||--o| INVOICES : "cleaned into"
  RAW_TALLY_VOUCHERS ||--o| VOUCHERS : "cleaned into"
  RAW_BANK_LINES ||--o| BANK_LINES : "cleaned into"
  PARTIES ||--o{ INVOICES : "billed on"
  PARTIES ||--o{ VOUCHERS : "paid by"
  PARTIES ||--o{ PARTY_ALIASES : "spelled as"
```

**What a run produces, and the links between records**

```mermaid
erDiagram
  RECON_RUNS ||--o{ MATCH_LINKS : "made"
  RECON_RUNS ||--o{ EXCEPTIONS : "flagged"
  RECON_RUNS ||--o{ INVOICE_STATUS : "settled"
  RECON_RUNS ||--o{ MIS_MONTHLY : "calculated"
  INVOICES }o--o{ VOUCHERS : "SAP-Tally links"
  VOUCHERS }o--o{ BANK_LINES : "Tally-bank links"
  RULE_SETS ||--o{ STANDARD_RECORDS : "produced"
```

### Cardinality, in words

| Relationship | Cardinality | Enforced by |
| --- | --- | --- |
| Raw row → clean row | 1 to 0..1 (a raw row with no usable date has no clean row) | Clean primary key is a foreign key to the raw table |
| Import batch → raw rows | 1 to many | `batch_id` foreign key |
| Party → invoices, vouchers | 1 to many (a voucher can have no known party) | `party_code` foreign key |
| Party → aliases | 1 to many; an alias belongs to at most one party | `PRIMARY KEY (source, alias)` |
| Invoice ↔ voucher | **many to many**: one payment can settle several invoices; one invoice can be paid in parts | `match_links` rows with `left_source = 'sap'` |
| Voucher ↔ bank line | **many to many**: several vouchers in one bank credit; one journal booking a month of charges | `match_links` rows with `left_source = 'tally'` |
| Run → links, exceptions, statuses, MIS | 1 to many; deleting a run deletes its results | `ON DELETE CASCADE` |
| Record → exception (per run) | 0 or 1 | `UNIQUE (run_id, source, record_id)` |
| Rule set → standard records | 1 to many; one standard record per source record | `PRIMARY KEY (source, source_id)` |

`match_links` joins three different tables, so it stores `(source, id)` pairs and is guarded by CHECK constraints (`sap→tally` or `tally→bank` only) instead of foreign keys.

## Tables

### Raw layer

| Table | Key | Notable columns |
| --- | --- | --- |
| `import_batches` | `id` | `source`, `file_name`, `file_sha256`, `row_count`, `inserted`, `updated`, `unchanged`, `deactivated` |
| `raw_sap_invoices` | `document_no` | every CSV column as text, `row_hash`, `batch_id` |
| `raw_tally_vouchers` | `voucher_no` | every CSV column as text, `row_hash`, `batch_id` |
| `raw_bank_lines` | `txn_id` | every CSV column as text, `row_hash`, `batch_id` |

### Clean layer

| Table | Key | Notable columns |
| --- | --- | --- |
| `parties` | `party_code` (SAP ID) | `name`, `party_type` (customer / vendor), `tds_rate_bp` (learned), `ref_prefixes` |
| `party_aliases` | `(source, alias)` | `party_code`, `ledger_kind` (trade, salary, gst…), `confidence` |
| `invoices` | `document_no` | `document_type`, `party_code`, `reference`, `posting_date`, `due_date`, `net_amount`, `gst_amount`, `gross_amount`, `is_active` |
| `vouchers` | `voucher_no` | `voucher_date`, `voucher_type`, `party_ledger`, `party_code`, `narration`, `direction`, `amount`, `is_active` |
| `bank_lines` | `txn_id` | `txn_date`, `description`, `ref_no`, `direction`, `amount`, `balance`, `category`, `counterparty`, `is_active` |
| `opening_balances` | `as_of` | `tally_opening`, `bank_opening`, `row_hash` |

### Results layer

| Table | Key | Notable columns |
| --- | --- | --- |
| `recon_runs` | `id` | `status`, `started_at`, `finished_at`, `months`, `pass_stats`, `ingest_issues` |
| `match_links` | `id`; unique per run and pair | `match_id` (group), `left/right_source`, `left/right_id`, `match_type`, `confidence`, `reason`, `rule`, `allocated_amount` |
| `exceptions` | `id`; unique per run and record | `source`, `record_id`, `exception_type`, `note`, `record_date` |
| `invoice_status` | `(run_id, document_no)` | `tds_rate_bp`, `cash_applied`, `expected_cash`, `settled_on` |
| `mis_monthly` | `(run_id, month)` | the nine MIS figures; `top_5_vendors` as JSON |
| view `latest_run` | — | the newest successful run: what the API serves |

### Bonus

| Table | Key | Notable columns |
| --- | --- | --- |
| `rule_sets` | `id`; `rules_hash` unique | `rules_text`, `compiled` (JSON), `issues`, `stats`, `model`, `last_applied_at` |
| `standard_records` | `(source, source_id)` | `txn_date`, `party_id`, `direction`, `amount`, `category`, `reference`, `flags`, `rule_set_id`, `row_hash`, `rule_trace` |

## Indexes and why

| Index | Used by |
| --- | --- |
| `invoices (party_code, document_type, posting_date)` | Open invoices of a party posted before a voucher date: the core SAP↔Tally lookup |
| `invoices (posting_date)` | Month filters: revenue, expenses, invoice lists |
| `invoices (upper(reference))` | Finding an invoice from a reference written in a narration |
| `vouchers (voucher_date)` | Month filters, book balance at month end |
| `vouchers (party_code, voucher_date)` | A party's payment history: part payments, duplicate checks |
| `vouchers (direction, amount)` | Exact-amount candidates for the first Tally↔bank pass |
| `bank_lines (txn_date, source_seq)` | Month filters and the closing balance (statement order matters) |
| `bank_lines (direction, amount)` | Exact-amount candidates for the first Tally↔bank pass |
| `match_links (run_id, left_source, left_id)` | Tracing a record forwards (invoice → voucher → bank) |
| `match_links (run_id, right_source, right_id)` | Tracing backwards (bank → voucher → invoice) |
| `match_links (run_id, match_id)` | Opening one match group |
| `exceptions (run_id, record_date)` | Exception list for a month |
| `standard_records (category)`, `(rule_set_id)` | Category filter and summary; finding a rule set's records |

Every primary key and unique constraint is also an index: `(run_id, source, record_id)` on exceptions, `(run_id, month)` on MIS, `rules_hash` on rule sets.

## How re-running stays safe

- **Raw rows** are upserted on their source ID and rewritten only when their hash changes.
- **Clean rows** are upserted on the same ID; rows missing from a later full file are marked `is_active = false`, never deleted.
- **A run** is saved in one transaction; the API reads `latest_run`, so it never sees half a run.
- **Standard records** are rewritten only when their result or their rule set changes.
