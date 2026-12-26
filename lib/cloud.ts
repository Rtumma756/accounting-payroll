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
  EmployeePayrollSettings,
  IncorporationDoc,
  Invoice,
  ProfileDetails,
  ProfileKey,
  TaxComponent,
} from "./types";
import {
  deriveBillComponents,
  deriveExpenseComponents,
  deriveInvoiceComponents,
  exactTaxComponents,
  isTaxProvince,
  sanitizeTaxComponents,
} from "./tax";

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

/* ---------- transactional sync RPC (migration 0002) ----------
 * save_books / clear_books replace profiles + the 12 child tables in
 * ONE Postgres transaction (advisory lock per user+profile, optimistic
 * version check, last-version backup snapshot). The client tries the
 * RPC first and falls back to the legacy replace-per-table path ONLY
 * when the function does not exist yet (migration not applied) — that
 * fallback is flagged via cloudUsedLegacyFallback() so the UI can say
 * so plainly. A version conflict is never retried through the legacy
 * path: that would silently overwrite the other session's books. */

const knownBooksVersions = new Map<string, number>();
const versionKey = (userId: string, profile: ProfileKey) => `${userId}:${profile}`;

/** Last books version this client loaded/saved for user+profile, or
    null when unknown (pre-migration, or never loaded). Sent as
    p_expected_version so a stale tab cannot overwrite newer books.
    0 means "books exist but predate versioning" (loaded profile, no
    books_versions row yet). Null is only legitimate for a profile
    with no cloud books at all — the RPC rejects a null expectation
    when profile/books (or a version row) already exist. */
export function getKnownBooksVersion(userId: string, profile: ProfileKey): number | null {
  return knownBooksVersions.get(versionKey(userId, profile)) ?? null;
}

/** PostgREST may serialise bigint as a JSON number or string. */
function asVersion(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

let legacyFallbackUsed = false;
/** True when the most recent save/clear had to use the legacy
    replace-per-table path because the RPC is not installed yet. */
export function cloudUsedLegacyFallback(): boolean {
  return legacyFallbackUsed;
}

type RpcErrorLike =
  | { code?: string; message?: string; details?: string; hint?: string }
  | null
  | undefined;

/**
 * The ONLY error that may fall back to the legacy path: PostgREST /
 * Postgres reporting that THIS named function does not exist
 * (PGRST202 = not in schema cache, 42883 = undefined_function, and
 * the message/details must name `functionName` itself).
 *
 * Deliberately narrow: a missing INNER function (e.g. books_snapshot
 * broken inside an installed save_books), a PGRST202 for some other
 * function, or any message-only lookalike must NOT fall back — that
 * would mask a broken migration behind non-transactional writes.
 */
export function isMissingRpcError(
  error: RpcErrorLike,
  functionName: "save_books" | "clear_books"
): boolean {
  if (!error) return false;
  if (error.code !== "PGRST202" && error.code !== "42883") return false;
  const text = `${error.message ?? ""} ${error.details ?? ""} ${error.hint ?? ""}`.toLowerCase();
  // Named function, word-boundaried so save_books_backup / xsave_books
  // do not count: "public.save_books(p_profile, ...)" or "save_books".
  return new RegExp(`(^|[^a-z0-9_])${functionName}([^a-z0-9_]|$)`).test(text);
}

/**
 * Fail closed if the browser session now belongs to a different
 * account than the one whose books are being saved/cleared (session
 * switched in another tab). The RPC asserts the same thing server-
 * side via p_expected_user_id; this guard also covers the legacy
 * fallback path, which has no such parameter. Only a positive
 * mismatch blocks — a session-read hiccup defers to the RPC/RLS.
 */
async function assertSessionMatches(db: Db, userId: string): Promise<void> {
  const auth = (db as { auth?: { getSession?: unknown } }).auth;
  if (!auth || typeof auth.getSession !== "function") return;
  let sessionUserId: string | undefined;
  try {
    const res = await (auth.getSession as () => Promise<{
      data?: { session?: { user?: { id?: string } } | null };
    }>).call(auth);
    sessionUserId = res?.data?.session?.user?.id;
  } catch {
    return; // RPC p_expected_user_id assert + RLS remain the guard
  }
  if (sessionUserId && sessionUserId !== userId) {
    throw new Error(
      "The signed-in account changed in this browser — reload and sign in again before saving, " +
        "so these books are not written to the wrong account."
    );
  }
}

/** Optimistic-concurrency conflict raised by save_books/clear_books. */
export function isBooksVersionConflict(error: RpcErrorLike): boolean {
  if (!error) return false;
  return (error.message ?? "").includes("books_version_conflict");
}

export class BooksVersionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BooksVersionConflictError";
  }
}

