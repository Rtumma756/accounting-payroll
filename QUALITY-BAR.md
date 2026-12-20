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
+ `tests/guest-rpc.test.mjs` + `tests/tax-payroll.test.mjs`:
- Ledger edit-twice: invoice 100 → 120 → 130 nets AR 130 (no
  double-reversal); delete-after-edit zeroes; re-reverse is a no-op.
- Cloud pagination: loads past PostgREST's 1,000-row cap; refuses an
  incomplete copy (exact-count mismatch) so a save can't delete rows.
- Seed HST identity: ledger HST Payable = Σ invoice HST, ITC = Σ bill
  HST; ledger balanced; honest seed — fixed $65,000 opening cash,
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
- Expense ITC split: opt-in HST-included split (net + ITC = paid,
  $113 = $100 + $13), posting debits expense net + HST Receivable
  (ITC); stored ITC clamped so net never negative.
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
  Postgres (PGlite, stubbed auth/storage) — still NOT live-applied.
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
1. Migration 0002 (`save_books`/`clear_books` RPC) is AUTHORED, NOT
   applied to the live Supabase project — owner approval required.
   Until applied, saves use the flagged legacy replace-per-table path
   (a crash mid-save can leave mixed tables; write mutex prevents
   interleave, not partial failure). SQL has static tests + an
   embedded-Postgres (PGlite) execution run; it has NOT been
   executed against the live Supabase project. Apply only together
   with/after the client sending `p_expected_user_id`.
2. Payroll remains an estimate: no RRSP/union/other credits or
   deductions, no taxable benefits, no CPP age/exemption rules,
   one-off bonuses annualised like regular pay, Ontario only.
   Confirm against CRA tables/PDOC before remitting.
3. Expense ITC is a flat 13% split when ticked — no partial-ITC
   (e.g. meals 50%) or other-province rates; user must only tick
   when the receipt supports the claim.
4. Storage owner-read policy in `supabase/schema.sql` must be applied
   to the live Supabase project (owner approval) — repo fix alone does
   not change live policies.
