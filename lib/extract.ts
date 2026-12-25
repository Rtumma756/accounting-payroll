/**
 * Pure text parsers for OCR output and bank-statement CSVs.
 * No browser APIs here — every function is unit-testable in Node.
 * All amounts are CAD unless the text says otherwise.
 */
import { documentTaxComponents, type DocumentTaxCode, type DocumentTaxPart } from "./tax";
import type { TaxComponent } from "./types";

export type Confidence = "high" | "medium" | "low";

export interface Field<T> {
  value: T;
  confidence: Confidence;
  note?: string;
}

export interface ParsedLineItem {
  desc: string;
  qty: number;
  rate: number;
  amount: number;
  confidence: Confidence;
}

export interface ParsedInvoiceDoc {
  vendor: Field<string>;
  number: Field<string>;
  date: Field<string>; // ISO yyyy-mm-dd, "" when not found
  dueDate: Field<string>;
  description: Field<string>;
  lines: ParsedLineItem[];
  subtotal: Field<number>;
  hst: Field<number>;
  /** Per-tax split read from the document (GST/PST/QST… lines) when
      the document itself shows one, summing exactly to `hst`. One
      unsplit exact component when it shows only a combined tax
      figure; undefined when no tax was read. (B2) */
  taxComponents?: TaxComponent[];
  total: Field<number>;
  amountPaid: Field<number>;
  paymentMethod: Field<string>;
  rawText: string;
  meanConfidence: number; // 0–100, 0 when unknown (e.g. CSV)
}

export interface ParsedStatementRow {
  date: string; // ISO
  description: string;
  amount: number;
  kind: "debit" | "credit"; // debit = money out, credit = money in
  confidence: Confidence;
  raw: string;
}

/* ---------------- money + dates ---------------- */

/** Parse "$1,234.56", "(1,234.56)", "1,234.56-", "-$123.45" → number. */
export function parseMoneyToken(s: string): number | null {
  if (!s) return null;
  let t = s.trim();
  if (!t) return null;
  let neg = false;
  if (/^\(.*\)$/.test(t)) {
    neg = true;
    t = t.slice(1, -1);
  }
  if (t.endsWith("-")) {
    neg = true;
    t = t.slice(0, -1);
  }
  if (t.startsWith("-")) {
    neg = true;
    t = t.slice(1);
  }
  t = t.replace(/[$€£,\s]/g, "").replace(/^(CAD|USD)/i, "");
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const n = parseFloat(t);
  if (!isFinite(n)) return null;
  return neg ? -n : n;
}

/** Find money tokens ($1,234.56 or 1,234.56) in a line. */
export function moneyTokens(line: string): number[] {
  const out: number[] = [];
  const re = /\(?\$?\s*\d{1,3}(?:,\d{3})*(?:\.\d{2})\)?|\$?\s*\d+\.\d{2}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const v = parseMoneyToken(m[0]);
    if (v !== null) out.push(v);
  }
  return out;
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9,
  september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

function toISO(y: number, m: number, d: number): string | null {
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Parse one date token. Slash dates are read as DD/MM/YYYY (Canadian
 * convention); when both parts are ≤ 12 the result is flagged ambiguous.
 */
export function parseDateToken(s: string): { iso: string; ambiguous: boolean } | null {
  const t = s.trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) {
    const iso = toISO(+m[1], +m[2], +m[3]);
    return iso ? { iso, ambiguous: false } : null;
  }
  m = t.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);
  if (m) {
    const a = +m[1];
    const b = +m[2];
    let y = +m[3];
    if (y < 100) y += 2000;
    if (a > 12) {
      const iso = toISO(y, b, a);
      return iso ? { iso, ambiguous: false } : null;
    }
    if (b > 12) {
      const iso = toISO(y, a, b);
      return iso ? { iso, ambiguous: false } : null;
    }
    const iso = toISO(y, b, a); // DD/MM first — Canadian convention
    return iso ? { iso, ambiguous: true } : null;
  }
  m = t.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/);
  if (m) {
    const mo = MONTHS[m[1].toLowerCase()];
    if (!mo) return null;
    const iso = toISO(+m[3], mo, +m[2]);
    return iso ? { iso, ambiguous: false } : null;
  }
  m = t.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/);
  if (m) {
    const mo = MONTHS[m[2].toLowerCase()];
    if (!mo) return null;
    const iso = toISO(+m[3], mo, +m[1]);
    return iso ? { iso, ambiguous: false } : null;
  }
  return null;
}

