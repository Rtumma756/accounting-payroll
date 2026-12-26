import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  billTaxComponents,
  calcTax,
  componentsLabel,
  componentsTotal,
  defaultTaxModeId,
  deriveBillComponents,
  deriveExpenseComponents,
  deriveInvoiceComponents,
  exactTaxComponents,
  expenseComponentSplit,
  isUnsplitComponents,
  sanitizeTaxComponents,
  storedExpenseComponentSplit,
  taxModeById,
  unsplitComponent,
} from "../lib/tax.ts";
import {
  invoiceTaxLines,
  postingComponents,
  purchaseTaxLines,
  taxSummary,
} from "../lib/accounts.ts";
import { buildBooksPayload, normalizeAppData, packedDetails } from "../lib/cloud.ts";
import { reverseRefLines, isPaymentLine } from "../lib/ledger.ts";
import { round2 } from "../lib/types.ts";

const pageSrc = readFileSync(new URL("../app/app/page.tsx", import.meta.url), "utf8");
const genieSrc = readFileSync(new URL("../lib/genie.ts", import.meta.url), "utf8");

const amounts = (components) =>
  Object.fromEntries(components.map((c) => [c.code, c.amount]));

/* ---- §4.5: every mode on $100 ---- */

test("components: every mode on $100 taxable", () => {
  const cases = {
    "on-hst": { tax: 13, comps: { HST: 13 } },
    gst: { tax: 5, comps: { GST: 5 } },
    bc: { tax: 12, comps: { GST: 5, PST: 7 } },
    sk: { tax: 11, comps: { GST: 5, PST: 6 } },
    mb: { tax: 12, comps: { GST: 5, RST: 7 } },
    // QST on the pre-tax price since 2013: $5.00 + $9.98 = $14.98.
    qc: { tax: 14.98, comps: { GST: 5, QST: 9.98 } },
    hst14: { tax: 14, comps: { HST: 14 } },
    hst15: { tax: 15, comps: { HST: 15 } },
    zero: { tax: 0, comps: {} },
    exempt: { tax: 0, comps: {} },
  };
  for (const [id, want] of Object.entries(cases)) {
    const r = calcTax([{ qty: 1, rate: 100 }], taxModeById(id));
    assert.equal(r.tax, want.tax, `${id} tax`);
    assert.equal(r.total, round2(100 + want.tax), `${id} total`);
    assert.deepEqual(amounts(r.components), want.comps, `${id} components`);
    assert.equal(componentsTotal(r.components), r.tax, `${id} components sum to tax`);
  }
  assert.equal(taxModeById("qc").totalRate, 0.14975);
  assert.equal(defaultTaxModeId("Nova Scotia"), "hst14");
  assert.equal(defaultTaxModeId("New Brunswick"), "hst15");
  assert.equal(defaultTaxModeId("Newfoundland and Labrador"), "hst15");
  assert.equal(defaultTaxModeId("Prince Edward Island"), "hst15");
  // Recoverable flags + authorities.
  const bc = calcTax([{ qty: 1, rate: 100 }], taxModeById("bc")).components;
  assert.deepEqual(
    bc.map((c) => [c.code, c.recoverable, c.authority]),
    [["GST", true, "CRA"], ["PST", false, "BC"]]
  );
  const qc = calcTax([{ qty: 1, rate: 100 }], taxModeById("qc")).components;
  assert.deepEqual(
    qc.map((c) => [c.code, c.recoverable, c.authority]),
    [["GST", true, "CRA"], ["QST", true, "Revenu Québec"]]
  );
});

test("components: mixed taxable / zero-rated / exempt lines", () => {
  const r = calcTax(
    [
      { qty: 2, rate: 50 }, // taxable $100
      { qty: 1, rate: 50, tax: "zero" },
      { qty: 1, rate: 25, tax: "exempt" },
      { qty: 1, rate: 25, taxable: false },
    ],
    taxModeById("bc")
  );
  assert.equal(r.subtotal, 200);
  assert.equal(r.taxableBase, 100);
  assert.deepEqual(amounts(r.components), { GST: 5, PST: 7 });
  assert.equal(r.total, 212);
});

