# Accounting & Payroll

Canadian small-business bookkeeping + payroll, built with Next.js 16, React 19,
TypeScript and Bootstrap 5.3.8. No backend, no database, no API keys — all data
lives in the browser (localStorage).

## Features

- **Overview dashboard** — cash balance, next payroll, cash buffer, open
  invoices/bills, SVG cash-flow chart, tax & remittance summary.
- **Sales** — invoices with line items + 13% HST on taxable lines only (non-taxable products add $0), payments post to the ledger,
  customers, products/services. Add / edit / delete everything.
- **Expenses** — bills/vendors (HST-applies choice, ITC), expenses with optional HST-included ITC split, Pay action posts to the ledger, expense list.
- **Books** — general ledger, full chart of accounts, quick "Add transaction".
- **Payroll** — salary / hourly / contractor employees, pay frequency
  (12/24/26/52), TD1/TD1ON claims, opening YTD; pay runs calculate CPP/CPP2,
  EI (YTD-capped), federal + Ontario tax with credits, Ontario surtax and
  Health Premium (2026 T4032-ON structure, estimates); pay stubs; Draft → Review → Approve → Paid flow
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
$21,093.57 — plain deduction calc, no plug to a round target), cash
$67,689.33 from a fixed $65,000 opening balance, HST collected
$4,459 / owing $3,305.90, demo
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

Deploy: import this repo into Vercel (Next.js preset, no environment variables).