/** All date tokens found in a line, in order. */
export function datesInLine(line: string): { iso: string; ambiguous: boolean }[] {
  const out: { iso: string; ambiguous: boolean }[] = [];
  const re =
    /\b\d{4}-\d{1,2}-\d{1,2}\b|\b\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}\b|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b|\b\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?,?\s+\d{4}\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const d = parseDateToken(m[0]);
    if (d) out.push(d);
  }
  return out;
}

function nonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0);
}

const TOTAL_LABEL = /(total|amount due|balance due|amount payable|grand total|total due|please pay)/i;
const SUBTOTAL_LABEL = /sub\s*total|subtotal|amount before tax|net amount/i;
const TAX_LABEL = /\b(hst|gst|pst|qst|rst|tps|tvq|tax|vat)\b/i;
const SKIP_LINE = /(invoice|receipt|statement|thank you|page \d|tel:|phone|fax|email|www\.|http)/i;

/* ---------------- invoice / receipt OCR ---------------- */

/** Money tokens with percent rates stripped first — "QST 9.975%
    $9.98" must not yield a phantom $9.97 from the rate. */
function taxMoneyTokens(segment: string): number[] {
  return moneyTokens(segment.replace(/\d+(?:\.\d+)?\s*%/g, " "));
}

const TAX_CODE_ALIASES: Record<string, DocumentTaxCode> = {
  GST: "GST",
  TPS: "GST", // Quebec French: taxe sur les produits et services
  HST: "HST",
  PST: "PST",
  RST: "RST",
  QST: "QST",
  TVQ: "QST", // taxe de vente du Québec
};

/**
 * Tax read from a document (B2): separate GST/PST/QST… lines become
 * a real component split with the exact amounts shown; a document
 * showing only one combined tax figure stays unsplit exact; a split
 * that disagrees with a stated combined figure falls back to the
 * combined figure unsplit (flagged via the note + low confidence).
 * Registration-number lines ("GST/HST Reg. No. 123456789RT0001") and
 * rate-only mentions never become amounts.
 */
