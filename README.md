# Accounting & Payroll

Canadian small-business bookkeeping + payroll (Beta), built with Next.js 16,
React 19, TypeScript and Bootstrap 5.3.8. Account mode uses Supabase
(Auth + Postgres with row-level security + Storage) when configured;
guest/local mode keeps data in the browser only and never syncs to a
stored account session. Payroll/sales-tax figures are estimates — verify
before remitting.

## Features

- **Overview dashboard** — cash balance, next payroll, cash buffer, open
  invoices/bills, SVG cash-flow chart, tax & remittance summary.
- **Sales** — invoices with line items + province sales tax split into
  components (GST/HST/PST/RST/QST) on taxable lines only (non-taxable
  products add $0), payments post to the ledger, customers,
  products/services. Add / edit / delete everything. An exact tax amount
  stored from import/OCR (e.g. a partial charge, or $0) is preserved
  unsplit on edit until an amount/line/taxable flag/mode changes, when
  the mode's component split resumes. In two-tax provinces each line
  can untick the provincial tax (GST only) or GST (PST/RST/QST only —
  reverse split); bills/expenses carry the same two ticks, and a
  combined-only exact tax figure stays unsplit rather than guessed.
- **Expenses** — bills/vendors (tax-applies choice + per-bill tax mode;
  only GST/HST ITC and QST ITR are recoverable, PST/RST stays in the
  expense cost; exact-tax preservation on edit), expenses with optional
  tax-included component split (exact tax from a receipt/record
  preserved unsplit on edit), Pay action posts to the ledger,
  expense list. Payments post under their own ledger ref, so editing an
  invoice after a partial payment never erases cash received, and an
  invoice total can't be edited below the amount already paid.
- **Import / OCR** — reviewed tax is honoured as read: a document showing
  no tax starts unticked (no forced rate), a non-standard tax amount is
  kept exactly (expense receipts carry it as the exact ITC), and invoice
  lines start taxable only when the document shows tax.
- **Books** — general ledger, full chart of accounts, quick "Add transaction".
- **Payroll** — salary / hourly / contractor employees, pay frequency
  (12/24/26/52), TD1/TD1ON claims, opening YTD; pay runs calculate CPP/CPP2,
  EI (YTD-capped), federal + Ontario tax with credits, Ontario surtax and
  Health Premium (2026 T4032-ON structure, estimates); pay stubs; Draft → Review → Approve → Paid flow
  that posts to the ledger; a stale Draft/Review/Approved run is
  rechecked against current Approved/Paid YTD before Approve/Paid —
  cap-breaching CPP/CPP2/EI is recalculated and held for review (or
  blocked if recompute cannot cure it), never approved/paid as-is;
  remittance totals; guided 3-step pay-run wizard
  (Period → Review & adjust → Preview & approve), preview-only in guest mode.
- **Reports** — P&L, balance-sheet snapshot (with balance check),
  per-authority sales-tax summary (CRA GST/HST−ITC, PST/RST to the
  province, Revenu Québec QST−ITR, legacy combined line), T4-prep totals.
- **Company & Personal** — personal and company details (legal name, BN,
  HST number, addresses, fiscal year-end, payroll account) appear on invoice,
  pay stub and report headers. Switch between Company and Personal
  bookkeeping profiles; the two sets of books stay separate.
- **Master features (merged Dec 20)** — landing page at `/`, app at
  `/app` (root `?tab=`/`?invoice=` deep links redirect), Cmd/Ctrl+K
  command palette, guest books in IndexedDB (+ session mirror, still
  enteredAs-isolated), Sales/Books sub-tabs, invoice filters + bulk
  mark-paid + derived overdue, province sales-tax modes (GST/HST/PST/
  QST, per-line taxable/zero/exempt — exact stored tax still wins),
  automation (recurring invoices, receipt OCR, vendor defaults,
  filing reminders), saved bank-statement column mappings.
- **UI/UX** — premium hero (real Overview UI preview, fictional demo
  figures labelled) + sidebar/topbar app shell, phone bottom navigation
  (all 12 sections), sticky table action column at phone width,
  phone-legible cash-flow chart (last 6 months with activity), dark mode
  (auto / light / dark), sortable + searchable tables, modal forms with
  inline validation and live totals, toast confirmations, SVG charts and
  sparklines, payroll step wizard, print-friendly invoices and pay stubs,
  keyboard-friendly (Enter to save, Esc to close), motion disabled under
  prefers-reduced-motion, responsive phone / tablet / desktop.

## Demo data

Seeded once with demo company "Demo Consulting Ltd." — every name, company and figure in the demo is fictional sample data: 20 accounts, 6 invoices,
5 bills, 6 employees, 1 paid November pay run and 1 December Draft pay run (gross $26,000 / net
$21,093.57 — plain deduction calc, no plug to a round target), cash
$67,689.33 from a fixed $65,000 opening balance, GST/HST collected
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

Deploy: this repo is imported into Vercel (Next.js preset); production is
https://accounting-payroll.vercel.app. The root URL `/` is a landing
page; the app itself lives at `/app` ("Launch app"). A bookmarked deep
link at the root (`?tab=` / `?invoice=`) redirects to `/app` with the
same query string. Account mode needs `NEXT_PUBLIC_SUPABASE_URL` and
`NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` (or
`NEXT_PUBLIC_SUPABASE_ANON_KEY`); without them the app runs in
local/guest mode. Optional Genie voice uses a server-side
`GEMINI_API_KEY`. Database schema lives in `supabase/schema.sql`;
`supabase/migrations/0002_transactional_sync.sql` (transactional
`save_books`/`clear_books` sync): its objects exist on the live
project and deny anon — verified Dec 23, 2026 by anonymous probe
(both RPCs and `books_versions` present, permission-denied for
anon). The probe cannot prove the live SQL matches this file
exactly; only a signed-in round-trip can. Any further
schema change still needs explicit owner approval. Preview deployments are not production;
promotion needs independent-tester pass + separate owner approval.
