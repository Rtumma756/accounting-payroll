import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isPaymentLine, paymentRefFor, reverseRefLines } from "../lib/ledger.ts";
import { billTotals, expenseFormSplit, expenseSplit, ocrHstDefaults } from "../lib/tax.ts";
import {
  applyMappingProfile,
  detectRecurring,
  mappingProfileEntries,
  suggestCategory,
} from "../lib/automation.ts";
import { CPP_MAX, EI_MAX, refreshPayRun, remittanceDueDate, seedCompany, stubForGross } from "../lib/seed.ts";
import { isoLocalDate, round2 } from "../lib/types.ts";

const pageSrc = readFileSync(new URL("../app/app/page.tsx", import.meta.url), "utf8");

let seq = 0;
const line = (account, debit, credit, ref, description = "") => ({
  id: `le-${++seq}`, date: "2026-12-01", description, account, debit, credit, ref,
});
const net = (ledger, account) =>
  round2(ledger.filter((l) => l.account === account).reduce((s, l) => s + l.debit - l.credit, 0));
const BANK = "1000 Cash — Bank";
const AR = "1100 Accounts Receivable";
const REV = "4000 Consulting Revenue";
const HST = "2100 HST Payable";

function postInvoice(ledger, total, subtotal, hst) {
  ledger.push(
    line(AR, total, 0, "INV-1", "Invoice INV-1 — Client"),
    line(REV, 0, subtotal, "INV-1", "Invoice INV-1 — Client"),
    line(HST, 0, hst, "INV-1", "Invoice INV-1 — Client")
  );
}
function editInvoice(ledger, total, subtotal, hst) {
  ledger.push(
    ...reverseRefLines(ledger, "INV-1", "2026-12-02", "edit invoice INV-1", () => `le-${++seq}`, isPaymentLine)
  );
  postInvoice(ledger, total, subtotal, hst);
}

/* ---- D1: edit after partial payment must not erase the payment ---- */

test("D1: payment has its own ref; editing after a partial payment keeps the cash", () => {
  assert.equal(paymentRefFor("INV-1"), "INV-1-PAY");
  assert.ok(isPaymentLine({ description: "Payment received — INV-1" }));
  assert.ok(isPaymentLine({ description: "Bill paid — BILL-1" }));
  assert.ok(!isPaymentLine({ description: "Invoice INV-1 — Client" }));

  const ledger = [];
  postInvoice(ledger, 1130, 1000, 130);
  // Partial payment $500 under its OWN ref.
  ledger.push(
    line(BANK, 500, 0, paymentRefFor("INV-1"), "Payment received — INV-1"),
    line(AR, 0, 500, paymentRefFor("INV-1"), "Payment received — INV-1")
  );
  // Edit the invoice up to $2,260: bank keeps the $500, AR is the
  // new total less what was already paid.
  editInvoice(ledger, 2260, 2000, 260);
  assert.equal(net(ledger, BANK), 500);
  assert.equal(net(ledger, AR), 1760);
  assert.equal(net(ledger, REV), -2000);
  assert.equal(net(ledger, HST), -260);
  // Edit again, back down (still above the $500 paid): still intact.
  editInvoice(ledger, 1130, 1000, 130);
  assert.equal(net(ledger, BANK), 500);
  assert.equal(net(ledger, AR), 630);
  assert.equal(round2(ledger.reduce((s, l) => s + l.debit - l.credit, 0)), 0);
});

test("D1: legacy same-ref partial payment survives an edit (excluded from reversal)", () => {
  const ledger = [];
  postInvoice(ledger, 1130, 1000, 130);
  // Pre-fix books: payment legs under the invoice number itself.
  ledger.push(
    line(BANK, 500, 0, "INV-1", "Payment received — INV-1"),
    line(AR, 0, 500, "INV-1", "Payment received — INV-1")
  );
  editInvoice(ledger, 2260, 2000, 260);
  assert.equal(net(ledger, BANK), 500);
  assert.equal(net(ledger, AR), 1760);
  assert.equal(net(ledger, REV), -2000);
});

