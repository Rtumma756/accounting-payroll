# Accounting & Payroll — Audit Fix QA Report (Dec 21, 2026)

- Branch: `accounting-audit-fix-20261221` from production `85c75db`
- Code commit: `3d200dc` (pushed to origin)
- Preview (READY, target null = Preview, branch alias only):
  https://accounting-payroll-ln2h39dzi-rtumma756.vercel.app
  (deployment `dpl_GDumTfbRps5PueptybrMnH3exyCJ`)
- Production https://accounting-payroll.vercel.app **untouched** — still
  `85c75db` / `dpl_7bN1hstE5ic8Bud7TL1vsqYNSETF`, verified live (no CSP
  header there yet). **No promotion, no migration/DDL.**

## Changes (7 files, no calculation code touched)

1. **Security headers/CSP** (`next.config.ts`, all routes): CSP
   (`default-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`,
   connect-src limited to self + `*.supabase.co` https/wss + Gemini
   https/wss, `wasm-unsafe-eval` + blob workers for pdf.js/tesseract),
   nosniff, X-Frame-Options DENY, Referrer-Policy, Permissions-Policy
   (mic self only), HSTS, COOP/CORP same-origin.
2. **CSRF/abuse guard** (`lib/request-guard.ts`, new): the only mutating
   APIs are the cookie-less Genie POSTs, which burn free-tier quota.
   Both now reject cross-site requests (Origin host must match
   host/x-forwarded-host; Sec-Fetch-Site must be same-origin when sent;
   neither signal → 403).
3. **Body caps**: TTS JSON capped at 16 KiB before parse (413; text
   already capped at 3,000 chars); token route takes no body, declared
   body >1 KiB → 413.
4. **44px touch targets** (`app/globals.css` audit block): `.btn`,
   `.btn-sm`, small form controls, topbar buttons/pills, mobile nav
   links, Genie FAB/more-toggle, phone table action buttons.
5. **Overflow guard**: `overflow-x: clip` on html/body (clip preserves
   sticky), media `max-width: 100%`, on top of existing table/card
   min-width rules.
6. **Honest Beta labels**: landing title/meta/footer now say Beta +
   fictional demo data; "Send invoices" → "Create invoices" (no email
   sending claimed). App Beta/demo pills already present, unchanged.

Untouched by design: all accounting/payroll calculations, GST/PST
decision, transactional sync + storage policy, Supabase schema.
Signed-in sync is **not** claimed verified by this round.

## Verification (actually run)

- `npm test`: **59/59 pass** (52 existing incl. tax/payroll/ledger +
  7 new `tests/security-audit.test.mjs` for guard/caps/headers/CSS).
- `npx tsc --noEmit`: clean. `npm run lint`: clean. `npm run build`:
  success, routes `/`, `/app`, both APIs dynamic.
- Local built server probes: all 8 security headers present;
  cross-site TTS 403; no-Origin TTS 403; same-origin TTS reaches
  handler (503 no local key); oversized TTS 413; cross-site token 403;
  landing shows Beta label.
- Preview live probes: `/` 200 with CSP + X-Frame-Options, Beta label
  present; cross-site TTS 403; same-origin token POST 200 (token key
  returned, value not recorded) — guard does not break real Talk.
- Production live check: no CSP header → production not modified.

## Residuals / not tested

- CSP keeps `script-src/style-src 'unsafe-inline'` (Next inline
  bootstrap + Bootstrap inline styles; nonce CSP would force dynamic
  rendering) — same residual as other Dec 21 audits.
- Genie endpoints remain unauthenticated by design (guest Talk);
  origin guard stops cross-site browser abuse, not a spoofing
  non-browser client. Free-tier quota abuse remains possible.
- 390/768/1280 visual overflow + touch check **not** done in a real
  browser in this round (no browser available to builder); CSS guard
  + existing phone table rules only. Independent tester must verify
  on the Preview, incl. signed-in flows, Genie Talk/TTS, OCR/PDF
  import under CSP, and Supabase sync (not claimed here).
- Real phone unclaimed.

## Rollback

Preview only — nothing to roll back in production. To discard: delete
branch `accounting-audit-fix-20261221` / ignore Preview deployment
`dpl_GDumTfbRps5PueptybrMnH3exyCJ`. If promoted later, rollback target
is production `85c75db` (`dpl_7bN1hstE5ic8Bud7TL1vsqYNSETF`).

## Recommendation

Independent tester round on the Preview (visual widths, signed-in
sync, Talk/TTS, OCR/PDF under CSP); promotion only on tester pass +
Rakesh's separate approval.
