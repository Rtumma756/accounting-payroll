import type { Bill, Customer, Expense, Invoice, InvoiceLine, TaxComponent } from "./types";
import { HST_RATE, round2 } from "./types";

/** Finite, non-negative money from an untrusted input (form, import,
    OCR). NaN/Infinity/negative collapse to $0 so they can never reach
    a total or the ledger. */
export function safeAmount(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n);
  return Number.isFinite(v) && v > 0 ? round2(v) : 0;
}

/** Tax on one amount, honouring its taxable flag. A non-taxable
    (zero-rated/exempt) product or line contributes exactly $0 tax —
    never a forced rate. Combined-rate helper (OCR review totals);
    record-level splits go through the component functions below. */
export function hstOn(amount: number, taxable: boolean, rate: number = HST_RATE): number {
  return taxable ? round2(safeAmount(amount) * rate) : 0;
}

export interface InvoiceTotals {
  subtotal: number;
  /** Portion of the subtotal tax actually applies to. */
  taxableSubtotal: number;
  hst: number;
  total: number;
}

/** Exact tax stored on a record (imported / OCR-read) that differs
    from the computed amount — e.g. a partial charge, or $0 on a
    document whose lines look taxable. Returns that exact amount so
    an edit preserves it (as one unsplit component — never an
    invented split), or null when the stored amount already equals
    the computed one. Callers clear the override the moment an
    amount, line quantity/rate, taxable flag, or tax mode changes. */
export function storedHstOverride(stored: number, computed: number): number | null {
  if (!Number.isFinite(stored) || stored < 0) return null;
  return Math.abs(round2(stored) - round2(computed)) > 0.005 ? round2(stored) : null;
}

/** Invoice totals from its lines at one combined rate (OCR review).
    Each line's own taxable flag decides; a legacy line with no flag
    is taxable. An exact override wins until the caller clears it. */
export function invoiceTotals(lines: InvoiceLine[], hstOverride?: number | null, rate: number = HST_RATE): InvoiceTotals {
  let subtotal = 0;
  let taxableSubtotal = 0;
  for (const l of lines ?? []) {
    const qty = Number.isFinite(l?.qty) ? l.qty : 0;
    const lineRate = Number.isFinite(l?.rate) ? l.rate : 0;
    const amount = round2(qty * lineRate);
    subtotal = round2(subtotal + amount);
    if (l?.taxable !== false && (l?.tax ?? "taxable") === "taxable") taxableSubtotal = round2(taxableSubtotal + amount);
  }
  const hst =
    hstOverride !== null && hstOverride !== undefined
      ? safeAmount(hstOverride)
      : round2(Math.max(0, taxableSubtotal) * rate);
  return { subtotal, taxableSubtotal, hst, total: round2(subtotal + hst) };
}

/** Bill totals at one combined rate (OCR review), with the same
    exact-override rule as invoices. Record saves use
    billTaxComponents so PST/RST never becomes an ITC. */
export function billTotals(
  subtotal: number,
  taxable: boolean,
  hstOverride?: number | null,
  rate: number = HST_RATE
): { subtotal: number; hst: number; total: number } {
  const sub = safeAmount(subtotal);
  const hst =
    hstOverride !== null && hstOverride !== undefined ? safeAmount(hstOverride) : hstOn(sub, taxable, rate);
  return { subtotal: sub, hst, total: round2(sub + hst) };
}

/** OCR review defaults from the tax actually read on the document:
    - parsed tax $0 (or none found): tax starts UNTICKED — a document
      showing no tax must never gain a forced charge in review;
    - parsed tax that is not exactly the province rate on the
      subtotal (partial charge, mixed supply): kept as an exact
      override (saved unsplit);
    - parsed tax equal to the computed amount: normal ticked
      behaviour, no override — the form then splits it by mode.
    Invoice lines start taxable only when the document shows tax. */
export function ocrHstDefaults(
  parsedHst: number,
  subtotal: number,
  rate: number = HST_RATE
): { applies: boolean; override: number | null; linesTaxable: boolean } {
  const parsed = safeAmount(parsedHst);
  if (parsed <= 0) return { applies: false, override: null, linesTaxable: false };
  return {
    applies: true,
    override: storedHstOverride(parsed, hstOn(subtotal, true, rate)),
    linesTaxable: true,
  };
}

export interface ExpenseSplit {
  /** Total paid (what leaves the bank). */
  amount: number;
  /** Expense-account debit: amount net of recoverable tax. */
  net: number;
  /** Combined tax portion of the amount paid. */
  hst: number;
}

/** Combined-rate expense split (OCR review totals only): the tax
    inside a tax-included amount at one rate. Record saves use
    expenseComponentSplit, which keeps non-recoverable PST/RST in
    the expense cost instead of claiming it as an ITC. */
export function expenseSplit(amountPaid: number, hstIncluded: boolean, rate: number = HST_RATE): ExpenseSplit {
  const amount = safeAmount(amountPaid);
  const r = Number.isFinite(rate) && rate > 0 ? rate : 0;
  if (!hstIncluded || amount === 0 || r === 0) return { amount, net: amount, hst: 0 };
  const net = round2(amount / (1 + r));
  return { amount, net, hst: round2(amount - net) };
}

