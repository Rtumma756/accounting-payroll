import type {
  Account,
  AppData,
  Bill,
  Customer,
  Employee,
  Expense,
  Invoice,
  LedgerEntry,
  PayRun,
  PayStub,
  Product,
  ProfileDetails,
  ProfileKey,
  Vendor,
} from "./types";
import { HST_RATE, round2, uid } from "./types";
import { paymentRefFor } from "./ledger";
import { assignChartCodes, buildChartPicks, qbTypeFor } from "./onboarding";

/* ---------- Canadian payroll estimates (2026, CRA T4032-ON) ----------
   Structure follows CRA T4032-ON / T4127 payroll formulas, effective
   Jan 1, 2026 (canada.ca — "Payroll Deductions Tables – CPP, EI, and
   income tax deductions – Ontario"), parameters cross-checked
   Dec 20, 2026:
   - CPP 5.95% (4.95% base + 1.00% first additional) on pensionable
     earnings above the $3,500/yr basic exemption (prorated per pay
     period), up to the $74,600 YMPE — max $4,230.45/yr. CPP2 4% on
     earnings $74,600–$85,000 (YAMPE) — max $416/yr. Employer matches
     both, dollar for dollar. Year-to-date pensionable earnings and
     contributions cap each period: once the YTD maximum is reached,
     CPP/CPP2 stop for the year.
   - EI 1.63% on insurable earnings up to $68,900 MIE — max
     $1,123.07/yr, likewise YTD-capped. Employer pays 1.4x.
   - Taxable income (annualised by pay frequency) is gross minus the
     DEDUCTIBLE enhanced CPP (1.00% first additional + all CPP2).
     The base CPP and EI are not deductions; with the TD1 claim
     amount and the Canada employment amount (max $1,501) they form
     the non-refundable credits, taken at the lowest rate (federal
     14%, Ontario 5.05%) — the basic personal amount is a credit,
     never a subtraction from income.
   - Federal brackets: 14% to $58,523; 20.5% to $117,045; 26% to
     $181,440; 29% to $258,482; 33% above. Basic personal amount
     $16,452, phased down to $14,829 between $181,440 and $258,482.
   - Ontario brackets: 5.05% to $53,891; 9.15% to $107,785; 11.16%
     to $150,000; 12.16% to $220,000; 13.16% above. Basic personal
     amount $12,989. Ontario surtax: 20% of basic Ontario tax over
     $5,818 plus a further 36% over $7,446. Ontario tax reduction:
     twice the $300 basic amount minus basic tax incl. surtax,
     capped at that tax. Ontario Health Premium on taxable income:
     $0 to $20,000, then 6% steps to $300/$450, then 25% steps to
     $600/$750/$900 (caps at $36k/$48k/$72k/$200k bands).
   - TD1 basics: per-employee federal/Ontario claim amounts (default
     the basic personal amounts), extra tax per period, pay
     frequency (12/24/26/52…), and opening YTD for mid-year hires.
   Still estimates: no RRSP/union/other deductions or credits, no
   taxable benefits, no CPP age/exemption rules, a one-off bonus is
   annualised like regular pay. The app labels every figure an
   estimate and tells the user to confirm against CRA payroll
   tables (or PDOC) before remitting. */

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

export const CPP_YMPE = 74600;
export const CPP_YAMPE = 85000;
export const CPP_BASIC_EXEMPTION = 3500;
export const CPP_MAX = 4230.45;
export const CPP2_MAX = 416;
export const EI_MIE = 68900;
export const EI_MAX = 1123.07;
export const FED_BPA = 16452;
export const ON_BPA = 12989;

/** Finite, non-negative amount; NaN/Infinity/negative become $0. */
function clean(n: number | undefined | null): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

/** Federal basic personal amount for 2026: $16,452 up to $181,440 of
    net income, phased down to $14,829 at $258,482 and above. */
export function federalBpa(annual: number): number {
  const a = clean(annual);
  if (a <= 181440) return FED_BPA;
  if (a >= 258482) return 14829;
  return round2(FED_BPA - ((a - 181440) / (258482 - 181440)) * (FED_BPA - 14829));
}

