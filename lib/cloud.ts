/**
 * Cloud data layer: Supabase Postgres (one table per entity, row-level
 * security so every user only ever sees their own rows) + Supabase Storage
 * for image files.
 *
 * The app keeps its in-memory AppData model exactly as-is; this module
 * translates between AppData and the normalized tables on load/save.
 * Images are NEVER stored as data URLs in the database: the file bytes go
 * to the `attachments` Storage bucket and only the storage path is kept in
 * the `attachments` table. The bucket is PRIVATE, so in-memory
 * Attachment.dataUrl holds a time-limited signed URL (7 days) derived from
 * the storage path — or a local data URL for a freshly attached image that
 * has not been uploaded yet.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPages } from "./pagination";
import type {
  AppData,
  Attachment,
  Bill,
  IncorporationDoc,
  Invoice,
  ProfileDetails,
  ProfileKey,
} from "./types";

export const ATTACHMENTS_BUCKET = "attachments";

type Db = SupabaseClient;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

/**
 * Per-profile write mutex. A save replaces 13 tables one by one; two
 * saves interleaving (debounced sync + Clear/migrate/start-fresh)
 * could leave a mix of old and new tables, or let the older snapshot
 * finish last and overwrite the newer one. Saves and clears for the
 * same user+profile now run strictly one at a time, in call order,
 * so the last call's data is what ends up stored. Different profiles
 * still run in parallel.
 */
const writeChains = new Map<string, Promise<unknown>>();
function serializeWrite<T>(userId: string, profile: ProfileKey, fn: () => Promise<T>): Promise<T> {
  const key = `${userId}:${profile}`;
  const prev = writeChains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  writeChains.set(key, run);
  void run.catch(() => undefined).then(() => {
    if (writeChains.get(key) === run) writeChains.delete(key);
  });
  return run;
}

/**
 * Repair data that predates a field: older local copies (saved before
 * attachments, or before a newer field existed) can have invoices or
 * bills with NO `attachments` array at all. Iterating one then throws
 * "e.attachments is not iterable" and kills the whole sync — which is
 * what happened on Nov 28, 2026. Every load/save path runs through
 * this first so the app never crashes on a missing array again.
 */
export function normalizeAppData(d: AppData): AppData {
  const arr = <T,>(v: T[] | undefined | null): T[] => (Array.isArray(v) ? v : []);
  // Feature data lives in details (see types.ts): older copies predate
  // it, so default every new array to [] here — the same repair rule
  // as invoices/bills above.
  const details = {
    ...d.details,
    budgets: arr(d.details.budgets),
    scenarios: arr(d.details.scenarios),
    revSchedules: arr(d.details.revSchedules),
    bankStatements: arr(d.details.bankStatements),
    reconRecords: arr(d.details.reconRecords),
    periodLocks: arr(d.details.periodLocks),
    savedReports: arr(d.details.savedReports),
    learnedRules: arr(d.details.learnedRules),
  };
  return {
    ...d,
    details,
    customers: arr(d.customers),
    vendors: arr(d.vendors),
    products: arr(d.products),
    accounts: arr(d.accounts),
    employees: arr(d.employees),
    invoices: arr(d.invoices).map((i) => ({
      ...i,
      lines: arr(i.lines),
      attachments: arr(i.attachments),
    })),
    bills: arr(d.bills).map((b) => ({ ...b, attachments: arr(b.attachments) })),
    expenses: arr(d.expenses),
    transactions: arr(d.transactions),
    payRuns: arr(d.payRuns).map((r) => ({ ...r, stubs: arr(r.stubs) })),
    ledger: arr(d.ledger),
  };
}

function rowBase(userId: string, profile: ProfileKey) {
  return { user_id: userId, profile_key: profile };
}

