import type { InvoiceLine } from "./types";
import { HST_RATE, round2 } from "./types";

/** Finite, non-negative money from an untrusted input (form, import,
    OCR). NaN/Infinity/negative collapse to $0 so they can never reach
    a total or the ledger. */
export function safeAmount(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n);
  return Number.isFinite(v) && v > 0 ? round2(v) : 0;
}

/** HST on one amount, honouring its taxable flag. A non-taxable
    (zero-rated/exempt) product or line contributes exactly $0 HST —
    never a forced 13%. */
export function hstOn(amount: number, taxable: boolean): number {
  return taxable ? round2(safeAmount(amount) * HST_RATE) : 0;
}

export interface InvoiceTotals {
  subtotal: number;
  /** Portion of the subtotal HST actually applies to. */
  taxableSubtotal: number;
  hst: number;
  total: number;
}

/** Exact HST stored on a record (imported / OCR-read) that differs
    from the 13%-on-taxable computation — e.g. a partial charge, or
    $0 on a document whose lines look taxable. Returns that exact
    amount so an edit preserves it, or null when the stored amount
    already equals the computed one (nothing to preserve; the normal
    13% rule governs). Callers clear the override the moment an
    amount, line quantity/rate, or taxable flag changes. */
export function storedHstOverride(stored: number, computed: number): number | null {
  if (!Number.isFinite(stored) || stored < 0) return null;
  return Math.abs(round2(stored) - round2(computed)) > 0.005 ? round2(stored) : null;
}

/** Invoice totals from its lines. Each line's own taxable flag
    decides; a legacy line with no flag is taxable (the behaviour
    those records were created under). An exact HST override (from
    the source document) wins over the 13% computation until the
    caller clears it on an amount/line/taxable change. */
export function invoiceTotals(lines: InvoiceLine[], hstOverride?: number | null): InvoiceTotals {
  let subtotal = 0;
  let taxableSubtotal = 0;
  for (const l of lines ?? []) {
    const qty = Number.isFinite(l?.qty) ? l.qty : 0;
    const rate = Number.isFinite(l?.rate) ? l.rate : 0;
    const amount = round2(qty * rate);
    subtotal = round2(subtotal + amount);
    if (l?.taxable !== false) taxableSubtotal = round2(taxableSubtotal + amount);
  }
  const hst =
    hstOverride !== null && hstOverride !== undefined
      ? safeAmount(hstOverride)
      : round2(Math.max(0, taxableSubtotal) * HST_RATE);
  return { subtotal, taxableSubtotal, hst, total: round2(subtotal + hst) };
}

/** Bill totals honouring whether HST applies to the purchase, with
    the same exact-override rule as invoices. */
export function billTotals(
  subtotal: number,
  taxable: boolean,
  hstOverride?: number | null
): { subtotal: number; hst: number; total: number } {
  const sub = safeAmount(subtotal);
  const hst =
    hstOverride !== null && hstOverride !== undefined ? safeAmount(hstOverride) : hstOn(sub, taxable);
  return { subtotal: sub, hst, total: round2(sub + hst) };
}

/** OCR review defaults from the HST actually read on the document:
    - parsed HST $0 (or none found): HST starts UNTICKED — a document
      showing no HST must never gain a forced 13% in review;
    - parsed HST that is not exactly 13% of the subtotal (partial
      charge, mixed supply): kept as an exact override;
    - parsed HST equal to 13%: normal ticked behaviour, no override.
    Invoice lines start taxable only when the document shows HST. */
export function ocrHstDefaults(
  parsedHst: number,
  subtotal: number
): { applies: boolean; override: number | null; linesTaxable: boolean } {
  const parsed = safeAmount(parsedHst);
  if (parsed <= 0) return { applies: false, override: null, linesTaxable: false };
  return {
    applies: true,
    override: storedHstOverride(parsed, hstOn(subtotal, true)),
    linesTaxable: true,
  };
}

export interface ExpenseSplit {
  /** Total paid (what leaves the bank). */
  amount: number;
  /** Expense-account debit: amount net of recoverable HST. */
  net: number;
  /** Input tax credit: HST Receivable (ITC) debit. */
  hst: number;
}

/** Split a paid expense into net expense + ITC. When the amount paid
    includes 13% HST, the ITC is amount - amount/1.13 (e.g. $113.00
    paid = $100.00 expense + $13.00 ITC). When it does not (no HST
    charged, exempt purchase, or no receipt to support a claim), the
    whole amount is the expense and the ITC is $0 — the split is
    opt-in per expense, never assumed. */
export function expenseSplit(amountPaid: number, hstIncluded: boolean): ExpenseSplit {
  const amount = safeAmount(amountPaid);
  if (!hstIncluded || amount === 0) return { amount, net: amount, hst: 0 };
  const net = round2(amount / (1 + HST_RATE));
  return { amount, net, hst: round2(amount - net) };
}

/** Re-derive the split for a stored expense (amount + optional ITC),
    clamping a corrupt hst so net can never go negative. */
export function storedExpenseSplit(amount: number, hst: number | undefined): ExpenseSplit {
  const total = safeAmount(amount);
  const credit = Math.min(safeAmount(hst ?? 0), total);
  return { amount: total, net: round2(total - credit), hst: credit };
}
