import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  billTaxComponents,
  calcTax,
  componentsTotal,
  deriveBillComponents,
  deriveExpenseComponents,
  deriveInvoiceComponents,
  documentTaxComponents,
  expenseComponentSplit,
  placeOfSupplyTaxModeId,
  taxModeById,
} from "../lib/tax.ts";
import { invoiceTaxLines, purchaseTaxLines } from "../lib/accounts.ts";
import { buildBooksPayload, normalizeAppData, packedDetails } from "../lib/cloud.ts";
import { emptyData } from "../lib/seed.ts";

const pageSrc = readFileSync(new URL("../app/app/page.tsx", import.meta.url), "utf8");
const amounts = (components) =>
  Object.fromEntries(components.map((c) => [c.code, c.amount]));

/* ---- reverse split per line: GST no, PST/RST/QST yes ---- */

test("reverse: BC mixed lines charge GST only on GST-taxable lines", () => {
  const r = calcTax(
    [
      { qty: 1, rate: 100 }, // GST + PST
      { qty: 1, rate: 100, federalTaxable: false }, // PST only
      { qty: 1, rate: 50, tax: "zero" }, // neither
    ],
    taxModeById("bc")
  );
  assert.equal(r.subtotal, 250);
  assert.equal(r.federalTaxableBase, 100);
  assert.equal(r.taxableBase, 100);
  assert.equal(r.provincialTaxableBase, 200);
  assert.deepEqual(amounts(r.components), { GST: 5, PST: 14 });
  assert.equal(r.tax, 19);
  assert.equal(r.total, 269);
  assert.equal(componentsTotal(r.components), r.tax);
});

test("reverse: fully GST-exempt BC invoice is PST only, no $0 GST component", () => {
  const r = calcTax([{ qty: 2, rate: 50, federalTaxable: false }], taxModeById("bc"));
  assert.deepEqual(amounts(r.components), { PST: 7 });
  assert.equal(r.tax, 7);
  assert.equal(r.total, 107);
});

test("reverse: SK PST, MB RST and QC QST opt-outs of GST use their own base", () => {
  const lines = [
    { qty: 1, rate: 100 },
    { qty: 1, rate: 100, federalTaxable: false },
  ];
  assert.deepEqual(amounts(calcTax(lines, taxModeById("sk")).components), { GST: 5, PST: 12 });
  assert.deepEqual(amounts(calcTax(lines, taxModeById("mb")).components), { GST: 5, RST: 14 });
  // QST 9.975% on the $200 QST-taxable base: $19.95.
  assert.deepEqual(amounts(calcTax(lines, taxModeById("qc")).components), { GST: 5, QST: 19.95 });
});

test("both directions together: GST-only and PST-only lines in one invoice", () => {
  const r = calcTax(
    [
      { qty: 1, rate: 100 }, // both
      { qty: 1, rate: 100, provincialTaxable: false }, // GST only
      { qty: 1, rate: 100, federalTaxable: false }, // PST only
    ],
    taxModeById("bc")
  );
  assert.equal(r.federalTaxableBase, 200);
  assert.equal(r.provincialTaxableBase, 200);
  assert.deepEqual(amounts(r.components), { GST: 10, PST: 14 });
  assert.equal(r.tax, 24);
  // Place-of-supply defaulting is untouched by the reverse flag.
  assert.equal(placeOfSupplyTaxModeId({ province: "British Columbia" }, "Ontario"), "bc");
});

test("reverse: both flags false = no tax; exempt line charges nothing", () => {
  const r = calcTax(
    [
      { qty: 1, rate: 100, federalTaxable: false, provincialTaxable: false },
      { qty: 1, rate: 100, tax: "exempt", federalTaxable: true },
      { qty: 1, rate: 100, taxable: false, federalTaxable: true },
    ],
    taxModeById("bc")
  );
  assert.equal(r.tax, 0);
  assert.deepEqual(r.components, []);
});

test("reverse: GST/HST-only modes ignore the federal flag (no silent zeroing)", () => {
  const lines = [{ qty: 1, rate: 100, federalTaxable: false }];
  assert.deepEqual(amounts(calcTax(lines, taxModeById("on-hst")).components), { HST: 13 });
  assert.deepEqual(amounts(calcTax(lines, taxModeById("gst")).components), { GST: 5 });
  assert.deepEqual(
    amounts(billTaxComponents(100, true, null, taxModeById("on-hst"), { federalTaxable: false }).components),
    { HST: 13 }
  );
  assert.deepEqual(
    amounts(expenseComponentSplit(113, true, null, taxModeById("on-hst"), { federalTaxable: false }).components),
    { HST: 13 }
  );
  // Legacy lines with no flag behave exactly as before.
  assert.deepEqual(amounts(calcTax([{ qty: 1, rate: 100 }], taxModeById("bc")).components), {
    GST: 5,
    PST: 7,
  });
});

