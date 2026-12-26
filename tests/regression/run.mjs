#!/usr/bin/env node
/**
 * Accounting & Payroll — regression suite.
 *
 * Covers every automated item in QUALITY-BAR.md. Run after EACH fix or
 * update; no fix ships unless this is green:
 *
 *   npm run test:regression
 *
 * What it does:
 *  1. Compiles the pure library modules (lib/tax.ts, lib/deeplink.ts,
 *     lib/seed.ts, lib/automation.ts + their deps) with the repo's own
 *     TypeScript into a temp dir and requires them — no test framework,
 *     no new dependencies, no app behaviour changed.
 *  2. Asserts the money math: tax rates per province, Quebec GST+QST
 *     components on the pre-tax price, Nova Scotia HST 14%,
 *     remittance dates (incl. the Dec -> Jan rollover that once produced
 *     "2026-13-15" / "Invalid Date"), Meals -> 5400 Travel & Meals,
 *     deep-link resolution by visible invoice number, the 14-account
 *     guest chart, and the balanced demo ledger.
 *  3. Statically checks the app shell still wires the command palette,
 *     guest IndexedDB persistence, backup download, fresh-open rule and
 *     modal reset (these live in app/app/page.tsx, which cannot be unit-run
 *     in Node), and that the landing page at / fronts the app at /app
 *     with a Launch-app CTA and a ?tab=/?invoice= redirect to /app.
 *  4. Smoke-checks the live site: hero homepage 200 with the hero
 *     content, /app 200, and the /app?tab=sales&invoice=INV-1001
 *     deep link 200 (plus the root deep link redirecting to /app).
 *     Set SKIP_LIVE=1 for offline only, or LIVE_BASE_URL=<preview> to smoke a Preview.
 *
 * What it does NOT cover (see tests/regression/CHECKLIST.md — phone
 * tests, never claimed verified here): 390px overflow on a real phone,
 * guided pay run end-to-end, saved column-mapping profiles with a real
 * statement file, Reconciliation "Create rule", signed-in "Continue as".
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const require = createRequire(import.meta.url);

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
function eq(a, b) {
  return Math.abs(a - b) < 0.005;
}
function has(file, needle) {
  return readFileSync(join(repoRoot, file), "utf8").includes(needle);
}

// ---- 1. Compile the pure libs with the repo's TypeScript --------------
console.log("Compiling lib modules…");
const outDir = mkdtempSync(join(tmpdir(), "acct-payroll-regr-"));
const tsc = join(repoRoot, "node_modules", ".bin", "tsc");
try {
  execFileSync(
    tsc,
    [
      "lib/tax.ts", "lib/deeplink.ts", "lib/seed.ts", "lib/automation.ts",
      "lib/types.ts", "lib/onboarding.ts", "lib/extract.ts",
      "lib/accounts.ts", "lib/cloud.ts", "lib/ledger.ts", "lib/pagination.ts",
      "--outDir", outDir,
      "--module", "commonjs",
      "--target", "es2022",
      "--moduleResolution", "node",
      "--skipLibCheck",
      "--esModuleInterop",
    ],
    { cwd: repoRoot, stdio: "pipe", timeout: 120000 }
  );
} catch (e) {
  console.log("  FAIL  lib modules compile with tsc");
  console.log(String(e.stdout || e.stderr || e.message).slice(0, 2000));
  process.exit(1);
}
console.log("  PASS  lib modules compile with tsc");
pass++;

const tax = require(join(outDir, "tax.js"));
const deeplink = require(join(outDir, "deeplink.js"));
const seed = require(join(outDir, "seed.js"));
const automation = require(join(outDir, "automation.js"));
const types = require(join(outDir, "types.js"));

// ---- 2a. Remittance dates (QUALITY-BAR: Accounting core #10) ---------
console.log("\nRemittance dates — no 'Invalid Date', Dec rolls to Jan:");
check("remittanceDueDate 2026-12-15 -> 2027-01-15",
  seed.remittanceDueDate("2026-12-15") === "2027-01-15",
  `got ${seed.remittanceDueDate("2026-12-15")}`);
check("remittanceDueDate 2026-11-15 -> 2026-12-15",
  seed.remittanceDueDate("2026-11-15") === "2026-12-15");
check("remittanceDueDate 2026-01-15 -> 2026-02-15",
  seed.remittanceDueDate("2026-01-15") === "2026-02-15");
check("remittanceDueDate never yields month 13 / Invalid Date",
  !/13-15|Invalid/.test(seed.remittanceDueDate("2026-12-31")));

// ---- 2b. Meals mapping (QUALITY-BAR: Automation #2) ------------------
console.log("\nExpense-category mapping:");
const expenseAccounts = ["5000 Salaries & Wages", "5400 Travel & Meals", "5100 Rent"];
check("Meals -> 5400 Travel & Meals (never Salaries)",
  automation.accountForExpenseCategory("Meals", expenseAccounts) === "5400 Travel & Meals",
  `got ${automation.accountForExpenseCategory("Meals", expenseAccounts)}`);
check("Meals mapping never returns a Salaries account",
  !/Salaries/.test(automation.accountForExpenseCategory("Meals", expenseAccounts)));

// ---- 2c. Deep links (QUALITY-BAR: Navigation #2) ---------------------
console.log("\nDeep-link resolution (?invoice=):");
const invs = [{ id: "inv-w9hdfriepq", number: "INV-1001" }];
const bills = [{ id: "bill-1", number: "BILL-2001" }];
check("visible number INV-1001 resolves",
  deeplink.resolveInvoiceRef(invs, bills, "INV-1001")?.id === "inv-w9hdfriepq");
check("visible number is case-insensitive (inv-1001)",
  deeplink.resolveInvoiceRef(invs, bills, "inv-1001")?.id === "inv-w9hdfriepq");
check("internal id still resolves",
  deeplink.resolveInvoiceRef(invs, bills, "inv-w9hdfriepq")?.id === "inv-w9hdfriepq");
check("bill number resolves as bill",
  deeplink.resolveInvoiceRef(invs, bills, "BILL-2001")?.kind === "bill");
check("unknown ref resolves to null (opens nothing)",
  deeplink.resolveInvoiceRef(invs, bills, "INV-9999") === null);

// ---- 2d. Province tax (QUALITY-BAR: Tax #1-2) ------------------------
console.log("\nProvince tax rates (lib/tax.ts):");
const expectedRates = {
  "on-hst": 0.13, gst: 0.05, bc: 0.12, sk: 0.11, mb: 0.12,
  qc: 0.14975, hst14: 0.14, hst15: 0.15, zero: 0, exempt: 0,
};
for (const [id, rate] of Object.entries(expectedRates)) {
  check(`tax rate ${id} = ${rate}`, eq(tax.taxModeById(id).totalRate, rate),
    `got ${tax.taxModeById(id).totalRate}`);
}
const provinceModes = {
  Ontario: "on-hst", Alberta: "gst", "British Columbia": "bc",
  Saskatchewan: "sk", Manitoba: "mb", Quebec: "qc",
  "Nova Scotia": "hst14", "New Brunswick": "hst15",
  "Newfoundland and Labrador": "hst15", "Prince Edward Island": "hst15",
  Yukon: "gst", "Northwest Territories": "gst", Nunavut: "gst",
};
for (const [prov, mode] of Object.entries(provinceModes)) {
  check(`default tax mode for ${prov} is ${mode}`,
    tax.defaultTaxModeId(prov) === mode, `got ${tax.defaultTaxModeId(prov)}`);
}
const on100 = tax.calcTax([{ qty: 1, rate: 100 }], tax.taxModeById("on-hst"));
check("ON: $100 taxable -> $13 tax, $113 total",
  eq(on100.tax, 13) && eq(on100.total, 113), JSON.stringify(on100));
const qc100 = tax.calcTax([{ qty: 1, rate: 100 }], tax.taxModeById("qc"));
check("QC: $100 taxable -> $14.98 tax ($5.00 GST + $9.98 QST, pre-tax base), $114.98 total",
  eq(qc100.tax, 14.98) && eq(qc100.total, 114.98)
  && eq(qc100.components.find((c) => c.code === "GST").amount, 5)
  && eq(qc100.components.find((c) => c.code === "QST").amount, 9.98),
  JSON.stringify(qc100));
const bc100 = tax.calcTax([{ qty: 1, rate: 100 }], tax.taxModeById("bc"));
check("BC: $100 taxable -> $12 tax ($5 GST + $7 PST), $112 total",
  eq(bc100.tax, 12) && eq(bc100.total, 112)
  && eq(bc100.components.find((c) => c.code === "PST").amount, 7)
  && bc100.components.find((c) => c.code === "PST").recoverable === false);
const ns100 = tax.calcTax([{ qty: 1, rate: 100 }], tax.taxModeById("hst14"));
check("NS: $100 taxable -> $14 HST (14% since Apr 2025), $114 total",
  eq(ns100.tax, 14) && eq(ns100.total, 114), JSON.stringify(ns100));
// Every mode on $100: components sum to the record tax.
for (const [id, want] of Object.entries({
  "on-hst": 13, gst: 5, bc: 12, sk: 11, mb: 12, qc: 14.98,
  hst14: 14, hst15: 15, zero: 0, exempt: 0,
})) {
  const r = tax.calcTax([{ qty: 1, rate: 100 }], tax.taxModeById(id));
  check(`components ${id}: $100 -> $${want} tax, components sum to tax`,
    eq(r.tax, want) && eq(tax.componentsTotal(r.components), r.tax), JSON.stringify(r));
}
// Purchase splits: PST stays in cost, QST is an ITR.
const bcExp = tax.expenseComponentSplit(112, true, null, tax.taxModeById("bc"));
check("BC expense $112 = $107 expense + $5 ITC (PST $7 stays cost)",
  eq(bcExp.net, 107) && eq(bcExp.recoverable, 5) && eq(bcExp.nonRecoverable, 7),
  JSON.stringify(bcExp));
const qcExp = tax.expenseComponentSplit(114.98, true, null, tax.taxModeById("qc"));
check("QC expense $114.98 = $100 + $5 ITC + $9.98 ITR",
  eq(qcExp.net, 100) && eq(qcExp.recoverable, 14.98), JSON.stringify(qcExp));
// Per-line provincial taxability (Dec 25): GST yes, PST no.
const bcMixed = tax.calcTax(
  [{ qty: 1, rate: 100 }, { qty: 1, rate: 100, provincialTaxable: false }],
  tax.taxModeById("bc"));
check("BC mixed lines: GST $10 on $200, PST $7 on $100, total $217",
  eq(bcMixed.tax, 17) && eq(bcMixed.total, 217)
  && eq(bcMixed.components.find((c) => c.code === "GST").amount, 10)
  && eq(bcMixed.components.find((c) => c.code === "PST").amount, 7)
  && eq(tax.componentsTotal(bcMixed.components), bcMixed.tax),
  JSON.stringify(bcMixed));
const bcGstOnly = tax.calcTax(
  [{ qty: 1, rate: 100, provincialTaxable: false }], tax.taxModeById("bc"));
check("BC fully PST-exempt line: GST $5 only, no $0 PST component",
  eq(bcGstOnly.tax, 5) && bcGstOnly.components.length === 1
  && bcGstOnly.components[0].code === "GST", JSON.stringify(bcGstOnly));
const bcBillGstOnly = tax.billTaxComponents(100, true, null, tax.taxModeById("bc"),
  { provincialTaxable: false });
check("BC GST-only bill: $5 GST ITC, no PST component",
  eq(bcBillGstOnly.hst, 5) && bcBillGstOnly.components.length === 1);
const bcExpGstOnly = tax.expenseComponentSplit(105, true, null, tax.taxModeById("bc"),
  { provincialTaxable: false });
check("BC GST-only expense $105 = $100 + $5 ITC, no PST cost",
  eq(bcExpGstOnly.net, 100) && eq(bcExpGstOnly.recoverable, 5)
  && eq(bcExpGstOnly.nonRecoverable, 0), JSON.stringify(bcExpGstOnly));
// Reverse split (Dec 25): GST no, PST yes.
const bcReverse = tax.calcTax(
  [{ qty: 1, rate: 100 }, { qty: 1, rate: 100, federalTaxable: false }],
  tax.taxModeById("bc"));
check("BC reverse lines: GST $5 on $100, PST $14 on $200, total $219",
  eq(bcReverse.tax, 19) && eq(bcReverse.total, 219)
  && eq(bcReverse.components.find((c) => c.code === "GST").amount, 5)
  && eq(bcReverse.components.find((c) => c.code === "PST").amount, 14)
  && eq(tax.componentsTotal(bcReverse.components), bcReverse.tax),
  JSON.stringify(bcReverse));
const bcPstOnly = tax.calcTax(
  [{ qty: 1, rate: 100, federalTaxable: false }], tax.taxModeById("bc"));
check("BC fully GST-exempt line: PST $7 only, no $0 GST component",
  eq(bcPstOnly.tax, 7) && bcPstOnly.components.length === 1
  && bcPstOnly.components[0].code === "PST", JSON.stringify(bcPstOnly));
const bcBillPstOnly = tax.billTaxComponents(100, true, null, tax.taxModeById("bc"),
  { federalTaxable: false });
check("BC PST-only bill: $7 PST, no GST ITC component",
  eq(bcBillPstOnly.hst, 7) && bcBillPstOnly.components.length === 1
  && bcBillPstOnly.components[0].recoverable === false);
const bcExpPstOnly = tax.expenseComponentSplit(107, true, null, tax.taxModeById("bc"),
  { federalTaxable: false });
check("BC PST-only expense $107 = $107 expense incl. $7 PST cost, no ITC",
  eq(bcExpPstOnly.net, 107) && eq(bcExpPstOnly.recoverable, 0)
  && eq(bcExpPstOnly.nonRecoverable, 7), JSON.stringify(bcExpPstOnly));
check("combined $7 BC tax without reverse flag stays unsplit (ambiguous)",
  tax.isUnsplitComponents(tax.deriveBillComponents(
    { subtotal: 100, hst: 7, taxMode: "bc", taxComponents: undefined })));
// Place of supply (Dec 25): customer province defaults the mode.
check("place of supply: BC customer in ON books defaults to bc mode",
  tax.placeOfSupplyTaxModeId({ province: "British Columbia", address: "" }, "Ontario") === "bc");
check("place of supply: province read from address (Toronto, ON / postal V6B)",
  tax.provinceFromAddress("Toronto, ON") === "Ontario"
  && tax.provinceFromAddress("PO Box 1, V6B 1A1") === "British Columbia"
  && tax.provinceFromAddress("London, England") === undefined);
check("place of supply: no customer province falls back to business province",
  tax.placeOfSupplyTaxModeId({ address: "Somewhere nice" }, "Quebec") === "qc"
  && tax.placeOfSupplyTaxModeId(undefined, "Ontario") === "on-hst");
const exactBill = tax.billTaxComponents(100, true, 9.5, tax.taxModeById("bc"));
check("exact bill tax stays one unsplit component (no invented split)",
  tax.isUnsplitComponents(exactBill.components) && eq(exactBill.hst, 9.5));
// Legacy derivation: matching mode derives, old QC math stays unsplit.
check("legacy BC invoice derives GST+PST components (display only)",
  tax.deriveInvoiceComponents({ lines: [{ qty: 1, rate: 100 }], hst: 12, taxMode: "bc" })
    .every((c) => c.derived));
check("legacy QC invoice at old $15.47 stays unsplit legacy",
  tax.isUnsplitComponents(
    tax.deriveInvoiceComponents({ lines: [{ qty: 1, rate: 100 }], hst: 15.47, taxMode: "qc" })));
// Tester Medium Dec 24: legacy BC $11.46 stored tax $1.38 vs split
// GST $0.57 + PST $0.80 = $1.37 — no ±$0.01 tolerance anywhere:
// derivation, duplicate and posting stay unsplit-exact and balanced.
{
  const derived = tax.deriveInvoiceComponents(
    { lines: [{ qty: 1, rate: 11.46 }], hst: 1.38, taxMode: "bc" });
  check("legacy BC $11.46/$1.38 derives unsplit-exact (Σ = hst), not the $1.37 split",
    tax.isUnsplitComponents(derived) && eq(tax.componentsTotal(derived), 1.38),
    JSON.stringify(derived));
  const dup = tax.exactTaxComponents(derived.map((c) => ({ ...c, derived: undefined })), 1.38);
  const d = { accounts: [], ledger: [] };
  const base = { date: "2026-12-24", description: "Invoice INV-2", ref: "INV-2" };
  const lines = [
    { ...base, account: "1100 Accounts Receivable", debit: 12.84, credit: 0 },
    { ...base, account: "4000 Consulting Revenue", debit: 0, credit: 11.46 },
    ...require(join(outDir, "accounts.js")).invoiceTaxLines(d, base, dup, 1.38),
  ];
  check("duplicate of legacy BC $11.46 balances (AR $12.84 = $11.46 + $1.38 legacy)",
    eq(lines.reduce((s, l) => s + l.debit - l.credit, 0), 0)
    && lines.some((l) => /HST Payable/.test(l.account) && eq(l.credit, 1.38)),
    JSON.stringify(lines));
  // Sweep: multi-component modes, cent bases $0.01–$50, legacy
  // combined-rate stored tax — derived Σ always equals hst.
  let sweepOk = true;
  let sweepMismatches = 0;
  for (const modeId of ["bc", "sk", "mb", "qc"]) {
    const mode = tax.taxModeById(modeId);
    for (let cents = 1; cents <= 5000 && sweepOk; cents++) {
      const baseAmt = cents / 100;
      const storedTax = Math.round(baseAmt * mode.totalRate * 100) / 100;
      if (tax.calcTax([{ qty: 1, rate: baseAmt }], mode).tax !== storedTax) sweepMismatches++;
      const comps = tax.deriveInvoiceComponents(
        { lines: [{ qty: 1, rate: baseAmt }], hst: storedTax, taxMode: modeId });
      if (tax.componentsTotal(comps) !== storedTax) sweepOk = false;
    }
  }
  check("sweep bc/sk/mb/qc $0.01–$50: derived Σ = stored hst (incl. 1¢ rounding cases)",
    sweepOk && sweepMismatches > 0, `mismatches hit: ${sweepMismatches}`);
}
const mixed = tax.calcTax(
  [{ qty: 1, rate: 100 }, { qty: 1, rate: 50, tax: "zero" }],
  tax.taxModeById("on-hst"));
check("zero-rated line counts in subtotal ($150) but not in tax ($13)",
  eq(mixed.subtotal, 150) && eq(mixed.tax, 13) && eq(mixed.total, 163),
  JSON.stringify(mixed));

// ---- 2e. Guest default chart (QUALITY-BAR: Guest #3) -----------------
console.log("\nGuest default chart of accounts:");
const accounts = seed.defaultAccounts();
const acctLib = require(join(outDir, "accounts.js"));
const cloudLib = require(join(outDir, "cloud.js"));
check("guest default chart has exactly 14 accounts", accounts.length === 14,
  `got ${accounts.length}`);
check("chart includes 1000 Chequing", accounts.some((a) => a.code === "1000"));
check("chart includes 2200 GST/HST Payable", accounts.some((a) => a.code === "2200" && a.name === "GST/HST Payable"));
check("chart includes 5120 Salaries & Wages", accounts.some((a) => a.code === "5120"));
check("chart codes are unique",
  new Set(accounts.map((a) => a.code)).size === accounts.length);

// ---- 2f. Demo books (QUALITY-BAR: Accounting core #1-2) --------------
console.log("\nDemo books (seedCompany):");
const demo = seed.seedCompany();
check("demo company is Demo Consulting Ltd.",
  /Demo Consulting/.test(demo.details.legalName || demo.details.operatingName || ""),
  demo.details.legalName);
check("demo has 20 accounts (incl. 5150 Employer Payroll Costs)", demo.accounts.length === 20, `got ${demo.accounts.length}`);
check("demo has 6 invoices", demo.invoices.length === 6, `got ${demo.invoices.length}`);
check("demo has 5 bills", demo.bills.length === 5, `got ${demo.bills.length}`);
check("demo has 6 employees", demo.employees.length === 6, `got ${demo.employees.length}`);
let debits = 0, credits = 0;
for (const e of demo.ledger) { debits += e.debit || 0; credits += e.credit || 0; }
check("demo ledger balances (debits == credits)",
  eq(debits, credits), `debits ${debits.toFixed(2)} vs credits ${credits.toFixed(2)}`);
const novRun = (demo.payRuns || []).find((r) => r.date === "2026-11-27");
// Honest seed (audit branch): net is the plain deduction calc
// ($21,093.57), not the old invented-tax plug to a round $19,000.
check("November pay run: gross $26,000 / net $21,093.57 (honest calc, no plug)",
  !!novRun && eq(novRun.gross, 26000) && eq(novRun.net, 21093.57),
  novRun ? JSON.stringify({ gross: novRun.gross, net: novRun.net }) : "no Nov 27 run");
const stub = novRun?.stubs?.[0];
if (stub) {
  const deductions = (stub.cpp || 0) + (stub.cpp2 || 0) + (stub.ei || 0)
    + (stub.fedTax || 0) + (stub.provTax || 0);
  check("pay stub arithmetic: net = gross - CPP - CPP2 - EI - fed - prov",
    eq(stub.net, stub.gross - deductions),
    `gross ${stub.gross} net ${stub.net} deductions ${deductions.toFixed(2)}`);
  check("stub carries employer share (CPP matched, EI x1.4)",
    eq(stub.employerCpp || 0, (stub.cpp || 0) + (stub.cpp2 || 0))
    && eq(stub.employerEi || 0, (stub.ei || 0) * 1.4));
} else {
  check("pay stub present on November run", false, "no stubs");
}

// ---- 2g. Component posting + summary + sidecar round-trip -----------
console.log("\nTax component posting / summary / cloud sidecars:");
{
  const d = {
    details: { province: "British Columbia" }, customers: [], vendors: [],
    products: [], accounts: [], employees: [], invoices: [], bills: [],
    expenses: [], transactions: [], payRuns: [], ledger: [],
  };
  let n = 0;
  const postLines = (lines) => {
    for (const l of lines) if (l.debit || l.credit) d.ledger.push({ id: `le-${++n}`, ...l });
  };
  const invCalc = tax.calcTax([{ qty: 1, rate: 100 }], tax.taxModeById("bc"));
  const invBase = { date: "2026-12-01", description: "Invoice INV-1", ref: "INV-1" };
  postLines([
    { ...invBase, account: "1100 Accounts Receivable", debit: invCalc.total, credit: 0 },
    { ...invBase, account: "4000 Consulting Revenue", debit: 0, credit: invCalc.subtotal },
    ...acctLib.invoiceTaxLines(d, invBase, invCalc.components, invCalc.tax),
  ]);
  const billTax = tax.billTaxComponents(100, true, null, tax.taxModeById("qc"));
  const billBase = { date: "2026-12-01", description: "Bill BILL-1", ref: "BILL-1" };
  const purchase = acctLib.purchaseTaxLines(d, billBase, billTax.components, billTax.hst);
  postLines([
    { ...billBase, account: "5200 Office Expenses", debit: billTax.subtotal + purchase.nonRecoverable, credit: 0 },
    ...purchase.lines,
    { ...billBase, account: "2000 Accounts Payable", debit: 0, credit: billTax.total },
  ]);
  // Imported combined tax posts unsplit to the legacy account.
  const impBase = { date: "2026-12-01", description: "Invoice INV-2", ref: "INV-2" };
  postLines([
    { ...impBase, account: "1100 Accounts Receivable", debit: 112, credit: 0 },
    { ...impBase, account: "4000 Consulting Revenue", debit: 0, credit: 100 },
    ...acctLib.invoiceTaxLines(d, impBase, tax.unsplitComponent(12), 12),
  ]);
  const deb = d.ledger.reduce((sum, l) => sum + l.debit, 0);
  const cred = d.ledger.reduce((sum, l) => sum + l.credit, 0);
  check("component journals balance (debits == credits)", eq(deb, cred), `${deb} vs ${cred}`);
  const summary = acctLib.taxSummary(d.accounts, d.ledger);
  check("summary: CRA collected $5, ITC $5, net $0",
    eq(summary.cra.collected, 5) && eq(summary.cra.credits, 5) && eq(summary.cra.net, 0),
    JSON.stringify(summary.cra));
  check("summary: PST collected $7 net to province, no credit line",
    eq(summary.pst.collected, 7) && eq(summary.pst.credits, 0) && eq(summary.pst.net, 7));
  check("summary: QST ITR $9.98, net -$9.98 to Revenu Québec",
    eq(summary.qst.credits, 9.98) && eq(summary.qst.net, -9.98));
  check("summary: legacy combined line holds unsplit import $12",
    eq(summary.legacy.collected, 12) && eq(summary.legacy.net, 12));
  check("summary total ties to all tax accounts",
    eq(summary.totalNet, 0 + 7 - 9.98 + 12), `got ${summary.totalNet}`);

  // Sidecar round-trip: components survive pack -> load, rows stay clean.
  d.invoices = [{
    id: "inv1", number: "INV-1001", customerId: "c1", date: "2026-12-01",
    dueDate: "2026-12-31", lines: [{ desc: "Work", qty: 1, rate: 100 }],
    subtotal: 100, hst: 12, total: 112, status: "Unpaid", attachments: [],
    taxMode: "bc", taxLabel: "GST 5% + PST 7%", taxRate: 0.12,
    taxComponents: invCalc.components,
  }];
  d.bills = [{
    id: "bil1", number: "BILL-2001", vendorId: "v1", date: "2026-12-01",
    dueDate: "2026-12-31", description: "Supplies", subtotal: 100,
    hst: 14.98, total: 114.98, status: "Unpaid",
    expenseAccount: "5200 Office Expenses", attachments: [],
    taxMode: "qc", taxLabel: "GST 5% + QST 9.975%", taxRate: 0.14975,
    taxComponents: billTax.components,
  }];
  const payload = cloudLib.buildBooksPayload(d);
  check("cloud payload rows carry no taxComponents/taxMode columns",
    [...payload.invoices, ...payload.bills].every((r) => !("taxComponents" in r) && !("taxMode" in r)));
  const loaded = cloudLib.normalizeAppData({
    ...d,
    details: payload.details,
    invoices: d.invoices.map(({ taxMode, taxLabel, taxRate, taxComponents, ...row }) => row),
    bills: d.bills.map(({ taxMode, taxLabel, taxRate, taxComponents, ...row }) => row),
  });
  check("cloud round-trip: invoice GST/PST components survive",
    eq(tax.componentsTotal(loaded.invoices[0].taxComponents), 12)
    && loaded.invoices[0].taxComponents.some((c) => c.code === "PST" && eq(c.amount, 7)));
  check("cloud round-trip: bill GST/QST components + mode survive",
    eq(tax.componentsTotal(loaded.bills[0].taxComponents), 14.98)
    && loaded.bills[0].taxMode === "qc");
  // Seed identity under the new account names.
  check("demo GST/HST Payable = sum of invoice tax",
    eq(-demo.ledger.filter((l) => l.account === "2100 GST/HST Payable")
      .reduce((sum, l) => sum + l.debit - l.credit, 0),
      demo.invoices.reduce((sum, i) => sum + i.hst, 0)));
  check("demo invoices/bills carry HST components summing to tax",
    [...demo.invoices, ...demo.bills].every(
      (r) => eq(tax.componentsTotal(r.taxComponents), r.hst)));
}

// ---- 2h. Money formatting (QUALITY-BAR: Benchmark #6) --------------
console.log("\nMoney formatting (fmt — sign before the $):");
check("fmt(-1229) is -$1,229.00, never $-1,229.00",
  types.fmt(-1229) === "-$1,229.00", `got ${types.fmt(-1229)}`);
check("fmt(1234.5) is $1,234.50", types.fmt(1234.5) === "$1,234.50", `got ${types.fmt(1234.5)}`);
check("fmt(0) is $0.00", types.fmt(0) === "$0.00", `got ${types.fmt(0)}`);

// ---- 2i. Cash-flow derivation excludes opening balances (Benchmark #5)
// The Overview chart and the Planning forecast must show operating cash
// flow only: the demo's Nov 2026 bank "in" was $106,518.10 only because
// it counted the opening balance as a receipt. Honest seed: fixed
// $65,000 opening cash; operating in is the four paid invoices
// ($31,301.00); out is bills + expenses + November payroll net
// ($21,093.57) + employer-share remittance legs ($28,611.67 total).
console.log("\nCash-flow derivation (opening balances are not receipts):");
{
  const bankNov = demo.ledger.filter(
    (l) => l.account.startsWith("1000") && l.date.slice(0, 7) === "2026-11");
  const openIn = bankNov.filter((l) => l.ref === "OPEN").reduce((s, l) => s + l.debit, 0);
  const opIn = bankNov.filter((l) => l.ref !== "OPEN").reduce((s, l) => s + l.debit, 0);
  const opOut = bankNov.filter((l) => l.ref !== "OPEN").reduce((s, l) => s + l.credit, 0);
  check("Nov 2026 opening-balance inflow is $65,000.00 (excluded from charts)",
    eq(openIn, 65000.00), `got ${openIn.toFixed(2)}`);
  check("Nov 2026 operating money in is $31,301.00 (4 paid invoices)",
    eq(opIn, 31301.00), `got ${opIn.toFixed(2)}`);
  check("Nov 2026 operating money out is $28,611.67",
    eq(opOut, 28611.67), `got ${opOut.toFixed(2)}`);
}

// ---- 2j. Benchmark wiring (static — QUALITY-BAR: Benchmark) ---------
console.log("\nBenchmark wiring (static — page.tsx / globals.css):");
const pageSrc = readFileSync(join(repoRoot, "app/app/page.tsx"), "utf8");
const cssSrc = readFileSync(join(repoRoot, "app/globals.css"), "utf8");
const openSkips = (pageSrc.match(/l\.ref === "OPEN"/g) || []).length;
check("cash-flow chart AND forecast both skip opening balances (ref OPEN)",
  openSkips >= 2, `found ${openSkips} skip(s)`);
check("cash-flow chart is container-measured (ResizeObserver, pixel fonts)",
  pageSrc.includes("ResizeObserver") && pageSrc.includes("fmtCompact"),
  "CashFlowChart must measure its container and use compact labels");
check("cash-flow chart draws $ axis tick labels",
  /textAnchor="end"[\s\S]{0,200}fmtCompact\(max/.test(pageSrc),
  "y-axis needs visible $ tick labels, not bare gridlines");
check("progress bars carry a visible value (Overview % of cash / % collected)",
  pageSrc.includes("% of cash") && pageSrc.includes("% collected"),
  "a bar with no visible value fails the benchmark");
check("revenue schedule bar carries a visible % recognised",
  pageSrc.includes("% recognised"));
check("sparkline caption only promises a trend with 2+ months of data",
  pageSrc.includes("monthly net cash trend") && /cashFlow\.length >= 2/.test(pageSrc));
{
  const agingAt = pageSrc.indexOf("AR / AP aging");
  const agingSeg = pageSrc.slice(agingAt, pageSrc.indexOf("</table>", agingAt));
  check("Recon AR/AP aging table sits in a .table-responsive wrapper",
    agingSeg.includes("table-responsive"), "unwrapped table overflowed 390px by 3px");
  const t4At = pageSrc.indexOf("T4 preparation — year to date");
  const t4Seg = pageSrc.slice(t4At, pageSrc.indexOf("</table>", t4At));
  check("Reports T4 table sits in a .table-responsive wrapper",
    t4Seg.includes("table-responsive"), "unwrapped table overflowed 390px by 11px");
}
{
  const formStart = pageSrc.indexOf("function DetailsForm");
  const formEnd = pageSrc.indexOf("function DocHeader", formStart);
  const formSrc = pageSrc.slice(formStart, formEnd);
  const stacked = (formSrc.match(/col-12 col-sm-6/g) || []).length;
  const narrow = (formSrc.match(/className="col-6"/g) || []).length;
  check("Setup paired fields stack on phones (12× col-12 col-sm-6, 0× col-6 in DetailsForm)",
    stacked === 12 && narrow === 0, `stacked ${stacked}, narrow ${narrow}`);
}
check("tab sections fade in on switch (smooth transitions)",
  cssSrc.includes(".container-fluid > section") && cssSrc.includes("animation: fade-in"),
  "globals.css must fade sections in on mount");
console.log("\nBookkeeping automation (lib/automation.ts):");
const ofxSample = [
  "OFXHEADER:100", "DATA:OFXSGML", "VERSION:102", "SECURITY:NONE",
  "ENCODING:USASCII", "CHARSET:1252", "COMPRESSION:NONE",
  "OLDFILEUID:NONE", "NEWFILEUID:NONE", "",
  "<OFX>", "<BANKMSGSRSV1>", "<STMTTRNRS>", "<TRNUID>1",
  "<STMTRS>", "<BANKACCTFROM>", "<BANKID>001</BANKACCTFROM>",
  "<ACCTID>1234567</ACCTID>", "<ACCTTYPE>CHECKING</ACCTTYPE>",
  "</BANKACCTFROM>", "<BANKTRANLIST>",
  "<STMTTRN>", "<TRNTYPE>DEBIT</TRNTYPE>", "<DTPOSTED>20261115</DTPOSTED>",
  "<TRNAMT>-42.50</TRNAMT>", "<FITID>1</FITID>", "<NAME>TIM HORTONS</NAME>",
  "</STMTTRN>", "</BANKTRANLIST>", "</STMTRS>", "</STMTTRNRS>",
  "</BANKMSGSRSV1>", "</OFX>",
].join("\n");
let ofxRows = [];
try { ofxRows = automation.parseOfx(ofxSample); } catch { /* reported below */ }
check("OFX sample parses to >= 1 row", ofxRows.length >= 1, `got ${ofxRows.length}`);
check("OFX row carries the Tim Hortons payee/amount",
  ofxRows.some((r) => /TIM HORTONS/i.test(r.description || r.payee || "") && Math.abs(Math.abs(r.amount || 0) - 42.5) < 0.01),
  JSON.stringify(ofxRows[0] || null));
