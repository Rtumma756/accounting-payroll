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
  all views reachable) + full desktop + intermediate widths.
- **Labels**: every form label associated with its control (F/WF
  wrappers inject id/htmlFor for single input/select/textarea).

## Proven-good (regression-covered)
Run `npm test` (node:test, no extra deps) — `tests/audit-fix.test.mjs`
+ `tests/guest-rpc.test.mjs`:
- Ledger edit-twice: invoice 100 → 120 → 130 nets AR 130 (no
  double-reversal); delete-after-edit zeroes; re-reverse is a no-op.
- Cloud pagination: loads past PostgREST's 1,000-row cap; refuses an
  incomplete copy (exact-count mismatch) so a save can't delete rows.
- Seed HST identity: ledger HST Payable = Σ invoice HST, ITC = Σ bill
  HST; ledger balanced; cash $80,000 / payroll gross $26,000 / net
  $19,000 targets intact.
- Seed employer share: CPP/CPP2 matched + EI 1.4× posted to payables
  and expensed (5150 Employer Payroll Costs), same as live pay runs.
- Payroll constants: CPP cap $4,230.45/yr, CPP2 $416/yr, EI
  $1,123.07/yr; contractors withheld $0.
- Payroll floors: negative gross/hours/bonus → $0 deductions, $0 net.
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
  mobile nav strip scrolls, forms usable, tap label focuses field.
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
2. Product `taxable` flag not honoured in invoice HST calc.
3. Payroll tax structure simplifications (no ON surtax/health premium,
   monthly annualisation) — estimates only.
4. Premium hero/design pass.
5. Storage owner-read policy in `supabase/schema.sql` must be applied
   to the live Supabase project (owner approval) — repo fix alone does
   not change live policies.
