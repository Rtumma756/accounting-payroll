# QUALITY-BAR — Accounting & Payroll

Standing rules + proven-good list + regression gate. No fix/update ships
unless the gate is green. Phone-only items are marked as phone tests,
never claimed verified from a desktop check.

## Standing rules
- **Always free**: free tiers only, no paid keys/spending/paywall.
- **Beta honesty**: Beta pill always visible; demo data labelled
  "Demo data — fictional" in the topbar whenever demo books are loaded;
  payroll/HST figures labelled estimates (2026 CRA T4032-ON), verify
  before remitting. Never present mock/simulated behaviour as live.
- **Preview ≠ production**: promotion needs independent-tester pass +
  owner's separate approval. Schema/SQL changes are never applied to the
  live Supabase project without explicit approval.
- **Phone + web**: 390px phone (no overflow/clipping, KPI cards 2×2,
  all 12 views reachable from the phone bottom nav, table
  decision/action column sticky-visible at phone width, cash-flow
  chart labels ≥ ~11px effective at 390px) + tablet + full desktop.
  Premium pass Dec 20: cinematic hero with the real Overview UI
  (fictional demo figures, labelled), calm cards/soft depth,
  consistent section icons, motion off under prefers-reduced-motion,
  Beta/Demo pills persistent in topbar and hero.
- **Labels**: every form label associated with its control (F/WF
  wrappers inject id/htmlFor for single input/select/textarea).

## Proven-good (regression-covered)
Run `npm test` (node:test, no extra deps) — `tests/audit-fix.test.mjs`
+ `tests/guest-rpc.test.mjs` + `tests/tax-payroll.test.mjs`
+ `tests/qa-fix-round.test.mjs`:
- Ledger edit-twice: invoice 100 → 120 → 130 nets AR 130 (no
  double-reversal); delete-after-edit zeroes; re-reverse is a no-op.
- QA fix round (Dec 20): payments post under their own `…-PAY` ref and
  edit reversals exclude payment legs (incl. legacy same-ref), so
  editing after a partial payment never erases cash received; delete
  reverses document + payment; an invoice total can't be edited below
  amountPaid. Guest payroll gate covers Quick draft, every advance and
  delete (not just the guided modal). Bill/expense ITC splits at the
  business province's rate; exact ITC from OCR/records is preserved on
  edit; OCR expense tax is carried as the exact ITC (never dropped to
  $0). suggestCategory is kind-aware (income never gets an expense
  account/category). Saved bank mappings match duplicate headers by
  occurrence. Guest clear awaits the IndexedDB delete (writes
  serialised); duplicate stubs share CPP/EI caps; date-only values are
  timezone-safe; a zero-rated line's Tax-applies box reads unchecked.
- Cloud pagination: loads past PostgREST's 1,000-row cap; refuses an
  incomplete copy (exact-count mismatch) so a save can't delete rows.
- Seed tax identity: ledger GST/HST Payable = Σ invoice tax, ITC =
  Σ bill tax; demo records carry HST components summing to their tax;
  ledger balanced; honest seed — fixed $65,000 opening cash,
  payroll gross $26,000 / net $21,093.57 derived from plain
  calcDeductions (the ~$2,048.42 invented-tax top-up to $19,000 and
  the $80,000 cash plug are removed; stubs asserted equal to live
  stubForAdjusted output).
- Seed employer share: CPP/CPP2 matched + EI 1.4× posted to payables
  and expensed (5150 Employer Payroll Costs), same as live pay runs.
- Payroll constants: CPP cap $4,230.45/yr, CPP2 $416/yr, EI
  $1,123.07/yr; contractors withheld $0.
- Payroll floors: negative gross/hours/bonus → $0 deductions, $0 net;
  Infinity/NaN pay inputs → $0 stub, deductions capped at gross.
- HST taxable flag: per-line/product flag honoured (mixed invoice,
  fully zero-rated = $0 HST, legacy line = taxable); bill HST-applies
  choice; import/OCR honour reviewed HST instead of forced 13%.
- Exact-HST preservation: an imported/OCR HST that differs from the
  13% computation (partial charge, or $0 on taxable-looking lines)
  survives opening/editing an invoice or bill unchanged
  (`storedHstOverride`/`invoiceTotals`/`billTotals` override); it
  clears the moment an amount, line quantity/rate, or taxable flag
  changes. OCR defaults (`ocrHstDefaults`): parsed HST $0/none →
  unticked + lines non-taxable; non-13% parsed HST → exact override;
  exactly 13% → normal ticked behaviour, no override.
