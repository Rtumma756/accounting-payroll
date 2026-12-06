# Accounting & Payroll

Canadian small-business bookkeeping + payroll, built with Next.js 16, React 19,
TypeScript and Bootstrap 5.3.8. No backend, no database, no API keys — all data
lives in the browser (localStorage).

## Features

- **Overview dashboard** — cash balance, next payroll, cash buffer, open
  invoices/bills, SVG cash-flow chart, tax & remittance summary.
- **Sales** — invoices with line items + 13% HST, payments post to the ledger,
  customers, products/services. Add / edit / delete everything.
- **Expenses** — bills/vendors, Pay action posts to the ledger, expense list.
- **Books** — general ledger, full chart of accounts, quick "Add transaction".
- **Payroll** — salary / hourly / contractor employees; pay runs calculate CPP,
  EI, federal + Ontario tax; pay stubs; Draft → Review → Approve → Paid flow
  that posts to the ledger; remittance totals; guided 3-step pay-run wizard
  (Period → Review & adjust → Preview & approve), preview-only in guest mode.
- **Reports** — P&L, balance-sheet snapshot (with balance check), GST/HST net
  owing, T4-prep totals.
- **Company & Personal** — personal and company details (legal name, BN,
  HST number, addresses, fiscal year-end, payroll account) appear on invoice,
  pay stub and report headers. Switch between Company and Personal
  bookkeeping profiles; the two sets of books stay separate.
- **UI/UX** — sidebar + topbar app shell, dark mode (auto / light / dark),
  sortable + searchable tables, modal forms with inline validation and live
  totals, toast confirmations, SVG charts and sparklines, payroll step wizard,
  print-friendly invoices and pay stubs, keyboard-friendly (Enter to save,
  Esc to close), responsive mobile-first.

## Demo data

Seeded once with demo company "Demo Consulting Ltd." — every name, company and figure in the demo is fictional sample data: 19 accounts, 6 invoices,
5 bills, 6 employees, 1 paid November pay run (gross $26,000 / net
$19,000), cash $80,000, HST collected $4,459 / owing $3,305.90, demo
remittance due Dec 15, 2026. Every seeded row is editable or deletable, and
"Reset demo data" restores the seed. Payroll tax figures are estimates from
2026 CRA tables (T4032-ON) — confirm against CRA tables / PDOC before remitting. Guest mode never loads the
demo automatically — it only appears when the user explicitly chooses
"Load demo data".

## Run

```bash
npm install
npm run dev
```

Deploy: this repo is imported into Vercel (Next.js preset, no environment
variables); every push to the default branch deploys
https://accounting-payroll.vercel.app. The root URL `/` is a landing
page; the app itself lives at `/app` ("Launch app"). A bookmarked deep
link at the root (`?tab=` / `?invoice=`) redirects to `/app` with the
same query string.