async function replaceTable<T extends Record<string, unknown>>(
  db: Db,
  table: string,
  userId: string,
  profile: ProfileKey,
  rows: T[]
): Promise<void> {
  const del = await db.from(table).delete().eq("user_id", userId).eq("profile_key", profile);
  if (del.error) throw new Error(`Could not clear ${table}: ${del.error.message}`);
  if (rows.length === 0) return;
  const ins = await db.from(table).insert(rows as never);
  if (ins.error) throw new Error(`Could not save ${table}: ${ins.error.message}`);
}

/** Signed URL for an attachment in the private bucket (valid 7 days). */
export async function attachmentSignedUrl(db: Db, storagePath: string): Promise<string> {
  const { data, error } = await db.storage.from(ATTACHMENTS_BUCKET).createSignedUrl(storagePath, 60 * 60 * 24 * 7);
  if (error || !data?.signedUrl) return "";
  return data.signedUrl;
}

/** Backwards-compatible name: resolves to a signed URL. */
export const attachmentPublicUrl = attachmentSignedUrl;

function isDataUrl(u: string): boolean {
  return u.startsWith("data:");
}

/** Upload a freshly attached image (currently a data URL) to Storage. Returns the storage path. */
export async function uploadAttachmentImage(
  db: Db,
  userId: string,
  profile: ProfileKey,
  ownerType: "invoice" | "bill",
  ownerId: string,
  att: Attachment
): Promise<string> {
  const path = `${userId}/${profile}/${ownerType}/${ownerId}/${att.id}.jpg`;
  const res = await fetch(att.dataUrl);
  const blob = await res.blob();
  const up = await db.storage.from(ATTACHMENTS_BUCKET).upload(path, blob, {
    contentType: "image/jpeg",
    upsert: true,
  });
  if (up.error) throw new Error(`Could not upload ${att.name}: ${up.error.message}`);
  return path;
}

/**
 * Load one profile's books from the cloud. Returns null when the account
 * has no data for this profile yet (fresh account → seed it).
 */