test("components: per-component rounding, sum is the record tax", () => {
  // $33.33 BC: GST round2(1.6665)=1.67, PST round2(2.3331)=2.33.
  const bc = calcTax([{ qty: 1, rate: 33.33 }], taxModeById("bc"));
  assert.deepEqual(amounts(bc.components), { GST: 1.67, PST: 2.33 });
  assert.equal(bc.tax, 4);
  // $33.33 QC: GST 1.67, QST round2(3.3247)=3.32, total 4.99.
  const qc = calcTax([{ qty: 1, rate: 33.33 }], taxModeById("qc"));
  assert.deepEqual(amounts(qc.components), { GST: 1.67, QST: 3.32 });
  assert.equal(qc.tax, 4.99);
  assert.equal(componentsLabel(bc.components, (n) => `$${n.toFixed(2)}`),
    "GST 5% $1.67 · PST 7% $2.33");
});

/* ---- exact override → unsplit, never an invented split ---- */

test("exact override: bill/expense keep one unsplit component", () => {
  const bill = billTaxComponents(100, true, 9.5, taxModeById("bc"));
  assert.equal(bill.hst, 9.5);
  assert.ok(isUnsplitComponents(bill.components));
  assert.match(bill.components[0].label, /unsplit — exact from document/);
  const exp = expenseComponentSplit(109.5, true, 9.5, taxModeById("bc"));
  assert.equal(exp.hst, 9.5);
  assert.ok(isUnsplitComponents(exp.components));
  assert.equal(exp.net, 100);
  assert.equal(unsplitComponent(0).length, 0);
  // Unticked / zero mode: no components, no tax.
  assert.deepEqual(billTaxComponents(100, false, null, taxModeById("bc")).components, []);
  assert.equal(expenseComponentSplit(100, true, null, taxModeById("zero")).hst, 0);
});

/* ---- bill/expense purchase splits ---- */

test("purchase split: BC $112 = $107 expense + $5 ITC (PST stays cost)", () => {
  const exp = expenseComponentSplit(112, true, null, taxModeById("bc"));
  assert.equal(exp.hst, 12);
  assert.equal(exp.recoverable, 5);
  assert.equal(exp.nonRecoverable, 7);
  assert.equal(exp.net, 107);
  const bill = billTaxComponents(100, true, null, taxModeById("bc"));
  assert.deepEqual(amounts(bill.components), { GST: 5, PST: 7 });
  assert.equal(bill.total, 112);
});

test("purchase split: QC $114.98 = $100 + $5 ITC + $9.98 ITR", () => {
  const exp = expenseComponentSplit(114.98, true, null, taxModeById("qc"));
  assert.deepEqual(amounts(exp.components), { GST: 5, QST: 9.98 });
  assert.equal(exp.hst, 14.98);
  assert.equal(exp.recoverable, 14.98);
  assert.equal(exp.net, 100);
  const bill = billTaxComponents(100, true, null, taxModeById("qc"));
  assert.equal(bill.total, 114.98);
});

test("purchase split: Ontario/Alberta unchanged; stored split honoured", () => {
  const on = expenseComponentSplit(113, true, null, taxModeById("on-hst"));
  assert.deepEqual([on.net, on.hst, on.recoverable], [100, 13, 13]);
  const ab = expenseComponentSplit(105, true, null, taxModeById("gst"));
  assert.deepEqual([ab.net, ab.hst], [100, 5]);
  // Stored BC expense components drive the posting split.
  const stored = storedExpenseComponentSplit(112, 12, calcTax([{ qty: 1, rate: 100 }], taxModeById("bc")).components);
  assert.equal(stored.net, 107);
  assert.equal(stored.recoverable, 5);
  // Mismatched components fall back to legacy unsplit, never unbalance.
  const bad = storedExpenseComponentSplit(112, 12, [{ code: "GST", label: "GST", rate: 0.05, amount: 5, recoverable: true, authority: "CRA" }]);
  assert.ok(isUnsplitComponents(bad.components));
  assert.equal(bad.net, 100);
});

/* ---- ledger posting: balanced + per-account ---- */

