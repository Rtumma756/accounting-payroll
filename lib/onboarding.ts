/**
 * Onboarding wizard: data, QuickBooks-style chart of accounts, and the
 * "apply" step that turns a finished wizard draft into real books.
 *
 * Design notes:
 * - Everything the wizard collects lives in `profiles.details` (JSONB) or
 *   in the existing `accounts` / `ledger_entries` tables, so NO schema
 *   migration is needed for this feature.
 * - New accounts start with EMPTY books. The wizard is the first thing a
 *   fresh account sees; finishing it applies the draft once. Opening
 *   balances are posted exactly once, against Equity, dated the business
 *   start date — the same way the old demo seed did it.
 * - Re-running the wizard later (from Setup) merges: accounts that
 *   already have ledger entries are never deleted by unticking them.
 */
import type {
  Account,
  AppData,
  AssetItem,
  BankAccountItem,
  CategoryItem,
  ChartPick,
  IncomeSource,
  LiabilityItem,
  OnboardingDraft,
  ProfileDetails,
  ProfileKey,
} from "./types";
import { round2, uid } from "./types";

export function isFreshBooks(d: AppData): boolean {
  return (
    d.invoices.length === 0 &&
    d.bills.length === 0 &&
    d.expenses.length === 0 &&
    d.transactions.length === 0 &&
    d.ledger.length === 0
  );
}

/* ------------------------------------------------------------------ */
/* QuickBooks-style account types                                      */
/* ------------------------------------------------------------------ */

export interface QbType {
  label: string;
  appType: Account["type"];
  codeStart: number;
  /** Plain-words explanation shown in the wizard. */
  blurb: string;
}

export const QB_TYPES: QbType[] = [
  { label: "Bank", appType: "Asset", codeStart: 1000, blurb: "Money in your bank accounts and cash on hand." },
  { label: "Accounts Receivable", appType: "Asset", codeStart: 1100, blurb: "Money customers owe you for work you've already billed." },
  { label: "Other Current Asset", appType: "Asset", codeStart: 1200, blurb: "Things you own that will turn into cash within a year — stock, prepaid bills, money waiting to be deposited." },
  { label: "Fixed Asset", appType: "Asset", codeStart: 1400, blurb: "Bigger things you own and use for years — equipment, vehicles, furniture." },
  { label: "Accounts Payable", appType: "Liability", codeStart: 2000, blurb: "Money you owe suppliers for bills you haven't paid yet." },
  { label: "Credit Card", appType: "Liability", codeStart: 2100, blurb: "Balances owing on your business credit cards." },
  { label: "Other Current Liability", appType: "Liability", codeStart: 2200, blurb: "Taxes and payroll amounts you owe, due within a year." },
  { label: "Long Term Liability", appType: "Liability", codeStart: 2400, blurb: "Loans and debts you pay back over more than a year." },
  { label: "Equity", appType: "Equity", codeStart: 3000, blurb: "Your stake in the business — what you put in, minus what you took out." },
  { label: "Income", appType: "Income", codeStart: 4000, blurb: "Money your business earns from its normal work." },
  { label: "Cost of Goods Sold", appType: "Expense", codeStart: 5000, blurb: "What it costs you to make or buy the things you sell." },
  { label: "Expense", appType: "Expense", codeStart: 5100, blurb: "Day-to-day costs of running the business — rent, utilities, wages." },
  { label: "Other Income", appType: "Income", codeStart: 4200, blurb: "Money earned outside your normal sales — interest, one-off gains." },
  { label: "Other Expense", appType: "Expense", codeStart: 6000, blurb: "Costs that don't fit anywhere else." },
];

export function qbTypeFor(label: string): QbType {
  return QB_TYPES.find((t) => t.label === label) ?? QB_TYPES[11];
}

export interface StandardAccount {
  qbType: string;
  name: string;
  /** Ticked by default for most businesses. */
  ticked: boolean;
  /** Only for Equity — which business types this preset suits. */
  forBusinessType?: "corporation" | "non-corporation";
}

