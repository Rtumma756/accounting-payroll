/**
 * Canadian sales tax on invoices — driven by the business province,
 * overridable per invoice, and per line (taxable / zero-rated /
 * exempt). The old code hardcoded HST 13% everywhere; an Alberta
 * business was charged Ontario tax on every invoice.
 *
 * Rates (2026, CRA):
 * - Ontario: HST 13%.
 * - Alberta / Manitoba / Saskatchewan / BC / territories: GST 5%,
 *   plus PST/RST where the province levies it on the sale (BC 7%,
 *   Saskatchewan 6%, Manitoba 7%). PST is charged on the pre-tax
 *   price here — the simple case a small-business invoice needs.
 * - Quebec: GST 5% + QST 9.975%. QST is charged on the GST-inclusive
 *   price, so the combined rate on the pre-tax price is
 *   5% + 1.05 × 9.975% = 15.47375% — calcTax() computes it that way
 *   instead of adding the two rates.
 * - Nova Scotia, New Brunswick, Newfoundland and Labrador, PEI:
 *   HST 15%.
 * - Zero-rated (0%) and exempt (0%) are explicit per-invoice choices
 *   for exports / zero-rated supplies and exempt supplies.
 */
import { round2 } from "./types";

export interface TaxLineSpec {
  label: string;
  rate: number;
}

export interface TaxMode {
  id: string;
  /** Short label for table cells, e.g. "HST 13%". */
  label: string;
  /** Longer label for pickers, e.g. "HST 13% — Ontario". */
  longLabel: string;
  lines: TaxLineSpec[];
  /** Combined rate on the pre-tax price (Quebec: 0.1547375, see above). */
  totalRate: number;
}

export const TAX_MODES: TaxMode[] = [
  { id: "on-hst", label: "HST 13%", longLabel: "HST 13% — Ontario", lines: [{ label: "HST", rate: 0.13 }], totalRate: 0.13 },
  { id: "gst", label: "GST 5%", longLabel: "GST 5% — Alberta & territories", lines: [{ label: "GST", rate: 0.05 }], totalRate: 0.05 },
  { id: "bc", label: "GST 5% + PST 7%", longLabel: "GST 5% + PST 7% — British Columbia", lines: [{ label: "GST", rate: 0.05 }, { label: "PST", rate: 0.07 }], totalRate: 0.12 },
  { id: "sk", label: "GST 5% + PST 6%", longLabel: "GST 5% + PST 6% — Saskatchewan", lines: [{ label: "GST", rate: 0.05 }, { label: "PST", rate: 0.06 }], totalRate: 0.11 },
  { id: "mb", label: "GST 5% + RST 7%", longLabel: "GST 5% + RST 7% — Manitoba", lines: [{ label: "GST", rate: 0.05 }, { label: "RST", rate: 0.07 }], totalRate: 0.12 },
  { id: "qc", label: "GST 5% + QST 9.975%", longLabel: "GST 5% + QST 9.975% — Quebec", lines: [{ label: "GST", rate: 0.05 }, { label: "QST", rate: 0.09975 }], totalRate: 0.1547375 },
  { id: "hst15", label: "HST 15%", longLabel: "HST 15% — NS, NB, NL, PEI", lines: [{ label: "HST", rate: 0.15 }], totalRate: 0.15 },
  { id: "zero", label: "Zero-rated (0%)", longLabel: "Zero-rated — 0% tax", lines: [], totalRate: 0 },
  { id: "exempt", label: "Exempt (0%)", longLabel: "Exempt — 0% tax", lines: [], totalRate: 0 },
];

export function taxModeById(id?: string): TaxMode {
  return TAX_MODES.find((m) => m.id === id) ?? TAX_MODES[0];
}

/** The tax mode a business in this province charges by default. No
    province set yet means Ontario (the previous hardcoded behaviour),
    so existing books keep their figures. */
export function defaultTaxModeId(province?: string): string {
  switch ((province ?? "").trim()) {
    case "British Columbia":
      return "bc";
    case "Alberta":
    case "Yukon":
    case "Northwest Territories":
    case "Nunavut":
      return "gst";
    case "Saskatchewan":
      return "sk";
    case "Manitoba":
      return "mb";
    case "Quebec":
      return "qc";
    case "Nova Scotia":
    case "New Brunswick":
    case "Newfoundland and Labrador":
    case "Prince Edward Island":
      return "hst15";
    default:
      return "on-hst";
  }
}

export type LineTax = "taxable" | "zero" | "exempt";

export interface TaxableLine {
  qty: number;
  rate: number;
  /** Undefined means taxable (back-compat with lines saved before
      per-line tax existed). */
  tax?: LineTax;
}

