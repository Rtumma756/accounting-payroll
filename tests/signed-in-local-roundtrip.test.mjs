import { test } from "node:test";
import assert from "node:assert/strict";
import { loadCloudData, saveCloudData } from "../lib/cloud.ts";
import {
  accountLocalKey,
  canLoadBooks,
  canSyncCloud,
  effectiveUserId,
  guestKey,
  saveTarget,
} from "../lib/entry.ts";
import { emptyData } from "../lib/seed.ts";

/* Signed-in round-trip harness with SYNTHETIC LOCAL auth (Dec 26,
 * 2026). No credentials, no secrets, no network: the fake below
 * models the parts of Supabase Auth + RLS + the save_books RPC the
 * client depends on —
 *   - signInWithPassword only succeeds for the synthetic registry
 *     (example.invalid addresses, a test-only password string that
 *     exists nowhere else);
 *   - getSession returns the current synthetic session (or null);
 *   - table reads are RLS-scoped: asking for another user's rows
 *     returns nothing, whatever user_id the query names;
 *   - save_books forces user_id = the session user and rejects a
 *     p_expected_user_id that disagrees with the session (42501),
 *     like migration 0002's auth.uid() assert.
 * Entry rules (lib/entry.ts) are exercised with the session the way
 * app/app/page.tsx wires them: guest entry ignores a stored
 * session, account entry loads/syncs only its own books.
 *
 * What this does NOT prove (exact remaining blocker): the hosted
 * Supabase project's real Auth (sign-up, email confirmation,
 * password sign-in), its live RLS policies, and the real-phone
 * flow. Proving those needs an owner-approved synthetic account on
 * the hosted project (provisioning + a real credential — not
 * authorised in this round) or a local Supabase stack. Until then
 * "signed-in cloud round-trip" stays unproven live; this harness
 * proves the client logic end to end against the modelled server
 * contract. */

const CHILD_TABLES = [
  "customers", "vendors", "products", "accounts", "employees",
  "invoices", "bills", "expenses", "transactions", "pay_runs",
  "ledger_entries", "attachments",
];
const clone = (v) => JSON.parse(JSON.stringify(v));

