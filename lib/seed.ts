import {
  Account,
  AppData,
  Bill,
  Customer,
  Employee,
  Expense,
  HST_RATE,
  Invoice,
  LedgerEntry,
  PayRun,
  PayStub,
  Product,
  ProfileDetails,
  ProfileKey,
  round2,
  uid,
  Vendor,
} from "./types";
import { assignChartCodes, buildChartPicks, qbTypeFor } from "./onboarding";

/* ---------- Canadian payroll estimates (2026, CRA T4032-ON) ----------
   Source: CRA Payroll Deductions Tables T4032-ON, effective Jan 1, 2026
   (canada.ca — "Payroll Deductions Tables – CPP, EI, and income tax
   deductions – Ontario"), verified Dec 2, 2026:
   - CPP 5.95% on earnings above the $3,500/yr basic exemption, up to
     the $74,600 YMPE — max $4,230.45/yr. CPP2 (second additional) 4%
     on earnings $74,600–$85,000 (YAMPE) — max $416/yr. Employer
     matches both, dollar for dollar.
   - EI 1.63% on insurable earnings up to $68,900 MIE — max
     $1,123.07/yr. Employer pays 1.4x the employee premium.
   - Federal brackets: 14% to $58,523; 20.5% to $117,045; 26% to
     $181,440; 29% to $258,482; 33% above. Basic personal amount
     $16,452, phased down to $14,829 between $181,440 and $258,482.
   - Ontario brackets: 5.05% to $53,891; 9.15% to $107,785; 11.16% to
     $150,000; 12.16% to $220,000; 13.16% above. Basic personal amount
     $12,989.
   NOT included (so these stay estimates): Ontario surtax and the
   Ontario Health Premium, and CRA's PDOC adjustments for high earners
   or mid-year starts. The app labels every figure an estimate and
   tells the user to confirm against CRA payroll tables before
   remitting. */

const FED_BRACKETS: [number, number][] = [
  [58523, 0.14],
  [117045, 0.205],
  [181440, 0.26],
  [258482, 0.29],
  [Infinity, 0.33],
];
const ON_BRACKETS: [number, number][] = [
  [53891, 0.0505],
  [107785, 0.0915],
  [150000, 0.1116],
  [220000, 0.1216],
  [Infinity, 0.1316],
];

/** Federal basic personal amount for 2026: $16,452 up to $181,440 of
    net income, phased down to $14,829 at $258,482 and above. */
export function federalBpa(annual: number): number {
  if (annual <= 181440) return 16452;
  if (annual >= 258482) return 14829;
  return round2(16452 - ((annual - 181440) / (258482 - 181440)) * (16452 - 14829));
}

function annualTax(annual: number, brackets: [number, number][], bpa: number): number {
  const taxable = Math.max(0, annual - bpa);
  let tax = 0;
  let prev = 0;
  for (const [limit, rate] of brackets) {
    const slice = Math.min(taxable, limit) - prev;
    if (slice > 0) tax += slice * rate;
    prev = limit;
    if (taxable <= limit) break;
  }
  return tax;
}

export interface Deductions {
  cpp: number;
  /** Second additional CPP contribution (4% on $74,600–$85,000/yr). */
  cpp2: number;
  ei: number;
  fedTax: number;
  provTax: number;
}

/** Monthly deductions for one pay period, annualising the period's
    gross (gross × 12) the way the simplified monthly method does.
    Contractors have nothing withheld. */
export function calcDeductions(gross: number, type: string): Deductions {
  if (type === "contractor") return { cpp: 0, cpp2: 0, ei: 0, fedTax: 0, provTax: 0 };
  const annual = gross * 12;
  const cpp = Math.min(Math.max(annual - 3500, 0) * 0.0595, 4230.45) / 12;
  const cpp2 = Math.min(Math.max(annual - 74600, 0), 10400) * 0.04 / 12;
  const ei = Math.min(annual * 0.0163, 1123.07) / 12;
  const fedTax = annualTax(annual, FED_BRACKETS, federalBpa(annual)) / 12;
  const provTax = annualTax(annual, ON_BRACKETS, 12989) / 12;
  return { cpp: round2(cpp), cpp2: round2(cpp2), ei: round2(ei), fedTax: round2(fedTax), provTax: round2(provTax) };
}