/** The standard QuickBooks accounts, pre-listed under each type. */
export const STANDARD_ACCOUNTS: StandardAccount[] = [
  { qbType: "Bank", name: "Chequing", ticked: true },
  { qbType: "Bank", name: "Savings", ticked: false },
  { qbType: "Bank", name: "Petty Cash", ticked: false },
  { qbType: "Accounts Receivable", name: "Accounts Receivable", ticked: true },
  { qbType: "Other Current Asset", name: "GST/HST Receivable (ITC)", ticked: true },
  { qbType: "Other Current Asset", name: "QST Receivable (ITR)", ticked: false },
  { qbType: "Other Current Asset", name: "HST Receivable (ITC)", ticked: false },
  { qbType: "Other Current Asset", name: "Inventory Asset", ticked: false },
  { qbType: "Other Current Asset", name: "Prepaid Expenses", ticked: false },
  { qbType: "Other Current Asset", name: "Undeposited Funds", ticked: true },
  { qbType: "Fixed Asset", name: "Equipment", ticked: false },
  { qbType: "Fixed Asset", name: "Furniture & Fixtures", ticked: false },
  { qbType: "Fixed Asset", name: "Vehicles", ticked: false },
  { qbType: "Fixed Asset", name: "Buildings", ticked: false },
  { qbType: "Fixed Asset", name: "Accumulated Depreciation", ticked: false },
  { qbType: "Accounts Payable", name: "Accounts Payable", ticked: true },
  { qbType: "Credit Card", name: "Credit Card", ticked: false },
  { qbType: "Other Current Liability", name: "GST/HST Payable", ticked: true },
  { qbType: "Other Current Liability", name: "PST Payable", ticked: false },
  { qbType: "Other Current Liability", name: "RST Payable", ticked: false },
  { qbType: "Other Current Liability", name: "QST Payable", ticked: false },
  { qbType: "Other Current Liability", name: "HST Payable", ticked: false },
  { qbType: "Other Current Liability", name: "CPP Payable", ticked: false },
  { qbType: "Other Current Liability", name: "EI Payable", ticked: false },
  { qbType: "Other Current Liability", name: "Income Tax Payable", ticked: false },
  { qbType: "Other Current Liability", name: "Payroll Liabilities", ticked: false },
  { qbType: "Other Current Liability", name: "Sales Tax Payable", ticked: false },
  { qbType: "Long Term Liability", name: "Bank Loan", ticked: false },
  { qbType: "Long Term Liability", name: "Loan Payable", ticked: false },
  { qbType: "Equity", name: "Owner's Equity", ticked: true, forBusinessType: "non-corporation" },
  { qbType: "Equity", name: "Owner's Draw", ticked: false, forBusinessType: "non-corporation" },
  { qbType: "Equity", name: "Share Capital", ticked: true, forBusinessType: "corporation" },
  { qbType: "Equity", name: "Retained Earnings", ticked: true },
  { qbType: "Income", name: "Sales Revenue", ticked: true },
  { qbType: "Income", name: "Service Revenue", ticked: true },
  { qbType: "Income", name: "Consulting Revenue", ticked: false },
  { qbType: "Cost of Goods Sold", name: "Cost of Goods Sold", ticked: false },
  { qbType: "Cost of Goods Sold", name: "Materials & Supplies", ticked: false },
  { qbType: "Expense", name: "Rent", ticked: true },
  { qbType: "Expense", name: "Utilities", ticked: true },
  { qbType: "Expense", name: "Salaries & Wages", ticked: true },
  { qbType: "Expense", name: "Professional Fees", ticked: false },
  { qbType: "Expense", name: "Office Expenses", ticked: true },
  { qbType: "Expense", name: "Software & Subscriptions", ticked: false },
  { qbType: "Expense", name: "Travel & Meals", ticked: false },
  { qbType: "Expense", name: "Advertising & Marketing", ticked: false },
  { qbType: "Expense", name: "Insurance", ticked: false },
  { qbType: "Expense", name: "Bank Charges & Interest", ticked: false },
  { qbType: "Other Income", name: "Interest Income", ticked: false },
  { qbType: "Other Income", name: "Other Income", ticked: false },
  { qbType: "Other Expense", name: "Other Expense", ticked: false },
];

/* ------------------------------------------------------------------ */
/* The wizard draft                                                    */
/* ------------------------------------------------------------------ */

export const BUSINESS_TYPES = ["Sole proprietorship", "Partnership", "Corporation"];
export const PROVINCES = [
  "Ontario",
  "British Columbia",
  "Alberta",
  "Quebec",
  "Manitoba",
  "Saskatchewan",
  "Nova Scotia",
  "New Brunswick",
  "Newfoundland and Labrador",
  "Prince Edward Island",
  "Yukon",
  "Northwest Territories",
  "Nunavut",
  "Federal (Canada)",
];
export const INCOME_CATEGORIES = ["Services", "Products / Sales", "Support / Retainers", "Rent", "Interest"];
export const EXPENSE_CATEGORIES = [
  "Rent",
  "Utilities",
  "Salaries & Wages",
  "Professional Fees",
  "Office Expenses",
  "Software & Subscriptions",
  "Travel & Meals",
  "Advertising & Marketing",
  "Insurance",
  "Bank Charges",
  "Other",
];
export const ASSET_TYPES = ["Fixed asset", "Other current asset", "Vehicle", "Equipment", "Cash / Bank"];
export const LIABILITY_TYPES = ["Long term liability", "Other current liability", "Credit card", "Loan"];