const PAYROLL_SETTING_KEYS = [
  "payPeriodsPerYear", "td1FederalClaim", "td1OntarioClaim",
  "additionalTaxPerPeriod", "openingYtdGross", "openingYtdCpp",
  "openingYtdCpp2", "openingYtdEi",
] as const;

/** Details as stored in profiles.details JSONB: record fields with
    no table column (no live schema change authorised) ride in
    details keyed by id — employee payroll settings, expense ITC
    splits, vendor default accounts, invoice tax/sent/partial-payment
    fields, pay-run remittance fields and expense receipt-photo
    metadata. The in-memory objects are the source of truth; the
    sidecars are rebuilt from them on every save, so stale entries
    for deleted records — or fields the user cleared — are dropped
    here. normalizeAppData unpacks and strips the sidecars, so they
    never linger in the in-memory/browser copy to resurrect a
    cleared field. Attachment image bytes are NEVER packed: expense
    photos keep only metadata + Storage path (the file is uploaded
    to the bucket before this runs). */
export function packedDetails(d: AppData): ProfileDetails {
  const employeePayroll: Record<string, EmployeePayrollSettings> = {};
  for (const e of d.employees ?? []) {
    const settings: EmployeePayrollSettings = {};
    for (const k of PAYROLL_SETTING_KEYS) {
      if (e[k] !== undefined) settings[k] = e[k];
    }
    if (Object.keys(settings).length > 0) employeePayroll[e.id] = settings;
  }
  // Tax components ride the sidecars (Option B split, no migration).
  // Derived-on-load components are display-only and are NEVER packed:
  // loading pre-split books must not rewrite their storage. A split
  // that doesn't sum to the record's tax EXACTLY is packed as one
  // unsplit component for the exact amount — a sidecar must never
  // persist hst ≠ Σ components (the duplicate-legacy 1¢ bug).
  const packComponents = (components: TaxComponent[] | undefined, hst: number) => {
    if (!components || components.length === 0 || components.some((c) => c.derived)) {
      return undefined;
    }
    const exact = exactTaxComponents(components, hst);
    return exact.length > 0 ? exact : undefined;
  };
  const expenseTax: NonNullable<ProfileDetails["expenseTax"]> = {};
  for (const e of d.expenses ?? []) {
    const entry: NonNullable<ProfileDetails["expenseTax"]>[string] = { hst: e.hst ?? 0 };
    const components = packComponents(e.taxComponents, e.hst ?? 0);
    if (components) entry.taxComponents = components;
    if (e.taxMode !== undefined) entry.taxMode = e.taxMode;
    if (e.taxLabel !== undefined) entry.taxLabel = e.taxLabel;
    if (e.taxRate !== undefined) entry.taxRate = e.taxRate;
    if (e.provincialTaxable !== undefined) entry.provincialTaxable = e.provincialTaxable;
    if (e.federalTaxable !== undefined) entry.federalTaxable = e.federalTaxable;
    if ((e.hst !== undefined && e.hst > 0) || Object.keys(entry).length > 1) {
      expenseTax[e.id] = entry;
    }
  }
  const vendorDefaults: NonNullable<ProfileDetails["vendorDefaults"]> = {};
  for (const v of d.vendors ?? []) {
    if (v.defaultAccount) vendorDefaults[v.id] = { defaultAccount: v.defaultAccount };
  }
  // Customer province (place of supply) has no customers-table
  // column — sidecar only, recognised provinces only, so a cleared
  // or hand-edited value can never resurrect as a tax default.
  const customerProvinces: NonNullable<ProfileDetails["customerProvinces"]> = {};
  for (const c of d.customers ?? []) {
    if (isTaxProvince(c.province)) customerProvinces[c.id] = { province: c.province!.trim() };
  }
  const invoiceExtras: NonNullable<ProfileDetails["invoiceExtras"]> = {};
  for (const i of d.invoices ?? []) {
    const extra: NonNullable<ProfileDetails["invoiceExtras"]>[string] = {};
    if (i.taxMode !== undefined) extra.taxMode = i.taxMode;
    if (i.taxLabel !== undefined) extra.taxLabel = i.taxLabel;
    if (i.taxRate !== undefined) extra.taxRate = i.taxRate;
    if (i.sentAt !== undefined) extra.sentAt = i.sentAt;
    if (i.amountPaid !== undefined) extra.amountPaid = i.amountPaid;
    const components = packComponents(i.taxComponents, i.hst);
    if (components) extra.taxComponents = components;
    if (Object.keys(extra).length > 0) invoiceExtras[i.id] = extra;
  }
  const billExtras: NonNullable<ProfileDetails["billExtras"]> = {};
  for (const b of d.bills ?? []) {
    const extra: NonNullable<ProfileDetails["billExtras"]>[string] = {};
    if (b.taxMode !== undefined) extra.taxMode = b.taxMode;
    if (b.taxLabel !== undefined) extra.taxLabel = b.taxLabel;
    if (b.taxRate !== undefined) extra.taxRate = b.taxRate;
    if (b.provincialTaxable !== undefined) extra.provincialTaxable = b.provincialTaxable;
    if (b.federalTaxable !== undefined) extra.federalTaxable = b.federalTaxable;
    const components = packComponents(b.taxComponents, b.hst);
    if (components) extra.taxComponents = components;
    if (Object.keys(extra).length > 0) billExtras[b.id] = extra;
  }
  const payRunExtras: NonNullable<ProfileDetails["payRunExtras"]> = {};
  for (const r of d.payRuns ?? []) {
    const extra: NonNullable<ProfileDetails["payRunExtras"]>[string] = {};
    if (r.employerCpp !== undefined) extra.employerCpp = r.employerCpp;
    if (r.employerEi !== undefined) extra.employerEi = r.employerEi;
    if (r.totalRemittance !== undefined) extra.totalRemittance = r.totalRemittance;
    if (r.remittanceDue !== undefined) extra.remittanceDue = r.remittanceDue;
    if (Object.keys(extra).length > 0) payRunExtras[r.id] = extra;
  }
  const expenseAttachments: NonNullable<ProfileDetails["expenseAttachments"]> = {};
  for (const e of d.expenses ?? []) {
    // Only photos whose file actually reached Storage are packed:
    // metadata without a path would reopen as a broken empty photo
    // (the bytes are never packed). saveCloudData uploads first, so
    // a pathless photo here was never uploaded and must not sync.
    const atts = (e.attachments ?? [])
      .filter((a) => a.storagePath)
      .map((a) => ({
        id: a.id,
        name: a.name,
        storagePath: a.storagePath,
        addedAt: a.addedAt,
        ocrText: a.ocrText ?? undefined,
      }));
    if (atts.length > 0) expenseAttachments[e.id] = atts;
  }
  return {
    ...(d.details ?? {}),
    employeePayroll,
    expenseTax,
    vendorDefaults,
    customerProvinces,
    invoiceExtras,
    billExtras,
    payRunExtras,
    expenseAttachments,
  } as ProfileDetails;
}

