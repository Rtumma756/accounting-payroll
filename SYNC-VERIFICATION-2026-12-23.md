# Accounting & Payroll — Signed-in Sync Verification (Dec 23, 2026)

- Branch: `accounting-sync-verify-20261223` from production `d20389b`
- Scope: audit/fix/tester branch only. **No promotion, no migration/DDL,
  no sending/contacting, no spending, no GST/PST decision.**
- Production https://accounting-payroll.vercel.app untouched.

## Migration 0002 live status — objects exist, deny anon (docs were stale)

Anonymous probe Dec 23, 2026 (public publishable key from the
production bundle, no session, no write possible):

- `GET /rest/v1/books_versions` → HTTP 401, code `42501`
  "permission denied for table books_versions" (table exists;
  a missing table returns PGRST205).
- `POST /rest/v1/rpc/save_books` and `clear_books` → HTTP 401, code
  `42501` "permission denied for function …" (functions exist and are
  revoked from anon; missing functions return PGRST202).
- Control `GET /rest/v1/profiles` → HTTP 200 `[]` (RLS, no rows anon).

So the 0002 objects exist on the live project and deny anon;
QUALITY-BAR/README/schema/migration header said "authored, not
applied" and are corrected in this branch. The anonymous probe
cannot prove the live SQL matches the migration file exactly —
that needs the signed-in round-trip below.
The flagged legacy replace-per-table path remains only as a fallback
if the RPCs ever go missing.

## Defects found and fixed

1. **Legacy save died on vendor `defaultAccount`** (`lib/cloud.ts`):
   legacy rows spread in-memory objects, so a vendor with a default
   expense account sent an unknown column to PostgREST — the save
   failed *after* the vendors delete, emptying cloud vendors and
   skipping every later table. RPC payload had the same spread.
   Fix: explicit columns for every table; legacy save now writes the
   exact `buildBooksPayload` rows (one mapping, both paths).
2. **No-column fields lost on save → reopen**: vendor
   `defaultAccount`; invoice `taxMode`/`taxLabel`/`taxRate`/`sentAt`/
   `amountPaid` (a part-paid invoice reopened as unpaid-in-full and
   could be paid twice); pay-run `employerCpp`/`employerEi`/
   `totalRemittance`/`remittanceDue`. Fix: packed into
   `profiles.details` sidecars (the existing employeePayroll/
   expenseTax pattern, no DDL), unpacked on load.
3. **Expense receipt photos dropped**: never uploaded, no column,
   attachments table is invoice/bill only — the photo the UI says
   "stays with the expense" vanished on reopen. Fix: upload to the
   private Storage bucket (`<user>/<profile>/expense/<id>/<att>.jpg`),
   metadata + path in a details sidecar, signed URL on load. Image
   bytes never enter the database.
4. **Cleared fields could resurrect** from a stale details sidecar
   (e.g. clearing a TD1 claim). Fix: sidecars are transport-only —
   `normalizeAppData` unpacks then strips them; `packedDetails`
   rebuilds them from the records on every save.
5. **One shared debounce timer** (`app/app/page.tsx`): editing
   Company then Personal within 1.2s cancelled Company's pending
   sync; the next Company load overwrote the browser copy with older
   cloud books. Sign-out also cancelled pending syncs. Fix:
   per-user+profile `DebouncedSyncScheduler`
   (`lib/sync-scheduler.ts`); flush before that profile's cloud load
   and before sign-out; explicit migrate/start-fresh/clear cancels
   only its own profile's pending snapshot.
6. **Legacy clear deleted `profiles` first**: a crash mid-clear left
   orphaned child rows behind a "no cloud books" load. Fix: children
   first, profiles last (same as `clear_books`).
7. `normalizeAppData`/`packedDetails` threw on a copy with no
   `details` object. Fix: repair to empty details.

Already-correct paths re-verified, unchanged: RPC-first with legacy
fallback only on PGRST202/42883 naming that exact function; version
conflict never falls back; expected-user assert + session-switch
refusal; null expected-version only for a genuinely fresh profile
(existing unversioned books expect 0); paginated load with exact-count
refusal; load-failure sync block; guest isolation; per-profile write
mutex; stale-sync result guard.

## Verification (actually run)

- `npm test`: **68/68 pass** (59 baseline + 9 new in
  `tests/cloud-sync-roundtrip.test.mjs`: create → save → reopen
  round-trip on RPC **and** legacy paths against a fake Supabase that
  rejects unknown columns like PostgREST, payload column whitelist,
  cleared-field non-resurrection, clear/other-profile isolation,
  scheduler per-key behaviour, page wiring). The 7 original new tests
  failed before the fix, including the exact legacy
  `Could not save vendors: Could not find the 'defaultAccount' column`
  failure.
- `npm run test:regression`: **94 passed, 0 failed**, including the
  live smoke checks against production (hero, /app, deep link,
  redirect) — production unchanged.
- `npm run lint`: clean. `npx tsc --noEmit`: clean.
  `npm run build`: success (`/`, `/app`, both Genie APIs).

## Not proven / residuals

- No real-account live round-trip: creating a synthetic external
  account / sending confirmation email was out of scope. Live Auth
  session behaviour, RLS/grants as `authenticated`, Storage bucket
  policies, email confirmation, and second-device reopen still need
  the independent tester with a synthetic account on a Preview.
  What is proven live: migration 0002 objects exist and deny anon;
  production pages serve. Everything else is proven against the fake
  Supabase + existing embedded-Postgres RPC tests.
- An edit inside the 1.2s debounce window is lost if the tab closes
  before it fires (browser copy holds it; next cloud load overwrites
  that copy). Flush-on-sign-out/load covers the in-app paths.
- Sign-up confirmation links pin to production
  (`emailRedirectTo`), so Preview sign-ups confirm into production —
  by design in code, noted for the tester.
- Real phone unclaimed.

## Recommendation

Independent tester round on a Preview of this branch: synthetic
account create → edit every record type (incl. part-paid invoice,
vendor default account, expense receipt photo) → sign out/in and
second browser/profile switch → verify reopen fidelity; version
conflict from two tabs; clear + start fresh. Promotion only on
tester pass + Rakesh's separate approval.