/* ------------------------------------------------------------------ */
/* Date input: typed or pasted dates                                   */
/* ------------------------------------------------------------------ */

const MONTH_NAMES: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8,
  september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

function validDate(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Today's date in the USER's local timezone, as YYYY-MM-DD.
 * `new Date().toISOString()` is UTC — after 7 p.m. EST it already says
 * tomorrow, so invoice and bill dates defaulted a day ahead.
 */
export function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Read a date the user typed or pasted, in any common format:
 * 2026-01-15, 2026/01/15, 01/15/2026 (North American default — if the
 * first number is over 12 it is read as day/month), 15 Jan 2026,
 * Jan 15, 2026. Returns YYYY-MM-DD, or null when it can't be read.
 */
export function parseDateInput(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return validDate(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) {
    const a = +m[1];
    const b = +m[2];
    const y = +m[3];
    const [mo, d] = a > 12 ? [b, a] : [a, b];
    return validDate(y, mo, d);
  }
  m = s.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (m && MONTH_NAMES[m[2].toLowerCase()] !== undefined) return validDate(+m[3], MONTH_NAMES[m[2].toLowerCase()] + 1, +m[1]);
  m = s.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m && MONTH_NAMES[m[1].toLowerCase()] !== undefined) return validDate(+m[3], MONTH_NAMES[m[1].toLowerCase()] + 1, +m[2]);
  return null;
}

function businessTypeIsCorp(businessType: string): boolean {
  return businessType.trim().toLowerCase().startsWith("corporation");
}

function normName(s: string): string {
  return s.trim().toLowerCase();
}

/** Guess the QuickBooks type for an existing chart account (from its name
    first, then its app type) so re-opening the wizard shows it in the
    right group. */
function qbTypeForExisting(a: Account): string {
  const std = STANDARD_ACCOUNTS.find((s) => normName(s.name) === normName(a.name));
  if (std) return std.qbType;
  if (a.type === "Asset") return "Other Current Asset";
  if (a.type === "Liability") return "Other Current Liability";
  if (a.type === "Equity") return "Equity";
  if (a.type === "Income") return "Income";
  return "Expense";
}

/** Build the chart picks: existing accounts first (ticked), then anything
    the wizard already collected, then the standard QuickBooks list.
    Matches by name so nothing is ever listed twice. */
export function buildChartPicks(input: {
  businessType?: string;
  existing: Account[];
  bankAccounts: BankAccountItem[];
  incomeSources: IncomeSource[];
  revenueCategories: CategoryItem[];
  expenseCategories: CategoryItem[];
  assets: AssetItem[];
  liabilities: LiabilityItem[];
}): ChartPick[] {
  const picks: ChartPick[] = [];
  const seen = new Set<string>();
  const add = (p: ChartPick) => {
    const k = normName(p.name);
    if (!k || seen.has(k)) return;
    seen.add(k);
    picks.push(p);
  };

  for (const a of input.existing) {
    add({ key: `existing:${a.id}`, qbType: qbTypeForExisting(a), name: a.name, ticked: true, existingId: a.id, source: "existing" });
  }
  for (const b of input.bankAccounts) {
    add({
      key: `bank:${b.id}`,
      qbType: b.type === "credit-card" ? "Credit Card" : "Bank",
      name: b.name,
      ticked: true,
      source: "bank",
    });
  }
  for (const s of input.incomeSources) {
    add({ key: `income:${s.id}`, qbType: "Income", name: s.name, ticked: true, source: "income" });
  }
  for (const c of input.revenueCategories) {
    add({ key: `revcat:${normName(c.name)}`, qbType: "Income", name: c.name, ticked: true, source: "category" });
  }
  for (const c of input.expenseCategories) {
    add({ key: `expcat:${normName(c.name)}`, qbType: "Expense", name: c.name, ticked: true, source: "category" });
  }
  for (const a of input.assets) {
    const t = /vehicle|equipment|fixed/i.test(a.type) ? "Fixed Asset" : "Other Current Asset";
    add({ key: `asset:${a.id}`, qbType: t, name: a.name, ticked: true, source: "asset" });
  }
  for (const l of input.liabilities) {
    const t = /long term|loan/i.test(l.type) ? "Long Term Liability" : /credit card/i.test(l.type) ? "Credit Card" : "Other Current Liability";
    add({ key: `liab:${l.id}`, qbType: t, name: l.name, ticked: true, source: "liability" });
  }
  const isCorp = businessTypeIsCorp(input.businessType ?? "");
  for (const s of STANDARD_ACCOUNTS) {
    if (s.forBusinessType === "corporation" && !isCorp) continue;
    if (s.forBusinessType === "non-corporation" && isCorp) continue;
    add({ key: `std:${s.qbType}:${normName(s.name)}`, qbType: s.qbType, name: s.name, ticked: s.ticked, source: "standard" });
  }
  return picks;
}

