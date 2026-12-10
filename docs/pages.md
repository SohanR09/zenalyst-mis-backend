# Dashboard pages

Every page follows the **month picker** at the top (the month is in the URL, `?month=2026-07`), so a page can be bookmarked, shared or refreshed and shows the same view. Every list keeps its filters in the URL too. Any record ID anywhere opens the **trace panel**.

## On every page

| Element | What it does |
| --- | --- |
| Sidebar | Moves between pages. On desktop it collapses to icons (the panel button); hovering an icon shows the page name. The choice is remembered. |
| Month picker | Chooses the month every page shows. Lists only months that have data. |
| Trace search | Type any ID (`RCT-0417`, `9000045129`, `T26070400053`) to open its trace. The system is guessed from the ID's shape. |
| API status | Green with the run number when the backend answers; red when it does not. Checked every 30 seconds. |
| Trace panel | Opens from any ID. Shows invoice → voucher → bank line, the rule and reason for each link, how much of the invoice is settled, any exception, and the original CSV row. `Esc` closes it. |

## Dashboard `/`

**Purpose:** the month-end MIS at a glance, the page a CFO would read.

| Section | Shows | Data |
| --- | --- | --- |
| Downloads | `matches.csv`, `exceptions.csv`, `mis_summary.json`, `bank_reconciliation.csv` for the month, rebuilt from the database | `/export/…` |
| MIS cards | Revenue, expenses, net cash flow, closing bank balance, receivables and payables outstanding, unreconciled bank lines, exceptions, each with the change from last month | `/dashboard` |
| Bank reconciliation strip | Book balance + reconciling items = bank balance, with a Reconciled badge | `/brs` |
| Trend | The figures across all months; the selected month in full colour | `/dashboard` |
| Top 5 vendors | By net purchase amount posted in the month | `/dashboard` |
| Reconciliation this month | Links by type (exact / fuzzy / review) and pair | `/dashboard` |
| Exceptions | The month's exceptions with a type filter; links to the full list | `/dashboard` |

The numbers are the same as `mis_summary.json` for the month.

## Exceptions `/exceptions`

**Purpose:** the accounts team's to-do list: every record that is not cleanly linked, with a note they can act on.

- Cards per type (unmatched, duplicate, amount mismatch, needs review) with a plain explanation; clicking a card filters the list.
- Filters: this month or all months, type, source, search.
- Download `exceptions.csv`.
- Data: `/exceptions`, `/exceptions/summary`.

## Reconciliation `/matches`

**Purpose:** show why records were linked: every link, the rule that made it and the reason.

- Cards per link type; filters by pair (SAP→Tally, Tally→bank), type and engine rule.
- Links of one payment share a match ID.
- Download `matches.csv`.
- Data: `/matches`, `/matches/summary`.

## Invoices (SAP) `/invoices`

**Purpose:** the receivables and payables picture at month end.

- Each invoice's status at month end: open, part paid, settled. "Settled" means vouchers dated by then cover the gross amount less TDS.
- Cash due after TDS, cash applied, settled date.
- Filters: sales or purchase, status, posted this month or any time, party, search.
- Data: `/invoices`.

## Vouchers (Tally) `/vouchers`

**Purpose:** the company's own bank book for the month.

- Each voucher with how many SAP invoices and bank lines it links to, and any exception.
- Filters: receipt, payment or journal; search.
- Data: `/vouchers`.

## Bank lines `/bank`

**Purpose:** the money that actually moved, and which of it the books explain.

- Each line with reconciled / unreconciled status and category (party, charges, salary, tax…).
- Unreconciled lines are the MIS "unreconciled" figures.
- Filters: status, category, search.
- Data: `/bank-lines`.

## Bank reconciliation `/bank-reconciliation` (bonus)

**Purpose:** explain, item by item, why the book balance differs from the bank balance on the last day of the month.

- Book balance → three groups of items (in books not yet in bank, in bank not yet in books, amount differences) → bank balance → the check line.
- Each item names its records (click to trace) and says why it is there.
- Download the statement as CSV or JSON.
- Data: `/brs`.

## Rule engine `/rules` (bonus)

**Purpose:** show the plain-English rules, what the LLM compiled them into, what it was unsure about, and every record in the standard format.

| Section | Shows |
| --- | --- |
| Top cards | Rules file and model, record counts, issues to check, when the rules were compiled and last applied |
| Flagged instead of guessed | Yellow: readings a person should confirm (unclear or overlapping rules). Grey: notes (values that could not be worked out, rules that matched nothing). |
| Compiled rule set | Category, reference and flag rules in the order they apply, each with the sentence it came from; the original rules file |
| Standard records | Every record with category, reference and flags; the chip next to each value (C2, R3…) shows which rule produced it. Filters by category, flag, source and month. |
| Downloads | `standard_records.csv`, `rules_review.md`, `rules_compiled.json` |

Data: `/rules`, `/standard-records`, `/standard-records/summary`.

## Runs & data quality `/runs`

**Purpose:** operate and audit the pipeline.

- **Run now:** re-import the CSVs and reconcile. Optionally apply the rules file. Needs the run key on the server. Shows the run's log.
- Run history, links per engine pass, latest import counts (re-importing shows 0 new, 0 changed), data issues found while reading the files, and the party master with each party's Tally spellings and TDS rate.
- Data: `/runs`, `/data-quality`, `/parties`, `POST /runs`.

## Docs `/docs`

**Purpose:** this documentation. Pages are Markdown files in the backend's `docs/` folder, served by `/docs` and rendered here; diagrams are drawn from their text.

## Trace `/trace/:source/:id`

The trace panel as a full page, for sharing a link to one record.
