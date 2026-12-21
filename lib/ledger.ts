import type { LedgerEntry } from "./types";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Ledger ref for payments against an invoice/bill — its OWN ref,
    never the document number. Payments used to post under the
    invoice number itself, so editing an invoice after a partial
    payment netted the payment into the edit reversal and erased it
    from the bank (amountPaid survived, the cash did not). With a
    separate ref, an edit reverses only the document posting; a
    delete reverses BOTH refs (see the delete handlers). */
export function paymentRefFor(documentNumber: string): string {
  return `${documentNumber}-PAY`;
}

/** Is this line a payment leg (invoice payment received / bill paid)?
    Legacy books posted those legs under the document number, so an
    edit reversal must exclude them by description or it erases a
    legacy partial payment exactly like the original bug. New
    payments carry paymentRefFor() and never reach the document
    ref's net at all. */
export function isPaymentLine(l: Pick<LedgerEntry, "description">): boolean {
  return /^Payment received — /.test(l.description) || /^Bill paid — /.test(l.description);
}

/**
 * Reverse the CURRENT effective posting for `ref` — and only that.
 *
 * The old implementation reversed every line ever posted under `ref`.
 * Editing a record re-posts it under the SAME ref (invoice number,
 * bill number, expense id), so a second edit reversed the original
 * posting, its first reversal's replacement, everything: invoice
 * 100 -> 120 -> 130 left net AR of 30 instead of 130.
 *
 * Fix: net all lines for `ref` and `ref-REV` per account. That net is
 * exactly the version currently in effect (earlier versions and their
 * reversals cancel). Post one reversal line per account with a
 * non-zero net. Reversing an already-fully-reversed ref is a no-op,
 * so delete-after-edit and double-reverse are safe too.
 *
 * `exclude` drops matching lines from the net entirely — an invoice
 * EDIT passes isPaymentLine so a (legacy, same-ref) partial payment
 * is neither reversed nor netted against the re-posted invoice.
 * A DELETE passes no exclusion (and also reverses paymentRefFor),
 * so the payment is reversed with the document.
 */
export function reverseRefLines(
  ledger: LedgerEntry[],
  ref: string,
  date: string,
  note: string,
  makeId: () => string,
  exclude?: (l: LedgerEntry) => boolean
): LedgerEntry[] {
  const netByAccount = new Map<string, number>();
  for (const l of ledger) {
    if (l.ref !== ref && l.ref !== `${ref}-REV`) continue;
    if (exclude && exclude(l)) continue;
    netByAccount.set(l.account, round2((netByAccount.get(l.account) ?? 0) + l.debit - l.credit));
  }
  const lines: LedgerEntry[] = [];
  for (const [account, net] of netByAccount) {
    if (net === 0) continue;
    lines.push({
      id: makeId(),
      date,
      description: `Reversal — ${note}`,
      account,
      debit: net < 0 ? round2(-net) : 0,
      credit: net > 0 ? round2(net) : 0,
      ref: `${ref}-REV`,
    });
  }
  return lines;
}