/**
 * The save_books payload: profiles.details plus one array per child
 * table, rows in DB column shape WITHOUT user_id/profile_key (the
 * function forces user_id = auth.uid() and the profile argument, so a
 * client can never write another user's rows) and without attachment
 * bytes/data URLs (files live in Storage; only the path is kept).
 */
export function buildBooksPayload(data: AppData): Record<string, unknown> {
  const d = normalizeAppData(data);
  // Explicit columns only, every table: spreading the in-memory
  // object would carry no-column fields (e.g. vendor.defaultAccount)
  // into the insert — PostgREST rejects unknown columns, which used
  // to kill the whole legacy save after the vendors delete.
  return {
    details: packedDetails(d),
    customers: d.customers.map((c) => ({
      id: c.id, name: c.name, email: c.email, phone: c.phone, address: c.address,
    })),
    vendors: d.vendors.map((v) => ({
      id: v.id, name: v.name, email: v.email, phone: v.phone, category: v.category,
    })),
    products: d.products.map((p) => ({
      id: p.id, name: p.name, description: p.description, price: p.price, taxable: p.taxable,
    })),
    accounts: d.accounts.map((a) => ({
      id: a.id, code: a.code, name: a.name, type: a.type,
    })),
    employees: d.employees.map((e) => ({
      id: e.id, name: e.name, email: e.email, role: e.role, type: e.type,
      salary: e.salary, hourly_rate: e.hourlyRate, hours: e.hours,
    })),
    invoices: d.invoices.map((i) => ({
      id: i.id, number: i.number, customer_id: i.customerId, date: i.date, due_date: i.dueDate,
      lines: i.lines, subtotal: i.subtotal, hst: i.hst, total: i.total, status: i.status,
      source: i.source ?? null,
    })),
    bills: d.bills.map((b) => ({
      id: b.id, number: b.number, vendor_id: b.vendorId, date: b.date, due_date: b.dueDate,
      description: b.description, subtotal: b.subtotal, hst: b.hst, total: b.total, status: b.status,
      expense_account: b.expenseAccount, source: b.source ?? null,
    })),
    // Explicit columns only: expense.hst has no column (it rides in
    // details.expenseTax) and must not reach the table insert.
    expenses: d.expenses.map((e) => ({
      id: e.id, date: e.date, description: e.description,
      category: e.category, amount: e.amount, account: e.account,
    })),
    transactions: d.transactions.map((t) => ({
      id: t.id, date: t.date, account: t.account, description: t.description,
      amount: t.amount, kind: t.kind, category: t.category, source: t.source ?? null,
    })),
    pay_runs: d.payRuns.map((r) => ({
      id: r.id, period: r.period, date: r.date, status: r.status, stubs: r.stubs,
      gross: r.gross, net: r.net,
    })),
    ledger_entries: d.ledger.map((l) => ({
      id: l.id, date: l.date, description: l.description, account: l.account,
      debit: l.debit, credit: l.credit, ref: l.ref,
    })),
    attachments: [
      ...d.invoices.flatMap((i) =>
        (i.attachments ?? []).map((a) => ({
          id: a.id, owner_type: "invoice", owner_id: i.id, name: a.name,
          storage_path: a.storagePath ?? null, size_bytes: null, added_at: a.addedAt,
          ocr_text: a.ocrText ?? null,
        }))
      ),
      ...d.bills.flatMap((b) =>
        (b.attachments ?? []).map((a) => ({
          id: a.id, owner_type: "bill", owner_id: b.id, name: a.name,
          storage_path: a.storagePath ?? null, size_bytes: null, added_at: a.addedAt,
          ocr_text: a.ocrText ?? null,
        }))
      ),
    ],
  };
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
  // A copy with no details object at all (very old / hand-edited)
  // must repair to empty details, not throw and kill the sync.
  const rawDetails = (d.details ?? {}) as ProfileDetails;
  // Feature data lives in details (see types.ts): older copies predate
  // it, so default every new array to [] here — the same repair rule
  // as invoices/bills above.
  const details = {
    ...rawDetails,
    budgets: arr(rawDetails.budgets),
    scenarios: arr(rawDetails.scenarios),
    revSchedules: arr(rawDetails.revSchedules),
    bankStatements: arr(rawDetails.bankStatements),
    reconRecords: arr(rawDetails.reconRecords),
    periodLocks: arr(rawDetails.periodLocks),
    savedReports: arr(rawDetails.savedReports),
    learnedRules: arr(rawDetails.learnedRules),
  };
  // Unpack details-JSONB sidecars (cloud load / older local copies):
  // object fields already present win over the packed copy. The
  // sidecars are then STRIPPED from the in-memory details — they are
  // transport only, rebuilt by packedDetails on save. Keeping them
  // would resurrect a field the user cleared (the object field goes
  // undefined, the stale sidecar would refill it on the next save).
  const employeePayroll = rawDetails.employeePayroll ?? {};
  const expenseTax = rawDetails.expenseTax ?? {};
  const vendorDefaults = rawDetails.vendorDefaults ?? {};
  const customerProvinces = rawDetails.customerProvinces ?? {};
  const invoiceExtras = rawDetails.invoiceExtras ?? {};
  const billExtras = rawDetails.billExtras ?? {};
  const payRunExtras = rawDetails.payRunExtras ?? {};
  const expenseAttachments = rawDetails.expenseAttachments ?? {};
  delete details.employeePayroll;
  delete details.expenseTax;
  delete details.vendorDefaults;
  delete details.customerProvinces;
  delete details.invoiceExtras;
  delete details.billExtras;
  delete details.payRunExtras;
  delete details.expenseAttachments;
  return {
    ...d,
    details,
    customers: arr(d.customers).map((c) => {
      const sidecar = customerProvinces[c.id]?.province;
      const province = isTaxProvince(c.province)
        ? c.province!.trim()
        : isTaxProvince(sidecar)
          ? sidecar!.trim()
          : undefined;
      return { ...c, ...(province ? { province } : { province: undefined }) };
    }),
    vendors: arr(d.vendors).map((v) => ({ ...(vendorDefaults[v.id] ?? {}), ...v })),
    products: arr(d.products),
    accounts: arr(d.accounts),
    employees: arr(d.employees).map((e) => ({ ...(employeePayroll[e.id] ?? {}), ...e })),
    invoices: arr(d.invoices).map((i) => {
      const extra = invoiceExtras[i.id] ?? {};
      const merged: Invoice = {
        ...extra,
        ...i,
        // Explicit merges: an undefined field on the record must not
        // shadow the sidecar copy, and sidecar components are
        // sanitised before they can reach a posting.
        taxMode: i.taxMode ?? extra.taxMode,
        taxLabel: i.taxLabel ?? extra.taxLabel,
        taxRate: i.taxRate ?? extra.taxRate,
        taxComponents:
          sanitizeTaxComponents(i.taxComponents) ?? sanitizeTaxComponents(extra.taxComponents),
        lines: arr(i.lines),
        attachments: arr(i.attachments),
      };
      // Legacy derivation (display/report only, marked derived):
      // known mode reproducing the stored tax → split; else unsplit.
      merged.taxComponents = deriveInvoiceComponents(merged);
      if (merged.taxComponents.length === 0) merged.taxComponents = undefined;
      return merged;
    }),
    bills: arr(d.bills).map((b) => {
      const extra = billExtras[b.id] ?? {};
      const merged: Bill = {
        ...extra,
        ...b,
        taxMode: b.taxMode ?? extra.taxMode,
        taxLabel: b.taxLabel ?? extra.taxLabel,
        taxRate: b.taxRate ?? extra.taxRate,
        taxComponents:
          sanitizeTaxComponents(b.taxComponents) ?? sanitizeTaxComponents(extra.taxComponents),
        provincialTaxable:
          typeof b.provincialTaxable === "boolean"
            ? b.provincialTaxable
            : typeof extra.provincialTaxable === "boolean"
              ? extra.provincialTaxable
              : undefined,
        federalTaxable:
          typeof b.federalTaxable === "boolean"
            ? b.federalTaxable
            : typeof extra.federalTaxable === "boolean"
              ? extra.federalTaxable
              : undefined,
        attachments: arr(b.attachments),
      };
      merged.taxComponents = deriveBillComponents(merged);
      if (merged.taxComponents.length === 0) merged.taxComponents = undefined;
      return merged;
    }),
    expenses: arr(d.expenses).map((e) => {
      const sidecar = expenseTax[e.id];
      const merged = {
        ...e,
        ...(e.hst === undefined && sidecar ? { hst: sidecar.hst } : {}),
        taxMode: e.taxMode ?? sidecar?.taxMode,
        taxLabel: e.taxLabel ?? sidecar?.taxLabel,
        taxRate: e.taxRate ?? sidecar?.taxRate,
        taxComponents:
          sanitizeTaxComponents(e.taxComponents) ?? sanitizeTaxComponents(sidecar?.taxComponents),
        provincialTaxable:
          typeof e.provincialTaxable === "boolean"
            ? e.provincialTaxable
            : typeof sidecar?.provincialTaxable === "boolean"
              ? sidecar.provincialTaxable
              : undefined,
        federalTaxable:
          typeof e.federalTaxable === "boolean"
            ? e.federalTaxable
            : typeof sidecar?.federalTaxable === "boolean"
              ? sidecar.federalTaxable
              : undefined,
      };
      merged.taxComponents = deriveExpenseComponents(merged);
      if (merged.taxComponents.length === 0) merged.taxComponents = undefined;
      return {
        ...merged,
        attachments:
        e.attachments !== undefined
          ? arr(e.attachments)
          : (expenseAttachments[e.id] ?? [])
              // A sidecar entry with no Storage path has no file to
              // show — drop it rather than resurrect a broken photo.
              .filter((a) => a.storagePath)
              .map((a) => ({
                id: a.id,
                name: a.name,
                // Signed URL is filled in by loadCloudData; a local
                // copy that only has the sidecar has no bytes to show
                // until then.
                dataUrl: "",
                addedAt: a.addedAt,
                ocrText: a.ocrText ?? undefined,
                storagePath: a.storagePath ?? undefined,
              })),
      };
    }),
    transactions: arr(d.transactions),
    payRuns: arr(d.payRuns).map((r) => ({
      ...(payRunExtras[r.id] ?? {}),
      ...r,
      stubs: arr(r.stubs),
    })),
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
  ownerType: "invoice" | "bill" | "expense",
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
  const [prof, customers, vendors, products, accounts, employees, invoices, bills, expenses, txns, payRuns, ledger, atts, ver] =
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
      // Books version for the optimistic-concurrency check on save.
      // Pre-migration the table does not exist — that error is ignored
      // (version unknown → save sends no expectation and the RPC, once
      // installed, establishes version 1).
      db.from("books_versions").select("version").eq("user_id", userId).eq("profile_key", profile).maybeSingle(),
    ]);
  if (prof.error) throw new Error(`Could not load profiles: ${prof.error.message}`);
  const loadedVersion = !ver.error && ver.data ? asVersion(ver.data.version) : null;
  if (loadedVersion !== null) {
    knownBooksVersions.set(versionKey(userId, profile), loadedVersion);
  } else if (!ver.error && prof.data) {
    // Books exist but predate versioning (no books_versions row):
    // expectation is version 0, NOT null — a null expectation is
    // only valid when no profile/books exist, and the RPC now
    // conflicts otherwise. First save establishes version 1; a
    // second tab still holding 0 then conflicts as it should.
    knownBooksVersions.set(versionKey(userId, profile), 0);
  } else if (!ver.error) {
    knownBooksVersions.delete(versionKey(userId, profile));
  }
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
  // Unpack details sidecars (employee payroll, expense ITC, vendor
  // defaults, invoice extras, pay-run extras, expense photos).
  const normalized = normalizeAppData(data);
  // Expense receipt photos live in Storage with metadata in the
  // details sidecar (attachments table is invoice/bill only) — fill
  // in signed URLs the same way invoice/bill attachments get them.
  const expenseUrlJobs: Promise<void>[] = [];
  for (const e of normalized.expenses) {
    for (const a of e.attachments ?? []) {
      if (a.storagePath && !a.dataUrl) {
        expenseUrlJobs.push(
          attachmentSignedUrl(db, a.storagePath).then((u) => {
            a.dataUrl = u;
          })
        );
      }
    }
  }
  await Promise.all(expenseUrlJobs);
  return normalized;
}