const dupes = automation.findDuplicates(
  [{ description: "Tim Hortons", amount: -42.5, date: "2026-11-15" }],
  [{ description: "Tim Hortons", amount: -42.5, date: "2026-11-15" }]);
check("duplicate flag fires on an identical imported line",
  Array.isArray(dupes) && dupes.length >= 1, JSON.stringify(dupes).slice(0, 200));

// ---- 3. Static shell checks (app/app/page.tsx wiring) ---------------------
console.log("\nApp shell wiring (static — page.tsx cannot run in Node):");
check("command palette wired (Cmd/Ctrl+K)",
  has("app/app/page.tsx", "CommandPalette") && /Ctrl\+K|Cmd\/Ctrl\+K|⌘K/.test(readFileSync(join(repoRoot, "app/app/page.tsx"), "utf8")));
check("guest persistence wired (IndexedDB, lib/idb)",
  has("app/app/page.tsx", "idbPutGuest") && has("app/app/page.tsx", "idbGetGuest")
  && existsSync(join(repoRoot, "lib/idb.ts")));
check("backup download button present",
  has("app/app/page.tsx", "Download a backup (.json)"));
check("autosave indicator present",
  /Autosav|autosav/i.test(readFileSync(join(repoRoot, "app/app/page.tsx"), "utf8")));