/** A fresh draft, pre-filled from whatever the profile already has (so
    the wizard resumes where the user left off, or edits in place). */
export function defaultDraft(details: ProfileDetails, accounts: Account[]): OnboardingDraft {
  const bt = details.businessType ?? "";
  const btOther = bt && !BUSINESS_TYPES.includes(bt) ? bt : "";
  const jur = details.incorporationJurisdiction ?? "";
  const jurOther = jur && !PROVINCES.includes(jur) ? jur : "";
  // Bank accounts: if the profile has none saved yet but the chart
  // already has bank accounts (e.g. books loaded from elsewhere), list
  // those — otherwise the wizard says "No accounts added yet" while the
  // dashboard plainly has accounts. Opening balance starts at 0; the
  // user sets the real one.
  let bankAccounts = details.bankAccounts ?? [];
  if (bankAccounts.length === 0) {
    bankAccounts = accounts
      .filter((a) => a.type === "Asset" && /chequing|savings|bank|cash|credit/i.test(a.name))
      .map((a) => ({
        id: uid("ba"),
        name: a.name,
        type: (/credit/i.test(a.name) ? "credit-card" : /cash/i.test(a.name) ? "cash" : "bank") as BankAccountItem["type"],
        openingBalance: 0,
      }));
  }
  // A category typed free-hand earlier comes back as "Other" with the
  // text in categoryOther — same pattern as businessTypeOther — so the
  // dropdown shows "Other — type your own" with the text in its box.
  const incomeSources = (details.incomeSources ?? []).map((s) =>
    s.category && !INCOME_CATEGORIES.includes(s.category) && s.category !== "Other"
      ? { ...s, category: "Other", categoryOther: s.category }
      : s
  );
  const revenueCategories = details.revenueCategories ?? [];
  const expenseCategories = details.expenseCategories ?? [];
  const assets = details.assets ?? [];
  const liabilities = details.liabilities ?? [];
  return {
    fullName: details.fullName ?? "",
    email: details.email ?? "",
    phone: details.phone ?? "",
    address: details.address ?? "",
    role: details.role ?? "",
    legalName: details.legalName ?? "",
    operatingName: details.operatingName ?? "",
    businessType: btOther ? "Other" : bt,
    businessTypeOther: btOther,
    companyAddress: details.companyAddress ?? "",
    companyPhone: details.companyPhone ?? "",
    companyEmail: details.companyEmail ?? "",
    businessNumber: details.businessNumber ?? "",
    hstNumber: details.hstNumber ?? "",
    fiscalYearEnd: details.fiscalYearEnd ?? "",
    province: details.province ?? "",
    bankAccounts,
    incomeSources,
    revenueCategories,
    expenseCategories,
    assets,
    liabilities,
    incorporationDate: details.incorporationDate ?? "",
    incorporationJurisdiction: jurOther ? "Other" : jur,
    incorporationJurisdictionOther: jurOther,
    corporationNumber: details.corporationNumber ?? "",
    directors: details.directors ?? "",
    incorporationDocs: details.incorporationDocs ?? [],
    businessStartDate: details.businessStartDate ?? "",
    incomeStartDate: details.incomeStartDate ?? "",
    chart: buildChartPicks({
      businessType: bt,
      existing: accounts,
      bankAccounts,
      incomeSources,
      revenueCategories,
      expenseCategories,
      assets,
      liabilities,
    }),
  };
}

/* ------------------------------------------------------------------ */
/* Applying the draft to the books                                     */
/* ------------------------------------------------------------------ */

function accountLabel(a: Account): string {
  return `${a.code} ${a.name}`;
}

function accountInUse(a: Account, d: AppData): boolean {
  const prefix = a.code + " ";
  return (
    d.ledger.some((l) => l.account.startsWith(prefix)) ||
    d.bills.some((b) => b.expenseAccount.startsWith(prefix)) ||
    d.expenses.some((e) => e.account.startsWith(prefix)) ||
    d.transactions.some((t) => t.account.startsWith(prefix))
  );
}

export interface ApplyResult {
  data: AppData;
  /** Plain-words notes shown on the summary screen. */
  notes: string[];
}

