import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  accountLocalKey,
  canLoadBooks,
  canSyncCloud,
  cloudSyncBlockKey,
  effectiveUserId,
  guestKey,
  hasLegacyBookRecords,
  isGuestEntry,
  legacyLocalKey,
  payrollGuestBlocked,
  saveTarget,
  shouldOfferLegacyMigration,
} from "../lib/entry.ts";
import {
  BooksVersionConflictError,
  buildBooksPayload,
  clearCloudData,
  cloudUsedLegacyFallback,
  getKnownBooksVersion,
  isBooksVersionConflict,
  isMissingRpcError,
  loadCloudData,
  saveCloudData,
} from "../lib/cloud.ts";
import { emptyData } from "../lib/seed.ts";

/* ---------- guest entry isolation (lib/entry.ts) ---------- */

test("guest entry ignores a stored session user everywhere", () => {
  const stored = "user-stored-1";
  assert.equal(effectiveUserId("guest", stored), null);
  assert.equal(effectiveUserId("account", stored), stored);
  assert.equal(effectiveUserId(null, stored), null);
  assert.equal(canSyncCloud("guest", stored), false);
  assert.equal(canSyncCloud("account", stored), true);
  assert.equal(canSyncCloud(null, stored), false);
  // Load-failure block: even an account entry must not sync the
  // fallback copy over cloud books that failed to load.
  assert.equal(canSyncCloud("account", stored, true), false);
  assert.equal(canSyncCloud("account", stored, false), true);
  assert.equal(cloudSyncBlockKey("u1", "company"), "u1:company");
  assert.notEqual(cloudSyncBlockKey("u1", "company"), cloudSyncBlockKey("u1", "personal"));
  assert.equal(isGuestEntry("guest"), true);
  assert.equal(isGuestEntry("account"), false);
  // Payroll: guest entry is blocked when configured, stored user or not.
  assert.equal(payrollGuestBlocked("guest", true), true);
  assert.equal(payrollGuestBlocked("account", true), false);
  assert.equal(payrollGuestBlocked("guest", false), false); // local mode
});

test("no books load until explicit entry is ready", () => {
  assert.equal(canLoadBooks("loading", "guest", null), false);
  assert.equal(canLoadBooks("auth", "guest", "u1"), false);
  assert.equal(canLoadBooks("auth", "account", "u1"), false);
  assert.equal(canLoadBooks("ready", null, "u1"), false);
  assert.equal(canLoadBooks("ready", "guest", "u1"), true); // stored user ignored
  assert.equal(canLoadBooks("ready", "guest", null), true);
  assert.equal(canLoadBooks("ready", "account", null), false); // wait for session user
  assert.equal(canLoadBooks("ready", "account", "u1"), true);
});

test("save target: guest sessionStorage only, account user-scoped key", () => {
  assert.deepEqual(saveTarget("guest", "u1", "company"), {
    kind: "session",
    key: "ap-guest-company-v1",
  });
  assert.deepEqual(saveTarget("account", "u1", "company"), {
    kind: "local",
    key: "ap-u1-company-v1",
  });
  assert.equal(accountLocalKey("u2", "personal"), "ap-u2-personal-v1");
  assert.notEqual(accountLocalKey("u1", "company"), accountLocalKey("u2", "company"));
  assert.equal(guestKey("personal"), "ap-guest-personal-v1");
  assert.equal(legacyLocalKey("company"), "ap-company-v1");
  assert.equal(saveTarget(null, "u1", "company"), null);
  assert.equal(saveTarget("account", null, "company"), null);
});

