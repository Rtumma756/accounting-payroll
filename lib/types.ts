export type ProfileKey = "company" | "personal";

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
  return Math.round(n * 100) / 100;
}

export function fmt(n: number): string {
  return "$" + n.toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function uid(prefix: string): string {
  return prefix + "-" + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
}
