import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  componentsLabel,
  componentsTotal,
  documentTaxComponents,
  isSplitComponents,
  isUnsplitComponents,
} from "../lib/tax.ts";
import { parseInvoiceText } from "../lib/extract.ts";
import {
  detectColumnRole,
  detectColumns,
  documentTextToCandidates,
  gridToCandidates,
} from "../lib/importers.ts";
import { invoiceTaxLines, purchaseTaxLines } from "../lib/accounts.ts";
import { packedDetails, normalizeAppData } from "../lib/cloud.ts";
import { round2 } from "../lib/types.ts";

const pageSrc = readFileSync(new URL("../app/app/page.tsx", import.meta.url), "utf8");
const amounts = (components) =>
  Object.fromEntries((components ?? []).map((c) => [c.code, c.amount]));

/* ---- documentTaxComponents: the B2 core rule ---- */

test("B2 core: separate GST+PST amounts become an exact split", () => {
  const r = documentTaxComponents(
    [
      { code: "GST", amount: 5 },
      { code: "PST", amount: 7 },
    ],
    { subtotal: 100 }
  );
  assert.equal(r.hst, 12);
  assert.equal(r.split, true);
  assert.equal(r.mismatch, false);
  assert.deepEqual(amounts(r.components), { GST: 5, PST: 7 });
  assert.equal(componentsTotal(r.components), r.hst);
  const gst = r.components.find((c) => c.code === "GST");
  const pst = r.components.find((c) => c.code === "PST");
  assert.deepEqual([gst.rate, gst.recoverable, gst.authority], [0.05, true, "CRA"]);
  assert.deepEqual([pst.rate, pst.recoverable, pst.authority], [0.07, false, "BC"]);
});

test("B2 core: GST+QST split, QST recoverable as ITR", () => {
  const r = documentTaxComponents(
    [
      { code: "GST", amount: 5, rate: 0.05 },
      { code: "QST", amount: 9.98, rate: 0.09975 },
    ],
    { subtotal: 100 }
  );
  assert.equal(r.hst, 14.98);
  assert.deepEqual(amounts(r.components), { GST: 5, QST: 9.98 });
  const qst = r.components.find((c) => c.code === "QST");
  assert.deepEqual([qst.rate, qst.recoverable, qst.authority], [0.09975, true, "Revenu Québec"]);
});

test("B2 core: combined-only tax stays unsplit exact — never invented", () => {
  const r = documentTaxComponents([], { subtotal: 100, combined: 12 });
  assert.equal(r.hst, 12);
  assert.equal(r.split, false);
  assert.ok(isUnsplitComponents(r.components));
  assert.match(r.components[0].label, /unsplit — exact from document/);
  assert.equal(componentsTotal(r.components), 12);
});

test("B2 core: split disagreeing with combined falls back unsplit", () => {
  const r = documentTaxComponents(
    [
      { code: "GST", amount: 5 },
      { code: "PST", amount: 7 },
    ],
    { subtotal: 100, combined: 13 }
  );
  assert.equal(r.hst, 13, "combined figure the total was built from wins");
  assert.equal(r.split, false);
  assert.equal(r.mismatch, true);
  assert.ok(isUnsplitComponents(r.components));
  // Agreeing combined + split keeps the split.
  const ok = documentTaxComponents(
    [
      { code: "GST", amount: 5 },
      { code: "PST", amount: 7 },
    ],
    { subtotal: 100, combined: 12 }
  );
  assert.equal(ok.split, true);
  assert.equal(ok.mismatch, false);
});

test("B2 core: single-tax, zero, negative and duplicate parts", () => {
  const gstOnly = documentTaxComponents([{ code: "GST", amount: 5 }], { subtotal: 100 });
  assert.deepEqual(amounts(gstOnly.components), { GST: 5 });
  const pstOnly = documentTaxComponents([{ code: "PST", amount: 7 }], { subtotal: 100 });
  assert.equal(pstOnly.components[0].recoverable, false, "PST-only is never an ITC");
  assert.deepEqual(documentTaxComponents([], {}), {
    hst: 0,
    components: [],
    split: false,
    mismatch: false,
  });
  const neg = documentTaxComponents(
    [
      { code: "GST", amount: -5 },
      { code: "PST", amount: Number.NaN },
    ],
    { combined: 0 }
  );
  assert.equal(neg.hst, 0);
  assert.deepEqual(neg.components, []);
  const dup = documentTaxComponents(
    [
      { code: "GST", amount: 3 },
      { code: "GST", amount: 2 },
    ],
    { subtotal: 100 }
  );
  assert.deepEqual(amounts(dup.components), { GST: 5 }, "duplicate codes merge");
});