/**
 * Save one profile's books to the cloud. Uploads any attached images that
 * still only exist as data URLs, then saves via the transactional
 * save_books RPC (migration 0002), falling back to legacy
 * replace-per-table ONLY when that function is not installed yet
 * (flagged via cloudUsedLegacyFallback()). Returns the data with
 * storage paths filled in (callers should keep using the returned copy).
 */
export function saveCloudData(db: Db, userId: string, profile: ProfileKey, data: AppData): Promise<AppData> {
  return serializeWrite(userId, profile, () => saveCloudDataUnlocked(db, userId, profile, data));
}

async function saveCloudDataUnlocked(db: Db, userId: string, profile: ProfileKey, data: AppData): Promise<AppData> {
  await assertSessionMatches(db, userId);
  // Repair old-format data first (see normalizeAppData): an invoice or
  // bill without an `attachments` array would otherwise throw
  // "e.attachments is not iterable" halfway through the save.
  const raw = normalizeAppData(data);
  // 1. Upload pending images (invoice, bill AND expense receipts —
  // expense photos used to be dropped here entirely, so a signed-in
  // user's receipt vanished on reopen despite the UI promising it
  // stays with the expense).
  const uploads: { att: Attachment; ownerType: "invoice" | "bill" | "expense"; ownerId: string }[] = [];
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
  for (const e of raw.expenses) {
    for (const a of e.attachments ?? []) {
      if (!a.storagePath && a.dataUrl && isDataUrl(a.dataUrl)) uploads.push({ att: a, ownerType: "expense", ownerId: e.id });
    }
  }
  const next: AppData = JSON.parse(JSON.stringify(raw));
  for (const u of uploads) {
    const path = await uploadAttachmentImage(db, userId, profile, u.ownerType, u.ownerId, u.att);
    const list =
      u.ownerType === "invoice"
        ? next.invoices.find((i) => i.id === u.ownerId)?.attachments
        : u.ownerType === "bill"
          ? next.bills.find((b) => b.id === u.ownerId)?.attachments
          : next.expenses.find((e) => e.id === u.ownerId)?.attachments;
    const target = list?.find((a) => a.id === u.att.id);
    if (target) {
      target.storagePath = path;
      target.dataUrl = await attachmentSignedUrl(db, path);
    }
  }

  // 2. Transactional RPC (migration 0002): profiles + 12 child tables
  // in one transaction, version-checked. Legacy replace-per-table is
  // used ONLY when the function is not installed yet, and flagged.
  legacyFallbackUsed = false;
  const rpc = await db.rpc("save_books", {
    p_profile: profile,
    p_payload: buildBooksPayload(next),
    p_expected_version: getKnownBooksVersion(userId, profile),
    p_expected_user_id: userId,
  });
  if (!rpc.error) {
    const newVersion = asVersion(rpc.data);
    if (newVersion !== null) {
      knownBooksVersions.set(versionKey(userId, profile), newVersion);
    }
    return next;
  }
  if (isBooksVersionConflict(rpc.error)) {
    throw new BooksVersionConflictError(
      "These books were changed in another session since you loaded them — " +
        "your changes are kept in this browser; reload to see the newer books before saving again."
    );
  }
  if (!isMissingRpcError(rpc.error, "save_books")) {
    throw new Error(`Could not save books: ${rpc.error.message}`);
  }
  legacyFallbackUsed = true;
  console.warn(
    "[cloud] save_books RPC not installed — using legacy replace-per-table sync. " +
      "Apply supabase/migrations/0002_transactional_sync.sql for transactional saves."
  );
  await saveLegacyTables(db, userId, profile, next);
  return next;
}