export async function loadCloudData(db: Db, userId: string, profile: ProfileKey): Promise<AppData | null> {
  // Every table is loaded through fetchAllPages: an unpaginated select
  // is silently capped at 1,000 rows by PostgREST, and saving that
  // truncated copy back would delete the rest of the books. Ordered by
  // id (ledger: date, then id) so pages are stable.
  const loadTable = <T,>(table: string, orderByDate = false): Promise<T[]> =>
    fetchAllPages<T>(table, async (from, to) => {
      let q = db
        .from(table)
        .select("*", { count: "exact" })
        .eq("user_id", userId)
        .eq("profile_key", profile);
      q = orderByDate ? q.order("date", { ascending: true }).order("id", { ascending: true }) : q.order("id", { ascending: true });
      const res = await q.range(from, to);
      return { data: res.data as T[] | null, error: res.error, count: res.count };
    });
  const [prof, customers, vendors, products, accounts, employees, invoices, bills, expenses, txns, payRuns, ledger, atts] =
    await Promise.all([
      db.from("profiles").select("details").eq("user_id", userId).eq("profile_key", profile).maybeSingle(),
      loadTable<Row>("customers"),
      loadTable<Row>("vendors"),
      loadTable<Row>("products"),
      loadTable<Row>("accounts"),
      loadTable<Row>("employees"),
      loadTable<Row>("invoices"),
      loadTable<Row>("bills"),
      loadTable<Row>("expenses"),
      loadTable<Row>("transactions"),
      loadTable<Row>("pay_runs"),
      loadTable<Row>("ledger_entries", true),
      loadTable<Row>("attachments"),
    ]);
  if (prof.error) throw new Error(`Could not load profiles: ${prof.error.message}`);
  if (!prof.data) return null;
  const details = prof.data.details as ProfileDetails;

  const attsByOwner = new Map<string, Attachment[]>();
  const urlJobs: Promise<void>[] = [];
  for (const a of atts) {
    const att: Attachment = {
      id: a.id,
      name: a.name,
      dataUrl: "",
      addedAt: a.added_at,
      ocrText: a.ocr_text ?? undefined,
      storagePath: a.storage_path ?? undefined,
    };
    if (a.storage_path) {
      urlJobs.push(
        attachmentSignedUrl(db, a.storage_path).then((u) => {
          att.dataUrl = u;
        })
      );
    }
    const key = `${a.owner_type}:${a.owner_id}`;
    const list = attsByOwner.get(key) ?? [];
    list.push(att);
    attsByOwner.set(key, list);
  }
  await Promise.all(urlJobs);

  const data: AppData = {
    details,
    customers: customers.map((c) => ({ id: c.id, name: c.name, email: c.email ?? "", phone: c.phone ?? "", address: c.address ?? "" })),
    vendors: vendors.map((v) => ({ id: v.id, name: v.name, email: v.email ?? "", phone: v.phone ?? "", category: v.category ?? "" })),
    products: products.map((p) => ({ id: p.id, name: p.name, description: p.description ?? "", price: p.price, taxable: p.taxable })),
    accounts: accounts.map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type })),
    employees: employees.map((e) => ({
      id: e.id, name: e.name, email: e.email ?? "", role: e.role ?? "", type: e.type,
      salary: e.salary, hourlyRate: e.hourly_rate, hours: e.hours,
    })),
    invoices: invoices.map((i): Invoice => ({
      id: i.id, number: i.number, customerId: i.customer_id, date: i.date, dueDate: i.due_date,
      lines: (i.lines as Invoice["lines"]) ?? [], subtotal: i.subtotal, hst: i.hst, total: i.total,
      status: i.status, attachments: attsByOwner.get(`invoice:${i.id}`) ?? [], source: i.source ?? undefined,
    })),
    bills: bills.map((b): Bill => ({
      id: b.id, number: b.number, vendorId: b.vendor_id, date: b.date, dueDate: b.due_date,
      description: b.description, subtotal: b.subtotal, hst: b.hst, total: b.total, status: b.status,
      expenseAccount: b.expense_account, attachments: attsByOwner.get(`bill:${b.id}`) ?? [], source: b.source ?? undefined,
    })),
    expenses: expenses.map((e) => ({ id: e.id, date: e.date, description: e.description, category: e.category ?? "", amount: e.amount, account: e.account })),
    transactions: txns.map((t) => ({ id: t.id, date: t.date, account: t.account, description: t.description, amount: t.amount, kind: t.kind, category: t.category ?? "", source: t.source ?? undefined })),
    payRuns: payRuns.map((r) => ({ id: r.id, period: r.period, date: r.date, status: r.status, stubs: (r.stubs as never) ?? [], gross: r.gross, net: r.net })),
    ledger: ledger.map((l) => ({ id: l.id, date: l.date, description: l.description, account: l.account, debit: l.debit, credit: l.credit, ref: l.ref ?? "" })),
  };
  return data;
}

/**
 * Save one profile's books to the cloud. Uploads any attached images that
 * still only exist as data URLs, then replaces each table's rows for this
 * profile. Returns the data with storage paths filled in (callers should
 * keep using the returned copy).
 */
export function saveCloudData(db: Db, userId: string, profile: ProfileKey, data: AppData): Promise<AppData> {
  return serializeWrite(userId, profile, () => saveCloudDataUnlocked(db, userId, profile, data));
}