check("fresh-open rule present (first page on fresh load)",
  /fresh load ALWAYS opens the first page/i.test(readFileSync(join(repoRoot, "app/app/page.tsx"), "utf8")));
check("invoice lifecycle actions present (Mark sent / Duplicate / Record payment)",
  has("app/app/page.tsx", "Mark sent") && has("app/app/page.tsx", "Duplicate")
  && has("app/app/page.tsx", "Record payment"));
check("payroll estimate / CRA-PDOC confirm note present",
  /PDOC|confirm against CRA/i.test(readFileSync(join(repoRoot, "app/app/page.tsx"), "utf8"))
  || /PDOC|confirm against CRA/i.test(readFileSync(join(repoRoot, "lib/seed.ts"), "utf8")));
check("QUALITY-BAR.md exists at repo root", existsSync(join(repoRoot, "QUALITY-BAR.md")));

// ---- 3b. Landing page (QUALITY-BAR: Landing) --------------------------
console.log("\nLanding page (static — app/page.tsx fronts /app):");
const heroSrc = readFileSync(join(repoRoot, "app/page.tsx"), "utf8");
const heroCss = readFileSync(join(repoRoot, "app/landing.module.css"), "utf8");
const nextConfig = readFileSync(join(repoRoot, "next.config.ts"), "utf8");
check("app lives at /app (app/app/page.tsx exists)",
  existsSync(join(repoRoot, "app/app/page.tsx")));
