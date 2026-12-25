/**
 * File importers: spreadsheets (SheetJS), PDFs (pdf.js text extraction)
 * and Word documents (mammoth) — all parsed entirely in the browser.
 * Nothing is uploaded; every candidate row goes through the review screen
 * before it can become a record.
 */
import * as XLSX from "xlsx";
import * as pdfjsLib from "pdfjs-dist";
import mammoth from "mammoth";
import { parseDateToken, parseInvoiceText, parseMoneyToken, parseStatementText, type Confidence } from "./extract";
import { documentTaxComponents, type DocumentTaxCode, type DocumentTaxPart } from "./tax";
import { isoLocalDate, round2, type TaxComponent } from "./types";

export type CandidateKind = "bill" | "invoice" | "payment";

export interface CandidateRecord {
  kind: CandidateKind;
  party: string; // vendor or customer name
  date: string; // ISO yyyy-mm-dd, "" when unknown
  number: string; // document number, "" when unknown
  description: string;
  subtotal: number;
  /** Combined tax (historical field name) — sum of taxComponents. */
  hst: number;
  /** Per-tax split when the source showed separate GST/PST/QST…
      columns/lines, summing exactly to `hst`; one unsplit exact
      component when it showed only a combined figure; undefined
      when no tax. Review edits keep the two in sync. (B2) */
  taxComponents?: TaxComponent[];
  total: number;
  status: "Unpaid" | "Paid";
  flags: string[];
  duplicateOf?: string;
  confidence: Confidence;
  selected: boolean;
}

export type ColumnRole =
  | "party"
  | "date"
  | "number"
  | "description"
  | "subtotal"
  /** Separate per-tax amount columns (B2): each becomes one exact
      component. "hst" is the HST component column specifically. */
  | "gst"
  | "hst"
  | "pst"
  | "rst"
  | "qst"
  /** One combined tax column — kept unsplit exact, never split by
      guessing. */
  | "tax"
  | "total"
  | "status"
  | "kind"
  | "ignore";

export interface ImportColumn {
  index: number;
  header: string;
  role: ColumnRole;
}