/** OCR-review variant of expenseSplit: an exact tax read from the
    receipt wins over the rate computation. */
export function expenseFormSplit(
  amountPaid: number,
  hstIncluded: boolean,
  exactHst: number | null,
  rate: number = HST_RATE
): ExpenseSplit {
  if (!hstIncluded) return expenseSplit(amountPaid, false, rate);
  if (exactHst !== null && exactHst !== undefined) return storedExpenseSplit(amountPaid, exactHst);
  return expenseSplit(amountPaid, true, rate);
}

/** Re-derive the combined split for a stored expense (amount +
    optional tax), clamping a corrupt hst so net can never go
    negative. Posting uses storedExpenseComponentSplit. */
export function storedExpenseSplit(amount: number, hst: number | undefined): ExpenseSplit {
  const total = safeAmount(amount);
  const credit = Math.min(safeAmount(hst ?? 0), total);
  return { amount: total, net: round2(total - credit), hst: credit };
}

/**
 * Canadian sales tax, split into components (Option B, Dec 24 2026).
 *
 * Rates (CRA / Revenu Québec):
 * - Ontario: HST 13% (one tax, CRA, fully ITC-eligible).
 * - Alberta / territories: GST 5% (CRA).
 * - BC: GST 5% + PST 7%; Saskatchewan: GST 5% + PST 6%; Manitoba:
 *   GST 5% + RST 7%. PST/RST is charged on the pre-tax price, is
 *   remitted to the province, and is NOT recoverable on purchases —
 *   only the GST part is an ITC.
 * - Quebec: GST 5% + QST 9.975%, EACH on the pre-tax price (QST has
 *   not been charged on the GST-inclusive price since Jan 1, 2013),
 *   combined 14.975%. $100 → $5.00 GST + $9.98 QST = $14.98. GST is
 *   recovered as an ITC, QST separately as an ITR from Revenu Québec.
 * - Nova Scotia: HST 14% (reduced Apr 1, 2025, CRA Notice 342).
 *   New Brunswick, Newfoundland and Labrador, PEI: HST 15%.
 * - Zero-rated (0%) and exempt (0%) are explicit choices for
 *   exports / zero-rated supplies and exempt supplies.
 *
 * Rounding: each component is round2(taxableBase × rate); the
 * record's combined tax is the sum of its components (what gets
 * filed), which can differ by $0.01 from combined-rate rounding.
 *
 * Per-line provincial taxability (Dec 25, 2026): a taxable line may
 * opt out of the provincial component only (provincialTaxable:
 * false) — "GST yes, PST/RST/QST no" for provincial-exempt
 * services. Each component is then charged on its own base.
 * Bills/expenses carry the same flag for the whole purchase.
 * Reverse split (Dec 25, 2026): a taxable line may instead opt out
 * of the federal component only (federalTaxable: false) — "GST no,
 * PST/RST/QST yes". Bills/expenses carry that flag too. A combined
 * exact tax figure is split into components ONLY when the mode,
 * base and these explicit flags deterministically reproduce it
 * (legacy derivation below); a combined-only document figure with
 * no such basis stays one honest unsplit component — e.g. a BC
 * combined $7.00 could be PST-only, a partial charge, or another
 * base, so it is never guessed into PST.
 * Place of supply (Dec 25, 2026): a new invoice defaults its mode
 * from the customer's province (explicit field, else read from the
 * customer address), falling back to the business province; the
 * per-record mode override always wins once picked by hand.
 *
 * Known limits (labelled in the UI): a different provincial rate
 * per line still cannot be expressed — exact-tax import/OCR or a
 * separate invoice is the workaround. Place-of-supply defaulting
 * is a default only: it
 * does not decide registration obligations in another province.
 */

export interface TaxLineSpec {
  label: string;
  rate: number;
  code: TaxComponent["code"];
  recoverable: boolean;
  authority: TaxComponent["authority"];
}

export interface TaxMode {
  id: string;
  /** Short label for table cells, e.g. "HST 13%". */
  label: string;
  /** Longer label for pickers, e.g. "HST 13% — Ontario". */
  longLabel: string;
  lines: TaxLineSpec[];
  /** Combined rate on the pre-tax price (Quebec: 0.14975). */
  totalRate: number;
}

const gstLine: TaxLineSpec = { label: "GST", rate: 0.05, code: "GST", recoverable: true, authority: "CRA" };
const hstLine = (rate: number): TaxLineSpec => ({ label: "HST", rate, code: "HST", recoverable: true, authority: "CRA" });

