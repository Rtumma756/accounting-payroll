import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildBooksPayload,
  clearCloudData,
  cloudUsedLegacyFallback,
  loadCloudData,
  normalizeAppData,
  packedDetails,
  saveCloudData,
} from "../lib/cloud.ts";
import { emptyData } from "../lib/seed.ts";
import { DebouncedSyncScheduler } from "../lib/sync-scheduler.ts";

/* Signed-in sync round-trip against a fake Supabase that behaves like
 * PostgREST + the schema in supabase/schema.sql:
 *  - inserts/upserts REJECT unknown columns (PGRST204-style), so a
 *    client field with no table column breaks the legacy save exactly
 *    as it would live;
 *  - save_books/clear_books RPC mode stores the payload the way
 *    migration 0002 does (details + 12 child tables, version bump);
 *  - legacy mode makes the RPC report PGRST202 (migration not
 *    applied) so the flagged replace-per-table path runs.
 * Create -> save -> reopen (load) must preserve every field the UI
 * can set, including the ones with no table column. */

const COLUMNS = {
  profiles: ["user_id", "profile_key", "details", "updated_at"],
  customers: ["user_id", "profile_key", "id", "name", "email", "phone", "address"],
  vendors: ["user_id", "profile_key", "id", "name", "email", "phone", "category"],
  products: ["user_id", "profile_key", "id", "name", "description", "price", "taxable"],
  accounts: ["user_id", "profile_key", "id", "code", "name", "type"],
  employees: ["user_id", "profile_key", "id", "name", "email", "role", "type", "salary", "hourly_rate", "hours"],
  invoices: ["user_id", "profile_key", "id", "number", "customer_id", "date", "due_date", "lines", "subtotal", "hst", "total", "status", "source"],
  bills: ["user_id", "profile_key", "id", "number", "vendor_id", "date", "due_date", "description", "subtotal", "hst", "total", "status", "expense_account", "source"],
  expenses: ["user_id", "profile_key", "id", "date", "description", "category", "amount", "account"],
  transactions: ["user_id", "profile_key", "id", "date", "account", "description", "amount", "kind", "category", "source"],
  pay_runs: ["user_id", "profile_key", "id", "period", "date", "status", "stubs", "gross", "net"],
  ledger_entries: ["user_id", "profile_key", "id", "date", "description", "account", "debit", "credit", "ref"],
  attachments: ["user_id", "profile_key", "id", "owner_type", "owner_id", "name", "storage_path", "size_bytes", "added_at", "ocr_text"],
  books_versions: ["user_id", "profile_key", "version", "updated_at"],
};
const CHILD_TABLES = Object.keys(COLUMNS).filter(
  (t) => t !== "profiles" && t !== "books_versions"
);