function syntheticSupabase() {
  // Test-only registry. These accounts exist only in this process.
  const registry = new Map([
    ["owner-a@example.invalid", { id: "synthetic-user-a", password: "synthetic-local-only" }],
    ["owner-b@example.invalid", { id: "synthetic-user-b", password: "synthetic-local-only" }],
  ]);
  let sessionUser = null;
  const tables = new Map(
    ["profiles", "books_versions", ...CHILD_TABLES].map((t) => [t, []])
  );
  const versions = new Map();

  function chain(table) {
    const filters = [];
    const orders = [];
    // RLS: rows are visible only to their owner, regardless of the
    // user_id the query asks for. Signed out -> nothing visible.
    const visible = (row) =>
      sessionUser !== null &&
      row.user_id === sessionUser.id &&
      filters.every(([col, val]) => row[col] === val);
    const c = {
      select: () => c,
      eq: (col, val) => { filters.push([col, val]); return c; },
      order: (col) => { orders.push(col); return c; },
      range: async (from, to) => {
        let rows = tables.get(table).filter(visible);
        for (const col of [...orders].reverse()) {
          rows = [...rows].sort((a, b) => String(a[col]).localeCompare(String(b[col])));
        }
        return { data: clone(rows.slice(from, to + 1)), error: null, count: rows.length };
      },
      maybeSingle: async () => {
        const row = tables.get(table).find(visible);
        return { data: row ? clone(row) : null, error: null };
      },
    };
    return c;
  }

  return {
    auth: {
      signInWithPassword: async ({ email, password }) => {
        const rec = registry.get(email);
        if (!rec || rec.password !== password) {
          return { data: { session: null, user: null }, error: { message: "Invalid login credentials" } };
        }
        sessionUser = { id: rec.id, email };
        return { data: { session: { user: sessionUser }, user: sessionUser }, error: null };
      },
      signOut: async () => { sessionUser = null; return { error: null }; },
      getSession: async () => ({
        data: { session: sessionUser ? { user: sessionUser } : null },
      }),
    },
    from: (table) => chain(table),
    rpc: async (name, args) => {
      if (!sessionUser) {
        return { data: null, error: { code: "42501", message: `${name}: not authenticated` } };
      }
      if (args.p_expected_user_id !== sessionUser.id) {
        return {
          data: null,
          error: { code: "42501", message: `${name}: expected user does not match authenticated user` },
        };
      }
      const profile = args.p_profile;
      const mine = (row) => !(row.user_id === sessionUser.id && row.profile_key === profile);
      if (name === "save_books") {
        const payload = args.p_payload;
        tables.set("profiles", [
          ...tables.get("profiles").filter(mine),
          { user_id: sessionUser.id, profile_key: profile, details: clone(payload.details), updated_at: "2026-12-26T00:00:00Z" },
        ]);
        for (const t of CHILD_TABLES) {
          tables.set(t, [
            ...tables.get(t).filter(mine),
            ...payload[t].map((r) => ({ user_id: sessionUser.id, profile_key: profile, ...clone(r) })),
          ]);
        }
      } else if (name === "clear_books") {
        for (const t of ["profiles", ...CHILD_TABLES]) {
          tables.set(t, tables.get(t).filter(mine));
        }
      } else {
        return { data: null, error: { code: "PGRST202", message: `Could not find the function public.${name}` } };
      }
      const key = `${sessionUser.id}:${profile}`;
      const version = (versions.get(key) ?? 0) + 1;
      versions.set(key, version);
      tables.set("books_versions", [
        ...tables.get("books_versions").filter(mine),
        { user_id: sessionUser.id, profile_key: profile, version, updated_at: "2026-12-26T00:00:00Z" },
      ]);
      return { data: version, error: null };
    },
    storage: {
      from: () => ({
        upload: async () => ({ error: null }),
        createSignedUrl: async (path) => ({ data: { signedUrl: `https://signed.invalid/${path}` }, error: null }),
        list: async () => ({ data: [], error: null }),
        remove: async () => ({ error: null }),
      }),
    },
  };
}

function bcBooks(legalName) {
  const d = emptyData("company");
  d.details.legalName = legalName;
  d.customers.push({ id: "c1", name: "Cust", email: "", phone: "", address: "", province: "British Columbia" });
  d.invoices.push({
    id: "i1", number: "INV-2001", customerId: "c1", date: "2026-12-01", dueDate: "2026-12-31",
    lines: [{ desc: "Work", qty: 1, rate: 100, taxable: true, tax: "taxable" }],
    subtotal: 100, hst: 12, total: 112, status: "Unpaid", amountPaid: 12,
    taxMode: "bc", taxLabel: "GST 5% + PST 7%", taxRate: 0.12,
    taxComponents: [
      { code: "GST", label: "GST", rate: 0.05, amount: 5, recoverable: true, authority: "CRA" },
      { code: "PST", label: "PST", rate: 0.07, amount: 7, recoverable: false, authority: "BC" },
    ],
    attachments: [],
  });
  return d;
}

test("synthetic sign-in: wrong password fails, right one opens a session, sign-out closes it", async () => {
  const db = syntheticSupabase();
  const bad = await db.auth.signInWithPassword({
    email: "owner-a@example.invalid", password: "not-the-test-password",
  });
  assert.equal(bad.data.session, null);
  assert.match(bad.error.message, /Invalid login/);
  assert.equal((await db.auth.getSession()).data.session, null);

  const ok = await db.auth.signInWithPassword({
    email: "owner-a@example.invalid", password: "synthetic-local-only",
  });
  assert.equal(ok.error, null);
  assert.equal(ok.data.user.id, "synthetic-user-a");
  assert.equal((await db.auth.getSession()).data.session.user.id, "synthetic-user-a");

  await db.auth.signOut();
  assert.equal((await db.auth.getSession()).data.session, null);
});

