export type ProfileKey = "company" | "personal";

/* ---------- Sales-tax components (Option B split, Dec 24, 2026) ----------
   A record's combined tax stays in its historical `hst` field; the
   split lives in `taxComponents`, whose amounts must sum to `hst`.
   Components ride the existing details-JSONB sidecars (lib/cloud.ts)
   — no schema change, no migration. "UNSPLIT" is the exact-amount /
   legacy combined component: the document (or pre-split history)
   showed one combined figure, so no split is invented for it; it
   posts to the legacy HST Payable / HST Receivable (ITC) accounts
   and reports on the legacy combined line. */
export type TaxComponentCode = "GST" | "HST" | "PST" | "RST" | "QST" | "UNSPLIT";
export type TaxAuthority = "CRA" | "BC" | "SK" | "MB" | "Revenu Québec" | "Legacy";

export interface TaxComponent {
  code: TaxComponentCode;
  /** Display label, e.g. "GST", "PST", "Sales tax (unsplit — exact from document)". */
  label: string;
  /** Rate on the pre-tax base (0 for unsplit/legacy — rate unknown). */
  rate: number;
  amount: number;
  /** True when the buyer can recover it: GST/HST as an ITC, QST as an
      ITR. PST/RST are never recoverable — they stay in the expense
      cost. Unsplit/legacy keeps the historical full-ITC treatment
      until the user edits the record into a known split. */
  recoverable: boolean;
  authority: TaxAuthority;
  /** Derived on load from a legacy record's known tax mode (display /
      report only). Derived components are never packed to the cloud
      sidecars, so loading old books never rewrites their storage;
      saving the record through a form stores real components. */
  derived?: boolean;
}

/** One pick in the wizard's Chart of Accounts step. */
export type ChartPickSource =
  | "standard"
  | "bank"
  | "income"
  | "category"
  | "asset"
  | "liability"
  | "existing"
  | "custom";

export interface ChartPick {
  key: string;
  qbType: string;
  name: string;
  ticked: boolean;
  existingId?: string;
  source: ChartPickSource;
}

/** The setup wizard's working state. Lives in `details.onboardingDraft`
    while the user is mid-setup; cleared when they finish. */
export interface OnboardingDraft {
  // Step 1 — business / personal details
  fullName: string;
  email: string;
  phone: string;
  address: string;
  role: string;
  legalName: string;
  operatingName: string;
  businessType: string;
  businessTypeOther: string;
  companyAddress: string;
  companyPhone: string;
  companyEmail: string;
  businessNumber: string;
  hstNumber: string;
  fiscalYearEnd: string;
  /** Business province — drives the sales-tax rate on invoices. */
  province: string;
  // Step 2 — accounts
  bankAccounts: BankAccountItem[];
  // Step 3 — income sources
  incomeSources: IncomeSource[];
  // Step 4 — revenue & expense categories
  revenueCategories: CategoryItem[];
  expenseCategories: CategoryItem[];
  // Step 5 — assets & liabilities
  assets: AssetItem[];
  liabilities: LiabilityItem[];
  // Step 6 — incorporation
  incorporationDate: string;
  incorporationJurisdiction: string;
  incorporationJurisdictionOther: string;
  corporationNumber: string;
  directors: string;
  incorporationDocs: IncorporationDoc[];
  // Step 7 — business start date
  businessStartDate: string;
  // Step 8 — income start date
  incomeStartDate: string;
  // Step 9 — chart of accounts
  chart: ChartPick[];
}

/** One income source / revenue stream (wizard step 3). */
export interface IncomeSource {
  id: string;
  name: string;
  category: string;
  /** Free text when category is "Other — type your own" (same pattern
      as businessTypeOther). Resolved to `category` on save. */
  categoryOther?: string;
}

/** A bank, credit-card or cash account the business actually uses (wizard step 2). */
export interface BankAccountItem {
  id: string;
  name: string;
  type: "bank" | "credit-card" | "cash";
  openingBalance: number;
}