export const TAX_MODES: TaxMode[] = [
  { id: "on-hst", label: "HST 13%", longLabel: "HST 13% — Ontario", lines: [hstLine(0.13)], totalRate: 0.13 },
  { id: "gst", label: "GST 5%", longLabel: "GST 5% — Alberta & territories", lines: [gstLine], totalRate: 0.05 },
  { id: "bc", label: "GST 5% + PST 7%", longLabel: "GST 5% + PST 7% — British Columbia", lines: [gstLine, { label: "PST", rate: 0.07, code: "PST", recoverable: false, authority: "BC" }], totalRate: 0.12 },
  { id: "sk", label: "GST 5% + PST 6%", longLabel: "GST 5% + PST 6% — Saskatchewan", lines: [gstLine, { label: "PST", rate: 0.06, code: "PST", recoverable: false, authority: "SK" }], totalRate: 0.11 },
  { id: "mb", label: "GST 5% + RST 7%", longLabel: "GST 5% + RST 7% — Manitoba", lines: [gstLine, { label: "RST", rate: 0.07, code: "RST", recoverable: false, authority: "MB" }], totalRate: 0.12 },
  { id: "qc", label: "GST 5% + QST 9.975%", longLabel: "GST 5% + QST 9.975% — Quebec", lines: [gstLine, { label: "QST", rate: 0.09975, code: "QST", recoverable: true, authority: "Revenu Québec" }], totalRate: 0.14975 },
  { id: "hst14", label: "HST 14%", longLabel: "HST 14% — Nova Scotia", lines: [hstLine(0.14)], totalRate: 0.14 },
  { id: "hst15", label: "HST 15%", longLabel: "HST 15% — NB, NL, PEI", lines: [hstLine(0.15)], totalRate: 0.15 },
  { id: "zero", label: "Zero-rated (0%)", longLabel: "Zero-rated — 0% tax", lines: [], totalRate: 0 },
  { id: "exempt", label: "Exempt (0%)", longLabel: "Exempt — 0% tax", lines: [], totalRate: 0 },
];

export function isKnownTaxMode(id?: string): boolean {
  return TAX_MODES.some((m) => m.id === id);
}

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
      return "hst14";
    case "New Brunswick":
    case "Newfoundland and Labrador":
    case "Prince Edward Island":
      return "hst15";
    default:
      return "on-hst";
  }
}

/** Province / territory names the tax modes understand (the same
    spellings as lib/onboarding PROVINCES, minus Federal). */
export const TAX_PROVINCES = [
  "Ontario",
  "British Columbia",
  "Alberta",
  "Quebec",
  "Manitoba",
  "Saskatchewan",
  "Nova Scotia",
  "New Brunswick",
  "Newfoundland and Labrador",
  "Prince Edward Island",
  "Yukon",
  "Northwest Territories",
  "Nunavut",
] as const;

export function isTaxProvince(name?: string): boolean {
  return (TAX_PROVINCES as readonly string[]).includes((name ?? "").trim());
}

const PROVINCE_ABBR: Record<string, string> = {
  ON: "Ontario", BC: "British Columbia", AB: "Alberta", QC: "Quebec",
  MB: "Manitoba", SK: "Saskatchewan", NS: "Nova Scotia",
  NB: "New Brunswick", NL: "Newfoundland and Labrador",
  PE: "Prince Edward Island", PEI: "Prince Edward Island",
  YT: "Yukon", NT: "Northwest Territories", NU: "Nunavut",
};

/** First letter of a Canadian postal code -> province/territory.
    X is shared by NT and NU (both GST 5%, so the mode is the same;
    Northwest Territories is reported). */
const POSTAL_PROVINCE: Record<string, string> = {
  A: "Newfoundland and Labrador", B: "Nova Scotia",
  C: "Prince Edward Island", E: "New Brunswick",
  G: "Quebec", H: "Quebec", J: "Quebec",
  K: "Ontario", L: "Ontario", M: "Ontario", N: "Ontario", P: "Ontario",
  R: "Manitoba", S: "Saskatchewan", T: "Alberta",
  V: "British Columbia", X: "Northwest Territories", Y: "Yukon",
};

/** Read a province from a free-text customer address: an explicit
    province name or abbreviation wins ("Toronto, ON", "Vancouver,
    British Columbia"); otherwise a Canadian postal code's first
    letter decides ("V6B 1A1" -> BC). Returns undefined when the
    address says nothing usable — never guesses from a city name
    alone, so an ambiguous address falls back to the business
    province instead of silently taxing in the wrong one. */
export function provinceFromAddress(address?: string): string | undefined {
  const text = (address ?? "").trim();
  if (!text) return undefined;
  const lower = text.toLowerCase();
  for (const name of TAX_PROVINCES) {
    if (lower.includes(name.toLowerCase())) return name;
  }
  if (/\bqu[ée]bec\b/i.test(text)) return "Quebec";
  // Abbreviation as its own token, usually after a comma. Require a
  // word boundary on both sides so "ON" inside a word never matches.
  const abbr = text.match(/(?:^|[,\s])(PEI|ON|BC|AB|QC|MB|SK|NS|NB|NL|PE|YT|NT|NU)(?=$|[,\s.])/);
  if (abbr) return PROVINCE_ABBR[abbr[1]];
  const postal = text.toUpperCase().match(/\b([A-Z])\d[A-Z][ -]?\d[A-Z]\d\b/);
  if (postal && POSTAL_PROVINCE[postal[1]]) return POSTAL_PROVINCE[postal[1]];
  return undefined;
}

