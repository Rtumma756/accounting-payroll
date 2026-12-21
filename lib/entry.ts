/**
 * Entry-mode rules: how the person in this tab entered the app.
 *
 * The bug this guards against: a stored Supabase session (kept in
 * localStorage) made `user` non-null even when the person explicitly
 * chose "Continue without an account". Guest entry then loaded, saved
 * and synced the stored account's cloud books. Entry is therefore an
 * explicit state of its own — `enteredAs` — and every data path keys
 * off it, never off the mere presence of a stored session user:
 *
 *   enteredAs = "guest"   → guest books only (IndexedDB + session
 *                           mirror, same guest key); the stored user is
 *                           ignored for data, save, sync, payroll
 *                           and Genie.
 *   enteredAs = "account" → that account's cloud books + a
 *                           user-scoped browser copy.
 *   enteredAs = null      → still on the sign-in card; nothing loads.
 */
import type { AppData, ProfileKey } from "./types";
import { defaultAccounts } from "./seed";

export type EnteredAs = "guest" | "account";
export type AuthState = "loading" | "auth" | "ready";

/** Browser copy of an account's books, scoped to that account so one
    account can never fall back to another account's copy. */
export function accountLocalKey(userId: string, profile: ProfileKey): string {
  return `ap-${userId}-${profile}-v1`;
}

/** Pre-scoping browser copy (`ap-company-v1`). Owner unknown unless a
    marker was recorded; read only for the legacy migration offer. */
export function legacyLocalKey(profile: ProfileKey): string {
  return `ap-${profile}-v1`;
}

/** Records which account claimed the legacy copy, so it is never
    offered to a different (fresh) account on a shared browser. */
export function legacyOwnerKey(profile: ProfileKey): string {
  return `ap-legacy-owner-${profile}-v1`;
}

/** Guest books key — IndexedDB store + sessionStorage mirror, never localStorage. */
export function guestKey(profile: ProfileKey): string {
  return `ap-guest-${profile}-v1`;
}

/**
 * The user whose books this entry may touch. A guest entry ignores a
 * stored session user entirely; an account entry uses it; no entry
 * (sign-in card) touches nobody's books.
 */
export function effectiveUserId(
  enteredAs: EnteredAs | null,
  storedUserId: string | null
): string | null {
  return enteredAs === "account" ? storedUserId : null;
}

/**
 * Books load only after an explicit entry (authState "ready"), and an
 * account entry additionally waits until the session user is known
 * (sign-in resolves the user asynchronously). Behind the sign-in card
 * ("auth") and while the session is still being read ("loading"),
 * nothing loads.
 */
export function canLoadBooks(
  authState: AuthState,
  enteredAs: EnteredAs | null,
  storedUserId: string | null
): boolean {
  if (authState !== "ready" || enteredAs === null) return false;
  if (enteredAs === "guest") return true;
  return storedUserId !== null;
}

export type SaveTarget =
  | { kind: "session"; key: string }
  | { kind: "local"; key: string }
  | null;

/** Where a save may write. Guest → guest store only (IndexedDB + session mirror) (even with a
    stored session user); account → that account's scoped local copy;
    no entry / account without a user → nowhere. */
export function saveTarget(
  enteredAs: EnteredAs | null,
  storedUserId: string | null,
  profile: ProfileKey
): SaveTarget {
  if (enteredAs === "guest") return { kind: "session", key: guestKey(profile) };
  if (enteredAs === "account" && storedUserId) {
    return { kind: "local", key: accountLocalKey(storedUserId, profile) };
  }
  return null;
}

/** Cloud sync is account-entry only — a guest never syncs, even when
    a stored session exists in this browser. `blocked` is the
    load-failure guard: when the account books could not be loaded,
    the on-screen fallback (this account's browser copy, or empty
    books) must never sync back over the cloud books. Sync stays
    blocked for that user+profile until a load succeeds or the user
    takes an explicit action (migrate / start fresh / clear). */
export function canSyncCloud(
  enteredAs: EnteredAs | null,
  storedUserId: string | null,
  blocked = false
): boolean {
  return enteredAs === "account" && storedUserId !== null && !blocked;
}