function fakeSupabase({ rpcInstalled }) {
  const tables = new Map(Object.keys(COLUMNS).map((t) => [t, []]));
  const uploads = [];
  let version = 0;
  const clone = (v) => JSON.parse(JSON.stringify(v));

  function checkColumns(table, rows) {
    for (const row of rows) {
      for (const key of Object.keys(row)) {
        if (!COLUMNS[table].includes(key)) {
          return {
            code: "PGRST204",
            message: `Could not find the '${key}' column of '${table}' in the schema cache`,
          };
        }
      }
    }
    return null;
  }

  function chain(table) {
    const filters = [];
    const orders = [];
    const match = (row) => filters.every(([col, val]) => row[col] === val);
    const c = {
      select: () => c,
      eq: (col, val) => { filters.push([col, val]); return c; },
      order: (col) => { orders.push(col); return c; },
      range: async (from, to) => {
        let rows = tables.get(table).filter(match);
        for (const col of [...orders].reverse()) {
          rows = [...rows].sort((a, b) => String(a[col]).localeCompare(String(b[col])));
        }
        return { data: clone(rows.slice(from, to + 1)), error: null, count: rows.length };
      },
      maybeSingle: async () => {
        if (table === "books_versions" && !rpcInstalled) {
          return { data: null, error: { code: "PGRST205", message: "Could not find the table 'public.books_versions' in the schema cache" } };
        }
        const row = tables.get(table).find(match);
        return { data: row ? clone(row) : null, error: null };
      },
      upsert: async (row) => {
        const err = checkColumns(table, [row]);
        if (err) return { error: err };
        const rows = tables.get(table);
        const i = rows.findIndex((r) => r.user_id === row.user_id && r.profile_key === row.profile_key);
        if (i >= 0) rows[i] = clone(row); else rows.push(clone(row));
        return { error: null };
      },
      insert: async (rowsIn) => {
        const rows = Array.isArray(rowsIn) ? rowsIn : [rowsIn];
        const err = checkColumns(table, rows);
        if (err) return { error: err };
        tables.get(table).push(...clone(rows));
        return { error: null };
      },
      delete: () => {
        const del = {
          eq: (col, val) => { filters.push([col, val]); return del; },
          then: (resolve) => {
            tables.set(table, tables.get(table).filter((r) => !match(r)));
            resolve({ data: null, error: null });
          },
        };
        return del;
      },
    };
    return c;
  }

  return {
    tables,
    uploads,
    auth: {
      getSession: async () => ({ data: { session: { user: { id: "sync-user" } } } }),
    },
    from: (table) => chain(table),
    rpc: async (name, args) => {
      if (!rpcInstalled) {
        return {
          data: null,
          error: { code: "PGRST202", message: `Could not find the function public.${name} in the schema cache` },
        };
      }
      const { p_profile, p_payload, p_expected_user_id } = args;
      if (p_expected_user_id !== "sync-user") {
        return { data: null, error: { code: "42501", message: `${name}: expected user does not match authenticated user` } };
      }
      if (name === "save_books") {
        for (const t of CHILD_TABLES) {
          const err = checkColumns(t, p_payload[t]);
          if (err) return { data: null, error: err };
        }
        tables.set("profiles", [
          ...tables.get("profiles").filter((r) => !(r.user_id === "sync-user" && r.profile_key === p_profile)),
          { user_id: "sync-user", profile_key: p_profile, details: clone(p_payload.details), updated_at: "2026-12-23T00:00:00Z" },
        ]);
        for (const t of CHILD_TABLES) {
          tables.set(t, [
            ...tables.get(t).filter((r) => !(r.user_id === "sync-user" && r.profile_key === p_profile)),
            ...p_payload[t].map((r) => ({ user_id: "sync-user", profile_key: p_profile, ...clone(r) })),
          ]);
        }
      } else if (name === "clear_books") {
        for (const t of ["profiles", ...CHILD_TABLES]) {
          tables.set(t, tables.get(t).filter((r) => !(r.user_id === "sync-user" && r.profile_key === p_profile)));
        }
      }
      version += 1;
      tables.set("books_versions", [
        { user_id: "sync-user", profile_key: p_profile, version, updated_at: "2026-12-23T00:00:00Z" },
      ]);
      return { data: version, error: null };
    },
    storage: {
      from: () => ({
        upload: async (path) => { uploads.push(path); return { error: null }; },
        createSignedUrl: async (path) => ({ data: { signedUrl: `https://signed.invalid/${path}` }, error: null }),
        list: async () => ({ data: [], error: null }),
        remove: async () => ({ error: null }),
      }),
    },
  };
}