test("legacy migration offered only to owner / fresh account safely", () => {
  const base = {
    enteredAs: "account",
    userId: "u1",
    hasCloudData: false,
    hasLegacyRecords: true,
    legacyOwnerId: null,
  };
  assert.equal(shouldOfferLegacyMigration(base), true); // fresh, unclaimed
  assert.equal(shouldOfferLegacyMigration({ ...base, legacyOwnerId: "u1" }), true); // owner
  assert.equal(shouldOfferLegacyMigration({ ...base, legacyOwnerId: "u2" }), false); // other's
  assert.equal(shouldOfferLegacyMigration({ ...base, hasCloudData: true }), false);
  assert.equal(shouldOfferLegacyMigration({ ...base, enteredAs: "guest" }), false);
  assert.equal(shouldOfferLegacyMigration({ ...base, hasLegacyRecords: false }), false);
  assert.equal(shouldOfferLegacyMigration({ ...base, userId: null }), false);
});

test("page wiring: entry state drives load/save/genie/payroll/docs", () => {
  const page = readFileSync(new URL("../app/app/page.tsx", import.meta.url), "utf8");
  assert.match(page, /onLocal=\{enterGuest\}/);
  assert.match(page, /onEnter=\{enterAccount\}/);
  assert.match(page, /canLoadBooks\(authState, enteredAs/);
  assert.match(page, /saveTarget\(enteredAs/);
  assert.match(page, /canSyncCloud\(enteredAs/);
  assert.match(page, /isGuest: isGuestEntry\(enteredAs\)/);
  assert.match(page, /payrollGuestBlockedFor\(enteredAs, supabaseConfigured\)/);
  // Docs/wizard upload identity is account-entry only (2 call sites).
  assert.equal(page.match(/userId=\{accountUser\?\.id \?\? null\}/g)?.length, 2);
  // The unscoped legacy key is never written / used as a fallback:
  // no old KEY()/GUEST_KEY() helpers remain.
  assert.doesNotMatch(page, /\bKEY\(profile\)/);
  assert.doesNotMatch(page, /GUEST_KEY/);
  assert.doesNotMatch(page, /loadProfile\(p\)/);
  // Cloud-error fallback reads this account's scoped copy only.
  assert.match(page, /readAccountProfile\(u\.id, p\) \?\? emptyData\(p\)/);
  // Legacy offer: all-entity detection + claim BEFORE the dialog, so
  // closing it never leaves the copy offerable to another account.
  assert.match(page, /hasLegacyBookRecords\(local\)/);
  assert.match(page, /Claim on the OFFER path[\s\S]*?claimLegacyFor\(u\.id, p\);[\s\S]*?setMigration\(local\)/);
  // Load-error fallback blocks sync (set before fallback is shown),
  // and both the debounce scheduler and syncCloud honour the block.
  assert.match(page, /setSyncBlockedFor\(u\.id, p, true\);[\s\S]*?readAccountProfile\(u\.id, p\)/);
  assert.match(page, /canSyncCloud\(enteredAsRef\.current, u\.id, isSyncBlockedFor\(u\.id, profileAtStart\)\)/);
  assert.match(page, /isSyncBlockedFor\(user\.id, profile\)/);
  assert.match(page, /Sync is paused/);
  // Explicit actions (migrate / start fresh / clear) unblock; a
  // successful load unblocks too.
  assert.ok((page.match(/setSyncBlockedFor\([^)]*, false\)/g) ?? []).length >= 5);
});

test("hasLegacyBookRecords: every entity type counts, empty does not", () => {
  assert.equal(hasLegacyBookRecords(null), false);
  assert.equal(hasLegacyBookRecords(emptyData("company")), false); // currency CAD alone
  for (const key of [
    "customers", "vendors", "products", "accounts", "employees", "invoices",
    "bills", "expenses", "transactions", "payRuns", "ledger",
  ]) {
    const d = emptyData("company");
    d[key].push({ id: "x1" });
    assert.equal(hasLegacyBookRecords(d), true, key);
  }
  const feat = emptyData("company");
  feat.details.budgets = [{ id: "b1" }];
  assert.equal(hasLegacyBookRecords(feat), true, "details.budgets");
  const named = emptyData("company");
  named.details.legalName = "Acme Inc.";
  assert.equal(hasLegacyBookRecords(named), true, "details.legalName");
  const old = emptyData("company");
  delete old.payRuns; // pre-field copy must not throw
  assert.equal(hasLegacyBookRecords(old), false);
});

/* ---------- transactional RPC client (lib/cloud.ts, mocked) ---------- */

function sampleData() {
  const d = emptyData("company");
  d.customers.push({ id: "c1", name: "Cust", email: "", phone: "", address: "" });
  d.invoices.push({
    id: "i1", number: "INV-1", customerId: "c1", date: "2026-12-01", dueDate: "2026-12-31",
    lines: [{ desc: "Work", qty: 1, rate: 100 }], subtotal: 100, hst: 13, total: 113,
    status: "Unpaid",
    attachments: [{
      id: "a1", name: "receipt.jpg", dataUrl: "data:image/jpeg;base64,AAAA",
      addedAt: "2026-12-01", storagePath: "u/company/invoice/i1/a1.jpg",
    }],
  });
  d.ledger.push({
    id: "l1", date: "2026-12-01", description: "INV-1", account: "1100 Accounts Receivable",
    debit: 113, credit: 0, ref: "INV-1",
  });
  return d;
}

function mockDb(rpcImpl, opts = {}) {
  const calls = [];
  const chain = (table) => {
    const c = {
      upsert: async (row) => { calls.push(["upsert", table, row]); return { error: null }; },
      insert: async (rows) => { calls.push(["insert", table, rows]); return { error: null }; },
      delete: () => { calls.push(["delete", table]); return c; },
      select: () => c,
      eq: () => c,
      order: () => c,
      range: async () => ({ data: [], error: null, count: 0 }),
      maybeSingle: async () => opts.maybeSingle?.[table] ?? { data: null, error: null },
      then: (resolve) => resolve({ data: null, error: null, count: 0 }),
    };
    return c;
  };
  return {
    calls,
    auth: {
      getSession: async () => ({
        data: { session: opts.sessionUserId ? { user: { id: opts.sessionUserId } } : null },
      }),
    },
    rpc: async (name, args) => { calls.push(["rpc", name, args]); return rpcImpl(name, args); },
    from: (table) => { calls.push(["from", table]); return chain(table); },
    storage: {
      from: () => ({
        list: async () => ({ data: [], error: null }),
        remove: async () => ({ error: null }),
        createSignedUrl: async () => ({ data: { signedUrl: "https://example.invalid/x" }, error: null }),
        upload: async () => ({ error: null }),
      }),
    },
  };
}

test("payload: details + 12 child tables, no user_id, no attachment bytes", () => {
  const payload = buildBooksPayload(sampleData());
  assert.deepEqual(Object.keys(payload).sort(), [
    "accounts", "attachments", "bills", "customers", "details", "employees",
    "expenses", "invoices", "ledger_entries", "pay_runs", "products",
    "transactions", "vendors",
  ]);
  assert.equal(payload.customers.length, 1);
  assert.equal(payload.invoices[0].customer_id, "c1");
  assert.equal(payload.attachments.length, 1);
  assert.equal(payload.attachments[0].storage_path, "u/company/invoice/i1/a1.jpg");
  const text = JSON.stringify(payload);
  assert.doesNotMatch(text, /user_id|profile_key|dataUrl|base64/);
});

test("save uses save_books RPC and tracks the returned version", async () => {
  let version = 6;
  const db = mockDb(async () => ({ data: ++version, error: null }));
  await saveCloudData(db, "rpc-user-1", "company", sampleData());
  assert.equal(cloudUsedLegacyFallback(), false);
  assert.equal(getKnownBooksVersion("rpc-user-1", "company"), 7);
  const rpcCalls = db.calls.filter((c) => c[0] === "rpc");
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0][1], "save_books");
  assert.equal(rpcCalls[0][2].p_profile, "company");
  assert.equal(rpcCalls[0][2].p_expected_user_id, "rpc-user-1"); // server asserts = auth.uid()
  assert.equal(rpcCalls[0][2].p_expected_version, null); // unknown before first RPC save
  assert.equal(db.calls.filter((c) => c[0] === "from").length, 0); // no legacy writes

  await saveCloudData(db, "rpc-user-1", "company", sampleData());
  const second = db.calls.filter((c) => c[0] === "rpc")[1];
  assert.equal(second[2].p_expected_version, 7); // optimistic check armed
  assert.equal(getKnownBooksVersion("rpc-user-1", "company"), 8);
});

