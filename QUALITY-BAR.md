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
Run `npm test` (node:test, no extra deps) — `tests/audit-fix.test.mjs`:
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

Also gate on: `npx tsc --noEmit`, `npm run lint`, `npm run build`.

## Phone tests (not desktop-verifiable)
- 390px: KPI 2×2, topbar Beta/Demo pills wrap without overflow,
  mobile nav strip scrolls, forms usable, tap label focuses field.
- Real-device sign-in + cloud sync round-trip.

## Known residuals (ranked, not yet fixed)
1. Guest-mode persistence limits (P0-4 from audit).
2. Cloud save is replace-per-table, not a transactional RPC — a crash
   mid-save can leave mixed tables (write mutex prevents interleave,
   not partial failure).
3. Product `taxable` flag not honoured in invoice HST calc.
4. Payroll tax structure simplifications (no ON surtax/health premium,
   monthly annualisation) — estimates only.
5. Premium hero/design pass.
6. Storage owner-read policy in `supabase/schema.sql` must be applied
   to the live Supabase project (owner approval) — repo fix alone does
   not change live policies.