/** Employer share for one stub: CPP + CPP2 matched dollar for dollar,
    EI at 1.4x the employee premium (CRA T4032-ON 2026). */
export function employerShare(stub: Pick<PayStub, "cpp" | "cpp2" | "ei">): { employerCpp: number; employerEi: number } {
  return {
    employerCpp: round2((stub.cpp ?? 0) + (stub.cpp2 ?? 0)),
    employerEi: round2(stub.ei * 1.4),
  };
}

/** Remittance due date for a pay date: the 15th of the following month
    (the standard CRA deadline for most small employers; confirm your
    own remitter type — quarterly and accelerated thresholds differ). */
export function remittanceDueDate(payDate: string): string {
  const [y, m] = payDate.split("-").map(Number);
  const d = new Date(y, m, 15); // month m (0-based) = the month after
  return d.toISOString().slice(0, 10);
}

/** Totals for a set of stubs: employee deductions, employer share, and
    the full amount to remit to CRA. */
export function payRunTotals(stubs: PayStub[]): {
  gross: number;
  net: number;
  cpp: number;
  ei: number;
  fedTax: number;
  provTax: number;
  employerCpp: number;
  employerEi: number;
  totalRemittance: number;
} {
  const sum = (f: (s: PayStub) => number) => round2(stubs.reduce((t, s) => t + f(s), 0));
  const gross = sum((s) => s.gross);
  const net = sum((s) => s.net);
  const cpp = sum((s) => s.cpp + (s.cpp2 ?? 0));
  const ei = sum((s) => s.ei);
  const fedTax = sum((s) => s.fedTax);
  const provTax = sum((s) => s.provTax);
  const employerCpp = sum((s) => s.employerCpp ?? 0);
  const employerEi = sum((s) => s.employerEi ?? 0);
  return {
    gross,
    net,
    cpp,
    ei,
    fedTax,
    provTax,
    employerCpp,
    employerEi,
    totalRemittance: round2(cpp + employerCpp + ei + employerEi + fedTax + provTax),
  };
}

export function grossFor(emp: Employee): number {
  if (emp.type === "hourly") return round2(emp.hourlyRate * emp.hours);
  return round2(emp.salary);
}

export function stubFor(emp: Employee): PayStub {
  return stubForAdjusted(emp, {});
}

/** A pay stub for one employee in one run, with per-run adjustments:
    `hours` overrides the employee's usual hours (hourly staff),
    `bonus` is added to gross for this run only. */
export function stubForAdjusted(emp: Employee, adj: { hours?: number; bonus?: number }): PayStub {
  const base = emp.type === "hourly" ? round2(emp.hourlyRate * (adj.hours ?? emp.hours)) : round2(emp.salary);
  const bonus = round2(adj.bonus ?? 0);
  const gross = round2(base + bonus);
  const d = calcDeductions(gross, emp.type);
  const net = round2(gross - d.cpp - d.cpp2 - d.ei - d.fedTax - d.provTax);
  const share = employerShare({ cpp: d.cpp, cpp2: d.cpp2, ei: d.ei });
  return {
    employeeId: emp.id,
    name: emp.name,
    gross,
    cpp: d.cpp,
    cpp2: d.cpp2,
    ei: d.ei,
    fedTax: d.fedTax,
    provTax: d.provTax,
    net,
    bonus: bonus || undefined,
    hoursWorked: emp.type === "hourly" ? adj.hours ?? emp.hours : undefined,
    employerCpp: share.employerCpp,
    employerEi: share.employerEi,
  };
}

/* ---------- Demo seed: Demo Consulting Ltd. (Company profile) ----------
   ALL of this is fictional sample data — dummy company, dummy people,
   dummy clients and round sample figures — so the demo never shows
   real names, real businesses or real activity. Guest mode never loads
   it automatically; it only appears when the user explicitly chooses
   "Load demo data" in Setup. */

export const TARGET_CASH = 80000;
export const TARGET_PAYROLL_GROSS = 26000;
export const TARGET_PAYROLL_NET = 19000;

