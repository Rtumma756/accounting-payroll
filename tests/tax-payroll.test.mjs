import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calcDeductions,
  CPP_MAX,
  CPP2_MAX,
  EI_MAX,
  refreshPayRun,
  ontarioHealthPremium,
  ontarioSurtax,
  grossFor,
  stubForAdjusted,
  ytdForEmployee,
} from "../lib/seed.ts";
import { billTotals, expenseSplit, invoiceTotals, ocrHstDefaults, storedExpenseSplit, storedHstOverride } from "../lib/tax.ts";
import { buildBooksPayload, normalizeAppData, packedDetails } from "../lib/cloud.ts";
import { emptyData, seedCompany } from "../lib/seed.ts";
import { fmt, round2 } from "../lib/types.ts";

/* CRA-style worked examples (2026, Ontario, basic TD1 claims only).
   Parameters/structure cross-checked Dec 20, 2026 against CRA
   T4032-ON/T4127 summaries:
   - https://truenorthtaxes.ca/100000-after-tax-in-ontario/
     ($100,000: federal $13,301.60/yr, Ontario basic $5,946.96 +
     surtax $25.79 + Health Premium $750, CPP $4,230.45 + CPP2 $416,
     EI $1,123.07, taxable income $98,873)
   - https://paychecksum.com/blog/ontario-paycheck-line-by-line/
     ($75,000 bi-weekly first cheque: CPP $163.63, EI $47.02,
     federal ~$317.73, Ontario ~$171.03 incl. $750/yr premium)
   - https://calcbloc.com/canada/tax-tables/2026/ontario
     (surtax thresholds $5,818/$7,446, Health Premium bands)
   Per-period figures below are the annual amounts divided by the
   pay frequency, so they agree with the annual examples to rounding. */

test("HST: product/line taxable flag honoured, no forced 13%", () => {
  // Mixed invoice: $200 taxable + $4,000 zero-rated + $50 legacy line
  // (no flag = taxable, as those records were created).
  assert.deepEqual(
    invoiceTotals([
      { desc: "Taxable service", qty: 2, rate: 100, taxable: true },
      { desc: "Export consulting (zero-rated)", qty: 1, rate: 4000, taxable: false },
      { desc: "Legacy line", qty: 1, rate: 50 },
    ]),
    { subtotal: 4250, taxableSubtotal: 250, hst: 32.5, total: 4282.5 }
  );
  // Fully non-taxable invoice: exactly $0 HST.
  assert.deepEqual(invoiceTotals([{ desc: "Exempt", qty: 1, rate: 1000, taxable: false }]), {
    subtotal: 1000, taxableSubtotal: 0, hst: 0, total: 1000,
  });
  assert.deepEqual(billTotals(1000, false), { subtotal: 1000, hst: 0, total: 1000 });
  assert.deepEqual(billTotals(1000, true), { subtotal: 1000, hst: 130, total: 1130 });
  // Non-finite line values cannot poison a total.
  assert.equal(invoiceTotals([{ desc: "x", qty: NaN, rate: Infinity, taxable: true }]).total, 0);
});

test("expense ITC split: opt-in, net + ITC = amount paid", () => {
  assert.deepEqual(expenseSplit(113, true), { amount: 113, net: 100, hst: 13 });
  assert.deepEqual(expenseSplit(113, false), { amount: 113, net: 113, hst: 0 });
  assert.deepEqual(expenseSplit(89, true), { amount: 89, net: 78.76, hst: 10.24 });
  assert.deepEqual(expenseSplit(NaN, true), { amount: 0, net: 0, hst: 0 });
  // Stored split clamps a corrupt ITC so net never goes negative.
  assert.deepEqual(storedExpenseSplit(50, 999), { amount: 50, net: 0, hst: 50 });
  assert.deepEqual(storedExpenseSplit(50, undefined), { amount: 50, net: 50, hst: 0 });
});