function emptyBooks() {
  return {
    details: {}, customers: [], vendors: [], products: [], accounts: [],
    employees: [], invoices: [], bills: [], expenses: [], transactions: [],
    payRuns: [], ledger: [],
  };
}
let seq = 0;
const post = (d, lines) => {
  for (const l of lines) if (l.debit || l.credit) d.ledger.push({ id: `le-${++seq}`, ...l });
};
const netByName = (d, name) => {
  const acct = d.accounts.find((a) => a.name === name);
  if (!acct) return 0;
  return round2(
    d.ledger.filter((l) => l.account.startsWith(acct.code + " "))
      .reduce((s, l) => s + l.debit - l.credit, 0)
  );
};
const balanced = (d) =>
  assert.equal(round2(d.ledger.reduce((s, l) => s + l.debit - l.credit, 0)), 0, "ledger balanced");

test("posting: BC invoice credits GST/HST Payable $5 + PST Payable $7", () => {
  const d = emptyBooks();
  const calc = calcTax([{ qty: 1, rate: 100 }], taxModeById("bc"));
  const base = { date: "2026-12-01", description: "Invoice INV-1 — Client", ref: "INV-1" };
  post(d, [
    { ...base, account: "1100 Accounts Receivable", debit: calc.total, credit: 0 },
    { ...base, account: "4000 Consulting Revenue", debit: 0, credit: calc.subtotal },
    ...invoiceTaxLines(d, base, calc.components, calc.tax),
  ]);
  assert.equal(netByName(d, "GST/HST Payable"), -5);
  assert.equal(netByName(d, "PST Payable"), -7);
  assert.equal(netByName(d, "HST Payable"), 0, "legacy account untouched by new split");
  balanced(d);
  // Edit to QC amounts: reversal nets per account, repost splits anew.
  post(d, reverseRefLines(d.ledger, "INV-1", "2026-12-02", "edit invoice INV-1", () => `le-${++seq}`, isPaymentLine));
  const qc = calcTax([{ qty: 1, rate: 100 }], taxModeById("qc"));
  post(d, [
    { ...base, account: "1100 Accounts Receivable", debit: qc.total, credit: 0 },
    { ...base, account: "4000 Consulting Revenue", debit: 0, credit: qc.subtotal },
    ...invoiceTaxLines(d, base, qc.components, qc.tax),
  ]);
  assert.equal(netByName(d, "GST/HST Payable"), -5);
  assert.equal(netByName(d, "PST Payable"), 0);
  assert.equal(netByName(d, "QST Payable"), -9.98);
  balanced(d);
  // Delete reverses everything to zero.
  post(d, reverseRefLines(d.ledger, "INV-1", "2026-12-03", "delete invoice INV-1", () => `le-${++seq}`));
  for (const name of ["GST/HST Payable", "PST Payable", "QST Payable"]) {
    assert.equal(netByName(d, name), 0, name);
  }
  balanced(d);
});

test("posting: BC bill debits expense $107 + GST/HST Receivable $5", () => {
  const d = emptyBooks();
  const bill = billTaxComponents(100, true, null, taxModeById("bc"));
  const base = { date: "2026-12-01", description: "Bill BILL-1 — Vendor", ref: "BILL-1" };
  const tax = purchaseTaxLines(d, base, bill.components, bill.hst);
  post(d, [
    { ...base, account: "5200 Office Expenses", debit: round2(bill.subtotal + tax.nonRecoverable), credit: 0 },
    ...tax.lines,
    { ...base, account: "2000 Accounts Payable", debit: 0, credit: bill.total },
  ]);
  assert.equal(netByName(d, "GST/HST Receivable (ITC)"), 5);
  assert.equal(round2(d.ledger.filter((l) => l.account.startsWith("5200")).reduce((s, l) => s + l.debit, 0)), 107);
  balanced(d);
});