- Stale pay-run cap recheck: `refreshPayRun` recomputes a
  Draft/Review/Approved run at its drafted gross against opening YTD
  + all same-year Approved/Paid runs except itself (any date order —
  caps are annual) before Approve/Paid; changed stubs are saved and
  held at current status for review with a plain-language notice,
  an uncured breach blocks outright, a deleted employee's stub is
  cap-trimmed with net made whole, Draft/Review neighbours and
  prior-year runs consume nothing, and the recheck is idempotent.
  Seed December Draft rechecks clean against the November Paid run.
- Expense tax split: opt-in tax-included split by mode components
  ($113 ON = $100 + $13 ITC; BC $112 = $107 expense + $5 GST ITC,
  PST stays cost; QC $114.98 = $100 + $5 ITC + $9.98 ITR), posting
  debits expense net of recoverable tax only; stored tax clamped so
  net never negative.
- GST/PST component split (Option B, Dec 24, 2026): every record's
  tax splits into GST/HST/PST/RST/QST components summing to the
  combined `hst` field, stored via details-JSONB sidecars
  (invoiceExtras/billExtras/expenseTax — no migration/RPC change).
  Invoice posting credits GST/HST Payable / PST Payable / RST
  Payable / QST Payable per component; bill/expense debit expense
  incl. non-recoverable PST/RST, GST/HST Receivable (ITC), QST
  Receivable (ITR). Exact import/OCR tax that doesn't match a mode
  split stays one unsplit component in the legacy HST Payable /
  HST Receivable (ITC) accounts — never an invented split. Legacy
  records derive components on load only when their known mode
  reproduces the stored tax EXACTLY to the cent (no ±$0.01
  tolerance anywhere — derivation, posting, duplicate/recurring
  and sidecar packing all enforce hst = Σ components via
  exactTaxComponents; legacy BC $11.46 with stored tax $1.38 vs
  GST $0.57 + PST $0.80 = $1.37 stays unsplit-exact so a
  duplicate posts AR $12.84 = $11.46 + $1.38 balanced, never
  1¢ out; old QC $15.47 and modeless bills/expenses likewise
  stay unsplit legacy); derived components are display-only and
  never packed to cloud. Reports/dashboard/Genie
  show per-authority rows (CRA GST/HST−ITC, PST/RST to province,
  Revenu Québec QST−ITR, legacy combined line) tying to ledger
  balances. Rates: NS HST 14% (Apr 2025), NB/NL/PEI 15%, QC GST 5%
  + QST 9.975% each on the pre-tax base = 14.975% ($100 → $14.98).
  Covered by tests/tax-components.test.mjs + regression §2d/2g.
- Import/OCR two-tax split (B2, Dec 25, 2026): separate GST/HST/
  PST/RST/QST spreadsheet columns (incl. TPS/TVQ, rates stated in
  headers) and per-tax document/OCR lines become exact components
  summing to the record tax, posting per component (BC bill: GST
  ITC only, PST stays cost; QC: GST ITC + QST ITR) via the same
  sidecars — no migration. A source showing only one combined
  figure (Tax / Sales Tax / GST/HST / GST+PST column, combined
  document line) stays unsplit exact in the legacy accounts; a
  split disagreeing with a stated combined figure falls back to
  the combined figure unsplit and flags the row. Registration-
  number and rate columns are never read as amounts. Review screens
  show/edit each per-tax amount; forms preserve a stored document
  split on description-only edits until amount/tick/mode changes.
  Covered by tests/import-ocr-two-tax.test.mjs.
- Per-line PST taxability + place-of-supply defaulting (Dec 25,
  2026, Preview): a taxable invoice line may opt out of the
  provincial component only (`provincialTaxable: false` in the
  lines JSONB — "GST yes, PST/RST/QST no"); each component is
  charged on its own base, a fully provincial-exempt invoice shows
  GST only (no $0 PST line), components still sum to the record
  tax exactly, and posting credits only the components charged.
  Bills/expenses carry the same flag for the whole purchase
  (billExtras/expenseTax sidecars; a GST-only BC expense backs out
  at 5% with no PST cost, a GST-only bill claims no PST ITC).
  Customers carry a province of supply (customerProvinces sidecar,
  no migration); a new invoice defaults its tax mode from the
  customer's province — explicit field first, else the province
  read from their address (name/abbreviation/postal code, never a
  city guess) — falling back to the business province. Picking a
  mode by hand sticks across customer changes; changing the
  customer re-defaults only an untouched mode and ends exact-tax
  preservation when the mode changes. Legacy lines/records with no
  flag behave exactly as before, and a stored GST-only amount
  without the flag still derives unsplit legacy (no invented
  split). Covered by tests/perline-pst-place-supply.test.mjs +
  regression tax checks.