async function saveCloudDataUnlocked(db: Db, userId: string, profile: ProfileKey, data: AppData): Promise<AppData> {
  // Repair old-format data first (see normalizeAppData): an invoice or
  // bill without an `attachments` array would otherwise throw
  // "e.attachments is not iterable" halfway through the save.
  const raw = normalizeAppData(data);
  // 1. Upload pending images.
  const uploads: { att: Attachment; ownerType: "invoice" | "bill"; ownerId: string }[] = [];
  for (const inv of raw.invoices) {
    for (const a of inv.attachments ?? []) {
      if (!a.storagePath && a.dataUrl && isDataUrl(a.dataUrl)) uploads.push({ att: a, ownerType: "invoice", ownerId: inv.id });
    }
  }
  for (const b of raw.bills) {
    for (const a of b.attachments ?? []) {
      if (!a.storagePath && a.dataUrl && isDataUrl(a.dataUrl)) uploads.push({ att: a, ownerType: "bill", ownerId: b.id });
    }
  }
  const next: AppData = JSON.parse(JSON.stringify(raw));
  for (const u of uploads) {
    const path = await uploadAttachmentImage(db, userId, profile, u.ownerType, u.ownerId, u.att);
    const list =
      u.ownerType === "invoice"
        ? next.invoices.find((i) => i.id === u.ownerId)?.attachments
        : next.bills.find((b) => b.id === u.ownerId)?.attachments;
    const target = list?.find((a) => a.id === u.att.id);
    if (target) {
      target.storagePath = path;
      target.dataUrl = await attachmentSignedUrl(db, path);
    }
  }

  // 2. Upsert the profile row (details).
  const prof = await db.from("profiles").upsert({ ...rowBase(userId, profile), details: next.details, updated_at: new Date().toISOString() });
  if (prof.error) throw new Error(`Could not save profile: ${prof.error.message}`);

  // 3. Replace each child table.
  const base = rowBase(userId, profile);
  await replaceTable(db, "customers", userId, profile, next.customers.map((c) => ({ ...base, ...c })));
  await replaceTable(db, "vendors", userId, profile, next.vendors.map((v) => ({ ...base, ...v })));
  await replaceTable(db, "products", userId, profile, next.products.map((p) => ({ ...base, ...p })));
  await replaceTable(db, "accounts", userId, profile, next.accounts.map((a) => ({ ...base, ...a })));
  await replaceTable(db, "employees", userId, profile, next.employees.map((e) => ({
    ...base, id: e.id, name: e.name, email: e.email, role: e.role, type: e.type,
    salary: e.salary, hourly_rate: e.hourlyRate, hours: e.hours,
  })));
  await replaceTable(db, "invoices", userId, profile, next.invoices.map((i) => ({
    ...base, id: i.id, number: i.number, customer_id: i.customerId, date: i.date, due_date: i.dueDate,
    lines: i.lines, subtotal: i.subtotal, hst: i.hst, total: i.total, status: i.status, source: i.source ?? null,
  })));
  await replaceTable(db, "bills", userId, profile, next.bills.map((b) => ({
    ...base, id: b.id, number: b.number, vendor_id: b.vendorId, date: b.date, due_date: b.dueDate,
    description: b.description, subtotal: b.subtotal, hst: b.hst, total: b.total, status: b.status,
    expense_account: b.expenseAccount, source: b.source ?? null,
  })));
  await replaceTable(db, "expenses", userId, profile, next.expenses.map((e) => ({ ...base, ...e })));
  await replaceTable(db, "transactions", userId, profile, next.transactions.map((t) => ({ ...base, ...t })));
  await replaceTable(db, "pay_runs", userId, profile, next.payRuns.map((r) => ({
    ...base, id: r.id, period: r.period, date: r.date, status: r.status, stubs: r.stubs, gross: r.gross, net: r.net,
  })));
  await replaceTable(db, "ledger_entries", userId, profile, next.ledger.map((l) => ({ ...base, ...l })));
  const attRows = [
    ...next.invoices.flatMap((i) =>
      (i.attachments ?? []).map((a) => ({
        ...base, id: a.id, owner_type: "invoice", owner_id: i.id, name: a.name,
        storage_path: a.storagePath ?? null, size_bytes: null, added_at: a.addedAt, ocr_text: a.ocrText ?? null,
      }))
    ),
    ...next.bills.flatMap((b) =>
      (b.attachments ?? []).map((a) => ({
        ...base, id: a.id, owner_type: "bill", owner_id: b.id, name: a.name,
        storage_path: a.storagePath ?? null, size_bytes: null, added_at: a.addedAt, ocr_text: a.ocrText ?? null,
      }))
    ),
  ];
  await replaceTable(db, "attachments", userId, profile, attRows);
  return next;
}