const companyDetails: ProfileDetails = {
  fullName: "Alex Morgan",
  email: "alex.morgan@example.com",
  phone: "+1 416-555-0100",
  address: "123 Sample Street, Toronto, ON M1M 1M1",
  role: "Owner / Director",
  legalName: "Demo Consulting Ltd.",
  operatingName: "Demo Consulting Ltd.",
  businessNumber: "123456789RC0001",
  hstNumber: "12345 6789 RT0001",
  companyAddress: "123 Sample Street, Toronto, ON M1M 1M1",
  companyPhone: "+1 416-555-0100",
  companyEmail: "hello@democonsulting.example",
  fiscalYearEnd: "December 31",
  payrollAccount: "RP0001",
  currency: "CAD",
  isDemo: true,
};

const accounts: Account[] = [
  { id: "a1000", code: "1000", name: "Cash — Bank", type: "Asset" },
  { id: "a1100", code: "1100", name: "Accounts Receivable", type: "Asset" },
  { id: "a1200", code: "1200", name: "HST Receivable (ITC)", type: "Asset" },
  { id: "a1400", code: "1400", name: "Equipment", type: "Asset" },
  { id: "a2000", code: "2000", name: "Accounts Payable", type: "Liability" },
  { id: "a2100", code: "2100", name: "HST Payable", type: "Liability" },
  { id: "a2200", code: "2200", name: "CPP Payable", type: "Liability" },
  { id: "a2300", code: "2300", name: "EI Payable", type: "Liability" },
  { id: "a2400", code: "2400", name: "Income Tax Payable", type: "Liability" },
  { id: "a2500", code: "2500", name: "Payroll Payable", type: "Liability" },
  { id: "a3000", code: "3000", name: "Owner's Equity", type: "Equity" },
  { id: "a3100", code: "3100", name: "Retained Earnings", type: "Equity" },
  { id: "a4000", code: "4000", name: "Consulting Revenue", type: "Income" },
  { id: "a4100", code: "4100", name: "Support Revenue", type: "Income" },
  { id: "a5000", code: "5000", name: "Salaries & Wages", type: "Expense" },
  { id: "a5100", code: "5100", name: "Contractor Fees", type: "Expense" },
  { id: "a5200", code: "5200", name: "Office Expenses", type: "Expense" },
  { id: "a5300", code: "5300", name: "Software & Subscriptions", type: "Expense" },
  { id: "a5400", code: "5400", name: "Travel & Meals", type: "Expense" },
];

const customers: Customer[] = [
  { id: "c1", name: "Northwind Traders", email: "accounts@northwind.example", phone: "+1 416-555-0142", address: "Toronto, ON" },
  { id: "c2", name: "Harbourview Logistics", email: "billing@harbourview.example", phone: "+1 416-555-0187", address: "Toronto, ON" },
  { id: "c3", name: "BlueMountain Media", email: "finance@bluemountain.example", phone: "+1 905-555-0119", address: "Mississauga, ON" },
  { id: "c4", name: "Lakeside Health Group", email: "finance@lakeside.example", phone: "+1 613-555-0163", address: "Ottawa, ON" },
];

const vendors: Vendor[] = [
  { id: "v1", name: "TrueNorth Telecom", email: "billing@truenorth.example", phone: "+1 416-555-0101", category: "Telecom" },
  { id: "v2", name: "CloudSuite Software", email: "billing@cloudsuite.example", phone: "+1 416-555-0148", category: "Software" },
  { id: "v3", name: "LedgerPro Accounting", email: "billing@ledgerpro.example", phone: "+1 416-555-0129", category: "Software" },
  { id: "v4", name: "Maple Office Supply", email: "orders@mapleoffice.example", phone: "+1 416-555-0177", category: "Office supplies" },
  { id: "v5", name: "Metro Mobile", email: "billing@metromobile.example", phone: "+1 416-555-0113", category: "Telecom" },
];