const ROLE_SYNONYMS: [RegExp, ColumnRole][] = [
  [/vendor|supplier|payee|billed by|company/i, "party"],
  [/customer|client|bill to|billed to/i, "party"],
  [/invoice date|bill date|transaction date|posting date|^date$/i, "date"],
  [/invoice ?#|inv ?#|receipt ?#|bill ?#|invoice (no\.?|number)|bill (no\.?|number)|receipt (no\.?|number)|^no\.?$|^number$|^ref(erence)?$|document ?#/i, "number"],
  // Tax registration-number and tax-rate columns are not amounts:
  // "GST Number", "PST Reg. No.", "GST Rate", a bare "GST %".
  // ("GST (5%)" stays a GST amount column — rate stated in header.)
  [/\b(gst|hst|pst|rst|qst|tps|tvq|tax)\b[^a-z]*(reg|registration|number|no\.?|account)\b|\b(reg|registration)\b.*\b(gst|hst|pst|rst|qst)\b/i, "ignore"],
  [/\b(gst|hst|pst|rst|qst|tps|tvq|tax)\s*(rate|%)\s*$/i, "ignore"],
  [/description|details|memo|item|service|notes?|particulars/i, "description"],
  [/sub ?total|amount before tax|net amount|net\b|taxable (amount|subtotal|total)/i, "subtotal"],
  // Combined tax columns first: "GST/HST" (federal, either tax),
  // "GST+PST", "Total Tax", "Sales Tax", a bare "Tax" — one figure,
  // kept unsplit exact rather than guessed into a split.
  [/\bgst\s*[/+&]\s*(hst|pst|qst|rst)\b|\b(hst|pst|qst|rst)\s*[/+&]\s*gst\b/i, "tax"],
  [/total tax|tax total|sales tax|tax amount|federal tax|provincial tax|^tax(es)?$|\bvat\b/i, "tax"],
  // Separate per-tax amount columns (B2) — "GST", "GST (5%)",
  // "GST Amount", "PST Paid", Quebec French TPS/TVQ.
  [/\bgst\b|\btps\b/i, "gst"],
  [/\bhst\b/i, "hst"],
  [/\bpst\b/i, "pst"],
  [/\brst\b/i, "rst"],
  [/\bqst\b|\btvq\b/i, "qst"],
  [/grand total|^total$|amount due|balance due|amount payable|^amount$/i, "total"],
  [/^status$|^state$|\bpaid\b/i, "status"],
  [/^type$|^kind$|record type|document type/i, "kind"],
];

export function detectColumnRole(header: string): ColumnRole {
  for (const [re, role] of ROLE_SYNONYMS) {
    if (re.test(header.trim())) return role;
  }
  return "ignore";
}

export function detectColumns(headers: string[]): ImportColumn[] {
  const seen = new Set<ColumnRole>();
  return headers.map((h, i) => {
    let role = detectColumnRole(h);
    if (role !== "ignore" && seen.has(role)) role = "ignore"; // first match wins
    if (role !== "ignore") seen.add(role);
    return { index: i, header: h, role };
  });
}

function cellString(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return String(v);
  return String(v).trim();
}

function cellMoney(v: unknown): number {
  if (typeof v === "number") return round2(v);
  const n = parseMoneyToken(cellString(v));
  return n === null ? 0 : round2(Math.abs(n));
}

function cellDate(v: unknown): string {
  if (v instanceof Date && !isNaN(v.getTime())) {
    // Spreadsheet dates are local-midnight; UTC read-back shifts a
    // day east of Greenwich.
    return isoLocalDate(v);
  }
  if (typeof v === "number" && v > 20000 && v < 80000) {
    // Excel serial date.
    const d = new Date(Math.round((v - 25569) * 86400 * 1000));
    if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  }
  const parsed = parseDateToken(cellString(v));
  return parsed ? parsed.iso : "";
}

function kindFromCell(v: unknown): CandidateKind | null {
  const t = cellString(v).toLowerCase();
  if (/bill|expense|purchase|payable/.test(t)) return "bill";
  if (/invoice|receivable|sale/.test(t)) return "invoice";
  if (/payment|paid|receipt|transfer/.test(t)) return "payment";
  return null;
}

/** Turn a mapped grid into candidate records. `defaultKind` is used when no kind column exists. */
export function gridToCandidates(
  headers: string[],
  rows: unknown[][],
  columns: ImportColumn[],
  defaultKind: CandidateKind
): CandidateRecord[] {
  const col = (role: ColumnRole) => columns.find((c) => c.role === role)?.index ?? -1;
  const partyI = col("party");
  const dateI = col("date");
  const numberI = col("number");
  const descI = col("description");
  const subI = col("subtotal");
  const totalI = col("total");
  const statusI = col("status");
  const kindI = col("kind");
  // Per-tax columns (B2): role → component code, rate from the
  // header when stated ("GST (5%)"). The combined "tax" column, if
  // also present, cross-checks the split.
  const taxCols: { index: number; code: DocumentTaxCode; rate?: number }[] = (
    [
      ["gst", "GST"],
      ["hst", "HST"],
      ["pst", "PST"],
      ["rst", "RST"],
      ["qst", "QST"],
    ] as [ColumnRole, DocumentTaxCode][]
  )
    .map(([role, code]) => {
      const c = columns.find((x) => x.role === role);
      if (!c) return null;
      const rateMatch = (headers[c.index] ?? c.header).match(/(\d+(?:\.\d+)?)\s*%/);
      return { index: c.index, code, rate: rateMatch ? parseFloat(rateMatch[1]) / 100 : undefined };
    })
    .filter((x): x is { index: number; code: DocumentTaxCode; rate: number | undefined } => x !== null);
  const combinedTaxI = col("tax");
  const out: CandidateRecord[] = [];
  for (const r of rows) {
    if (r.every((c) => cellString(c) === "")) continue;
    const party = partyI >= 0 ? cellString(r[partyI]) : "";
    const date = dateI >= 0 ? cellDate(r[dateI]) : "";
    const number = numberI >= 0 ? cellString(r[numberI]) : "";
    const description = descI >= 0 ? cellString(r[descI]) : "";
    let subtotal = subI >= 0 ? cellMoney(r[subI]) : 0;
    let total = totalI >= 0 ? cellMoney(r[totalI]) : 0;
    const parts: DocumentTaxPart[] = taxCols.map((tc) => ({
      code: tc.code,
      amount: cellMoney(r[tc.index]),
      rate: tc.rate,
    }));
    const combinedTax = combinedTaxI >= 0 ? cellMoney(r[combinedTaxI]) : 0;
    // Subtotal not shown but total + tax are: subtotal is their
    // difference (document arithmetic, flagged below when used).
    const taxForSubtotal = round2(
      parts.reduce((s, p) => s + p.amount, 0) || combinedTax
    );
    let subtotalDerived = false;
    if (subtotal === 0 && total > 0 && taxForSubtotal > 0 && total > taxForSubtotal) {
      subtotal = round2(total - taxForSubtotal);
      subtotalDerived = true;
    }
    const tax = documentTaxComponents(parts, { subtotal, combined: combinedTax });
    const hst = tax.hst;
    if (total === 0 && subtotal > 0) total = round2(subtotal + hst);
    if (total === 0 && subtotal === 0 && hst === 0) {
      // Maybe the only money column is the total under another header.
      continue;
    }
    const statusRaw = statusI >= 0 ? cellString(r[statusI]).toLowerCase() : "";
    // "Unpaid" contains "paid" — test the unpaid forms FIRST or every
    // unpaid row would be marked Paid.
    const status: "Unpaid" | "Paid" = /unpaid|outstanding|overdue|not paid|balance due|amount due/i.test(statusRaw)
      ? "Unpaid"
      : /paid|settled|closed/i.test(statusRaw)
        ? "Paid"
        : "Unpaid";
    const kind = (kindI >= 0 ? kindFromCell(r[kindI]) : null) ?? defaultKind;
    const flags: string[] = [];
    if (!party) flags.push("Missing vendor/customer");
    if (!date) flags.push("Missing date");
    if (total <= 0) flags.push("Missing amount");
    if (subtotal > 0 && hst === 0) flags.push("No tax shown — saves as $0 tax unless you type it");
    if (tax.mismatch) {
      const splitSum = round2(parts.reduce((s, p) => s + p.amount, 0));
      flags.push(
        `Per-tax columns add to $${splitSum.toFixed(2)} but the combined tax column shows $${combinedTax.toFixed(2)} — kept as one exact unsplit amount; check the mapping`
      );
    }
    if (subtotalDerived) flags.push(`Subtotal worked out as total − tax ($${subtotal.toFixed(2)}) — check it`);
    if (subtotal > 0 && hst > 0 && Math.abs(round2(subtotal + hst) - total) > 0.02) {
      flags.push(`Subtotal + tax ($${(subtotal + hst).toFixed(2)}) doesn't match total ($${total.toFixed(2)})`);
    }
    out.push({
      kind,
      party,
      date,
      number,
      description: description || (party ? `${party} — ${kind}` : kind),
      subtotal,
      hst,
      taxComponents: tax.components.length > 0 ? tax.components : undefined,
      total,
      status,
      flags,
      confidence: flags.length === 0 ? "high" : flags.length <= 1 ? "medium" : "low",
      selected: flags.length === 0,
    });
  }
  return out;
}

/** Flag candidates that look like records already in the books. */
export function flagDuplicates(
  candidates: CandidateRecord[],
  existing: { kind: CandidateKind; party: string; number: string; total: number; label: string }[]
): CandidateRecord[] {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  return candidates.map((c) => {
    if (!c.number && !c.party) return c;
    const hit = existing.find(
      (e) =>
        e.kind === c.kind &&
        norm(e.party) === norm(c.party) &&
        e.number !== "" &&
        e.number.toLowerCase() === c.number.toLowerCase() &&
        Math.abs(e.total - c.total) < 0.02
    );
    if (hit) {
      return {
        ...c,
        flags: [...c.flags, `Possible duplicate of ${hit.label}`],
        duplicateOf: hit.label,
        selected: false,
      };
    }
    return c;
  });
}

/* ---------------- spreadsheets + CSV (SheetJS) ---------------- */

export interface SpreadsheetData {
  sheetNames: string[];
  sheet: string;
  headers: string[];
  rows: unknown[][];
}

/** Read an .xlsx/.xls/.csv file into a header row + data grid. */
export async function parseSpreadsheetFile(file: File): Promise<SpreadsheetData> {
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: "array", cellDates: true });
  // Pick the sheet with the most data rows.
  let best: { name: string; grid: unknown[][] } | null = null;
  for (const name of wb.SheetNames) {
    const grid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, defval: "", raw: true }) as unknown[][];
    const nonEmpty = grid.filter((r) => r.some((c) => cellString(c) !== ""));
    if (!best || nonEmpty.length > best.grid.length) best = { name, grid: nonEmpty };
  }
  if (!best || best.grid.length === 0) throw new Error("No readable rows found in that spreadsheet.");
  // Header row: first row with at least two text cells.
  let headerIdx = 0;
  for (let i = 0; i < Math.min(5, best.grid.length); i++) {
    const texts = best.grid[i].filter((c) => typeof c === "string" && (c as string).trim().length > 1);
    if (texts.length >= 2) {
      headerIdx = i;
      break;
    }
  }
  const headers = (best.grid[headerIdx] as unknown[]).map((h, i) => cellString(h) || `Column ${i + 1}`);
  const rows = best.grid.slice(headerIdx + 1);
  return { sheetNames: wb.SheetNames, sheet: best.name, headers, rows };
}