/** Books exercising every field the UI can set that has no DB column. */
function richBooks() {
  const d = emptyData("company");
  d.details.legalName = "Sync Test Inc.";
  d.customers.push({ id: "c1", name: "Cust", email: "c@example.invalid", phone: "", address: "" });
  d.vendors.push({
    id: "v1", name: "Vend", email: "", phone: "", category: "Rent",
    defaultAccount: "5100 Rent",
  });
  d.employees.push({
    id: "e1", name: "Emp", email: "", role: "", type: "salary",
    salary: 5000, hourlyRate: 0, hours: 0,
    payPeriodsPerYear: 26, td1FederalClaim: 0, openingYtdGross: 5000,
  });
  d.invoices.push({
    id: "i1", number: "INV-1001", customerId: "c1", date: "2026-12-01", dueDate: "2026-12-31",
    lines: [{ desc: "Work", qty: 1, rate: 100, taxable: true, tax: "taxable" }],
    subtotal: 100, hst: 5, total: 105, status: "Unpaid",
    taxMode: "gst", taxLabel: "GST 5%", taxRate: 0.05,
    taxComponents: [{ code: "GST", label: "GST", rate: 0.05, amount: 5, recoverable: true, authority: "CRA" }],
    sentAt: "2026-12-02", amountPaid: 40,
    attachments: [{
      id: "a1", name: "inv.jpg", dataUrl: "data:image/jpeg;base64,AAAA",
      addedAt: "2026-12-01", ocrText: "invoice ocr",
    }],
  });
  d.bills.push({
    id: "b1", number: "BILL-2001", vendorId: "v1", date: "2026-12-01", dueDate: "2026-12-31",
    description: "Rent", subtotal: 100, hst: 14.98, total: 114.98, status: "Unpaid",
    expenseAccount: "5100 Rent", attachments: [],
    taxMode: "qc", taxLabel: "GST 5% + QST 9.975%", taxRate: 0.14975,
    taxComponents: [
      { code: "GST", label: "GST", rate: 0.05, amount: 5, recoverable: true, authority: "CRA" },
      { code: "QST", label: "QST", rate: 0.09975, amount: 9.98, recoverable: true, authority: "Revenu Québec" },
    ],
  });
  d.expenses.push({
    id: "x1", date: "2026-12-03", description: "Receipt meal", category: "Meals",
    amount: 112, account: "5400 Travel & Meals", hst: 12,
    taxMode: "bc", taxLabel: "GST 5% + PST 7%", taxRate: 0.12,
    taxComponents: [
      { code: "GST", label: "GST", rate: 0.05, amount: 5, recoverable: true, authority: "CRA" },
      { code: "PST", label: "PST", rate: 0.07, amount: 7, recoverable: false, authority: "BC" },
    ],
    attachments: [{
      id: "a2", name: "receipt.jpg", dataUrl: "data:image/jpeg;base64,BBBB",
      addedAt: "2026-12-03", ocrText: "receipt ocr",
    }],
  });
  d.payRuns.push({
    id: "pr1", period: "Dec 2026", date: "2026-12-15", status: "Approved",
    stubs: [{ employeeId: "e1", name: "Emp", gross: 5000, cpp: 100, cpp2: 0, ei: 50, fedTax: 500, provTax: 200, net: 4150, employerCpp: 100, employerEi: 70 }],
    gross: 5000, net: 4150,
    employerCpp: 100, employerEi: 70, totalRemittance: 1520, remittanceDue: "2027-01-15",
  });
  d.ledger.push({
    id: "l1", date: "2026-12-01", description: "INV-1001", account: "1100 Accounts Receivable",
    debit: 105, credit: 0, ref: "INV-1001",
  });
  return d;
}