test("payroll CRA example: $100,000/yr monthly, basic claims", () => {
  const d = calcDeductions(100000 / 12, "salary");
  assert.equal(d.taxableAnnual, 98873); // 100,000 - 711 enhanced CPP - 416 CPP2
  assert.equal(round2(d.fedTax * 12), 13301.64); // example: $13,301.60 (rounding)
  assert.equal(d.onHealthPremium, 62.5); // $750/yr
  assert.equal(d.onSurtax, 2.15); // $25.79/yr surtax on basic tax over $5,818
  assert.equal(round2(d.provTax * 12), 6722.76); // 5,946.96 + 25.79 + 750, rounding
});

test("payroll CRA example: $75,000 bi-weekly first cheque", () => {
  const d = calcDeductions(75000 / 26, "salary", { payPeriodsPerYear: 26 });
  assert.equal(d.cpp, 163.63);
  assert.equal(d.ei, 47.02);
  assert.ok(Math.abs(d.fedTax - 317.73) <= 0.1, `fedTax ${d.fedTax}`);
  assert.ok(Math.abs(d.provTax - 171.03) <= 0.05, `provTax ${d.provTax}`);
  assert.equal(d.onSurtax, 0);
  assert.equal(d.onHealthPremium, 28.85); // $750/26
});

test("payroll structure: BPA is a credit, CPP base/EI credits, enhanced CPP deducted", () => {
  // $72,000/yr: taxable = 72,000 - 685 enhanced CPP = 71,315.
  const d = calcDeductions(6000, "salary");
  assert.equal(d.taxableAnnual, 71315);
  assert.equal(d.cpp, 339.65);
  assert.equal(d.ei, 97.8);
  assert.equal(d.fedTax, 639.19);
  assert.equal(d.provTax, 335.99); // incl. $600/yr Health Premium
  assert.equal(d.onHealthPremium, 50);
  // Zero TD1 claims (second job): tax rises by the credit value —
  // federal 14% x $16,452/12 = $191.94, Ontario 5.05% x $12,989/12 = $54.66.
  const zeroClaim = calcDeductions(6000, "salary", { td1FederalClaim: 0, td1OntarioClaim: 0 });
  assert.equal(round2(zeroClaim.fedTax - d.fedTax), 191.94);
  assert.equal(round2(zeroClaim.provTax - d.provTax), 54.66);
  // Extra tax per period (TD1 request) adds to federal withholding.
  assert.equal(calcDeductions(6000, "salary", { additionalTaxPerPeriod: 25 }).fedTax, 664.19);
  // Low income: credits + Ontario tax reduction wipe out both taxes,
  // Health Premium is $0 under $20,000 taxable.
  const low = calcDeductions(1500, "salary");
  assert.equal(low.fedTax, 0);
  assert.equal(low.provTax, 0);
});

test("Ontario surtax and Health Premium schedules", () => {
  assert.equal(ontarioSurtax(5818), 0);
  assert.equal(ontarioSurtax(7446), 325.6); // 20% x (7,446-5,818)
  assert.equal(ontarioSurtax(10000), 1755.84); // 20% over 5,818 + 36% over 7,446
  const ohp = [
    [20000, 0], [25000, 300], [36000, 300], [38500, 450], [48000, 450],
    [48600, 600], [72000, 600], [72600, 750], [200000, 750], [200600, 900], [500000, 900],
  ];
  for (const [income, premium] of ohp) assert.equal(ontarioHealthPremium(income), premium, `${income}`);
});