- Reverse tax split (Dec 25, 2026, Preview): the mirror flag
  `federalTaxable: false` expresses "GST no, PST/RST/QST yes" per
  invoice line (lines JSONB) and for a whole bill/expense
  (billExtras/expenseTax sidecars — no migration). Each component
  keeps its own base; a fully GST-exempt BC invoice shows PST only
  (no $0 GST line), a PST-only bill claims no GST ITC (PST stays
  cost), a QST-only bill/expense still claims the QST ITR, and an
  expense backs out at the provincial rate alone. The flag is
  inert in GST/HST-only modes so switching mode cannot silently
  zero the only tax. A combined exact tax figure splits into
  components only when mode + base + the explicit flags
  deterministically reproduce it; a combined-only document figure
  (e.g. BC combined $7.00, which could be PST-only, partial, or
  another base) stays one honest unsplit component in the legacy
  accounts — never guessed. Covered by
  tests/reverse-split.test.mjs + regression tax checks.
- Payroll T4032 structure: taxable = gross − enhanced CPP deduction;
  BPA/TD1 + Canada employment + base-CPP + EI credits at 14%/5.05%;
  Ontario surtax ($5,818/$7,446), tax reduction, Health Premium
  bands; pay frequency annualisation; TD1 claims + extra tax;
  YTD caps from opening YTD + Approved/Paid same-year runs (CPP2
  band crossing). CRA-style examples: $100k/yr and $75k bi-weekly
  (sources cited in tests/tax-payroll.test.mjs).
- No-schema-change packing: employee TD1/frequency/YTD and expense
  ITC ride in profiles.details JSONB (packedDetails/normalize),
  table rows carry only real columns.
- Lint: `npm run lint` green, 0 errors / 0 warnings.
- Guest isolation: explicit `enteredAs` guest|account entry; guest
  ignores a stored session user for data/save/sync/payroll/Genie/docs
  (sessionStorage only), nothing loads behind the sign-in card,
  account browser copy is user-scoped (`ap-<userid>-<profile>-v1`),
  legacy copy offered only to owner/fresh account, cloud-error
  fallback is user-scoped only.
- Transactional sync client: save/clear try `save_books`/`clear_books`
  RPC (migration 0002) first, legacy replace-per-table ONLY on
  PGRST202/42883 naming that exact function, flagged via
  `cloudUsedLegacyFallback()` + one plain toast; version conflict /
  inner-function-missing / expected-user mismatch never fall back.
  RPC asserts `p_expected_user_id = auth.uid()` (client also refuses
  when the browser session switched account); null
  `p_expected_version` only when no profile/books/version row exist
  (existing unversioned books expect 0, loaded as such). SQL checks:
  invoker (never definer), advisory lock, forced `auth.uid()`,
  `search_path = public` (no pg_temp), profile check, backup
  snapshot, authenticated-only grants, `notify pgrst` reload.
  Migration executed twice + 17 scenario checks in embedded
  Postgres (PGlite, stubbed auth/storage). Live status verified
  Dec 23, 2026 by anonymous probe (public publishable key, no
  session, no write possible): `books_versions` and both RPCs exist
  on the live project (42501 permission-denied for anon, not
  missing-table/function errors) — the 0002 objects exist live and
  deny anon (the probe cannot prove the live SQL matches the file
  exactly); the legacy path is now only a flagged fallback if the
  RPCs vanish.
- Signed-in round-trip fidelity: every UI-set field with no table
  column (vendor defaultAccount, invoice taxMode/taxLabel/taxRate/
  sentAt/amountPaid, pay-run employer/remittance fields, expense
  receipt photos as Storage file + details metadata, employee
  payroll settings, expense ITC) survives create -> save -> reopen
  on BOTH the RPC and legacy paths; payload/legacy rows carry only
  real columns; cleared fields never resurrect from a stale details
  sidecar (sidecars are transport-only, stripped on normalize).
  Covered by tests/cloud-sync-roundtrip.test.mjs (fake Supabase with
  PostgREST-style unknown-column rejection).