function assertRoundTripped(loaded, db, profile = "company") {
  assert.ok(loaded, "books reopen");
  assert.equal(loaded.details.legalName, "Sync Test Inc.");
  // No-column fields must survive save -> reopen:
  assert.equal(loaded.vendors[0].defaultAccount, "5100 Rent", "vendor defaultAccount");
  assert.equal(loaded.invoices[0].amountPaid, 40, "invoice partial payment");
  assert.equal(loaded.invoices[0].sentAt, "2026-12-02", "invoice sentAt");
  assert.equal(loaded.invoices[0].taxMode, "gst", "invoice taxMode");
  assert.equal(loaded.invoices[0].taxLabel, "GST 5%", "invoice taxLabel");
  assert.equal(loaded.invoices[0].taxRate, 0.05, "invoice taxRate");
  assert.equal(loaded.employees[0].payPeriodsPerYear, 26, "employee pay frequency");
  assert.equal(loaded.employees[0].td1FederalClaim, 0, "employee TD1 claim");
  assert.equal(loaded.expenses[0].hst, 12, "expense combined tax");
  // Tax components (Option B) survive via sidecars on both paths:
  assert.deepEqual(
    loaded.invoices[0].taxComponents.map((c) => [c.code, c.amount]),
    [["GST", 5]], "invoice taxComponents");
  assert.equal(loaded.bills[0].taxMode, "qc", "bill taxMode");
  assert.deepEqual(
    loaded.bills[0].taxComponents.map((c) => [c.code, c.amount]),
    [["GST", 5], ["QST", 9.98]], "bill taxComponents");
  assert.equal(loaded.expenses[0].taxMode, "bc", "expense taxMode");
  assert.deepEqual(
    loaded.expenses[0].taxComponents.map((c) => [c.code, c.amount, c.recoverable]),
    [["GST", 5, true], ["PST", 7, false]], "expense taxComponents");
  assert.equal(loaded.payRuns[0].employerCpp, 100, "pay run employer CPP");
  assert.equal(loaded.payRuns[0].employerEi, 70, "pay run employer EI");
  assert.equal(loaded.payRuns[0].totalRemittance, 1520, "pay run remittance");
  assert.equal(loaded.payRuns[0].remittanceDue, "2027-01-15", "pay run remittance due");
  // Attachments: files in Storage, signed URL + OCR text back on reopen.
  const invAtt = loaded.invoices[0].attachments[0];
  assert.equal(invAtt.storagePath, `sync-user/${profile}/invoice/i1/a1.jpg`);
  assert.match(invAtt.dataUrl, /^https:\/\/signed\.invalid\//);
  assert.equal(invAtt.ocrText, "invoice ocr");
  const expAtt = loaded.expenses[0].attachments?.[0];
  assert.ok(expAtt, "expense receipt photo survives sync");
  assert.equal(expAtt.storagePath, `sync-user/${profile}/expense/x1/a2.jpg`);
  assert.match(expAtt.dataUrl, /^https:\/\/signed\.invalid\//);
  assert.equal(expAtt.ocrText, "receipt ocr");
  assert.ok(db.uploads.includes(`sync-user/${profile}/expense/x1/a2.jpg`), "expense image uploaded");
  // No image bytes ever land in the database payload/details.
  assert.doesNotMatch(JSON.stringify([...db.tables.values()]), /base64/);
}

test("signed-in round-trip via save_books RPC preserves every UI field", async () => {
  const db = fakeSupabase({ rpcInstalled: true });
  await saveCloudData(db, "sync-user", "company", richBooks());
  assert.equal(cloudUsedLegacyFallback(), false);
  const loaded = await loadCloudData(db, "sync-user", "company");
  assertRoundTripped(loaded, db);
});

test("signed-in round-trip via legacy fallback (0002 not applied) preserves every UI field", async () => {
  const db = fakeSupabase({ rpcInstalled: false });
  await saveCloudData(db, "sync-user", "personal", richBooks());
  assert.equal(cloudUsedLegacyFallback(), true);
  const loaded = await loadCloudData(db, "sync-user", "personal");
  assertRoundTripped(loaded, db, "personal");
});

test("payload rows carry only real table columns (no unknown-column insert failures)", () => {
  const payload = buildBooksPayload(richBooks());
  for (const t of CHILD_TABLES) {
    for (const row of payload[t]) {
      for (const key of Object.keys(row)) {
        assert.ok(COLUMNS[t].includes(key), `${t}.${key} is not a column`);
      }
    }
  }
  assert.doesNotMatch(JSON.stringify(payload), /dataUrl|base64/);
});

test("cleared no-column fields do not resurrect from a stale details sidecar", async () => {
  const db = fakeSupabase({ rpcInstalled: true });
  await saveCloudData(db, "sync-user", "company", richBooks());
  const loaded = await loadCloudData(db, "sync-user", "company");
  // User clears the partial payment / sent mark / vendor default.
  loaded.invoices[0].amountPaid = undefined;
  loaded.invoices[0].sentAt = undefined;
  loaded.vendors[0].defaultAccount = undefined;
  loaded.employees[0].td1FederalClaim = undefined;
  await saveCloudData(db, "sync-user", "company", loaded);
  const reopened = await loadCloudData(db, "sync-user", "company");
  assert.equal(reopened.invoices[0].amountPaid, undefined);
  assert.equal(reopened.invoices[0].sentAt, undefined);
  assert.equal(reopened.vendors[0].defaultAccount, undefined);
  assert.equal(reopened.employees[0].td1FederalClaim, undefined);
});

test("normalize/pack tolerate a copy with no details object at all", () => {
  const bare = { ...emptyData("company"), details: undefined };
  const normalized = normalizeAppData(bare);
  assert.ok(normalized.details && typeof normalized.details === "object");
  assert.ok(packedDetails(bare));
});

test("clear then save-fresh round-trips (other profile untouched)", async () => {
  const db = fakeSupabase({ rpcInstalled: false });
  await saveCloudData(db, "sync-user", "company", richBooks());
  await saveCloudData(db, "sync-user", "personal", richBooks());
  await clearCloudData(db, "sync-user", "company");
  assert.equal(await loadCloudData(db, "sync-user", "company"), null);
  const personal = await loadCloudData(db, "sync-user", "personal");
  assert.equal(personal.invoices[0].amountPaid, 40);
  await saveCloudData(db, "sync-user", "company", emptyData("company"));
  const fresh = await loadCloudData(db, "sync-user", "company");
  assert.equal(fresh.invoices.length, 0);
});

test("scheduler: edit in other profile never cancels a pending sync", async () => {
  const ran = [];
  const sched = new DebouncedSyncScheduler((key, v) => { ran.push([key, v]); }, 10);
  sched.schedule("u:company", "company-edit");
  sched.schedule("u:personal", "personal-edit"); // used to cancel company
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(ran.sort(), [["u:company", "company-edit"], ["u:personal", "personal-edit"]]);
});

test("scheduler: same key supersedes, cancel/flush are per-key", async () => {
  const ran = [];
  const sched = new DebouncedSyncScheduler((key, v) => { ran.push([key, v]); }, 10);
  sched.schedule("u:company", "old");
  sched.schedule("u:company", "new"); // supersedes old snapshot
  sched.schedule("u:personal", "keep");
  sched.cancel("u:personal");
  await sched.flush("u:company"); // immediate, awaited
  assert.deepEqual(ran, [["u:company", "new"]]);
  assert.equal(sched.has("u:company"), false);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(ran, [["u:company", "new"]]); // nothing fires twice
  sched.schedule("u:company", "a");
  sched.schedule("u:personal", "b");
  await sched.flushAll();
  assert.deepEqual(ran.slice(1).sort(), [["u:company", "a"], ["u:personal", "b"]]);
});

test("scheduler: flush awaits a timer-fired in-flight save, then a newer edit", async () => {
  const ran = [];
  const gates = [];
  const sched = new DebouncedSyncScheduler((key, v) => {
    ran.push([key, v]);
    return new Promise((resolve) => gates.push(resolve));
  }, 5);
  sched.schedule("u:company", "timer-fired");
  await new Promise((r) => setTimeout(r, 25)); // timer fires; save now in flight
  assert.deepEqual(ran, [["u:company", "timer-fired"]]);
  assert.equal(sched.has("u:company"), false); // no longer pending…
  let flushed = false;
  const flushing = sched.flush("u:company").then(() => { flushed = true; });
  sched.schedule("u:company", "newer-edit"); // scheduled during the flush
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(flushed, false); // …but flush still waits for the in-flight save
  gates.shift()(); // release the timer-fired save
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(ran, [["u:company", "timer-fired"], ["u:company", "newer-edit"]]);
  assert.equal(flushed, false); // and for the newer edit it picked up
  gates.shift()();
  await flushing;
  assert.equal(flushed, true);
});

test("scheduler: concurrent flush/flushAll run each save once; edits during flushAll flush too", async () => {
  const counts = new Map();
  const sched = new DebouncedSyncScheduler(async (key, v) => {
    counts.set(v, (counts.get(v) ?? 0) + 1);
    await new Promise((r) => setTimeout(r, 20));
  }, 5);
  sched.schedule("u:company", "a");
  sched.schedule("u:personal", "b");
  const all = Promise.all([sched.flushAll(), sched.flushAll(), sched.flush("u:company")]);
  await new Promise((r) => setTimeout(r, 5));
  sched.schedule("u:personal", "c"); // edit made while flushAll is running
  await all;
  assert.deepEqual([...counts.entries()].sort(), [["a", 1], ["b", 1], ["c", 1]]);
  assert.equal(sched.has("u:company"), false);
  assert.equal(sched.has("u:personal"), false);
});

test("expense photo without a Storage path is never packed or resurrected", () => {
  const data = emptyData("company");
  data.expenses = [{
    id: "exp-1", date: "2026-12-01", description: "Fuel", category: "Travel",
    amount: 50, account: "Travel",
    attachments: [
      { id: "att-local", name: "local.jpg", dataUrl: "data:image/jpeg;base64,AAAA", addedAt: "2026-12-01" },
      { id: "att-cloud", name: "cloud.jpg", dataUrl: "", addedAt: "2026-12-01", storagePath: "u/company/expense/exp-1/att-cloud.jpg" },
    ],
  }];
  const packed = packedDetails(data);
  assert.deepEqual(packed.expenseAttachments["exp-1"].map((a) => a.id), ["att-cloud"]);
  // A stale sidecar entry with no path unpacks to nothing, not a
  // broken empty photo.
  const stale = emptyData("company");
  stale.expenses = [{ id: "exp-1", date: "2026-12-01", description: "Fuel", category: "Travel", amount: 50, account: "Travel" }];
  stale.details = { ...stale.details, expenseAttachments: { "exp-1": [{ id: "att-x", name: "x.jpg", addedAt: "2026-12-01" }] } };
  assert.deepEqual(normalizeAppData(stale).expenses[0].attachments, []);
});

test("page wiring: per-profile debounced sync, flush before load/sign-out", () => {
  const page = readFileSync(new URL("../app/app/page.tsx", import.meta.url), "utf8");
  // One shared timer used to let an edit in the other profile cancel
  // this profile's pending sync (edit lost on next cloud load).
  assert.match(page, /DebouncedSyncScheduler/);
  assert.doesNotMatch(page, /cloudTimer\.current = window\.setTimeout/);
  assert.match(page, /flushCloudSync\(/);
});