test("posting: QC expense debits ITC $5 + ITR $9.98; unsplit import posts legacy", () => {
  const d = emptyBooks();
  const split = expenseComponentSplit(114.98, true, null, taxModeById("qc"));
  const base = { date: "2026-12-01", description: "Supplies", ref: "exp-1" };
  const tax = purchaseTaxLines(d, base, split.components, split.hst);
  post(d, [
    { ...base, account: "5200 Office Expenses", debit: split.net, credit: 0 },
    ...tax.lines,
    { ...base, account: "1000 Cash — Bank", debit: 0, credit: split.amount },
  ]);
  assert.equal(netByName(d, "GST/HST Receivable (ITC)"), 5);
  assert.equal(netByName(d, "QST Receivable (ITR)"), 9.98);
  balanced(d);

  // Imported combined tax: unsplit → legacy accounts only.
  const d2 = emptyBooks();
  const invBase = { date: "2026-12-01", description: "Invoice INV-9 — Client", ref: "INV-9" };
  post(d2, [
    { ...invBase, account: "1100 Accounts Receivable", debit: 112, credit: 0 },
    { ...invBase, account: "4000 Consulting Revenue", debit: 0, credit: 100 },
    ...invoiceTaxLines(d2, invBase, unsplitComponent(12), 12),
  ]);
  assert.equal(netByName(d2, "HST Payable"), -12);
  assert.equal(netByName(d2, "GST/HST Payable"), 0);
  assert.equal(netByName(d2, "PST Payable"), 0);
  balanced(d2);
});

/* ---- legacy derivation + report tie-out ---- */

test("legacy: known mode matching stored tax derives split; else unsplit", () => {
  const bcInv = { lines: [{ qty: 1, rate: 100 }], hst: 12, taxMode: "bc" };
  const derived = deriveInvoiceComponents(bcInv);
  assert.deepEqual(amounts(derived), { GST: 5, PST: 7 });
  assert.ok(derived.every((c) => c.derived));
  // Old Quebec math ($15.47) does not match the corrected split.
  const qcOld = deriveInvoiceComponents({ lines: [{ qty: 1, rate: 100 }], hst: 15.47, taxMode: "qc" });
  assert.ok(isUnsplitComponents(qcOld));
  assert.match(qcOld[0].label, /legacy combined/);
  // Old Nova Scotia at 15% under hst15 stays a 15% HST component.
  const nsOld = deriveInvoiceComponents({ lines: [{ qty: 1, rate: 100 }], hst: 15, taxMode: "hst15" });
  assert.deepEqual(amounts(nsOld), { HST: 15 });
  // No mode on file (old bill/expense): unsplit legacy.
  assert.ok(isUnsplitComponents(deriveBillComponents({ subtotal: 100, hst: 12 })));
  assert.ok(isUnsplitComponents(deriveExpenseComponents({ amount: 112, hst: 12 })));
  // Bill/expense with a stored mode that matches derive the split.
  assert.deepEqual(amounts(deriveBillComponents({ subtotal: 100, hst: 12, taxMode: "bc" })), { GST: 5, PST: 7 });
  assert.deepEqual(amounts(deriveExpenseComponents({ amount: 112, hst: 12, taxMode: "bc" })), { GST: 5, PST: 7 });
  assert.deepEqual(deriveInvoiceComponents({ lines: [{ qty: 1, rate: 100 }], hst: 0, taxMode: "bc" }), []);
});