/** Does the cloud already hold data for this profile? */
export async function hasCloudData(db: Db, userId: string, profile: ProfileKey): Promise<boolean> {
  const res = await db.from("profiles").select("user_id").eq("user_id", userId).eq("profile_key", profile).maybeSingle();
  if (res.error) throw new Error(`Could not check cloud data: ${res.error.message}`);
  return res.data !== null;
}

const CLOUD_TABLES = [
  "profiles", "customers", "vendors", "products", "accounts", "employees",
  "invoices", "bills", "expenses", "transactions", "pay_runs",
  "ledger_entries", "attachments",
] as const;

/**
 * Delete EVERYTHING this profile owns in the cloud — all tables for
 * this profile_key only (the other profile's books are untouched) —
 * plus the attached files in Storage. Used by "Clear all data —
 * start fresh". Storage cleanup is best effort: a leftover file in a
 * private bucket is harmless, and a storage hiccup must never block
 * the books themselves being cleared.
 */
export function clearCloudData(db: Db, userId: string, profile: ProfileKey): Promise<void> {
  return serializeWrite(userId, profile, () => clearCloudDataUnlocked(db, userId, profile));
}

async function clearCloudDataUnlocked(db: Db, userId: string, profile: ProfileKey): Promise<void> {
  for (const table of CLOUD_TABLES) {
    const res = await db.from(table).delete().eq("user_id", userId).eq("profile_key", profile);
    if (res.error) throw new Error(`Could not clear ${table}: ${res.error.message}`);
  }
  try {
    const paths: string[] = [];
    const walk = async (prefix: string): Promise<void> => {
      const { data, error } = await db.storage.from(ATTACHMENTS_BUCKET).list(prefix, { limit: 1000 });
      if (error || !data) return;
      for (const entry of data) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.id === null) await walk(path);
        else paths.push(path);
      }
    };
    await walk(`${userId}/${profile}`);
    for (let i = 0; i < paths.length; i += 100) {
      await db.storage.from(ATTACHMENTS_BUCKET).remove(paths.slice(i, i + 100));
    }
  } catch {
    /* orphaned files stay in the private bucket — harmless */
  }
}

/**
 * Upload an incorporation document to the private `attachments` bucket.
 * The file goes to <user>/<profile>/incorporation/<doc-id>-<name>; only
 * the storage path is kept in the profile details — never the file bytes.
 * Returns the storage path.
 */
export async function uploadProfileDoc(
  db: Db,
  userId: string,
  profile: ProfileKey,
  doc: IncorporationDoc,
  dataUrl: string
): Promise<string> {
  const safeName = doc.name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "document";
  const path = `${userId}/${profile}/incorporation/${doc.id}-${safeName}`;
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  const up = await db.storage.from(ATTACHMENTS_BUCKET).upload(path, blob, {
    contentType: blob.type || "application/octet-stream",
    upsert: true,
  });
  if (up.error) throw new Error(`Could not upload ${doc.name}: ${up.error.message}`);
  return path;
}

/** Remove an incorporation document from the bucket (best effort). */
export async function deleteProfileDoc(db: Db, storagePath: string): Promise<void> {
  await db.storage.from(ATTACHMENTS_BUCKET).remove([storagePath]);
}

/** Signed URL for a profile document in the private bucket (valid 7 days). */
export async function profileDocUrl(db: Db, storagePath: string): Promise<string> {
  const { data, error } = await db.storage.from(ATTACHMENTS_BUCKET).createSignedUrl(storagePath, 60 * 60 * 24 * 7);
  if (error || !data?.signedUrl) return "";
  return data.signedUrl;
}