test("save falls back to legacy ONLY on function-missing, flagged", async () => {
  const db = mockDb(async () => ({
    data: null,
    error: { code: "PGRST202", message: "Could not find the function public.save_books" },
  }));
  await saveCloudData(db, "rpc-user-2", "company", sampleData());
  assert.equal(cloudUsedLegacyFallback(), true);
  assert.ok(db.calls.some((c) => c[0] === "upsert" && c[1] === "profiles"));
  assert.ok(db.calls.some((c) => c[0] === "delete" && c[1] === "customers"));
  assert.ok(db.calls.some((c) => c[0] === "insert" && c[1] === "invoices"));
});

test("version conflict and other RPC errors never fall back", async () => {
  const conflict = mockDb(async () => ({
    data: null,
    error: { code: "40001", message: "books_version_conflict: expected 3, current 5" },
  }));
  await assert.rejects(
    saveCloudData(conflict, "rpc-user-3", "company", sampleData()),
    (e) => e instanceof BooksVersionConflictError && /another session/.test(e.message)
  );
  assert.equal(cloudUsedLegacyFallback(), false);
  assert.equal(conflict.calls.filter((c) => c[0] === "from").length, 0);

  const denied = mockDb(async () => ({
    data: null,
    error: { code: "42501", message: "permission denied for function save_books" },
  }));
  await assert.rejects(
    saveCloudData(denied, "rpc-user-4", "company", sampleData()),
    /permission denied/
  );
  assert.equal(denied.calls.filter((c) => c[0] === "from").length, 0);
});