/** A revenue or expense category, with an optional opening figure (wizard step 4). */
export interface CategoryItem {
  name: string;
  opening?: number;
}

/** An asset or liability with an opening value (wizard step 5). */
export interface AssetItem {
  id: string;
  name: string;
  type: string;
  value: number;
}
export interface LiabilityItem {
  id: string;
  name: string;
  type: string;
  value: number;
}

/** An incorporation document kept with the profile (wizard step 6).
    Cloud accounts: the file lives in the private Storage bucket and only
    storagePath is kept. Local mode: a data URL is kept instead. */
export interface IncorporationDoc {
  id: string;
  name: string;
  storagePath?: string;
  dataUrl?: string;
  addedAt: string; // ISO date
}

export interface ProfileDetails {
  // Personal
  fullName: string;
  email: string;
  phone: string;
  address: string;
  role: string;
  // Company
  legalName: string;
  operatingName: string;
  businessNumber: string;
  hstNumber: string;
  companyAddress: string;
  companyPhone: string;
  companyEmail: string;
  fiscalYearEnd: string;
  payrollAccount: string;
  currency: string;
  // ---- onboarding (all optional — older profiles simply lack them) ----
  /** sole proprietorship / partnership / corporation / other (free text) */
  businessType?: string;
  /** Province / territory the business is based in — drives the
      sales-tax rate on invoices (HST 13% in Ontario, GST 5% in
      Alberta, GST+QST in Quebec, …). */
  province?: string;
  /** First day the business existed — the books start here. */
  businessStartDate?: string;
  /** First day income is tracked from — may differ from the business start. */
  incomeStartDate?: string;
  incorporationDate?: string;
  incorporationJurisdiction?: string;
  corporationNumber?: string;
  directors?: string;
  /** True once the setup wizard has been finished. */
  onboardingDone?: boolean;
  /** True when the current books are the demo seed loaded from Setup.
      Set by the seed functions, cleared by emptyData() (Clear all data).
      Older profiles simply lack it — Setup labels fall back to the
      empty-books wording. */
  isDemo?: boolean;
  /** True once the user has seen the wizard and chosen "Skip setup for now". */
  onboardingStarted?: boolean;
  /** Step index the wizard should resume at. */
  onboardingStep?: number;
  /** The wizard's in-progress draft (saved on every Next/Skip so the
      user can leave and pick up where they left off). Cleared on finish. */
  onboardingDraft?: OnboardingDraft;
  incomeSources?: IncomeSource[];
  revenueCategories?: CategoryItem[];
  expenseCategories?: CategoryItem[];
  assets?: AssetItem[];
  liabilities?: LiabilityItem[];
  bankAccounts?: BankAccountItem[];
  incorporationDocs?: IncorporationDoc[];
  /* ---- feature data (stored here, in the profiles.details JSONB, so
      it syncs through the existing cloud save/load with no migration
      and no new tables — see lib/cloud.ts normalizeAppData) ---- */
  /** Financial-planning budgets (feature: Planning tab). */
  budgets?: Budget[];
  /** What-if scenarios (feature: Planning tab). */
  scenarios?: Scenario[];
  /** Revenue-recognition schedules (feature: Revenue tab). */
  revSchedules?: RevSchedule[];
  /** Imported bank statements, kept for reconciliation. */
  bankStatements?: BankStatement[];
  /** Completed reconciliation checks, one per period × kind. */
  reconRecords?: ReconRecord[];
  /** Locked accounting periods. */
  periodLocks?: PeriodLock[];
  /** Named reports saved from the custom report builder. */
  savedReports?: SavedReport[];
  /* ---- bookkeeping automation (stored here, in profiles.details
      JSONB, so it syncs through the existing cloud save/load with no
      migration and no new tables — see lib/cloud.ts) ---- */
  /** Rules learned from the user's own past categorisations. */
  learnedRules?: LearnedRule[];
  /** Payroll settings per employee id (pay frequency, TD1 claim
      amounts, opening YTD). Stored here, in profiles.details JSONB,
      because the employees table has no columns for them and no live
      schema change is authorised; lib/cloud.ts packs/unpacks them. */
  employeePayroll?: Record<string, EmployeePayrollSettings>;
  /** Sales-tax portion + components/mode per expense id, same
      details-JSONB reason (expenses table has no tax columns). */
  expenseTax?: Record<
    string,
    {
      hst: number;
      taxComponents?: TaxComponent[];
      taxMode?: string;
      taxLabel?: string;
      taxRate?: number;
      provincialTaxable?: boolean;
      federalTaxable?: boolean;
    }
  >;
  /** Customer province (place of supply) per customer id — the
      customers table has no province column, so it rides here and
      defaults a new invoice's tax mode. No migration. */
  customerProvinces?: Record<string, { province: string }>;
  /* ---- no-column record fields (same details-JSONB packing, see
      lib/cloud.ts packedDetails/normalizeAppData). These sidecars are
      transport only: normalizeAppData unpacks them onto the records
      and strips them from the in-memory details, and packedDetails
      rebuilds them from the records on every save — so a field the
      user cleared can never resurrect from a stale sidecar. ---- */
  /** Vendor default expense account per vendor id (vendors table has
      no column for it). */
  vendorDefaults?: Record<string, { defaultAccount: string }>;
  /** Invoice tax mode/label/rate, sent date and partial-payment
      amount per invoice id (invoices table has no columns for them;
      losing amountPaid would let a part-paid invoice be paid twice). */
  invoiceExtras?: Record<
    string,
    {
      taxMode?: string;
      taxLabel?: string;
      taxRate?: number;
      taxComponents?: TaxComponent[];
      sentAt?: string;
      amountPaid?: number;
    }
  >;
  /** Bill tax mode/label/rate + components per bill id (bills table
      has only the combined `hst` column). */
  billExtras?: Record<
    string,
    {
      taxMode?: string;
      taxLabel?: string;
      taxRate?: number;
      taxComponents?: TaxComponent[];
      provincialTaxable?: boolean;
      federalTaxable?: boolean;
    }
  >;
  /** Employer CPP/EI, total remittance and remittance due date per
      pay-run id (pay_runs table has no columns for them). */
  payRunExtras?: Record<
    string,
    {
      employerCpp?: number;
      employerEi?: number;
      totalRemittance?: number;
      remittanceDue?: string;
    }
  >;
  /** Expense receipt-photo metadata per expense id. The attachments
      table only allows owner_type invoice/bill, so expense photos
      ride here as metadata + Storage path (never image bytes); the
      file itself is uploaded to the private bucket like invoice/bill
      attachments. */
  expenseAttachments?: Record<
    string,
    {
      id: string;
      name: string;
      storagePath?: string;
      addedAt: string;
      ocrText?: string;
    }[]
  >;
  /** Saved bank-statement column-mapping profiles: a named mapping of
      CSV column headers to roles, so the same bank's file maps itself
      next month instead of re-mapping columns on every import. */
  columnMappingProfiles?: ColumnMappingProfile[];
}