const products: Product[] = [
  { id: "p1", name: "Website Development", description: "Website build and launch", price: 8500, taxable: true },
  { id: "p2", name: "Monthly IT Support", description: "Monthly IT support retainer", price: 7200, taxable: true },
  { id: "p3", name: "Cloud Migration", description: "Cloud migration hours", price: 6400, taxable: true },
  { id: "p4", name: "Business Consulting", description: "Business consulting", price: 5600, taxable: true },
  { id: "p5", name: "Systems Review", description: "Systems and process review", price: 3800, taxable: true },
];

const employees: Employee[] = [
  { id: "e1", name: "Alex Morgan", email: "alex.morgan@democonsulting.example", role: "Owner / Director", type: "salary", salary: 6000, hourlyRate: 0, hours: 0 },
  { id: "e2", name: "Jordan Lee", email: "jordan.lee@democonsulting.example", role: "Operations Lead", type: "salary", salary: 5000, hourlyRate: 0, hours: 0 },
  { id: "e3", name: "Casey Patel", email: "casey.patel@democonsulting.example", role: "Consultant", type: "salary", salary: 4500, hourlyRate: 0, hours: 0 },
  { id: "e4", name: "Sam Rivera", email: "sam.rivera@democonsulting.example", role: "Developer", type: "salary", salary: 4000, hourlyRate: 0, hours: 0 },
  { id: "e5", name: "Taylor Nguyen", email: "taylor.nguyen@democonsulting.example", role: "Support Analyst", type: "hourly", salary: 0, hourlyRate: 25, hours: 160 },
  { id: "e6", name: "Jamie Chen", email: "jamie.chen@democonsulting.example", role: "Contract Bookkeeper", type: "contractor", salary: 2500, hourlyRate: 0, hours: 0 },
];

function inv(
  number: string,
  customerId: string,
  date: string,
  dueDate: string,
  desc: string,
  amount: number,
  status: "Unpaid" | "Paid"
): Invoice {
  const subtotal = round2(amount);
  const hst = round2(subtotal * HST_RATE);
  return {
    id: uid("inv"),
    number,
    customerId,
    date,
    dueDate,
    lines: [{ desc, qty: 1, rate: subtotal }],
    subtotal,
    hst,
    total: round2(subtotal + hst),
    status,
    attachments: [],
  };
}

function bill(
  number: string,
  vendorId: string,
  date: string,
  dueDate: string,
  description: string,
  amount: number,
  status: "Unpaid" | "Paid",
  expenseAccount: string
): Bill {
  const subtotal = round2(amount);
  const hst = round2(subtotal * HST_RATE);
  return {
    id: uid("bil"),
    number,
    vendorId,
    date,
    dueDate,
    description,
    subtotal,
    hst,
    total: round2(subtotal + hst),
    status,
    expenseAccount,
    attachments: [],
  };
}

/** Build the November pay run. Stubs use the simplified CRA-bracket
    estimate, then a proportional top-up to tax so the demo totals land
    exactly on gross $26,000 / net $19,000. */
function buildPayRun(period: string, date: string, status: PayRun["status"], id: string): PayRun {
  const stubs: PayStub[] = employees.map(stubFor);
  const gross = round2(stubs.reduce((s, x) => s + x.gross, 0));
  const net0 = round2(stubs.reduce((s, x) => s + x.net, 0));
  let diff = round2(TARGET_PAYROLL_NET - net0); // negative: need more tax withheld
  const taxed = stubs.filter((s) => s.gross > 0 && s.fedTax + s.provTax > 0);
  const taxedGross = taxed.reduce((s, x) => s + x.gross, 0);
  taxed.forEach((s, i) => {
    const share = i === taxed.length - 1 ? diff : round2(diff * (s.gross / taxedGross));
    diff = round2(diff - share);
    s.fedTax = round2(s.fedTax - share); // share is negative, so this ADDS tax
    s.net = round2(s.gross - s.cpp - (s.cpp2 ?? 0) - s.ei - s.fedTax - s.provTax);
  });
  const net = round2(stubs.reduce((s, x) => s + x.net, 0));
  return { id, period, date, status, stubs, gross, net };
}