/* ---------------- PDF text extraction (pdf.js) ---------------- */

let pdfWorkerReady = false;
function ensurePdfWorker() {
  if (!pdfWorkerReady) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = "/pdfjs/pdf.worker.min.mjs";
    pdfWorkerReady = true;
  }
}

/** Extract the text of a PDF, page by page, lines in reading order. */
export async function parsePdfFile(file: File): Promise<string> {
  ensurePdfWorker();
  const buf = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  const pages: string[] = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    // Group items into lines by their y position (transform[5]).
    const lines = new Map<number, { x: number; str: string }[]>();
    for (const item of content.items) {
      if (!("str" in item) || !item.str) continue;
      const y = Math.round((item.transform?.[5] ?? 0) / 4);
      const x = item.transform?.[4] ?? 0;
      const arr = lines.get(y) ?? [];
      arr.push({ x, str: item.str });
      lines.set(y, arr);
    }
    const sorted = [...lines.entries()].sort((a, b) => b[0] - a[0]);
    pages.push(sorted.map(([, items]) => items.sort((a, b) => a.x - b.x).map((i) => i.str).join(" ").trim()).filter(Boolean).join("\n"));
  }
  return pages.join("\n\f\n");
}

/* ---------------- Word documents (mammoth) ---------------- */

/** Pull tables out of mammoth's HTML output as string grids. */
export function htmlTablesToGrids(html: string): string[][][] {
  const grids: string[][][] = [];
  const tableRe = /<table[\s\S]*?<\/table>/gi;
  let tm: RegExpExecArray | null;
  while ((tm = tableRe.exec(html)) !== null) {
    const grid: string[][] = [];
    const rowRe = /<tr[\s\S]*?<\/tr>/gi;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(tm[0])) !== null) {
      const cells: string[] = [];
      const cellRe = /<(td|th)[^>]*>([\s\S]*?)<\/\1>/gi;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rm[0])) !== null) {
        cells.push(cm[2].replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ").trim());
      }
      if (cells.length > 0) grid.push(cells);
    }
    if (grid.length > 0) grids.push(grid);
  }
  return grids;
}