test("D1: delete after partial payment reverses document AND payment to zero", () => {
  for (const payRef of [paymentRefFor("INV-1"), "INV-1"]) {
    const ledger = [];
    postInvoice(ledger, 1130, 1000, 130);
    ledger.push(
      line(BANK, 500, 0, payRef, "Payment received — INV-1"),
      line(AR, 0, 500, payRef, "Payment received — INV-1")
    );
    editInvoice(ledger, 2260, 2000, 260);
    // Delete = reverseDocument: document ref (no exclusion) + payment ref.
    ledger.push(...reverseRefLines(ledger, "INV-1", "2026-12-03", "delete invoice INV-1", () => `le-${++seq}`));
    ledger.push(...reverseRefLines(ledger, paymentRefFor("INV-1"), "2026-12-03", "delete invoice INV-1", () => `le-${++seq}`));
    for (const acct of [BANK, AR, REV, HST]) assert.equal(net(ledger, acct), 0, `${payRef} ${acct}`);
  }
});

test("D1: edit-below-amountPaid guard is wired in form and save handler; seed payments use -PAY refs", () => {
  assert.match(pageSrc, /already has \$\{fmt\(old\.amountPaid/);
  assert.match(pageSrc, /Already paid \$\{fmt\(initial\?\.amountPaid/);
  assert.match(pageSrc, /reverseDocument\(d2, inv\.number/);
  assert.match(pageSrc, /reverseDocument\(d2, b\.number/);
  const demo = seedCompany();
  const pays = demo.ledger.filter((l) => /^Payment received|^Bill paid/.test(l.description));
  assert.ok(pays.length > 0);
  assert.ok(pays.every((l) => l.ref.endsWith("-PAY")), JSON.stringify(pays.map((l) => l.ref)));
});

/* ---- D2: guest payroll gate on Quick draft / advance / delete ---- */

test("D2: Quick draft, advance, delete and guided approve are all guest-gated", () => {
  // Quick draft + advance + delete + guided onApprove call sites.
  assert.ok((pageSrc.match(/if \(guardGuestPayroll\(\)\) return;/g) || []).length >= 4);
  assert.match(pageSrc, /disabled=\{data\.employees\.length === 0 \|\| payrollGuestBlocked\}/);
  assert.ok((pageSrc.match(/disabled=\{payrollGuestBlocked\}/g) || []).length >= 2);
});

/* ---- D3: province ITC, exact ITC preserved, OCR HST ---- */

test("D3: bill/expense ITC uses the province rate, not hardcoded 13%", () => {
  assert.deepEqual(billTotals(1000, true, null, 0.05), { subtotal: 1000, hst: 50, total: 1050 }); // Alberta GST
  assert.deepEqual(billTotals(1000, true, null, 0.15), { subtotal: 1000, hst: 150, total: 1150 }); // Atlantic HST
  assert.deepEqual(expenseSplit(105, true, 0.05), { amount: 105, net: 100, hst: 5 });
  assert.deepEqual(expenseSplit(112, true, 0.12), { amount: 112, net: 100, hst: 12 });
  assert.deepEqual(expenseSplit(113, true), { amount: 113, net: 100, hst: 13 }); // Ontario default unchanged
});

test("D3: exact ITC is preserved on edit/OCR until amount or tick changes", () => {
  // Stored/OCR exact ITC $5 on a $113 expense: kept, not rewritten to $13.
  assert.deepEqual(expenseFormSplit(113, true, 5, 0.13), { amount: 113, net: 108, hst: 5 });
  // No exact amount: province rate governs.
  assert.deepEqual(expenseFormSplit(105, true, null, 0.05), { amount: 105, net: 100, hst: 5 });
  // Unticked: no ITC even with an exact amount on file.
  assert.deepEqual(expenseFormSplit(113, false, 5, 0.13), { amount: 113, net: 113, hst: 0 });
  // OCR defaults at the province rate: 5% GST is the normal path in Alberta.
  assert.deepEqual(ocrHstDefaults(5, 100, 0.05), { applies: true, override: null, linesTaxable: true });
  assert.deepEqual(ocrHstDefaults(13, 100, 0.05), { applies: true, override: 13, linesTaxable: true });
  // Wiring: bill/expense forms split by mode components (Option B);
  // OCR review still totals at the combined province rate, and OCR
  // expense tax splits when it matches the mode, else stays exact.
  assert.match(pageSrc, /billTaxComponents\(sub, hstApplies, hstOverride, taxMode, \{ provincialTaxable, federalTaxable \}\)/);
  assert.match(pageSrc, /expenseComponentSplit\(amt, hstIncluded, exactHst, taxMode, \{ provincialTaxable, federalTaxable \}\)/);
  // Exact to the cent (no ±$0.01 tolerance): a receipt tax 1¢ off
  // the mode split stays unsplit-exact via storedHstOverride.
  assert.match(pageSrc, /storedHstOverride\(apply\.hst, expenseComponentSplit\(apply\.total, true, null, taxMode, \{ provincialTaxable, federalTaxable \}\)\.hst\)/);
  assert.match(pageSrc, /expenseFormSplit\(parseFloat\(subtotalStr\) \|\| 0, hstApplies, hstOverride, taxRate\)/);
});

/* ---- D4: suggestCategory is kind-aware ---- */

const chart = [
  { id: "a1", code: "4000", name: "Consulting Revenue", type: "Income" },
  { id: "a2", code: "4100", name: "Other Income", type: "Income" },
  { id: "a3", code: "5300", name: "Software & Subscriptions", type: "Expense" },
  { id: "a4", code: "5400", name: "Travel & Meals", type: "Expense" },
];

test("D4: income lines never get expense categories/accounts (and vice versa)", () => {
  const learned = [{ id: "lr1", payee: "rogers", account: "5300 Software & Subscriptions", category: "Telecom", hits: 3, lastUsed: "2026-12-01" }];
  const vendors = [{ id: "v1", name: "Rogers", email: "", phone: "", category: "Telecom", defaultAccount: "5300 Software & Subscriptions" }];
  // Money IN from Rogers (refund): not Telecom, not the expense account.
  const inc = suggestCategory("ROGERS REFUND", "income", chart, learned, vendors);
  assert.notEqual(inc.account, "5300 Software & Subscriptions");
  assert.ok(chart.some((a) => a.type === "Income" && `${a.code} ${a.name}` === inc.account), inc.account);
  assert.notEqual(inc.category, "Telecom");
  // Money OUT to Rogers: learned expense account still wins.
  const exp = suggestCategory("ROGERS BILL", "expense", chart, learned, vendors);
  assert.equal(exp.account, "5300 Software & Subscriptions");
  assert.equal(exp.source, "learned");
  // Keyword rules respect kind too.
  assert.equal(suggestCategory("TIM HORTONS", "income", chart).category, "Income");
  assert.equal(suggestCategory("TIM HORTONS", "expense", chart).category, "Meals");
  assert.equal(suggestCategory("Client payment — sales", "income", chart).category, "Sales");
});

/* ---- D5: bank mapping duplicate headers ---- */

test("D5: duplicate headers map by occurrence (two Amount columns)", () => {
  const columns = [
    { index: 0, header: "Date", role: "date" },
    { index: 1, header: "Description", role: "description" },
    { index: 2, header: "Amount", role: "debit" },
    { index: 3, header: "Amount", role: "credit" },
  ];
  const entries = mappingProfileEntries(columns);
  assert.deepEqual(entries.map((e) => e.occurrence), [0, 0, 0, 1]);
  const fresh = columns.map((c) => ({ ...c, role: "ignore" }));
  const applied = applyMappingProfile(fresh, { id: "p1", name: "Bank", mapping: entries });
  assert.deepEqual(applied.map((c) => c.role), ["date", "description", "debit", "credit"]);
  // Legacy profile (no occurrence field) derives it from entry order.
  const legacy = { id: "p2", name: "Old", mapping: entries.map(({ header, role }) => ({ header, role })) };
  assert.deepEqual(
    applyMappingProfile(fresh, legacy).map((c) => c.role),
    ["date", "description", "debit", "credit"]
  );
  // Reversed duplicate order in the file maps to the reversed columns.
  const swapped = applyMappingProfile(
    [
      { index: 0, header: "Amount", role: "ignore" },
      { index: 1, header: "Amount", role: "ignore" },
    ],
    { id: "p3", name: "X", mapping: [
      { header: "Amount", role: "credit", occurrence: 0 },
      { header: "Amount", role: "debit", occurrence: 1 },
    ] }
  );
  assert.deepEqual(swapped.map((c) => c.role), ["credit", "debit"]);
});

/* ---- D6: guest clear await, duplicate stub caps, TZ dates, zero-tax checkbox ---- */

test("D6: duplicate stubs in one run share the CPP/EI annual caps", () => {
  const emp = { id: "e1", name: "Dup Dana", email: "", role: "", type: "salary", salary: 20000, hourlyRate: 0, hours: 0 };
  const stub = stubForGross(emp, 20000, {}, {});
  const run = { id: "r1", period: "Dec", date: "2026-12-15", status: "Draft", stubs: [stub, { ...stub }], gross: 40000, net: 0 };
  const r = refreshPayRun(run, [emp], [run]);
  const cppTotal = round2(r.stubs.reduce((s, x) => s + x.cpp, 0));
  const eiTotal = round2(r.stubs.reduce((s, x) => s + x.ei, 0));
  assert.ok(cppTotal <= CPP_MAX + 0.005, `cpp ${cppTotal} over cap ${CPP_MAX}`);
  assert.ok(eiTotal <= EI_MAX + 0.005, `ei ${eiTotal} over cap ${EI_MAX}`);
  assert.equal(r.breaches.length, 0);
  // Deleted-employee duplicate stubs are cap-trimmed as a pair too.
  const r2 = refreshPayRun(run, [], [run]);
  assert.ok(round2(r2.stubs.reduce((s, x) => s + x.cpp, 0)) <= CPP_MAX + 0.005);
  assert.ok(round2(r2.stubs.reduce((s, x) => s + x.ei, 0)) <= EI_MAX + 0.005);
});

test("D6: date-only values are timezone-safe", () => {
  assert.equal(remittanceDueDate("2026-12-15"), "2027-01-15");
  assert.equal(remittanceDueDate("2026-01-31"), "2026-02-15");
  assert.equal(isoLocalDate(new Date(2026, 0, 15)), "2026-01-15");
  const rec = detectRecurring([
    { date: "2026-10-01", description: "Rent payment", amount: 1000, kind: "expense", account: "5100 Rent", category: "Rent" },
    { date: "2026-10-31", description: "Rent payment", amount: 1000, kind: "expense", account: "5100 Rent", category: "Rent" },
    { date: "2026-11-30", description: "Rent payment", amount: 1000, kind: "expense", account: "5100 Rent", category: "Rent" },
  ]);
  assert.equal(rec.length, 1);
  assert.equal(rec[0].nextDate, "2026-12-30");
});

test("D6: guest clear awaits the IndexedDB delete; zero-rated line checkbox reads unchecked", () => {
  assert.match(pageSrc, /await wipe;/);
  assert.doesNotMatch(pageSrc, /void idbDeleteGuest/);
  assert.match(pageSrc, /checked=\{l\.taxable !== false && \(l\.tax \?\? "taxable"\) === "taxable"\}/);
});