/** Bracket tax on taxable income (before credits). */
function bracketTax(taxable: number, brackets: [number, number][]): number {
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

/** Ontario surtax on basic Ontario tax (2026 thresholds). */
export function ontarioSurtax(basicTax: number): number {
  const t = clean(basicTax);
  return round2(0.2 * Math.max(0, t - 5818) + 0.36 * Math.max(0, t - 7446));
}

/** Ontario Health Premium for a year, on taxable income (2026). */
export function ontarioHealthPremium(taxableAnnual: number): number {
  const a = clean(taxableAnnual);
  if (a <= 20000) return 0;
  if (a <= 36000) return round2(Math.min(300, 0.06 * (a - 20000)));
  if (a <= 48000) return round2(Math.min(450, 300 + 0.06 * (a - 36000)));
  if (a <= 72000) return round2(Math.min(600, 450 + 0.25 * (a - 48000)));
  if (a <= 200000) return round2(Math.min(750, 600 + 0.25 * (a - 72000)));
  return round2(Math.min(900, 750 + 0.25 * (a - 200000)));
}

export interface PayrollOptions {
  /** Pay periods per year (12 monthly default, 24, 26, 52…). */
  payPeriodsPerYear?: number;
  /** TD1 federal claim; undefined = basic personal amount. */
  td1FederalClaim?: number;
  /** TD1ON claim; undefined = Ontario basic personal amount. */
  td1OntarioClaim?: number;
  /** Extra tax withheld per period at the employee's request (TD1). */
  additionalTaxPerPeriod?: number;
  /** Year-to-date BEFORE this period (opening + prior runs). */
  ytdGross?: number;
  ytdCpp?: number;
  ytdCpp2?: number;
  ytdEi?: number;
}

export interface Deductions {
  cpp: number;
  /** Second additional CPP contribution (4% on $74,600–$85,000/yr). */
  cpp2: number;
  ei: number;
  fedTax: number;
  provTax: number;
  /** Ontario surtax included in provTax, this period. */
  onSurtax: number;
  /** Ontario Health Premium included in provTax, this period. */
  onHealthPremium: number;
  /** Annualised taxable income the tax estimate was based on. */
  taxableAnnual: number;
}

const ZERO_DEDUCTIONS: Deductions = {
  cpp: 0, cpp2: 0, ei: 0, fedTax: 0, provTax: 0,
  onSurtax: 0, onHealthPremium: 0, taxableAnnual: 0,
};

/** Deductions for ONE pay period. CPP/CPP2/EI are computed on this
    period's earnings against the remaining YTD room; income tax is
    annualised by pay frequency the T4032/T4127 way, then divided
    back to the period. Contractors have nothing withheld, and any
    non-finite or non-positive gross withholds $0 — a bad input can
    never produce NaN/Infinity or negative deductions. */
export function calcDeductions(gross: number, type: string, opts: PayrollOptions = {}): Deductions {
  if (type === "contractor" || !Number.isFinite(gross) || gross <= 0) return { ...ZERO_DEDUCTIONS };
  const periodsRaw = opts.payPeriodsPerYear;
  const periods =
    typeof periodsRaw === "number" && Number.isFinite(periodsRaw) && periodsRaw >= 1
      ? Math.min(53, Math.round(periodsRaw))
      : 12;
  const ytdGross = clean(opts.ytdGross);
  const ytdCpp = clean(opts.ytdCpp);
  const ytdCpp2 = clean(opts.ytdCpp2);
  const ytdEi = clean(opts.ytdEi);

  // --- CPP / CPP2 / EI on this period, YTD-capped ---
  const pensionable = Math.min(gross, Math.max(0, CPP_YMPE - ytdGross));
  const cpp = round2(
    Math.min(
      Math.max(0, pensionable - CPP_BASIC_EXEMPTION / periods) * 0.0595,
      Math.max(0, CPP_MAX - ytdCpp)
    )
  );
  const band = (earnings: number) => Math.min(Math.max(earnings - CPP_YMPE, 0), CPP_YAMPE - CPP_YMPE);
  const cpp2 = round2(
    Math.min((band(ytdGross + gross) - band(ytdGross)) * 0.04, Math.max(0, CPP2_MAX - ytdCpp2))
  );
  const insurable = Math.min(gross, Math.max(0, EI_MIE - ytdGross));
  const ei = round2(Math.min(insurable * 0.0163, Math.max(0, EI_MAX - ytdEi)));

  // --- Annualised tax (T4127 structure) ---
  const annualGross = gross * periods;
  // Estimated annual CPP/CPP2/EI at this pay rate, for the enhanced
  // deduction and the base-CPP/EI credits.
  const annualCpp = Math.min(Math.max(annualGross - CPP_BASIC_EXEMPTION, 0) * 0.0595, CPP_MAX);
  const annualCpp2 = Math.min(band(annualGross) * 0.04, CPP2_MAX);
  const annualEi = Math.min(annualGross * 0.0163, EI_MAX);
  const baseCppAnnual = annualCpp * (4.95 / 5.95); // credit portion
  const enhancedCppAnnual = annualCpp * (1.0 / 5.95) + annualCpp2; // deduction
  const taxableAnnual = Math.max(0, annualGross - enhancedCppAnnual);

  const fedClaim =
    opts.td1FederalClaim === undefined ? federalBpa(annualGross) : clean(opts.td1FederalClaim);
  const canadaEmployment = Math.min(1501, annualGross);
  const fedAnnual = Math.max(
    0,
    bracketTax(taxableAnnual, FED_BRACKETS) -
      0.14 * (fedClaim + canadaEmployment + baseCppAnnual + annualEi)
  );

  const onClaim = opts.td1OntarioClaim === undefined ? ON_BPA : clean(opts.td1OntarioClaim);
  const onBasic = Math.max(
    0,
    bracketTax(taxableAnnual, ON_BRACKETS) - 0.0505 * (onClaim + baseCppAnnual + annualEi)
  );
  const surtaxAnnual = ontarioSurtax(onBasic);
  const onBeforeReduction = onBasic + surtaxAnnual;
  // Ontario tax reduction (basic $300 amount only): the lesser of the
  // tax itself and twice $300 minus the tax; gone once tax hits $600.
  const onReduction = Math.min(onBeforeReduction, Math.max(0, 600 - onBeforeReduction));
  const healthAnnual = ontarioHealthPremium(taxableAnnual);
  const onAnnual = Math.max(0, onBeforeReduction - onReduction) + healthAnnual;

  return {
    cpp,
    cpp2,
    ei,
    fedTax: round2(fedAnnual / periods + clean(opts.additionalTaxPerPeriod)),
    provTax: round2(onAnnual / periods),
    onSurtax: round2(surtaxAnnual / periods),
    onHealthPremium: round2(healthAnnual / periods),
    taxableAnnual: round2(taxableAnnual),
  };
}

/** Employer share for one stub: CPP + CPP2 matched dollar for dollar,
    EI at 1.4x the employee premium (CRA T4032-ON 2026). */
export function employerShare(stub: Pick<PayStub, "cpp" | "cpp2" | "ei">): { employerCpp: number; employerEi: number } {
  return {
    employerCpp: round2(clean(stub.cpp) + clean(stub.cpp2)),
    employerEi: round2(clean(stub.ei) * 1.4),
  };
}

/** Remittance due date for a pay date: the 15th of the following month
    (the standard CRA deadline for most small employers; confirm your
    own remitter type — quarterly and accelerated thresholds differ). */
export function remittanceDueDate(payDate: string): string {
  const [y, m] = payDate.split("-").map(Number);
  // Pure calendar math on the ISO parts — a local-midnight Date read
  // back through toISOString() (UTC) lands on the 14th east of
  // Greenwich. The 15th is the 15th in every timezone.
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, "0")}-15`;
}

/** Totals for a set of stubs: employee deductions, employer share, and
    the full amount to remit to CRA. Non-finite stub values count $0. */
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
  const sum = (f: (s: PayStub) => number) =>
    round2(stubs.reduce((t, s) => t + (Number.isFinite(f(s)) ? f(s) : 0), 0));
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

/** Year-to-date for one employee from prior runs in the same calendar
    year (Approved/Paid only — a Draft has withheld nothing), plus
    the employee's opening YTD. Used to cap CPP/CPP2/EI. */
export function ytdForEmployee(
  emp: Employee,
  payRuns: PayRun[],
  payDate: string,
  opts: { excludeRunId?: string; allYear?: boolean } = {}
): { ytdGross: number; ytdCpp: number; ytdCpp2: number; ytdEi: number } {
  const year = (payDate || "").slice(0, 4);
  let gross = clean(emp.openingYtdGross);
  let cpp = clean(emp.openingYtdCpp);
  let cpp2 = clean(emp.openingYtdCpp2);
  let ei = clean(emp.openingYtdEi);
  for (const run of payRuns ?? []) {
    if (run.status !== "Approved" && run.status !== "Paid") continue;
    if (opts.excludeRunId && run.id === opts.excludeRunId) continue;
    // allYear: annual caps are annual regardless of run order — a
    // later-dated Approved/Paid run has still consumed cap room, so a
    // stale-draft recheck counts it. Normal creation keeps the
    // chronological (on-or-before pay date) view.
    if (!run.date || run.date.slice(0, 4) !== year || (!opts.allYear && run.date > payDate)) continue;
    for (const s of run.stubs ?? []) {
      if (s.employeeId !== emp.id) continue;
      gross += clean(s.gross);
      cpp += clean(s.cpp);
      cpp2 += clean(s.cpp2);
      ei += clean(s.ei);
    }
  }
  return { ytdGross: round2(gross), ytdCpp: round2(cpp), ytdCpp2: round2(cpp2), ytdEi: round2(ei) };
}

export function grossFor(emp: Employee): number {
  if (emp.type === "hourly") return round2(clean(emp.hourlyRate) * clean(emp.hours));
  return round2(clean(emp.salary));
}

export function stubFor(emp: Employee, opts: PayrollOptions = {}): PayStub {
  return stubForAdjusted(emp, {}, opts);
}

/** A pay stub for one employee in one run, with per-run adjustments:
    `hours` overrides the employee's usual hours (hourly staff),
    `bonus` is added to gross for this run only. Employee payroll
    settings (frequency, TD1 claims, extra tax) apply unless the
    caller overrides them; YTD comes from the caller (see
    ytdForEmployee) or falls back to the opening YTD. Every input is
    sanitised: NaN/Infinity/negative pay inputs produce a $0 stub,
    and deductions are capped at gross so net is never negative. */
export function stubForAdjusted(
  emp: Employee,
  adj: { hours?: number; bonus?: number },
  opts: PayrollOptions = {}
): PayStub {
  const hours = adj.hours === undefined ? clean(emp.hours) : clean(adj.hours);
  const base =
    emp.type === "hourly" ? round2(clean(emp.hourlyRate) * hours) : round2(clean(emp.salary));
  const bonus = Number.isFinite(adj.bonus) ? round2(adj.bonus as number) : 0;
  // A deduction-style negative bonus can reduce gross to zero, never below.
  const gross = round2(Math.max(0, base + bonus));
  return stubForGross(emp, gross, { hours, bonus }, opts);
}

/** A stub for an exact, already-decided gross (a drafted run being
    rechecked): deductions recompute from the employee's current
    settings and the supplied YTD, but gross itself never moves —
    a salary edit after drafting does not rewrite the drafted pay. */
export function stubForGross(
  emp: Employee,
  grossIn: number,
  adj: { hours?: number; bonus?: number } = {},
  opts: PayrollOptions = {}
): PayStub {
  const hours = adj.hours === undefined ? clean(emp.hours) : clean(adj.hours);
  const bonus = Number.isFinite(adj.bonus) ? round2(adj.bonus as number) : 0;
  const gross = round2(Math.max(0, clean(grossIn)));
  const d = calcDeductions(gross, emp.type, {
    payPeriodsPerYear: opts.payPeriodsPerYear ?? emp.payPeriodsPerYear,
    td1FederalClaim: opts.td1FederalClaim ?? emp.td1FederalClaim,
    td1OntarioClaim: opts.td1OntarioClaim ?? emp.td1OntarioClaim,
    additionalTaxPerPeriod: opts.additionalTaxPerPeriod ?? emp.additionalTaxPerPeriod,
    ytdGross: opts.ytdGross ?? emp.openingYtdGross,
    ytdCpp: opts.ytdCpp ?? emp.openingYtdCpp,
    ytdCpp2: opts.ytdCpp2 ?? emp.openingYtdCpp2,
    ytdEi: opts.ytdEi ?? emp.openingYtdEi,
  });
  // Cap withholding at gross (e.g. a huge extra-tax request): trim
  // federal tax first, then Ontario, so net floors at exactly $0.
  let fedTax = d.fedTax;
  let provTax = d.provTax;
  const over = round2(d.cpp + d.cpp2 + d.ei + fedTax + provTax - gross);
  if (over > 0) {
    const cutFed = Math.min(fedTax, over);
    fedTax = round2(fedTax - cutFed);
    provTax = round2(Math.max(0, provTax - (over - cutFed)));
  }
  const net = round2(Math.max(0, gross - d.cpp - d.cpp2 - d.ei - fedTax - provTax));
  const share = employerShare({ cpp: d.cpp, cpp2: d.cpp2, ei: d.ei });
  const ytdGrossBefore = clean(opts.ytdGross ?? emp.openingYtdGross);
  const ytdCppBefore = clean(opts.ytdCpp ?? emp.openingYtdCpp);
  const ytdCpp2Before = clean(opts.ytdCpp2 ?? emp.openingYtdCpp2);
  const ytdEiBefore = clean(opts.ytdEi ?? emp.openingYtdEi);
  return {
    employeeId: emp.id,
    name: emp.name,
    gross,
    cpp: d.cpp,
    cpp2: d.cpp2,
    ei: d.ei,
    fedTax,
    provTax,
    net,
    bonus: bonus || undefined,
    hoursWorked: emp.type === "hourly" ? hours : undefined,
    employerCpp: share.employerCpp,
    employerEi: share.employerEi,
    onSurtax: d.onSurtax || undefined,
    onHealthPremium: d.onHealthPremium || undefined,
    ytdGross: round2(ytdGrossBefore + gross),
    ytdCpp: round2(ytdCppBefore + d.cpp),
    ytdCpp2: round2(ytdCpp2Before + d.cpp2),
    ytdEi: round2(ytdEiBefore + d.ei),
  };
}

export interface PayRunRefreshChange {
  employeeId: string;
  name: string;
  before: PayStub;
  after: PayStub;
}

export interface PayRunRefresh {
  stubs: PayStub[];
  /** Stubs whose deductions/net moved on recompute (stale draft). */
  changed: PayRunRefreshChange[];
  /** Cap breaches that remain AFTER recompute — must block. */
  breaches: string[];
}

/** Recheck a not-yet-Paid run against the CURRENT Approved/Paid YTD.
    A Draft/Review/Approved run drafted before another run was
    approved can carry CPP/CPP2/EI that would now breach the annual
    caps; approving or paying it as-is would over-withhold. This
    recomputes every stub at its drafted gross (bonus/hours kept)
    against opening YTD + all same-year Approved/Paid runs except
    itself (any date order — caps are annual), and reports what
    moved plus any breach that recompute could not cure. A stub
    whose employee was deleted is cap-trimmed to the remaining room
    (net rises by the trim) rather than recomputed. Idempotent:
    refreshing an already-current run reports no changes. */
export function refreshPayRun(run: PayRun, employees: Employee[], payRuns: PayRun[]): PayRunRefresh {
  const changed: PayRunRefreshChange[] = [];
  const breaches: string[] = [];
  const year = (run.date || "").slice(0, 4);
  // Duplicate stubs for one employee in the SAME run (duplicate
  // employee records / a legacy run) must share the annual caps:
  // each stub used to recompute against the same prior YTD, so two
  // stubs could each withhold up to the full CPP/EI maximum.
  // Accumulate within-run YTD per employee as stubs are refreshed.
  const withinRun = new Map<string, { ytdGross: number; ytdCpp: number; ytdCpp2: number; ytdEi: number }>();
  const stubs = (run.stubs ?? []).map((stub) => {
    const emp = (employees ?? []).find((e) => e.id === stub.employeeId);
    let ytd: { ytdGross: number; ytdCpp: number; ytdCpp2: number; ytdEi: number };
    let after: PayStub;
    const priorInRun = withinRun.get(stub.employeeId);
    if (emp) {
      ytd = ytdForEmployee(emp, payRuns, run.date, { excludeRunId: run.id, allYear: true });
      if (priorInRun) {
        ytd = {
          ytdGross: round2(ytd.ytdGross + priorInRun.ytdGross),
          ytdCpp: round2(ytd.ytdCpp + priorInRun.ytdCpp),
          ytdCpp2: round2(ytd.ytdCpp2 + priorInRun.ytdCpp2),
          ytdEi: round2(ytd.ytdEi + priorInRun.ytdEi),
        };
      }
      after = stubForGross(emp, stub.gross, { hours: stub.hoursWorked, bonus: stub.bonus }, ytd);
    } else {
      // Employee deleted since drafting: no settings to recompute
      // from, so trim CPP/CPP2/EI to the room other Approved/Paid
      // same-year runs leave, and give the trim back in net.
      ytd = { ytdGross: 0, ytdCpp: 0, ytdCpp2: 0, ytdEi: 0 };
      for (const other of payRuns ?? []) {
        if (other.id === run.id) continue;
        if (other.status !== "Approved" && other.status !== "Paid") continue;
        if (!other.date || other.date.slice(0, 4) !== year) continue;
        for (const s of other.stubs ?? []) {
          if (s.employeeId !== stub.employeeId) continue;
          ytd.ytdGross += clean(s.gross);
          ytd.ytdCpp += clean(s.cpp);
          ytd.ytdCpp2 += clean(s.cpp2);
          ytd.ytdEi += clean(s.ei);
        }
      }
      if (priorInRun) {
        ytd.ytdGross = round2(ytd.ytdGross + priorInRun.ytdGross);
        ytd.ytdCpp = round2(ytd.ytdCpp + priorInRun.ytdCpp);
        ytd.ytdCpp2 = round2(ytd.ytdCpp2 + priorInRun.ytdCpp2);
        ytd.ytdEi = round2(ytd.ytdEi + priorInRun.ytdEi);
      }
      const cpp = round2(Math.min(clean(stub.cpp), Math.max(0, CPP_MAX - ytd.ytdCpp)));
      const cpp2 = round2(Math.min(clean(stub.cpp2), Math.max(0, CPP2_MAX - ytd.ytdCpp2)));
      const ei = round2(Math.min(clean(stub.ei), Math.max(0, EI_MAX - ytd.ytdEi)));
      const trim = round2(clean(stub.cpp) - cpp + (clean(stub.cpp2) - cpp2) + (clean(stub.ei) - ei));
      const share = employerShare({ cpp, cpp2, ei });
      after = {
        ...stub,
        cpp,
        cpp2,
        ei,
        net: round2(clean(stub.net) + trim),
        employerCpp: share.employerCpp,
        employerEi: share.employerEi,
        ytdGross: round2(ytd.ytdGross + clean(stub.gross)),
        ytdCpp: round2(ytd.ytdCpp + cpp),
        ytdCpp2: round2(ytd.ytdCpp2 + cpp2),
        ytdEi: round2(ytd.ytdEi + ei),
      };
    }
    // A breach this run itself would cause (prior YTD alone over a
    // cap is an earlier run's problem, not a reason to block this
    // one forever — its own contribution is already trimmed to $0).
    const capCheck: [string, number, number, number][] = [
      ["CPP", ytd.ytdCpp, after.cpp, CPP_MAX],
      ["CPP2", ytd.ytdCpp2, after.cpp2 ?? 0, CPP2_MAX],
      ["EI", ytd.ytdEi, after.ei, EI_MAX],
    ];
    for (const [label, before, add, cap] of capCheck) {
      if (before <= cap + 0.005 && before + add > cap + 0.005) {
        breaches.push(
          `${after.name}: ${label} would reach $${round2(before + add).toFixed(2)}, over the $${cap.toFixed(2)} annual cap`
        );
      }
    }
    withinRun.set(stub.employeeId, {
      ytdGross: round2((priorInRun?.ytdGross ?? 0) + clean(after.gross)),
      ytdCpp: round2((priorInRun?.ytdCpp ?? 0) + clean(after.cpp)),
      ytdCpp2: round2((priorInRun?.ytdCpp2 ?? 0) + clean(after.cpp2)),
      ytdEi: round2((priorInRun?.ytdEi ?? 0) + clean(after.ei)),
    });
    const moved = (["cpp", "ei", "fedTax", "provTax", "net"] as const).some(
      (k) => Math.abs(clean(after[k]) - clean(stub[k])) > 0.005
    ) || Math.abs(clean(after.cpp2) - clean(stub.cpp2)) > 0.005;
    if (moved) changed.push({ employeeId: stub.employeeId, name: after.name, before: stub, after });
    return after;
  });
  return { stubs, changed, breaches };
}

/* ---------- Demo seed: Demo Consulting Ltd. (Company profile) ----------
   ALL of this is fictional sample data — dummy company, dummy people,
   dummy clients and round sample figures — so the demo never shows
   real names, real businesses or real activity. Guest mode never loads
   it automatically; it only appears when the user explicitly chooses
   "Load demo data" in Setup. */

/** Fixed demo opening bank balance. Cash and payroll net are whatever
    the demo activity derives to — no plug/top-up forces a round
    target (the old seed added ~$2,048 of invented tax to land net
    pay on $19,000; that is gone, stubs are the plain calcDeductions
    output). */
export const DEMO_OPENING_CASH = 65000;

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
  { id: "a1200", code: "1200", name: "GST/HST Receivable (ITC)", type: "Asset" },
  { id: "a1400", code: "1400", name: "Equipment", type: "Asset" },
  { id: "a2000", code: "2000", name: "Accounts Payable", type: "Liability" },
  { id: "a2100", code: "2100", name: "GST/HST Payable", type: "Liability" },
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
  { id: "a5150", code: "5150", name: "Employer Payroll Costs", type: "Expense" },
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
  { id: "p6", name: "Export Consulting (zero-rated)", description: "Zero-rated export service — no HST", price: 4000, taxable: false },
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
    lines: [{ desc, qty: 1, rate: subtotal, taxable: true }],
    subtotal,
    hst,
    total: round2(subtotal + hst),
    status,
    attachments: [],
    taxMode: "on-hst",
    taxLabel: "HST 13%",
    taxRate: HST_RATE,
    taxComponents: [
      { code: "HST", label: "HST", rate: HST_RATE, amount: hst, recoverable: true, authority: "CRA" },
    ],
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
    taxMode: "on-hst",
    taxLabel: "HST 13%",
    taxRate: HST_RATE,
    taxComponents: [
      { code: "HST", label: "HST", rate: HST_RATE, amount: hst, recoverable: true, authority: "CRA" },
    ],
  };
}

/** Build a demo pay run exactly as the live app would: plain
    stubForAdjusted output with YTD from prior demo runs. No top-up,
    no target net — the totals are whatever the deductions derive to. */
function buildPayRun(
  period: string,
  date: string,
  status: PayRun["status"],
  id: string,
  priorRuns: PayRun[] = []
): PayRun {
  const stubs: PayStub[] = employees.map((e) =>
    stubForAdjusted(e, {}, ytdForEmployee(e, priorRuns, date))
  );
  const gross = round2(stubs.reduce((s, x) => s + x.gross, 0));
  const net = round2(stubs.reduce((s, x) => s + x.net, 0));
  const totals = payRunTotals(stubs);
  return {
    id, period, date, status, stubs, gross, net,
    employerCpp: totals.employerCpp,
    employerEi: totals.employerEi,
    totalRemittance: totals.totalRemittance,
    remittanceDue: remittanceDueDate(date),
  };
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
  const decRun = buildPayRun("December 2026", "2026-12-15", "Draft", "pr-dec", [novRun]);
  const payRuns: PayRun[] = [novRun, decRun];

  // ---- General ledger (double-entry, balanced) ----
  const ledger: LedgerEntry[] = [];
  const post = (date: string, description: string, account: string, debit: number, credit: number, ref: string) => {
    ledger.push({ id: uid("le"), date, description, account, debit: round2(debit), credit: round2(credit), ref });
  };

  const opening = DEMO_OPENING_CASH;

  post("2026-11-01", "Opening balance", "1000 Cash — Bank", opening, 0, "OPEN");
  post("2026-11-01", "Opening balance", "3000 Owner's Equity", 0, opening, "OPEN");

  for (const i of invoices) {
    const cust = customers.find((c) => c.id === i.customerId)?.name ?? "";
    const revAcct = i.lines[0].desc.includes("Support") ? "4100 Support Revenue" : "4000 Consulting Revenue";
    post(i.date, `Invoice ${i.number} — ${cust}`, "1100 Accounts Receivable", i.total, 0, i.number);
    post(i.date, `Invoice ${i.number} — ${cust}`, revAcct, 0, i.subtotal, i.number);
    post(i.date, `Invoice ${i.number} — ${cust}`, "2100 GST/HST Payable", 0, i.hst, i.number);
    if (i.status === "Paid") {
      post(i.date, `Payment received — ${i.number}`, "1000 Cash — Bank", i.total, 0, paymentRefFor(i.number));
      post(i.date, `Payment received — ${i.number}`, "1100 Accounts Receivable", 0, i.total, paymentRefFor(i.number));
    }
  }
  for (const b of bills) {
    const vend = vendors.find((v) => v.id === b.vendorId)?.name ?? "";
    post(b.date, `Bill ${b.number} — ${vend}`, b.expenseAccount, b.subtotal, 0, b.number);
    post(b.date, `Bill ${b.number} — ${vend}`, "1200 GST/HST Receivable (ITC)", b.hst, 0, b.number);
    post(b.date, `Bill ${b.number} — ${vend}`, "2000 Accounts Payable", 0, b.total, b.number);
    if (b.status === "Paid") {
      post(b.date, `Bill paid — ${b.number}`, "2000 Accounts Payable", b.total, 0, paymentRefFor(b.number));
      post(b.date, `Bill paid — ${b.number}`, "1000 Cash — Bank", 0, b.total, paymentRefFor(b.number));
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
  // Employer share, same as the live pay-run posting: CPP/CPP2 matched,
  // EI at 1.4x — expensed and credited to the same payables, so the
  // demo remittance balances match what the app itself would post.
  const employerCpp = round2(novRun.stubs.reduce((s, x) => s + (x.employerCpp ?? 0), 0));
  const employerEi = round2(novRun.stubs.reduce((s, x) => s + (x.employerEi ?? 0), 0));
  post("2026-11-27", "Payroll — November 2026", "5000 Salaries & Wages", salaries, 0, "PR-NOV");
  post("2026-11-27", "Payroll — November 2026", "5100 Contractor Fees", contractor, 0, "PR-NOV");
  post("2026-11-27", "Payroll — November 2026 (employer CPP/EI)", "5150 Employer Payroll Costs", round2(employerCpp + employerEi), 0, "PR-NOV");
  post("2026-11-27", "Payroll — November 2026", "2200 CPP Payable", 0, round2(cpp + employerCpp), "PR-NOV");
  post("2026-11-27", "Payroll — November 2026", "2300 EI Payable", 0, round2(ei + employerEi), "PR-NOV");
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
  void profile; // both profiles start from the same empty books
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