/** Per-employee payroll settings beyond the employees-table columns. */
export interface EmployeePayrollSettings {
  /** Pay periods per year: 12 monthly, 24 semi-monthly, 26 bi-weekly, 52 weekly. */
  payPeriodsPerYear?: number;
  /** TD1 federal total claim amount. Undefined = basic personal amount. */
  td1FederalClaim?: number;
  /** TD1ON total claim amount. Undefined = Ontario basic personal amount. */
  td1OntarioClaim?: number;
  /** Extra tax the employee asked to have withheld each pay period (TD1). */
  additionalTaxPerPeriod?: number;
  /** Opening year-to-date figures before the runs in these books
      (mid-year hire / prior payroll elsewhere), for CPP/EI caps. */
  openingYtdGross?: number;
  openingYtdCpp?: number;
  openingYtdCpp2?: number;
  openingYtdEi?: number;
}

/* ---------- Bookkeeping automation ---------- */

/** One learned categorisation rule: a payee the user has posted to the
    same account 2+ times. Learned rules beat keyword rules in
    suggestCategory — but every suggestion is still shown for the user
    to confirm, never posted silently. */
export interface LearnedRule {
  id: string;
  /** Normalised payee key, e.g. "rogers communications". */
  payee: string;
  /** "code name" chart label. */
  account: string;
  category: string;
  hits: number;
  lastUsed: string; // ISO date
}