export function seedCompany(): AppData {
  const invoices: Invoice[] = [
    inv("INV-1001", "c1", "2026-11-03", "2026-12-03", "Website Development — Phase 2", 8500, "Paid"),
    inv("INV-1002", "c2", "2026-11-05", "2026-12-05", "Monthly IT Support — July", 7200, "Paid"),
    inv("INV-1003", "c3", "2026-11-07", "2026-12-07", "Cloud Migration — August", 6400, "Paid"),
    inv("INV-1004", "c4", "2026-11-10", "2026-12-10", "Business Consulting — September", 5600, "Paid"),
    inv("INV-1005", "c1", "2026-11-18", "2026-12-18", "Systems Review", 3800, "Unpaid"),
    inv("INV-1006", "c2", "2026-11-24", "2026-12-24", "Support — October", 2800, "Unpaid"),
  ];
  const bills: Bill[] = [
    bill("BILL-2001", "v1", "2026-11-02", "2026-12-02", "Internet & phone — November", 1900, "Paid", "5300 Software & Subscriptions"),
    bill("BILL-2002", "v2", "2026-11-04", "2026-12-04", "CloudSuite subscription — November", 1770, "Paid", "5300 Software & Subscriptions"),
    bill("BILL-2003", "v3", "2026-11-06", "2026-12-06", "LedgerPro subscription — November", 2400, "Paid", "5300 Software & Subscriptions"),
    bill("BILL-2004", "v4", "2026-11-12", "2026-12-12", "Office supplies", 1500, "Unpaid", "5200 Office Expenses"),
    bill("BILL-2005", "v5", "2026-11-15", "2026-12-15", "Mobile — November", 1300, "Unpaid", "5300 Software & Subscriptions"),
  ];
  const expenses: Expense[] = [
    { id: uid("exp"), date: "2026-11-09", description: "Client visit — travel", category: "Travel", amount: 450, account: "5400 Travel & Meals" },
    { id: uid("exp"), date: "2026-11-14", description: "Team lunch", category: "Meals", amount: 120, account: "5400 Travel & Meals" },
    { id: uid("exp"), date: "2026-11-20", description: "Video conferencing — November", category: "Software", amount: 89, account: "5300 Software & Subscriptions" },
  ];

  const novRun = buildPayRun("November 2026", "2026-11-27", "Paid", "pr-nov");
  const decRun = buildPayRun("December 2026", "2026-12-15", "Draft", "pr-dec");
  const payRuns: PayRun[] = [novRun, decRun];

  // ---- General ledger (double-entry, balanced) ----
  const ledger: LedgerEntry[] = [];
  const post = (date: string, description: string, account: string, debit: number, credit: number, ref: string) => {
    ledger.push({ id: uid("le"), date, description, account, debit: round2(debit), credit: round2(credit), ref });
  };

  const paidInvoices = invoices.filter((i) => i.status === "Paid");
  const paidBills = bills.filter((b) => b.status === "Paid");
  const expTotal = expenses.reduce((s, e) => s + e.amount, 0);
  const invCash = paidInvoices.reduce((s, i) => s + i.total, 0);
  const billCash = paidBills.reduce((s, b) => s + b.total, 0);
  const opening = round2(TARGET_CASH - (invCash - billCash - expTotal - novRun.net));

  post("2026-11-01", "Opening balance", "1000 Cash — Bank", opening, 0, "OPEN");
  post("2026-11-01", "Opening balance", "3000 Owner's Equity", 0, opening, "OPEN");

  for (const i of invoices) {
    const cust = customers.find((c) => c.id === i.customerId)?.name ?? "";
    const revAcct = i.lines[0].desc.includes("Support") ? "4100 Support Revenue" : "4000 Consulting Revenue";
    post(i.date, `Invoice ${i.number} — ${cust}`, "1100 Accounts Receivable", i.total, 0, i.number);
    post(i.date, `Invoice ${i.number} — ${cust}`, revAcct, 0, i.subtotal, i.number);
    post(i.date, `Invoice ${i.number} — ${cust}`, "2100 HST Payable", 0, i.hst, i.number);
    if (i.status === "Paid") {
      post(i.date, `Payment received — ${i.number}`, "1000 Cash — Bank", i.total, 0, i.number);
      post(i.date, `Payment received — ${i.number}`, "1100 Accounts Receivable", 0, i.total, i.number);
    }
  }
  for (const b of bills) {
    const vend = vendors.find((v) => v.id === b.vendorId)?.name ?? "";
    post(b.date, `Bill ${b.number} — ${vend}`, b.expenseAccount, b.subtotal, 0, b.number);
    post(b.date, `Bill ${b.number} — ${vend}`, "1200 HST Receivable (ITC)", b.hst, 0, b.number);
    post(b.date, `Bill ${b.number} — ${vend}`, "2000 Accounts Payable", 0, b.total, b.number);
    if (b.status === "Paid") {
      post(b.date, `Bill paid — ${b.number}`, "2000 Accounts Payable", b.total, 0, b.number);
      post(b.date, `Bill paid — ${b.number}`, "1000 Cash — Bank", 0, b.total, b.number);
    }
  }
  for (const e of expenses) {
    post(e.date, e.description, e.account, e.amount, 0, e.id);
    post(e.date, e.description, "1000 Cash — Bank", 0, e.amount, e.id);
  }
  // Payroll (November, paid)
  const salaries = round2(novRun.stubs.filter((s) => employees.find((e) => e.id === s.employeeId)?.type !== "contractor").reduce((s, x) => s + x.gross, 0));
  const contractor = round2(novRun.gross - salaries);
  const cpp = round2(novRun.stubs.reduce((s, x) => s + x.cpp + (x.cpp2 ?? 0), 0));
  const ei = round2(novRun.stubs.reduce((s, x) => s + x.ei, 0));
  const tax = round2(novRun.stubs.reduce((s, x) => s + x.fedTax + x.provTax, 0));
  post("2026-11-27", "Payroll — November 2026", "5000 Salaries & Wages", salaries, 0, "PR-NOV");
  post("2026-11-27", "Payroll — November 2026", "5100 Contractor Fees", contractor, 0, "PR-NOV");
  post("2026-11-27", "Payroll — November 2026", "2200 CPP Payable", 0, cpp, "PR-NOV");
  post("2026-11-27", "Payroll — November 2026", "2300 EI Payable", 0, ei, "PR-NOV");
  post("2026-11-27", "Payroll — November 2026", "2400 Income Tax Payable", 0, tax, "PR-NOV");
  post("2026-11-27", "Payroll — November 2026 (net pay)", "1000 Cash — Bank", 0, novRun.net, "PR-NOV");

  return {
    details: companyDetails,
    customers,
    vendors,
    products,
    accounts,
    employees,
    invoices,
    bills,
    expenses,
    transactions: [],
    payRuns,
    ledger,
  };
}