/**
 * The account number each chart pick WILL get, computed the same way
 * applyOnboardingDraft assigns them: existing accounts keep their
 * code; new accounts take the next free code in their type's range
 * (1000s, 2000s, 3000s, 4000s, 5000s+), stepping by 10. Every pick
 * gets a number — ticked or not — so the wizard can preview the number
 * next to each row. The wizard shows these numbers next to each
 * account, so the chart FAQ ("What do the numbers mean?") describes
 * what is actually on screen.
 */
export function assignChartCodes(chart: ChartPick[], existing: Account[]): Map<string, string> {
  const used = new Set(existing.map((a) => a.code));
  const map = new Map<string, string>();
  for (const pick of chart) {
    if (pick.existingId) {
      const ex = existing.find((a) => a.id === pick.existingId);
      if (ex) map.set(pick.key, ex.code);
      continue;
    }
    const t = qbTypeFor(pick.qbType);
    let n = t.codeStart;
    while (used.has(String(n))) n += 10;
    used.add(String(n));
    map.set(pick.key, String(n));
  }
  return map;
}

/**
 * Copy a wizard draft's profile fields into the profile details — the
 * part of applyOnboardingDraft that does NOT touch the chart or the
 * ledger. The wizard calls this on every Next/Skip so the Setup form
 * behind the wizard shows what the user entered as they go, instead
 * of looking like nothing saved until Finish.
 */