/** A saved bank-statement column mapping: which CSV header is the
    date, the description, the amount, and so on, for one bank's
    export layout. Headers match case-insensitively on import. */
export interface ColumnMappingProfile {
  id: string;
  name: string;
  mapping: {
    header: string;
    role: "date" | "description" | "amount" | "debit" | "credit" | "ignore";
    /** Which occurrence of this header (0-based) the role belongs to —
        a bank file can carry two "Amount" columns (debit + credit);
        header name alone cannot tell them apart. Undefined on profiles
        saved before this field: occurrence is then derived from the
        entry's order among same-header entries. */
    occurrence?: number;
  }[];
}

export interface Customer {
  id: string;
  name: string;
  email: string;
  phone: string;
  address: string;
  /** Province / territory of supply for this customer — a new
      invoice defaults its sales-tax mode from here (place of
      supply), falling back to the province read from `address`,
      then the business province. Rides the details-JSONB
      customerProvinces sidecar (no customers-table column). */
  province?: string;
}

export interface Vendor {
  id: string;
  name: string;
  email: string;
  phone: string;
  category: string;
  /** Default expense account for this vendor's bills — prefilled when
      you pick the vendor on a bill, and used by auto-categorisation
      when the vendor's name appears on an imported statement line. */
  defaultAccount?: string;
}

export interface Product {
  id: string;
  name: string;
  description: string;
  price: number;
  taxable: boolean;
}

export type AccountType = "Asset" | "Liability" | "Equity" | "Income" | "Expense";

export interface Account {
  id: string;
  code: string;
  name: string;
  type: AccountType;
}

export type EmployeeType = "salary" | "hourly" | "contractor";

export interface Employee extends EmployeePayrollSettings {
  id: string;
  name: string;
  email: string;
  role: string;
  type: EmployeeType;
  /** Salary (or contractor flat amount) PER PAY PERIOD. Monthly (12)
      is the default frequency, matching older records. */
  salary: number;
  hourlyRate: number;
  hours: number; // hours per pay period (hourly)
}

export interface InvoiceLine {
  desc: string;
  qty: number;
  rate: number;
  /** Whether HST applies to this line. Undefined on older records
      means taxable (the old behaviour); a non-taxable product sets
      this to false and the line contributes $0 HST. Stored inside
      the lines JSONB, so no schema change is needed. */
  taxable?: boolean;
  /** Product this line was filled from, when picked from the list. */
  productId?: string;
  /** Per-line sales tax: "taxable" (default) counts toward the tax
      base; "zero" (zero-rated) and "exempt" don't. */
  tax?: "taxable" | "zero" | "exempt";
  /* taxable and tax are two spellings of the same per-line choice
     (audit branch / master province-tax); code that sets one sets
     both, and tax calc treats either non-taxable spelling as $0. */
  /** Per-line provincial taxability: false = this line is taxable
      for GST/HST but exempt from the provincial component
      (PST/RST/QST) — e.g. a PST-exempt service in BC. Undefined =
      provincial tax applies whenever the line is taxable (the old
      behaviour). Stored inside the lines JSONB, no schema change.
      A zero-rated/exempt line charges no tax at all regardless. */
  provincialTaxable?: boolean;
  /** Reverse split: false = this line is taxable for the provincial
      component (PST/RST/QST) but exempt from GST/HST — "GST no,
      PST yes". Undefined = GST/HST applies whenever the line is
      taxable (the old behaviour). Stored inside the lines JSONB, no
      schema change. Both flags false = no sales tax on the line;
      a zero-rated/exempt line charges nothing regardless. */
  federalTaxable?: boolean;
}