/** The customer's province of supply: the explicit province field
    when set (and recognised), else the province read from their
    address, else undefined. */
export function customerProvince(
  customer: Pick<Customer, "province" | "address"> | undefined | null
): string | undefined {
  if (!customer) return undefined;
  if (isTaxProvince(customer.province)) return customer.province!.trim();
  return provinceFromAddress(customer.address);
}

/** Place-of-supply default for a new invoice: the customer's
    province decides the mode; with no customer province on file
    the business province decides (the previous behaviour). */
export function placeOfSupplyTaxModeId(
  customer: Pick<Customer, "province" | "address"> | undefined | null,
  businessProvince?: string
): string {
  const prov = customerProvince(customer);
  return prov ? defaultTaxModeId(prov) : defaultTaxModeId(businessProvince);
}

export type LineTax = "taxable" | "zero" | "exempt";

export interface TaxableLine {
  qty: number;
  rate: number;
  /** Undefined means taxable (back-compat with lines saved before
      per-line tax existed). */
  tax?: LineTax;
  /** Audit-branch spelling of the same choice; false = non-taxable. */
  taxable?: boolean;
  /** False = GST/HST applies but the provincial component
      (PST/RST/QST) does not on this line. Undefined = provincial
      tax applies whenever the line is taxable. */
  provincialTaxable?: boolean;
  /** False = PST/RST/QST applies but GST/HST does not on this line
      (reverse split). Undefined = GST/HST applies whenever the
      line is taxable. */
  federalTaxable?: boolean;
}

/** True for the provincial component of a mode (PST/RST/QST) — the
    part a per-line provincialTaxable: false opts out of. GST/HST
    is the federal part and always follows the line's taxable flag. */
export function isProvincialComponent(code: TaxComponent["code"]): boolean {
  return code === "PST" || code === "RST" || code === "QST";
}

/** The provincial component a mode charges, if any (for labels). */
export function provincialLineOf(mode: TaxMode): TaxLineSpec | undefined {
  return mode.lines.find((l) => isProvincialComponent(l.code));
}

/** True for the federal component of a mode (GST/HST) — the part a
    per-line federalTaxable: false opts out of (reverse split). */
export function isFederalComponent(code: TaxComponent["code"]): boolean {
  return code === "GST" || code === "HST";
}

/** The federal component a mode charges, if any (for labels). */
export function federalLineOf(mode: TaxMode): TaxLineSpec | undefined {
  return mode.lines.find((l) => isFederalComponent(l.code));
}

/** Components for one taxable base under a mode: each component
    round2(base × rate) on the PRE-TAX base (Quebec included). */
export function componentsForBase(base: number, mode: TaxMode): TaxComponent[] {
  return componentsForBases(mode, () => base);
}

/** Components when each tax has its OWN base (per-line provincial
    taxability: the PST/RST/QST base can be smaller than the GST
    base). A component whose base is $0 is omitted entirely — a
    fully PST-exempt invoice shows GST only, never a $0.00 PST
    line. Amounts still sum to the record tax exactly. */
export function componentsForBases(
  mode: TaxMode,
  baseFor: (spec: TaxLineSpec) => number
): TaxComponent[] {
  const out: TaxComponent[] = [];
  for (const l of mode.lines) {
    const b = safeAmount(baseFor(l));
    if (b === 0) continue;
    out.push({
      code: l.code,
      label: l.label,
      rate: l.rate,
      amount: round2(b * l.rate),
      recoverable: l.recoverable,
      authority: l.authority,
    });
  }
  return out;
}

export function componentsTotal(components: TaxComponent[] | undefined): number {
  return round2((components ?? []).reduce((s, c) => s + (Number.isFinite(c.amount) ? c.amount : 0), 0));
}

export function recoverableTotal(components: TaxComponent[] | undefined): number {
  return round2(
    (components ?? []).filter((c) => c.recoverable).reduce((s, c) => s + (Number.isFinite(c.amount) ? c.amount : 0), 0)
  );
}

export function isUnsplitComponents(components: TaxComponent[] | undefined): boolean {
  return !!components && components.length === 1 && components[0].code === "UNSPLIT";
}

/** One unsplit component for an exact combined amount: the document
    (import/OCR) or pre-split history showed a single figure, so no
    split is invented. Posts to the legacy accounts and reports on
    the legacy combined line until the user edits amounts/tax
    choices into a known mode split. */
export function unsplitComponent(
  amount: number,
  opts: { legacy?: boolean; derived?: boolean } = {}
): TaxComponent[] {
  const amt = safeAmount(amount);
  if (amt === 0) return [];
  return [
    {
      code: "UNSPLIT",
      label: opts.legacy
        ? "Sales tax (legacy combined — pre-split)"
        : "Sales tax (unsplit — exact from document)",
      rate: 0,
      amount: amt,
      recoverable: true,
      authority: "Legacy",
      ...(opts.derived ? { derived: true } : {}),
    },
  ];
}