test("payroll YTD caps: CPP2 band crossing, EI cap, frequency", () => {
  // YTD $73,000 + $5,000 period: CPP only to $74,600, CPP2 on the
  // $3,400 of the period inside the $74,600-$85,000 band, EI already
  // at/near its insurable cap ($68,900) so $0 more.
  const cross = calcDeductions(5000, "salary", { ytdGross: 73000, ytdCpp: 4000, ytdEi: 1100 });
  assert.equal(cross.cpp, 77.85); // (1,600 - 291.67) x 5.95%
  assert.equal(cross.cpp2, 136); // 3,400 x 4%
  assert.equal(cross.ei, 0);
  // Remaining-room cap: only $10 of CPP room left.
  assert.equal(calcDeductions(6000, "salary", { ytdGross: 10000, ytdCpp: 4220.45 }).cpp, 10);
  // Weekly frequency annualises by 52 and prorates the exemption.
  const weekly = calcDeductions(1000, "salary", { payPeriodsPerYear: 52 });
  assert.equal(weekly.cpp, round2((1000 - 3500 / 52) * 0.0595));
  assert.equal(weekly.ei, 16.3);
});

test("payroll guard: Infinity/NaN never reach a stub", () => {
  const zero = { cpp: 0, cpp2: 0, ei: 0, fedTax: 0, provTax: 0, onSurtax: 0, onHealthPremium: 0, taxableAnnual: 0 };
  assert.deepEqual(calcDeductions(Infinity, "salary"), zero);
  assert.deepEqual(calcDeductions(NaN, "salary"), zero);
  const emp = { id: "e", name: "E", email: "", role: "", type: "salary", salary: Infinity, hourlyRate: NaN, hours: NaN };
  const stub = stubForAdjusted(emp, { bonus: Infinity });
  for (const k of ["gross", "cpp", "cpp2", "ei", "fedTax", "provTax", "net", "employerCpp", "employerEi"]) {
    assert.ok(Number.isFinite(stub[k]), k);
    assert.equal(stub[k], 0, k);
  }
  const hourly = stubForAdjusted({ ...emp, type: "hourly", salary: 0, hourlyRate: 25, hours: Infinity }, {});
  assert.equal(hourly.gross, 0);
  assert.equal(hourly.net, 0);
  // Deductions capped at gross even with a huge extra-tax request.
  const capped = stubForAdjusted(
    { ...emp, salary: 1000, additionalTaxPerPeriod: 99999 }, {}
  );
  assert.equal(capped.net, 0);
  assert.ok(capped.cpp + capped.cpp2 + capped.ei + capped.fedTax + capped.provTax <= capped.gross + 0.001);
});

test("YTD from prior runs: Approved/Paid same-year only, plus opening", () => {
  const emp = { id: "e1", name: "E", email: "", role: "", type: "salary", salary: 6000, hourlyRate: 0, hours: 0, openingYtdGross: 1000, openingYtdCpp: 50 };
  const run = (date, status, gross, cpp, ei) => ({
    id: date + status, period: "", date, status, gross, net: 0,
    stubs: [{ employeeId: "e1", name: "E", gross, cpp, cpp2: 0, ei, fedTax: 0, provTax: 0, net: 0 }],
  });
  const ytd = ytdForEmployee(emp, [
    run("2026-11-27", "Paid", 6000, 339.65, 97.8),
    run("2026-12-01", "Draft", 6000, 339.65, 97.8), // withheld nothing
    run("2025-12-15", "Paid", 6000, 339.65, 97.8), // prior year
    run("2026-12-20", "Approved", 6000, 339.65, 97.8), // after pay date
  ], "2026-12-15");
  assert.deepEqual(ytd, { ytdGross: 7000, ytdCpp: 389.65, ytdCpp2: 0, ytdEi: 97.8 });
});