export function parseDocumentTax(
  lines: string[],
  subtotal: number
): { v: number; conf: Confidence; components?: TaxComponent[]; split: boolean; note?: string } | null {
  const parts: DocumentTaxPart[] = [];
  let combined = 0;
  let combinedConf: Confidence = "high";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (SUBTOTAL_LABEL.test(line)) continue;
    const isTotalTaxLine = /\b(total tax|tax total|sales tax|tax amount|taxes)\b/i.test(line);
    if (TOTAL_LABEL.test(line) && !isTotalTaxLine) continue;
    // "Tax (GST 5% + PST 7%) $12.00" states a combined figure with
    // the rates in brackets — one amount, no per-tax split shown.
    const bracketedCombined = /^\s*(total\s+)?tax\b/i.test(line) && /\+/.test(line);
    const codeRe = /\b(GST\s*\/\s*HST|GST|HST|PST|RST|QST|TPS|TVQ)\b/gi;
    const occurrences = [...line.matchAll(codeRe)];
    if (occurrences.length > 0 && !bracketedCombined) {
      let sawCombinedCode = false;
      occurrences.forEach((m, k) => {
        const start = m.index ?? 0;
        const end = k + 1 < occurrences.length ? (occurrences[k + 1].index ?? line.length) : line.length;
        const segment = line.slice(start, end);
        // Registration / account-number lines carry no tax amount.
        if (/\b(reg|registration|number|no\.?|account)\b/i.test(segment) && !/\$/.test(segment)) return;
        const rateMatch = segment.match(/(\d+(?:\.\d+)?)\s*%/);
        const rate = rateMatch ? parseFloat(rateMatch[1]) / 100 : undefined;
        // Amount after "=" when shown ("GST 5% on $100.00 = $5.00"),
        // else the last money token in the segment.
        const eq = segment.lastIndexOf("=");
        let toks = taxMoneyTokens(eq >= 0 ? segment.slice(eq + 1) : segment);
        if (toks.length === 0 && occurrences.length === 1) {
          // Label on one line, amount on the next (column layout).
          const next = lines[i + 1] ?? "";
          if (!TAX_LABEL.test(next) && !TOTAL_LABEL.test(next) && !SUBTOTAL_LABEL.test(next)) {
            toks = taxMoneyTokens(next);
            if (toks.length > 0) combinedConf = "medium";
          }
        }
        if (toks.length === 0) return;
        const amount = Math.abs(toks[toks.length - 1]);
        if (amount <= 0) return;
        const rawCode = m[1].replace(/\s+/g, "").toUpperCase();
        if (rawCode === "GST/HST") {
          // Federal combined label — GST or HST, the document
          // doesn't say which; keep it combined/unsplit.
          combined = amount;
          sawCombinedCode = true;
          return;
        }
        const code = TAX_CODE_ALIASES[rawCode];
        if (!code) return;
        // The same tax line repeated verbatim (summary + footer)
        // is one charge, not two.
        if (parts.some((p) => p.code === code && p.amount === amount && p.rate === rate)) return;
        parts.push({ code, amount, rate });
      });
      if (parts.length > 0 || sawCombinedCode) continue;
    }
    if (isTotalTaxLine || /^\s*tax\b/i.test(line) || /\btax\s*[:=]/i.test(line) || /\bvat\b/i.test(line)) {
      const toks = taxMoneyTokens(line);
      if (toks.length > 0) {
        const amount = Math.abs(toks[toks.length - 1]);
        if (amount > 0) combined = amount;
      } else {
        const next = taxMoneyTokens(lines[i + 1] ?? "");
        if (next.length > 0) {
          combined = Math.abs(next[next.length - 1]);
          combinedConf = "medium";
        }
      }
    }
  }
  if (parts.length === 0 && combined <= 0) return null;
  const result = documentTaxComponents(parts, { subtotal, combined });
  if (result.hst <= 0) return null;
  return {
    v: result.hst,
    conf: result.mismatch ? "low" : combinedConf,
    components: result.components.length > 0 ? result.components : undefined,
    split: result.split,
    note: result.mismatch
      ? "The per-tax lines don't add up to the combined tax shown — kept as one exact unsplit amount; check it in review."
      : undefined,
  };
}