test("B2 core: rate derivation — SK PST, NS HST, unknown rate unlabelled", () => {
  const sk = documentTaxComponents(
    [
      { code: "GST", amount: 5 },
      { code: "PST", amount: 6 },
    ],
    { subtotal: 100 }
  );
  const pst = sk.components.find((c) => c.code === "PST");
  assert.deepEqual([pst.rate, pst.authority], [0.06, "SK"]);
  const ns = documentTaxComponents([{ code: "HST", amount: 14 }], { subtotal: 100 });
  assert.equal(ns.components[0].rate, 0.14);
  // No subtotal, PST rate unknowable (6 vs 7): amount exact, no
  // invented rate in the label.
  const unknown = documentTaxComponents([{ code: "PST", amount: 7 }], {});
  assert.equal(unknown.components[0].rate, 0);
  assert.equal(componentsLabel(unknown.components, (n) => `$${n.toFixed(2)}`), "PST $7.00");
  assert.equal(
    componentsLabel(sk.components, (n) => `$${n.toFixed(2)}`),
    "GST 5% $5.00 · PST 6% $6.00"
  );
});

/* ---- spreadsheet column detection ---- */

test("B2 import: header roles for per-tax and combined columns", () => {
  const cases = {
    GST: "gst",
    "GST (5%)": "gst",
    "GST Amount": "gst",
    TPS: "gst",
    HST: "hst",
    "HST Paid": "hst",
    PST: "pst",
    "PST (7%)": "pst",
    RST: "rst",
    QST: "qst",
    TVQ: "qst",
    Tax: "tax",
    "Sales Tax": "tax",
    "Total Tax": "tax",
    "GST/HST": "tax",
    "GST+PST": "tax",
    "GST Number": "ignore",
    "PST Reg. No.": "ignore",
    "GST Rate": "ignore",
    "Taxable Amount": "subtotal",
    Subtotal: "subtotal",
    Total: "total",
  };
  for (const [header, role] of Object.entries(cases)) {
    assert.equal(detectColumnRole(header), role, header);
  }
  const cols = detectColumns(["Vendor", "Date", "Subtotal", "GST", "PST", "GST", "Total"]);
  assert.deepEqual(
    cols.map((c) => c.role),
    ["party", "date", "subtotal", "gst", "pst", "ignore", "total"],
    "first GST column wins, duplicate ignored"
  );
});

const grid = (headers, rows, kind = "bill") =>
  gridToCandidates(headers, rows, detectColumns(headers), kind);

test("B2 import: BC bill row carries GST+PST split, selected clean", () => {
  const [c] = grid(
    ["Vendor", "Date", "Subtotal", "GST", "PST", "Total"],
    [["Acme BC", "2026-12-01", 100, 5, 7, 112]]
  );
  assert.equal(c.hst, 12);
  assert.deepEqual(amounts(c.taxComponents), { GST: 5, PST: 7 });
  assert.equal(componentsTotal(c.taxComponents), c.hst);
  assert.deepEqual(c.flags, []);
  assert.equal(c.selected, true);
});

test("B2 import: QC invoice row GST+QST; combined row unsplit", () => {
  const [qc] = grid(
    ["Customer", "Date", "Subtotal", "GST (5%)", "QST (9.975%)", "Total"],
    [["Client QC", "2026-12-01", 100, 5, 9.98, 114.98]],
    "invoice"
  );
  assert.equal(qc.hst, 14.98);
  assert.deepEqual(amounts(qc.taxComponents), { GST: 5, QST: 9.98 });
  assert.equal(qc.taxComponents.find((x) => x.code === "QST").rate, 0.09975);

  const [combined] = grid(
    ["Vendor", "Date", "Subtotal", "Tax", "Total"],
    [["Ontario Co", "2026-12-01", 100, 13, 113]]
  );
  assert.equal(combined.hst, 13);
  assert.ok(isUnsplitComponents(combined.taxComponents), "combined stays unsplit");
});

test("B2 import: split vs combined mismatch flagged, combined kept", () => {
  const [c] = grid(
    ["Vendor", "Date", "Subtotal", "GST", "PST", "Total Tax", "Total"],
    [["Bad Co", "2026-12-01", 100, 5, 7, 13, 113]]
  );
  assert.equal(c.hst, 13);
  assert.ok(isUnsplitComponents(c.taxComponents));
  assert.ok(c.flags.some((f) => /Per-tax columns add to \$12\.00/.test(f)));
  assert.equal(c.selected, false, "mismatched row starts unticked for review");
});