test("clear uses clear_books RPC; missing function falls back flagged", async () => {
  const db = mockDb(async () => ({ data: 11, error: null }));
  await clearCloudData(db, "rpc-user-5", "personal");
  assert.equal(cloudUsedLegacyFallback(), false);
  assert.equal(getKnownBooksVersion("rpc-user-5", "personal"), 11);
  assert.deepEqual(db.calls.filter((c) => c[0] === "rpc").map((c) => c[1]), ["clear_books"]);
  assert.equal(db.calls.find((c) => c[0] === "rpc")[2].p_expected_user_id, "rpc-user-5");
  assert.equal(db.calls.filter((c) => c[0] === "delete").length, 0);

  const legacy = mockDb(async () => ({
    data: null,
    error: { code: "42883", message: "function public.clear_books(text, bigint, uuid) does not exist" },
  }));
  await clearCloudData(legacy, "rpc-user-6", "personal");
  assert.equal(cloudUsedLegacyFallback(), true);
  assert.equal(legacy.calls.filter((c) => c[0] === "delete").length, 13); // profiles + 12
});

test("missing-rpc classification: PGRST202/42883 AND the named function only", () => {
  const save = "save_books";
  assert.equal(isMissingRpcError({ code: "PGRST202", message: "Could not find the function public.save_books(p_profile, p_payload) in the schema cache" }, save), true);
  assert.equal(isMissingRpcError({ code: "42883", message: "function public.save_books(text, jsonb, bigint, uuid) does not exist" }, save), true);
  assert.equal(isMissingRpcError({ code: "PGRST202", message: "x", details: "Searched for public.clear_books" }, "clear_books"), true);
  // Everything else must NOT fall back to legacy writes:
  assert.equal(isMissingRpcError({ code: "PGRST202", message: "x" }, save), false); // unnamed
  assert.equal(isMissingRpcError({ code: "PGRST202", message: "Could not find the function public.clear_books" }, save), false); // other fn
  assert.equal(isMissingRpcError({ code: "42883", message: "function public.books_snapshot(text) does not exist" }, save), false); // inner fn broken
  assert.equal(isMissingRpcError({ code: "PGRST202", message: "Could not find the function public.save_books_backup" }, save), false); // lookalike
  assert.equal(isMissingRpcError({ message: "Could not find the function public.save_books" }, save), false); // no code
  assert.equal(isMissingRpcError({ code: "42501", message: "permission denied for function save_books" }, save), false);
  assert.equal(isMissingRpcError({ code: "40001", message: "books_version_conflict" }, save), false);
  assert.equal(isMissingRpcError(null, save), false);
  assert.equal(isBooksVersionConflict({ message: "books_version_conflict: expected 1" }), true);
  assert.equal(isBooksVersionConflict({ message: "boom" }), false);
});