/** A photo attached to a bill or invoice (receipt, supplier invoice, etc.).
    Stored as a downscaled JPEG data URL alongside the record, so it
    survives reloads with the bill/invoice it belongs to. */
export interface Attachment {
  id: string;
  name: string;
  /** Downscaled JPEG data URL (max ~1200px on the long edge). */
  dataUrl: string;
  addedAt: string; // ISO date
  /** OCR text read from this image, when the user ran "Read details". */
  ocrText?: string;
  /** Supabase Storage path (cloud accounts only). When set, the image file
      lives in Storage and dataUrl is the public URL, not embedded bytes. */
  storagePath?: string;
}

export interface Invoice {
  id: string;
  number: string;
  customerId: string;
  date: string;
  dueDate: string;
  lines: InvoiceLine[];
  subtotal: number;
  /** Sales-tax amount on this invoice — named "hst" for history, but it
      holds whatever tax the invoice's tax mode charges (GST, PST, QST,
      HST, or 0 for zero-rated/exempt). */
  hst: number;
  total: number;
  status: "Unpaid" | "Paid" | "Overdue";
  attachments: Attachment[];
  /** Where this record came from, e.g. "Imported from bills-nov.xlsx". */
  source?: string;
  /** Sales-tax mode id (lib/tax.ts TAX_MODES) — defaults from the
      customer's province (place of supply), then the business
      province; overridable per invoice. */
  taxMode?: string;
  /** Human tax label shown on the invoice, e.g. "HST 13%" or
      "GST 5% + QST 9.975%". */
  taxLabel?: string;
  /** Combined tax rate actually applied (used by the "tax on file"
      checks instead of assuming 13%). */
  taxRate?: number;
  /** Split of `hst` into GST/HST/PST/RST/QST components (or one
      unsplit exact/legacy component). Amounts sum to `hst`. */
  taxComponents?: TaxComponent[];
  /** Date the invoice was sent to the customer (mark-sent). */
  sentAt?: string;
  /** Amount paid so far (partial payments); status becomes Paid when
      amountPaid >= total. */
  amountPaid?: number;
}

export interface Bill {
  id: string;
  number: string;
  vendorId: string;
  date: string;
  dueDate: string;
  description: string;
  subtotal: number;
  hst: number;
  total: number;
  status: "Unpaid" | "Paid";
  expenseAccount: string;
  attachments: Attachment[];
  /** Where this record came from, e.g. "Imported from bills-nov.xlsx". */
  source?: string;
  /** Sales-tax mode id (lib/tax.ts TAX_MODES) the bill was taxed
      under — default from the business province, overridable. */
  taxMode?: string;
  taxLabel?: string;
  /** Combined tax rate actually applied. */
  taxRate?: number;
  /** Split of `hst` into components; amounts sum to `hst`. Only the
      recoverable part (GST/HST ITC, QST ITR) leaves the expense cost. */
  taxComponents?: TaxComponent[];
  /** False = GST/HST was charged but the provincial component
      (PST/RST/QST) was not (provincial-exempt purchase). Undefined
      = provincial tax applies. Rides the billExtras sidecar. */
  provincialTaxable?: boolean;
  /** Reverse split: false = the provincial component (PST/RST/QST)
      was charged but GST/HST was not (GST-exempt purchase).
      Undefined = GST/HST applies. Rides the billExtras sidecar. */
  federalTaxable?: boolean;
}

