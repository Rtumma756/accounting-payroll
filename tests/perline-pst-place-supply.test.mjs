import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  billTaxComponents,
  calcTax,
  componentsTotal,
  customerProvince,
  deriveBillComponents,
  deriveExpenseComponents,
  deriveInvoiceComponents,
  expenseComponentSplit,
  placeOfSupplyTaxModeId,
  provinceFromAddress,
  taxModeById,
} from "../lib/tax.ts";
import { invoiceTaxLines, purchaseTaxLines } from "../lib/accounts.ts";
import { buildBooksPayload, normalizeAppData, packedDetails } from "../lib/cloud.ts";
import { emptyData } from "../lib/seed.ts";

const pageSrc = readFileSync(new URL("../app/app/page.tsx", import.meta.url), "utf8");
const amounts = (components) =>
  Object.fromEntries(components.map((c) => [c.code, c.amount]));

/* ---- per-line provincial taxability: GST yes, PST/RST/QST no ---- */

test("per-line: BC mixed lines charge PST only on PST-taxable lines", () => {
  const r = calcTax(
    [
      { qty: 1, rate: 100 }, // GST + PST
      { qty: 1, rate: 100, provincialTaxable: false }, // GST only
      { qty: 1, rate: 50, tax: "zero" }, // neither
    ],
    taxModeById("bc")
  );
  assert.equal(r.subtotal, 250);
  assert.equal(r.taxableBase, 200);
  assert.equal(r.provincialTaxableBase, 100);
  assert.deepEqual(amounts(r.components), { GST: 10, PST: 7 });
  assert.equal(r.tax, 17);
  assert.equal(r.total, 267);
  assert.equal(componentsTotal(r.components), r.tax);
});

test("per-line: fully PST-exempt BC invoice is GST only, no $0 PST component", () => {
  const r = calcTax([{ qty: 2, rate: 50, provincialTaxable: false }], taxModeById("bc"));
  assert.deepEqual(amounts(r.components), { GST: 5 });
  assert.equal(r.tax, 5);
  assert.equal(r.total, 105);
});

test("per-line: SK PST, MB RST and QC QST opt-outs use their own base", () => {
  const lines = [
    { qty: 1, rate: 100 },
    { qty: 1, rate: 100, provincialTaxable: false },
  ];
  assert.deepEqual(amounts(calcTax(lines, taxModeById("sk")).components), { GST: 10, PST: 6 });
  assert.deepEqual(amounts(calcTax(lines, taxModeById("mb")).components), { GST: 10, RST: 7 });
  // QST 9.975% on the $100 QST-taxable base only: $9.98.
  assert.deepEqual(amounts(calcTax(lines, taxModeById("qc")).components), { GST: 10, QST: 9.98 });
});

test("per-line: zero-rated/exempt lines charge nothing even if provincial flag set", () => {
  const r = calcTax(
    [
      { qty: 1, rate: 100, tax: "exempt", provincialTaxable: true },
      { qty: 1, rate: 100, taxable: false, provincialTaxable: true },
    ],
    taxModeById("bc")
  );
  assert.equal(r.tax, 0);
  assert.deepEqual(r.components, []);
});

test("per-line: HST/GST-only modes ignore the provincial flag (no regression)", () => {
  const lines = [{ qty: 1, rate: 100, provincialTaxable: false }];
  assert.deepEqual(amounts(calcTax(lines, taxModeById("on-hst")).components), { HST: 13 });
  assert.deepEqual(amounts(calcTax(lines, taxModeById("gst")).components), { GST: 5 });
  // Legacy lines with no flag behave exactly as before.
  assert.deepEqual(amounts(calcTax([{ qty: 1, rate: 100 }], taxModeById("bc")).components), {
    GST: 5,
    PST: 7,
  });
});

test("per-line: rounding is per component on its own base, sums exact", () => {
  // GST base $66.66 -> $3.33; PST base $33.33 -> $2.33.
  const r = calcTax(
    [
      { qty: 1, rate: 33.33 },
      { qty: 1, rate: 33.33, provincialTaxable: false },
    ],
    taxModeById("bc")
  );
  assert.deepEqual(amounts(r.components), { GST: 3.33, PST: 2.33 });
  assert.equal(componentsTotal(r.components), r.tax);
});

test("posting: PST-exempt line credits GST Payable only, journal balanced", () => {
  const d = emptyData();
  const calc = calcTax(
    [
      { qty: 1, rate: 100 },
      { qty: 1, rate: 100, provincialTaxable: false },
    ],
    taxModeById("bc")
  );
  const base = { date: "2026-12-25", description: "Invoice INV-1", ref: "inv1" };
  const lines = invoiceTaxLines(d, base, calc.components, calc.tax);
  const credits = Object.fromEntries(lines.map((l) => [l.account, l.credit]));
  assert.equal(Object.values(credits).reduce((a, b) => a + b, 0), calc.tax);
  assert.ok(Object.entries(credits).some(([a, v]) => /PST Payable/.test(a) && v === 7));
  assert.ok(Object.entries(credits).some(([a, v]) => /GST\/HST Payable/.test(a) && v === 10));
});