test("fallback refused for other/inner missing functions (no legacy writes)", async () => {
  for (const [user, error] of [
    ["rpc-user-7", { code: "PGRST202", message: "Could not find the function public.clear_books in the schema cache" }],
    ["rpc-user-8", { code: "42883", message: "function public.books_snapshot(text) does not exist" }],
    ["rpc-user-9", { code: "42501", message: "save_books: expected user does not match authenticated user" }],
  ]) {
    const db = mockDb(async () => ({ data: null, error }));
    await assert.rejects(saveCloudData(db, user, "company", sampleData()), /Could not save books/);
    assert.equal(cloudUsedLegacyFallback(), false, user);
    assert.equal(db.calls.filter((c) => c[0] === "from").length, 0, user);
  }
});

test("session switched to another account: save/clear refuse before any write", async () => {
  const save = mockDb(async () => ({ data: 1, error: null }), { sessionUserId: "someone-else" });
  await assert.rejects(saveCloudData(save, "rpc-user-10", "company", sampleData()), /signed-in account changed/);
  assert.equal(save.calls.length, 0);
  const clear = mockDb(async () => ({ data: 1, error: null }), { sessionUserId: "someone-else" });
  await assert.rejects(clearCloudData(clear, "rpc-user-10", "company"), /signed-in account changed/);
  assert.equal(clear.calls.length, 0);
  // Matching session proceeds.
  const ok = mockDb(async () => ({ data: 3, error: null }), { sessionUserId: "rpc-user-11" });
  await saveCloudData(ok, "rpc-user-11", "company", sampleData());
  assert.equal(getKnownBooksVersion("rpc-user-11", "company"), 3);
});

test("load: existing unversioned books expect version 0, fresh expects null", async () => {
  const details = emptyData("company").details;
  const existing = mockDb(async () => ({ data: null, error: null }), {
    maybeSingle: { profiles: { data: { details }, error: null } },
  });
  const loaded = await loadCloudData(existing, "load-user-1", "company");
  assert.ok(loaded);
  assert.equal(getKnownBooksVersion("load-user-1", "company"), 0); // not null: RPC conflicts on null
  const versioned = mockDb(async () => ({ data: null, error: null }), {
    maybeSingle: {
      profiles: { data: { details }, error: null },
      books_versions: { data: { version: 5 }, error: null },
    },
  });
  await loadCloudData(versioned, "load-user-2", "company");
  assert.equal(getKnownBooksVersion("load-user-2", "company"), 5);
  const fresh = mockDb(async () => ({ data: null, error: null }));
  assert.equal(await loadCloudData(fresh, "load-user-3", "company"), null);
  assert.equal(getKnownBooksVersion("load-user-3", "company"), null); // first save may send null
});

/* ---------- migration 0002 static checks ---------- */

