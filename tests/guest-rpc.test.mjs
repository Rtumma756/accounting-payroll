import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  accountLocalKey,
  canLoadBooks,
  canSyncCloud,
  effectiveUserId,
  guestKey,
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
  const page = readFileSync(new URL("../app/page.tsx", import.meta.url), "utf8");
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

function mockDb(rpcImpl) {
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
      maybeSingle: async () => ({ data: null, error: null }),
      then: (resolve) => resolve({ data: null, error: null, count: 0 }),
    };
    return c;
  };
  return {
    calls,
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
  assert.equal(db.calls.filter((c) => c[0] === "delete").length, 0);

  const legacy = mockDb(async () => ({
    data: null,
    error: { code: "42883", message: "function public.clear_books(text, bigint) does not exist" },
  }));
  await clearCloudData(legacy, "rpc-user-6", "personal");
  assert.equal(cloudUsedLegacyFallback(), true);
  assert.equal(legacy.calls.filter((c) => c[0] === "delete").length, 13); // profiles + 12
});

test("missing-rpc / conflict error classification", () => {
  assert.equal(isMissingRpcError({ code: "PGRST202", message: "x" }), true);
  assert.equal(isMissingRpcError({ code: "42883", message: "x" }), true);
  assert.equal(isMissingRpcError({ message: "Could not find the function public.save_books" }), true);
  assert.equal(isMissingRpcError({ code: "42501", message: "permission denied" }), false);
  assert.equal(isMissingRpcError({ code: "40001", message: "books_version_conflict" }), false);
  assert.equal(isMissingRpcError(null), false);
  assert.equal(isBooksVersionConflict({ message: "books_version_conflict: expected 1" }), true);
  assert.equal(isBooksVersionConflict({ message: "boom" }), false);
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
  assert.doesNotMatch(sql, /p_user/); // no client-supplied user id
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
  assert.match(sql, /grant execute on function public\.save_books\(text, jsonb, bigint\) to authenticated/);
  assert.match(sql, /grant execute on function public\.clear_books\(text, bigint\) to authenticated/);
  assert.match(sql, /revoke all on function public\.save_books\(text, jsonb, bigint\) from public, anon/);
  assert.match(sql, /alter table public\.books_versions enable row level security/);
  assert.match(sql, /alter table public\.books_backups enable row level security/);
  // Honesty: authored, not applied.
  assert.match(sql, /NOT APPLIED/);
});
