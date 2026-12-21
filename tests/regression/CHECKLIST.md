# Regression checklist — Accounting & Payroll

Maps every QUALITY-BAR.md item to how it is checked. Run the automated
suite after each fix or update:

```bash
npm run test:regression
```

`SKIP_LIVE=1 npm run test:regression` runs the offline checks only
(unit + static); the live smoke check is skipped, so a SKIP_LIVE run
is **not** a green gate for shipping.

## Automated (in `tests/regression/run.mjs`)

| QUALITY-BAR item | Automated check |
|---|---|
| Accounting core #1 — trial balance balances | Demo ledger debits == credits (seed data); live trial-balance figure ($124,140.10, diff $0.00, Dec 3, 01:08) is a live check, not reproducible in Node — re-verify in the browser after Books changes |
| Accounting core #2 — demo dummy-only, editable | seedCompany: Demo Consulting Ltd., 19 accounts / 6 invoices / 5 bills / 6 employees |
| Accounting core #10 — no "Invalid Date" | remittanceDueDate Dec → 2027-01-15, Nov → 2026-12-15, Jan → 2026-02-15, no month 13 |
| Payroll #1 — 2026 CRA engine | Nov pay run gross $26,000 / net $19,000; stub arithmetic net = gross − deductions; employer CPP matched, EI ×1.4 |
| Tax #1 — province rates | All 9 tax modes + all 13 province/territory defaults |
| Tax #2 — QC QST on GST-inclusive | $100 QC → $15.47 tax, $115.47 total; ON $100 → $13 / $113; BC $100 → $12 / $112; zero-rated line excluded from tax base |
| Automation #2 — Meals → 5400 | accountForExpenseCategory("Meals") === "5400 Travel & Meals", never Salaries |
| Automation #3 — OFX import + duplicates | OFX sample parses (Tim Hortons −$42.50); findDuplicates flags an identical line |
| Guest #3 — 14-account guest chart | defaultAccounts() returns exactly 14, codes unique, incl. 1000 / 2200 / 5120 |
| Navigation #2 — deep links | resolveInvoiceRef: visible number, case-insensitive, internal id, bill, unknown → null |
| Navigation #1 — Cmd/Ctrl+K palette | Static: CommandPalette + ⌘K/Ctrl+K wiring in app/app/page.tsx |
| Guest #1–2 — IndexedDB persistence + backup | Static: idbPutGuest/idbGetGuest + lib/idb.ts exist; "Download a backup (.json)" + autosave indicator present |
| Navigation #3 — fresh-open rule | Static: "fresh load ALWAYS opens the first page" in app/app/page.tsx |
| Accounting core #6 — invoice lifecycle | Static: "Mark sent" / "Duplicate" / "Record payment" present |
| Payroll #4 — estimates labelled | Static: CRA/PDOC confirm note present |
| Live smoke | Hero homepage HTTP 200 + hero copy; /app HTTP 200; /app?tab=sales&invoice=INV-1001 HTTP 200; root deep link redirects to /app |
| Landing — hero fronts /app | Static: hero links to /app ("Launch app"), free note, 3 steps, closing CTA, ?tab=/?invoice= redirect to /app, reduced-motion rule; app/app/page.tsx exists |
| Benchmark #5 — opening balances are not receipts | Nov 2026 bank in excl. OPEN = $31,301.00, out = $26,518.10, OPEN in = $75,217.10; static: both cash-flow and forecast loops skip ref OPEN |
| Benchmark #6 — negative money form | fmt(-1229) === "-$1,229.00"; fmt(1234.5) === "$1,234.50"; fmt(0) === "$0.00" |
| Benchmark #1–4, #7 — chart, bars, tables, transitions | Static: CashFlowChart uses ResizeObserver + fmtCompact + $ axis tick labels; progress bars show "% of cash" / "% collected" / "% recognised"; Recon aging + Reports T4 tables in .table-responsive; 12× col-12 col-sm-6 in DetailsForm; section fade-in in globals.css |

## Phone tests — never claimed verified from desktop

Run these on his phone after any change touching the area. Record the
date + result in QUALITY-BAR.md when done.

1. **390px overflow + chart legibility** — open the live site on his phone (390px), walk
   all 12 tabs (Overview, Sales, Expenses, Books, Payroll, Planning, Revenue, Bank feeds,
   Automation, Reconciliation, Reports, Setup); every tab must show 0px horizontal overflow,
   the cash-flow chart's month/value labels must be readable, and the Setup date fields must
   show their full "YYYY-MM-DD" placeholder.
   History: FAILED Dec 2 evening (shell ~1161px, ~770px overflow);
   fixed live Dec 2 evening, 7/7 views 0px in desktop live checks.
   Dec 5, 2026: headless 390px audit found Recon +3px and Reports +11px overflow plus the
   illegible chart — fixed; headless re-audit must confirm 0px on all 12 tabs before the
   phone test is called done.
2. **Guided pay run end-to-end** — run Period → Review & adjust →
   Preview & approve on his phone in guest mode with demo data;
   confirm register, stubs and remittance summary all render.
3. **Saved column-mapping profiles** — import a real bank statement
   file (.csv / .ofx / .qfx), save the column mapping, import a second
   file from the same bank and confirm the saved mapping applies in
   one click.
4. **Reconciliation "Create rule from this"** — needs a real statement
   in the books: match a line, create a rule, import the same vendor
   again and confirm it categorises itself.
5. **Signed-in "Continue as" tap-through** — sign in on his phone,
   close, reopen; tap "Continue as <email>" and confirm it enters the
   books (fresh-open rule still lands on the first page first).
6. **Deep-link paste in an active session** — paste
   `/app?tab=sales&invoice=INV-1001` while already in guest mode; expect
   the sign-in screen (fresh-open rule, by design), then re-enter
   guest on the same URL and confirm the invoice dialog opens
   (Northwind Traders, $9,605.00, Paid). A root `?tab=sales&invoice=…`
   link must redirect to the same `/app` URL first.
7. **Hero at 390px** — open the live root URL on his phone: hero,
   preview card, proof strip, feature cards, 3 steps and closing CTA
   all fit with 0px horizontal overflow; "Launch app" opens the app.
7. **Cmd/Ctrl+K on phone** — palette is desktop-keyboard driven;
   confirm the "Quick jump ⌘K" entry point is reachable by touch or
   record it as desktop-only.

## Live-browser re-verification (desktop, after Books/Sales/Payroll changes)

The automated suite cannot drive the UI. After changes to Sales,
Books, Payroll or Automation, re-run the Dec 3, 01:08 click-through
in the live browser (guest, Demo Consulting Ltd.): Sales opens,
trial balance debits = credits with diff $0.00, ⌘K palette opens,
a test expense survives reload, remittance shows "Jan 15, 2027"
(not "Invalid Date"), typing "Meals" selects "5400 Travel & Meals",
and `/app?tab=sales&invoice=INV-1001` opens the invoice dialog.