export function applyDraftDetails(draft: OnboardingDraft, d: ProfileDetails): void {
  d.fullName = draft.fullName.trim();
  d.email = draft.email.trim();
  d.phone = draft.phone.trim();
  d.address = draft.address.trim();
  d.role = draft.role.trim();
  d.legalName = draft.legalName.trim();
  d.operatingName = draft.operatingName.trim();
  d.businessType = draft.businessType === "Other" ? draft.businessTypeOther.trim() : draft.businessType;
  d.companyAddress = draft.companyAddress.trim();
  d.companyPhone = draft.companyPhone.trim();
  d.companyEmail = draft.companyEmail.trim();
  d.businessNumber = draft.businessNumber.trim();
  d.hstNumber = draft.hstNumber.trim();
  d.fiscalYearEnd = draft.fiscalYearEnd.trim();
  d.province = draft.province;
  d.businessStartDate = draft.businessStartDate;
  d.incomeStartDate = draft.incomeStartDate;
  d.incorporationDate = draft.incorporationDate;
  d.incorporationJurisdiction =
    draft.incorporationJurisdiction === "Other" ? draft.incorporationJurisdictionOther.trim() : draft.incorporationJurisdiction;
  d.corporationNumber = draft.corporationNumber.trim();
  d.directors = draft.directors.trim();
  d.incomeSources = draft.incomeSources.map((s) => ({
    id: s.id,
    name: s.name,
    // "Other — type your own" resolves to the typed text (or "Other"
    // if nothing was typed), like businessTypeOther.
    category: s.category === "Other" ? (s.categoryOther ?? "").trim() || "Other" : s.category,
  }));
  d.revenueCategories = draft.revenueCategories;
  d.expenseCategories = draft.expenseCategories;
  d.assets = draft.assets;
  d.liabilities = draft.liabilities;
  d.bankAccounts = draft.bankAccounts;
  d.incorporationDocs = draft.incorporationDocs;
}
export function applyOnboardingDraft(draft: OnboardingDraft, current: AppData, profile: ProfileKey): ApplyResult {
  const next: AppData = structuredClone(current);
  const notes: string[] = [];
  // Fresh = no entries AND no opening balances were ever posted. An
  // account that somehow has entries but no OPENING ledger lines (for
  // example a seeded demo set) is treated as never set up, so the
  // wizard's opening balances actually post instead of being refused
  // with "already posted when you first set up".
  const hasOpeningEntries = current.ledger.some((e) => e.ref === "OPENING");
  const fresh = isFreshBooks(current) || !hasOpeningEntries;
  const today = localToday();
  const startDate = draft.businessStartDate || today;
  const isCorp = businessTypeIsCorp(draft.businessType === "Other" ? draft.businessTypeOther : draft.businessType);

  // ---- details ----
  const d = next.details;
  applyDraftDetails(draft, d);
  // Step 1 no longer asks for an operating name — invoices show the
  // legal name when no separate operating name was entered.
  if (!d.operatingName) d.operatingName = d.legalName;
  d.onboardingDone = true;
  d.onboardingStarted = true;
  d.onboardingStep = undefined;

  // ---- chart of accounts ----
  // Codes are the ones assignChartCodes predicted (the same numbers the
  // wizard preview showed), so what the user ticked is what is built.
  const chartCodes = assignChartCodes(draft.chart, current.accounts);
  const finalAccounts: Account[] = [];
  const pickAccount = new Map<string, Account>();
  const usedCodes = new Set([...current.accounts.map((a) => a.code), ...chartCodes.values()]);
  const nextCode = (qbType: string): string => {
    const t = qbTypeFor(qbType);
    let n = t.codeStart;
    while (usedCodes.has(String(n))) n += 10;
    usedCodes.add(String(n));
    return String(n);
  };
  for (const pick of draft.chart) {
    if (!pick.ticked) {
      if (pick.existingId) {
        const ex = current.accounts.find((a) => a.id === pick.existingId);
        if (ex && accountInUse(ex, current)) {
          finalAccounts.push(ex);
          pickAccount.set(pick.key, ex);
          notes.push(`Kept “${ex.name}” in your chart — it already has entries, so unticking it doesn't remove it.`);
        }
      }
      continue;
    }
    if (pick.existingId) {
      const ex = current.accounts.find((a) => a.id === pick.existingId);
      if (ex) {
        const renamed = { ...ex, name: pick.name.trim() || ex.name };
        finalAccounts.push(renamed);
        pickAccount.set(pick.key, renamed);
        continue;
      }
    }
    const qb = qbTypeFor(pick.qbType);
    const acc: Account = { id: uid("a"), code: chartCodes.get(pick.key) ?? nextCode(pick.qbType), name: pick.name.trim(), type: qb.appType };
    finalAccounts.push(acc);
    pickAccount.set(pick.key, acc);
  }
  // Accounts that exist but have no pick at all (created outside the wizard) stay.
  for (const a of current.accounts) {
    if (!draft.chart.some((p) => p.existingId === a.id)) finalAccounts.push(a);
  }
  next.accounts = finalAccounts;

  // ---- opening balances (fresh books only — posted once) ----
  const opening: { date: string; description: string; account: string; debit: number; credit: number; ref: string }[] = [];
  if (fresh) {
    let equity = finalAccounts.find((a) => a.type === "Equity");
    const needsEquity =
      draft.bankAccounts.some((b) => b.openingBalance !== 0) ||
      draft.assets.some((a) => a.value > 0) ||
      draft.liabilities.some((l) => l.value > 0);
    if (!equity && needsEquity) {
      equity = {
        id: uid("a"),
        code: nextCode("Equity"),
        name: isCorp ? "Share Capital" : "Owner's Equity",
        type: "Equity",
      };
      finalAccounts.push(equity);
      next.accounts = finalAccounts;
      notes.push(
        `Added “${equity.name}” to your chart so your opening balances have somewhere to balance against — every dollar in has to come from somewhere.`
      );
    }
    if (equity) {
      const eqLabel = accountLabel(equity);
      const post = (account: Account, amount: number, description: string) => {
        // Positive amount on an Asset means money in that account;
        // on a Liability it means money owed.
        const label = accountLabel(account);
        if (account.type === "Asset") {
          if (amount >= 0) opening.push({ date: startDate, description, account: label, debit: round2(amount), credit: 0, ref: "OPENING" });
          else opening.push({ date: startDate, description, account: label, debit: 0, credit: round2(-amount), ref: "OPENING" });
          if (amount >= 0) opening.push({ date: startDate, description, account: eqLabel, debit: 0, credit: round2(amount), ref: "OPENING" });
          else opening.push({ date: startDate, description, account: eqLabel, debit: round2(-amount), credit: 0, ref: "OPENING" });
        } else {
          if (amount >= 0) opening.push({ date: startDate, description, account: label, debit: 0, credit: round2(amount), ref: "OPENING" });
          else opening.push({ date: startDate, description, account: label, debit: round2(-amount), credit: 0, ref: "OPENING" });
          if (amount >= 0) opening.push({ date: startDate, description, account: eqLabel, debit: round2(amount), credit: 0, ref: "OPENING" });
          else opening.push({ date: startDate, description, account: eqLabel, debit: 0, credit: round2(-amount), ref: "OPENING" });
        }
      };
      // The pick key can drift when a draft was built against an older
      // chart; fall back to matching by name so an opening balance
      // never silently vanishes.
      const byName = (name: string) =>
        finalAccounts.find((a) => a.name.trim().toLowerCase() === name.trim().toLowerCase());
      for (const b of draft.bankAccounts) {
        if (b.openingBalance === 0) continue;
        const acc = pickAccount.get(`bank:${b.id}`) ?? byName(b.name);
        if (acc) post(acc, b.openingBalance, `Opening balance — ${b.name}`);
      }
      for (const a of draft.assets) {
        if (a.value <= 0) continue;
        const acc = pickAccount.get(`asset:${a.id}`) ?? byName(a.name);
        if (acc) post(acc, a.value, `Opening balance — ${a.name}`);
      }
      for (const l of draft.liabilities) {
        if (l.value <= 0) continue;
        const acc = pickAccount.get(`liab:${l.id}`) ?? byName(l.name);
        if (acc) post(acc, l.value, `Opening balance — ${l.name}`);
      }
      for (const e of opening) {
        next.ledger.push({ id: uid("le"), ...e });
      }
      if (opening.length > 0) {
        notes.push(`Posted your opening balances to the books on ${startDate} — they balance against ${equity.name}.`);
      }
    }
  } else {
    notes.push("Your opening balances were already posted when you first set up — they weren't changed this time.");
  }

  // ---- category opening figures are reference only ----
  const catOpenings = [...draft.revenueCategories, ...draft.expenseCategories].filter((c) => (c.opening ?? 0) !== 0);
  if (catOpenings.length > 0) {
    notes.push(
      "Opening figures on categories are recorded for reference — your ledger starts from your start date, so they don't change any totals."
    );
  }
  void profile;
  return { data: next, notes };
}