test("migration 0002: invoker, lock, version, backup, forced uid, grants", () => {
  const sql = readFileSync(
    new URL("../supabase/migrations/0002_transactional_sync.sql", import.meta.url),
    "utf8"
  );
  assert.doesNotMatch(sql, /security\s+definer/i);
  assert.ok((sql.match(/security invoker/g) ?? []).length >= 3);
  assert.ok((sql.match(/pg_advisory_xact_lock/g) ?? []).length >= 2);
  assert.ok((sql.match(/v_uid uuid := auth\.uid\(\)/g) ?? []).length >= 2);
  // p_expected_user_id is an assertion (= auth.uid()) in BOTH save and
  // clear; it never selects whose rows are written.
  assert.equal((sql.match(/p_expected_user_id is null or p_expected_user_id <> v_uid/g) ?? []).length, 2);
  assert.equal((sql.match(/expected user does not match authenticated user/g) ?? []).length, 2);
  assert.match(sql, /drop function if exists public\.save_books\(text, jsonb, bigint\);/);
  assert.match(sql, /drop function if exists public\.clear_books\(text, bigint\);/);
  // search_path pinned to public only — pg_temp never in a SET clause.
  assert.equal((sql.match(/set search_path = public\n/g) ?? []).length, 3);
  assert.doesNotMatch(sql, /set search_path[^\n]*pg_temp/);
  // Null expected_version conflicts unless nothing exists (both fns).
  assert.equal((sql.match(/books_version_conflict: expected version required/g) ?? []).length, 2);
  assert.equal((sql.match(/if v_has_books or v_version_exists then/g) ?? []).length, 2);
  for (const t of ["profiles", "customers", "invoices", "ledger_entries", "attachments"]) {
    assert.ok((sql.match(new RegExp(`exists \\(select 1 from public\\.${t}\\s+t where t\\.user_id = v_uid`, "g")) ?? []).length >= 2, t);
  }
  assert.match(sql, /notify pgrst, 'reload schema';/);
  assert.match(sql, /p_profile not in \('company', 'personal'\)/);
  assert.match(sql, /books_version_conflict/);
  assert.match(sql, /create table if not exists public\.books_versions/);
  assert.match(sql, /create table if not exists public\.books_backups/);
  assert.match(sql, /primary key \(user_id, profile_key\)/);
  // Backup snapshot written on save; clear deletes the backup too.
  assert.match(sql, /insert into public\.books_backups/);
  assert.match(sql, /delete from public\.books_backups/);
  // All 12 child tables replaced inside save_books.
  for (const t of [
    "customers", "vendors", "products", "accounts", "employees", "invoices",
    "bills", "expenses", "transactions", "pay_runs", "ledger_entries", "attachments",
  ]) {
    assert.match(sql, new RegExp(`delete from public\\.${t}\\s+where user_id = v_uid`), t);
    assert.match(sql, new RegExp(`insert into public\\.${t} \\(user_id, profile_key,`), t);
  }
  assert.match(sql, /insert into public\.profiles \(user_id, profile_key, details/);
  // Payload validation + authenticated-only execute.
  assert.match(sql, /jsonb_typeof\(p_payload -> v_key\)/);
  assert.match(sql, /grant execute on function public\.save_books\(text, jsonb, bigint, uuid\) to authenticated/);
  assert.match(sql, /grant execute on function public\.clear_books\(text, bigint, uuid\) to authenticated/);
  assert.match(sql, /revoke all on function public\.save_books\(text, jsonb, bigint, uuid\) from public, anon/);
  assert.match(sql, /revoke all on function public\.clear_books\(text, bigint, uuid\) from public, anon/);
  assert.match(sql, /alter table public\.books_versions enable row level security/);
  assert.match(sql, /alter table public\.books_backups enable row level security/);
  // Honesty: objects exist live and deny anon (verified Dec 23,
  // 2026 anon probe); exact live SQL is unproven — never claim more.
  assert.match(sql, /STATUS: objects exist on the live Supabase project and deny anon/);
  assert.doesNotMatch(sql, /STATUS: APPLIED/);
});