/** Key for the per-user+profile sync-block set (load-failure guard). */
export function cloudSyncBlockKey(userId: string, profile: ProfileKey): string {
  return `${userId}:${profile}`;
}

/**
 * Guest payroll rule: with Supabase configured, a guest entry can
 * preview a pay run as an estimate but cannot save it — regardless of
 * any stored session. Account entry can save. In local mode (Supabase
 * not configured) there is no account to sign into, so the local
 * books keep saving runs as before.
 */
export function payrollGuestBlocked(
  enteredAs: EnteredAs | null,
  supabaseConfigured: boolean
): boolean {
  return supabaseConfigured && enteredAs !== "account";
}

/** Genie (and every "guest" label) keys off entry, not the session. */
export function isGuestEntry(enteredAs: EnteredAs | null): boolean {
  return enteredAs !== "account";
}

/**
 * Legacy browser-copy migration is offered only when it is safe:
 * an account entry, a fresh account (no cloud books for this profile
 * yet — an account that already has cloud books never sees the legacy
 * copy), legacy records actually present, and the legacy copy is
 * either unclaimed (pre-account local books) or claimed by this same
 * account. A legacy copy claimed by a different account is never
 * offered — that is the cross-account leak this closes.
 */
export function shouldOfferLegacyMigration(args: {
  enteredAs: EnteredAs | null;
  userId: string | null;
  hasCloudData: boolean;
  hasLegacyRecords: boolean;
  legacyOwnerId: string | null;
}): boolean {
  if (args.enteredAs !== "account" || !args.userId) return false;
  if (args.hasCloudData || !args.hasLegacyRecords) return false;
  return args.legacyOwnerId === null || args.legacyOwnerId === args.userId;
}

/**
 * Does a legacy browser copy hold anything worth offering to move?
 * EVERY entity type counts — customers/vendors/products/accounts/
 * employees/expenses/pay runs/ledger alone are real books, not just
 * invoices/bills/transactions — plus feature data and filled-in
 * profile details. Defensive about old copies missing newer arrays.
 * A truly empty copy (emptyData shape) returns false.
 */
export function hasLegacyBookRecords(data: AppData | null | undefined): boolean {
  if (!data) return false;
  const anyRows = (v: unknown): boolean => Array.isArray(v) && v.length > 0;
  // The standard chart emptyData seeds is structure, not records:
  // accounts count only when they differ from that default chart.
  const defaultChart = new Set(defaultAccounts().map((a) => `${a.code}|${a.name}|${a.type}`));
  const hasCustomAccounts =
    Array.isArray(data.accounts) &&
    data.accounts.some((a) => !defaultChart.has(`${a.code}|${a.name}|${a.type}`));
  if (
    anyRows(data.customers) || anyRows(data.vendors) || anyRows(data.products) ||
    hasCustomAccounts || anyRows(data.employees) || anyRows(data.invoices) ||
    anyRows(data.bills) || anyRows(data.expenses) || anyRows(data.transactions) ||
    anyRows(data.payRuns) || anyRows(data.ledger)
  ) {
    return true;
  }
  const d = data.details;
  if (!d) return false;
  if (
    anyRows(d.budgets) || anyRows(d.scenarios) || anyRows(d.revSchedules) ||
    anyRows(d.bankStatements) || anyRows(d.reconRecords) || anyRows(d.periodLocks) ||
    anyRows(d.savedReports) || anyRows(d.learnedRules) || anyRows(d.incorporationDocs) ||
    anyRows(d.incomeSources) || anyRows(d.revenueCategories) ||
    anyRows(d.expenseCategories) || anyRows(d.assets) || anyRows(d.liabilities) ||
    anyRows(d.bankAccounts)
  ) {
    return true;
  }
  if (d.onboardingDone) return true;
  // Filled-in profile details are records too. `currency` is the one
  // field emptyData pre-fills ("CAD"), so it never counts by itself.
  return Object.entries(d).some(
    ([k, v]) => k !== "currency" && typeof v === "string" && v.trim() !== ""
  );
}