- Debounced sync is per user+profile (lib/sync-scheduler.ts): an
  edit in one profile never cancels the other's pending sync;
  pending sync flushes before that profile's cloud load and before
  sign-out; flush/flushAll also await a timer-fired in-flight save
  (tracked per key) and flush edits scheduled during the flush;
  concurrent flushes run each save once; explicit
  migrate/start-fresh/clear cancels only its own profile's pending
  snapshot. Expense-photo metadata without a Storage path is never
  packed or resurrected.
- Legacy offer: claim recorded on the offer path before the dialog;
  `hasLegacyBookRecords` counts every entity type + feature data +
  filled details (empty copy does not count).
- Load-failure guard: cloud load error shows the scoped browser
  copy / empty books with sync BLOCKED per user+profile (banner +
  badge) until a successful load or explicit migrate/start-fresh/
  clear — the fallback can never sync-overwrite the cloud books.

Also gate on: `npx tsc --noEmit`, `npm run lint`, `npm run build`.

## Phone tests (not desktop-verifiable)
- 390px: KPI 2×2, topbar Beta/Demo pills wrap without overflow,
  bottom nav scrolls with all 12 sections, sticky table action
  column, forms usable, tap label focuses field.
- Real-device sign-in + cloud sync round-trip.

## Known residuals (ranked, not yet fixed)
1. Signed-in sync has not yet been exercised end-to-end against the
   live project with a real account session (the 0002 objects
   exist live and deny anon — verified Dec 23, 2026, see above;
   exact live SQL unproven until that signed-in round-trip). Round-trip,
   version-conflict and legacy-fallback behaviour are proven against
   a fake Supabase + embedded Postgres; live Auth/RLS/Storage-policy
   behaviour and a second-device reopen remain for the independent
   tester with a synthetic account. An edit inside the 1.2s debounce
   window is also lost if the tab closes before it fires (browser
   copy holds it, but the next cloud load overwrites that copy).
2. Payroll remains an estimate: no RRSP/union/other credits or
   deductions, no taxable benefits, no CPP age/exemption rules,
   one-off bonuses annualised like regular pay, Ontario only.
   Confirm against CRA tables/PDOC before remitting.
3. Sales-tax limits: per-line provincial taxability and the
   reverse split (Dec 25) express "GST yes, PST/RST/QST no" and
   "GST no, PST/RST/QST yes", and new invoices default from the
   customer's province (place of supply) — but a different
   provincial rate per line and product-level tax defaults still
   cannot be expressed (exact-tax import/OCR or a separate
   invoice is the workaround). A combined-only exact tax figure
   stays unsplit unless mode + base + explicit flags
   deterministically reproduce it. Place-of-supply defaulting does not decide
   registration obligations in another province, and bills/expenses
   still default from the business province (no vendor province).
   No PST/QST registration-number fields, quick method, meals 50%
   ITC limit, small-supplier threshold, or rate effective-dating.
   Import/OCR split (B2) trusts the source's per-tax amounts as
   shown — a mislabelled column (e.g. PST amounts under a GST
   header) imports as labelled; review/mapping correction is the
   guard. Downgrade risk:
   an older build saving the books strips component sidecars
   (totals survive) — ship promptly after tester pass, never run
   old Previews against real books.
4. Storage owner-read policy in `supabase/schema.sql` must be applied
   to the live Supabase project (owner approval) — repo fix alone does
   not change live policies.

---

<!-- Merged Dec 20, 2026: master QUALITY-BAR (Dec 3–6 UAT/regression, 67 checks) preserved below; audit-branch bar above. Both gates must stay green: `npm test` + `npm run test:regression`. -->

# Accounting & Payroll quality bar — the good aspects, kept

This file is the permanent record of what is good about Accounting &
Payroll and must never be lost to a new fix. The items are grouped the
way the work landed: accounting core, payroll, tax, guest mode,
navigation, mobile. Every item is covered by the regression suite in
`tests/regression/`, and no fix or update ships unless the suite is
green. Items that can only be proven on his phone are marked
**phone test** — they are never claimed verified from a desktop check.
Last updated: Dec 6, 2026.