/**
 * Legacy save path (pre-migration 0002): upsert the profile row, then
 * replace each child table one by one. NOT atomic — a crash mid-save
 * can leave mixed tables; the per-profile write mutex prevents
 * interleaving but not partial failure. Kept only as the flagged
 * fallback until the save_books RPC is applied.
 */
async function saveLegacyTables(db: Db, userId: string, profile: ProfileKey, next: AppData): Promise<void> {
  // Same rows the save_books RPC would write (buildBooksPayload:
  // explicit columns only, no-column fields packed into details) —
  // one mapping for both paths, so legacy and RPC can never drift
  // apart or carry an unknown column into an insert.
  const payload = buildBooksPayload(next);
  // 2. Upsert the profile row (details).
  const prof = await db.from("profiles").upsert({ ...rowBase(userId, profile), details: payload.details, updated_at: new Date().toISOString() });
  if (prof.error) throw new Error(`Could not save profile: ${prof.error.message}`);

  // 3. Replace each child table.
  const base = rowBase(userId, profile);
  const childTables = [
    "customers", "vendors", "products", "accounts", "employees",
    "invoices", "bills", "expenses", "transactions", "pay_runs",
    "ledger_entries", "attachments",
  ] as const;
  for (const table of childTables) {
    const rows = (payload[table] as Record<string, unknown>[]).map((r) => ({ ...base, ...r }));
    await replaceTable(db, table, userId, profile, rows);
  }
}

