import { test } from "node:test";
import assert from "node:assert/strict";
import { reverseRefLines } from "../lib/ledger.ts";
import { fetchAllPages } from "../lib/pagination.ts";
import {
  calcDeductions,
  employerShare,
  grossFor,
  seedCompany,
  stubForAdjusted,
  TARGET_CASH,
  TARGET_PAYROLL_GROSS,
  TARGET_PAYROLL_NET,
} from "../lib/seed.ts";
import { HST_RATE, round2 } from "../lib/types.ts";

let seq = 0;
const line = (account, debit, credit, ref) => ({
  id: `le-${++seq}`, date: "2026-12-01", description: "", account, debit, credit, ref,
});
const postInvoice = (ledger, total) => {
  const hst = round2(total - total / (1 + HST_RATE));
  ledger.push(
    line("1100 Accounts Receivable", total, 0, "INV-1"),
    line("4000 Consulting Revenue", 0, round2(total - hst), "INV-1"),
    line("2100 HST Payable", 0, hst, "INV-1")
  );
};
const editInvoice = (ledger, total) => {
  ledger.push(...reverseRefLines(ledger, "INV-1", "2026-12-02", "edit invoice INV-1", () => `le-${++seq}`));
  postInvoice(ledger, total);
};
const net = (ledger, account) =>
  round2(ledger.filter((l) => l.account === account).reduce((s, l) => s + l.debit - l.credit, 0));

test("ledger: editing an invoice twice does not double-reverse (100 -> 120 -> 130)", () => {
  const ledger = [];
  postInvoice(ledger, 100);
  editInvoice(ledger, 120);
  assert.equal(net(ledger, "1100 Accounts Receivable"), 120);
  editInvoice(ledger, 130);
  // The bug left net AR at 30 here.
  assert.equal(net(ledger, "1100 Accounts Receivable"), 130);
  const hst = round2(130 - 130 / (1 + HST_RATE));
  assert.equal(net(ledger, "2100 HST Payable"), -hst);
  assert.equal(net(ledger, "4000 Consulting Revenue"), -round2(130 - hst));
  // Whole ledger still balances.
  assert.equal(round2(ledger.reduce((s, l) => s + l.debit - l.credit, 0)), 0);
});

test("ledger: delete after edits zeroes the ref; reversing again is a no-op", () => {
  const ledger = [];
  postInvoice(ledger, 100);
  editInvoice(ledger, 120);
  ledger.push(...reverseRefLines(ledger, "INV-1", "2026-12-03", "delete invoice INV-1", () => `le-${++seq}`));
  assert.equal(net(ledger, "1100 Accounts Receivable"), 0);
  const again = reverseRefLines(ledger, "INV-1", "2026-12-04", "delete again", () => `le-${++seq}`);
  assert.equal(again.length, 0);
});

test("pagination: collects every page past the 1000-row cap", async () => {
  const total = 2500;
  const rows = await fetchAllPages("ledger_entries", async (from, to) => ({
    data: Array.from({ length: Math.max(0, Math.min(to, total - 1) - from + 1) }, (_, i) => from + i),
    error: null,
    count: total,
  }));
  assert.equal(rows.length, total);
  assert.equal(rows[total - 1], total - 1);
});

test("pagination: refuses an incomplete copy (count mismatch) and surfaces errors", async () => {
  await assert.rejects(
    fetchAllPages("invoices", async () => ({ data: [1, 2], error: null, count: 5000 })),
    /refusing an incomplete copy/
  );
  await assert.rejects(
    fetchAllPages("invoices", async () => ({ data: null, error: { message: "boom" }, count: null })),
    /Could not load invoices: boom/
  );
  const empty = await fetchAllPages("invoices", async () => ({ data: [], error: null, count: 0 }));
  assert.deepEqual(empty, []);
});

test("seed: HST identity — ledger HST payable/ITC equal invoice/bill HST", () => {
  const d = seedCompany();
  const invHst = round2(d.invoices.reduce((s, i) => s + i.hst, 0));
  const billHst = round2(d.bills.reduce((s, b) => s + b.hst, 0));
  assert.equal(-net(d.ledger, "2100 HST Payable"), invHst);
  assert.equal(net(d.ledger, "1200 HST Receivable (ITC)"), billHst);
  for (const i of d.invoices) {
    assert.equal(i.hst, round2(i.subtotal * HST_RATE));
    assert.equal(i.total, round2(i.subtotal + i.hst));
  }
  // Ledger balanced, cash/payroll targets intact.
  assert.equal(round2(d.ledger.reduce((s, l) => s + l.debit - l.credit, 0)), 0);
  assert.equal(net(d.ledger, "1000 Cash — Bank"), TARGET_CASH);
  const nov = d.payRuns.find((r) => r.id === "pr-nov");
  assert.equal(nov.gross, TARGET_PAYROLL_GROSS);
  assert.equal(nov.net, TARGET_PAYROLL_NET);
});

test("seed: employer CPP/EI share is posted to payables and expensed", () => {
  const d = seedCompany();
  const nov = d.payRuns.find((r) => r.id === "pr-nov");
  const empCpp = round2(nov.stubs.reduce((s, x) => s + x.cpp + (x.cpp2 ?? 0), 0));
  const empEi = round2(nov.stubs.reduce((s, x) => s + x.ei, 0));
  const erCpp = round2(nov.stubs.reduce((s, x) => s + (x.employerCpp ?? 0), 0));
  const erEi = round2(nov.stubs.reduce((s, x) => s + (x.employerEi ?? 0), 0));
  assert.ok(erCpp > 0 && erEi > 0);
  assert.equal(-net(d.ledger, "2200 CPP Payable"), round2(empCpp + erCpp));
  assert.equal(-net(d.ledger, "2300 EI Payable"), round2(empEi + erEi));
  assert.equal(net(d.ledger, "5150 Employer Payroll Costs"), round2(erCpp + erEi));
});

test("payroll constants: CPP/EI caps and employer share (2026 T4032-ON)", () => {
  const high = calcDeductions(20000, "salary"); // $240k/yr — above every cap
  assert.equal(high.cpp, round2(4230.45 / 12));
  assert.equal(high.cpp2, round2(416 / 12));
  assert.equal(high.ei, round2(1123.07 / 12));
  const share = employerShare({ cpp: 100, cpp2: 10, ei: 50 });
  assert.deepEqual(share, { employerCpp: 110, employerEi: 70 });
  assert.deepEqual(calcDeductions(5000, "contractor"), { cpp: 0, cpp2: 0, ei: 0, fedTax: 0, provTax: 0 });
});

test("payroll floors: negative gross/hours/bonus never create negative deductions or net", () => {
  assert.deepEqual(calcDeductions(-1000, "salary"), { cpp: 0, cpp2: 0, ei: 0, fedTax: 0, provTax: 0 });
  assert.deepEqual(calcDeductions(0, "salary"), { cpp: 0, cpp2: 0, ei: 0, fedTax: 0, provTax: 0 });
  const emp = { id: "e", name: "E", email: "", role: "", type: "hourly", salary: 0, hourlyRate: 25, hours: 160 };
  assert.equal(grossFor({ ...emp, hours: -10 }), 0);
  const stub = stubForAdjusted(emp, { hours: -5, bonus: -99999 });
  assert.equal(stub.gross, 0);
  assert.equal(stub.net, 0);
  assert.equal(stub.ei, 0);
  const salaried = stubForAdjusted({ ...emp, type: "salary", salary: 1000 }, { bonus: -5000 });
  assert.equal(salaried.gross, 0);
  assert.equal(salaried.net, 0);
});
