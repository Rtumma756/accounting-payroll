import type { LedgerEntry } from "./types";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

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
 */
export function reverseRefLines(
  ledger: LedgerEntry[],
  ref: string,
  date: string,
  note: string,
  makeId: () => string
): LedgerEntry[] {
  const netByAccount = new Map<string, number>();
  for (const l of ledger) {
    if (l.ref !== ref && l.ref !== `${ref}-REV`) continue;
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