test("reverse: rounding is per component on its own base, sums exact", () => {
  // GST base $33.33 -> $1.67; PST base $66.66 -> $4.67.
  const r = calcTax(
    [
      { qty: 1, rate: 33.33 },
      { qty: 1, rate: 33.33, federalTaxable: false },
    ],
    taxModeById("bc")
  );
  assert.deepEqual(amounts(r.components), { GST: 1.67, PST: 4.67 });
  assert.equal(componentsTotal(r.components), r.tax);
});

test("posting: PST-only line credits PST Payable only, journal balanced", () => {
  const d = emptyData();
  const calc = calcTax([{ qty: 1, rate: 100, federalTaxable: false }], taxModeById("bc"));
  const base = { date: "2026-12-25", description: "Invoice INV-1", ref: "inv1" };
  const lines = invoiceTaxLines(d, base, calc.components, calc.tax);
  assert.equal(lines.length, 1);
  assert.match(lines[0].account, /PST Payable/);
  assert.equal(lines[0].credit, 7);
});

/* ---- bill / expense reverse purchase ---- */

test("bill: PST-only BC bill claims no GST ITC, PST stays in cost", () => {
  const r = billTaxComponents(100, true, null, taxModeById("bc"), { federalTaxable: false });
  assert.deepEqual(amounts(r.components), { PST: 7 });
  assert.equal(r.hst, 7);
  assert.equal(r.total, 107);
  const d = emptyData();
  const base = { date: "2026-12-25", description: "Bill", ref: "bil1" };
  const tax = purchaseTaxLines(d, base, r.components, r.hst);
  assert.equal(tax.lines.length, 0);
  assert.equal(tax.recoverable, 0);
  assert.equal(tax.nonRecoverable, 7);
});

test("bill: QST-only QC bill claims the QST ITR and no GST ITC", () => {
  const r = billTaxComponents(100, true, null, taxModeById("qc"), { federalTaxable: false });
  assert.deepEqual(amounts(r.components), { QST: 9.98 });
  const d = emptyData();
  const base = { date: "2026-12-25", description: "Bill", ref: "bil1" };
  const tax = purchaseTaxLines(d, base, r.components, r.hst);
  assert.equal(tax.lines.length, 1);
  assert.match(tax.lines[0].account, /QST Receivable/);
  assert.equal(tax.recoverable, 9.98);
  assert.equal(tax.nonRecoverable, 0);
});

test("expense: PST-only BC expense backs out at 7%, all of it stays cost", () => {
  const r = expenseComponentSplit(107, true, null, taxModeById("bc"), { federalTaxable: false });
  assert.deepEqual(amounts(r.components), { PST: 7 });
  assert.equal(r.hst, 7);
  assert.equal(r.recoverable, 0);
  assert.equal(r.nonRecoverable, 7);
  assert.equal(r.net, 107);
  // QC QST-only: QST is still an ITR, no GST ITC invented.
  const qc = expenseComponentSplit(109.98, true, null, taxModeById("qc"), { federalTaxable: false });
  assert.deepEqual(amounts(qc.components), { QST: 9.98 });
  assert.equal(qc.recoverable, 9.98);
  assert.equal(qc.net, 100);
  // Both unticked: nothing split out.
  const none = expenseComponentSplit(100, true, null, taxModeById("bc"), {
    federalTaxable: false,
    provincialTaxable: false,
  });
  assert.equal(none.hst, 0);
  assert.deepEqual(none.components, []);
  assert.equal(none.net, 100);
});

/* ---- combined exact -> components only when deterministic ---- */

test("derive: explicit reverse flag + mode + base deterministically splits", () => {
  const inv = {
    lines: [{ qty: 1, rate: 100, federalTaxable: false }],
    hst: 7, taxMode: "bc", taxComponents: undefined,
  };
  assert.deepEqual(amounts(deriveInvoiceComponents(inv)), { PST: 7 });
  const bill = { subtotal: 100, hst: 7, taxMode: "bc", taxComponents: undefined, federalTaxable: false };
  assert.deepEqual(amounts(deriveBillComponents(bill)), { PST: 7 });
  const exp = { amount: 107, hst: 7, taxMode: "bc", taxComponents: undefined, federalTaxable: false };
  assert.deepEqual(amounts(deriveExpenseComponents(exp)), { PST: 7 });
});

test("derive: same combined $7 without the flag stays honest unsplit", () => {
  // $7.00 on a $100 BC record could be PST-only, a partial charge,
  // or tax on another base — never guessed into PST.
  const inv = { lines: [{ qty: 1, rate: 100 }], hst: 7, taxMode: "bc", taxComponents: undefined };
  assert.deepEqual(amounts(deriveInvoiceComponents(inv)), { UNSPLIT: 7 });
  const bill = { subtotal: 100, hst: 7, taxMode: "bc", taxComponents: undefined };
  assert.deepEqual(amounts(deriveBillComponents(bill)), { UNSPLIT: 7 });
  const exp = { amount: 107, hst: 7, taxMode: "bc", taxComponents: undefined };
  assert.deepEqual(amounts(deriveExpenseComponents(exp)), { UNSPLIT: 7 });
  // A stored unsplit exact component (combined-only document) stays
  // unsplit even when a flag is present — the document showed no split.
  const stored = {
    lines: [{ qty: 1, rate: 100, federalTaxable: false }],
    hst: 7, taxMode: "bc",
    taxComponents: [
      { code: "UNSPLIT", label: "Sales tax (unsplit — exact from document)", rate: 0, amount: 7, recoverable: true, authority: "Legacy" },
    ],
  };
  assert.deepEqual(amounts(deriveInvoiceComponents(stored)), { UNSPLIT: 7 });
});