/* ---------- document tax split (B2 import/OCR, Dec 25 2026) ----------
   A source document/file may show its tax already split (separate
   GST and PST/QST columns, or GST/PST lines on a receipt). Those
   exact per-tax amounts become real components — GST/HST to the
   CRA accounts, PST/RST non-recoverable (stays in purchase cost),
   QST recoverable as an ITR — consistent with the Option B sidecar
   model, no migration. A source that shows only ONE combined
   figure stays one unsplit exact component: no split is invented.
   When a source shows BOTH a split and a combined figure and they
   disagree, the combined figure wins unsplit (it is what the
   document's total was built from) and the caller flags the row —
   the split is never plugged or partially trusted. */

export type DocumentTaxCode = Exclude<TaxComponent["code"], "UNSPLIT">;

export interface DocumentTaxPart {
  code: DocumentTaxCode;
  amount: number;
  /** Rate the source itself stated (header "GST (5%)", OCR line
      "PST 7% $7.00"), as a fraction. Omit when unstated. */
  rate?: number;
}

export interface DocumentTaxResult {
  /** Combined tax to store in the record's `hst` field. */
  hst: number;
  /** Real split components, one unsplit exact component, or []. */
  components: TaxComponent[];
  /** True when components are a real per-tax split from the source. */
  split: boolean;
  /** True when a stated split disagreed with a stated combined
      figure, so the combined figure was kept unsplit instead. */
  mismatch: boolean;
}

const DOCUMENT_TAX_META: Record<
  DocumentTaxCode,
  { recoverable: boolean; authority: TaxComponent["authority"]; knownRates: number[] }
> = {
  GST: { recoverable: true, authority: "CRA", knownRates: [0.05] },
  HST: { recoverable: true, authority: "CRA", knownRates: [0.13, 0.14, 0.15] },
  // PST authority follows the rate when known (6% SK, 7% BC); the
  // posting account (PST Payable) and report row are the same either
  // way, so an unstated rate defaults to BC as metadata only.
  PST: { recoverable: false, authority: "BC", knownRates: [0.06, 0.07] },
  RST: { recoverable: false, authority: "MB", knownRates: [0.07] },
  QST: { recoverable: true, authority: "Revenu Québec", knownRates: [0.09975] },
};

/** Rate to display for one document part: the source's stated rate,
    else the known Canadian rate the amount/subtotal ratio matches
    (rounding-tolerant), else that ratio itself, else the single
    known rate for unambiguous taxes (GST/QST/RST), else 0 = unknown
    (label then shows no rate rather than inventing one). The exact
    AMOUNT is always authoritative; the rate is display metadata. */
function documentPartRate(part: DocumentTaxPart, subtotal: number): number {
  const meta = DOCUMENT_TAX_META[part.code];
  if (part.rate !== undefined && Number.isFinite(part.rate) && part.rate > 0 && part.rate < 1) {
    return Math.round(part.rate * 100000) / 100000;
  }
  if (subtotal > 0 && part.amount > 0) {
    const ratio = part.amount / subtotal;
    const known = meta.knownRates.find((r) => Math.abs(ratio - r) <= 0.002);
    if (known !== undefined) return known;
    return Math.round(ratio * 100000) / 100000;
  }
  return meta.knownRates.length === 1 ? meta.knownRates[0] : 0;
}

export function documentTaxComponents(
  parts: DocumentTaxPart[],
  opts: { subtotal?: number; combined?: number } = {}
): DocumentTaxResult {
  const subtotal = safeAmount(opts.subtotal ?? 0);
  const combined = safeAmount(opts.combined ?? 0);
  // Merge duplicate codes (two GST columns/lines), drop $0/invalid.
  const byCode = new Map<DocumentTaxCode, DocumentTaxPart>();
  for (const p of parts ?? []) {
    if (!p || !(p.code in DOCUMENT_TAX_META)) continue;
    const amount = safeAmount(p.amount);
    if (amount === 0) continue;
    const prev = byCode.get(p.code);
    if (prev) {
      prev.amount = round2(prev.amount + amount);
      if (prev.rate === undefined && p.rate !== undefined) prev.rate = p.rate;
    } else {
      byCode.set(p.code, { code: p.code, amount, rate: p.rate });
    }
  }
  const merged = [...byCode.values()];
  const splitTotal = round2(merged.reduce((s, p) => s + p.amount, 0));

  if (merged.length === 0) {
    // Source gave only a combined figure (or no tax at all).
    return {
      hst: combined,
      components: unsplitComponent(combined),
      split: false,
      mismatch: false,
    };
  }
  if (combined > 0 && splitTotal !== combined) {
    // Split and combined disagree: keep the exact combined figure
    // unsplit; the caller flags it for review.
    return {
      hst: combined,
      components: unsplitComponent(combined),
      split: false,
      mismatch: true,
    };
  }
  const components: TaxComponent[] = merged.map((p) => {
    const rate = documentPartRate(p, subtotal);
    const meta = DOCUMENT_TAX_META[p.code];
    return {
      code: p.code,
      label: p.code,
      rate,
      amount: p.amount,
      recoverable: meta.recoverable,
      authority: p.code === "PST" && rate === 0.06 ? "SK" : meta.authority,
    };
  });
  return { hst: splitTotal, components, split: true, mismatch: false };
}