test("cloud packing: TD1/frequency/expense-ITC ride in details, not table rows", () => {
  const d = seedCompany();
  d.employees[0] = { ...d.employees[0], payPeriodsPerYear: 26, td1FederalClaim: 0, openingYtdGross: 5000 };
  d.expenses[0] = { ...d.expenses[0], amount: 113, hst: 13 };
  const payload = buildBooksPayload(d);
  assert.equal(payload.details.employeePayroll.e1.payPeriodsPerYear, 26);
  assert.equal(payload.details.employeePayroll.e1.td1FederalClaim, 0);
  assert.equal(payload.details.expenseTax[d.expenses[0].id].hst, 13);
  // Table rows carry only real columns — no hst / TD1 keys to break inserts.
  assert.ok(!("hst" in payload.expenses[0]));
  assert.ok(!("payPeriodsPerYear" in payload.employees[0]));
  // Round-trip: packed details unpack back onto the objects.
  const loaded = normalizeAppData({
    ...emptyData("company"),
    details: packedDetails(d),
    employees: [{ id: "e1", name: "A", email: "", role: "", type: "salary", salary: 1, hourlyRate: 0, hours: 0 }],
    expenses: [{ id: d.expenses[0].id, date: "2026-01-01", description: "x", category: "", amount: 113, account: "" }],
  });
  assert.equal(loaded.employees[0].payPeriodsPerYear, 26);
  assert.equal(loaded.expenses[0].hst, 13);
});

/* ---- QA fix round: exact HST preservation, OCR defaults, stale runs ---- */

test("exact HST override: stored partial/$0 preserved, 13% needs none", () => {
  // Imported invoice: $1,000 taxable lines but only $50 HST charged.
  const lines = [{ desc: "Mixed supply", qty: 1, rate: 1000, taxable: true }];
  assert.equal(invoiceTotals(lines).hst, 130);
  assert.equal(storedHstOverride(50, 130), 50);
  assert.deepEqual(invoiceTotals(lines, 50), {
    subtotal: 1000, taxableSubtotal: 1000, hst: 50, total: 1050,
  });
  // $0 HST on taxable-looking lines is an override too (zero-rated import).
  assert.equal(storedHstOverride(0, 130), 0);
  assert.equal(invoiceTotals(lines, 0).total, 1000);
  // Stored == computed: no override, normal 13% rule governs edits.
  assert.equal(storedHstOverride(130, 130), null);
  assert.equal(storedHstOverride(0, 0), null);
  assert.equal(storedHstOverride(NaN, 130), null);
  assert.equal(storedHstOverride(-5, 130), null);
  // Bill: partial ITC preserved the same way.
  assert.equal(storedHstOverride(26, billTotals(1000, true).hst), 26);
  assert.deepEqual(billTotals(1000, true, 26), { subtotal: 1000, hst: 26, total: 1026 });
  assert.deepEqual(billTotals(1000, false, null), { subtotal: 1000, hst: 0, total: 1000 });
});

test("OCR defaults from parsed HST: 0 unticked, partial exact, full 13% normal", () => {
  assert.deepEqual(ocrHstDefaults(0, 1000), { applies: false, override: null, linesTaxable: false });
  assert.deepEqual(ocrHstDefaults(50, 1000), { applies: true, override: 50, linesTaxable: true });
  assert.deepEqual(ocrHstDefaults(130, 1000), { applies: true, override: null, linesTaxable: true });
  // No subtotal read yet: a positive parsed HST is kept exact.
  assert.deepEqual(ocrHstDefaults(13, 0), { applies: true, override: 13, linesTaxable: true });
  assert.deepEqual(ocrHstDefaults(NaN, 1000), { applies: false, override: null, linesTaxable: false });
});

const staleEmp = {
  id: "e1", name: "Stale Sue", email: "", role: "", type: "salary",
  salary: 6000, hourlyRate: 0, hours: 0,
};
const runOf = (id, date, status, stub) => ({
  id, period: id, date, status, stubs: [stub], gross: stub.gross, net: stub.net,
});