/* ------------------------------------------------------------------ */
/* Help content: FAQs and "See an example" samples, per step           */
/* ------------------------------------------------------------------ */

export interface Faq {
  q: string;
  a: string;
}

export const STEP_FAQS: Record<string, Faq[]> = {
  business: [
    { q: "What if I'm a sole proprietor?", a: "Pick “Sole proprietorship”. Your legal name is your own name, and the operating name is the name you trade under — they can be the same." },
    { q: "Where do I find my Business Number?", a: "It's the 9-digit number the CRA gave you when you registered, usually followed by two letters and four digits (like 123456789RC0001). It's on your CRA letters and your GST/HST registration. Leave it blank if you don't have one yet — you can add it later." },
    { q: "What is a fiscal year-end?", a: "The last day of your business year — the date your annual books close. Most small businesses use December 31. It decides which year your income and expenses belong to." },
    { q: "Do I need an HST number?", a: "Only if you're registered for GST/HST. If your revenue is under $30,000 a year you usually don't have to register yet — leave it blank and add it when you register." },
  ],
  accounts: [
    { q: "Do I list my personal bank account?", a: "No — only accounts the business uses. Mixing personal and business money in one account makes the books messy and your accountant unhappy." },
    { q: "What is an opening balance?", a: "How much was in the account on your business start date. It tells the books where you started, so today's balance is right." },
    { q: "What if I don't know the exact balance?", a: "Enter your best guess — you can fix it later in Books. A close number now is better than no number at all." },
  ],
  income: [
    { q: "What counts as an income source?", a: "Any way money regularly comes in — consulting fees, product sales, rent you collect, a monthly retainer. One line per stream is enough." },
    { q: "Is this the same as my customers?", a: "No. A source is the kind of money (like “Consulting”), a customer is who pays it. You'll add customers when you send your first invoice." },
  ],
  categories: [
    { q: "How many categories do I need?", a: "Start with a handful — the ones you'll actually use. You can add more any time from Sales or Expenses." },
    { q: "What is an opening figure?", a: "Money already earned or spent in a category before your start date, just for reference. It doesn't change any totals — the ledger starts from your start date." },
    { q: "What's the difference between revenue and expense categories?", a: "Revenue categories are money coming in (sales, fees). Expense categories are money going out (rent, supplies). Keeping them separate is what makes your profit-and-loss report work." },
  ],
  assets: [
    { q: "What counts as an asset?", a: "Anything the business owns that's worth money — a laptop, a vehicle, office furniture, money owed to you. Small everyday items don't need listing." },
    { q: "What counts as a liability?", a: "Anything the business owes — a bank loan, a credit card balance, money you owe a supplier." },
    { q: "Do I list my house or personal car?", a: "No — only what belongs to the business. If you use your personal car for work, that's a mileage expense, not a business asset." },
  ],
  incorporation: [
    { q: "I'm not incorporated — do I skip this?", a: "Yes. This step is only for corporations. Sole proprietors and partnerships can skip it entirely." },
    { q: "What is a corporation number?", a: "The number on your certificate of incorporation — Ontario numbers are 7 digits, federal ones are too. It's different from your Business Number." },
    { q: "Why upload the papers?", a: "So the details that matter — your incorporation date, jurisdiction, directors — are always with your books, and you don't have to dig them out later." },
  ],
  startdate: [
    { q: "Why does the start date matter?", a: "It's the first day your books cover. Anything before it doesn't belong in this set of books, and reports start counting from here." },
    { q: "What if my business started years ago?", a: "Use the real start date. Your opening balances carry over what the business already owned and owed on that day." },
  ],
  incomedate: [
    { q: "Why is this different from the business start date?", a: "Sometimes the business existed before it earned anything — say you incorporated in January but your first client paid in March. Income tracking starts when the money starts." },
    { q: "Can it be the same as the business start date?", a: "Yes — for most businesses it is. If you're not sure, use the same date." },
  ],
  chart: [
    { q: "What if I don't know which accounts I need?", a: "The ticked ones cover most small businesses. Add more later from Books whenever you need one — nothing here is final." },
    { q: "Can I change this later?", a: "Yes. Rename or add accounts any time in Books. Accounts that already have entries in them stay put, so your history never breaks." },
    { q: "What is a Chart of Accounts, in plain words?", a: "It's the list of buckets your money goes into — one bucket per bank account, per kind of income, per kind of expense. Every invoice, bill and payment lands in one of these buckets, and your reports are just the buckets added up." },
    { q: "What do the numbers mean?", a: "They're just labels so the buckets sort neatly — 1000s are things you own, 2000s are things you owe, 3000s are your stake, 4000s are income, 5000s+ are costs. You never have to memorise them." },
  ],
};