/* ---------- Empty start: what a brand-new account begins with ---------- */

/** The standard Canadian chart of accounts a brand-new profile starts
    with — the ticked-by-default entries from STANDARD_ACCOUNTS (the
    same list the setup wizard offers), numbered the same way the
    wizard numbers them. Non-corporation variant (Owner's Equity, not
    Share Capital) since a fresh profile hasn't picked a business type
    yet. The chart is structure, not figures: seeding it never changes
    any balance, and the wizard still lets the user tick/untick/rename
    every account afterwards. */
export function defaultAccounts(): Account[] {
  const picks = buildChartPicks({
    businessType: "",
    existing: [],
    bankAccounts: [],
    incomeSources: [],
    revenueCategories: [],
    expenseCategories: [],
    assets: [],
    liabilities: [],
  });
  const codes = assignChartCodes(picks, []);
  return picks
    .filter((p) => p.ticked)
    .map((p) => ({
      id: uid("a"),
      code: codes.get(p.key) ?? "1000",
      name: p.name,
      type: qbTypeFor(p.qbType).appType,
    }));
}

/** A brand-new profile starts with empty books — no demo company, no
    sample invoices, no ledger entries — but WITH the standard chart of
    accounts above, so the Chart of Accounts, general ledger, trial
    balance and categories are usable from the first screen instead of
    empty until the user hand-builds a chart. The setup wizard fills the
    details in afterwards. `seedCompany()` / `seedPersonal()` above are
    only used by the explicit "Load demo data" button in Settings. */