test("stale Draft recomputes vs Approved/Paid YTD and cannot breach CPP/EI caps", () => {
  // Drafted when YTD was empty: full CPP/EI withheld.
  const drafted = stubForAdjusted(staleEmp, {}, { ytdGross: 0, ytdCpp: 0, ytdCpp2: 0, ytdEi: 0 });
  assert.ok(drafted.cpp > 300 && drafted.ei > 90);
  const draft = runOf("draft", "2026-12-15", "Draft", drafted);
  // Another run was Approved afterwards (later date, same year),
  // consuming nearly all CPP/EI room: $30 CPP / $20 EI left.
  const approved = runOf("approved", "2026-12-20", "Approved", {
    employeeId: "e1", name: "Stale Sue", gross: 70000,
    cpp: CPP_MAX - 30, cpp2: CPP2_MAX, ei: EI_MAX - 20,
    fedTax: 0, provTax: 0, net: 0,
  });
  const r = refreshPayRun(draft, [staleEmp], [draft, approved]);
  assert.equal(r.breaches.length, 0);
  assert.equal(r.changed.length, 1);
  assert.equal(r.stubs[0].gross, drafted.gross); // drafted gross never moves
  assert.ok(r.stubs[0].cpp <= 30, `cpp ${r.stubs[0].cpp}`);
  assert.equal(r.stubs[0].cpp2, 0);
  assert.ok(r.stubs[0].ei <= 20, `ei ${r.stubs[0].ei}`);
  assert.ok(r.stubs[0].net > drafted.net); // over-withholding returned in net
  assert.ok(r.stubs[0].ytdCpp <= CPP_MAX + 0.005);
  assert.ok(r.stubs[0].ytdEi <= EI_MAX + 0.005);
  // Idempotent: the refreshed run rechecks clean (second click proceeds).
  const again = refreshPayRun({ ...draft, stubs: r.stubs }, [staleEmp], [draft, approved]);
  assert.equal(again.changed.length, 0);
  assert.equal(again.breaches.length, 0);
  // A Draft/Review neighbour consumes nothing.
  const neighbour = runOf("n", "2026-12-10", "Review", approved.stubs[0]);
  assert.equal(refreshPayRun(draft, [staleEmp], [draft, neighbour]).changed.length, 0);
  // Prior year consumes nothing.
  const lastYear = runOf("ly", "2025-12-20", "Paid", approved.stubs[0]);
  assert.equal(refreshPayRun(draft, [staleEmp], [draft, lastYear]).changed.length, 0);
});

test("stale run with deleted employee is cap-trimmed, net made whole", () => {
  const drafted = stubForAdjusted(staleEmp, {}, {});
  const draft = runOf("draft", "2026-12-15", "Approved", drafted);
  const paid = runOf("paid", "2026-11-15", "Paid", {
    employeeId: "e1", name: "Stale Sue", gross: 70000,
    cpp: CPP_MAX - 10, cpp2: 0, ei: EI_MAX - 5, fedTax: 0, provTax: 0, net: 0,
  });
  const r = refreshPayRun(draft, [], [draft, paid]); // employee deleted
  assert.equal(r.stubs[0].cpp, 10);
  assert.equal(r.stubs[0].ei, 5);
  assert.equal(
    r.stubs[0].net,
    round2(drafted.net + (drafted.cpp - 10) + (drafted.cpp2 ?? 0) + (drafted.ei - 5))
  );
  assert.equal(r.breaches.length, 0);
});

test("seed December Draft is not stale against the November Paid run", () => {
  const d = seedCompany();
  const dec = d.payRuns.find((r) => r.status === "Draft");
  assert.ok(dec);
  const r = refreshPayRun(dec, d.employees, d.payRuns);
  assert.equal(r.changed.length, 0);
  assert.equal(r.breaches.length, 0);
});

test("salary $1,000/month displays exactly, no 999.99 float dust", () => {
  const emp = { id: "e", name: "E", email: "", role: "", type: "salary", salary: 1000, hourlyRate: 0, hours: 0, payPeriodsPerYear: 12 };
  assert.equal(grossFor(emp), 1000);
  assert.equal(stubForAdjusted(emp, {}).gross, 1000);
  assert.equal(fmt(grossFor(emp)), "$1,000.00");
  assert.equal(round2(999.999), 1000);
  assert.equal(round2(2.675), 2.68);
});