/* ---- bill / expense provincial-exempt purchase ---- */

test("bill: GST-only BC bill has no PST component and no PST ITC", () => {
  const r = billTaxComponents(100, true, null, taxModeById("bc"), { provincialTaxable: false });
  assert.deepEqual(amounts(r.components), { GST: 5 });
  assert.equal(r.hst, 5);
  assert.equal(r.total, 105);
  const d = emptyData();
  const base = { date: "2026-12-25", description: "Bill", ref: "bil1" };
  const tax = purchaseTaxLines(d, base, r.components, r.hst);
  assert.equal(tax.lines.length, 1);
  assert.match(tax.lines[0].account, /GST\/HST Receivable/);
  assert.equal(tax.lines[0].debit, 5);
  assert.equal(tax.recoverable, 5);
  assert.equal(tax.nonRecoverable, 0);
});

test("expense: GST-only BC expense backs out at 5%, nothing kept as PST cost", () => {
  const r = expenseComponentSplit(105, true, null, taxModeById("bc"), { provincialTaxable: false });
  assert.deepEqual(amounts(r.components), { GST: 5 });
  assert.equal(r.hst, 5);
  assert.equal(r.recoverable, 5);
  assert.equal(r.nonRecoverable, 0);
  assert.equal(r.net, 100);
  // QC GST-only: no QST ITR invented.
  const qc = expenseComponentSplit(105, true, null, taxModeById("qc"), { provincialTaxable: false });
  assert.deepEqual(amounts(qc.components), { GST: 5 });
});

test("derive: stored GST-only records re-derive from the flag, legacy unchanged", () => {
  const inv = {
    lines: [{ qty: 1, rate: 100, provincialTaxable: false }],
    hst: 5, taxMode: "bc", taxComponents: undefined,
  };
  assert.deepEqual(amounts(deriveInvoiceComponents(inv)), { GST: 5 });
  const bill = { subtotal: 100, hst: 5, taxMode: "bc", taxComponents: undefined, provincialTaxable: false };
  assert.deepEqual(amounts(deriveBillComponents(bill)), { GST: 5 });
  const exp = { amount: 105, hst: 5, taxMode: "bc", taxComponents: undefined, provincialTaxable: false };
  assert.deepEqual(amounts(deriveExpenseComponents(exp)), { GST: 5 });
  // Without the flag the same amounts do NOT match the BC split and
  // stay unsplit legacy — no invented GST-only split.
  const legacy = { subtotal: 100, hst: 5, taxMode: "bc", taxComponents: undefined };
  assert.deepEqual(amounts(deriveBillComponents(legacy)), { UNSPLIT: 5 });
});

/* ---- place of supply ---- */

test("place of supply: explicit customer province wins over address and business", () => {
  const cust = { province: "British Columbia", address: "Toronto, ON" };
  assert.equal(customerProvince(cust), "British Columbia");
  assert.equal(placeOfSupplyTaxModeId(cust, "Ontario"), "bc");
  assert.equal(placeOfSupplyTaxModeId({ province: "Quebec", address: "" }, "Ontario"), "qc");
  assert.equal(placeOfSupplyTaxModeId({ province: "Alberta", address: "" }, "Ontario"), "gst");
  assert.equal(placeOfSupplyTaxModeId({ province: "Nova Scotia", address: "" }, "Ontario"), "hst14");
});

test("place of supply: province read from address (name, abbreviation, postal code)", () => {
  assert.equal(provinceFromAddress("Toronto, ON"), "Ontario");
  assert.equal(provinceFromAddress("123 Main St, Vancouver, British Columbia"), "British Columbia");
  assert.equal(provinceFromAddress("456 Rue Sainte-Catherine, Montréal, QC"), "Quebec");
  assert.equal(provinceFromAddress("789 Portage Ave, Winnipeg, MB R3C 0A1"), "Manitoba");
  assert.equal(provinceFromAddress("PO Box 1, V6B 1A1"), "British Columbia");
  assert.equal(provinceFromAddress("10 Downing St, H2Y 1C6"), "Quebec");
  assert.equal(placeOfSupplyTaxModeId({ address: "Calgary, AB" }, "Ontario"), "gst");
});

test("place of supply: unusable address falls back to business province, never guesses", () => {
  assert.equal(provinceFromAddress(""), undefined);
  assert.equal(provinceFromAddress(undefined), undefined);
  assert.equal(provinceFromAddress("Somewhere nice"), undefined);
  // "ON" inside a word must not match Ontario.
  assert.equal(provinceFromAddress("London, England"), undefined);
  assert.equal(placeOfSupplyTaxModeId({ address: "Somewhere nice" }, "British Columbia"), "bc");
  assert.equal(placeOfSupplyTaxModeId(undefined, "Ontario"), "on-hst");
  assert.equal(placeOfSupplyTaxModeId(null, undefined), "on-hst");
  // Unrecognised explicit province is ignored, address still read.
  assert.equal(customerProvince({ province: "Narnia", address: "Toronto, ON" }), "Ontario");
});

/* ---- cloud round-trip: sidecars only, no migration ---- */

