# Overview

The Mini MIS reconciles a construction company's three records of the same money and turns them into month-end figures:

- **SAP** holds sales and purchase invoices.
- **Tally** holds the bank book: receipt, payment and journal vouchers.
- **The bank statement** shows the money that actually moved.

The app links each invoice to its voucher and each voucher to its bank line, flags whatever does not match, calculates the MIS figures for every month, and shows everything on a dashboard.

## The parts

| Part | Technology | Where it runs |
| --- | --- | --- |
| Backend: import, matching engine, MIS, API | Node.js 20, Express, PostgreSQL | Docker on AWS EC2, behind Caddy (HTTPS) |
| Database | PostgreSQL 16 | Docker container `db`, data in the volume `zenalyst-mis-pgdata` |
| Dashboard | React 18, Vite, Tailwind, Recharts | Vercel |
| One command | `run --input <folder> --output <folder>` | Any machine with Node 18+ |

## What it produces

| Output | What it is | Scored |
| --- | --- | --- |
| `matches.csv` | One row per link between two records, with type, confidence and reason | Yes |
| `exceptions.csv` | One row per flagged record: unmatched, duplicate, amount mismatch, needs review | Yes |
| `mis_summary.json` | Revenue, expenses, cash flow, balances, outstanding, top vendors, unreconciled, per month | Yes |
| `bank_reconciliation.json/.csv` | Book balance → reconciling items → bank balance, per month | Bonus |
| `standard_records.csv` | Every record in one standard format, labelled by plain-English rules | Bonus |

July output matches the answer key exactly (90 / 90).

## Read next

- **Data flow**: how a CSV row becomes a number on the dashboard.
- **Database**: the tables, their keys and indexes, and how they relate.
- **API reference**: every route with a real example.
- **Dashboard pages**: what each page is for.