export interface Expense {
  id: string;
  date: string;
  description: string;
  category: string;
  /** Total paid, HST included when hst > 0. */
  amount: number;
  account: string;
  /** Combined sales-tax portion of `amount` (historical name). The
      expense account is debited amount minus the RECOVERABLE part
      only (GST/HST ITC + QST ITR); non-recoverable PST/RST stays in
      the expense cost. Undefined/0 on older records = no tax split. */
  hst?: number;
  /** Sales-tax mode id the expense was split under. */
  taxMode?: string;
  taxLabel?: string;
  taxRate?: number;
  /** Split of `hst` into components; amounts sum to `hst`. */
  taxComponents?: TaxComponent[];
  /** False = the amount includes GST/HST only, no provincial
      component (PST/RST/QST-exempt purchase). Undefined =
      provincial tax applies. Rides the expenseTax sidecar. */
  provincialTaxable?: boolean;
  /** Reverse split: false = the amount includes the provincial
      component (PST/RST/QST) only, no GST/HST. Undefined = GST/HST
      applies. Rides the expenseTax sidecar. */
  federalTaxable?: boolean;
  /** Receipt photos attached to this expense (OCR text kept on each). */
  attachments?: Attachment[];
}

export interface Txn {
  id: string;
  date: string;
  account: string;
  description: string;
  amount: number;
  kind: "income" | "expense";
  category: string;
  /** Where this record came from, e.g. "Bank statement import — RBC Nov 2026.csv". */
  source?: string;
}

export interface PayStub {
  employeeId: string;
  name: string;
  gross: number;
  cpp: number;
  /** Second additional CPP (CPP2) for this run, 0 when earnings are
      below the $74,600 YMPE. */
  cpp2?: number;
  ei: number;
  fedTax: number;
  provTax: number;
  net: number;
  /** Bonus added to gross for this run only. */
  bonus?: number;
  /** Hours this run was calculated on (hourly staff only). */
  hoursWorked?: number;
  /** Employer share: CPP + CPP2 matched, EI at 1.4x. */
  employerCpp?: number;
  employerEi?: number;
  /** Ontario surtax / Health Premium included in provTax (per period). */
  onSurtax?: number;
  onHealthPremium?: number;
  /** Year-to-date after this stub (opening + prior runs + this run). */
  ytdGross?: number;
  ytdCpp?: number;
  ytdCpp2?: number;
  ytdEi?: number;
}

export interface PayRun {
  id: string;
  period: string;
  date: string;
  status: "Draft" | "Review" | "Approved" | "Paid";
  stubs: PayStub[];
  gross: number;
  net: number;
  /** Employer CPP (+CPP2) and EI for the whole run. */
  employerCpp?: number;
  employerEi?: number;
  /** Full amount to remit to CRA (employee + employer CPP/EI + tax). */
  totalRemittance?: number;
  /** Remittance due date (15th of the month after the pay date). */
  remittanceDue?: string;
}

export interface LedgerEntry {
  id: string;
  date: string;
  description: string;
  account: string;
  debit: number;
  credit: number;
  ref: string;
}

/* ---------- Financial planning ---------- */

/** A budget line: one chart account, one period. `month` is 0-based
    (0 = January) and only set when period is "monthly". */
export interface Budget {
  id: string;
  accountCode: string;
  period: "monthly" | "annual";
  year: number;
  month?: number;
  amount: number;
}

/** A what-if scenario: percentage shifts applied to trailing actuals. */
export interface Scenario {
  id: string;
  name: string;
  revenueChangePct: number;
  expenseChangePct: number;
}

/* ---------- Revenue recognition (IFRS 15 / ASC 606 style) ---------- */

export type RevMethod = "monthly" | "milestone";

export interface RevScheduleEntry {
  id: string;
  date: string; // due date for this slice
  amount: number;
  status: "scheduled" | "recognized";
  ledgerRef?: string;
}

export interface RevMilestone {
  id: string;
  label: string;
  date: string;
  amount: number;
  status: "pending" | "recognized";
  ledgerRef?: string;
}

/** A contract's revenue, recognised over time instead of all at once.
    Created from an invoice: the full amount is first reclassified from
    the revenue account to Deferred Revenue, then each slice is
    recognised (Dr Deferred Revenue / Cr Revenue) as it is earned. */