Live: https://accounting-payroll.vercel.app
Repo: `~/workspace/accounting-payroll/repo` (origin `Rtumma756/accounting-payroll`,
HEAD `e9ad8c2` at time of writing). Note: `~/workspace/accounting-payroll-vercel`
is a stale clone — its HEAD (`1941a9e`) predates the Dec 3 Phases 1–3 work
and does not contain it. Do not work there.

## Quality benchmark (user, Dec 5, 2026 — standing, applies to ALL builds)

The ChatGPT "Matter financial intelligence" dashboard (see
`~/workspace/docketca/DOCKETCA-MATTER-PAGE-REVIEW.md` and
`~/workspace/docketca/DOCKETCA-FINANCIAL-INTELLIGENCE.md`) is the quality
bar for every screen, dashboard, report and transition in this app:

1. **Clean typography and hierarchy, generous spacing, restrained
   colour** — one accent + muted neutrals; colour is never the only
   signal (status pills, variance and forecast flags always carry text
   or a sign as well).
2. **A visible value on every bar and segment** — a progress bar or
   chart bar with no readable number next to it fails the bar.
3. **Axes with units** — every chart axis is labelled with its unit
   ($, %, hours); bare gridlines are not an axis.
4. **Every label fully legible at 390px** — no truncated labels, no
   dropped chart labels, no clipped pills, no clipped date placeholders,
   no document overflow (0px at 390px on every tab).
5. **Every figure computed live from the underlying data** — never a
   hard-coded showcase number. Opening balances are starting balances,
   not receipts: they are excluded from the cash-flow chart and the
   Planning forecast (demo: Nov 2026 operating in $31,301.00 / out
   $26,518.10; the $75,217.10 opening balance is not counted as income).
6. **Negative money reads "-$1,229.00"** (sign before the $), never
   "$-1,229.00".
7. **Smooth transitions between screens and states** — tab sections
   fade in on switch; modals and toasts keep their slide-in.

Dec 5, 2026 audit gaps, fixed + live (see the regression suite section
below for the checks that hold them): the cash-flow chart rendered its
labels ~8px tall at 390px with the In/Out values colliding on the bars
and no y-axis units (rewritten as a container-measured SVG with pixel
fonts, $ tick labels, compact "$31K" bar labels with a halo, exact
values in tooltips); the Overview and Revenue progress bars carried no
visible value (each now shows its %); the Recon aging table overflowed
390px by 3px and the Reports T4 table by 11px (both now wrapped in
`.table-responsive`); the cash-balance card promised a "monthly net
cash trend" the sparkline could not draw with one month of data
(caption now conditional); the Setup date inputs clipped "YYYY-MM-DD"
in narrow half-width pairs (pairs now stack on phones); the forecast
projected the one-off opening balance as recurring monthly inflow
(excluded, see item 5 above).

## Accounting core (never drop)

1. **Double-entry, always balanced.** Every journal must balance —
   debits equal credits. Live click-through Dec 3, 01:08 (guest, Demo
   Consulting Ltd.): trial balance debits = credits = $124,140.10,
   diff $0.00. Seed ledger also balances in code (debits = credits =
   $188,818.30, verified from `lib/seed.ts` Dec 3).
2. **Demo books are dummy-only, and every seeded row is editable or
   deletable.** Demo company "Demo Consulting Ltd.": 19 accounts,
   6 invoices, 5 bills, 6 employees, 1 paid November pay run
   (gross $26,000 / net $19,000), cash $80,000, HST collected $4,459 /
   owing $3,305.90. "Reset demo data" restores the seed.
3. **Guest mode never loads the demo automatically.** Demo data appears
   only when the user explicitly chooses "Load demo data".
4. **Sales works end to end.** Invoices with line items, payments post
   to the ledger, customers, products/services; add / edit / delete.
   Live click-through Dec 3, 01:08: Sales PASS.
5. **Books works end to end.** General ledger, full chart of accounts,
   quick "Add transaction". Live click-through Dec 3, 01:08: Books PASS.
6. **Invoice lifecycle has no dead ends** (Phase 1, live Dec 3, 00:34):
   draft invoices offer Edit, Mark sent, Duplicate, Record payment
   (including partial), and Copy link. A draft you can't edit was the
   review's single biggest drop-off point — it must not come back.
7. **Reports balance and export.** P&L, balance-sheet snapshot (with
   balance check), GST/HST net owing, T4-prep totals, custom report
   builder with CSV and print/PDF export. Praised in the Dec 3, 00:13
   guest-mode review.