test("legacy 1¢: BC $11.46 stored tax $1.38 stays unsplit-exact; duplicate balances", () => {
  // Tester Medium (Dec 24): legacy combined-rate rounding stored
  // tax $1.38 on $11.46, but the per-component split is
  // GST $0.57 + PST $0.80 = $1.37. The old ±$0.01 tolerance
  // derived that split, and duplicate/recurring copied the stored
  // hst/total while posting the split: AR $12.84 vs credits
  // $12.83, persisting hst ≠ Σ components.
  const legacy = { lines: [{ qty: 1, rate: 11.46 }], subtotal: 11.46, hst: 1.38, total: 12.84, taxMode: "bc" };
  const derived = deriveInvoiceComponents(legacy);
  assert.ok(isUnsplitComponents(derived), "1¢-off split is not derived");
  assert.equal(derived[0].amount, 1.38);
  assert.ok(derived[0].derived, "still display-only on the legacy record");
  assert.equal(componentsTotal(derived), legacy.hst, "hst = Σ components");
  assert.ok(isUnsplitComponents(deriveBillComponents({ subtotal: 11.46, hst: 1.38, taxMode: "bc" })));
  assert.ok(isUnsplitComponents(deriveExpenseComponents({ amount: 12.84, hst: 1.38, taxMode: "bc" })));

  // Duplicate/recurring (createInvoiceFromTemplate): derived flag
  // stripped through exactTaxComponents, amounts untouched.
  const dupComponents = exactTaxComponents(
    derived.map((c) => ({ ...c, derived: undefined })),
    legacy.hst
  );
  assert.ok(isUnsplitComponents(dupComponents));
  assert.equal(dupComponents[0].derived, undefined, "new document persists its components");
  assert.equal(componentsTotal(dupComponents), legacy.hst);
  const d = emptyBooks();
  const base = { date: "2026-12-24", description: "Invoice INV-2 — Client", ref: "INV-2" };
  post(d, [
    { ...base, account: "1100 Accounts Receivable", debit: legacy.total, credit: 0 },
    { ...base, account: "4000 Consulting Revenue", debit: 0, credit: legacy.subtotal },
    ...invoiceTaxLines(d, base, dupComponents, legacy.hst),
  ]);
  assert.equal(netByName(d, "HST Payable"), -1.38, "exact tax posts to legacy combined");
  assert.equal(netByName(d, "GST/HST Payable"), 0);
  assert.equal(netByName(d, "PST Payable"), 0);
  balanced(d);

  // A split already persisted by the buggy duplicate (Σ $1.37 vs
  // hst $1.38, either direction) is repaired to unsplit-exact on
  // load and can never post unbalanced.
  const buggySplit = [
    { code: "GST", label: "GST", rate: 0.05, amount: 0.57, recoverable: true, authority: "CRA" },
    { code: "PST", label: "PST", rate: 0.07, amount: 0.8, recoverable: false, authority: "BC" },
  ];
  for (const hst of [1.38, 1.36]) {
    const repaired = deriveInvoiceComponents({ ...legacy, hst, taxComponents: buggySplit });
    assert.ok(isUnsplitComponents(repaired), `Σ≠hst (${hst}) repairs to unsplit`);
    assert.equal(componentsTotal(repaired), hst);
    assert.equal(repaired[0].derived, undefined, "persisted mismatch repairs on next save");
    assert.equal(componentsTotal(postingComponents(buggySplit, hst)), hst);
    const d2 = emptyBooks();
    const b2 = { date: "2026-12-24", description: "Invoice INV-3", ref: "INV-3" };
    post(d2, [
      { ...b2, account: "1100 Accounts Receivable", debit: round2(11.46 + hst), credit: 0 },
      { ...b2, account: "4000 Consulting Revenue", debit: 0, credit: 11.46 },
      ...invoiceTaxLines(d2, b2, buggySplit, hst),
    ]);
    balanced(d2);
    // Bill/expense purchase side: same exact rule, balanced journal.
    const purchase = purchaseTaxLines(d2, b2, buggySplit, hst);
    assert.equal(round2(purchase.recoverable + purchase.nonRecoverable), hst);
    const stored = storedExpenseComponentSplit(round2(11.46 + hst), hst, buggySplit);
    assert.ok(isUnsplitComponents(stored.components));
    assert.equal(componentsTotal(stored.components), hst);
    assert.equal(round2(stored.net + stored.recoverable), stored.amount);
  }
  // An exact split is still honoured as a split (no overcorrection).
  assert.deepEqual(amounts(exactTaxComponents(buggySplit, 1.37)), { GST: 0.57, PST: 0.8 });
  assert.deepEqual(exactTaxComponents(buggySplit, 0), []);
});

