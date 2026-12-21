/**
 * Bookkeeping automation — pure functions, no browser APIs, unit-testable
 * in Node (like lib/extract.ts).
 *
 * What it does:
 *  - OFX statement parsing (banks that export .ofx / .qfx instead of CSV).
 *  - Automated transaction categorisation: keyword rules first, then
 *    rules LEARNED from the user's own past categorisations (a payee the
 *    user has categorised the same way twice or more wins over a keyword
 *    rule). Every result is a SUGGESTION — the UI shows it with its
 *    reason and confidence, and nothing posts until the user confirms.
 *  - Duplicate detection for imported rows (same amount, near date,
 *    similar description as something already in the books).
 *  - Recurring-transaction detection (same payee + amount, 3+ times,
 *    roughly regular spacing) with the next expected date.
 *  - Fuzzy ledger matching for unmatched statement lines (exact amount
 *    + near date scores highest; amount + description overlap scores
 *    lower — the user still confirms the match).
 */
import { parseDateToken, type ParsedStatementRow } from "./extract";
import { isoLocalDate, round2, type Account, type ColumnMappingProfile, type Invoice, type LearnedRule, type Vendor } from "./types";

/* ---------------- shared text helpers ---------------- */

/** Normalise a payee/description for grouping: lowercase, strip
    punctuation, drop filler words and common legal suffixes. */
export function normalizePayee(desc: string): string {
  return desc
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(ltd|inc|corp|corporation|company|co|llc|the|and|of|for|payment|pymt|transfer|trf|eft|pos|purchase|debit|credit|bill|inv|invoice)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** First two meaningful words of a normalised payee — the grouping key
    for learned rules and recurring detection. */
export function payeeKey(desc: string): string {
  return normalizePayee(desc).split(" ").filter(Boolean).slice(0, 2).join(" ");
}

function tokenOverlap(a: string, b: string): number {
  const ta = new Set(normalizePayee(a).split(" ").filter((w) => w.length > 2));
  const tb = new Set(normalizePayee(b).split(" ").filter((w) => w.length > 2));
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const w of ta) if (tb.has(w)) shared++;
  return shared / Math.max(ta.size, tb.size);
}

function daysBetween(a: string, b: string): number {
  return Math.abs(new Date(a + "T00:00:00").getTime() - new Date(b + "T00:00:00").getTime()) / 86400000;
}

/* ---------------- OFX parsing ---------------- */

/**
 * Parse an OFX / QFX bank statement (SGML-style OFX 1.x and the
 * XML-style OFX 2.x that most Canadian banks export). Returns the same
 * ParsedStatementRow shape as the CSV parser, so the import modal can
 * treat both identically. FITID present → high confidence, else medium.
 */