/** True when components are a real per-tax split (not unsplit). */
export function isSplitComponents(components: TaxComponent[] | undefined): boolean {
  return !!components && components.length > 0 && !isUnsplitComponents(components);
}

/** Components that may be shown, persisted or posted against a
    record's combined tax: the given split ONLY when its amounts sum
    to that tax EXACTLY (to the cent, after round2) — otherwise one
    unsplit component for the exact combined amount. There is no
    ±$0.01 tolerance: a split summing to $1.37 against stored tax of
    $1.38 (legacy BC $11.46, combined-rate rounding) posted a journal
    1¢ out of balance when duplicated/recurring, and persisted
    hst ≠ Σ components. The stored combined figure is authoritative;
    a split that doesn't reproduce it exactly is not invented,
    plugged, or partially trusted. */
export function exactTaxComponents(
  components: TaxComponent[] | undefined,
  combinedTax: number,
  opts: { legacy?: boolean; derived?: boolean } = {}
): TaxComponent[] {
  const tax = safeAmount(combinedTax);
  if (tax === 0) return [];
  if (components && components.length > 0) {
    const normalized = components.map((c) => ({ ...c, amount: round2(c.amount) }));
    if (
      normalized.every((c) => Number.isFinite(c.amount) && c.amount >= 0) &&
      componentsTotal(normalized) === tax
    ) {
      return normalized;
    }
  }
  return unsplitComponent(tax, { legacy: opts.legacy ?? true, derived: opts.derived });
}

/** "GST 5% $5.00 · PST 7% $7.00" — component breakdown for lists,
    forms and print. Unsplit shows its honest label. */
export function componentsLabel(components: TaxComponent[] | undefined, fmtMoney: (n: number) => string): string {
  if (!components || components.length === 0) return "";
  return components
    .map((c) =>
      c.code === "UNSPLIT"
        ? `${c.label} ${fmtMoney(c.amount)}`
        : c.rate > 0
          ? `${c.label} ${trimRate(c.rate)}% ${fmtMoney(c.amount)}`
          : `${c.label} ${fmtMoney(c.amount)}`
    )
    .join(" · ");
}

function trimRate(rate: number): string {
  const pct = rate * 100;
  return Number.isInteger(pct) ? String(pct) : String(Math.round(pct * 1000) / 1000);
}

/** Subtotal (all lines), taxable bases, tax components and total
    for an invoice under one tax mode. Zero-rated and exempt lines
    count toward the subtotal but not toward any tax. A taxable
    line with provincialTaxable: false counts toward the GST/HST
    base but not the PST/RST/QST base, and a line with
    federalTaxable: false (reverse split) counts toward the
    PST/RST/QST base but not the GST/HST base, so each component
    is charged on its own base. tax = sum of components. */
export function calcTax(
  lines: TaxableLine[],
  mode: TaxMode
): {
  subtotal: number;
  /** GST/HST base — the historical taxableBase name. Taxable lines
      that are not federal-exempt (reverse-split lines excluded). */
  taxableBase: number;
  /** Same GST/HST base, named for the reverse split. */
  federalTaxableBase: number;
  /** PST/RST/QST base (taxable lines not provincial-exempt). */
  provincialTaxableBase: number;
  /** Base each component code was charged on. */
  componentBases: Partial<Record<TaxComponent["code"], number>>;
  tax: number;
  total: number;
  components: TaxComponent[];
} {
  const subtotal = round2(lines.reduce((s, l) => s + l.qty * l.rate, 0));
  const isTaxable = (l: TaxableLine) => l.taxable !== false && (l.tax ?? "taxable") === "taxable";
  // The reverse opt-out only exists in a two-tax mode: in a
  // GST/HST-only mode there is no provincial tax to keep, so a
  // stray federalTaxable: false (e.g. the mode was switched after
  // unticking GST in BC) must not silently zero the only tax —
  // mirroring how provincialTaxable is inert with no provincial
  // component.
  const hasProvincial = mode.lines.some((l) => isProvincialComponent(l.code));
  const taxableBase = round2(
    lines
      .filter((l) => isTaxable(l) && (!hasProvincial || l.federalTaxable !== false))
      .reduce((s, l) => s + l.qty * l.rate, 0)
  );
  const provincialTaxableBase = round2(
    lines
      .filter((l) => isTaxable(l) && l.provincialTaxable !== false)
      .reduce((s, l) => s + l.qty * l.rate, 0)
  );
  const componentBases: Partial<Record<TaxComponent["code"], number>> = {};
  const components = componentsForBases(mode, (spec) => {
    const base = Math.max(
      0,
      isProvincialComponent(spec.code) ? provincialTaxableBase : taxableBase
    );
    componentBases[spec.code] = base;
    return base;
  });
  const tax = componentsTotal(components);
  return {
    subtotal,
    taxableBase,
    federalTaxableBase: taxableBase,
    provincialTaxableBase,
    componentBases,
    tax,
    total: round2(subtotal + tax),
    components,
  };
}