test("sweep: legacy combined-rate records always derive/post balanced, hst = Σ", () => {
  // Every multi-component mode, every cent base $0.01–$100.00:
  // legacy stored tax = combined-rate rounding; derivation +
  // duplicate posting must keep hst = Σ components and balance,
  // including the bases where combined vs per-component rounding
  // differ by 1¢ (asserted to occur, so the sweep really hits it).
  let mismatches = 0;
  let checked = 0;
  for (const modeId of ["bc", "sk", "mb", "qc"]) {
    const mode = taxModeById(modeId);
    for (let cents = 1; cents <= 10000; cents++) {
      const baseAmt = cents / 100;
      const storedTax = round2(baseAmt * mode.totalRate);
      const calc = calcTax([{ qty: 1, rate: baseAmt }], mode);
      assert.equal(componentsTotal(calc.components), calc.tax, `${modeId} $${baseAmt} new-record Σ`);
      if (calc.tax !== storedTax) mismatches++;
      const derived = deriveInvoiceComponents({
        lines: [{ qty: 1, rate: baseAmt }],
        hst: storedTax,
        taxMode: modeId,
      });
      assert.equal(componentsTotal(derived), storedTax, `${modeId} $${baseAmt} derived Σ = hst`);
      const dup = exactTaxComponents(derived.map((c) => ({ ...c, derived: undefined })), storedTax);
      assert.equal(componentsTotal(dup), storedTax, `${modeId} $${baseAmt} duplicate Σ = hst`);
      const d = emptyBooks();
      const base = { date: "2026-12-24", description: "Invoice INV-S", ref: "INV-S" };
      const lines = [
        { ...base, account: "1100 Accounts Receivable", debit: round2(baseAmt + storedTax), credit: 0 },
        { ...base, account: "4000 Consulting Revenue", debit: 0, credit: baseAmt },
        ...invoiceTaxLines(d, base, dup, storedTax),
      ];
      assert.equal(
        round2(lines.reduce((s, l) => s + l.debit - l.credit, 0)),
        0,
        `${modeId} $${baseAmt} duplicate journal balanced`
      );
      // Bill side derives under the same exact rule.
      assert.equal(
        componentsTotal(deriveBillComponents({ subtotal: baseAmt, hst: storedTax, taxMode: modeId })),
        storedTax,
        `${modeId} $${baseAmt} bill derived Σ = hst`
      );
      checked++;
    }
  }
  assert.equal(checked, 40000);
  assert.ok(mismatches > 0, `sweep hit ${mismatches} combined-vs-component 1¢ cases`);
});

test("legacy: summary ties per authority + legacy line to the ledger", () => {
  const d = emptyBooks();
  // Legacy balances (pre-split history).
  d.accounts.push(
    { id: "a1", code: "2100", name: "HST Payable", type: "Liability" },
    { id: "a2", code: "1200", name: "HST Receivable (ITC)", type: "Asset" }
  );
  post(d, [
    { date: "2026-11-01", description: "Invoice INV-0", account: "2100 HST Payable", debit: 0, credit: 120, ref: "INV-0" },
    { date: "2026-11-01", description: "Bill BILL-0", account: "1200 HST Receivable (ITC)", debit: 60, credit: 0, ref: "BILL-0" },
  ]);
  // New BC invoice + QC bill.
  const inv = calcTax([{ qty: 1, rate: 100 }], taxModeById("bc"));
  const invBase = { date: "2026-12-01", description: "Invoice INV-1", ref: "INV-1" };
  post(d, invoiceTaxLines(d, invBase, inv.components, inv.tax));
  const bill = billTaxComponents(100, true, null, taxModeById("qc"));
  const billBase = { date: "2026-12-01", description: "Bill BILL-1", ref: "BILL-1" };
  post(d, purchaseTaxLines(d, billBase, bill.components, bill.hst).lines);

  const s = taxSummary(d.accounts, d.ledger);
  assert.deepEqual([s.cra.collected, s.cra.credits, s.cra.net], [5, 5, 0]);
  assert.deepEqual([s.pst.collected, s.pst.credits, s.pst.net], [7, 0, 7]);
  assert.deepEqual([s.qst.collected, s.qst.credits, s.qst.net], [0, 9.98, -9.98]);
  assert.deepEqual([s.legacy.collected, s.legacy.credits, s.legacy.net], [120, 60, 60]);
  assert.equal(s.totalNet, round2(0 + 7 - 9.98 + 60));
});

/* ---- cloud sidecar round-trip (synthetic, no prod writes) ---- */

