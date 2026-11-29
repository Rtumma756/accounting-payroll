/**
 * Chart-account resolution and balances — the single source of truth
 * for "which ledger account does this posting belong to".
 *
 * The wizard numbers accounts by QuickBooks type range (Bank 1000s,
 * Other Current Liability 2200s, Expense 5100s …), so postings must
 * resolve accounts BY NAME in the live chart — never by hardcoded
 * seed-era codes ("2100 HST Payable", "5000 Salaries & Wages",
 * "1000 Cash — Bank"). Hardcoded codes pointed at the wrong accounts
 * or at no account at all: HST landed outside the chart, the balance
 * sheet didn't balance, pay runs posted to ghost accounts, and a
 * long-term loan showed up as payroll tax.
 */
import { qbTypeFor } from "./onboarding";
import { round2, uid, type Account, type AppData, type LedgerEntry } from "./types";

export function accountByName(d: AppData, name: string): Account | undefined {
  return d.accounts.find((a) => a.name.trim().toLowerCase() === name.trim().toLowerCase());
}

export function accountLabel(a: Account): string {
  return `${a.code} ${a.name}`;
}

/**
 * The label ("code name") for the named account, creating it in the
 * chart — next free code in its type's range, stepping by 10 — when it
 * doesn't exist yet. So a pay run can always post CPP/EI/tax even when
 * the user unticked those accounts in the wizard.
 */
export function ensureAccount(d: AppData, name: string, type: Account["type"], qbType: string): string {
  const existing = accountByName(d, name);
  if (existing) return accountLabel(existing);
  const t = qbTypeFor(qbType);
  const used = new Set(d.accounts.map((a) => a.code));
  let n = t.codeStart;
  while (used.has(String(n))) n += 10;
  const acc: Account = { id: uid("a"), code: String(n), name, type };
  d.accounts.push(acc);
  return accountLabel(acc);
}

/** Bank accounts live in the 1000s (wizard Bank range). */
export function isBankCode(code: string): boolean {
  const n = Number(code);
  return Number.isFinite(n) && n >= 1000 && n < 1100;
}

/** The bank account money actually moves through: the first Bank-type
    account in the chart (the one the wizard put first). */
export function bankLabel(d: AppData): string {
  const bank = d.accounts.find((a) => a.type === "Asset" && isBankCode(a.code));
  return bank ? accountLabel(bank) : "1000 Cash — Bank";
}

export function receivablesLabel(d: AppData): string {
  return ensureAccount(d, "Accounts Receivable", "Asset", "Accounts Receivable");
}
export function payablesLabel(d: AppData): string {
  return ensureAccount(d, "Accounts Payable", "Liability", "Accounts Payable");
}
export function hstPayableLabel(d: AppData): string {
  return ensureAccount(d, "HST Payable", "Liability", "Other Current Liability");
}
export function hstReceivableLabel(d: AppData): string {
  return ensureAccount(d, "HST Receivable (ITC)", "Asset", "Other Current Asset");
}

/** Which income account an invoice's revenue lands in: a name match for
    the work described, else the first income account in the chart. */
export function revenueLabel(d: AppData, desc: string): string {
  const want = desc.toLowerCase().includes("support") ? "Support Revenue" : "Consulting Revenue";
  const named = accountByName(d, want);
  if (named) return accountLabel(named);
  const anyIncome = d.accounts.find((a) => a.type === "Income");
  if (anyIncome) return accountLabel(anyIncome);
  return ensureAccount(d, "Sales Revenue", "Income", "Income");
}

/**
 * Balance of one chart account from the ledger. Liability/Equity/Income
 * accounts read as positive when they hold a credit balance; Assets and
 * Expenses read as positive when they hold a debit balance. When the
 * code matches no chart account, the raw debit-minus-credit is returned
 * (so an orphaned entry still shows up somewhere instead of vanishing).
 */
export function accountBalance(accounts: Account[], ledger: LedgerEntry[], code: string): number {
  const acct = accounts.find((a) => a.code === code);
  const net = ledger
    .filter((l) => l.account.startsWith(code))
    .reduce((s, l) => s + l.debit - l.credit, 0);
  if (!acct) return round2(net);
  if (acct.type === "Liability" || acct.type === "Equity" || acct.type === "Income") return round2(-net);
  return round2(net);
}

/** Balance of the account with this name in the live chart (0 when the
    account doesn't exist yet). */
export function balanceByName(accounts: Account[], ledger: LedgerEntry[], name: string): number {
  const acct = accounts.find((a) => a.name.trim().toLowerCase() === name.trim().toLowerCase());
  if (!acct) return 0;
  return accountBalance(accounts, ledger, acct.code);
}

/** "code name" label for an account found by code ("" when unknown). */
export function accountLabelFromCode(accounts: Account[], code: string): string {
  const a = accounts.find((x) => x.code === code);
  return a ? accountLabel(a) : "";
}

/**
 * Net activity on one chart account inside a date range (inclusive),
 * signed in the account's natural direction: positive means more
 * revenue for Income, more spending for Expense, more cash for Assets,
 * more owed for Liabilities/Equity. Used by budgets (actuals) and
 * the custom report builder.
 */
export function periodActivity(
  accounts: Account[],
  ledger: LedgerEntry[],
  code: string,
  start: string,
  end: string
): number {
  const acct = accounts.find((a) => a.code === code);
  const net = ledger
    .filter((l) => l.account.startsWith(code) && l.date >= start && l.date <= end)
    .reduce((s, l) => s + l.debit - l.credit, 0);
  if (!acct) return round2(net);
  if (acct.type === "Liability" || acct.type === "Equity" || acct.type === "Income") return round2(-net);
  return round2(net);
}

/**
 * Balance of one chart account as of a date (all entries on or before
 * it), in the account's natural direction. Used by bank reconciliation
 * (ledger bank balance at the statement's period end).
 */
export function accountBalanceAsOf(accounts: Account[], ledger: LedgerEntry[], code: string, end: string): number {
  const acct = accounts.find((a) => a.code === code);
  const net = ledger
    .filter((l) => l.account.startsWith(code) && l.date <= end)
    .reduce((s, l) => s + l.debit - l.credit, 0);
  if (!acct) return round2(net);
  if (acct.type === "Liability" || acct.type === "Equity" || acct.type === "Income") return round2(-net);
  return round2(net);
}

/** Cash on hand: every ledger entry on a Bank-range (1000s) account. */
export function cashBalance(accounts: Account[], ledger: LedgerEntry[]): number {
  return round2(
    ledger
      .filter((l) => isBankCode(l.account.split(" ")[0]))
      .reduce((s, l) => s + l.debit - l.credit, 0)
  );
}