export function parseInvoiceText(text: string, meanConfidence = 0): ParsedInvoiceDoc {
  const lines = nonEmptyLines(text);
  const empty = <T,>(v: T, c: Confidence = "low", note?: string): Field<T> => ({ value: v, confidence: c, note });

  // Vendor: first line that looks like a business name (skip labels).
  let vendor = "";
  let vendorConf: Confidence = "low";
  for (const l of lines.slice(0, 6)) {
    if (SKIP_LINE.test(l) && /invoice|receipt/i.test(l)) continue;
    if (l.length < 2 || l.length > 60) continue;
    if (/\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4}/.test(l)) continue;
    if (moneyTokens(l).length > 0) continue;
    vendor = l.replace(/[*#]+/g, "").trim();
    vendorConf = lines.indexOf(l) <= 1 ? "medium" : "low";
    break;
  }

  // Document number. The keyword must end at a word boundary so "inv" can
  // never match inside "Invoice" and capture "oice"; prefer a capture that
  // contains a digit (real document numbers almost always do).
  let number = "";
  let numberConf: Confidence = "low";
  const numRe = /(?:#|\b(?:invoice|receipt|reference|order|bill|inv|ref|no\.?)(?![A-Za-z]))\s*[#:]?\s*([A-Za-z0-9][A-Za-z0-9\-/]{2,24})/gi;
  const LABEL_WORDS = new Set(["no", "number", "invoice", "inv", "receipt", "bill", "ref", "reference", "order", "date"]);
  for (const l of lines) {
    if (/date/i.test(l)) continue;
    let fallback = "";
    for (const m of l.matchAll(numRe)) {
      const cand = m[1].replace(/[^A-Za-z0-9\-/]/g, "");
      if (!cand || LABEL_WORDS.has(cand.toLowerCase())) continue;
      if (/\d/.test(cand)) {
        number = cand;
        numberConf = /invoice|receipt/i.test(l) ? "high" : "medium";
        break;
      }
      if (!fallback) fallback = cand;
    }
    if (number) break;
    if (fallback) {
      number = fallback;
      numberConf = "low";
      break;
    }
  }
  if (!number) {
    const bare = lines.find((l) => /^(INV|BILL|RCP)[\- ]?\d{3,}/i.test(l));
    if (bare) {
      number = bare.match(/(INV|BILL|RCP)[\- ]?(\d{3,})/i)![0];
      numberConf = "medium";
    }
  }

  // Dates: prefer a labelled invoice date, else the first date on the page.
  let date = "";
  let dateConf: Confidence = "low";
  let dateAmbiguous = false;
  for (const l of lines) {
    if (/invoice date|date issued|issued/i.test(l)) {
      const d = datesInLine(l)[0] ?? datesInLine(lines[lines.indexOf(l) + 1] ?? "")[0];
      if (d) {
        date = d.iso;
        dateConf = d.ambiguous ? "medium" : "high";
        dateAmbiguous = d.ambiguous;
        break;
      }
    }
  }
  if (!date) {
    for (const l of lines) {
      const d = datesInLine(l)[0];
      if (d && !/due/i.test(l)) {
        date = d.iso;
        dateConf = d.ambiguous ? "low" : "medium";
        dateAmbiguous = d.ambiguous;
        break;
      }
    }
  }
  let dueDate = "";
  let dueConf: Confidence = "low";
  for (const l of lines) {
    if (/due date|payment due|due by|pay by/i.test(l)) {
      const d = datesInLine(l)[0] ?? datesInLine(lines[lines.indexOf(l) + 1] ?? "")[0];
      if (d) {
        dueDate = d.iso;
        dueConf = d.ambiguous ? "medium" : "high";
        break;
      }
    }
  }

  // Amounts by label.
  const amountNear = (label: RegExp): { v: number; conf: Confidence } | null => {
    for (let i = 0; i < lines.length; i++) {
      if (!label.test(lines[i])) continue;
      const toks = moneyTokens(lines[i]);
      if (toks.length > 0) return { v: toks[toks.length - 1], conf: "high" };
      const next = moneyTokens(lines[i + 1] ?? "");
      if (next.length > 0) return { v: next[next.length - 1], conf: "medium" };
    }
    return null;
  };
  const sub = amountNear(SUBTOTAL_LABEL);
  // Per-tax lines (GST + PST, GST + QST…) split exactly as shown;
  // a lone combined figure stays unsplit. (B2)
  const tax = parseDocumentTax(lines, sub?.v ?? 0);
  // Total: the LAST total-labelled line usually holds the grand
  // total — but a "Total tax" line is tax, never the grand total.
  let tot: { v: number; conf: Confidence } | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!TOTAL_LABEL.test(lines[i])) continue;
    if (/\btax(es)?\b/i.test(lines[i]) && !/amount due|balance due|amount payable|please pay/i.test(lines[i])) continue;
    const toks = moneyTokens(lines[i]);
    if (toks.length > 0) {
      tot = { v: toks[toks.length - 1], conf: "high" };
      break;
    }
    const next = moneyTokens(lines[i + 1] ?? "");
    if (next.length > 0) {
      tot = { v: next[next.length - 1], conf: "medium" };
      break;
    }
  }

  // Line items: a line ending in an amount, not a totals/tax label.
  const items: ParsedLineItem[] = [];
  for (const l of lines) {
    if (TOTAL_LABEL.test(l) || SUBTOTAL_LABEL.test(l) || TAX_LABEL.test(l)) continue;
    if (/^(date|invoice|receipt|vendor|bill to|ship to|payment|thank)/i.test(l)) continue;
    const m = l.match(/^(.*?)\s+(\(?\$?\s*[\d,]+\.\d{2}\)?)\s*$/);
    if (!m) continue;
    const desc = m[1].replace(/[*#]+/g, "").trim();
    if (desc.length < 2 || desc.length > 80) continue;
    const amount = parseMoneyToken(m[2]);
    if (amount === null || amount <= 0) continue;
    // "2 x 45.00" / "2 @ 45.00" quantity patterns.
    const qm = desc.match(/^(.*?)\s+(\d+)\s*[x@]\s*\$?[\d,]+\.\d{2}\s*$/);
    if (qm) {
      const qty = parseInt(qm[1].match(/(\d+)\s*[x@]/)?.[1] ?? "1", 10) || 1;
      const rate = amount / qty;
      items.push({ desc: qm[1].trim(), qty, rate: Math.round(rate * 100) / 100, amount, confidence: "medium" });
    } else {
      items.push({ desc, qty: 1, rate: amount, amount, confidence: "medium" });
    }
  }

  // Payment details.
  let amountPaid = 0;
  let paidConf: Confidence = "low";
  const paid = amountNear(/amount paid|paid|payment received|payment:/i);
  if (paid) {
    amountPaid = paid.v;
    paidConf = paid.conf;
  }
  let method = "";
  let methodConf: Confidence = "low";
  const methodRe = /\b(visa|mastercard|amex|american express|interac|e-?transfer|cash|debit|credit card|cheque|check|bank transfer|wire)\b/i;
  for (const l of lines) {
    const m = l.match(methodRe);
    if (m) {
      method = m[1].toLowerCase().replace("e-transfer", "Interac e-Transfer").replace(/^./, (c) => c.toUpperCase());
      methodConf = /payment|paid|method/i.test(l) ? "high" : "medium";
      break;
    }
  }

  // Fallbacks: subtotal/total from line items when labels are missing.
  let subtotal = sub?.v ?? 0;
  let subtotalConf: Confidence = sub ? sub.conf : "low";
  let total = tot?.v ?? 0;
  let totalConf: Confidence = tot ? tot.conf : "low";
  if (items.length > 0) {
    const itemsSum = Math.round(items.reduce((s, i) => s + i.amount, 0) * 100) / 100;
    if (!sub && !tot) {
      total = itemsSum;
      totalConf = "low";
    } else if (!sub && tot) {
      subtotal = Math.round((total - (tax?.v ?? 0)) * 100) / 100;
      subtotalConf = "low";
    }
  }

  // Subtotal only known after the fallbacks (total − tax): re-read
  // the tax split with it so unstated PST/HST rates can be derived
  // from the document's own amounts instead of staying unknown.
  const taxFinal =
    tax?.split && subtotal > 0 && tax.components?.some((c) => c.rate === 0)
      ? parseDocumentTax(lines, subtotal) ?? tax
      : tax;

  const description =
    items.length > 0
      ? items[0].desc
      : vendor
        ? `${vendor}${number ? ` — invoice ${number}` : ""}`
        : "";

  return {
    vendor: empty(vendor, vendorConf, vendor ? undefined : "No business name found — type it in."),
    number: empty(number, numberConf, number ? undefined : "No document number found."),
    date: empty(date, dateConf, dateAmbiguous ? "Date could be day/month or month/day — check it." : date ? undefined : "No date found."),
    dueDate: empty(dueDate, dueConf, dueDate ? undefined : "No due date on the document."),
    description: empty(description, items.length > 0 ? "medium" : "low"),
    lines: items,
    subtotal: empty(subtotal, subtotalConf, subtotal === 0 ? "No subtotal found — check the amounts." : undefined),
    hst: empty(taxFinal?.v ?? 0, taxFinal ? taxFinal.conf : "low", taxFinal ? taxFinal.note : "No tax line found — check the tax-applies choice before saving."),
    taxComponents: taxFinal?.components,
    total: empty(total, totalConf, total === 0 ? "No total found — check the amounts." : undefined),
    amountPaid: empty(amountPaid, paidConf),
    paymentMethod: empty(method, methodConf),
    rawText: text,
    meanConfidence,
  };
}

/* ---------------- bank statement OCR ---------------- */

export function parseStatementText(text: string, meanConfidence = 0): ParsedStatementRow[] {
  void meanConfidence; // accepted for symmetry with parseInvoiceText
  const rows: ParsedStatementRow[] = [];
  for (const raw of nonEmptyLines(text)) {
    const line = raw.trim();
    // Skip headers / footers / summaries.
    if (/^(date|description|transaction|opening balance|closing balance|balance forward|statement|account|page \d)/i.test(line)) continue;
    if (/opening balance|closing balance|total debits|total credits/i.test(line)) continue;
    const dates = datesInLine(line);
    if (dates.length === 0) continue;
    const date = dates[0].iso;
    const amounts = moneyTokens(line);
    if (amounts.length === 0) continue;
    // Two trailing amounts = separate debit / credit columns.
    let amount: number;
    let kind: "debit" | "credit";
    let conf: Confidence = dates[0].ambiguous ? "low" : "medium";
    const drCr = line.match(/\b(DR|DB|CR)\b/i);
    if (amounts.length >= 2 && !drCr) {
      const [a, b] = amounts.slice(-2);
      if (a > 0 && b === 0) {
        amount = a;
        kind = "debit";
      } else if (b > 0 && a === 0) {
        amount = b;
        kind = "credit";
      } else if (a > 0) {
        amount = a;
        kind = "debit";
        conf = "low";
      } else {
        amount = b;
        kind = "credit";
        conf = "low";
      }
    } else {
      amount = Math.abs(amounts[amounts.length - 1]);
      const rawAmt = amounts[amounts.length - 1];
      if (drCr) {
        kind = /^(DR|DB)$/i.test(drCr[1]) ? "debit" : "credit";
        conf = "high";
      } else if (rawAmt < 0 || /\(\s*\$?[\d,]+\.\d{2}\s*\)/.test(line)) {
        kind = "debit";
      } else if (/^[-–]\s*\$/.test(line.slice(line.lastIndexOf(" ")))) {
        kind = "debit";
      } else {
        // No direction marker: a withdrawal-style line is a debit.
        kind = /withdrawal|payment|purchase|fee|charge|debit|bill|transfer out|atm/i.test(line) ? "debit" : "credit";
        conf = "low";
      }
    }
    // Description: between the date and the trailing amount(s).
    let desc = line
      .replace(/^\S+\s+/, "")
      .replace(/\(?\$?\s*[\d,]+\.\d{2}\)?\s*$/, "")
      .replace(/\(?\$?\s*[\d,]+\.\d{2}\)?\s*$/, "")
      .replace(/\b(DR|DB|CR)\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();
    if (desc.length < 2) desc = line;
    rows.push({ date, description: desc.slice(0, 120), amount: Math.round(amount * 100) / 100, kind, confidence: conf, raw: line });
  }
  return rows;
}

/* ---------------- bank statement CSV ---------------- */

export interface CsvColumn {
  index: number;
  header: string;
  role: "date" | "description" | "amount" | "debit" | "credit" | "ignore";
}

export interface ParsedBankCsv {
  headers: string[];
  columns: CsvColumn[];
  rows: ParsedStatementRow[];
  delimiter: string;
  hasHeader: boolean;
  warnings: string[];
}

/** Split one CSV line honouring double-quoted fields. */
export function splitCsvLine(line: string, delim: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delim && !inQuotes) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function detectDelimiter(lines: string[]): string {
  for (const d of [",", ";", "\t", "|"]) {
    const counts = lines.slice(0, 5).map((l) => splitCsvLine(l, d).length);
    if (counts.every((c) => c >= 3) && counts.every((c) => c === counts[0])) return d;
  }
  return ",";
}

function headerRole(h: string): CsvColumn["role"] | null {
  const t = h.toLowerCase().replace(/[^a-z ]/g, " ").trim();
  if (/\b(date|transaction date|posting date|trans date)\b/.test(t)) return "date";
  if (/\b(description|details|memo|narration|payee|merchant|transaction)\b/.test(t)) return "description";
  if (/\b(debit|withdrawal|money out|amount out)\b/.test(t)) return "debit";
  if (/\b(credit|deposit|money in|amount in)\b/.test(t)) return "credit";
  if (/\b(amount|value|total|balance change)\b/.test(t)) return "amount";
  return null;
}

/**
 * Parse a bank-statement CSV (RBC, TD, Scotiabank, BMO, CIBC and generic
 * layouts). Auto-detects the delimiter, the header row and the column
 * roles; the caller lets the user correct the mapping.
 */
export function parseBankCsv(text: string): ParsedBankCsv {
  const warnings: string[] = [];
  const rawLines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (rawLines.length === 0) return { headers: [], columns: [], rows: [], delimiter: ",", hasHeader: false, warnings: ["The file is empty."] };
  const delimiter = detectDelimiter(rawLines);
  const grid = rawLines.map((l) => splitCsvLine(l, delimiter));
  const width = Math.max(...grid.map((r) => r.length));

  // Header row: the first row whose cells look like headers.
  let headerIdx = -1;
  for (let i = 0; i < Math.min(3, grid.length); i++) {
    const roles = grid[i].map((c) => headerRole(c)).filter(Boolean);
    if (roles.length >= 2) {
      headerIdx = i;
      break;
    }
  }
  const hasHeader = headerIdx >= 0;
  const headers = hasHeader
    ? grid[headerIdx].map((h, i) => h || `Column ${i + 1}`)
    : Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
  const dataRows = hasHeader ? grid.slice(headerIdx + 1) : grid;

  // Role by header, then by content sampling.
  const columns: CsvColumn[] = headers.map((h, i) => ({ index: i, header: h, role: (hasHeader ? headerRole(h) : null) ?? "ignore" }));
  const sample = dataRows.slice(0, 20);
  const colLooksDate = (i: number) => sample.filter((r) => parseDateToken(r[i] ?? "") !== null).length >= Math.max(1, sample.length * 0.5);
  const colLooksMoney = (i: number) =>
    sample.filter((r) => {
      const v = parseMoneyToken((r[i] ?? "").replace(/[()]/g, ""));
      return v !== null;
    }).length >= Math.max(1, sample.length * 0.5);
  const colLooksText = (i: number) => {
    const vals = sample.map((r) => r[i] ?? "").filter((v) => v.length > 3 && /[a-zA-Z]/.test(v));
    return vals.length >= Math.max(1, sample.length * 0.5);
  };
  const take = (role: CsvColumn["role"], test: (i: number) => boolean) => {
    if (columns.some((c) => c.role === role)) return;
    for (let i = 0; i < width; i++) {
      if (columns[i].role === "ignore" && test(i)) {
        columns[i].role = role;
        return;
      }
    }
  };
  take("date", colLooksDate);
  take("description", colLooksText);
  take("amount", colLooksMoney);
  // A second money column beside "amount" is usually debit/credit.
  if (!columns.some((c) => c.role === "debit") && !columns.some((c) => c.role === "credit")) {
    const moneyCols = columns.map((c, i) => ({ c, i })).filter(({ c }) => c.role === "amount" || (c.role === "ignore" && colLooksMoney(c.index)));
    if (moneyCols.length >= 2) {
      moneyCols[0].c.role = "debit";
      moneyCols[1].c.role = "credit";
    }
  }
  const roleIdx = (role: CsvColumn["role"]) => columns.find((c) => c.role === role)?.index ?? -1;
  const dIdx = roleIdx("date");
  const descIdx = roleIdx("description");
  const amtIdx = roleIdx("amount");
  const drIdx = roleIdx("debit");
  const crIdx = roleIdx("credit");
  if (dIdx < 0) warnings.push("No date column detected — check the mapping.");
  if (descIdx < 0) warnings.push("No description column detected — check the mapping.");
  if (amtIdx < 0 && drIdx < 0 && crIdx < 0) warnings.push("No amount column detected — check the mapping.");

  const rows: ParsedStatementRow[] = [];
  for (const r of dataRows) {
    const d = dIdx >= 0 ? parseDateToken(r[dIdx] ?? "") : null;
    if (!d) continue;
    const desc = descIdx >= 0 ? (r[descIdx] ?? "").trim() : "";
    let amount = 0;
    let kind: "debit" | "credit" = "debit";
    let conf: Confidence = "high";
    if (drIdx >= 0 || crIdx >= 0) {
      const dr = drIdx >= 0 ? parseMoneyToken(r[drIdx] ?? "") : null;
      const cr = crIdx >= 0 ? parseMoneyToken(r[crIdx] ?? "") : null;
      if (dr !== null && dr > 0) {
        amount = dr;
        kind = "debit";
      } else if (cr !== null && cr > 0) {
        amount = cr;
        kind = "credit";
      } else {
        continue;
      }
    } else if (amtIdx >= 0) {
      const v = parseMoneyToken(r[amtIdx] ?? "");
      if (v === null || v === 0) continue;
      amount = Math.abs(v);
      kind = v < 0 ? "debit" : "credit";
      conf = "medium"; // sign convention varies by bank
    } else {
      continue;
    }
    rows.push({ date: d.iso, description: desc.slice(0, 120) || "(no description)", amount: Math.round(amount * 100) / 100, kind, confidence: conf, raw: r.join(" | ") });
  }
  if (rows.length === 0) warnings.push("No transactions parsed — check the column mapping.");
  return { headers, columns, rows, delimiter, hasHeader, warnings };
}

/** Re-run row extraction after the user corrects the CSV column mapping. */
export function bankCsvRowsWithMapping(text: string, columns: CsvColumn[], delimiter: string, hasHeader: boolean): ParsedStatementRow[] {
  const rawLines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const grid = rawLines.map((l) => splitCsvLine(l, delimiter));
  const dataRows = hasHeader ? grid.slice(1) : grid;
  const roleIdx = (role: CsvColumn["role"]) => columns.find((c) => c.role === role)?.index ?? -1;
  const dIdx = roleIdx("date");
  const descIdx = roleIdx("description");
  const amtIdx = roleIdx("amount");
  const drIdx = roleIdx("debit");
  const crIdx = roleIdx("credit");
  const rows: ParsedStatementRow[] = [];
  for (const r of dataRows) {
    const d = dIdx >= 0 ? parseDateToken(r[dIdx] ?? "") : null;
    if (!d) continue;
    const desc = descIdx >= 0 ? (r[descIdx] ?? "").trim() : "";
    let amount = 0;
    let kind: "debit" | "credit" = "debit";
    if (drIdx >= 0 || crIdx >= 0) {
      const dr = drIdx >= 0 ? parseMoneyToken(r[drIdx] ?? "") : null;
      const cr = crIdx >= 0 ? parseMoneyToken(r[crIdx] ?? "") : null;
      if (dr !== null && dr > 0) {
        amount = dr;
        kind = "debit";
      } else if (cr !== null && cr > 0) {
        amount = cr;
        kind = "credit";
      } else continue;
    } else if (amtIdx >= 0) {
      const v = parseMoneyToken(r[amtIdx] ?? "");
      if (v === null || v === 0) continue;
      amount = Math.abs(v);
      kind = v < 0 ? "debit" : "credit";
    } else continue;
    rows.push({ date: d.iso, description: desc.slice(0, 120) || "(no description)", amount: Math.round(amount * 100) / 100, kind, confidence: "medium", raw: r.join(" | ") });
  }
  return rows;
}
