# Data flow

## End to end

```mermaid
flowchart TD
  IN["Input folder<br/>sap_invoices.csv · tally_vouchers.csv<br/>bank_statement.csv · opening_balances.json"]
  ING[Ingest and clean]
  DB[(PostgreSQL)]
  ENG[Matching engine<br/>links + exceptions]
  MIS[MIS figures]
  RUL[Rule engine - bonus]
  OUT["Output folder<br/>matches.csv · exceptions.csv · mis_summary.json<br/>bank_reconciliation · standard_records.csv"]
  API[REST API<br/>+ bank reconciliation on request]
  UI[Dashboard]
  IN --> ING --> DB
  DB --> ENG --> MIS
  ENG --> RUL
  MIS --> DB
  ENG --> DB
  RUL --> DB
  MIS --> OUT
  ENG --> OUT
  RUL --> OUT
  DB --> API --> UI
```

The same engine result is written to the database **and** to the output files, so the dashboard and the files always show the same numbers.

## Backend pipeline

One run (`run --input … --output …`, `npm run seed`, or **Run now** on the Runs page) goes through these steps:

```mermaid
flowchart TD
  A[Find the files by name pattern] --> B[Read CSVs, match column headers by alias]
  B --> C[Clean: dates to YYYY-MM-DD, Indian amounts to paise, direction in/out, drop exact duplicate rows]
  C --> D[Upsert raw rows and clean rows; unchanged rows are skipped]
  D --> E[Load active clean records from the database]
  E --> F[Matching engine: passes, surest first]
  F --> G[Exceptions: one per record, most specific type]
  G --> H[MIS figures per month]
  H --> I[Save the run in one transaction]
  I --> J[Write output files]
  J --> K{--rules given?}
  K -- yes --> L[Rule engine: compile once, apply to every record]
  K -- no --> M[Done]
  L --> M
```

| Step | Code | What happens |
| --- | --- | --- |
| Read and clean | `src/ingest/` | Each file is found by pattern (`*sap*.csv`, `*tally*.csv`, `*bank*.csv`). Headers are matched by alias. Every date format becomes ISO; amounts become integer paise, so comparisons are exact. Problems are recorded as data issues, never stop the run. |
| Store | `src/db/ingestRepo.js` | Raw rows are upserted on their own ID with a content hash: re-importing the same file changes nothing. Clean rows get proper types. Records missing from a later full file are marked inactive. |
| Match | `src/recon/` | Tally↔bank first (journals, exact amount + party + date window, split payments, amount differences, wrong side), then SAP↔Tally (reference in narration, party + amount net of TDS, part payments). Each pass only sees what is still unmatched. Every link records its rule and reason. |
| Exceptions | `src/recon/engine.js` | Unmatched, duplicate, amount mismatch, needs review. One per record. An unpaid invoice is not an exception. |
| MIS | `src/mis/compute.js` | The brief's definitions, per month. |
| Save | `src/db/resultsRepo.js` | One transaction per run, so the API sees either the old run or the new one, never half. The last 10 runs are kept. |
| Files | `src/output/` | The scored month at the top level, every month in `by_month/`, everything in `all_months/`. |

**Heavy work never blocks the API.** `POST /api/runs` runs the whole pipeline on a worker thread.

### Bank reconciliation (bonus)

```mermaid
flowchart LR
  OB[Opening balances] --> BB[Book balance at month end]
  V[Tally vouchers] --> BB
  OB --> BK[Bank balance at month end]
  L[Bank lines] --> BK
  LK[Tally-bank links] --> IT[Reconciling items]
  V --> IT
  L --> IT
  BB --> CK{Book + items = bank?}
  IT --> CK
  BK --> CK
```

Linked records form groups. The part of a group dated after month end is a timing item; a group whose sides differ is an amount difference; unlinked records are "not matched" items. The split is exact, so the check line is 0. Built on request from the database and cached per run and month.

### Rule engine (bonus)

```mermaid
flowchart LR
  R[rules_sample.md] --> H{Compiled before?}
  H -- yes --> C[Cached rule set]
  H -- no --> LLM[LLM: one call] --> VAL{Valid?}
  VAL -- no, send errors back --> LLM
  VAL -- yes --> DC[Data check: what each rule catches] --> LLM2[LLM: confirm or fix] --> C
  C --> AP[Apply in plain code to every record]
  AP --> SR[(standard_records)]
  AP --> CSV[standard_records.csv]
  AP --> IS[Issues: unclear, conflicting, unresolved, unused]
```

The LLM never sees a record one by one and never writes code: it turns the rules into a small JSON rule language, which is validated, cached by hash and applied deterministically. A failure here never affects the scored files.

## Frontend data flow

```mermaid
sequenceDiagram
  participant U as User
  participant P as Page
  participant S as App state (URL)
  participant A as api.js
  participant B as Backend /api
  U->>P: opens /exceptions?month=2026-08&type=duplicate
  P->>S: reads month and filters from the URL
  P->>A: api.exceptions({month, type, page})
  A->>B: GET /api/exceptions?month=2026-08&type=duplicate
  B-->>A: { page, limit, total, items }
  A-->>P: data (or an ApiError with a readable message)
  P-->>U: table, counts, pagination
  U->>P: clicks an ID
  P->>S: sets ?trace=tally:PMT-1841
  S->>A: api.record('tally', 'PMT-1841')
  A->>B: GET /api/records/tally/PMT-1841
  B-->>U: trace panel: invoice → voucher → bank line
```

| Piece | File | Role |
| --- | --- | --- |
| API client | `src/lib/api.js` | Every backend call in one place. Base URL from `VITE_API_URL` (Vercel) or `/api` through the Vite proxy (local). Turns network and HTTP errors into readable messages. |
| Data hook | `src/lib/useApi.js` | Loads data when its inputs change, keeps the previous data while reloading (no flicker), ignores answers that arrive out of order. |
| App state | `src/lib/state.jsx` | The month, the open trace panel and every filter live in the URL, so any view can be bookmarked, shared and refreshed. |
| Layout | `src/components/Layout.jsx` | Sidebar (collapsible), month picker, global ID search, API status. |
| Trace panel | `src/components/TraceDrawer.jsx` | Opens from any ID anywhere; shows the full chain with the reason for each link. |
| Code splitting | `src/App.jsx` | Each page is its own chunk, loaded when first opened. Charts and the documentation renderer load only on the pages that use them. |
