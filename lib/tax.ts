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