check("hero links to the app (Launch app -> /app)",
  heroSrc.includes('href="/app"') && heroSrc.includes("Launch app"));
check("hero states the free note (no paywall, no billing)",
  /Free/.test(heroSrc) && /No paywall, no billing/.test(heroSrc));
check("hero has how-it-works in 3 steps",
  heroSrc.includes("How it works") && (heroSrc.match(/stepNum/g) || []).length >= 3);
check("hero has a closing CTA",
  heroSrc.includes("Open your books"));
check("hero redirects bookmarked deep links (?tab= / ?invoice=) to /app",
  nextConfig.includes('destination: "/app?tab=:tab&invoice=:invoice"')
  && nextConfig.includes('destination: "/app?tab=:tab"')
  && nextConfig.includes('destination: "/app?invoice=:invoice"'));
check("hero entrance animation is disabled for reduced motion",
  heroCss.includes("prefers-reduced-motion") && heroCss.includes("animation: none"));

// ---- 4. Live smoke check ----------------------------------------------
const LIVE_BASE = (process.env.LIVE_BASE_URL || "https://accounting-payroll.vercel.app").replace(/\/$/, "");
console.log(`\nLive smoke check (${LIVE_BASE}):`);
if (process.env.SKIP_LIVE === "1") {
  console.log("  SKIP  live checks (SKIP_LIVE=1)");
} else {
  const urls = [
    ["hero homepage", `${LIVE_BASE}/`],
    ["app at /app", `${LIVE_BASE}/app`],
    ["deep link /app?tab=sales&invoice=INV-1001",
      `${LIVE_BASE}/app?tab=sales&invoice=INV-1001`],
  ];
  for (const [name, url] of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      const body = await res.text();
      check(`live ${name} returns HTTP 200`, res.status === 200, `got ${res.status}`);
      check(`live ${name} returns a non-empty page`, body.length > 1000, `${body.length} chars`);
    } catch (e) {
      check(`live ${name} reachable`, false, String(e.message || e).slice(0, 200));
    }
  }
  try {
    const res = await fetch(
      `${LIVE_BASE}/?tab=sales&invoice=INV-1001`,
      { signal: AbortSignal.timeout(20000) });
    await res.text();
    check("live root deep link redirects to /app", res.url.includes("/app"),
      `landed at ${res.url}`);
  } catch (e) {
    check("live root deep link redirects to /app", false, String(e.message || e).slice(0, 200));
  }
  try {
    const res = await fetch(`${LIVE_BASE}/`,
      { signal: AbortSignal.timeout(20000) });
    const body = await res.text();
    check("live hero renders (Launch app + How it works + Free on the page)",
      body.includes("Launch app") && body.includes("How it works") && body.includes("Free"),
      "hero copy missing from homepage HTML");
  } catch (e) {
    check("live hero renders", false, String(e.message || e).slice(0, 200));
  }
}

// ---- Summary ------------------------------------------------------------
console.log(`\n${pass} passed, ${fail} failed.`);
if (fail > 0) {
  console.log("Failing checks:");
  for (const f of failures) console.log(`  - ${f}`);
  console.log("Do not ship until the suite is green (QUALITY-BAR.md process rule).");
  process.exit(1);
}
console.log("Regression suite green.");
