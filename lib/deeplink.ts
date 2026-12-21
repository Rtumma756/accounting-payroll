/**
 * Deep-link resolution for ?invoice= — pure functions, unit-testable in
 * Node. A link may carry the app's internal id (what "Copy link" writes,
 * e.g. "inv-w9hdfriepq") or the visible document number the user sees
 * on screen (e.g. "INV-1001"). Both resolve to the internal id the doc
 * viewer needs; an unknown value resolves to null and opens nothing.
 */
export function resolveInvoiceRef(
  invoices: { id: string; number: string }[],
  bills: { id: string; number: string }[],
  ref: string
): { kind: "invoice" | "bill"; id: string } | null {
  const needle = ref.trim().toLowerCase();
  if (!needle) return null;
  const inv = invoices.find((i) => i.id === ref || i.number.toLowerCase() === needle);
  if (inv) return { kind: "invoice", id: inv.id };
  const bill = bills.find((b) => b.id === ref || b.number.toLowerCase() === needle);
  if (bill) return { kind: "bill", id: bill.id };
  return null;
}