/** Does the cloud already hold data for this profile? */
export async function hasCloudData(db: Db, userId: string, profile: ProfileKey): Promise<boolean> {
  const res = await db.from("profiles").select("user_id").eq("user_id", userId).eq("profile_key", profile).maybeSingle();
  if (res.error) throw new Error(`Could not check cloud data: ${res.error.message}`);
  return res.data !== null;
}

/* Legacy clear order: child tables first, profiles LAST (same as
   clear_books). Deleting profiles first meant a crash mid-clear
   left orphaned child rows behind a "no cloud books" load, which
   the fresh-account path would then treat as a blank account. */
const CLOUD_TABLES = [
  "attachments", "ledger_entries", "pay_runs", "transactions",
  "expenses", "bills", "invoices", "employees", "accounts",
  "products", "vendors", "customers", "profiles",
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
  await assertSessionMatches(db, userId);
  // Transactional clear_books RPC first (migration 0002); legacy
  // per-table deletes only when the function is not installed yet.
  legacyFallbackUsed = false;
  const rpc = await db.rpc("clear_books", {
    p_profile: profile,
    p_expected_version: getKnownBooksVersion(userId, profile),
    p_expected_user_id: userId,
  });
  if (rpc.error) {
    if (isBooksVersionConflict(rpc.error)) {
      throw new BooksVersionConflictError(
        "These books were changed in another session since you loaded them — reload before clearing."
      );
    }
    if (!isMissingRpcError(rpc.error, "clear_books")) {
      throw new Error(`Could not clear books: ${rpc.error.message}`);
    }
    legacyFallbackUsed = true;
    console.warn(
      "[cloud] clear_books RPC not installed — using legacy per-table clear. " +
        "Apply supabase/migrations/0002_transactional_sync.sql for transactional clears."
    );
    for (const table of CLOUD_TABLES) {
      const res = await db.from(table).delete().eq("user_id", userId).eq("profile_key", profile);
      if (res.error) throw new Error(`Could not clear ${table}: ${res.error.message}`);
    }
  } else {
    // Keep the bumped version so the save-fresh that follows a clear
    // passes its version check instead of conflicting with itself.
    const newVersion = asVersion(rpc.data);
    if (newVersion !== null) {
      knownBooksVersions.set(versionKey(userId, profile), newVersion);
    }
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
