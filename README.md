# Zenalyst Mini MIS: backend

Loads SAP invoices, Tally vouchers and the bank statement into PostgreSQL, links each invoice to its voucher and bank line, flags what doesn't match, and calculates the monthly MIS figures. A REST API serves the same numbers for the dashboard.

**Stack:** Node.js 18+ (ES modules), Express, PostgreSQL 16 (Docker, named volume), `pg`, `csv-parse`. No build step.

**Accuracy on the July answer key:** links F1 100% (591/591, 0 wrong), exceptions F1 100% (5/5), MIS 9/9 figures exact. Run `npm test` or `npm run evaluate` to check this yourself.

---

## 1. Quick start

```bash
npm install
cp .env.example .env          # DATABASE_URL already points at the Docker Postgres
npm run db:up                 # start PostgreSQL in Docker (data in the volume zenalyst-mis-pgdata)
npm run seed                  # create tables, load data/, reconcile, apply rules, store results
npm start                     # API on http://localhost:4000
```

Then import `postman/Zenalyst_Mini_MIS.postman_collection.json` into Postman and run the collection. It has 33 requests and 50 tests; the July MIS request checks every figure against the answer key.

| Command | What it does |
| --- | --- |
| `npm run db:up` / `npm run db:down` | Starts / stops the PostgreSQL container (`docker compose up -d --wait db`). The data stays in the Docker volume `zenalyst-mis-pgdata`. |
| `npm run db:psql` | Opens `psql` inside the database container. |
| `npm run seed` | Creates the tables if needed, loads `data/` (raw and clean tables), reconciles, saves links, exceptions and MIS, and applies `rules/rules_sample.compiled.json` (`rule_sets`, `standard_records`; no LLM call). Prints the row count of every table. Safe to run again: nothing is duplicated. `--no-rules` skips the rule engine tables. |
| `npm run seed -- --reset` / `npm run seed:reset` | Drops and recreates every table first. |
| `npm run seed -- --input <folder>` | Seeds from another folder. |
| `npm run db:migrate` / `npm run db:reset` | Creates the schema / drops and recreates it. |
| `npm start` / `npm run dev` | Starts the API (dev mode restarts on file changes). |
| `npm test` | Unit tests plus a regression test against the July answer key. |
| `npm run evaluate -- --output output/by_month/2026-07 --key data/answer_key_july --verbose` | Scores an output folder the way the brief does (F1 on links and exceptions, MIS within ₹1). |

## Deploy on EC2 (Ubuntu): Git + Docker + HTTPS

```bash
git clone <this repo> && cd zenalyst-mis-backend
bash deploy/setup-ubuntu.sh                              # once: Docker, swap, frees ports 80/443
bash deploy/deploy.sh --dashboard ../zenalyst-mis-frontend  # every deploy: pull, build, run, HTTPS
bash deploy/deploy.sh --refresh-domain                      # after the Elastic IP changes
```
Only ports 80/443 are used, by Caddy, which installs and renews the Let's Encrypt certificate itself. The API container publishes no port. Full guide: `DEPLOY_EC2.md`.

## 2. The one command

```bash
./run --input <folder with the three CSVs> --output <folder>     # macOS / Linux
run --input <folder> --output <folder>                           # Windows (run.cmd)
```

It installs dependencies on first use, then: reads the CSVs, upserts them into Postgres, has the engine read the clean tables, saves the run, and writes the output files.

* **Without a database:** if `DATABASE_URL` is missing or unreachable, it prints a warning, runs in memory and still writes every output file. `--no-db` does this on purpose. This keeps the "runs first time" points safe on a machine without our `.env`.
* Options: `--month 2026-10` picks the month for the top-level CSVs (default: latest month in the data). `--mode append` keeps records that are missing from this input (default `replace` treats the input as the full history). `--reset` rebuilds the tables.
* Input files are found by name pattern (`*sap*.csv`, `*tally*.csv`, `*bank*.csv`), and column headers are matched by alias, so other file names still work.

**Output folder**

```
output/
  matches.csv, exceptions.csv   the scored month (latest month, i.e. October on the hidden test)
  mis_summary.json              every month, keyed "2026-07", "2026-08", ...
  by_month/2026-07/...          the three files for each month on its own
  all_months/...                every link and exception; links_with_rules.csv adds the rule id and amount applied
  data_quality.json             parsing issues found and links made per pass
  bank_reconciliation.json      bonus: bank reconciliation statement for every month
  bank_reconciliation.csv       bonus: the same for the scored month, as a flat list (also in by_month/)
  standard_records.csv          bonus (with --rules): every record in the standard format
  rules_compiled.json, rules_review.md, rule_issues.json   the rule set applied, readable, and its issues
```