export function emptyData(profile: ProfileKey): AppData {
  const details: ProfileDetails = {
    fullName: "",
    email: "",
    phone: "",
    address: "",
    // No assumed title: a brand-new or cleared profile is uniformly
    // blank — the user types their own role in Setup. (Previously this
    // defaulted to "Owner / Director" for companies, so after "Clear
    // all data" the Role field was the one non-blank field left.)
    role: "",
    legalName: "",
    operatingName: "",
    businessNumber: "",
    hstNumber: "",
    companyAddress: "",
    companyPhone: "",
    companyEmail: "",
    fiscalYearEnd: "",
    payrollAccount: "",
    currency: "CAD",
  };
  return {
    details,
    customers: [],
    vendors: [],
    products: [],
    accounts: defaultAccounts(),
    employees: [],
    invoices: [],
    bills: [],
    expenses: [],
    transactions: [],
    payRuns: [],
    ledger: [],
  };
}

/* ---------- Personal profile: light sample (also fictional) ---------- */

export function seedPersonal(): AppData {
  const details: ProfileDetails = {
    fullName: "Alex Morgan",
    email: "alex.morgan@example.com",
    phone: "+1 416-555-0100",
    address: "123 Sample Street, Toronto, ON M1M 1M1",
    role: "Individual",
    legalName: "",
    operatingName: "",
    businessNumber: "",
    hstNumber: "",
    companyAddress: "",
    companyPhone: "",
    companyEmail: "",
    fiscalYearEnd: "December 31",
    payrollAccount: "",
    currency: "CAD",
    isDemo: true,
  };
  const ledger: LedgerEntry[] = [];
  const post = (date: string, description: string, account: string, debit: number, credit: number, ref: string) => {
    ledger.push({ id: uid("le"), date, description, account, debit: round2(debit), credit: round2(credit), ref });
  };
  post("2026-11-01", "Opening balance", "1000 Cash — Bank", 12000, 0, "OPEN");
  post("2026-11-01", "Opening balance", "3000 Owner's Equity", 0, 12000, "OPEN");
  post("2026-11-15", "Salary — Demo Consulting Ltd.", "1000 Cash — Bank", 6000, 0, "PAY");
  post("2026-11-15", "Salary — Demo Consulting Ltd.", "4000 Consulting Revenue", 0, 6000, "PAY");
  post("2026-11-01", "Rent — November", "5200 Office Expenses", 2400, 0, "EXP");
  post("2026-11-01", "Rent — November", "1000 Cash — Bank", 0, 2400, "EXP");
  post("2026-11-08", "Groceries", "5200 Office Expenses", 320, 0, "EXP");
  post("2026-11-08", "Groceries", "1000 Cash — Bank", 0, 320, "EXP");
  post("2026-11-12", "Car insurance", "5200 Office Expenses", 210, 0, "EXP");
  post("2026-11-12", "Car insurance", "1000 Cash — Bank", 0, 210, "EXP");

  return {
    details,
    customers: [],
    vendors: [{ id: "v1", name: "Landlord — Sample Apartments", email: "", phone: "+1 416-555-0199", category: "Housing" }],
    products: [],
    accounts: accounts.map((a) => ({ ...a })),
    employees: [],
    invoices: [],
    bills: [],
    expenses: [
      { id: uid("exp"), date: "2026-11-01", description: "Rent — November", category: "Housing", amount: 2400, account: "5200 Office Expenses" },
      { id: uid("exp"), date: "2026-11-08", description: "Groceries", category: "Food", amount: 320, account: "5200 Office Expenses" },
      { id: uid("exp"), date: "2026-11-12", description: "Car insurance", category: "Transport", amount: 210, account: "5200 Office Expenses" },
    ],
    transactions: [
      { id: uid("tx"), date: "2026-11-15", account: "1000 Cash — Bank", description: "Salary — Demo Consulting Ltd.", amount: 6000, kind: "income", category: "Salary" },
      { id: uid("tx"), date: "2026-11-01", account: "1000 Cash — Bank", description: "Rent — November", amount: 2400, kind: "expense", category: "Housing" },
      { id: uid("tx"), date: "2026-11-08", account: "1000 Cash — Bank", description: "Groceries", amount: 320, kind: "expense", category: "Food" },
    ],
    payRuns: [],
    ledger,
  };
}