test("document: combined-only figure stays unsplit; shown PST line splits", () => {
  const combined = documentTaxComponents([], { subtotal: 100, combined: 7 });
  assert.equal(combined.split, false);
  assert.deepEqual(amounts(combined.components), { UNSPLIT: 7 });
  const shown = documentTaxComponents([{ code: "PST", amount: 7 }], { subtotal: 100, combined: 7 });
  assert.equal(shown.split, true);
  assert.deepEqual(amounts(shown.components), { PST: 7 });
});

/* ---- cloud round-trip: sidecars only, no migration ---- */

test("cloud: federal flags survive pack/normalize, no unknown columns", () => {
  const d = emptyData();
  d.invoices = [
    {
      id: "inv1", number: "INV-1", customerId: "c1", date: "2026-12-25", dueDate: "2026-12-25",
      lines: [
        { desc: "Goods", qty: 1, rate: 100, taxable: true, tax: "taxable", federalTaxable: false },
      ],
      subtotal: 100, hst: 7, total: 107, status: "Unpaid", attachments: [],
      taxMode: "bc", taxLabel: "PST 7%", taxRate: 0.12,
      taxComponents: [
        { code: "PST", label: "PST", rate: 0.07, amount: 7, recoverable: false, authority: "BC" },
      ],
    },
  ];
  d.bills = [
    {
      id: "bil1", number: "BILL-1", vendorId: "v1", date: "2026-12-25", dueDate: "2026-12-25",
      description: "Goods", subtotal: 100, hst: 7, total: 107, status: "Unpaid",
      expenseAccount: "5300 Software & Subscriptions", attachments: [],
      taxMode: "bc", taxLabel: "PST 7%", taxRate: 0.12, federalTaxable: false,
      taxComponents: [
        { code: "PST", label: "PST", rate: 0.07, amount: 7, recoverable: false, authority: "BC" },
      ],
    },
  ];
  d.expenses = [
    {
      id: "exp1", date: "2026-12-25", description: "Goods", category: "Software",
      amount: 107, account: "5300 Software & Subscriptions", hst: 7,
      taxMode: "bc", taxLabel: "PST 7%", taxRate: 0.12, federalTaxable: false,
      taxComponents: [
        { code: "PST", label: "PST", rate: 0.07, amount: 7, recoverable: false, authority: "BC" },
      ],
    },
  ];

  const payload = buildBooksPayload(d);
  assert.equal(payload.details.billExtras.bil1.federalTaxable, false);
  assert.equal(payload.details.expenseTax.exp1.federalTaxable, false);
  assert.equal(payload.invoices[0].lines[0].federalTaxable, false);
  // Bill/expense table rows carry only real columns — flags are sidecar-only.
  assert.equal("federalTaxable" in payload.bills[0], false);
  assert.equal("federalTaxable" in payload.expenses[0], false);

  const loaded = normalizeAppData({
    ...d,
    details: payload.details,
    invoices: payload.invoices.map((i) => ({
      ...i, customerId: i.customer_id, dueDate: i.due_date, attachments: [],
    })),
    bills: payload.bills.map((b) => ({
      ...b, vendorId: b.vendor_id, dueDate: b.due_date,
      expenseAccount: b.expense_account, attachments: [],
    })),
    expenses: payload.expenses,
  });
  assert.equal(loaded.invoices[0].lines[0].federalTaxable, false);
  assert.deepEqual(amounts(loaded.invoices[0].taxComponents), { PST: 7 });
  assert.equal(loaded.bills[0].federalTaxable, false);
  assert.equal(loaded.expenses[0].federalTaxable, false);

  // Clearing the flag drops it from the next pack (no resurrection).
  const cleared = normalizeAppData({
    ...loaded,
    bills: loaded.bills.map((b) => ({ ...b, federalTaxable: undefined })),
    expenses: loaded.expenses.map((e) => ({ ...e, federalTaxable: undefined })),
  });
  assert.equal(packedDetails(cleared).billExtras.bil1?.federalTaxable, undefined);
  assert.equal(packedDetails(cleared).expenseTax.exp1?.federalTaxable, undefined);
});

/* ---- UI wiring (source-level, same style as existing suites) ---- */

test("ui: per-line GST tick, bill/expense GST ticks, honest copy", () => {
  assert.match(pageSrc, /inv-line-fed-/);
  assert.match(pageSrc, /bill-fed-applies/);
  assert.match(pageSrc, /exp-fed-applies/);
  assert.match(pageSrc, /reverse split/);
  assert.match(pageSrc, /only — GST-exempt/);
  // Per-line provincial tick and place-of-supply default intact.
  assert.match(pageSrc, /inv-line-prov-/);
  assert.match(pageSrc, /placeOfSupplyTaxModeId\(customers\.find/);
});