/** Subtotal (all lines), taxable base (taxable lines only) and tax for
    an invoice under one tax mode. Zero-rated and exempt lines count
    toward the subtotal but not toward the tax. */
export function calcTax(lines: TaxableLine[], mode: TaxMode): { subtotal: number; taxableBase: number; tax: number; total: number } {
  const subtotal = round2(lines.reduce((s, l) => s + l.qty * l.rate, 0));
  const taxableBase = round2(
    lines.filter((l) => (l.tax ?? "taxable") === "taxable").reduce((s, l) => s + l.qty * l.rate, 0)
  );
  let tax: number;
  if (mode.id === "qc") {
    // QST is charged on the GST-inclusive price.
    const gst = taxableBase * 0.05;
    tax = round2(gst + (taxableBase + gst) * 0.09975);
  } else {
    tax = round2(taxableBase * mode.totalRate);
  }
  return { subtotal, taxableBase, tax, total: round2(subtotal + tax) };
}

/* ---------------- filing & remittance dates ---------------- */

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** Parse a fiscal year-end written as "December 31", "Dec 31",
    "12-31" or "2026-12-31" into a 0-based month and a day. Falls back
    to December 31 — the most common year-end — when it can't be read,
    and reports that in `fallback` so the UI can say so. */
export function parseFiscalYearEnd(raw?: string): { month: number; day: number; label: string; fallback: boolean } {
  const text = (raw ?? "").trim();
  const monthName = MONTH_NAMES.findIndex((m) => new RegExp(`^${m.slice(0, 3)}`, "i").test(text));
  if (monthName >= 0) {
    const dayMatch = text.match(/(\d{1,2})\s*$/);
    const day = dayMatch ? parseInt(dayMatch[1], 10) : 31;
    const d = day >= 1 && day <= 31 ? day : 31;
    return { month: monthName, day: d, label: `${MONTH_NAMES[monthName]} ${d}`, fallback: false };
  }
  const mdy = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (mdy) {
    const month = Number(mdy[2]) - 1;
    const day = Number(mdy[3]);
    if (month >= 0 && month <= 11 && day >= 1 && day <= 31) {
      return { month, day, label: `${MONTH_NAMES[month]} ${day}`, fallback: false };
    }
  }
  const md = text.match(/^(\d{1,2})[./-](\d{1,2})$/);
  if (md) {
    const month = Number(md[1]) - 1;
    const day = Number(md[2]);
    if (month >= 0 && month <= 11 && day >= 1 && day <= 31) {
      return { month, day, label: `${MONTH_NAMES[month]} ${day}`, fallback: false };
    }
  }
  return { month: 11, day: 31, label: "December 31", fallback: true };
}

function isoOf(y: number, m0: number, d: number): string {
  // Clamp the day (Feb 29 year-ends land on Feb 28 in other years).
  const last = new Date(y, m0 + 1, 0).getDate();
  const dd = Math.min(d, last);
  return `${y}-${String(m0 + 1).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
}

function addMonthsIso(iso: string, months: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const total = (y * 12 + (m - 1) + months);
  const ny = Math.floor(total / 12);
  const nm = total % 12;
  return isoOf(ny, nm, d);
}

/** HST/GST return due dates (CRA rules, estimates — the business's
    CRA-assigned reporting period decides which schedule applies):
    - Annual filers: 3 months after the fiscal year-end.
    - Quarterly filers: 1 month after the end of the current quarter.
    Both are returned as ISO dates: the next due date on each schedule
    that has not passed yet. */
export function hstFilingDue(
  fiscalYearEnd: string | undefined,
  todayIso: string
): { annual: string; quarterly: string; yearEndLabel: string; yearEndFallback: boolean } {
  const { month, day, label, fallback } = parseFiscalYearEnd(fiscalYearEnd);
  const todayYear = Number(todayIso.slice(0, 4));
  let annual = "";
  for (let y = todayYear; y <= todayYear + 2; y++) {
    const due = addMonthsIso(isoOf(y, month, day), 3);
    if (due >= todayIso) {
      annual = due;
      break;
    }
  }
  // Next quarter-end + 1 month that hasn't passed yet.
  let quarterly = "";
  const starts = [0, 3, 6, 9].map((m0) => isoOf(todayYear, m0 + 2, [31, 30, 30, 31][m0 / 3]));
  const ends = [...starts, ...[0, 3, 6, 9].map((m0) => isoOf(todayYear + 1, m0 + 2, [31, 30, 30, 31][m0 / 3]))];
  for (const end of ends) {
    const due = addMonthsIso(end, 1);
    if (due >= todayIso) {
      quarterly = due;
      break;
    }
  }
  return { annual, quarterly, yearEndLabel: label, yearEndFallback: fallback };
}