export function parseOfx(text: string): ParsedStatementRow[] {
  const rows: ParsedStatementRow[] = [];
  // OFX 1.x uses bare tags (<DTPOSTED>20261103) with no closing tags;
  // OFX 2.x closes them. Splitting on <STMTTRN> handles both.
  const blocks = text.split(/<STMTTRN>/i).slice(1);
  for (const block of blocks) {
    const chunk = block.split(/<\/STMTTRN>/i)[0];
    const tag = (name: string): string => {
      const m = chunk.match(new RegExp(`<${name}>([^<\\n]*)`, "i"));
      return m ? m[1].trim() : "";
    };
    const rawDate = tag("DTPOSTED");
    const d = rawDate ? parseDateToken(rawDate.slice(0, 8)) : null;
    // parseDateToken handles YYYYMMDD via its own patterns; fall back
    // to a direct YYYYMMDD read when it does not.
    let iso = d?.iso ?? "";
    if (!iso && /^\d{8}/.test(rawDate)) {
      iso = `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;
    }
    if (!iso) continue;
    const amtRaw = tag("TRNAMT").replace(/,/g, "");
    const amt = parseFloat(amtRaw);
    if (!isFinite(amt) || amt === 0) continue;
    const name = tag("NAME");
    const memo = tag("MEMO");
    const description = [name, memo].filter(Boolean).join(" — ").slice(0, 120) || "(no description)";
    const fitid = tag("FITID");
    rows.push({
      date: iso,
      description,
      amount: round2(Math.abs(amt)),
      kind: amt < 0 ? "debit" : "credit",
      confidence: fitid ? "high" : "medium",
      raw: `OFX ${fitid || ""} ${description}`.trim(),
    });
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

/* ---------------- auto-categorisation ---------------- */

export interface CategorySuggestion {
  account: string; // "code name" chart label, "" when no account exists
  category: string;
  confidence: "high" | "medium" | "low";
  reason: string;
  source: "learned" | "vendor" | "rule" | "default";
}

interface Rule {
  /** Which direction this rule may suggest for. The keyword rules
      were kind-blind: a credit (money in) from Rogers was suggested
      as "Telecom" against the first income account, and a learned /
      vendor EXPENSE account was offered for income lines (posting
      income to an expense account). Rules now declare their kind. */
  kind: "income" | "expense";
  match: RegExp;
  /** Substrings to look for in the live chart (first hit wins). */
  accountHints: string[];
  category: string;
  reason: string;
}

/** Keyword rules. They never invent an account: `accountHints` are
    matched against the user's LIVE chart, and when nothing matches the
    suggestion falls back to the first account of the right type. */
const RULES: Rule[] = [
  { kind: "income", match: /sales|revenue|client payment|customer payment|invoice paid/i, accountHints: ["Sales", "Revenue", "Service", "Consulting"], category: "Sales", reason: "Sales / customer-payment wording" },
  { kind: "income", match: /interest (earned|income|credit)/i, accountHints: ["Interest", "Other Income"], category: "Interest income", reason: "Interest-earned wording" },
  { kind: "income", match: /refund|rebate|grant|subsidy/i, accountHints: ["Other Income", "Revenue"], category: "Other income", reason: "Refund / grant wording" },
  { kind: "expense", match: /rogers|bell|telus|shaw|fido|koodo|freedom mobile|videotron/i, accountHints: ["Phone", "Internet", "Software"], category: "Telecom", reason: "Telecom provider name" },
  { kind: "expense", match: /hydro|toronto hydro|enbridge|union gas|water bill|aoda|electric/i, accountHints: ["Utilities", "Office"], category: "Utilities", reason: "Utility provider name" },
  { kind: "expense", match: /rent|landlord|property management|storage mart|public storage/i, accountHints: ["Rent", "Office"], category: "Rent", reason: "Rent / property wording" },
  { kind: "expense", match: /shell|petro.?canada|esso|imperial oil|canadian tire gas|ulp|fuel|gas station/i, accountHints: ["Travel", "Vehicle", "Office"], category: "Fuel", reason: "Fuel / gas station name" },
  { kind: "expense", match: /tim hortons|starbucks|mcdonald|uber eats|doordash|skip.?the.?dishes|restaurant|cafe|coffee|pizza|subway/i, accountHints: ["Travel", "Meals", "Office"], category: "Meals", reason: "Restaurant / food vendor" },
  { kind: "expense", match: /netflix|spotify|adobe|microsoft|google|zoom|slack|dropbox|github|aws|amazon web|openai|anthropic|notion|figma|canva/i, accountHints: ["Software", "Subscriptions"], category: "Software", reason: "Software / subscription vendor" },
  { kind: "expense", match: /amazon\.ca|amazon|walmart|costco|staples|office depot|best buy|canadian tire|home depot|ikea/i, accountHints: ["Office", "Supplies"], category: "Office supplies", reason: "Retail / office supplier" },
  { kind: "expense", match: /insurance|intact|aviva|td insurance|desjardins/i, accountHints: ["Insurance", "Office"], category: "Insurance", reason: "Insurer name" },
  { kind: "expense", match: /bank fee|service charge|monthly fee|overdraft|interest charge|nsf/i, accountHints: ["Bank", "Fees", "Office"], category: "Bank fees", reason: "Bank fee wording" },
  { kind: "expense", match: /payroll|salary|wages|ceridian|adp|dayforce/i, accountHints: ["Salaries", "Payroll"], category: "Payroll", reason: "Payroll wording" },
  { kind: "expense", match: /cra|canada revenue|tax|hst|gst|remittance/i, accountHints: ["Tax", "HST"], category: "Tax", reason: "Tax authority wording" },
  { kind: "expense", match: /air canada|westjet|porter|via rail|uber|lyft|taxi|hotel|airbnb|booking\.com|expedia/i, accountHints: ["Travel"], category: "Travel", reason: "Travel vendor" },
  { kind: "expense", match: /lawyer|legal|law firm|accountant|bookkeep|consulting fee/i, accountHints: ["Professional", "Legal", "Office"], category: "Professional fees", reason: "Professional-services wording" },
];

function resolveAccount(accounts: Account[], hints: string[], type: "Income" | "Expense"): string {
  for (const hint of hints) {
    const hit = accounts.find((a) => a.type === type && a.name.toLowerCase().includes(hint.toLowerCase()));
    if (hit) return `${hit.code} ${hit.name}`;
  }
  const first = accounts.find((a) => a.type === type);
  return first ? `${first.code} ${first.name}` : "";
}

/** Expense category → account hints, for the manual expense form. The
    form's category is free text and the account used to sit on the
    first expense account in the chart ("5000 Salaries & Wages"), so a
    "Meals" expense silently posted to Salaries & Wages. Hints are
    matched against the LIVE chart labels ("code name"), first hit wins;
    an unknown category returns "" so the form leaves the account
    untouched instead of guessing. */
/** Word-boundary regexes throughout: bare substrings misfire ("cell"
    inside "Miscellaneous"). Plurals are allowed; a category that
    matches nothing returns "" so the form leaves the account alone. */
const EXPENSE_CATEGORY_HINTS: [RegExp, string[]][] = [
  [/\bmeals?\b|\bfood\b|\brestaurants?\b|\bdining\b|\blunch\b|\bdinner\b|\bcoffee\b/i, ["Meals", "Travel", "Office"]],
  [/\btravel\b|\bhotels?\b|\bflights?\b|\bairfare\b|\btaxi\b|\buber\b|\blyft\b|\bfuel\b|\bvehicle\b|\bmileage\b/i, ["Travel", "Vehicle", "Office"]],
  [/\bsoftware\b|\bsubscriptions?\b|\bsaas\b|\bcloud\b/i, ["Software", "Subscriptions"]],
  [/\boffice\b|\bsupplies\b|\bstationery\b/i, ["Office", "Supplies"]],
  [/\brent\b|\bhousing\b|\blease\b|\blandlord\b/i, ["Rent", "Office"]],
  [/\btelecom\b|\bphone\b|\binternet\b|\bmobile\b|\bcell\b/i, ["Phone", "Internet", "Software"]],
  [/\butilit(?:y|ies)\b|\bhydro\b|\belectric\b|\bwater\b/i, ["Utilities", "Office"]],
  [/\bpayroll\b|\bsalar(?:y|ies)\b|\bwages?\b/i, ["Salaries", "Payroll"]],
  [/\bcontractors?\b|\bfreelance\b/i, ["Contractor", "Salaries"]],
  [/\bprofessional\b|\blegal\b|\blawyer\b|\baccounting\b|\bbookkeep\w*\b|\bconsult\w*\b/i, ["Professional", "Legal", "Office"]],
  [/\binsurance\b/i, ["Insurance", "Office"]],
  [/\bbank\b/i, ["Bank", "Office"]],
  [/\btax\b|\bhst\b|\bgst\b|\bcra\b/i, ["Tax", "HST"]],
];

/** Account label ("code name") for a typed expense category, resolved
    against the live chart labels. "" when the category is unknown. */
export function accountForExpenseCategory(category: string, expenseAccounts: string[]): string {
  const c = category.trim();
  if (!c) return "";
  for (const [re, hints] of EXPENSE_CATEGORY_HINTS) {
    if (!re.test(c)) continue;
    for (const hint of hints) {
      const hit = expenseAccounts.find((a) => a.toLowerCase().includes(hint.toLowerCase()));
      if (hit) return hit;
    }
    return "";
  }
  return "";
}

/**
 * Suggest an account + category for one imported line. Learned rules
 * (built from the user's own past categorisations, 2+ hits) beat
 * vendor defaults (a vendor the user gave a default account); vendor
 * defaults beat keyword rules; keyword rules beat the plain default.
 * The caller must show the suggestion with its reason and let the
 * user change it — nothing here ever posts on its own.
 */
export function suggestCategory(
  description: string,
  kind: "income" | "expense",
  accounts: Account[],
  learned: LearnedRule[] = [],
  vendors: Vendor[] = []
): CategorySuggestion {
  const type: "Income" | "Expense" = kind === "income" ? "Income" : "Expense";
  const key = payeeKey(description);
  // A learned/vendor account only counts when it is the right TYPE
  // for this line's direction — an expense account learned from
  // money-out lines must never be suggested for money in (and the
  // reverse). Unknown labels (account deleted/renamed) don't count.
  const accountIsType = (label: string) =>
    accounts.some((a) => a.type === type && `${a.code} ${a.name}` === label);
  const learnedHit = learned.find(
    (r) => r.hits >= 2 && key !== "" && accountIsType(r.account) &&
      (key === r.payee || key.startsWith(r.payee) || r.payee.startsWith(key))
  );
  if (learnedHit && learnedHit.account) {
    return {
      account: learnedHit.account,
      category: learnedHit.category,
      confidence: "high",
      reason: `You categorised “${learnedHit.payee}” this way ${learnedHit.hits} times before`,
      source: "learned",
    };
  }
  /* Vendor defaults: the statement line names a vendor the user gave a
     default account. Match on the payee key, or on the vendor's first
     name token appearing in the description (bank lines rarely spell
     the full vendor name the way the user wrote it). */
  if (key !== "") {
    const descNorm = normalizePayee(description);
    const vHit = vendors.find((v) => {
      if (!v.defaultAccount || !accountIsType(v.defaultAccount)) return false;
      const vKey = payeeKey(v.name);
      if (!vKey) return false;
      const vFirst = normalizePayee(v.name).split(" ").filter(Boolean)[0] ?? "";
      return (
        key === vKey ||
        key.startsWith(vKey) ||
        vKey.startsWith(key) ||
        (vFirst.length > 2 && descNorm.split(" ").includes(vFirst))
      );
    });
    if (vHit?.defaultAccount) {
      return {
        account: vHit.defaultAccount,
        category: vHit.category ?? "",
        confidence: "high",
        reason: `Vendor “${vHit.name}” defaults to this account`,
        source: "vendor",
      };
    }
  }
  for (const rule of RULES) {
    if (rule.kind === kind && rule.match.test(description)) {
      return {
        account: resolveAccount(accounts, rule.accountHints, type),
        category: rule.category,
        confidence: "medium",
        reason: rule.reason,
        source: "rule",
      };
    }
  }
  return {
    account: resolveAccount(accounts, [], type),
    category: kind === "income" ? "Income" : "General",
    confidence: "low",
    reason: "No matching rule — first account of this type; check it",
    source: "default",
  };
}

/**
 * Build learned rules from the user's own history: group past
 * transactions / expenses / bills by payee key and keep the account
 * each payee was most often posted to (2+ times only).
 */
export function learnRulesFromHistory(
  items: { description: string; account: string; category: string }[]
): LearnedRule[] {
  const byPayee = new Map<string, Map<string, { account: string; category: string; hits: number }>>();
  for (const it of items) {
    const key = payeeKey(it.description);
    if (!key || !it.account) continue;
    const inner = byPayee.get(key) ?? new Map();
    const cur = inner.get(it.account) ?? { account: it.account, category: it.category, hits: 0 };
    cur.hits++;
    if (it.category) cur.category = it.category;
    inner.set(it.account, cur);
    byPayee.set(key, inner);
  }
  const out: LearnedRule[] = [];
  for (const [payee, accounts] of byPayee) {
    const best = [...accounts.values()].sort((a, b) => b.hits - a.hits)[0];
    if (best.hits >= 2) {
      out.push({ id: `lr-${payee.replace(/[^a-z0-9]/g, "-")}`, payee, account: best.account, category: best.category, hits: best.hits, lastUsed: isoLocalDate(new Date()) });
    }
  }
  return out.sort((a, b) => b.hits - a.hits);
}

/** Merge freshly learned rules into the stored list (hits add up). */
export function mergeLearnedRules(existing: LearnedRule[], fresh: LearnedRule[]): LearnedRule[] {
  const map = new Map<string, LearnedRule>();
  for (const r of existing) map.set(r.payee, { ...r });
  for (const r of fresh) {
    const cur = map.get(r.payee);
    if (cur) {
      cur.hits += r.hits;
      cur.lastUsed = r.lastUsed;
      // The user's most recent categorisation wins the account.
      cur.account = r.account;
      cur.category = r.category;
    } else {
      map.set(r.payee, { ...r });
    }
  }
  return [...map.values()].sort((a, b) => b.hits - a.hits);
}

/* ---------------- saved column-mapping profiles ---------------- */

export type MappingRole = ColumnMappingProfile["mapping"][number]["role"];

/** Snapshot the current column mapping for saving as a profile.
    Each entry records WHICH occurrence of its header it is (0-based,
    case-insensitive): a bank file with two "Amount" columns (debit
    and credit) saved by header name alone collapsed to one role on
    re-apply, and the second column was forced to Ignore. */
export function mappingProfileEntries(
  columns: { header: string; role: MappingRole }[]
): ColumnMappingProfile["mapping"] {
  const seen = new Map<string, number>();
  return columns.map((c) => {
    const key = c.header.trim().toLowerCase();
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    return { header: c.header, role: c.role, occurrence };
  });
}

/** Apply a saved mapping profile to a file's columns, matching each
    column to the profile entry for the same header occurrence.
    Profiles saved before occurrence existed derive it from entry
    order among same-header entries, so an old two-"Amount" profile
    still maps debit/credit to the right columns. A role claimed by
    two columns keeps the first and ignores the second (the rule the
    per-column picker enforces); columns the profile doesn't name
    keep their guessed role. */
export function applyMappingProfile<C extends { header: string; role: MappingRole }>(
  columns: C[],
  profile: ColumnMappingProfile
): C[] {
  const byOccurrence = new Map<string, MappingRole>();
  const profileSeen = new Map<string, number>();
  for (const m of profile.mapping) {
    const key = m.header.trim().toLowerCase();
    const derived = profileSeen.get(key) ?? 0;
    profileSeen.set(key, derived + 1);
    byOccurrence.set(`${key}#${m.occurrence ?? derived}`, m.role);
  }
  const seenRoles = new Set<MappingRole>();
  const columnSeen = new Map<string, number>();
  return columns.map((c) => {
    const key = c.header.trim().toLowerCase();
    const occurrence = columnSeen.get(key) ?? 0;
    columnSeen.set(key, occurrence + 1);
    const role = byOccurrence.get(`${key}#${occurrence}`);
    if (!role) {
      if (c.role !== "ignore") seenRoles.add(c.role);
      return c;
    }
    if (role === "ignore" || seenRoles.has(role)) return { ...c, role: "ignore" as const };
    seenRoles.add(role);
    return { ...c, role };
  });
}

/* ---------------- duplicate detection ---------------- */

export interface DuplicateFlag {
  index: number;
  matchLabel: string;
  reason: string;
}

/**
 * Flag imported rows that look like something already in the books:
 * same amount (to the cent), date within 2 days, and a description
 * that shares most of its words. The UI deselects flagged rows and
 * shows the reason — the user can still re-tick one.
 */
export function findDuplicates(
  rows: { date: string; description: string; amount: number }[],
  existing: { date: string; description: string; amount: number; label: string }[]
): DuplicateFlag[] {
  const flags: DuplicateFlag[] = [];
  rows.forEach((r, i) => {
    const hit = existing.find(
      (e) =>
        Math.abs(e.amount - r.amount) < 0.005 &&
        daysBetween(e.date, r.date) <= 2 &&
        tokenOverlap(e.description, r.description) >= 0.5
    );
    if (hit) {
      flags.push({ index: i, matchLabel: hit.label, reason: `Same amount on a nearby date as ${hit.label}` });
    }
  });
  return flags;
}

/* ---------------- recurring transactions ---------------- */

export interface RecurringSuggestion {
  id: string;
  payee: string;
  description: string;
  amount: number;
  kind: "income" | "expense";
  account: string;
  category: string;
  frequency: "weekly" | "biweekly" | "monthly" | "irregular";
  occurrences: number;
  lastDate: string;
  nextDate: string;
  medianGapDays: number;
}

/**
 * Find transactions that repeat: same payee key + same amount (within
 * 1%) + same kind, 3 or more times. The next expected date is the last
 * date plus the median gap between occurrences.
 */
export function detectRecurring(
  items: { date: string; description: string; amount: number; kind: "income" | "expense"; account: string; category: string }[]
): RecurringSuggestion[] {
  const groups = new Map<string, typeof items>();
  for (const it of items) {
    const key = payeeKey(it.description);
    if (!key) continue;
    const gkey = `${key}|${Math.round(it.amount)}|${it.kind}`;
    const g = groups.get(gkey) ?? [];
    g.push(it);
    groups.set(gkey, g);
  }
  const out: RecurringSuggestion[] = [];
  for (const g of groups.values()) {
    if (g.length < 3) continue;
    const sorted = [...g].sort((a, b) => a.date.localeCompare(b.date));
    const gaps: number[] = [];
    for (let i = 1; i < sorted.length; i++) gaps.push(daysBetween(sorted[i - 1].date, sorted[i].date));
    gaps.sort((a, b) => a - b);
    const medianGap = gaps[Math.floor(gaps.length / 2)];
    const frequency: RecurringSuggestion["frequency"] =
      medianGap >= 6 && medianGap <= 8 ? "weekly" : medianGap >= 12 && medianGap <= 16 ? "biweekly" : medianGap >= 25 && medianGap <= 35 ? "monthly" : "irregular";
    if (frequency === "irregular") continue;
    const last = sorted[sorted.length - 1];
    const next = new Date(last.date + "T00:00:00");
    next.setDate(next.getDate() + medianGap);
    const first = sorted[0];
    out.push({
      id: `rec-${payeeKey(first.description).replace(/[^a-z0-9]/g, "-")}-${Math.round(first.amount)}`,
      payee: payeeKey(first.description),
      description: first.description,
      amount: round2(first.amount),
      kind: first.kind,
      account: last.account,
      category: last.category,
      frequency,
      occurrences: sorted.length,
      lastDate: last.date,
      nextDate: isoLocalDate(next),
      medianGapDays: medianGap,
    });
  }
  return out.sort((a, b) => a.nextDate.localeCompare(b.nextDate));
}

/* ---------------- recurring invoices ---------------- */

export interface RecurringInvoiceSuggestion {
  id: string;
  customerId: string;
  customerName: string;
  /** First line's description — the pattern the invoices repeat. */
  description: string;
  amount: number; // invoice total
  frequency: "weekly" | "biweekly" | "monthly" | "irregular";
  occurrences: number;
  lastDate: string;
  nextDate: string;
  medianGapDays: number;
  /** The most recent invoice — the template "Create next invoice" copies. */
  templateInvoiceId: string;
}

/**
 * Find invoices that repeat: same customer + same first-line
 * description pattern + same total, 3 or more times, roughly regular
 * spacing. Mirrors detectRecurring, but groups by customer as well —
 * two customers billed the same amount for the same work are not the
 * same recurring invoice.
 */
export function detectRecurringInvoices(
  invoices: Invoice[],
  customerName: (id: string) => string
): RecurringInvoiceSuggestion[] {
  const groups = new Map<string, Invoice[]>();
  for (const inv of invoices) {
    const key = payeeKey(inv.lines[0]?.desc ?? "");
    if (!key) continue;
    const gkey = `${inv.customerId}|${key}|${Math.round(inv.total)}`;
    const g = groups.get(gkey) ?? [];
    g.push(inv);
    groups.set(gkey, g);
  }
  const out: RecurringInvoiceSuggestion[] = [];
  for (const g of groups.values()) {
    if (g.length < 3) continue;
    const sorted = [...g].sort((a, b) => a.date.localeCompare(b.date));
    const gaps: number[] = [];
    for (let i = 1; i < sorted.length; i++) gaps.push(daysBetween(sorted[i - 1].date, sorted[i].date));
    gaps.sort((a, b) => a - b);
    const medianGap = gaps[Math.floor(gaps.length / 2)];
    const frequency: RecurringInvoiceSuggestion["frequency"] =
      medianGap >= 6 && medianGap <= 8 ? "weekly" : medianGap >= 12 && medianGap <= 16 ? "biweekly" : medianGap >= 25 && medianGap <= 35 ? "monthly" : "irregular";
    if (frequency === "irregular") continue;
    const last = sorted[sorted.length - 1];
    const next = new Date(last.date + "T00:00:00");
    next.setDate(next.getDate() + medianGap);
    out.push({
      id: `recinv-${last.customerId}-${payeeKey(last.lines[0]?.desc ?? "").replace(/[^a-z0-9]/g, "-")}-${Math.round(last.total)}`,
      customerId: last.customerId,
      customerName: customerName(last.customerId),
      description: last.lines[0]?.desc ?? "",
      amount: round2(last.total),
      frequency,
      occurrences: sorted.length,
      lastDate: last.date,
      nextDate: isoLocalDate(next),
      medianGapDays: medianGap,
      templateInvoiceId: last.id,
    });
  }
  return out.sort((a, b) => a.nextDate.localeCompare(b.nextDate));
}

/* ---------------- fuzzy ledger matching ---------------- */

export interface LedgerMatchSuggestion {
  ledgerId: string;
  confidence: "high" | "medium" | "low";
  reason: string;
  score: number;
}

/**
 * Rank ledger entries as possible matches for one unmatched statement
 * line. Exact amount + date within 3 days is high confidence; amount
 * within $0.50 with a similar description, or an exact amount with a
 * date up to 7 days away, is medium. Anything weaker is not suggested.
 */
export function suggestLedgerMatches(
  line: { date: string; description: string; amount: number },
  ledger: { id: string; date: string; description: string; debit: number; credit: number }[],
  alreadyUsed: Set<string> = new Set()
): LedgerMatchSuggestion[] {
  const scored: LedgerMatchSuggestion[] = [];
  for (const l of ledger) {
    if (alreadyUsed.has(l.id)) continue;
    const net = round2(l.debit - l.credit);
    const amountDiff = Math.abs(net - line.amount);
    const dateDiff = daysBetween(l.date, line.date);
    const overlap = tokenOverlap(l.description, line.description);
    let score = 0;
    if (amountDiff < 0.005) score += 50;
    else if (amountDiff <= 0.5) score += 30;
    else continue; // amount must be (near-)exact — a wrong amount is never a match
    if (dateDiff <= 3) score += 25;
    else if (dateDiff <= 7) score += 15;
    else continue;
    score += Math.round(overlap * 25);
    if (score < 65) continue;
    scored.push({
      ledgerId: l.id,
      confidence: score >= 90 ? "high" : score >= 75 ? "medium" : "low",
      reason:
        amountDiff < 0.005
          ? `Exact ${line.amount >= 0 ? "credit" : "debit"} of ${Math.abs(line.amount).toFixed(2)}, ${dateDiff === 0 ? "same day" : `${dateDiff} day${dateDiff === 1 ? "" : "s"} apart`}${overlap >= 0.5 ? ", similar description" : ""}`
          : `Amount within $0.50, ${dateDiff} days apart, similar description`,
      score,
    });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 3);
}
