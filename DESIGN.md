# Design note

## Database structure (PostgreSQL, `src/db/schema.sql`)

1. **Raw**: `raw_sap_invoices`, `raw_tally_vouchers`, `raw_bank_lines` hold every CSV row as received, as text, keyed by the source ID, with a row hash and the `import_batches` row that last changed it. Re-importing upserts on the ID and rewrites only changed rows, so it never creates duplicates.
2. **Clean**: `parties`, `party_aliases` (how Tally spells each party), `invoices`, `vouchers`, `bank_lines`, `opening_balances`. Proper `DATE` / `NUMERIC` types, `in`/`out` direction, CHECK constraints, foreign keys, and `is_active` for records a later file no longer contains.
3. **Results**, per `recon_runs` row: `match_links` (one row per link, with the rule that made it), `exceptions` (`UNIQUE (run_id, source, record_id)`: one per record), `invoice_status`, `mis_monthly`. Each run is written in one transaction, and the API reads the `latest_run` view. Links join three tables, so they store `(source, id)` pairs checked by CHECK constraints instead of foreign keys.
4. **Bonus**: `rule_sets` stores each compiled rules file once (unique hash), so the LLM is asked once per file. `standard_records` has one row per source record, with its rule set, `row_hash` and `rule_trace`; it is rewritten only when its result changes. The bank reconciliation is computed from existing tables when requested.

## Indexes and why

| Index | Serves |
| --- | --- |
| `invoices (party_code, document_type, posting_date)` | Open invoices of a party before a voucher date (SAP↔Tally) |
| `vouchers (direction, amount)`, `bank_lines (direction, amount)` | Exact-amount candidates (first Tally↔bank pass) |
| `vouchers (party_code, voucher_date)` | Part payments, duplicate checks |
| `invoices (posting_date)`, `vouchers (voucher_date)`, `bank_lines (txn_date, source_seq)` | Month filters, month-end balances |
| `invoices (upper(reference))` | Reference lookups from narrations |
| `match_links (run_id, left_…)`, `(run_id, right_…)`, `(run_id, match_id)`; `exceptions (run_id, record_date)` | Tracing either way, match groups, exceptions by month |

Runs execute on a worker thread, so the API never blocks. The engine uses date-bucketed lookups and a bounded subset search (8× data: 0.75 s), and the API makes no per-row queries.

## Serving 50 clients × 10 lakh transactions a month

* **Tenancy:** add `client_id` as the first column of every key and index. Partition the large tables by client, then by month, so month-end work touches one client's partitions and old months can be archived. Use row-level security on `client_id`.
* **Ingest:** `COPY` into staging tables, then one set-based upsert. Run imports from a queue with one worker per client, outside the API.
* **Matching:** reconcile incrementally (new records against open items only). Push the exact passes into SQL, and keep only the fuzzy remainder (under 5%) in code. Run clients in parallel. Store links with run validity ranges, so a re-run writes only what changed.
* **Reads:** the dashboard reads precomputed per-client monthly tables (MIS, exception counts, ageing); details are fetched by key.
* **Rules per client:** TDS rates, date windows and tolerances move into a versioned `client_rules` table, next to the compiled `rule_sets`, so every link records the rule version behind it.
* **Operations:** Neon branches for safe re-runs, `pg_stat_statements` for slow queries, and monthly partition archiving.