/** Components a bill saves: exact override → unsplit; tax unticked
    → none; otherwise the mode's split on the pre-tax subtotal.
    provincialTaxable: false = GST/HST was charged but no
    PST/RST/QST (provincial-exempt purchase) — the provincial
    component is omitted, so no PST ever becomes an ITC and no
    QST ITR is invented. federalTaxable: false is the reverse
    split — PST/RST/QST was charged but no GST/HST, so no GST
    ITC is invented and PST/RST stays in the expense cost. */
export function billTaxComponents(
  subtotal: number,
  applies: boolean,
  override: number | null,
  mode: TaxMode,
  opts: { provincialTaxable?: boolean; federalTaxable?: boolean } = {}
): { subtotal: number; hst: number; total: number; components: TaxComponent[] } {
  const sub = safeAmount(subtotal);
  const components =
    override !== null && override !== undefined
      ? unsplitComponent(override)
      : applies
        ? componentsForBases(mode, (spec) =>
            (isProvincialComponent(spec.code) && opts.provincialTaxable === false) ||
            (isFederalComponent(spec.code) &&
              opts.federalTaxable === false &&
              provincialLineOf(mode) !== undefined)
              ? 0
              : sub
          )
        : [];
  const hst = componentsTotal(components);
  return { subtotal: sub, hst, total: round2(sub + hst), components };
}

export interface ExpenseComponentSplit extends ExpenseSplit {
  components: TaxComponent[];
  /** GST/HST ITC + QST ITR (+ unsplit exact, historically claimed). */
  recoverable: number;
  /** PST/RST that stays in the expense cost. */
  nonRecoverable: number;
}

/** Split a paid expense by mode. The pre-tax base is backed out of
    the tax-included amount at the combined rate, components are
    rounded per component, and the expense debit is amount minus
    the RECOVERABLE part — so a BC $112 expense posts $107 expense
    + $5 GST ITC (the $7 PST stays cost), and a QC $114.98 expense
    posts $100 + $5 ITC + $9.98 ITR. An exact receipt tax that
    doesn't match the mode split stays unsplit (legacy treatment)
    until the amount/tick/mode changes. */
export function expenseComponentSplit(
  amountPaid: number,
  included: boolean,
  exactHst: number | null,
  mode: TaxMode,
  opts: { provincialTaxable?: boolean; federalTaxable?: boolean } = {}
): ExpenseComponentSplit {
  const amount = safeAmount(amountPaid);
  if (!included || amount === 0) {
    return { amount, net: amount, hst: 0, components: [], recoverable: 0, nonRecoverable: 0 };
  }
  if (exactHst !== null && exactHst !== undefined) {
    const hst = Math.min(safeAmount(exactHst), amount);
    return {
      amount,
      net: round2(amount - hst),
      hst,
      components: unsplitComponent(hst),
      recoverable: hst,
      nonRecoverable: 0,
    };
  }
  // Provincial-exempt purchase: the amount includes GST/HST only,
  // so the pre-tax base backs out at the federal rate alone and no
  // PST/RST/QST component is split out of it. The reverse split
  // (federalTaxable: false) backs out at the provincial rate alone
  // — PST/RST then stays in the cost, QST is still an ITR, and no
  // GST ITC is split out of an amount that never included GST.
  const hasProvincial = provincialLineOf(mode) !== undefined;
  const effectiveLines = mode.lines.filter(
    (l) =>
      !(isProvincialComponent(l.code) && opts.provincialTaxable === false) &&
      !(isFederalComponent(l.code) && opts.federalTaxable === false && hasProvincial)
  );
  const effectiveRate = effectiveLines.reduce((s, l) => s + l.rate, 0);
  if (effectiveRate === 0) {
    return { amount, net: amount, hst: 0, components: [], recoverable: 0, nonRecoverable: 0 };
  }
  const base = round2(amount / (1 + effectiveRate));
  const components = componentsForBases(mode, (spec) =>
    (isProvincialComponent(spec.code) && opts.provincialTaxable === false) ||
    (isFederalComponent(spec.code) && opts.federalTaxable === false && hasProvincial)
      ? 0
      : base
  );
  const hst = componentsTotal(components);
  const recoverable = recoverableTotal(components);
  return {
    amount,
    net: round2(amount - recoverable),
    hst,
    components,
    recoverable,
    nonRecoverable: round2(hst - recoverable),
  };
}

/** Posting split for a STORED expense: its saved components when
    they sum to the stored tax EXACTLY, else the legacy unsplit
    treatment of the stored amount — never an invented split and
    never an unbalanced journal (a ±$0.01 tolerance here posted
    journals 1¢ out of balance). */
export function storedExpenseComponentSplit(
  amount: number,
  hst: number | undefined,
  components: TaxComponent[] | undefined
): ExpenseComponentSplit {
  const total = safeAmount(amount);
  const tax = Math.min(safeAmount(hst ?? 0), total);
  const usable = exactTaxComponents(components, tax);
  const recoverable = Math.min(recoverableTotal(usable), total);
  return {
    amount: total,
    net: round2(total - recoverable),
    hst: tax,
    components: usable,
    recoverable,
    nonRecoverable: round2(tax - recoverable),
  };
}