test("entry rules with a stored session: guest never touches account books", () => {
  const stored = "synthetic-user-a";
  // Guest entry: stored session ignored for load/save/sync.
  assert.equal(effectiveUserId("guest", stored), null);
  assert.equal(canSyncCloud("guest", stored), false);
  assert.deepEqual(saveTarget("guest", stored, "company"), {
    kind: "session", key: guestKey("company"),
  });
  assert.equal(canLoadBooks("ready", "guest", stored), true);
  // No entry (sign-in card): nothing loads, nothing syncs.
  assert.equal(canLoadBooks("auth", null, stored), false);
  assert.equal(canSyncCloud(null, stored), false);
  assert.equal(saveTarget(null, stored, "company"), null);
  // Account entry: waits for the session user, then own books only.
  assert.equal(canLoadBooks("ready", "account", null), false);
  assert.equal(canLoadBooks("ready", "account", stored), true);
  assert.equal(canSyncCloud("account", stored), true);
  assert.equal(canSyncCloud("account", stored, true), false); // load-failure block
  assert.deepEqual(saveTarget("account", stored, "company"), {
    kind: "local", key: accountLocalKey(stored, "company"),
  });
  assert.notEqual(
    accountLocalKey("synthetic-user-a", "company"),
    accountLocalKey("synthetic-user-b", "company")
  );
});

test("signed-in round-trip: save as A, B sees nothing, reopen as A preserves GST/PST split", async () => {
  const db = syntheticSupabase();

  // A signs in (account entry) and saves company books.
  await db.auth.signInWithPassword({
    email: "owner-a@example.invalid", password: "synthetic-local-only",
  });
  const aId = (await db.auth.getSession()).data.session.user.id;
  assert.equal(canSyncCloud("account", aId), true);
  await saveCloudData(db, aId, "company", bcBooks("Owner A Inc."));

  // Sign out, B signs in: A's books are invisible (RLS), even when
  // the load names A's user id directly.
  await db.auth.signOut();
  await db.auth.signInWithPassword({
    email: "owner-b@example.invalid", password: "synthetic-local-only",
  });
  const bId = (await db.auth.getSession()).data.session.user.id;
  assert.equal(await loadCloudData(db, bId, "company"), null);
  assert.equal(await loadCloudData(db, aId, "company"), null);

  // Session-switch guard: saving A's books while signed in as B is
  // refused before anything is written.
  await assert.rejects(
    () => saveCloudData(db, aId, "company", bcBooks("Hijack Inc.")),
    /signed-in account changed/
  );

  // B saves its own books; profiles stay separate per user.
  await saveCloudData(db, bId, "company", bcBooks("Owner B Inc."));

  // Back to A: the original books reopen intact, GST/PST split and
  // partial payment included — B's save and the refused save
  // changed nothing of A's.
  await db.auth.signOut();
  await db.auth.signInWithPassword({
    email: "owner-a@example.invalid", password: "synthetic-local-only",
  });
  const reopened = await loadCloudData(db, aId, "company");
  assert.equal(reopened.details.legalName, "Owner A Inc.");
  assert.equal(reopened.invoices[0].amountPaid, 12);
  assert.equal(reopened.invoices[0].taxMode, "bc");
  assert.deepEqual(
    reopened.invoices[0].taxComponents.map((c) => [c.code, c.amount, c.authority]),
    [["GST", 5, "CRA"], ["PST", 7, "BC"]]
  );
  assert.equal(reopened.customers[0].province, "British Columbia");

  // Edit + save again as A (version-checked path), reopen once more.
  reopened.invoices[0].amountPaid = 112;
  reopened.invoices[0].status = "Paid";
  await saveCloudData(db, aId, "company", reopened);
  const again = await loadCloudData(db, aId, "company");
  assert.equal(again.invoices[0].amountPaid, 112);
  assert.equal(again.invoices[0].status, "Paid");
});
