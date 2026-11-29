export type ProfileKey = "company" | "personal";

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
}

export interface Customer {
  id: string;
  name: string;
  email: string;
  phone: string;
  address: string;
}

export interface Vendor {
  id: string;
  name: string;
  email: string;
  phone: string;
  category: string;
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

export interface Employee {
  id: string;
  name: string;
  email: string;
  role: string;
  type: EmployeeType;
  salary: number; // monthly salary, or flat amount for contractors
  hourlyRate: number;
  hours: number;
}

export interface InvoiceLine {
  desc: string;
  qty: number;
  rate: number;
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
  hst: number;
  total: number;
  status: "Unpaid" | "Paid" | "Overdue";
  attachments: Attachment[];
  /** Where this record came from, e.g. "Imported from bills-nov.xlsx". */
  source?: string;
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
}

export interface Expense {
  id: string;
  date: string;
  description: string;
  category: string;
  amount: number;
  account: string;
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
  ei: number;
  fedTax: number;
  provTax: number;
  net: number;
}

export interface PayRun {
  id: string;
  period: string;
  date: string;
  status: "Draft" | "Review" | "Approved" | "Paid";
  stubs: PayStub[];
  gross: number;
  net: number;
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
  const r = Math.round(n * 100) / 100;
  // Normalize -0 (e.g. round2(-0.001)) so money never shows "$-0.00".
  return r === 0 ? 0 : r;
}

export function fmt(n: number): string {
  // Round through round2 first: a value like -0.001 would otherwise
  // format as "$-0.00". After rounding, -0 is normalized to 0.
  const v = round2(n);
  return "$" + v.toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function uid(prefix: string): string {
  return prefix + "-" + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
}