/* ---------- legacy derivation (display/report only) ----------
   Pre-split records carry no components. On load, a record whose
   known tax mode reproduces its stored combined tax EXACTLY (to
   the cent) gets derived components for display; anything else
   (no mode on file, old Quebec 15.47% math, exact import amounts,
   or combined-rate rounding that differs from the per-component
   sum by 1¢ — e.g. legacy BC $11.46, stored tax $1.38 vs
   GST $0.57 + PST $0.80 = $1.37) stays one unsplit legacy
   component for the exact stored amount. A ±$0.01 tolerance here
   let duplicate/recurring invoices post 1¢ out of balance and
   persist hst ≠ Σ components. Stored components that don't sum
   to the stored tax are likewise replaced by the exact unsplit
   amount (derived-ness preserved, so a pre-split record's storage
   is still never rewritten, while a persisted mismatched split
   is repaired on the next save). Ledger history is never
   rewritten — legacy balances stay in the legacy accounts and
   report on the legacy line. Derived components are marked and
   never packed to cloud. */

export function deriveInvoiceComponents(inv: Pick<Invoice, "lines" | "hst" | "taxMode" | "taxComponents">): TaxComponent[] {
  if (inv.taxComponents && inv.taxComponents.length > 0) {
    return exactTaxComponents(inv.taxComponents, inv.hst, {
      derived: inv.taxComponents.some((c) => c.derived),
    });
  }
  if (safeAmount(inv.hst) === 0) return [];
  if (isKnownTaxMode(inv.taxMode)) {
    const calc = calcTax(inv.lines ?? [], taxModeById(inv.taxMode));
    if (calc.tax === safeAmount(inv.hst) && calc.components.length > 0) {
      return calc.components.map((c) => ({ ...c, derived: true }));
    }
  }
  return unsplitComponent(inv.hst, { legacy: true, derived: true });
}

export function deriveBillComponents(bill: Pick<Bill, "subtotal" | "hst" | "taxMode" | "taxComponents" | "provincialTaxable" | "federalTaxable">): TaxComponent[] {
  if (bill.taxComponents && bill.taxComponents.length > 0) {
    return exactTaxComponents(bill.taxComponents, bill.hst, {
      derived: bill.taxComponents.some((c) => c.derived),
    });
  }
  if (safeAmount(bill.hst) === 0) return [];
  if (isKnownTaxMode(bill.taxMode)) {
    const components = billTaxComponents(bill.subtotal, true, null, taxModeById(bill.taxMode), {
      provincialTaxable: bill.provincialTaxable,
      federalTaxable: bill.federalTaxable,
    }).components;
    if (components.length > 0 && componentsTotal(components) === safeAmount(bill.hst)) {
      return components.map((c) => ({ ...c, derived: true }));
    }
  }
  return unsplitComponent(bill.hst, { legacy: true, derived: true });
}

export function deriveExpenseComponents(
  exp: Pick<Expense, "amount" | "hst" | "taxMode" | "taxComponents" | "provincialTaxable" | "federalTaxable">
): TaxComponent[] {
  if (exp.taxComponents && exp.taxComponents.length > 0) {
    return exactTaxComponents(exp.taxComponents, exp.hst ?? 0, {
      derived: exp.taxComponents.some((c) => c.derived),
    });
  }
  const tax = safeAmount(exp.hst ?? 0);
  if (tax === 0) return [];
  if (isKnownTaxMode(exp.taxMode)) {
    const split = expenseComponentSplit(exp.amount, true, null, taxModeById(exp.taxMode), {
      provincialTaxable: exp.provincialTaxable,
      federalTaxable: exp.federalTaxable,
    });
    if (split.components.length > 0 && split.hst === tax) {
      return split.components.map((c) => ({ ...c, derived: true }));
    }
  }
  return unsplitComponent(tax, { legacy: true, derived: true });
}

const TAX_CODES = new Set(["GST", "HST", "PST", "RST", "QST", "UNSPLIT"]);
const TAX_AUTHORITIES = new Set(["CRA", "BC", "SK", "MB", "Revenu Québec", "Legacy"]);

/** Validate components read back from a details-JSONB sidecar (or a
    hand-edited local copy): unknown codes/authorities, negative or
    non-finite amounts/rates are dropped, never posted. Returns
    undefined when nothing usable remains. */
export function sanitizeTaxComponents(raw: unknown): TaxComponent[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: TaxComponent[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    if (typeof c.code !== "string" || !TAX_CODES.has(c.code)) continue;
    if (typeof c.authority !== "string" || !TAX_AUTHORITIES.has(c.authority)) continue;
    const amount = typeof c.amount === "number" ? c.amount : Number(c.amount);
    const rate = typeof c.rate === "number" ? c.rate : Number(c.rate);
    if (!Number.isFinite(amount) || amount < 0 || !Number.isFinite(rate) || rate < 0) continue;
    out.push({
      code: c.code as TaxComponent["code"],
      label: typeof c.label === "string" && c.label ? c.label : c.code,
      rate,
      amount: round2(amount),
      recoverable: c.recoverable === true,
      authority: c.authority as TaxComponent["authority"],
      ...(c.derived === true ? { derived: true } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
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
