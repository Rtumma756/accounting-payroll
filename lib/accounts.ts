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
import { round2, uid, type Account, type AppData, type LedgerEntry, type TaxComponent } from "./types";
import { componentsTotal, recoverableTotal, unsplitComponent } from "./tax";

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
/* Sales-tax accounts (Option B split). New postings go to the
   per-component accounts; the pre-split "HST Payable" / "HST
   Receivable (ITC)" accounts keep ONLY legacy/unsplit balances, so
   history is never silently reclassified and reports can show the
   legacy combined line until it clears. */
export function gstHstPayableLabel(d: AppData): string {
  return ensureAccount(d, "GST/HST Payable", "Liability", "Other Current Liability");
}
export function pstPayableLabel(d: AppData): string {
  return ensureAccount(d, "PST Payable", "Liability", "Other Current Liability");
}
export function rstPayableLabel(d: AppData): string {
  return ensureAccount(d, "RST Payable", "Liability", "Other Current Liability");
}
export function qstPayableLabel(d: AppData): string {
  return ensureAccount(d, "QST Payable", "Liability", "Other Current Liability");
}
export function gstHstReceivableLabel(d: AppData): string {
  return ensureAccount(d, "GST/HST Receivable (ITC)", "Asset", "Other Current Asset");
}
export function qstReceivableLabel(d: AppData): string {
  return ensureAccount(d, "QST Receivable (ITR)", "Asset", "Other Current Asset");
}
/** Legacy combined accounts (pre-split history + unsplit exact tax). */
export function hstPayableLabel(d: AppData): string {
  return ensureAccount(d, "HST Payable", "Liability", "Other Current Liability");
}
export function hstReceivableLabel(d: AppData): string {
  return ensureAccount(d, "HST Receivable (ITC)", "Asset", "Other Current Asset");
}

/** Payable account for one collected component. */
export function taxPayableLabelFor(d: AppData, c: TaxComponent): string {
  switch (c.code) {
    case "GST":
    case "HST":
      return gstHstPayableLabel(d);
    case "PST":
      return pstPayableLabel(d);
    case "RST":
      return rstPayableLabel(d);
    case "QST":
      return qstPayableLabel(d);
    default:
      return hstPayableLabel(d); // UNSPLIT → legacy combined
  }
}

/** Receivable account for one recoverable component. PST/RST are
    non-recoverable and never reach here (they stay in expense cost);
    if one somehow does, it falls back to the legacy account rather
    than vanishing from the journal. */
export function taxReceivableLabelFor(d: AppData, c: TaxComponent): string {
  switch (c.code) {
    case "GST":
    case "HST":
      return gstHstReceivableLabel(d);
    case "QST":
      return qstReceivableLabel(d);
    default:
      return hstReceivableLabel(d); // UNSPLIT (and any stray PST/RST)
  }
}

export type PostingLine = Omit<LedgerEntry, "id">;

/** Components usable for posting: the saved split when it sums to
    the record's combined tax (±$0.01), else one unsplit legacy
    component for the combined amount — never an invented split,
    never an unbalanced journal. */
export function postingComponents(
  components: TaxComponent[] | undefined,
  combinedTax: number
): TaxComponent[] {
  const tax = round2(Math.max(0, Number.isFinite(combinedTax) ? combinedTax : 0));
  if (tax === 0) return [];
  if (components && components.length > 0 && Math.abs(componentsTotal(components) - tax) <= 0.01) {
    return components;
  }
  return unsplitComponent(tax, { legacy: true });
}

/** Credit lines for tax collected on an invoice — one per component
    to its own payable account (GST/HST, PST, RST, QST, or legacy
    for unsplit). Zero components post nothing. */
export function invoiceTaxLines(
  d: AppData,
  base: { date: string; description: string; ref: string },
  components: TaxComponent[] | undefined,
  combinedTax: number
): PostingLine[] {
  return postingComponents(components, combinedTax)
    .filter((c) => round2(c.amount) > 0)
    .map((c) => ({
      ...base,
      account: taxPayableLabelFor(d, c),
      debit: 0,
      credit: round2(c.amount),
    }));
}

/** Debit lines for tax paid on a bill/expense: recoverable parts
    only (GST/HST → ITC account, QST → ITR account, unsplit → legacy
    ITC account). Returns the non-recoverable total too — the caller
    adds it to the expense debit so PST/RST stays in the cost. */
export function purchaseTaxLines(
  d: AppData,
  base: { date: string; description: string; ref: string },
  components: TaxComponent[] | undefined,
  combinedTax: number
): { lines: PostingLine[]; recoverable: number; nonRecoverable: number } {
  const usable = postingComponents(components, combinedTax);
  const recoverable = recoverableTotal(usable);
  const lines = usable
    .filter((c) => c.recoverable && round2(c.amount) > 0)
    .map((c) => ({
      ...base,
      account: taxReceivableLabelFor(d, c),
      debit: round2(c.amount),
      credit: 0,
    }));
  return {
    lines,
    recoverable,
    nonRecoverable: round2(componentsTotal(usable) - recoverable),
  };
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

/* ---------- per-authority sales-tax summary (from the ledger) ----------
   Reports read account BALANCES, not record components, so the
   figures always tie to the ledger — including the legacy combined
   accounts, which stay visible until pre-split balances clear. */
export interface TaxSummaryRow {
  key: "cra" | "pst" | "rst" | "qst" | "legacy";
  label: string;
  collected: number;
  /** ITC (CRA), ITR (Revenu Québec), legacy credits; 0 for PST/RST. */
  credits: number;
  net: number;
}

export interface TaxSummary {
  rows: TaxSummaryRow[];
  cra: TaxSummaryRow;
  pst: TaxSummaryRow;
  rst: TaxSummaryRow;
  qst: TaxSummaryRow;
  legacy: TaxSummaryRow;
  /** Sum of every authority's net — ties to all tax accounts. */
  totalNet: number;
}

export function taxSummary(accounts: Account[], ledger: LedgerEntry[]): TaxSummary {
  const bal = (name: string) => balanceByName(accounts, ledger, name);
  const row = (
    key: TaxSummaryRow["key"],
    label: string,
    collected: number,
    credits: number
  ): TaxSummaryRow => ({ key, label, collected, credits, net: round2(collected - credits) });
  const cra = row("cra", "GST/HST — CRA", bal("GST/HST Payable"), bal("GST/HST Receivable (ITC)"));
  const pst = row("pst", "PST — province", bal("PST Payable"), 0);
  const rst = row("rst", "RST — Manitoba", bal("RST Payable"), 0);
  const qst = row("qst", "QST — Revenu Québec", bal("QST Payable"), bal("QST Receivable (ITR)"));
  const legacy = row(
    "legacy",
    "Legacy combined sales tax (pre-split)",
    bal("HST Payable"),
    bal("HST Receivable (ITC)")
  );
  const rows = [cra, pst, rst, qst, legacy];
  return {
    rows,
    cra,
    pst,
    rst,
    qst,
    legacy,
    totalNet: round2(rows.reduce((sum, r) => sum + r.net, 0)),
  };
}