export interface RevSchedule {
  id: string;
  invoiceId: string;
  invoiceNumber: string;
  customerName: string;
  description: string;
  total: number;
  method: RevMethod;
  startDate: string;
  endDate: string;
  months: number; // monthly method only
  deferredAccount: string; // "code name" label
  revenueAccount: string; // "code name" label
  entries: RevScheduleEntry[]; // monthly method
  milestones: RevMilestone[]; // milestone method
  status: "active" | "cancelled";
  createdAt: string;
}

/* ---------- Bank statements & reconciliation ---------- */

/** One line of an imported bank statement. Amount is signed:
    positive = money in, negative = money out. `matchedLedgerId` is
    the ledger entry this line was matched to, if any. */
export interface BankStatementLine {
  id: string;
  date: string;
  description: string;
  amount: number;
  matchedLedgerId?: string;
  status: "matched" | "unmatched";
}

export interface BankStatement {
  id: string;
  name: string; // file name / source
  importedAt: string;
  lines: BankStatementLine[];
}

export type ReconKind = "bank" | "ar" | "ap" | "tieout";

/** A completed reconciliation check for one period (YYYY-MM). */
export interface ReconRecord {
  id: string;
  period: string;
  kind: ReconKind;
  statementId?: string;
  statementBalance?: number;
  ledgerBalance?: number;
  difference: number;
  status: "reconciled" | "outstanding";
  matchedCount: number;
  unmatchedCount: number;
  note?: string;
  completedAt: string;
}

/** A locked accounting period. Locked periods reject back-dated
    edits and postings; unlocking requires a reason, which is logged.
    Unlocked periods stay in the list as history (`unlockedAt` set). */
export interface PeriodLock {
  period: string; // YYYY-MM
  lockedAt: string;
  unlockedAt?: string;
  unlockLog: { at: string; reason: string }[];
}

/* ---------- Custom report builder ---------- */

export type SavedReportType = "pl" | "bs" | "cashflow" | "trial" | "custom";

export interface SavedReport {
  id: string;
  name: string;
  type: SavedReportType;
  startDate: string;
  endDate: string;
  accountCodes: string[]; // [] = all accounts
  groupBy: "account" | "type" | "month";
  sortBy: "name" | "amount-desc" | "amount-asc";
  columns: string[]; // subset of: account, type, debit, credit, balance
  createdAt: string;
}

export interface AppData {
  details: ProfileDetails;
  customers: Customer[];
  vendors: Vendor[];
  products: Product[];
  accounts: Account[];
  employees: Employee[];
  invoices: Invoice[];
  bills: Bill[];
  expenses: Expense[];
  transactions: Txn[];
  payRuns: PayRun[];
  ledger: LedgerEntry[];
}

export const HST_RATE = 0.13;

export function round2(n: number): number {
  // Money guard: NaN/Infinity from a bad input must never reach the
  // ledger, a pay stub, or a formatted total — they round to $0.
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 100) / 100;
  // Normalize -0 (e.g. round2(-0.001)) so money never shows "$-0.00".
  return r === 0 ? 0 : r;
}

export function fmt(n: number): string {
  // Round through round2 first: a value like -0.001 would otherwise
  // format as "$-0.00". After rounding, -0 is normalized to 0.
  // Negatives read "-$1,229.00" (sign before the $), never "$-1,229.00".
  const v = round2(n);
  const sign = v < 0 ? "-" : "";
  return sign + "$" + Math.abs(v).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** YYYY-MM-DD in the USER's local timezone. `toISOString()` is UTC:
    a local-midnight date (due date +30 days, remittance 15th) read
    back through UTC lands a day early east of Greenwich and "today"
    lands a day late in the evening west of it. Every date-only
    value in the books goes through here (or localToday). */
export function isoLocalDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function uid(prefix: string): string {
  return prefix + "-" + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
}