function syntheticBooks() {
  const d = emptyBooks();
  d.details = { province: "British Columbia" };
  d.invoices = [{
    id: "inv1", number: "INV-1001", customerId: "c1", date: "2026-12-01", dueDate: "2026-12-31",
    lines: [{ desc: "Work", qty: 1, rate: 100, taxable: true }],
    subtotal: 100, hst: 12, total: 112, status: "Unpaid", attachments: [],
    taxMode: "bc", taxLabel: "GST 5% + PST 7%", taxRate: 0.12,
    taxComponents: calcTax([{ qty: 1, rate: 100 }], taxModeById("bc")).components,
  }];
  d.bills = [{
    id: "bil1", number: "BILL-2001", vendorId: "v1", date: "2026-12-01", dueDate: "2026-12-31",
    description: "Supplies", subtotal: 100, hst: 14.98, total: 114.98, status: "Unpaid",
    expenseAccount: "5200 Office Expenses", attachments: [],
    taxMode: "qc", taxLabel: "GST 5% + QST 9.975%", taxRate: 0.14975,
    taxComponents: billTaxComponents(100, true, null, taxModeById("qc")).components,
  }];
  d.expenses = [{
    id: "exp1", date: "2026-12-01", description: "Travel", category: "Travel",
    amount: 112, account: "5400 Travel & Meals", hst: 12,
    taxMode: "bc", taxLabel: "GST 5% + PST 7%", taxRate: 0.12,
    taxComponents: expenseComponentSplit(112, true, null, taxModeById("bc")).components,
  }];
  return d;
}

test("cloud: components round-trip through sidecars, no table columns", () => {
  const d = syntheticBooks();
  const payload = buildBooksPayload(d);
  // Table rows carry only real columns — no component/mode fields.
  for (const row of [...payload.invoices, ...payload.bills, ...payload.expenses]) {
    assert.ok(!("taxComponents" in row) && !("taxMode" in row), JSON.stringify(row));
  }
  const packed = packedDetails(normalizeAppData(d));
  assert.deepEqual(amounts(packed.invoiceExtras.inv1.taxComponents), { GST: 5, PST: 7 });
  assert.deepEqual(amounts(packed.billExtras.bil1.taxComponents), { GST: 5, QST: 9.98 });
  assert.equal(packed.billExtras.bil1.taxMode, "qc");
  assert.deepEqual(amounts(packed.expenseTax.exp1.taxComponents), { GST: 5, PST: 7 });
  assert.equal(packed.expenseTax.exp1.taxMode, "bc");

  // Simulate cloud load: rows without no-column fields + details sidecars.
  const loaded = normalizeAppData({
    ...d,
    details: packed,
    invoices: d.invoices.map(({ taxMode, taxLabel, taxRate, taxComponents, ...row }) => row),
    bills: d.bills.map(({ taxMode, taxLabel, taxRate, taxComponents, ...row }) => row),
    expenses: d.expenses.map(({ hst, taxMode, taxLabel, taxRate, taxComponents, ...row }) => row),
  });
  assert.deepEqual(amounts(loaded.invoices[0].taxComponents), { GST: 5, PST: 7 });
  assert.deepEqual(amounts(loaded.bills[0].taxComponents), { GST: 5, QST: 9.98 });
  assert.equal(loaded.bills[0].taxMode, "qc");
  assert.deepEqual(amounts(loaded.expenses[0].taxComponents), { GST: 5, PST: 7 });
  assert.equal(loaded.expenses[0].hst, 12);
  // Sidecars stripped from in-memory details (transport only).
  assert.equal(loaded.details.invoiceExtras, undefined);
  assert.equal(loaded.details.billExtras, undefined);
  assert.equal(loaded.details.expenseTax, undefined);
});