8. **Reconciliation matches and adds.** Match and Add-as-expense, plus
   "Create rule from this" so the second time the same vendor appears
   it categorises itself (Phase 2). **Phone / real-file test still
   pending** — no statements exist in the demo books, so "create rule"
   could not be exercised live Dec 3, 01:08.
9. **One date format, everywhere.** "Nov 3, 2026" style; the mixed
   "2026-09-24" / "September 24, 2026" formats from the review are
   gone (Phase 2 quick win).
10. **No "Invalid Date" anywhere.** Dec 3, 01:08 regression: "Next
    remittance due Invalid Date" on Automation + Reconciliation (root
    cause: hand-rolled date math producing 2026-13-15 for the December
    pay run). Fixed Dec 3, 01:16 to use `remittanceDueDate`, rendering
    "Jan 15, 2027"; re-verified live Dec 3, 01:17 on Automation,
    Reconciliation (CPP/EI $7,000.00) and Overview. The suite asserts
    `remittanceDueDate("2026-12-15") === "2027-01-15"`.

## Payroll (never drop)

1. **2026 CRA engine.** Pay runs calculate CPP, EI, federal + Ontario
   tax from 2026 CRA tables (T4032-ON); employer share is CPP + CPP2
   matched dollar for dollar, EI at 1.4x the employee premium.
   Praised in the Dec 3, 00:13 review.
2. **Guided pay-run wizard.** Period → Review & adjust → Preview &
   approve, with register, pay stubs, and remittance summary
   (done + live Dec 2 evening). **Phone test still pending** —
   guided pay run end-to-end on his phone has not been run.
3. **Draft → Review → Approve → Paid flow posts to the ledger.**
   A paid run lands in the books; it must not silently stay out.
4. **Payroll figures are labelled estimates.** Every payroll tax
   figure carries the "estimates from 2026 CRA tables — confirm
   against CRA tables / PDOC before remitting" note. Guest mode is
   preview-only. Never present a payroll figure as a filed or
   authoritative CRA amount.

## Tax (never drop)

1. **Province tax, not hardcoded Ontario.** Tax is per-invoice /
   per-line, driven by the business province (`lib/tax.ts`, Phase 1):
   ON HST 13%, AB GST 5%, BC GST 5% + PST 7% (12%), SK GST 5% + PST 6%
   (11%), MB GST 5% + RST 7% (12%), QC GST 5% + QST 9.975% each on
   the pre-tax price (14.975% combined), NS HST 14% (since Apr 1,
   2025), NB/NL/PEI HST 15%, zero-rated and exempt lines at 0%.
   Territories included (GST 5%). Tax splits into components in
   records, ledger and reports (Option B, Dec 24, 2026); PST/RST
   paid is never an ITC, QST is recovered as an ITR.
2. **Quebec math is GST + QST on the pre-tax price** (QST has not
   been charged on the GST-inclusive price since Jan 1, 2013).
   $100 taxable in QC = $14.98 tax ($5.00 GST + $9.98 QST), total
   $114.98 — asserted in the suite. (Pre-Dec-24 code charged
   $15.47; legacy records at that amount stay unsplit.)
3. **HST filing + payroll remittance reminders exist** (Automation
   reminders card, Phase 2). The remittance date on it must be a real
   date (see item 10 under Accounting core).

## Bookkeeping automation (never drop)

1. **Auto-categorisation** — rules + learned rules (2+ hits) + vendor
   defaults, in that priority order; suggestions are shown with a
   reason and the user can change them. Nothing ever posts on its own
   (done + live Dec 2 evening).
2. **Meals maps to 5400 Travel & Meals, never to Salaries.**
   Dec 3, 01:08 bug: the Meals category mapped to "5000 Salaries &
   Wages". Fixed Dec 3, 01:16 (`accountForExpenseCategory`); typing
   "Meals" in the expense form auto-selects "5400 Travel & Meals",
   re-verified live Dec 3, 01:17. Asserted in the suite.
3. **OFX/QFX + CSV + photo-OCR import.** Import copy names .ofx/.qfx
   (Phase 2); OFX parsing, duplicate flags, and recurring detection
   are wired in `lib/automation.ts`. The Dec 3 review's "CSV only"
   claim was wrong — OFX/QFX was already wired; only saved column
   mappings were missing, and those were added in Phase 2.