test("B2 import: zero tax, derived subtotal, total mismatch", () => {
  const [zero] = grid(
    ["Vendor", "Date", "Subtotal", "GST", "PST", "Total"],
    [["Zero Co", "2026-12-01", 100, 0, 0, 100]]
  );
  assert.equal(zero.hst, 0);
  assert.equal(zero.taxComponents, undefined);
  assert.ok(zero.flags.some((f) => /No tax shown/.test(f)));

  const [derived] = grid(
    ["Vendor", "Date", "GST", "PST", "Total"],
    [["NoSub Co", "2026-12-01", 5, 7, 112]]
  );
  assert.equal(derived.subtotal, 100);
  assert.deepEqual(amounts(derived.taxComponents), { GST: 5, PST: 7 });
  assert.ok(derived.flags.some((f) => /Subtotal worked out/.test(f)));

  const [mismatch] = grid(
    ["Vendor", "Date", "Subtotal", "GST", "PST", "Total"],
    [["Off Co", "2026-12-01", 100, 5, 7, 115]]
  );
  assert.ok(mismatch.flags.some((f) => /Subtotal \+ tax \(\$112\.00\) doesn't match total/.test(f)));
});

/* ---- OCR / document text ---- */

const doc = (lines) => parseInvoiceText(lines.join("\n"));

test("B2 OCR: BC receipt GST/PST lines split exactly", () => {
  const d = doc([
    "Acme BC Supplies",
    "Invoice #B-101",
    "Date: 2026-12-01",
    "Widgets 100.00",
    "Subtotal 100.00",
    "GST 5% 5.00",
    "PST 7% 7.00",
    "Total 112.00",
  ]);
  assert.equal(d.hst.value, 12);
  assert.deepEqual(amounts(d.taxComponents), { GST: 5, PST: 7 });
  assert.equal(d.total.value, 112);
});

test("B2 OCR: Quebec TPS/TVQ lines split; rate never read as amount", () => {
  const d = doc([
    "Boutique QC",
    "2026-12-02",
    "Services 100.00",
    "Subtotal 100.00",
    "TPS 5% 5.00",
    "TVQ 9.975% 9.98",
    "Total 114.98",
  ]);
  assert.equal(d.hst.value, 14.98);
  assert.deepEqual(amounts(d.taxComponents), { GST: 5, QST: 9.98 });
  assert.equal(d.taxComponents.find((c) => c.code === "QST").rate, 0.09975);
});

test("B2 OCR: combined-only, same-line pair, bracketed combined", () => {
  const combined = doc([
    "Ontario Shop",
    "2026-12-03",
    "Goods 100.00",
    "Subtotal 100.00",
    "Tax 13.00",
    "Total 113.00",
  ]);
  assert.equal(combined.hst.value, 13);
  assert.ok(isUnsplitComponents(combined.taxComponents));

  const sameLine = doc([
    "Same Line Co",
    "2026-12-06",
    "Goods 200.00",
    "Subtotal 200.00",
    "GST 10.00 PST 14.00",
    "Total 224.00",
  ]);
  assert.deepEqual(amounts(sameLine.taxComponents), { GST: 10, PST: 14 });

  const bracketed = doc([
    "Bracket Co",
    "2026-12-07",
    "Goods 100.00",
    "Subtotal 100.00",
    "Tax (GST 5% + PST 7%) 12.00",
    "Total 112.00",
  ]);
  assert.equal(bracketed.hst.value, 12);
  assert.ok(
    isUnsplitComponents(bracketed.taxComponents),
    "one bracketed combined amount is not a per-tax split"
  );
});

test("B2 OCR: mismatch, registration line, total-tax line, no tax", () => {
  const mismatch = doc([
    "Mismatch Co",
    "2026-12-04",
    "Goods 100.00",
    "Subtotal 100.00",
    "GST 5.00",
    "PST 7.00",
    "Total tax 13.00",
    "Total 113.00",
  ]);
  assert.equal(mismatch.hst.value, 13);
  assert.ok(isUnsplitComponents(mismatch.taxComponents));
  assert.equal(mismatch.hst.confidence, "low");
  assert.match(mismatch.hst.note, /don't add up/);
  assert.equal(mismatch.total.value, 113, "Total tax is not the grand total");

  const reg = doc([
    "Reg Co",
    "GST/HST Reg. No. 123456789RT0001",
    "2026-12-05",
    "Goods 100.00",
    "Subtotal 100.00",
    "HST 13% 13.00",
    "Total 113.00",
  ]);
  assert.deepEqual(amounts(reg.taxComponents), { HST: 13 });

  const noTax = doc(["Plain Co", "2026-12-08", "Goods 50.00", "Total 50.00"]);
  assert.equal(noTax.hst.value, 0);
  assert.equal(noTax.taxComponents, undefined);
});

test("B2 document candidate: PDF/Word bill carries the split", () => {
  const [c] = documentTextToCandidates(
    [
      "Acme BC Supplies",
      "Invoice #B-202",
      "Date: 2026-12-01",
      "Widgets 100.00",
      "Subtotal 100.00",
      "GST 5.00",
      "PST 7.00",
      "Total 112.00",
    ].join("\n")
  );
  assert.equal(c.kind, "bill");
  assert.equal(c.hst, 12);
  assert.deepEqual(amounts(c.taxComponents), { GST: 5, PST: 7 });
});

/* ---- posting + sidecar round-trip of an imported split ---- */

function emptyBooks() {
  return {
    details: {}, customers: [], vendors: [], products: [], accounts: [],
    employees: [], invoices: [], bills: [], expenses: [], transactions: [],
    payRuns: [], ledger: [],
  };
}

test("B2 posting: imported BC bill — GST ITC only, PST in cost, balanced", () => {
  const [c] = grid(
    ["Vendor", "Date", "Subtotal", "GST", "PST", "Total"],
    [["Acme BC", "2026-12-01", 100, 5, 7, 112]]
  );
  const d = emptyBooks();
  const base = { date: c.date, description: "Bill BILL-1 — Acme BC", ref: "BILL-1" };
  const tax = purchaseTaxLines(d, base, c.taxComponents, c.hst);
  assert.equal(tax.recoverable, 5);
  assert.equal(tax.nonRecoverable, 7);
  assert.equal(tax.lines.length, 1);
  assert.match(tax.lines[0].account, /GST\/HST Receivable \(ITC\)/);
  const journal = [
    { account: "5200 Office Expenses", debit: round2(c.subtotal + tax.nonRecoverable), credit: 0 },
    ...tax.lines,
    { account: "2000 Accounts Payable", debit: 0, credit: c.total },
  ];
  assert.equal(round2(journal.reduce((s, l) => s + l.debit - l.credit, 0)), 0);
});

test("B2 posting: imported QC invoice credits GST + QST payables", () => {
  const [c] = grid(
    ["Customer", "Date", "Subtotal", "GST", "QST", "Total"],
    [["Client QC", "2026-12-01", 100, 5, 9.98, 114.98]],
    "invoice"
  );
  const d = emptyBooks();
  const base = { date: c.date, description: "Invoice INV-1 — Client QC", ref: "INV-1" };
  const lines = invoiceTaxLines(d, base, c.taxComponents, c.hst);
  assert.deepEqual(
    lines.map((l) => [l.account.replace(/^\d+ /, ""), l.credit]),
    [
      ["GST/HST Payable", 5],
      ["QST Payable", 9.98],
    ]
  );
});

test("B2 sidecar: imported split packs and reloads unchanged (no migration)", () => {
  const [c] = grid(
    ["Vendor", "Date", "Subtotal", "GST", "PST", "Total"],
    [["Acme BC", "2026-12-01", 100, 5, 7, 112]]
  );
  const books = emptyBooks();
  books.details = { province: "Ontario" };
  books.bills = [
    {
      id: "bil1", number: "BILL-1", vendorId: "v1", date: c.date, dueDate: c.date,
      description: "Acme BC — bill", subtotal: c.subtotal, hst: c.hst, total: c.total,
      status: "Unpaid", expenseAccount: "5200 Office Expenses", attachments: [],
      source: "Imported from bills.csv", taxMode: "on-hst",
      taxLabel: "GST 5% + PST 7%", taxRate: 0.13, taxComponents: c.taxComponents,
    },
  ];
  const packed = packedDetails(books);
  assert.deepEqual(amounts(packed.billExtras.bil1.taxComponents), { GST: 5, PST: 7 });
  const loaded = normalizeAppData({
    ...books,
    bills: [{ ...books.bills[0], taxComponents: undefined }],
    details: { province: "Ontario", billExtras: packed.billExtras },
  });
  assert.ok(isSplitComponents(loaded.bills[0].taxComponents));
  assert.deepEqual(amounts(loaded.bills[0].taxComponents), { GST: 5, PST: 7 });
  assert.equal(componentsTotal(loaded.bills[0].taxComponents), loaded.bills[0].hst);
});

/* ---- wiring: review + forms preserve the split ---- */

test("B2 wiring: import apply, OCR review and forms carry components", () => {
  assert.match(pageSrc, /exactTaxComponents\(c\.taxComponents, hst, \{ legacy: false \}\)/);
  assert.match(pageSrc, /taxComponents: exactComponents/);
  assert.match(pageSrc, /storedExactComponents\(initial\.taxComponents\)/);
  assert.match(pageSrc, /apply\.taxComponents && apply\.taxComponents\.length > 0/);
  assert.match(pageSrc, /Separate GST\/PST\/QST columns/);
  assert.match(pageSrc, /option value="gst">GST amount/);
  assert.match(pageSrc, /option value="qst">QST amount/);
});