The three scored files are unchanged by the bank reconciliation; if it ever fails, they are still written.

Month filtering follows the README of the data pack: SAP→Tally links belong to the month of the voucher; Tally→bank links belong to a month if the voucher or the bank line is dated in it; an exception belongs to the month of its record.

## 3. API

Base URL `http://localhost:4000/api`. Every read uses the latest successful run (add `run_id=` for an older one). Lists accept `page` and `limit`.

| Endpoint | Returns |
| --- | --- |
| `GET /health` | Database status and latest run |
| `GET /dashboard?month=2026-07` | Everything one dashboard page needs: MIS, 3-month trend, exception counts and list, link counts |
| `GET /mis`, `GET /mis?month=`, `GET /mis/:month` | MIS figures, same shape as `mis_summary.json` |
| `GET /mis/trend`, `GET /months` | Figures per month for the trend chart; available months |
| `GET /matches?month=&type=exact\|fuzzy\|review&pair=sap-tally\|tally-bank&rule=&search=` | Links |
| `GET /matches/summary?month=`, `GET /matches/:matchId` | Counts by pair and type; one match group |
| `GET /exceptions?month=&type=&source=&search=`, `GET /exceptions/summary?month=` | Exceptions and counts |
| `GET /records/:source/:id` | One record traced two hops (invoice → voucher → bank line), with the raw CSV row, settlement and exceptions |
| `GET /invoices?type=&status=open\|part_paid\|settled&as_of=YYYY-MM-DD&party=&month=` | Invoices with payment status on a date |
| `GET /vouchers?month=&type=&search=`, `GET /bank-lines?month=&status=unreconciled&category=` | Books and bank, with link and exception flags |
| `GET /parties?type=vendor` | Party master with Tally aliases and learned TDS rate |
| `GET /data-quality` | Latest import counts, parsing issues, ledgers with no SAP party, links per pass |
| `GET /runs`, `GET /runs/latest`, `POST /runs` | Run history; `POST` re-imports `data/` (or `{"input_dir": "..."}`) and reconciles. Needs header `x-api-key` when `RUN_API_KEY` is set; limited to 10 per 10 minutes per IP |
| `GET /export/matches.csv?month=`, `/export/exceptions.csv?month=`, `/export/mis_summary.json` | The scored files, generated from the database |
| `GET /brs?month=` | Bank reconciliation statement: book balance, reconciling items, bank balance and the check line (latest month by default) |
| `GET /export/bank_reconciliation.csv?month=`, `/export/bank_reconciliation.json?month=` | The statement as a download |

The dashboard and the files cannot drift apart: the files and the database are both written from the same engine result, and the exports regenerate the files from the database. Scoring the API exports for July also gives 100%.

## Documentation pages