test("cloud: derived legacy components are never packed; stale sidecar can't resurrect", () => {
  const d = syntheticBooks();
  d.invoices[0].taxComponents = deriveInvoiceComponents(d.invoices[0]);
  // (derive returns stored components when present; force derived set)
  d.invoices[0].taxComponents = d.invoices[0].taxComponents.map((c) => ({ ...c, derived: true }));
  const packed = packedDetails(d);
  assert.equal(packed.invoiceExtras.inv1?.taxComponents, undefined);
  assert.equal(packed.invoiceExtras.inv1.taxMode, "bc", "mode still packs for re-derivation");

  // Cleared components: record without components + stale sidecar is
  // re-derived from mode, and packing the loaded copy drops them.
  const loaded = normalizeAppData({
    ...syntheticBooks(),
    details: { province: "British Columbia", invoiceExtras: { inv1: { taxMode: "bc", taxComponents: unsplitComponent(12) } } },
    invoices: [{ ...syntheticBooks().invoices[0], taxComponents: undefined }],
  });
  assert.ok(isUnsplitComponents(loaded.invoices[0].taxComponents), "sidecar unsplit honoured on load");

  // A persisted split that doesn't sum to hst (buggy duplicate)
  // never packs back as-is: the sidecar carries unsplit-exact.
  const buggy = syntheticBooks();
  buggy.invoices[0] = {
    ...buggy.invoices[0],
    subtotal: 11.46, hst: 1.38, total: 12.84,
    lines: [{ desc: "Work", qty: 1, rate: 11.46, taxable: true }],
    taxComponents: [
      { code: "GST", label: "GST", rate: 0.05, amount: 0.57, recoverable: true, authority: "CRA" },
      { code: "PST", label: "PST", rate: 0.07, amount: 0.8, recoverable: false, authority: "BC" },
    ],
  };
  const packedBuggy = packedDetails(buggy);
  assert.ok(isUnsplitComponents(packedBuggy.invoiceExtras.inv1.taxComponents));
  assert.equal(componentsTotal(packedBuggy.invoiceExtras.inv1.taxComponents), 1.38);
  const loadedBuggy = normalizeAppData(buggy);
  assert.ok(isUnsplitComponents(loadedBuggy.invoices[0].taxComponents));
  assert.equal(componentsTotal(loadedBuggy.invoices[0].taxComponents), loadedBuggy.invoices[0].hst);
});

test("sanitize: corrupt sidecar components are dropped, never posted", () => {
  assert.equal(sanitizeTaxComponents("nope"), undefined);
  assert.equal(sanitizeTaxComponents([{ code: "XXX", authority: "CRA", amount: 5, rate: 0.05 }]), undefined);
  assert.equal(sanitizeTaxComponents([{ code: "GST", authority: "CRA", amount: -5, rate: 0.05 }]), undefined);
  const ok = sanitizeTaxComponents([{ code: "GST", label: "GST", rate: 0.05, amount: 5, recoverable: true, authority: "CRA" }]);
  assert.equal(ok[0].amount, 5);
});

/* ---- wiring: forms/reports/Genie use the split ---- */

test("wiring: posting, forms, reports and Genie use components", () => {
  assert.match(pageSrc, /invoiceTaxLines\(d2, base, next\.taxComponents, next\.hst\)/);
  assert.match(pageSrc, /purchaseTaxLines\(d2, base, next\.taxComponents, next\.hst\)/);
  assert.match(pageSrc, /storedExpenseComponentSplit\(ex\.amount, ex\.hst, ex\.taxComponents\)/);
  assert.match(pageSrc, /billTaxComponents\(sub, hstApplies, hstOverride, taxMode, \{ provincialTaxable, federalTaxable \}\)/);
  assert.match(pageSrc, /expenseComponentSplit\(amt, hstIncluded, exactHst, taxMode, \{ provincialTaxable, federalTaxable \}\)/);
  assert.match(pageSrc, /TaxSummaryRows summary=\{salesTax\}/);
  // B2: import keeps a source per-tax split exact, combined-only
  // tax falls back to unsplit exact via exactTaxComponents.
  assert.match(pageSrc, /exactTaxComponents\(c\.taxComponents, hst, \{ legacy: false \}\)/, "import preserves split / unsplit fallback");
  assert.match(pageSrc, /exactTaxComponents\(\s*template\.taxComponents/, "duplicate/recurring enforces hst = Σ");
  assert.doesNotMatch(genieSrc, /HST in this app is 13% \(Ontario\)/);
  assert.match(genieSrc, /taxBreakdown/);
  assert.match(genieSrc, /PST\/RST you paid stays in the expense cost/);
});