test("cloud: customer province + provincial flags survive pack/normalize, no unknown columns", () => {
  const d = emptyData();
  d.customers = [
    { id: "c1", name: "BC Co", email: "", phone: "", address: "Vancouver, BC", province: "British Columbia" },
    { id: "c2", name: "No Prov", email: "", phone: "", address: "" },
  ];
  d.invoices = [
    {
      id: "inv1", number: "INV-1", customerId: "c1", date: "2026-12-25", dueDate: "2026-12-25",
      lines: [
        { desc: "Goods", qty: 1, rate: 100, taxable: true, tax: "taxable" },
        { desc: "Service", qty: 1, rate: 100, taxable: true, tax: "taxable", provincialTaxable: false },
      ],
      subtotal: 200, hst: 17, total: 217, status: "Unpaid", attachments: [],
      taxMode: "bc", taxLabel: "GST 5% + PST 7%", taxRate: 0.12,
      taxComponents: [
        { code: "GST", label: "GST", rate: 0.05, amount: 10, recoverable: true, authority: "CRA" },
        { code: "PST", label: "PST", rate: 0.07, amount: 7, recoverable: false, authority: "BC" },
      ],
    },
  ];
  d.bills = [
    {
      id: "bil1", number: "BILL-1", vendorId: "v1", date: "2026-12-25", dueDate: "2026-12-25",
      description: "Service", subtotal: 100, hst: 5, total: 105, status: "Unpaid",
      expenseAccount: "5300 Software & Subscriptions", attachments: [],
      taxMode: "bc", taxLabel: "GST 5%", taxRate: 0.12, provincialTaxable: false,
      taxComponents: [
        { code: "GST", label: "GST", rate: 0.05, amount: 5, recoverable: true, authority: "CRA" },
      ],
    },
  ];
  d.expenses = [
    {
      id: "exp1", date: "2026-12-25", description: "Service", category: "Software",
      amount: 105, account: "5300 Software & Subscriptions", hst: 5,
      taxMode: "bc", taxLabel: "GST 5%", taxRate: 0.12, provincialTaxable: false,
      taxComponents: [
        { code: "GST", label: "GST", rate: 0.05, amount: 5, recoverable: true, authority: "CRA" },
      ],
    },
  ];

  const payload = buildBooksPayload(d);
  // Customers table row carries only real columns — province is sidecar-only.
  assert.deepEqual(Object.keys(payload.customers[0]).sort(), ["address", "email", "id", "name", "phone"]);
  assert.equal(payload.details.customerProvinces.c1.province, "British Columbia");
  assert.equal(payload.details.customerProvinces.c2, undefined);
  assert.equal(payload.details.billExtras.bil1.provincialTaxable, false);
  assert.equal(payload.details.expenseTax.exp1.provincialTaxable, false);
  // Per-line flag rides the lines JSONB.
  assert.equal(payload.invoices[0].lines[1].provincialTaxable, false);

  // Simulate cloud load: rows + details back through normalize.
  const loaded = normalizeAppData({
    ...d,
    details: payload.details,
    customers: payload.customers,
    invoices: payload.invoices.map((i) => ({
      ...i, customerId: i.customer_id, dueDate: i.due_date, attachments: [],
    })),
    bills: payload.bills.map((b) => ({
      ...b, vendorId: b.vendor_id, dueDate: b.due_date,
      expenseAccount: b.expense_account, attachments: [],
    })),
    expenses: payload.expenses,
  });
  assert.equal(loaded.customers[0].province, "British Columbia");
  assert.equal(loaded.customers[1].province, undefined);
  assert.equal(loaded.invoices[0].lines[1].provincialTaxable, false);
  assert.deepEqual(amounts(loaded.invoices[0].taxComponents), { GST: 10, PST: 7 });
  assert.equal(loaded.bills[0].provincialTaxable, false);
  assert.equal(loaded.expenses[0].provincialTaxable, false);
  // Sidecars stripped in memory so a cleared field cannot resurrect.
  assert.equal(loaded.details.customerProvinces, undefined);

  // Clearing the province drops it from the next pack.
  const cleared = normalizeAppData({
    ...loaded,
    customers: loaded.customers.map((c) => ({ ...c, province: undefined })),
  });
  assert.deepEqual(packedDetails(cleared).customerProvinces, {});
});

/* ---- UI wiring (source-level, same style as existing suites) ---- */

test("ui: per-line provincial tick, place-of-supply default, honest copy", () => {
  assert.match(pageSrc, /inv-line-prov-/);
  assert.match(pageSrc, /applies\s*<\/label>/);
  assert.match(pageSrc, /placeOfSupplyTaxModeId\(customers\.find/);
  assert.match(pageSrc, /taxModeTouched/);
  assert.match(pageSrc, /Province \(place of supply\)/);
  assert.match(pageSrc, /bill-prov-applies/);
  assert.match(pageSrc, /exp-prov-applies/);
  // The old known-limit copy is gone.
  assert.doesNotMatch(pageSrc, /can't be expressed yet/);
  assert.doesNotMatch(pageSrc, /mode defaults from your business province; change it when/);
});