4. **Saved column-mapping profiles.** A bank-statement mapping can be
   saved and reused so the same bank file imports in one click every
   month (Phase 2). **Still untested** — needs a real statement file;
   the mapping step could not be exercised live Dec 3, 01:08.
5. **Duplicate flags and recurring detection** — imported lines flag
   duplicates against existing transactions, and recurring invoices /
   expenses are detected (with "Create next invoice" for recurring
   invoices).
6. **Receipt → expense OCR queue** (Phase 2). The OCR review card is
   interactive; only accessibility gaps remained at review time.

## Guest mode & persistence (never drop)

1. **Guest books persist in IndexedDB, across tabs and browser
   restarts** (Phase 2, `lib/idb.ts`). Live click-through Dec 3,
   01:08: a test expense survived reload; re-entering guest restored
   the books. Guest data is tab-only no longer.
2. **Autosave indicator + backup.** An autosave indicator sits in the
   header next to the Guest badge, and "Download a backup (.json)"
   exports the books (Phase 2). The sign-in pitch is about sync, not
   about fear of losing work.
3. **Guest starts empty but usable.** A brand-new guest profile gets
   the standard 14-account Canadian chart of accounts
   (1000 Chequing … 5140 Office Expenses) with empty books — no
   hand-building a chart before double-entry works (Phase 1).
   Asserted in the suite (`defaultAccounts()` returns 14).
4. **Value before work.** "Explore with sample data" sits on the
   dashboard and on wizard step 1, and the setup wizard is skippable
   to 3 fields with the rest editable later (Phase 1). The 10-step
   wizard before a single screen of the app was the review's
   highest-impact fix — it must not come back.

## Navigation & deep links (never drop)

1. **Cmd/Ctrl+K command palette** (Phase 2, live Dec 3, 01:05).
   Live click-through Dec 3, 01:08: palette PASS — quick jump to any
   section without the 12-item sidebar.
2. **Deep links work.** `?tab=sales` opens Sales; `?tab=sales&invoice=`
   opens the invoice dialog. The link accepts the visible invoice
   number (`INV-1001`) as well as the internal id, case-insensitive
   (`resolveInvoiceRef`, fixed Dec 3, 01:16). Live re-verification
   Dec 3, 01:17: `?tab=sales&invoice=INV-1001` opens the invoice
   dialog (Northwind Traders, $9,605.00, Paid); internal-id form also
   works. Asserted in the suite.
   **Dec 6, 2026: the app moved to `/app` behind a landing page at `/`.**
   Deep links now live at `/app?tab=…` — a root `?tab=` / `?invoice=`
   URL redirects to `/app` with the same query string, so bookmarked
   and shared invoice links keep working. The suite smoke-checks
   both the `/app` deep link and the root redirect.
3. **Fresh-open rule.** The app always opens on the first page on a
   fresh load and never resumes the last view (requested Dec 2,
   8:19 p.m.; done + live Dec 2; 5/5 live checks pass — reload from
   the Automation tab returns to the first page). A stored Supabase
   session is kept, with one-tap "Continue as <email>".
   **Phone test still pending:** signed-in "Continue as" tap-through
   on his phone (no real session was available to test it with).
4. **Deep-link caveat, by design.** Pasting a deep link into an
   active guest session reloads to the sign-in screen (fresh-open
   rule); re-entering guest on the same URL opens the dialog.
   That is intended behaviour, not a bug — do not "fix" it by
   resuming the last view.

## Mobile (never drop)

1. **390px, 0px overflow, every view.** 390px UAT Dec 2 evening
   FAILED at first (shell ~1161px wide, overflow ~770px; effectively
   unusable on a phone). Fix done + live Dec 2 evening (2 CSS rules:
   flex-child `min-width: 0`, scrolling nav strip); 7/7 views
   0px overflow re-verified on the live site, and 0px overflow again
   in the fresh-open 5/5 checks. **Phone test still pending** — the
   live-browser checks could not resize to 390px, and his phone is
   the only proof the fix holds on a real device.
2. **Mobile-first shell.** Sidebar + topbar, responsive tables,
   modal forms with inline validation and live totals, toast
   confirmations, print-friendly invoices and pay stubs.

## Landing page (front door, live Dec 6, 2026)

Pattern W6 in `~/workspace/design-templates/TEMPLATES.md` (Framer picks
Saasbright for SaaS, Clario for finance dashboards). The root URL `/`
is the hero; the app lives one click away at `/app` ("Launch app").