`docs/` holds the documentation shown on the dashboard's **Docs** page (`/docs`): `overview`, `data-flow`, `database`,
`api` and `pages`, listed in order in `docs/index.json`. The API serves them (`GET /api/docs`, `GET /api/docs/:slug`),
re-reading a file only when it changes on disk, so a page can be edited on the server without rebuilding anything.
Diagrams are written as ` ```mermaid ` blocks and drawn by the dashboard.

`docs/api.md` is generated from the running API, with real responses: start the API with data loaded, then
`npm run docs:api` (it refuses to write the file if any example fails).

## 4. How matching works

Amounts are held as integer paise, so comparisons are exact. Matching runs in passes, surest first; each pass only sees what is still unmatched, and every link stores the rule that made it (`rule` column in the DB and in `links_with_rules.csv`).

**Parties.** SAP is the party master. Each Tally ledger is mapped to a SAP party once, by name similarity (handles word order, `Pvt/Ltd/LLP`, abbreviations `Dev.`, initials `RMC` / `OA`, joined words `Saikrupa`, truncation `TUNGABHADRA BUILDERS L`) plus votes from bill references in that ledger's narrations (`SBC/...` belongs to Sri Balaji Cements). Ledgers such as Salaries, GST, TDS, PF, rent, loan, bank charges and interest are classified as non-trade and never link to SAP.

**Tally ↔ bank**

| Rule | When | match_type / confidence |
| --- | --- | --- |
| TB0 journals | A month's "Bank charges" journal is linked to every charge line of that month whose amounts add up to it; lines left out (e.g. an ECS return charge nobody booked) stay unmatched. An interest journal links to its interest credit. | fuzzy 0.8 / exact 1.0 |
| TB1 same amount | Same amount and direction, bank date −5…+15 days from the voucher (cheques clear late), ranked by party fit and date distance. If two candidates fit equally well, both become `review` links and the voucher gets `needs_review`. | exact 1.0 |
| TB2 split | One bank line = 2–4 vouchers of the same party (also allowing the customer's bank to have deducted charges in ₹5.90 steps), or one voucher = several bank lines. | fuzzy 0.8 |
| TB3 amount differs | Same party and window, amount off by ≤0.5% or a one-digit typo/transposition → link plus `amount_mismatch` on the voucher. | fuzzy 0.8 |
| TB4 wrong side | Same amount and party but opposite direction (a payment keyed as a Receipt) → link, `needs_review`, and the voucher is matched to SAP as what the bank shows. | fuzzy 0.6 |
| TB5 no name | Bank line without a party name: only if the amount pairs uniquely on both sides. | fuzzy 0.7 |

**SAP ↔ Tally** (vouchers in date order, so part payments apply in sequence)

| Rule | When | match_type / confidence |
| --- | --- | --- |
| ST1 reference | A reference in the narration resolves to an invoice **of the same party**, and the amount fits: gross − TDS, for one or several referenced invoices, or a part payment. A reference that points at another party's invoice, or whose amount doesn't fit, is treated as a typo and ignored. | exact 1.0 |
| ST2 / ST3 amount | Party + amount net of TDS → one open invoice, else a unique combination of 2–4 open invoices. A partly correct reference (`Inv 1222` for INV-2122) breaks ties; a true tie becomes `review`. | fuzzy 0.85 |
| ST4 part payments | The balance of a part-paid invoice; or a first part whose reference is a one-digit typo. | fuzzy 0.85 |
| ST5 part pairs | Two "part payment" vouchers with no usable reference that together clear exactly one invoice. Still unplaced: if one open invoice explains the amount as a round share (50%, 60%, 70%… rounded to ₹100), link it; otherwise `review` links to the candidates and `needs_review`. | fuzzy 0.85 / review |

**TDS.** Cash = gross − round(rate × net) to the rupee, ±₹1 per invoice. The rate is learned per party from the matches the engine is sure of (0.1% materials, 1% individual contractors, 2% firms and customers, 10% professionals) and falls back to those standard rates for parties it hasn't seen yet. If a voucher amount was mistyped, the amount the bank actually moved is tried as well.

**Exceptions** (at most one per record, most specific wins: duplicate > amount_mismatch > needs_review > unmatched)

* `duplicate`: a Tally voucher with the same ledger, amount and narration/reference as an earlier one within 10 days, where the bank shows the money moved once (reported on the later copy). An SAP invoice posted twice (same party and amounts, same bill written two ways, e.g. `HEH/752/26-27` and `HEH-752`).
* `amount_mismatch`: on the Tally voucher (TB3, or TB2 with deducted charges).
* `unmatched`: bank lines with no voucher (unbooked charges, receipts not recorded); vouchers not on the statement (uncleared cheques); trade receipts/payments with no SAP invoice.
* `needs_review`: ambiguous candidates, wrong-side vouchers, part payments that can't be placed.
* An unpaid SAP invoice is not an exception.

## 5. MIS figures

As defined in the brief. "Fully received / paid" = cash from Tally vouchers dated on or before month end covers gross − TDS (±₹1). Part-paid invoices count at full gross. `top_5_vendors` groups by SAP vendor ID and shows the SAP name, ties broken by name. `unreconciled_*` counts bank lines of the month with no confirmed (non-review) link to a voucher dated by month end; amounts are absolute.

### Bank reconciliation statement (bonus)

`src/mis/brs.js`, for each month end:

* **Book balance** = Tally opening balance + receipts − payments dated up to month end.
* **Bank balance** = bank opening balance + credits − debits dated up to month end (cross-checked against the statement's running balance and `closing_bank_balance`).
* **Reconciling items**, from the Tally↔bank links. Linked records form groups; for each group:
  * *In books, not yet in bank*: the voucher is dated by month end but the bank line comes after it, or there is no bank line (including duplicate entries in the books).
  * *In bank, not yet in books*: a bank line with no voucher (e.g. an unbooked charge), or one booked in Tally after month end.
  * *Amount difference*: both sides are in by month end but do not add up (fee shortfalls, a voucher on the wrong side).
  A group with parts on both sides of month end is split into its timing part and its true amount difference.
* **Check line**: book balance + items − bank balance. The split is exact, so this is 0 for July–September; anything left would be shown as "unexplained", never hidden.

Opening balances come from `opening_balances.json`, stored in the `opening_balances` table on every run (rewritten only when the file changes). Without the file, the bank opening is worked out from the first statement line's running balance and the Tally opening is assumed equal to it; the statement says so in `warnings`.

Uncorrected differences carry forward: a July duplicate still appears in the September statement until someone reverses it in Tally.

## 5b. Bonus: AI rule engine (`--rules`)

```bash
run --input <folder> --output <folder> --rules <rules file>          # as in the brief
run ... --compiled-rules rules/rules_sample.compiled.json             # apply a compiled rule set, no LLM
run ... --rules rules/rules_sample.md --compile-only                  # compile and write rules_review.md only
```

Needs an LLM key in `.env` or the environment the first time a rules file is seen: `GEMINI_API_KEY` /
`GOOGLE_API_KEY` (free tier is enough), or `OPENAI_API_KEY` / `LLM_API_KEY` (+ `LLM_BASE_URL` for Groq / OpenRouter).
`LLM_MODEL` picks the model (default `gemini-3.5-flash`, or `gpt-4o-mini` for OpenAI). Without a key, or if anything in the
rule engine fails, the run prints why and **still writes the three scored files**.

**How it works** (`src/rules/`)

1. **Compile once.** The rules file goes to the LLM once, with the list of fields and operators it may use, the
   party list and a few example records. It answers with a JSON rule set (`rules_compiled.json`). It is a small
   closed language (conditions such as `party_name contains_any [...]`, `amount gte 1000000`; values such as a
   constant, a field, a regex extract, "the party's bill with this number"); the LLM never writes code.
2. **Check it.** The JSON is validated (every field, operator and regex). Errors go back to the LLM for a fix (up to
   2 times); anything still wrong stops the rule engine instead of running. `rules_review.md` shows every rule as
   one table row, in the order it applies, with the sentence it came from: this is what a person reviews.
3. **Cache it.** The rule set is stored by a hash of the rules text + model + prompt version (table `rule_sets`,
   and `.rules-cache/`). The same rules never cause a second LLM call, so every run gives the same output.
4. **Apply it in plain code.** Each SAP invoice, Tally voucher and bank line becomes one row of
   `standard_records.csv`. The base columns come from the cleaned data and reconciliation: `party_id` from SAP, the
   Tally ledger's party, or the bank line's linked voucher (else its name); `amount` is the gross amount for SAP.
   For category and reference the first matching rule wins; every matching flag is added (sorted, `;`-separated).
5. **Flag, don't guess.** `rule_issues.json` (and the end of `rules_review.md`) lists: rules the LLM found unclear
   or contradictory and how it compiled them; rules it could not express; records matched by two rules giving
   different values (the first is kept and the overlap reported); values that could not be worked out (a bill
   number that fits two bills: left blank with the reason); rules that matched nothing.
6. **Which rule produced each value:** `rule_trace` per record in the database and the API
   (`{"category":"C2","reference":"R3","flags":{"high_value":"F1"}}`).

**New data and rule changes.** Every run re-checks all records (about 0.1 s for 3,000), but a row in
`standard_records` is only written when it is new, its result changed, or new rules produced it; records that
disappeared are removed. Tested: loading July–August then the full data gave 889 new, 250 changed (invoices that
became overdue, two vouchers whose exception cleared) and 1,806 unchanged; the same data again changed nothing; a
different rules file re-processed all 2,945.

**Zenalyst's sample rules** (`data/bonus/`, sent separately, git-ignored as confidential): `npm run rules:evaluate`
scores a `standard_records.csv` against `expected_july_standard_records.csv` field by field, the way the bonus is
scored. Our hand-compiled version of their rules (`data/bonus/rules_sample.compiled.json`) scores 100% on all 874 July
records and every field; a test checks this. To check what the LLM compiles:
`run --input data --output output --rules data/bonus/rules_sample.md` then `npm run rules:evaluate`.

**Our own sample rules.** Before Zenalyst's file arrived, `rules/rules_sample.md` was written in the same style,
with deliberate ambiguities (an "overdue" with no date, two overlapping category rules).
`rules/rules_sample.compiled.json` is that file compiled; under it the brief's example line becomes exactly
`bank,T26070300014,2026-07-03,V20129,out,810245.75,Materials,GPS/636/26-27,`. `rules/rules_alt.md` is a
deliberately different rule set (categories by vendor ID range, other flags, references in lower case) to show
nothing is hard-coded.

API: `GET /rules`, `/rules/history`, `/standard-records?source=&category=&flag=&month=&search=`,
`/standard-records/summary`, `/export/standard_records.csv`, `/export/rules_compiled.json`, `/export/rules_review.md`;
`POST /runs` accepts `{"rules": "rules/rules_sample.md"}` or `{"compiled_rules": "..."}`.

## 6. Assumptions and decisions

* **Top-level output = one month.** `matches.csv` / `exceptions.csv` hold the latest month (October on the hidden test), so extra months can't count as false positives. All months are in `by_month/` and `all_months/`.
* **Revenue / expenses follow the definition literally**: every SAP invoice posted in the month counts, including the duplicate SAP invoice (flagged, not removed).
* **A duplicate SAP invoice that was also paid** (HEH-752 in September) keeps its link to the second payment, because money really moved. The exception note says both copies were paid.
* **Review links** are written with `match_type = review`. The brief says they neither earn nor lose points, so the engine uses them whenever two answers are equally likely.
* **Combined bank credit short by charges**: `amount_mismatch` goes on the first voucher of the group only (one exception per payment).
* **Records at the end of the data** (e.g. cheques written on 30 Sep that clear in October) are `unmatched` in that run. A later run that includes the clearing line will match them.
* **Bank dates are day-first** (`04/07/2026` = 4 July); month-first is used only when day-first is impossible.
* **Combination search is bounded**: "one voucher pays several invoices" looks at the party's 80 most recent open invoices, up to 4 at a time, with a step budget. A voucher beyond that stays unmatched and is flagged rather than slowing the run.
* **Re-imports**: raw rows are upserted on their source ID and only rewritten if the row's hash changed. In `replace` mode a record missing from the new file is set `is_active = false` (kept for audit, ignored by the engine).

## 7. Data issues found

* Tally dates are mostly `4-Jul-26`, but 53 rows are ISO `2026-07-14`; SAP uses `21.05.2026`; the bank uses `04/07/2026`. Tally amounts use Indian grouping (`16,11,944.26`).
* Party names differ by system (`Sri Balaji Cements Pvt Ltd` / `Balaji Cements (Sri)` / `BALAJI CEMENTS`), and bank names are cut at a fixed width.
* References: missing (`Being payment to X`, `towards RA bill`), with a mistyped year (`MSW/719/62-27`) or number (`PTD/625` for `652`, `Inv 3105` for `2105`), or pointing at a real invoice of another party or the wrong invoice of the same party (`RSR/512` paying RSR/511).
* One voucher pays several invoices; one bank line settles several vouchers; invoices are paid in two parts, sometimes with neither part quoting the invoice.
* TDS differs by party type and is rounded to the rupee.
* A mistyped voucher amount (PMT-1888); customers' banks deducting ₹11.80–₹29.50, including from combined credits (RCT-0484+0485, RCT-0542+0543).
* Duplicate vouchers (PMT-1841, PMT-2043, PMT-2325, PMT-2361); one SAP bill posted twice and paid twice (5100079539).
* A payment keyed as a Receipt (RCT-0497).
* Bank-only lines: RTGS, SMS, ECS-return and cheque-book charges booked by one monthly journal (in July and August one charge was never booked); FD interest; salaries, GST, TDS, PF/ESI, loan EMI and rent exist only in Tally and the bank.

## 8. Project layout

```
bin/run.js              CLI behind ./run and run.cmd
scripts/                seed.js, migrate.js, evaluate.js
src/ingest/             CSV loading, date/amount parsing, header aliases
src/recon/              engine.js (orchestration), names.js, parties.js, refs.js, tds.js,
                        tallyBank.js (TB passes), sapTally.js (ST passes), duplicates.js
src/mis/compute.js      MIS figures and invoice settlement
src/output/             month filtering and CSV/JSON writers
src/db/                 schema.sql, pool (optional SSL), ingestRepo, resultsRepo, queries
src/api/                Express app and routes
postman/                Postman collection with tests
test/                   node:test unit tests and the July regression test
output/                 output for July to September
```

See `DESIGN.md` for the database design, indexes and scaling to 50 clients.
