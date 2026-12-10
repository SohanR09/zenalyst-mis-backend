# Design note

## Database structure

Three layers, all in PostgreSQL (`src/db/schema.sql`):

1. **Raw** (`raw_sap_invoices`, `raw_tally_vouchers`, `raw_bank_lines`): every CSV row exactly as received, all text, keyed by the source's own ID (Document No / Voucher No / Txn ID), with a row hash and the `import_batches` row that last changed it. Reloading a file upserts on the ID and only rewrites rows whose hash changed, so re-running the import never duplicates and shows what changed.
2. **Clean**: `parties` (the SAP customer/vendor master, learned TDS rate, bill prefixes), `party_aliases` (how Tally spells each party, plus non-trade ledgers such as salary or GST), `invoices`, `vouchers`, `bank_lines`. These hold proper `DATE` and `NUMERIC(14,2)` values, a direction (`in`/`out`) instead of debit/credit columns, CHECK constraints and foreign keys to the raw rows and parties. `is_active` marks records that a later full file no longer contains (kept for audit).
3. **Results**, per `recon_runs` row: `match_links` (one row per link, with `match_id`, type, confidence, reason, the engine **rule** that made it and the cash applied), `exceptions` (`UNIQUE (run_id, source, record_id)` enforces one exception per record), `invoice_status` (cash applied, expected cash after TDS, `settled_on` date) and `mis_monthly`. Writes happen in one transaction, and the API reads the `latest_run` view, so it always shows one complete run. The last N runs are kept, so two runs can be compared.

`opening_balances` (one row per `as_of` date, with a row hash) holds the Tally and bank opening balances from `opening_balances.json`. It is the only table the bank reconciliation adds: the statement itself is worked out from `vouchers`, `bank_lines` and the run's `match_links` when it is asked for (four reads, no per-row queries), so it always matches the latest run.

Links join three tables, so `match_links` stores `(source, id)` pairs and relies on CHECKs (`sap→tally` or `tally→bank` only) instead of foreign keys. The engine reads the clean tables, keeps all state in memory for one run, and writes the results back. That keeps the matching logic testable without a database, and it is what makes the output files and the API agree.

## Indexes and why

| Index | Serves |
| --- | --- |
| `invoices (party_code, document_type, posting_date)` | "Open invoices of this party, posted before the voucher date": the core SAP↔Tally lookup |
| `invoices (posting_date)`, `vouchers (voucher_date)`, `bank_lines (txn_date, source_seq)` | Month filters for MIS, the dashboard and month-end balances (bank order matters for closing balance) |
| `vouchers (direction, amount)`, `bank_lines (direction, amount)` | Exact-amount candidate search, the first Tally↔bank pass |
| `vouchers (party_code, voucher_date)` | Per-party history, part payments, duplicate checks |
| `invoices (upper(reference))` | Reference lookups from narrations |
| `match_links (run_id, left_source, left_id)` / `(run_id, right_source, right_id)` / `(run_id, match_id)` | Tracing a record in either direction, and match groups |
| `exceptions (run_id, record_date)` | Exception list by month |

## Performance safeguards already in place

* **No blocking in the API.** `POST /api/runs` runs the pipeline on a worker thread (`src/workers/`), so CSV parsing and matching never freeze the event loop. Measured on 8× the data: a 3.1s run while 56 other API calls were answered, the slowest in 38ms.
* **No quadratic scans in the engine.** Candidate bank lines and vouchers are looked up through a by-date index (only the days inside the window), TB1's tie check uses maps, and name scores are memoised.
* **Bounded combination search.** "One voucher pays several invoices" is a subset-sum problem. It uses branch-and-bound pruning, only the 80 most recent open invoices of the party, and a step budget per voucher. 8× data: engine time went from 6.3s to 0.75s; on the real data it takes 75ms.
* **No N+1 queries.** Ingest and results use 500-row multi-inserts and set-based updates. The trace endpoint runs a fixed set of queries (one per hop and one per source), whatever the number of links. `/invoices` computes cash once per row with a LATERAL join. The dashboard runs its queries in parallel.

## Serving 50 clients with 10 lakh transactions a month each

That is about 5 crore rows a month in total and 20 lakh+ per client per month. What would change:

* **Tenancy.** Add `client_id` to every table and lead every primary key and index with it (`(client_id, voucher_no)`). Partition the large tables (`raw_*`, `vouchers`, `bank_lines`, `match_links`) by `client_id` (hash or list) and sub-partition by month, so month-end work for one client touches only its own partitions, and old months can be detached and archived. Use row-level security on `client_id`, with a pool per tenant tier. The very largest clients could get their own database.
* **Ingest.** Replace multi-row `INSERT` with `COPY` into an unlogged staging table, then one set-based `INSERT … ON CONFLICT` per batch. Each file is hashed so the same file is never loaded twice. Run imports from a queue (one worker per client) rather than in the API process.
* **Matching.** The engine already works month by month. To scale it: (a) reconcile incrementally, so only new records and still-open items are matched against prior months' open items, instead of reloading everything; (b) push the exact passes (same amount, direction, date window; reference join) into SQL with the indexes above, and keep only the fuzzy residue (typically under 5%) in application code; (c) block candidates by `(client, party, direction)` so combination searches stay small; (d) run clients in parallel workers. Results move from "one run = full copy" to versioned links (`valid_from_run` / `valid_to_run`), so a re-run writes only what changed.
* **Reads.** Precompute `mis_monthly` and exception counts per client and month (as now), and add materialised per-party aging. The dashboard reads only these small tables. Raw-row detail is fetched on demand by primary key.
* **Rules per client.** TDS rates, date windows, ledger classifications and tolerances move from constants into a `client_rules` table (versioned, so every link records the rule version that produced it). This is also where the bonus rule engine's compiled rules would live.
* **Operations.** Neon branching for safe re-runs and back-tests on a copy; `pg_stat_statements` to catch slow queries; one archive job per month for partitions older than the retention period.