export interface StepSample {
  title: string;
  intro: string;
  lines: string[];
}

export const STEP_SAMPLES: Record<string, StepSample> = {
  business: {
    title: "Example — business details",
    intro: "Here's what a finished business profile looks like. Example only — type your own details.",
    lines: [
      "Legal name: Demo Consulting Ltd.",
      "Operating name: Demo Consulting Ltd.",
      "Business type: Corporation",
      "Address: 123 Sample Street, Toronto, ON M1M 1M1",
      "Phone: +1 416-555-0100 · Email: hello@democonsulting.example",
      "Business Number: 123456789RC0001",
      "HST number: 12345 6789 RT0001",
      "Fiscal year-end: December 31",
    ],
  },
  accounts: {
    title: "Example — accounts",
    intro: "A small business with one bank account, one credit card and a little cash.",
    lines: [
      "Sample Bank Business Chequing (bank) — opening balance $12,500",
      "Sample Bank Visa Business (credit card) — opening balance $850 owed",
      "Petty cash (cash) — opening balance $200",
    ],
  },
  income: {
    title: "Example — income sources",
    intro: "Two ways money comes in for a consulting business.",
    lines: ["Consulting fees — Services", "Monthly support retainer — Support / Retainers"],
  },
  categories: {
    title: "Example — revenue & expense categories",
    intro: "A handful of categories is enough to start.",
    lines: [
      "Revenue: Consulting Revenue, Support Revenue",
      "Expenses: Rent ($2,400 / month), Software & Subscriptions ($189 / month), Travel & Meals, Office Expenses",
    ],
  },
  assets: {
    title: "Example — assets & liabilities",
    intro: "What the business owns and owes on its start date.",
    lines: [
      "Assets: Laptop (Fixed asset) — $2,800 · Office furniture (Fixed asset) — $1,200",
      "Liabilities: Business loan — Sample Bank (Long term liability) — $15,000",
    ],
  },
  incorporation: {
    title: "Example — incorporation details",
    intro: "A corporation incorporated in Ontario.",
    lines: [
      "Incorporation date: 2024-03-15",
      "Jurisdiction: Ontario",
      "Corporation number: 1000123456",
      "Directors: Alex Morgan",
      "Documents: Certificate of Incorporation, Articles of Incorporation",
    ],
  },
  startdate: {
    title: "Example — business start date",
    intro: "The first day the business existed.",
    lines: ["Business start date: 2026-01-01", "That's the day your books start counting from."],
  },
  incomedate: {
    title: "Example — income start date",
    intro: "When income tracking begins — here, the same day as the business started.",
    lines: ["Income start date: 2026-01-01", "If your first client paid later, you'd use that later date instead."],
  },
  chart: {
    title: "Example — chart of accounts",
    intro: "A typical small-business chart — the ticked accounts cover most needs.",
    lines: [
      "Bank: Chequing ✓ · Savings",
      "Accounts Receivable: Accounts Receivable ✓",
      "Other Current Asset: Undeposited Funds ✓",
      "Accounts Payable: Accounts Payable ✓",
      "Other Current Liability: GST/HST Payable ✓",
      "Equity: Owner's Equity ✓ · Retained Earnings ✓",
      "Income: Sales Revenue ✓ · Service Revenue ✓",
      "Expense: Rent ✓ · Utilities ✓ · Salaries & Wages ✓ · Office Expenses ✓",
    ],
  },
};
