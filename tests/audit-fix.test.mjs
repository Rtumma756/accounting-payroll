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
  DEMO_OPENING_CASH,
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

test("seed: tax identity — ledger GST/HST payable/ITC equal invoice/bill tax", () => {
  const d = seedCompany();
  const invHst = round2(d.invoices.reduce((s, i) => s + i.hst, 0));
  const billHst = round2(d.bills.reduce((s, b) => s + b.hst, 0));
  assert.equal(-net(d.ledger, "2100 GST/HST Payable"), invHst);
  assert.equal(net(d.ledger, "1200 GST/HST Receivable (ITC)"), billHst);
  for (const i of d.invoices) {
    assert.equal(i.hst, round2(i.subtotal * HST_RATE));
    assert.equal(i.total, round2(i.subtotal + i.hst));
  }
  // Ledger balanced. Honest seed: fixed opening cash, payroll net is
  // whatever plain calcDeductions derives to (no $2,048.42 tax top-up
  // forcing net to $19,000, no cash plug forcing $80,000).
  assert.equal(round2(d.ledger.reduce((s, l) => s + l.debit - l.credit, 0)), 0);
  const nov = d.payRuns.find((r) => r.id === "pr-nov");
  assert.equal(nov.gross, 26000); // sum of the demo salaries/hours
  assert.equal(nov.net, 21093.57);
  assert.notEqual(nov.net, 19000);
  for (const stub of nov.stubs) {
    const emp = d.employees.find((e) => e.id === stub.employeeId);
    assert.deepEqual(
      { cpp: stub.cpp, cpp2: stub.cpp2, ei: stub.ei, fedTax: stub.fedTax, provTax: stub.provTax, net: stub.net },
      (() => { const x = stubForAdjusted(emp, {}); return { cpp: x.cpp, cpp2: x.cpp2, ei: x.ei, fedTax: x.fedTax, provTax: x.provTax, net: x.net }; })()
    );
  }
  const opening = d.ledger.find((l) => l.ref === "OPEN" && l.debit > 0);
  assert.equal(opening.debit, DEMO_OPENING_CASH);
  assert.equal(net(d.ledger, "1000 Cash — Bank"), 67689.33);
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

test("payroll constants: CPP/EI per-period + YTD caps and employer share (2026 T4032-ON)", () => {
  // First monthly period at $20,000: CPP on the period's pensionable
  // earnings less the prorated $3,500 exemption — the annual maximum
  // is reached through YTD capping over later periods, not cap/12.
  const high = calcDeductions(20000, "salary");
  assert.equal(high.cpp, round2((20000 - 3500 / 12) * 0.0595));
  assert.equal(high.cpp2, 0); // YTD earnings have not crossed $74,600 yet
  assert.equal(high.ei, round2(20000 * 0.0163));
  const capped = calcDeductions(20000, "salary", {
    ytdGross: 90000, ytdCpp: 4230.45, ytdCpp2: 416, ytdEi: 1123.07,
  });
  assert.equal(capped.cpp, 0);
  assert.equal(capped.cpp2, 0);
  assert.equal(capped.ei, 0);
  const share = employerShare({ cpp: 100, cpp2: 10, ei: 50 });
  assert.deepEqual(share, { employerCpp: 110, employerEi: 70 });
  const zero = { cpp: 0, cpp2: 0, ei: 0, fedTax: 0, provTax: 0, onSurtax: 0, onHealthPremium: 0, taxableAnnual: 0 };
  assert.deepEqual(calcDeductions(5000, "contractor"), zero);
});

test("payroll floors: negative gross/hours/bonus never create negative deductions or net", () => {
  const zero = { cpp: 0, cpp2: 0, ei: 0, fedTax: 0, provTax: 0, onSurtax: 0, onHealthPremium: 0, taxableAnnual: 0 };
  assert.deepEqual(calcDeductions(-1000, "salary"), zero);
  assert.deepEqual(calcDeductions(0, "salary"), zero);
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