export async function parseDocxFile(file: File): Promise<{ text: string; tables: string[][][] }> {
  const buf = await file.arrayBuffer();
  // mammoth's input reader only accepts {path} | {buffer} | {file} — its
  // types advertise {arrayBuffer} but the runtime rejects it with
  // "Could not find file in options", so Word import would always fail.
  // A Uint8Array works in the browser (no Node Buffer needed) and JSZip
  // accepts it.
  const bytes = new Uint8Array(buf);
  const [raw, html] = await Promise.all([
    mammoth.extractRawText({ buffer: bytes as unknown as Buffer }),
    mammoth.convertToHtml({ buffer: bytes as unknown as Buffer }),
  ]);
  return { text: raw.value, tables: htmlTablesToGrids(html.value) };
}

/* ---------------- free-text documents → candidates ---------------- */

/**
 * A PDF or Word document is usually one invoice/receipt or one bank
 * statement. A single invoice becomes one bill candidate; statement-like
 * text becomes one payment candidate per transaction line.
 */
export function documentTextToCandidates(text: string): CandidateRecord[] {
  const doc = parseInvoiceText(text);
  const hasInvoiceShape = doc.vendor.value !== "" && doc.total.value > 0;
  if (hasInvoiceShape) {
    const flags: string[] = [];
    if (doc.vendor.confidence === "low") flags.push("Vendor name is a guess — check it");
    if (!doc.date.value) flags.push("Missing date");
    if (doc.total.confidence === "low") flags.push("Total is uncertain — check it");
    if (doc.hst.note) flags.push(doc.hst.note);
    return [
      {
        kind: "bill",
        party: doc.vendor.value,
        date: doc.date.value,
        number: doc.number.value,
        description: doc.description.value || doc.vendor.value,
        subtotal: doc.subtotal.value,
        hst: doc.hst.value,
        taxComponents: doc.taxComponents,
        total: doc.total.value,
        status: doc.amountPaid.value > 0 && doc.amountPaid.value >= doc.total.value ? "Paid" : "Unpaid",
        flags,
        confidence: flags.length === 0 ? "medium" : "low",
        selected: true,
      },
    ];
  }
  const rows = parseStatementText(text);
  return rows.map((r) => ({
    kind: "payment" as CandidateKind,
    party: "",
    date: r.date,
    number: "",
    description: r.description,
    subtotal: 0,
    hst: 0,
    total: r.amount,
    status: "Unpaid" as const,
    flags: r.confidence === "low" ? ["Direction (in/out) is a guess — check it"] : [],
    confidence: r.confidence,
    selected: true,
  }));
}
