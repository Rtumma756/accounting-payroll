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

/** Invoice totals from its lines. Each line's own taxable flag
    decides; a legacy line with no flag is taxable (the behaviour
    those records were created under). */
export function invoiceTotals(lines: InvoiceLine[]): InvoiceTotals {
  let subtotal = 0;
  let taxableSubtotal = 0;
  for (const l of lines ?? []) {
    const qty = Number.isFinite(l?.qty) ? l.qty : 0;
    const rate = Number.isFinite(l?.rate) ? l.rate : 0;
    const amount = round2(qty * rate);
    subtotal = round2(subtotal + amount);
    if (l?.taxable !== false) taxableSubtotal = round2(taxableSubtotal + amount);
  }
  const hst = round2(Math.max(0, taxableSubtotal) * HST_RATE);
  return { subtotal, taxableSubtotal, hst, total: round2(subtotal + hst) };
}

/** Bill totals honouring whether HST applies to the purchase. */
export function billTotals(
  subtotal: number,
  taxable: boolean
): { subtotal: number; hst: number; total: number } {
  const sub = safeAmount(subtotal);
  const hst = hstOn(sub, taxable);
  return { subtotal: sub, hst, total: round2(sub + hst) };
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