1. **Hero answers all three questions above the fold** — what it does
   ("Books and payroll, in one place."), who it is for (Canadian small
   business), what to do next ("Launch app").
2. **Proof is real seed data, labelled as sample** — the dashboard
   preview shows Cash $80,000, HST owing $3,305.90, Nov payroll
   $26,000 gross (the demo seed figures, asserted in the suite),
   captioned "Demo Consulting Ltd. — fictional sample data". No
   invented stats.
3. **Three feature cards, visuals over paragraphs** — Invoice & get
   paid / Run payroll / Reports & reconciliation, each with an icon.
4. **How it works in 3 steps** — Set up in minutes → Invoice, pay,
   run payroll → See it all, remit on time.
5. **Free note, twice** — "Free. No paywall, no billing." in the
   closing band and "No card. No sign-up to try" under the hero CTA.
6. **Closing CTA + minimal footer** — "Open your books" → `/app`;
   footer carries the demo-data + CRA/PDOC estimates note.
7. **Mobile-fit, animated entrance** — single-column at 390px, no
   fixed widths; hero blocks fade/slide in staggered, disabled under
   `prefers-reduced-motion`.
8. **Deep links survive the move** — root `?tab=` / `?invoice=`
   redirects to `/app` with the same query string via the
   `redirects()` rules in `next.config.ts` (server-side 307, so it
   works for any client, not just JS browsers — see Navigation #2).
   The Supabase `emailRedirectTo` still points at the root URL —
   deliberately unchanged (auth untouched); a returning sign-in lands
   on the hero and is one "Launch app" tap from the app.

## Accessibility & polish (never drop)

1. **Distinct accessible names.** The 14 Delete buttons and icon-only
   actions carry distinct aria-labels (Phase 2 quick win) — a screen
   reader must not hear the same "Delete" dozens of times.
2. **Modals reset on navigation.** Navigating away clears the modal
   and its stale validation errors (Phase 2 quick win: `goTab`
   clears modal + `setErr` on change). Inline errors must not persist
   after navigating away and back.

## Standing rules (user)

- **Guest preview-only; figures are estimates.** Payroll tax figures
  carry the CRA/PDOC confirm note; nothing in guest mode is a filing.
- **Genie is Talk-only.** Voice, no typing — the same standing rule
  as the other apps (Talk-only rollout, 8 of 9 apps pushed; this app
  included). No typing fallback.
- **Demo data is dummy-only.** Every name, company and figure in the
  demo is fictional sample data.

## Process rule (user, Dec 3)

New fixes must never compromise the basics. Regression test cases run
after EACH fix or any update to hold the good aspects above. The suite
is the gate: no ship without green.

Run it with:

```bash
npm run test:regression
```

It compiles the pure library modules (`lib/tax.ts`, `lib/deeplink.ts`,
`lib/seed.ts`, `lib/automation.ts`) with the repo's own TypeScript and
asserts the money math, the tax rates, the remittance date, the Meals
mapping, the deep-link resolver, the 14-account guest chart and the
balanced demo ledger; it statically checks the app shell still wires
the palette, guest IndexedDB persistence, backup download and modal
reset; it asserts the Dec 5 benchmark wiring — `fmt` negative form,
operating cash-flow derivation excluding opening balances, the
container-measured chart with $ axis labels, visible % on every
progress bar, the two `.table-responsive` wraps, stacked Setup pairs
and the section fade-in; it statically checks the landing page fronts
the app at `/app` (Launch-app CTA, free note, 3 steps, closing CTA,
`?tab=`/`?invoice=` redirect, reduced-motion rule); and it
smoke-checks the live site (hero homepage 200 with hero copy, `/app`
200, the `/app?tab=sales&invoice=INV-1001` deep link 200, and the
root deep link redirecting to `/app`).
`tests/regression/CHECKLIST.md`
maps every item above to its automated check or its phone-test step.
(86 offline checks as of Dec 6, 2026, plus 8 live checks.)

## Still untested — do not claim verified

- Saved column-mapping profiles (needs a real statement file).
- Reconciliation "Create rule from this" (no statements in demo books).
- 390px overflow on his phone (live-browser checks cannot resize).
- Guided pay run end-to-end on his phone.
- Signed-in "Continue as" tap-through on his phone.
- Plaid/Flinks connect flow and an actual statement-file import
  (open since the Nov 29 build).
