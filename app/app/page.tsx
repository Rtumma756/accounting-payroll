"use client";

import { cloneElement, Fragment, isValidElement, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactElement, type ReactNode } from "react";
import type {
  Account,
  AppData,
  Attachment,
  BankStatement,
  Bill,
  Budget,
  ColumnMappingProfile,
  Customer,
  Employee,
  Expense,
  Invoice,
  InvoiceLine,
  LearnedRule,
  LedgerEntry,
  PayRun,
  PayStub,
  PeriodLock,
  Product,
  ProfileDetails,
  ProfileKey,
  ReconRecord,
  RevSchedule,
  SavedReport,
  SavedReportType,
  Scenario,
  TaxComponent,
  Txn,
  Vendor,
} from "@/lib/types";
import { fmt, HST_RATE, isoLocalDate, round2, uid } from "@/lib/types";
import { billTaxComponents, billTotals, calcTax, componentsLabel, componentsTotal, customerProvince, defaultTaxModeId, exactTaxComponents, expenseComponentSplit, expenseFormSplit, hstFilingDue, invoiceTotals, isSplitComponents, isUnsplitComponents, ocrHstDefaults, placeOfSupplyTaxModeId, provincialLineOf, federalLineOf, safeAmount, storedExpenseComponentSplit, storedHstOverride, taxModeById, unsplitComponent, TAX_MODES } from "@/lib/tax";
import { dataUrlBytes, formatBytes, makeAttachment, processImageFile } from "@/lib/attachments";
import {
  parseBankCsv,
  bankCsvRowsWithMapping,
  parseInvoiceText,
  parseStatementText,
  type CsvColumn,
  type ParsedInvoiceDoc,
  type ParsedStatementRow,
} from "@/lib/extract";
import { runOcr } from "@/lib/ocr";
import {
  detectColumns,
  documentTextToCandidates,
  flagDuplicates,
  gridToCandidates,
  parseDocxFile,
  parsePdfFile,
  parseSpreadsheetFile,
  type CandidateKind,
  type CandidateRecord,
  type ColumnRole,
  type ImportColumn,
} from "@/lib/importers";
import { supabase, supabaseConfigured } from "@/lib/supabase";
import { idbDeleteGuest, idbGetGuest, idbPutGuest } from "@/lib/idb";
import { clearCloudData, cloudUsedLegacyFallback, loadCloudData, normalizeAppData, saveCloudData } from "@/lib/cloud";
import { DebouncedSyncScheduler } from "@/lib/sync-scheduler";
import {
  accountLocalKey,
  canLoadBooks,
  canSyncCloud,
  cloudSyncBlockKey,
  effectiveUserId,
  guestKey,
  hasLegacyBookRecords,
  isGuestEntry,
  legacyLocalKey,
  legacyOwnerKey,
  payrollGuestBlocked as payrollGuestBlockedFor,
  saveTarget,
  shouldOfferLegacyMigration,
  type EnteredAs,
} from "@/lib/entry";
import { isPaymentLine, paymentRefFor, reverseRefLines } from "@/lib/ledger";
import { emptyData } from "@/lib/seed";
import { applyDraftDetails, applyOnboardingDraft, defaultDraft, isFreshBooks, localToday, BUSINESS_TYPES, PROVINCES } from "@/lib/onboarding";
import {
  accountBalance,
  accountBalanceAsOf,
  balanceByName as balanceByNameLib,
  bankLabel,
  cashBalance,
  ensureAccount,
  invoiceTaxLines,
  isBankCode,
  payablesLabel,
  periodActivity,
  purchaseTaxLines,
  receivablesLabel,
  revenueLabel,
  taxSummary,
  type TaxSummary,
} from "@/lib/accounts";
import { OnboardingWizard, DateField, IncorporationDocsEditor } from "../onboarding-wizard";
import Genie from "../../components/Genie";
import type { GenieContext } from "@/lib/genie";
import type { OnboardingDraft } from "@/lib/types";
import type { User } from "@supabase/supabase-js";
import { grossFor, payRunTotals, refreshPayRun, remittanceDueDate, defaultAccounts, seedCompany, seedPersonal, stubForAdjusted, ytdForEmployee } from "@/lib/seed";
import { resolveInvoiceRef } from "@/lib/deeplink";
import {
  accountForExpenseCategory,
  applyMappingProfile as applyMappingProfileToColumns,
  mappingProfileEntries,
  detectRecurring,
  detectRecurringInvoices,
  findDuplicates,
  learnRulesFromHistory,
  mergeLearnedRules,
  parseOfx,
  payeeKey,
  suggestCategory,
  suggestLedgerMatches,
  type CategorySuggestion,
  type RecurringInvoiceSuggestion,
  type RecurringSuggestion,
} from "@/lib/automation";

type Tab =
  | "overview"
  | "sales"
  | "expenses"
  | "books"
  | "payroll"
  | "planning"
  | "revenue"
  | "bank-feeds"
  | "automation"
  | "recon"
  | "reports"
  | "setup";

/** Every tab id, in nav order — the ?tab= deep link is validated against this. */
const TABS: readonly Tab[] = [
  "overview",
  "sales",
  "expenses",
  "books",
  "payroll",
  "planning",
  "revenue",
  "bank-feeds",
  "automation",
  "recon",
  "reports",
  "setup",
];

type ModalState =
  | { kind: "customer"; id?: string }
  | { kind: "vendor"; id?: string }
  | { kind: "product"; id?: string }
  | { kind: "account"; id?: string }
  | { kind: "employee"; id?: string }
  | { kind: "invoice"; id?: string }
  | { kind: "bill"; id?: string }
  | { kind: "expense"; id?: string }
  | { kind: "txn" }
  | { kind: "journal" }
  | { kind: "rev-schedule" }
  | { kind: "statement-import" }
  | { kind: "payroll-run" }
  | { kind: "import-records" };

type DocState = { kind: "invoice"; id: string } | { kind: "bill"; id: string } | { kind: "stub"; runId: string; employeeId: string };

/* Browser-copy keys (see lib/entry.ts):
   - account books: `ap-<userid>-<profile>-v1`, scoped to the account
     so one account can never fall back to another account's copy;
   - guest books: IndexedDB (lib/idb.ts) under `ap-guest-<profile>-v1`
     with a sessionStorage mirror under the same key — a guest must
     never see the stored account's books, and guest books never leak
     into (or out of) an account. IndexedDB survives closing the tab;
     the mirror is the fallback when IndexedDB is unavailable. A fresh
     guest entry is empty; demo data only arrives through the explicit
     "Load demo data" button in Setup;
   - legacy `ap-<profile>-v1`: the pre-scoping copy. Read ONLY to
     offer migration to a fresh account when it is unclaimed or
     claimed by that same account (shouldOfferLegacyMigration);
     never written again, never used as a load fallback. */

/** The sessionStorage mirror — the old guest store, kept as the
    fallback when IndexedDB is unavailable. */
function loadGuestProfileFromSession(p: ProfileKey): AppData | null {
  try {
    const raw = sessionStorage.getItem(guestKey(p));
    if (raw) return ensureDefaultChart(normalizeAppData(JSON.parse(raw) as AppData));
  } catch {
    /* no usable mirror */
  }
  return null;
}

/** Guest books: IndexedDB first, sessionStorage mirror second, empty
    books when neither has anything. Never throws — a guest always
    gets books to work with. */
async function loadGuestProfile(p: ProfileKey): Promise<AppData> {
  try {
    const raw = await idbGetGuest(guestKey(p));
    if (raw) return ensureDefaultChart(normalizeAppData(JSON.parse(raw) as AppData));
  } catch {
    /* IndexedDB unavailable — fall through to the mirror */
  }
  return loadGuestProfileFromSession(p) ?? emptyData(p);
}

/** This account's own browser copy only — no seeding, no legacy or
    other-account fallback. Null when this account has no copy here. */
function readAccountProfile(userId: string, p: ProfileKey): AppData | null {
  try {
    const raw = localStorage.getItem(accountLocalKey(userId, p));
    if (raw) return ensureDefaultChart(normalizeAppData(JSON.parse(raw) as AppData));
  } catch {
    /* ignore */
  }
  return null;
}

function writeAccountProfile(userId: string, p: ProfileKey, d: AppData): void {
  try {
    localStorage.setItem(accountLocalKey(userId, p), JSON.stringify(d));
  } catch {
    /* ignore — cloud copy is the source of truth */
  }
}

/** Books saved before the default chart existed (empty accounts, no
    postings yet) get the standard chart on load. The chart is
    structure, not figures, so seeding it never changes any balance —
    and a user who already has ledger entries keeps exactly the chart
    they have. */
function ensureDefaultChart(d: AppData): AppData {
  if (d.accounts.length === 0 && isFreshBooks(d)) {
    d.accounts = defaultAccounts();
  }
  return d;
}

/** Legacy pre-scoping browser copy, for the migration offer only. */
function readLegacyProfile(p: ProfileKey): AppData | null {
  try {
    const raw = localStorage.getItem(legacyLocalKey(p));
    if (raw) return normalizeAppData(JSON.parse(raw) as AppData);
  } catch {
    /* ignore */
  }
  return null;
}

function readLegacyOwner(p: ProfileKey): string | null {
  try {
    return localStorage.getItem(legacyOwnerKey(p));
  } catch {
    return null;
  }
}

/**
 * Fail-closed legacy claim: the first account session after scoping
 * claims an unclaimed legacy copy, so it can never later be offered
 * to a different fresh account on this shared browser. The legacy
 * books themselves are left untouched.
 */
function claimLegacyFor(userId: string, p: ProfileKey): void {
  try {
    if (localStorage.getItem(legacyLocalKey(p)) && !localStorage.getItem(legacyOwnerKey(p))) {
      localStorage.setItem(legacyOwnerKey(p), userId);
    }
  } catch {
    /* ignore */
  }
}

/** Remove the legacy copy + claim (migration accepted or declined). */
function removeLegacyProfile(p: ProfileKey): void {
  try {
    localStorage.removeItem(legacyLocalKey(p));
    localStorage.removeItem(legacyOwnerKey(p));
  } catch {
    /* ignore */
  }
}

/** Next invoice number for these books (INV-1001, INV-1002, …) — the
    highest numeric invoice number plus one, never below 1001. */
function nextInvoiceNumber(invoices: Invoice[]): string {
  const nums = invoices.map((i) => parseInt(i.number.replace(/\D/g, ""), 10) || 0);
  return `INV-${Math.max(1000, ...nums) + 1}`;
}

function monthLabel(iso: string): string {
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString("en-CA", { month: "short", year: "numeric" });
}

function dateLabel(iso: string): string {
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString("en-CA", { year: "numeric", month: "short", day: "numeric" });
}

/** [start, end] ISO dates covered by a budget line. */
function budgetRange(b: { period: "monthly" | "annual"; year: number; month?: number }): [string, string] {
  if (b.period === "annual") return [`${b.year}-01-01`, `${b.year}-12-31`];
  const m = b.month ?? 0;
  const last = new Date(b.year, m + 1, 0).getDate();
  const mm = String(m + 1).padStart(2, "0");
  return [`${b.year}-${mm}-01`, `${b.year}-${mm}-${String(last).padStart(2, "0")}`];
}

function monthName(m: number): string {
  return ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][m] ?? "";
}

/* ---------- reusable interactive bits ---------- */

function useSortFilter<T>() {
  const [query, setQuery] = useState("");
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<1 | -1>(1);
  const toggleSort = (key: string) => {
    if (sortKey === key) setSortDir((d) => (d === 1 ? -1 : 1));
    else {
      setSortKey(key);
      setSortDir(1);
    }
  };
  const apply = (list: T[], search: (x: T) => string, get: (x: T, key: string) => string | number) => {
    const q = query.trim().toLowerCase();
    const out = q ? list.filter((x) => search(x).toLowerCase().includes(q)) : [...list];
    if (sortKey) {
      out.sort((a, b) => {
        const va = get(a, sortKey);
        const vb = get(b, sortKey);
        if (va < vb) return -1 * sortDir;
        if (va > vb) return 1 * sortDir;
        return 0;
      });
    }
    return out;
  };
  return { query, setQuery, sortKey, sortDir, toggleSort, apply };
}

function SortTh({
  label,
  k,
  sortKey,
  sortDir,
  onSort,
  className,
}: {
  label: string;
  k: string;
  sortKey: string | null;
  sortDir: 1 | -1;
  onSort: (k: string) => void;
  className?: string;
}) {
  return (
    <th
      className={`sortable ${className ?? ""}`}
      onClick={() => onSort(k)}
      aria-sort={sortKey === k ? (sortDir === 1 ? "ascending" : "descending") : undefined}
    >
      {label} {sortKey === k ? (sortDir === 1 ? "▲" : "▼") : ""}
    </th>
  );
}

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <input
      type="search"
      className="form-control form-control-sm"
      style={{ maxWidth: 260 }}
      placeholder={placeholder}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      aria-label="Search table"
    />
  );
}

function Sparkline({ data, color = "#14608a", width = 120, height = 32 }: { data: number[]; color?: string; width?: number; height?: number }) {
  if (data.length < 2) return null;
  const max = Math.max(...data);
  const min = Math.min(...data);
  const range = max - min || 1;
  const pts = data
    .map((v, i) => `${(i / (data.length - 1)) * width},${height - 2 - ((v - min) / range) * (height - 4)}`)
    .join(" ");
  return (
    <svg width={width} height={height} role="img" aria-label="Trend sparkline" className="d-block mt-1">
      <polyline points={pts} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/** Compact money for chart labels: "$107K" instead of "$106,518.10".
    Full values stay in the <title> tooltips and in the tables below the
    chart — the bar label only has to be readable at a glance. */
function fmtCompact(n: number): string {
  const v = round2(n);
  if (v === 0) return "$0";
  const abs = Math.abs(v);
  if (abs >= 1000) return `${v < 0 ? "-" : ""}$${(abs / 1000).toLocaleString("en-CA", { maximumFractionDigits: 1 })}K`;
  return fmt(v);
}

/** Cash-flow chart, money in vs money out by month.
 *
 * Benchmark (DocketCA "Matter financial intelligence", Dec 5, 2026):
 * every bar needs a legible label at 390px and every axis needs units.
 * The old chart used a fixed 640-wide viewBox scaled down by CSS, so at
 * 390px its text rendered ~8px tall and the In/Out value labels collided
 * on top of each other and the bars. This version measures its own
 * container (ResizeObserver, same mount-then-measure pattern as the
 * `today` placeholder) and draws in real pixels, so fonts stay 11px at
 * any width; the y-axis carries $ tick labels, and value labels get a
 * background-coloured halo (paint-order stroke) so red text never sits
 * unreadably on the green bar. */
function CashFlowChart({ data: allData }: { data: { month: string; inn: number; out: number }[] }) {
  // Last 6 months with activity only (premium phone-legibility pass).
  const data = allData.slice(-6);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [w, setW] = useState(640);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => setW(Math.max(280, Math.round(el.getBoundingClientRect().width)));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = 220;
  const PAD_L = 48; // room for the $ axis labels
  const PAD_R = 10;
  const PAD_T = 18; // room for the value label above the tallest bar
  const PAD_B = 26; // room for the month labels
  const plotW = w - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const max = Math.max(...data.flatMap((d) => [d.inn, d.out]), 1);
  const y = (v: number) => PAD_T + plotH - (v / max) * plotH;
  const slotW = plotW / data.length;
  const barW = Math.max(4, Math.min(30, slotW / 2 - 6));
  // With many months the month labels would collide — show every nth.
  const labelEvery = Math.max(1, Math.ceil(data.length / 6));
  const totalIn = round2(data.reduce((s, d) => s + d.inn, 0));
  const totalOut = round2(data.reduce((s, d) => s + d.out, 0));
  const halo = { paintOrder: "stroke" as const, stroke: "var(--bs-body-bg)", strokeWidth: 3, strokeLinejoin: "round" as const };
  return (
    <div ref={wrapRef}>
      <svg
        width={w}
        height={H}
        role="img"
        aria-label={`Cash flow chart, money in versus money out by month. ${data.length} month${data.length === 1 ? "" : "s"}: in ${fmt(totalIn)}, out ${fmt(totalOut)}.`}
      >
        {[0, 0.25, 0.5, 0.75, 1].map((f) => (
          <g key={f}>
            <line x1={PAD_L} x2={w - PAD_R} y1={y(max * f)} y2={y(max * f)} stroke="var(--bs-border-color)" strokeWidth="1" />
            <text x={PAD_L - 6} y={y(max * f) + 4} textAnchor="end" fontSize="11" fill="var(--app-muted)">
              {fmtCompact(max * f)}
            </text>
          </g>
        ))}
        {data.map((d, i) => {
          const x = PAD_L + i * slotW + slotW / 2;
          return (
            <g key={d.month}>
              <rect x={x - barW - 3} y={y(d.inn)} width={barW} height={PAD_T + plotH - y(d.inn)} fill="#198754" rx="3">
                <title>{`In: ${fmt(d.inn)}`}</title>
              </rect>
              <rect x={x + 3} y={y(d.out)} width={barW} height={PAD_T + plotH - y(d.out)} fill="#dc3545" rx="3">
                <title>{`Out: ${fmt(d.out)}`}</title>
              </rect>
              {i % labelEvery === 0 && (
                <text x={x} y={H - 8} textAnchor="middle" fontSize="11" fill="var(--app-muted)">
                  {data.length > 4 ? monthLabel(d.month + "-01").split(" ")[0] : monthLabel(d.month + "-01")}
                </text>
              )}
              {d.inn > 0 && (
                <text x={x - barW / 2 - 3} y={y(d.inn) - 5} textAnchor="middle" fontSize="11" fill="#198754" fontWeight="700" style={halo}>
                  {fmtCompact(d.inn)}
                </text>
              )}
              {d.out > 0 && (
                <text x={x + barW / 2 + 3} y={y(d.out) - 5} textAnchor="middle" fontSize="11" fill="#dc3545" fontWeight="700" style={halo}>
                  {fmtCompact(d.out)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function Stepper({ steps, current }: { steps: string[]; current: number }) {
  return (
    <div className="stepper" role="list" aria-label="Payroll progress">
      {steps.map((s, i) => (
        <span key={s} className="d-flex align-items-center">
          <span
            className={`step ${i < current ? "done" : i === current ? "active" : ""}`}
            role="listitem"
            aria-current={i === current ? "step" : undefined}
          >
            <span className="step-dot">{i < current ? "✓" : i + 1}</span> {s}
          </span>
          {i < steps.length - 1 && <span className={`step-line ${i < current ? "done" : ""}`} />}
        </span>
      ))}
    </div>
  );
}

/* Consistent stroke icons for every section (sidebar + phone bottom nav). */
function NavIcon({ name }: { name: string }) {
  const paths: Record<string, ReactNode> = {
    overview: (<><path d="M3 11.5 12 4l9 7.5" /><path d="M5.5 10v9h13v-9" /></>),
    sales: (<><path d="M6 3h12v18l-2-1.5L14 21l-2-1.5L10 21l-2-1.5L6 21z" /><path d="M9 8h6M9 12h6" /></>),
    expenses: (<><path d="M3 7a2 2 0 0 1 2-2h13a1 1 0 0 1 1 1v2" /><path d="M3 7v10a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1H5a2 2 0 0 1-2-2z" /><circle cx="16.5" cy="14" r="1" fill="currentColor" /></>),
    books: (<><path d="M4 4a2 2 0 0 1 2-2h14v18H6a2 2 0 0 0-2 2z" /><path d="M4 20a2 2 0 0 1 2-2h14" /></>),
    payroll: (<><circle cx="9" cy="8" r="3.2" /><path d="M3.5 20c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5" /><path d="M16 5.4a3.2 3.2 0 0 1 0 5.9M17.8 15.4c1.5.7 2.4 2.2 2.7 4.6" /></>),
    planning: (<><path d="M4 20V10M10 20V4M16 20v-8M22 20H2" /></>),
    revenue: (<><path d="M3 17l6-6 4 4 7-8" /><path d="M14 7h6v6" /></>),
    "bank-feeds": (<><path d="M3 9.5 12 4l9 5.5" /><path d="M5 10v8M9.7 10v8M14.3 10v8M19 10v8M3 20h18" /></>),
    automation: (<path d="M13 2 4.5 13.5H11L9.5 22 19 10h-6.5z" />),
    recon: (<><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.3-4.3M8.5 11l2 2 3.5-3.5" /></>),
    reports: (<><path d="M6 2h9l4 4v16H6z" /><path d="M14 2v5h5M9 13v4M12.5 10v7M16 15v2" /></>),
    setup: (<><circle cx="12" cy="12" r="3.2" /><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" /></>),
  };
  return (
    <svg className="nav-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name] ?? paths.overview}
    </svg>
  );
}

/* ---------- account sign-in (Supabase Auth) ---------- */

/** Supabase's raw errors ("email rate limit exceeded", "User already
    registered") mean nothing to a normal person — say what happened and
    what to do, in plain words. */
function friendlyAuthError(msg: string): string {
  const m = msg.toLowerCase();
  if (m.includes("rate limit") || m.includes("too many")) {
    return "Too many sign-up emails right now — please wait a few minutes and try again.";
  }
  if (m.includes("already registered") || m.includes("already exists")) {
    return "An account with this email already exists — try signing in instead.";
  }
  if (m.includes("invalid login credentials") || m.includes("invalid email or password")) {
    return "That email or password doesn't match — check them and try again.";
  }
  if (m.includes("email not confirmed") || m.includes("not confirmed")) {
    return "Check your email for the confirmation link, then sign in.";
  }
  if (m.includes("password")) {
    return "There's a problem with the password — it needs at least 6 characters.";
  }
  return msg || "Sign-in failed — please try again.";
}


type DemoPreview = { cash: number; next?: PayRun; openInv: number; openBills: number; taxOwing: number };
let demoPreviewCache: DemoPreview | null = null;
/** Overview metrics from the fictional demo seed, for the labelled
    hero preview only. Display-only: never stored, never loaded into
    guest or account books. Cached so the snapshot stays stable. */
function demoPreview(): DemoPreview {
  if (demoPreviewCache) return demoPreviewCache;
  const demo = seedCompany();
  demoPreviewCache = {
    cash: cashBalance(demo.accounts, demo.ledger),
    next: demo.payRuns.find((r) => r.status === "Draft"),
    openInv: round2(demo.invoices.filter((i) => i.status !== "Paid").reduce((a, i) => a + i.total, 0)),
    openBills: round2(demo.bills.filter((b) => b.status !== "Paid").reduce((a, b) => a + b.total, 0)),
    taxOwing: taxSummary(demo.accounts, demo.ledger).totalNet,
  };
  return demoPreviewCache;
}

function AuthCard({
  onLocal,
  onEnter,
  sessionEmail,
}: {
  onLocal: () => void;
  /* One-tap entry using the stored session (no password retype). */
  onEnter: () => void;
  /* Email of the stored session, if any — null when signed out. */
  sessionEmail: string | null;
}) {
  const [mode, setMode] = useState<"in" | "up">("in");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    setError("");
    setNotice("");
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) {
      setError("Enter a valid email address.");
      return;
    }
    if (password.length < 6) {
      setError("Password must be at least 6 characters.");
      return;
    }
    setBusy(true);
    try {
      if (mode === "up") {
        // emailRedirectTo pins the confirmation link to the live app.
        // Without it Supabase falls back to the project's Site URL,
        // which was never set — so confirmation emails linked to
        // http://localhost:3000/ and landed on otp_expired. This does
        // not depend on the dashboard Site URL being fixed.
        const { data, error: err } = await supabase.auth.signUp({
          email: email.trim(),
          password,
          options: { emailRedirectTo: "https://accounting-payroll.vercel.app/" },
        });
        if (err) throw err;
        if (data.session) {
          // Signed in immediately (email confirmation off) — enter now.
          onEnter();
          return;
        }
        setNotice("Account created — check your email to confirm it, then sign in.");
      } else {
        const { error: err } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (err) throw err;
        onEnter();
      }
    } catch (err) {
      setError(friendlyAuthError(err instanceof Error ? err.message : ""));
    } finally {
      setBusy(false);
    }
  };

  // Real product UI preview: the actual Overview metrics, computed from
  // the fictional demo seed and labelled as such. It is display-only —
  // nothing here loads into guest or account books.
  // Client-only via useSyncExternalStore (same pattern as theme/today):
  // the server snapshot is null so prerender never mints seed ids, the
  // client snapshot computes the fictional demo figures once.
  const preview = useSyncExternalStore(
    () => () => {},
    () => demoPreview(),
    () => null
  );

  return (
    <main className="hero-shell">
      <div className="hero-glow" aria-hidden="true" />
      <div className="container hero-grid">
        <section className="hero-copy">
          <div className="hero-pills d-flex flex-wrap gap-2 mb-3">
            <span className="pill pill-beta">Beta</span>
            <span className="pill pill-demo">Demo preview — fictional</span>
          </div>
          <h1 className="hero-title">Your books and payroll, calmly in order.</h1>
          <p className="hero-sub">
            Canadian small-business bookkeeping: GST/HST/PST/QST invoices and bills
            split by province, a real double-entry ledger, and Ontario payroll estimates (2026 CRA
            T4032-ON) — verify figures before remitting.
          </p>
          <div className="hero-preview card" aria-label="Demo preview of the Overview dashboard — fictional figures">
            <div className="hero-preview-head">
              <span className="fw-bold">Overview</span>
              <span className="pill pill-demo">Demo data — fictional</span>
            </div>
            <div className="hero-kpis">
              <div className="hero-kpi">
                <span>Cash balance</span>
                <strong>{preview ? fmt(preview.cash) : "—"}</strong>
              </div>
              <div className="hero-kpi">
                <span>Next payroll{preview?.next ? ` · ${preview.next.period} (${preview.next.status})` : ""}</span>
                <strong>{preview?.next ? fmt(preview.next.net) : "—"}</strong>
              </div>
              <div className="hero-kpi">
                <span>Open invoices / bills</span>
                <strong>{preview ? fmt(preview.openInv) : "—"} <small>/ {preview ? fmt(preview.openBills) : "—"}</small></strong>
              </div>
              <div className="hero-kpi">
                <span>Sales tax net owing (estimate)</span>
                <strong>{preview ? fmt(preview.taxOwing) : "—"}</strong>
              </div>
            </div>
            <p className="hero-preview-note mb-0">
              The actual Overview screen, filled with the fictional demo
              company. Your own books start empty.
            </p>
          </div>
          <ul className="hero-strip" aria-label="What is built">
            <li>Sales tax split per province, taxable lines only</li>
            <li>CPP / EI / Ontario tax estimates</li>
            <li>Ledger, reports &amp; pay stubs</li>
          </ul>
        </section>
        <section className="card auth-card p-4">
        <h2 className="h4">Accounting &amp; Payroll</h2>
        <p className="text-muted">
          Sign in to keep your books in your account — synced across devices, safe if you clear the
          browser or change phones.
        </p>
        {sessionEmail && (
          <>
            <button type="button" className="btn btn-primary w-100 mb-2" onClick={onEnter}>
              Continue as {sessionEmail}
            </button>
            <p className="text-muted small text-center mb-2">or sign in with a different account below</p>
          </>
        )}
        {!supabaseConfigured && (
          <div className="alert alert-warning">
            Account sign-in is being set up — for now your records are saved in this browser only.
          </div>
        )}
        <form onSubmit={submit}>
          <div className="mb-3">
            <label className="form-label" htmlFor="auth-email">Email</label>
            <input
              id="auth-email"
              type="email"
              className="form-control"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
              autoFocus
            />
          </div>
          <div className="mb-3">
            <label className="form-label" htmlFor="auth-password">Password</label>
            <input
              id="auth-password"
              type="password"
              className="form-control"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === "up" ? "new-password" : "current-password"}
            />
          </div>
          {error && <div className="alert alert-danger py-2">{error}</div>}
          {notice && <div className="alert alert-info py-2">{notice}</div>}
          <button type="submit" className="btn btn-primary w-100" disabled={busy || !supabaseConfigured}>
            {busy ? "Please wait…" : mode === "up" ? "Create account" : "Sign in"}
          </button>
        </form>
        <div className="d-flex justify-content-between mt-3">
          <button type="button" className="btn btn-link p-0" onClick={() => setMode(mode === "in" ? "up" : "in")}>
            {mode === "in" ? "No account yet? Create one" : "Already have an account? Sign in"}
          </button>
        </div>
        <hr />
        <button type="button" className="btn guest-btn w-100" onClick={onLocal}>
          Continue without an account — your books start empty and are saved in this browser
        </button>
        <p className="text-muted small mt-2 mb-0">
          Guest books never show anyone else&apos;s records and start empty — the labelled demo
          preview is display-only and is never loaded into your books. Your books stay in this
          browser even if you close the tab; sign in to sync them to your account.
        </p>
        </section>
      </div>
    </main>
  );
}

/** Per-authority sales-tax rows (dashboard / reconciliation /
    reports): CRA GST/HST collected − ITC, provincial PST/RST
    collected (no credit line — PST/RST paid is not recoverable),
    Revenu Québec QST collected − ITR, and the legacy combined
    pre-split line while those balances exist. Compact mode (the
    dashboard card) hides authorities with no activity; full mode
    (reports) shows every authority. */
function TaxSummaryRows({ summary, compact }: { summary: TaxSummary; compact?: boolean }) {
  const creditLabel = (key: TaxSummary["rows"][number]["key"]) =>
    key === "cra"
      ? "less GST/HST input tax credits (ITC)"
      : key === "qst"
        ? "less QST input tax refunds (ITR)"
        : "less legacy combined credits";
  const rows = summary.rows.filter(
    (r) => !compact || r.key === "cra" || r.collected !== 0 || r.credits !== 0
  );
  return (
    <>
      {rows.map((r) => (
        <Fragment key={r.key}>
          <dt className="col-7 fw-normal">
            {r.label} collected
          </dt>
          <dd className="col-5 text-end">{fmt(r.collected)}</dd>
          {(r.key === "cra" || r.key === "qst" || r.key === "legacy") && (
            <>
              <dt className="col-7 fw-normal text-muted">{creditLabel(r.key)}</dt>
              <dd className="col-5 text-end text-muted">({fmt(r.credits)})</dd>
            </>
          )}
          <dt className="col-7">{r.label} net owing</dt>
          <dd className="col-5 text-end fw-bold">{fmt(r.net)}</dd>
        </Fragment>
      ))}
      <dt className="col-7 fw-bold border-top pt-1">Total sales tax net owing (estimate)</dt>
      <dd className="col-5 text-end fw-bold border-top pt-1">{fmt(summary.totalNet)}</dd>
    </>
  );
}

/** Short tax label from components, e.g. "GST 5% + PST 7%" for a
    document split (B2), the unsplit label for a combined figure. */
function taxComponentsShortLabel(components: TaxComponent[] | undefined): string {
  if (!components || components.length === 0) return "";
  if (isUnsplitComponents(components)) return components[0].label;
  return components
    .map((c) => (c.rate > 0 ? `${c.label} ${c.rate === 0.09975 ? "9.975" : Math.round(c.rate * 1000) / 10}%` : c.label))
    .join(" + ");
}

/** A stored real per-tax split a form must preserve exactly (B2
    import/OCR document split) until amounts/tax choices change.
    Derived legacy components don't count — they recompute from the
    mode identically. */
function storedExactComponents(components: TaxComponent[] | undefined): TaxComponent[] | null {
  return isSplitComponents(components) && !components!.some((c) => c.derived) ? components! : null;
}

/** Component breakdown lines for forms/print: one row per component
    with its rate and amount; unsplit/legacy shows its honest label. */
function TaxComponentLines({ components, purchase }: { components?: TaxComponent[]; purchase?: boolean }) {
  if (!components || components.length === 0) return null;
  return (
    <>
      {components.map((c, i) => (
        <div className="d-flex justify-content-between text-muted small" key={i}>
          <span>
            {c.code === "UNSPLIT"
              ? c.label
              : c.rate > 0
                ? `${c.label} ${c.rate === 0.09975 ? "9.975" : Math.round(c.rate * 1000) / 10}%`
                : c.label}
            {purchase && (c.code === "PST" || c.code === "RST") ? " (not recoverable — stays in cost)" : ""}
            {purchase && c.code === "QST" ? " (ITR)" : purchase && (c.code === "GST" || c.code === "HST") ? " (ITC)" : ""}
          </span>
          <span>{fmt(c.amount)}</span>
        </div>
      ))}
    </>
  );
}

export default function Home() {
  const [profile, setProfile] = useState<ProfileKey>("company");
  const [data, setData] = useState<AppData | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const bottomNavRef = useRef<HTMLElement | null>(null);
  const [bottomNavAtEnd, setBottomNavAtEnd] = useState(false);
  /* Keep the active bottom-nav section visible (Planning/Reconciliation
     sit past the fold of the scrollable strip) instead of clipped. */
  useEffect(() => {
    const nav = bottomNavRef.current;
    const item = nav?.querySelector<HTMLElement>(".bottom-nav-item.active");
    if (!nav || !item) return;
    nav.scrollTo({ left: item.offsetLeft - nav.clientWidth / 2 + item.clientWidth / 2, behavior: "smooth" });
  }, [tab]);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [doc, setDoc] = useState<DocState | null>(null);
  /** Record-payment dialog for one invoice (item: record payment
      against an invoice, including partial payments). */
  const [payModal, setPayModal] = useState<{ invoiceId: string } | null>(null);
  /* Sales tab: which sub-section is showing — the page used to stack
     invoices, customers and products in one scroll. */
  const [salesSub, setSalesSub] = useState<"invoices" | "customers" | "products">("invoices");
  /* Invoice list: status filter (Overdue is derived — due before today
     and not Paid) and the row selection for the bulk action. */
  const [invStatusFilter, setInvStatusFilter] = useState<"all" | "Unpaid" | "Paid" | "Overdue">("all");
  const [selectedInvIds, setSelectedInvIds] = useState<string[]>([]);
  /* Books tab: which sub-section is showing — the page used to stack
     chart, ledger, trial balance, journals, categories and quick
     transactions in one scroll. */
  const [booksSub, setBooksSub] = useState<"accounts" | "ledger" | "trial" | "journals" | "categories" | "transactions">("accounts");
  const [expandedRun, setExpandedRun] = useState<string | null>(null);
  /* Planning tab: how many months the cash-flow forecast projects. */
  const [forecastMonths, setForecastMonths] = useState(6);
  /* Reconciliation tab: the period being reconciled (YYYY-MM). Empty
     until the user picks one or the local date is known. */
  const [reconPeriod, setReconPeriod] = useState("");
  const [reconStmtId, setReconStmtId] = useState("");
  const [stmtBalance, setStmtBalance] = useState("");
  const [unlockReason, setUnlockReason] = useState("");
  /* Manual bank-rec matching: statement line id → ledger entry id. */
  const [manualMatchSel, setManualMatchSel] = useState<Record<string, string>>({});
  /* Bank feeds tab: "copy checklist" feedback. */
  const [checklistCopied, setChecklistCopied] = useState(false);
  const [toasts, setToasts] = useState<{ id: string; text: string; kind: string }[]>([]);
  /** Command palette (Cmd/Ctrl+K) — quick jump to a section or a
      "start something" action. */
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Client-only values (stored theme, local date) via
  // useSyncExternalStore: server snapshot keeps the static prerender
  // stable, the client snapshot reads the real value on hydration —
  // no setState-in-effect sync needed.
  const storedTheme = useSyncExternalStore(
    () => () => {},
    () => {
      try {
        const t = localStorage.getItem("ap-theme");
        return t === "light" || t === "dark" || t === "auto" ? t : "auto";
      } catch {
        return "auto";
      }
    },
    () => "auto" as const
  );
  const [themeOverride, setTheme] = useState<"light" | "dark" | "auto" | null>(null);
  const theme = themeOverride ?? storedTheme;
  const today = useSyncExternalStore(
    () => () => {},
    () => localToday(),
    () => ""
  );

  /* ---------- accounts (Supabase) ---------- */
  /* `user` is merely the STORED session user (Supabase keeps it in
     localStorage). It must never by itself decide whose books load:
     `enteredAs` is the explicit entry for this page session —
     "guest" ignores the stored user for data/save/sync/payroll/
     Genie, "account" uses that account's books, null is still on
     the sign-in card and loads nothing. See lib/entry.ts. */
  const [user, setUser] = useState<User | null>(null);
  const [enteredAs, setEnteredAs] = useState<EnteredAs | null>(null);
  const [authState, setAuthState] = useState<"loading" | "auth" | "ready">(
    supabaseConfigured && supabase ? "loading" : "auth"
  );
  const [cloudStatus, setCloudStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  /** Guest autosave state — shown in the header next to the Guest
      badge. IndexedDB writes are async, so the indicator is the only
      way the user knows a save landed. */
  const [guestSaveStatus, setGuestSaveStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");

  /* Cmd/Ctrl+K toggles the palette — only once the books are open
     (the auth screen has no sections to jump to). */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        if (authState !== "ready") return;
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [authState]);
  const [migration, setMigration] = useState<AppData | null>(null);
  const dataRef = useRef<AppData | null>(null);
  const userRef = useRef<User | null>(null);
  const enteredAsRef = useRef<EnteredAs | null>(null);
  /* Account id this entry belongs to, once known. A session change to
     a different account mid-entry bounces back to the sign-in card
     instead of silently switching books. */
  const enteredUserIdRef = useRef<string | null>(null);
  const profileRef = useRef<ProfileKey>(profile);
  /* Debounced cloud sync, keyed by user+profile (lib/sync-scheduler):
     an edit in one profile must never cancel the other profile's
     pending sync. The runner ref breaks the definition-order cycle
     with syncCloud below. */
  type PendingCloudSync = { snapshot: AppData; profile: ProfileKey; userId: string };
  const syncCloudRunnerRef = useRef<(job: PendingCloudSync) => Promise<void>>(async () => {});
  const cloudSchedulerRef = useRef<DebouncedSyncScheduler<PendingCloudSync> | null>(null);
  const cloudScheduler = () => {
    if (!cloudSchedulerRef.current) {
      cloudSchedulerRef.current = new DebouncedSyncScheduler<PendingCloudSync>(
        (_key, job) => syncCloudRunnerRef.current(job),
        1200
      );
    }
    return cloudSchedulerRef.current;
  };
  const cloudSyncKey = (userId: string, p: ProfileKey) => `${userId}:${p}`;
  /** Guest IndexedDB writes are serialised through this chain so a
      save issued just before "Clear all data" cannot land after the
      delete and resurrect the cleared books. */
  const guestWriteRef = useRef<Promise<void>>(Promise.resolve());
  /* Which entry+profile the books were last loaded for, so token
     refreshes / re-renders never reload (and clobber edits), and a
     load sequence so a stale async load cannot land after the entry
     or profile changed. */
  const loadedForRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const legacySyncNoticeRef = useRef(false);
  /* Load-failure sync block, per user+profile: when the account
     books could not be loaded, the on-screen fallback (this
     account's browser copy or EMPTY books) must never sync back
     over the cloud books. Edits keep saving in this browser only
     until a load succeeds or the user explicitly migrates / starts
     fresh / clears. Ref for async callbacks, state for the UI. */
  const syncBlockedRef = useRef<Set<string>>(new Set());
  const [syncBlockedKeys, setSyncBlockedKeys] = useState<ReadonlySet<string>>(new Set());
  const setSyncBlockedFor = (userId: string, p: ProfileKey, blocked: boolean) => {
    const key = cloudSyncBlockKey(userId, p);
    if (blocked) syncBlockedRef.current.add(key);
    else syncBlockedRef.current.delete(key);
    setSyncBlockedKeys(new Set(syncBlockedRef.current));
  };
  const isSyncBlockedFor = (userId: string | null | undefined, p: ProfileKey) =>
    !!userId && syncBlockedRef.current.has(cloudSyncBlockKey(userId, p));

  useEffect(() => {
    userRef.current = user;
  }, [user]);
  useEffect(() => {
    enteredAsRef.current = enteredAs;
  }, [enteredAs]);
  useEffect(() => {
    profileRef.current = profile;
  }, [profile]);

  /* The account whose books this entry may touch — null for guest
     entry even when a stored session user exists. */
  const accountUser = enteredAs === "account" ? user : null;

  /* Cancel pending debounced syncs: one user+profile, or all when
     leaving to the sign-in card. Cancelling one profile never
     touches the other's pending edit. */
  const cancelCloudTimer = (userId?: string, p?: ProfileKey) => {
    if (userId && p) cloudScheduler().cancel(cloudSyncKey(userId, p));
    else cloudScheduler().cancelAll();
  };
  /* Run pending syncs now: one user+profile before its cloud books
     are (re)loaded, or all before sign-out — an edit inside the
     debounce window must reach the cloud before either happens. */
  const flushCloudSync = async (userId?: string, p?: ProfileKey) => {
    if (userId && p) await cloudScheduler().flush(cloudSyncKey(userId, p));
    else await cloudScheduler().flushAll();
  };

  /* Back to the sign-in card with nothing loaded: entry cleared,
     books/migration dropped, pending sync cancelled, in-flight load
     invalidated. The stored session itself is left alone. */
  const leaveToAuth = () => {
    cancelCloudTimer();
    // Re-entry retries the load from scratch; a fresh failure
    // re-blocks. Never carry a stale block into a new entry.
    syncBlockedRef.current = new Set();
    setSyncBlockedKeys(new Set());
    loadSeqRef.current += 1;
    loadedForRef.current = null;
    enteredUserIdRef.current = null;
    enteredAsRef.current = null;
    setEnteredAs(null);
    dataRef.current = null;
    setData(null);
    setMigration(null);
    setCloudStatus("idle");
    setAuthState("auth");
  };

  const enterGuest = () => {
    enteredUserIdRef.current = null;
    enteredAsRef.current = "guest";
    setEnteredAs("guest");
    setAuthState("ready");
  };

  const enterAccount = () => {
    // Do not bind to userRef here: after a fresh sign-in it may still
    // hold the previous stored user. The load binds the entry to the
    // session user it actually loads (loadProfileData).
    enteredUserIdRef.current = null;
    enteredAsRef.current = "account";
    setEnteredAs("account");
    setAuthState("ready");
  };

  /* Say once, plainly, when a save had to use the legacy
     replace-per-table path because migration 0002 is not applied. */
  const noteLegacyFallback = () => {
    if (cloudUsedLegacyFallback() && !legacySyncNoticeRef.current) {
      legacySyncNoticeRef.current = true;
      showToast(
        "Saved with legacy sync — transactional sync (migration 0002) is not installed yet.",
        "info"
      );
    }
  };

  const showToast = (text: string, kind: "success" | "danger" | "info" = "success") => {
    // Identical toasts don't stack: a repeated "Sync failed" (one per
    // failed retry) shows once, not as a wall of the same message.
    const id = uid("toast");
    setToasts((t) => {
      if (t.some((x) => x.text === text && x.kind === kind)) return t;
      return [...t, { id, text, kind }];
    });
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  };

  /* Sign-in state: a fresh load ALWAYS opens the first page (the
     sign-in card) — never auto-enter on a stored session. Supabase
     keeps the session in localStorage, so before this rule a signed-in
     user skipped the first page entirely and landed straight in the
     books. The session is kept, not signed out: the first page offers
     one-tap "Continue as <email>" when one exists, and the normal
     sign-in form and guest entry are unchanged. Entry happens only
     through an explicit action in this page session (sign in, sign up
     with an immediate session, "Continue as", or guest) — never from
     a stored session, a token refresh, or the INITIAL_SESSION event.
     Without env vars the app stays in local mode and shows a "being
     set up" notice on the first page. */
  useEffect(() => {
    if (!supabaseConfigured || !supabase) return;
    let cancelled = false;
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (cancelled) return;
      setUser(session?.user ?? null);
      setAuthState("auth");
    });
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      setUser(session?.user ?? null);
      // Only a sign-out bounces the user out. Every other event —
      // INITIAL_SESSION on subscribe, SIGNED_IN from a token refresh
      // or a confirmation-link landing, TOKEN_REFRESHED — must not
      // open the books on its own: entry is explicit-only. In
      // particular a guest entry stays a guest entry whatever the
      // stored session does.
      if (event === "SIGNED_OUT") {
        leaveToAuth();
        return;
      }
      // Account entry bound to a different account than the session
      // now reports: bounce to the sign-in card rather than silently
      // switching whose books are on screen / being synced.
      if (
        enteredAsRef.current === "account" &&
        enteredUserIdRef.current &&
        session?.user?.id &&
        session.user.id !== enteredUserIdRef.current
      ) {
        leaveToAuth();
      }
    });
    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
    // leaveToAuth only touches refs/setState; subscribe once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Reopening the app in a live tab (back-forward cache restore) is a
     fresh open from the user's point of view — go back to the first
     page instead of showing the last view. A normal load is unaffected
     (pageshow fires with persisted=false there). */
  useEffect(() => {
    const onPageShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      leaveToAuth();
      setTab("overview");
      setModal(null);
      setDoc(null);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
    // leaveToAuth only touches refs/setState; subscribe once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadProfileData = async (p: ProfileKey, entered: EnteredAs, u: User | null) => {
    const seq = ++loadSeqRef.current;
    const stillCurrent = () =>
      loadSeqRef.current === seq && enteredAsRef.current === entered && profileRef.current === p;
    setData(null);
    dataRef.current = null;
    setMigration(null);
    if (entered === "guest") {
      // Guest entry: IndexedDB guest books (+ session mirror), and
      // the stored session user (if any) is ignored completely — a
      // guest can never see an account's cloud books, browser copy,
      // or demo data from an earlier session.
      const guest = await loadGuestProfile(p);
      if (!stillCurrent()) return;
      dataRef.current = guest;
      setData(guest);
      return;
    }
    // Account entry: only that account's books. The caller waits
    // until the session user is known (canLoadBooks).
    if (!u || !supabase) return;
    enteredUserIdRef.current = u.id;
    try {
      // Flush this profile's pending debounced sync first (rapid
      // profile switch away and back): loading the older cloud copy
      // over a not-yet-synced edit would lose it on screen and let
      // the next save clobber it in the cloud.
      await flushCloudSync(u.id, p);
      if (!stillCurrent()) return;
      const cloud = await loadCloudData(supabase, u.id, p);
      if (!stillCurrent()) return;
      if (cloud) {
        dataRef.current = cloud;
        setData(cloud);
        writeAccountProfile(u.id, p, cloud);
        claimLegacyFor(u.id, p);
        setSyncBlockedFor(u.id, p, false); // successful load unblocks sync
        setCloudStatus("saved");
        return;
      }
      // Fresh account (no cloud books for this profile yet): offer to
      // move the legacy browser records in first — but only when the
      // legacy copy is unclaimed or claimed by this same account, so
      // a previous account's books on a shared browser are never
      // offered to a different fresh account. Show EMPTY books behind
      // the dialog — never the legacy books themselves, which would
      // look like they already belong to this account.
      const local = readLegacyProfile(p);
      // Every entity type counts (customers/employees/ledger/… alone
      // are real books), not just invoices/bills/transactions.
      const legacyHasRecords = hasLegacyBookRecords(local);
      if (
        local &&
        shouldOfferLegacyMigration({
          enteredAs: entered,
          userId: u.id,
          hasCloudData: false,
          hasLegacyRecords: legacyHasRecords,
          legacyOwnerId: readLegacyOwner(p),
        })
      ) {
        // Claim on the OFFER path too, before showing the dialog: if
        // the user closes it / signs out without choosing, the copy
        // is already this account's and can never be offered to a
        // different fresh account on this shared browser.
        claimLegacyFor(u.id, p);
        setSyncBlockedFor(u.id, p, false); // load itself succeeded
        const blank = emptyData(p);
        dataRef.current = blank;
        setData(blank);
        setMigration(local);
        return;
      }
      // Fresh account with nothing (safely) to move: empty books. The
      // setup wizard opens on top of them (see the auto-open effect).
      claimLegacyFor(u.id, p);
      const fresh = emptyData(p);
      dataRef.current = fresh;
      setData(fresh);
      writeAccountProfile(u.id, p, fresh);
      await saveCloudData(supabase, u.id, p, fresh);
      if (!stillCurrent()) return;
      setSyncBlockedFor(u.id, p, false);
      noteLegacyFallback();
      setCloudStatus("saved");
    } catch (e) {
      if (!stillCurrent()) return;
      // Block sync BEFORE showing the fallback: this copy (scoped
      // browser copy, or EMPTY books when there is none) must never
      // sync back over the cloud books we failed to load. Edits save
      // in this browser only until a load succeeds (reload) or the
      // user explicitly clears/starts fresh.
      cancelCloudTimer(u.id, p);
      setSyncBlockedFor(u.id, p, true);
      showToast(
        e instanceof Error
          ? `Could not load your account data: ${e.message} Sync is paused so this copy cannot overwrite your account books — reload to retry.`
          : "Could not load your account data. Sync is paused so this copy cannot overwrite your account books — reload to retry.",
        "danger"
      );
      // Fallback is THIS account's scoped browser copy only — never
      // the legacy copy and never another account's copy. No copy
      // here means empty books, not somebody else's.
      const fallback = readAccountProfile(u.id, p) ?? emptyData(p);
      dataRef.current = fallback;
      setData(fallback);
      setCloudStatus("error");
    }
  };

  const syncCloud = async (
    snapshotArg?: AppData,
    profileArg?: ProfileKey,
    userIdArg?: string
  ) => {
    const db = supabase;
    const u = userRef.current;
    // Snapshot/profile/user are captured when the edit was saved, so
    // switching profile before the debounce fires cannot sync one
    // profile's books into the other (or lose the edit entirely).
    const snapshot = snapshotArg ?? dataRef.current;
    const profileAtStart = profileArg ?? profileRef.current;
    if (userIdArg && u && userIdArg !== u.id) return;
    // Account entry only: a guest entry never syncs, even when a
    // stored session user exists in this browser.
    if (
      !db || !u || !snapshot ||
      !canSyncCloud(enteredAsRef.current, u.id, isSyncBlockedFor(u.id, profileAtStart))
    ) {
      // Load-failure block: never sync the fallback copy over the
      // cloud books. (Guest / no-entry also land here, silently.)
      if (u && isSyncBlockedFor(u.id, profileAtStart)) setCloudStatus("error");
      return;
    }
    if (enteredUserIdRef.current && enteredUserIdRef.current !== u.id) return;
    try {
      const updated = await saveCloudData(db, u.id, profileAtStart, snapshot);
      // STALE-SYNC GUARD: saving takes seconds (13 tables), and the
      // user can keep working meanwhile. If a newer local save landed
      // while this one was in flight (Finish, Mark paid, Approve…),
      // dataRef.current is no longer this snapshot — applying the old
      // result here would silently undo the newer change (the first
      // Finish after Clear, reverted approvals and flickering pay-run
      // lists were all this bug). Discard it: the newer save scheduled
      // its own sync, which will carry the fresh data to the cloud.
      if (dataRef.current !== snapshot) return;
      // Entry/profile changed while saving: do not land the result
      // on whatever is on screen now.
      if (enteredAsRef.current !== "account" || profileRef.current !== profileAtStart) return;
      dataRef.current = updated;
      setData(updated);
      writeAccountProfile(u.id, profileAtStart, updated);
      noteLegacyFallback();
      setCloudStatus("saved");
    } catch (e) {
      setCloudStatus("error");
      showToast(
        e instanceof Error
          ? `Sync failed — your changes are kept in this browser: ${e.message}`
          : "Sync failed — your changes are kept in this browser.",
        "danger"
      );
    }
  };

  // The debounced scheduler runs syncCloud through this ref
  // (assigned in an effect — refs must not be written during render;
  // the scheduler only fires after a user edit, long after mount).
  useEffect(() => {
    syncCloudRunnerRef.current = (job) => syncCloud(job.snapshot, job.profile, job.userId);
  });

  const migrateLocal = async () => {
    if (!migration || !accountUser || !supabase) return;
    // Explicit save supersedes any pending debounced snapshot for
    // this profile, which must not fire afterwards and overwrite it.
    cancelCloudTimer(accountUser.id, profile);
    setCloudStatus("saving");
    try {
      const updated = await saveCloudData(supabase, accountUser.id, profile, migration);
      dataRef.current = updated;
      setData(updated);
      writeAccountProfile(accountUser.id, profile, updated);
      // Moved in: the unscoped legacy copy must not be offered again
      // (to this or any other account).
      removeLegacyProfile(profile);
      setSyncBlockedFor(accountUser.id, profile, false); // explicit action
      noteLegacyFallback();
      setCloudStatus("saved");
      setMigration(null);
      showToast("Your browser records are now in your account.");
    } catch (e) {
      setCloudStatus("error");
      showToast(e instanceof Error ? `Move failed: ${e.message}` : "Move failed.", "danger");
    }
  };

  const startFresh = async () => {
    if (!accountUser || !supabase) return;
    // Start empty: blank books, then the setup wizard. Declining the
    // legacy migration removes those browser records so they are not
    // offered to the next fresh account on this browser.
    const fresh = emptyData(profile);
    cancelCloudTimer(accountUser.id, profile);
    setCloudStatus("saving");
    try {
      await saveCloudData(supabase, accountUser.id, profile, fresh);
      removeLegacyProfile(profile);
      setSyncBlockedFor(accountUser.id, profile, false); // explicit action
      writeAccountProfile(accountUser.id, profile, fresh);
      dataRef.current = fresh;
      setData(fresh);
      noteLegacyFallback();
      setCloudStatus("saved");
      setMigration(null);
      openWizardFor(fresh);
    } catch (e) {
      setCloudStatus("error");
      showToast(e instanceof Error ? `Could not start fresh: ${e.message}` : "Could not start fresh.", "danger");
    }
  };

  const signOut = async () => {
    // Flush pending debounced syncs while the session still exists —
    // cancelling them lost any edit made inside the debounce window
    // (the next sign-in load overwrote the browser copy).
    await flushCloudSync();
    if (supabase) await supabase.auth.signOut();
    setUser(null);
    leaveToAuth();
  };

  /* ---------- setup wizard ---------- */
  const [showWizard, setShowWizard] = useState(false);
  const [wizardDraft, setWizardDraft] = useState<OnboardingDraft | null>(null);
  const [wizardStep, setWizardStep] = useState(0);
  /* "How this works" hint dismissal lives here, not in the wizard: the
     wizard remounts when it is closed and reopened (Skip setup /
     Continue setup) and when Clear bumps wizardReset, which used to
     reset the hint and show it again on a later step. Kept in the
     parent, dismissing once hides it for the whole page session; Clear
     resets it so a truly fresh setup run shows the guidance again. */
  const [wizardHintDismissed, setWizardHintDismissed] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const prevDataNull = useRef(true);

  const openWizardFor = (d: AppData) => {
    setWizardDraft(d.details.onboardingDraft ?? defaultDraft(d.details, d.accounts));
    setWizardStep(d.details.onboardingStep ?? 0);
    setShowWizard(true);
  };

  /* Auto-open the wizard once, right after a fresh account's empty books
     load — that's step one after account creation. Returning users who
     skipped setup see the reminder banner instead. */
  useEffect(() => {
    if (!data) {
      prevDataNull.current = true;
      return;
    }
    if (!prevDataNull.current) return;
    prevDataNull.current = false;
    const det = data.details;
    // Never auto-open the wizard over the migration dialog — the user
    // is choosing what happens to the browser books first.
    if (migration) return;
    // Guests land on the dashboard first (empty state + "Explore with
    // sample data" + the setup reminder banner) instead of being thrown
    // into the wizard before seeing a single screen. Signed-in fresh
    // accounts still get the wizard up front.
    if (!user) return;
    if (!det.onboardingDone && isFreshBooks(data) && !det.onboardingStarted) {
      openWizardFor(data);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  /** Persist the wizard draft on every Next/Skip so the user can leave
      and pick up where they left off. The draft's details are also
      applied to the live books as the user goes — so the Setup form
      behind the wizard shows what was just entered, instead of the
      old values until Finish. (The chart and opening balances still
      apply only on Finish.) */
  const saveWizardDraft = (draft: OnboardingDraft, step: number) => {
    update((d2) => {
      d2.details.onboardingDraft = draft;
      d2.details.onboardingStep = step;
      applyDraftDetails(draft, d2.details);
    });
  };

  /** "Clear all data — start fresh": delete this profile's books from
      the cloud (rows + attached files) and from this browser, then
      open the wizard on truly empty books. The other profile is
      untouched. The wizard remounts (wizardReset in its key) so it
      restarts at step 1 with an empty draft. */
  const [wizardReset, setWizardReset] = useState(0);
  const clearAllData = async () => {
    // A sync debounced from an edit made just before Clear must not
    // fire afterwards and resurrect the old books — cancel THIS
    // profile's pending sync only; the other profile's pending edit
    // still syncs (flushed now so Clear cannot strand it).
    if (accountUser) {
      cancelCloudTimer(accountUser.id, profile);
      await flushCloudSync();
    }
    const fresh = emptyData(profile);
    setCloudStatus("saving");
    try {
      if (accountUser && supabase) {
        await clearCloudData(supabase, accountUser.id, profile);
        await saveCloudData(supabase, accountUser.id, profile, fresh);
        writeAccountProfile(accountUser.id, profile, fresh);
        // Clear this account's legacy copy too when it is theirs —
        // never another account's claimed copy.
        if (readLegacyOwner(profile) === accountUser.id) removeLegacyProfile(profile);
        setSyncBlockedFor(accountUser.id, profile, false); // explicit clear
        noteLegacyFallback();
      } else {
        // Guest entry (stored session ignored): wipe this profile's
        // guest books (IndexedDB + sessionStorage mirror) only — the
        // account's cloud and browser copies are untouched. AWAIT
        // the delete (after any in-flight guest save) before
        // claiming cleared: IndexedDB loads first, so a delete that
        // had not landed — or silently failed — resurrected the old
        // books on the next entry despite the wiped mirror. A failed
        // delete now surfaces through the catch below instead.
        const wipe = guestWriteRef.current
          .catch(() => {})
          .then(() => idbDeleteGuest(guestKey(profile)));
        guestWriteRef.current = wipe.catch(() => {});
        await wipe;
        try {
          sessionStorage.setItem(guestKey(profile), JSON.stringify(fresh));
        } catch {
          /* storage unavailable */
        }
      }
      dataRef.current = fresh;
      setData(fresh);
      setCloudStatus("saved");
      setWizardReset((n) => n + 1);
      // A fresh setup run shows the "How this works" guidance again.
      setWizardHintDismissed(false);
      openWizardFor(fresh);
      showToast("All data cleared — you're starting fresh and empty.");
    } catch (e) {
      setCloudStatus("error");
      showToast(e instanceof Error ? `Could not clear your data: ${e.message}` : "Could not clear your data.", "danger");
    }
  };

  /** "Skip setup for now" — stop auto-opening; the banner keeps reminding. */
  const exitWizard = () => {
    update((d2) => {
      d2.details.onboardingStarted = true;
    });
    setShowWizard(false);
  };

  /** Finish: apply the draft to the books once (chart + opening balances). */
  const finishWizard = (draft: OnboardingDraft) => {
    if (!data) return;
    const res = applyOnboardingDraft(draft, data, profile);
    const finished = res.data;
    finished.details.onboardingDraft = undefined;
    finished.details.onboardingStep = undefined;
    save(finished);
    setShowWizard(false);
    showToast(res.notes.length > 0 ? `Setup complete — ${res.notes[0]}` : "Setup complete — your books are ready.");
  };

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      const dark = theme === "dark" || (theme === "auto" && mq.matches);
      document.documentElement.setAttribute("data-bs-theme", dark ? "dark" : "light");
    };
    applyTheme();
    mq.addEventListener("change", applyTheme);
    return () => mq.removeEventListener("change", applyTheme);
  }, [theme]);

  const cycleTheme = () => {
    const next = theme === "auto" ? "light" : theme === "light" ? "dark" : "auto";
    setTheme(next);
    try {
      localStorage.setItem("ap-theme", next);
    } catch {
      /* ignore */
    }
  };

  /* Esc closes any modal or document view */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setModal(null);
        setDoc(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /* Books load ONLY after an explicit entry: authState "ready" with
     enteredAs set (account entry also waits for the session user).
     Behind the sign-in card ("auth"/"loading") nothing loads — the
     old effect loaded the stored account's cloud books behind the
     card, and guest entry inherited them. loadedForRef keeps token
     refreshes/re-renders from reloading over edits. */
  const enteredUserId = effectiveUserId(enteredAs, user?.id ?? null);
  useEffect(() => {
    if (!enteredAs || !canLoadBooks(authState, enteredAs, user?.id ?? null)) return;
    const key = `${enteredAs}:${enteredUserId ?? "guest"}:${profile}`;
    if (loadedForRef.current === key) return;
    loadedForRef.current = key;
    setTab("overview");
    setModal(null);
    setDoc(null);
    setBannerDismissed(false);
    void loadProfileData(profile, enteredAs, enteredAs === "account" ? user : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile, authState, enteredAs, enteredUserId]);

  /* ---------- shareable URLs: ?tab= + ?invoice= ----------
     Tab switches and invoice views are real URLs, so a section or a
     single invoice is bookmarkable and the back button works (item 8,
     first slice). A fresh load still lands on the first page first —
     the deep link is applied only after explicit entry, once the books
     are loaded, so the Dec 2 fresh-open rule is preserved. An unknown
     ?tab= is ignored; an unknown invoice id opens nothing. */
  const deepLinkDone = useRef(false);
  const applyUrlParams = useCallback((d: AppData | null) => {
    const p = new URLSearchParams(window.location.search);
    const t = p.get("tab");
    if (t && (TABS as readonly string[]).includes(t)) setTab(t as Tab);
    const invId = p.get("invoice");
    if (invId && d) {
      // Accepts the internal id (what "Copy link" writes) or the visible
      // invoice/bill number shown on screen (e.g. "INV-1001").
      const found = resolveInvoiceRef(d.invoices, d.bills, invId);
      if (found?.kind === "invoice") {
        setTab("sales");
        setDoc({ kind: "invoice", id: found.id });
      } else if (found?.kind === "bill") {
        setTab("expenses");
        setDoc({ kind: "bill", id: found.id });
      }
    }
  }, []);
  useEffect(() => {
    if (authState !== "ready" || !data || deepLinkDone.current) return;
    deepLinkDone.current = true;
    applyUrlParams(data);
  }, [authState, data, applyUrlParams]);
  useEffect(() => {
    const onPop = () => {
      if (authState !== "ready") return;
      applyUrlParams(dataRef.current);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [authState, applyUrlParams]);
  /** Switch tab and push its URL. Leaving a tab drops the invoice param.
      It also closes any open modal: modals render outside the tab
      conditionals, so without this a validation error set in Books
      would still be showing after navigating away and back. */
  const goTab = (t: Tab) => {
    setTab(t);
    setDoc(null);
    setModal(null);
    const p = new URLSearchParams(window.location.search);
    p.set("tab", t);
    p.delete("invoice");
    window.history.pushState(null, "", `${window.location.pathname}?${p.toString()}`);
  };
  /** Open/close a document view and sync its URL (invoices get
      ?tab=sales&invoice=<id>, the link InvoiceDoc's "Copy link" makes). */
  const openDoc = (d: DocState | null) => {
    setDoc(d);
    const p = new URLSearchParams(window.location.search);
    if (d && d.kind === "invoice") {
      p.set("tab", "sales");
      p.set("invoice", d.id);
    } else {
      p.delete("invoice");
      if (!p.get("tab")) p.set("tab", tab);
    }
    window.history.pushState(null, "", `${window.location.pathname}?${p.toString()}`);
  };

  const save = (next: AppData) => {
    setData(next);
    dataRef.current = next;
    // Entry decides where a save may write: guest → IndexedDB guest
    // books + sessionStorage mirror (stored session ignored, never
    // the account's copy); account → that account's scoped local
    // copy. No entry → nowhere.
    const target = saveTarget(enteredAs, user?.id ?? null, profile);
    if (target?.kind === "session") {
      const raw = JSON.stringify(next);
      setGuestSaveStatus("saving");
      const write = guestWriteRef.current
        .catch(() => {})
        .then(() => idbPutGuest(target.key, raw));
      guestWriteRef.current = write.catch(() => {});
      void write
        .then(() => setGuestSaveStatus("saved"))
        .catch(() => {
          try {
            sessionStorage.setItem(target.key, raw);
            setGuestSaveStatus("saved");
          } catch {
            setGuestSaveStatus("error");
            showToast("Couldn't save — browser storage is full. Remove some attached images and try again.", "danger");
          }
        });
      try {
        sessionStorage.setItem(target.key, raw);
      } catch {
        /* mirror failed — IndexedDB is the save of record */
      }
    } else if (target) {
      try {
        localStorage.setItem(target.key, JSON.stringify(next));
      } catch {
        // Most likely the ~5 MB storage quota — attached images are the
        // usual cause. The in-memory data still shows, but tell the user the
        // save did not stick so nothing is silently lost on reload.
        showToast("Couldn't save — browser storage is full. Remove some attached images and try again.", "danger");
      }
    }
    // Cloud sync is debounced: every edit saves instantly in this browser
    // and syncs to the account ~1 second after the last change.
    // Account entry only — a guest never syncs to a stored session.
    if (supabase && enteredAs === "account" && user && isSyncBlockedFor(user.id, profile)) {
      // Load failed earlier: keep the edit in this browser only.
      cancelCloudTimer(user.id, profile);
      setCloudStatus("error");
    } else if (supabase && canSyncCloud(enteredAs, user?.id ?? null) && user) {
      setCloudStatus("saving");
      // Per user+profile debounce: this edit supersedes only this
      // profile's pending snapshot, never the other profile's.
      cloudScheduler().schedule(cloudSyncKey(user.id, profile), {
        snapshot: next,
        profile,
        userId: user.id,
      });
    }
  };

  const update = (fn: (d: AppData) => void, toastMsg?: string, toastKind: "success" | "danger" | "info" = "success") => {
    if (!data) return;
    const next = structuredClone(data);
    fn(next);
    save(next);
    if (toastMsg) showToast(toastMsg, toastKind);
  };

  /** Load the fictional sample company (Demo Consulting Ltd.) — the
      same loader the Setup page's DemoDataCard uses. Replaces the
      current books for this profile; the dashboard's empty state and
      the wizard's first screen both offer it so a new user sees value
      before doing any work. */
  const loadDemoData = () => {
    setShowWizard(false);
    const fresh = profile === "company" ? seedCompany() : seedPersonal();
    save(fresh);
    showToast("Demo data loaded — it replaced the current books for this profile.");
  };

  /** Download the current profile's books as a .json backup file. */
  const downloadBackup = () => {
    if (!data) return;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const stamp = (today || localToday()).slice(0, 10);
    a.href = url;
    a.download = `accounting-payroll-${profile}-backup-${stamp}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("Backup downloaded — keep the .json file somewhere safe.");
  };

  /* ---------- chart-account resolution (by NAME, not hardcoded codes) ----------
     See lib/accounts.ts: the wizard numbers accounts by QuickBooks type
     range, so every posting below resolves the account by name in the
     LIVE chart (creating it when missing) instead of using seed-era
     codes that pointed at the wrong accounts or none at all. */
  const ledger = useMemo(() => data?.ledger ?? [], [data]);
  const cash = useMemo(() => cashBalance(data?.accounts ?? [], ledger), [data, ledger]);

  const acctBalance = (code: string): number => accountBalance(data?.accounts ?? [], ledger, code);

  const openInvoices = useMemo(() => (data?.invoices ?? []).filter((i) => i.status !== "Paid"), [data]);
  /** Derived overdue: due before today and not Paid. The stored status
      is never "Overdue" — nothing assigns it — so the list, the badge
      and the filter all derive it on read. */
  const isInvoiceOverdue = (inv: Invoice) => inv.status !== "Paid" && inv.dueDate < today;
  /** Create a new invoice from an existing one (same customer, lines,
      amounts and tax) dated `date`, due 30 days later, and post it.
      The body the row "Duplicate" button and the Automation recurring
      invoice action share. */
  const createInvoiceFromTemplate = (d2: AppData, template: Invoice, date: string): Invoice => {
    const number = nextInvoiceNumber(d2.invoices);
    const due = new Date(date + "T00:00:00");
    due.setDate(due.getDate() + 30);
    // A duplicated invoice is a NEW document: derived-on-load
    // components become its real split (and persist via sidecar) —
    // but only when they sum to the stored tax EXACTLY. A legacy
    // combined-rate figure can differ from the per-component sum
    // by 1¢ (BC $11.46: stored tax $1.38, GST $0.57 + PST $0.80 =
    // $1.37); copying that split posted AR $12.84 against credits
    // of $12.83 and persisted hst ≠ Σ. exactTaxComponents keeps
    // the template's subtotal/tax/total untouched and falls back
    // to one unsplit legacy component for the exact stored tax.
    const subtotal = round2(template.subtotal);
    const hst = round2(template.hst);
    const taxComponents = exactTaxComponents(
      template.taxComponents?.map((c) => ({ ...c, derived: undefined })),
      hst
    );
    const next: Invoice = {
      ...template,
      subtotal,
      hst,
      total: round2(subtotal + hst),
      taxComponents: taxComponents.length > 0 ? taxComponents : undefined,
      id: uid("inv"),
      number,
      date,
      dueDate: isoLocalDate(due),
      status: "Unpaid",
      sentAt: undefined,
      amountPaid: undefined,
    };
    d2.invoices.push(next);
    const custName = d2.customers.find((c) => c.id === next.customerId)?.name ?? "";
    const base = { date: next.date, description: `Invoice ${next.number} — ${custName}`, ref: next.number };
    postEntries(d2, [
      { ...base, account: receivablesLabel(d2), debit: next.total, credit: 0 },
      { ...base, account: revenueLabel(d2, next.lines[0]?.desc ?? ""), debit: 0, credit: next.subtotal },
      ...invoiceTaxLines(d2, base, next.taxComponents, next.hst),
    ]);
    return next;
  };

  /** Post the still-unpaid balance of one invoice as received. The
      body the per-row "Mark paid" button and the bulk "Mark selected
      paid" action share — a partial payment already recorded is not
      posted twice. */
  const postInvoicePayment = (d2: AppData, inv: Invoice) => {
    const x = d2.invoices.find((i) => i.id === inv.id);
    if (!x) return;
    const remaining = round2(x.total - (x.amountPaid ?? 0));
    x.amountPaid = x.total;
    x.status = "Paid";
    postEntries(d2, [
      { date: today, description: `Payment received — ${x.number}`, account: bankLabel(d2), debit: remaining, credit: 0, ref: paymentRefFor(x.number) },
      { date: today, description: `Payment received — ${x.number}`, account: receivablesLabel(d2), debit: 0, credit: remaining, ref: paymentRefFor(x.number) },
    ]);
  };
  const openBills = useMemo(() => (data?.bills ?? []).filter((b) => b.status !== "Paid"), [data]);
  const openInvTotal = round2(openInvoices.reduce((s, i) => s + i.total, 0));
  const openBillTotal = round2(openBills.reduce((s, b) => s + b.total, 0));

  const nextRun = useMemo(() => {
    const runs = (data?.payRuns ?? []).filter((r) => r.status !== "Paid");
    runs.sort((a, b) => a.date.localeCompare(b.date));
    return runs[0] ?? null;
  }, [data]);

  /** Balance of the account with this name in the live chart (0 when the
      account doesn't exist yet). By name, not by code — the wizard's
      codes differ from the old seed numbering, so code-based lookups
      read the wrong accounts (a $500 long-term loan was showing up as
      payroll tax, and EI payable showed negative). */
  /** Guest payroll rule: a guest ENTRY (stored session ignored) can
      preview a guided pay run as an estimate, but cannot save it
      when Supabase is configured. Account entry (and local mode,
      where Supabase isn't configured) can save runs normally. */
  const payrollGuestBlocked = payrollGuestBlockedFor(enteredAs, supabaseConfigured);
  /** Every pay-run mutation (Quick draft, advance, delete, guided
      approve) goes through this gate — Quick draft and the list
      Advance/Delete buttons used to bypass the guided modal's guest
      block and save/advance/delete runs as a guest. */
  const guardGuestPayroll = (): boolean => {
    if (!payrollGuestBlocked) return false;
    showToast("Guest mode can preview payroll as an estimate — sign in to save, advance or delete pay runs.", "info");
    return true;
  };

  const balanceByName = (name: string): number => balanceByNameLib(data?.accounts ?? [], ledger, name);

  /* ---------- feature data (Planning / Revenue / Bank feeds /
      Reconciliation / Custom reports) — stored in details, so older
      copies that predate a feature simply read as empty. ---------- */
  const budgets: Budget[] = data?.details.budgets ?? [];
  const scenarios: Scenario[] = data?.details.scenarios ?? [];
  const revSchedules: RevSchedule[] = data?.details.revSchedules ?? [];
  const bankStatements: BankStatement[] = useMemo(() => data?.details.bankStatements ?? [], [data]);
  const reconRecords: ReconRecord[] = data?.details.reconRecords ?? [];
  const periodLocks: PeriodLock[] = data?.details.periodLocks ?? [];
  const savedReports: SavedReport[] = data?.details.savedReports ?? [];
  const learnedRules: LearnedRule[] = data?.details.learnedRules ?? [];

  /* ---------- bookkeeping automation (Automation tab) ----------
     Recurring transactions are detected live from the books (same
     payee + amount, 3+ times, roughly regular spacing) — nothing is
     stored for them, so they can never go stale. */
  const recurringSuggestions: RecurringSuggestion[] = useMemo(() => {
    if (!data) return [];
    const items: { date: string; description: string; amount: number; kind: "income" | "expense"; account: string; category: string }[] = [
      ...data.transactions.map((t) => ({ date: t.date, description: t.description, amount: t.amount, kind: t.kind, account: t.account, category: t.category })),
      ...data.expenses.map((e) => ({ date: e.date, description: e.description, amount: e.amount, kind: "expense" as const, account: e.account, category: e.category })),
      ...data.bills.map((b) => ({ date: b.date, description: b.description, amount: b.total, kind: "expense" as const, account: b.expenseAccount, category: "" })),
    ];
    return detectRecurring(items);
  }, [data]);

  /** Invoices that repeat for the same customer (3+ times, regular
      spacing) — the Automation card offers to raise the next one. */
  const recurringInvoiceSuggestions: RecurringInvoiceSuggestion[] = useMemo(() => {
    if (!data) return [];
    return detectRecurringInvoices(data.invoices, (id) => data.customers.find((c) => c.id === id)?.name ?? "Unknown customer");
  }, [data]);

  /** Unmatched statement lines, each with its best fuzzy ledger match
      (exact amount + near date scores highest). Shown in Automation so
      the user can confirm matches without opening Reconciliation. */
  const unmatchedWithMatches = useMemo(() => {
    if (!data) return [];
    const used = new Set<string>();
    for (const s of bankStatements)
      for (const l of s.lines) if (l.status === "matched" && l.matchedLedgerId) used.add(l.matchedLedgerId);
    const bankLedger = ledger.filter((l) => isBankCode(l.account.split(" ")[0]));
    const out: { statementId: string; statementName: string; line: BankStatement["lines"][number]; matches: ReturnType<typeof suggestLedgerMatches> }[] = [];
    for (const s of bankStatements) {
      for (const l of s.lines) {
        if (l.status === "matched") continue;
        out.push({ statementId: s.id, statementName: s.name, line: l, matches: suggestLedgerMatches(l, bankLedger, used) });
      }
    }
    return out;
  }, [data, bankStatements, ledger]);

  /** Is a date inside a locked accounting period? (Unlocked periods
      stay listed as history and don't count.) */
  const isPeriodLocked = (dateStr: string): boolean =>
    (data?.details.periodLocks ?? []).some((l) => l.period === dateStr.slice(0, 7) && !l.unlockedAt);

  /**
   * Period-lock guard for back-dated edits and postings. Returns true
   * when the date is locked (and tells the user why) — callers must
   * bail out when it returns true. Payroll calculations are never
   * touched; only the posting of a pay run dated in a locked period
   * is gated, the same as any other posting.
   */
  const guardLocked = (dateStr: string): boolean => {
    if (!isPeriodLocked(dateStr)) return false;
    showToast(
      `Period ${monthLabel(dateStr.slice(0, 7) + "-01")} is locked — reconciled periods can't be changed. Unlock it in Reconciliation first.`,
      "danger"
    );
    return true;
  };

  /** "Create rule from this" (Reconciliation): learn a rule from one
      statement line matched to a ledger entry, so the next time that
      payee appears it auto-categorises. The rule's account is the
      NON-bank side of the matched entry (same ref) — the bank leg
      itself would teach the rule the wrong account. User-created
      rules start at 2 hits: the explicit tap is the confirmation the
      learned-rule threshold is for, so the rule applies immediately. */
  const createRuleFromMatch = (description: string, ledgerEntryId: string) => {
    const entry = ledger.find((l) => l.id === ledgerEntryId);
    if (!entry) return;
    const counterpart = ledger.find(
      (l) => l.ref === entry.ref && l.id !== entry.id && !isBankCode(l.account.split(" ")[0])
    );
    const account = counterpart?.account ?? (!isBankCode(entry.account.split(" ")[0]) ? entry.account : "");
    const payee = payeeKey(description);
    if (!payee || !account) {
      showToast("Couldn't work out the account for that entry — create the rule from the Automation tab instead.", "danger");
      return;
    }
    const rule: LearnedRule = { id: uid("lr"), payee, account, category: "", hits: 2, lastUsed: today };
    update((d2) => {
      d2.details.learnedRules = mergeLearnedRules(d2.details.learnedRules ?? [], [rule]);
    }, `Rule created — “${payee}” will auto-categorise to ${account} next time.`);
  };

  /** Reconciliation status of one period (YYYY-MM): "reconciled" only
      when the bank, AR, AP and income/expense tie-out checks for that
      period are all recorded as reconciled. */
  const reconStatusForPeriod = (period: string): "reconciled" | "outstanding" | "not-checked" => {
    const recs = (data?.details.reconRecords ?? []).filter((r) => r.period === period);
    if (recs.length === 0) return "not-checked";
    const kinds: ReconRecord["kind"][] = ["bank", "ar", "ap", "tieout"];
    const ok = kinds.every((k) => recs.some((r) => r.kind === k && r.status === "reconciled"));
    return ok ? "reconciled" : "outstanding";
  };

  // Per-authority sales-tax summary from ledger balances (CRA
  // GST/HST-ITC, provincial PST/RST, Revenu Québec QST-ITR, legacy
  // combined) — always ties to the tax accounts.
  const salesTax: TaxSummary = taxSummary(data?.accounts ?? [], ledger);
  const hstOwing = salesTax.totalNet;
  /** The province's default sales-tax mode — labels the dashboard and
      reports tax rows ("HST 13%" in Ontario, "GST 5%" in Alberta…). */
  const provinceTaxMode = taxModeById(defaultTaxModeId(data?.details.province));
  const cppPayable = balanceByName("CPP Payable");
  const eiPayable = balanceByName("EI Payable");
  const incomeTaxPayable = balanceByName("Income Tax Payable");
  const deductionsPayable = round2(cppPayable + eiPayable + incomeTaxPayable);
  /** Next payroll remittance: the 15th of the month after the latest pay
      run — never a hard-coded demo date on fresh books. Uses
      remittanceDueDate, which rolls December over to Jan 15 of the next
      year; hand-rolled month+1 math produced "2026-13-15" (Invalid Date)
      once the demo books gained a December pay run. */
  const nextRemittance: string | null = useMemo(() => {
    if (!data || data.payRuns.length === 0) return null;
    const latest = [...data.payRuns].map((r) => r.date).sort().pop()!;
    return dateLabel(remittanceDueDate(latest));
  }, [data]);
  const cashBuffer = round2(cash - openBillTotal - (nextRun ? nextRun.net : 0));

  const invSort = useSortFilter<Invoice>();
  const billSort = useSortFilter<Bill>();
  const empSort = useSortFilter<Employee>();
  const acctSort = useSortFilter<Account>();
  const ledgerSort = useSortFilter<LedgerEntry>();

  const cashFlow = useMemo(() => {
    const byMonth = new Map<string, { inn: number; out: number }>();
    for (const l of ledger) {
      if (!isBankCode(l.account.split(" ")[0])) continue;
      // Opening balances (ref OPEN) are the starting point of the books,
      // not money received that month — counting them as "money in" made
      // the demo's first month read $106,518.10 in (of which $75,217.10
      // was the opening balance) and the forecast project that one-off
      // $75k as recurring monthly inflow. Operating cash flow only.
      if (l.ref === "OPEN") continue;
      const m = l.date.slice(0, 7);
      const cur = byMonth.get(m) ?? { inn: 0, out: 0 };
      cur.inn += l.debit;
      cur.out += l.credit;
      byMonth.set(m, cur);
    }
    return [...byMonth.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([m, v]) => ({ month: m, inn: round2(v.inn), out: round2(v.out) }));
  }, [ledger]);

  /* ---------- journal entries (Books tab) ----------
     Group ledger lines by their JE- reference so each manual journal
     entry reads as one entry, with a "reversed" flag when a matching
     JE-…-REV reversal exists. */
  const journalGroups = useMemo(() => {
    const map = new Map<string, { ref: string; date: string; description: string; debit: number; credit: number; lines: number; reversed: boolean }>();
    for (const l of ledger) {
      if (l.ref.startsWith("JE-") && l.ref.endsWith("-REV")) {
        const orig = map.get(l.ref.slice(0, -4));
        if (orig) orig.reversed = true;
        continue;
      }
      if (!l.ref.startsWith("JE-")) continue;
      const g = map.get(l.ref) ?? { ref: l.ref, date: l.date, description: l.description, debit: 0, credit: 0, lines: 0, reversed: false };
      g.debit = round2(g.debit + l.debit);
      g.credit = round2(g.credit + l.credit);
      g.lines += 1;
      if (l.date < g.date) g.date = l.date;
      map.set(l.ref, g);
    }
    return [...map.values()].sort((a, b) => b.date.localeCompare(a.date) || b.ref.localeCompare(a.ref));
  }, [ledger]);

  /* ---------- ledger helpers ---------- */
  const postEntries = (
    d: AppData,
    entries: { date: string; description: string; account: string; debit: number; credit: number; ref: string }[]
  ) => {
    // A line with no debit and no credit is not a posting — it only
    // clutters the ledger and Recent activity (a $0 "Contractor Fees"
    // line appeared on a pay run with no contractors). Drop it here so
    // every posting site gets the rule for free.
    for (const e of entries) {
      if (round2(e.debit) === 0 && round2(e.credit) === 0) continue;
      d.ledger.push({ id: uid("le"), ...e, debit: round2(e.debit), credit: round2(e.credit) });
    }
  };

  // Reverse only the CURRENT effective posting for a ref. Editing
  // re-posts under the same ref, so reversing every historical line
  // double-reversed on the second edit (invoice 100 -> 120 -> 130
  // left net AR 30). reverseRefLines nets ref + ref-REV per account
  // first — see lib/ledger.ts and tests/audit-fix.test.mjs.
  const reverseRef = (
    d: AppData,
    ref: string,
    date: string,
    note: string,
    exclude?: (l: LedgerEntry) => boolean
  ) => {
    d.ledger.push(...reverseRefLines(d.ledger, ref, date, note, () => uid("le"), exclude));
  };
  /** Delete a document AND its payments: the document ref plus the
      payment ref (legacy payments under the document number are
      caught by the first reversal — no exclusion on delete). */
  const reverseDocument = (d: AppData, number: string, date: string, note: string) => {
    reverseRef(d, number, date, note);
    reverseRef(d, paymentRefFor(number), date, note);
  };

  /** HST/GST return due dates (CRA rules, estimates): annual filers
      3 months after the fiscal year-end, quarterly filers 1 month
      after the quarter ends. The business's CRA-assigned reporting
      period decides which schedule applies. */
  const hstDue = useMemo(() => (data ? hstFilingDue(data.details?.fiscalYearEnd, today) : null), [data, today]);

  if (authState === "loading") {
    return (
      <main className="container py-5">
        <p className="text-muted">Loading…</p>
      </main>
    );
  }

  if (authState === "auth") {
    return (
      <AuthCard
        onLocal={enterGuest}
        onEnter={enterAccount}
        sessionEmail={user?.email ?? null}
      />
    );
  }

  if (!data) {
    return (
      <main className="container py-5">
        <p className="text-muted">Loading your books…</p>
      </main>
    );
  }

  const d = data.details;
  const displayName = profile === "company" ? d.operatingName || d.legalName || "Company" : d.fullName || "Personal";
  const displayAddr = profile === "company" ? d.companyAddress || d.address : d.address;

  /* ---------- Genie context: the app's own live books, for the
      floating helper. Read from the same computed values the Overview
      page shows, so Genie can never quote a number the app doesn't.

      NOTE: this is deliberately a plain const, NOT a useMemo. Home
      early-returns (loading / sign-in / no data yet) BEFORE this point,
      and every hook before those returns already ran on the earlier
      renders — a useMemo here would be the only hook after the early
      returns, so the hook count would change between renders of this
      component (19 while loading, 20 once the books load) and React
      crashes the page (minified error #310 on guest entry; verified by
      bisect Nov 29, 2026: static factory still crashed, removing the
      hook fixed it). A plain object rebuild per render is cheap (small
      object; the only work is sorting the pay-run list) and Genie only
      reacts to the snapshot TEXT changing, not to object identity. */
  const isDemoBooks =
    d.isDemo === true ||
    // Legacy fallback: books seeded before the isDemo flag existed
    // carry the seed's own dummy markers.
    d.legalName === "Demo Consulting Ltd." ||
    (d.fullName === "Alex Morgan" && d.email === "alex.morgan@example.com");
  const genieCtx: GenieContext = (() => {
    const latestRun = [...data.payRuns].sort((a, b) => b.date.localeCompare(a.date))[0] ?? null;
    return {
      displayName,
      profile,
      currency: d.currency || "CAD",
      isGuest: isGuestEntry(enteredAs),
      isDemo: isDemoBooks,
      isFresh: isFreshBooks(data),
      cash,
      openInvCount: openInvoices.length,
      openInvTotal,
      openBillCount: openBills.length,
      openBillTotal,
      expenseCount: data.expenses.length,
      employeeCount: data.employees.length,
      payRunCount: data.payRuns.length,
      latestPayRunDate: latestRun?.date ?? "",
      latestPayRunNet: latestRun?.net ?? 0,
      latestPayRunStatus: latestRun?.status ?? "",
      nextRemittance,
      taxOwing: salesTax.totalNet,
      taxBreakdown: salesTax.rows
        .filter((r) => r.key === "cra" || r.collected !== 0 || r.credits !== 0)
        .map((r) => `${r.label} net ${fmt(r.net)}`)
        .join("; "),
      provinceTaxLabel: provinceTaxMode.label,
      budgetCount: budgets.length,
      scenarioCount: scenarios.length,
      revScheduleCount: revSchedules.length,
      statementCount: bankStatements.length,
      reconCount: reconRecords.length,
      savedReportCount: savedReports.length,
    };
  })();

  const invRows = invSort.apply(
    data.invoices.filter((i) =>
      invStatusFilter === "all"
        ? true
        : invStatusFilter === "Overdue"
          ? isInvoiceOverdue(i)
          : i.status === invStatusFilter
    ),
    (i) => `${i.number} ${data.customers.find((c) => c.id === i.customerId)?.name ?? ""} ${i.status}`,
    (i, k) => (k === "date" ? i.date : k === "due" ? i.dueDate : k === "total" ? i.total : k === "subtotal" ? i.subtotal : i.number)
  );
  const billRows = billSort.apply(
    data.bills,
    (b) => `${b.number} ${data.vendors.find((v) => v.id === b.vendorId)?.name ?? ""} ${b.description} ${b.status}`,
    (b, k) => (k === "date" ? b.date : k === "total" ? b.total : b.number)
  );
  const empRows = empSort.apply(
    data.employees,
    (e) => `${e.name} ${e.role} ${e.type} ${e.email}`,
    (e) => e.name
  );
  const acctRows = acctSort.apply(
    data.accounts,
    (a) => `${a.code} ${a.name} ${a.type}`,
    (a) => a.name
  );
  const ledgerRows = ledgerSort.apply(
    [...ledger].slice(-100).reverse(),
    (l) => `${l.description} ${l.account} ${l.ref}`,
    (l, k) => (k === "date" ? l.date : k === "debit" ? l.debit : k === "credit" ? l.credit : l.date)
  );

  const revenueTotal = round2(
    data.accounts.filter((a) => a.type === "Income").reduce((s, a) => s + acctBalance(a.code), 0)
  );
  const expenseTotal = round2(
    data.accounts.filter((a) => a.type === "Expense").reduce((s, a) => s + acctBalance(a.code), 0)
  );
  const netIncome = round2(revenueTotal - expenseTotal);
  const assetTotal = round2(
    data.accounts.filter((a) => a.type === "Asset").reduce((s, a) => s + acctBalance(a.code), 0)
  );
  const liabTotal = round2(
    data.accounts.filter((a) => a.type === "Liability").reduce((s, a) => s + acctBalance(a.code), 0)
  );
  const equityTotal = round2(
    data.accounts.filter((a) => a.type === "Equity").reduce((s, a) => s + acctBalance(a.code), 0)
  );

  /* ---------- trial balance (Books tab) ----------
     Each account contributes a debit or a credit balance according to
     its natural direction; the two columns must agree to the cent. */
  const trialRows = data.accounts.map((a) => {
    const bal = acctBalance(a.code);
    const debitNormal = a.type === "Asset" || a.type === "Expense";
    const debit = debitNormal ? Math.max(0, bal) : Math.max(0, -bal);
    const credit = debitNormal ? Math.max(0, -bal) : Math.max(0, bal);
    return { account: a, debit: round2(debit), credit: round2(credit) };
  });
  const trialDebit = round2(trialRows.reduce((s, r) => s + r.debit, 0));
  const trialCredit = round2(trialRows.reduce((s, r) => s + r.credit, 0));

  /* ---------- financial planning (Planning tab) ----------
     All figures come from the ledger — never from a sample. */
  const trailing = (() => {
    const end = today || "9999-12-31";
    const start = today ? `${Number(today.slice(0, 4)) - 1}-${today.slice(5, 7)}-01` : "0000-01-01";
    const revenue = round2(
      data.accounts.filter((a) => a.type === "Income").reduce((s, a) => s + periodActivity(data.accounts, ledger, a.code, start, end), 0)
    );
    const expenses = round2(
      data.accounts.filter((a) => a.type === "Expense").reduce((s, a) => s + periodActivity(data.accounts, ledger, a.code, start, end), 0)
    );
    return { revenue, expenses, net: round2(revenue - expenses), start, end };
  })();

  /** Cash-flow forecast: average monthly money in/out over the months
      with bank activity (up to the last 6), projected forward; open
      invoices land in month 1 as expected receipts, open bills as
      expected payments. */
  const forecast = (() => {
    const months = new Map<string, { inn: number; out: number }>();
    for (const l of ledger) {
      if (!isBankCode(l.account.split(" ")[0])) continue;
      // Same rule as the cash-flow chart: opening balances (ref OPEN)
      // are not monthly receipts — including them made the forecast
      // project a one-off $75k opening balance as recurring inflow.
      if (l.ref === "OPEN") continue;
      const m = l.date.slice(0, 7);
      const cur = months.get(m) ?? { inn: 0, out: 0 };
      cur.inn += l.debit;
      cur.out += l.credit;
      months.set(m, cur);
    }
    const hist = [...months.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-6);
    const avgIn = hist.length > 0 ? round2(hist.reduce((s, [, v]) => s + v.inn, 0) / hist.length) : 0;
    const avgOut = hist.length > 0 ? round2(hist.reduce((s, [, v]) => s + v.out, 0) / hist.length) : 0;
    const rows: { month: string; inn: number; out: number; net: number; cash: number }[] = [];
    let running = cash;
    const base = today ? today.slice(0, 7) : "";
    for (let i = 1; i <= forecastMonths; i++) {
      const d = base ? new Date(Number(base.slice(0, 4)), Number(base.slice(5, 7)) - 1 + i, 1) : null;
      const label = d ? monthLabel(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`) : `Month ${i}`;
      const inn = round2(avgIn + (i === 1 ? openInvTotal : 0));
      const out = round2(avgOut + (i === 1 ? openBillTotal : 0));
      running = round2(running + inn - out);
      rows.push({ month: label, inn, out, net: round2(inn - out), cash: running });
    }
    return { rows, avgIn, avgOut, monthsWithData: hist.length };
  })();

  /* ---------- reconciliation (Recon tab) ----------
     Computed live from the ledger, the subledgers and the imported
     statements — the tab itself only records the result. */
  const recPeriod = reconPeriod || today.slice(0, 7);
  const recStmt = bankStatements.find((s) => s.id === reconStmtId) ?? null;
  const recPeriodEnd = recPeriod
    ? (() => {
        const [y, m] = recPeriod.split("-").map(Number);
        const last = new Date(y, m, 0).getDate();
        return `${recPeriod}-${String(last).padStart(2, "0")}`;
      })()
    : "";
  const recBankBalance = recPeriod
    ? round2(
        data.accounts
          .filter((a) => a.type === "Asset" && isBankCode(a.code))
          .reduce((s, a) => s + accountBalanceAsOf(data.accounts, ledger, a.code, recPeriodEnd), 0)
      )
    : 0;
  const recStmtLines = recStmt?.lines ?? [];
  const recMatchedStmt = recStmtLines.filter((l) => l.status === "matched");
  const recUnmatchedStmt = recStmtLines.filter((l) => l.status !== "matched");
  const recUnmatchedStmtNet = round2(recUnmatchedStmt.reduce((s, l) => s + l.amount, 0));
  const recLedgerBankInPeriod = recPeriod
    ? ledger.filter((l) => isBankCode(l.account.split(" ")[0]) && l.date.slice(0, 7) === recPeriod)
    : [];
  const recMatchedLedgerIds = new Set(recMatchedStmt.map((l) => l.matchedLedgerId).filter(Boolean));
  const recUnmatchedLedger = recLedgerBankInPeriod.filter((l) => !recMatchedLedgerIds.has(l.id));
  const recUnmatchedLedgerNet = round2(recUnmatchedLedger.reduce((s, l) => s + l.debit - l.credit, 0));
  const recStmtBalance = stmtBalance === "" ? null : parseFloat(stmtBalance);
  /** Statement = books + unmatched statement lines − unmatched ledger
      entries (deposits in transit and outstanding cheques). Zero
      difference = reconciled. */
  const recDifference =
    recStmtBalance === null ? null : round2(recStmtBalance - (recBankBalance + recUnmatchedStmtNet - recUnmatchedLedgerNet));
  const recArSubledger = openInvTotal;
  const recArGl = balanceByName("Accounts Receivable");
  const recArDiff = round2(recArSubledger - recArGl);
  const recApSubledger = openBillTotal;
  const recApGl = balanceByName("Accounts Payable");
  const recApDiff = round2(recApSubledger - recApGl);
  /** Income/expense tie-out: every ledger entry on an Income or
      Expense account in the period must trace to a source document. */
  const recTrace = (() => {
    if (!recPeriod) return { total: 0, traced: 0, untraceable: [] as typeof ledger };
    const inPeriod = ledger.filter(
      (l) =>
        l.date.slice(0, 7) === recPeriod &&
        data.accounts.some((a) => `${a.code} ${a.name}` === l.account && (a.type === "Income" || a.type === "Expense"))
    );
    const classify = (l: (typeof ledger)[number]): string => {
      if (l.ref === "OPEN") return "Opening balance";
      if (l.ref.startsWith("INV-")) return "Invoice";
      if (l.ref.startsWith("BILL-")) return "Bill";
      if (l.ref.startsWith("PR-")) return "Pay run";
      if (l.ref.startsWith("JE-")) return "Journal entry";
      if (l.ref.startsWith("tx-") || data.transactions.some((t) => t.id === l.ref)) return "Transaction";
      if (l.ref.startsWith("exp-") || data.expenses.some((e) => e.id === l.ref)) return "Expense";
      return "Untraceable";
    };
    const untraceable = inPeriod.filter((l) => classify(l) === "Untraceable");
    return { total: inPeriod.length, traced: inPeriod.length - untraceable.length, untraceable };
  })();
  /** AR/AP aging buckets for open invoices and bills. */
  const aging = (items: { dueDate: string; total: number }[]) => {
    const buckets = { current: 0, d30: 0, d60: 0, d90: 0, over90: 0 };
    // Before hydration `today` is "" — treat everything as current
    // for that first paint rather than calling Date.now() in render.
    const now = today ? new Date(today + "T00:00:00").getTime() : 0;
    for (const it of items) {
      const due = new Date(it.dueDate + "T00:00:00").getTime();
      const days = Math.floor((now - due) / 86400000);
      if (days <= 0) buckets.current = round2(buckets.current + it.total);
      else if (days <= 30) buckets.d30 = round2(buckets.d30 + it.total);
      else if (days <= 60) buckets.d60 = round2(buckets.d60 + it.total);
      else if (days <= 90) buckets.d90 = round2(buckets.d90 + it.total);
      else buckets.over90 = round2(buckets.over90 + it.total);
    }
    return buckets;
  };
  const arAging = aging(openInvoices.map((i) => ({ dueDate: i.dueDate, total: i.total })));
  const apAging = aging(openBills.map((b) => ({ dueDate: b.dueDate, total: b.total })));

  const NAV: [Tab, string][] = [
    ["overview", "Overview"],
    ["sales", "Sales"],
    ["expenses", "Expenses"],
    ["books", "Books"],
    ["payroll", "Payroll"],
    ["planning", "Planning"],
    ["revenue", "Revenue"],
    ["bank-feeds", "Bank feeds"],
    ["automation", "Automation"],
    ["recon", "Reconciliation"],
    ["reports", "Reports"],
    ["setup", "Setup"],
  ];

  /* Command-palette entries: every section plus the common "start
     something" actions. Deep links (?tab= / ?invoice=) still work —
     goTab keeps pushing them, and the palette only ever navigates or
     opens a form. */
  const payInvoice = payModal ? data?.invoices.find((i) => i.id === payModal.invoiceId) : undefined;
  const paletteItems: PaletteItem[] = [
    ...NAV.map(([key, label]): PaletteItem => ({ id: `tab-${key}`, label: `Go to ${label}`, hint: "Section", run: () => goTab(key) })),
    { id: "add-invoice", label: "Add invoice", hint: "Sales", run: () => setModal({ kind: "invoice" }) },
    { id: "add-expense", label: "Add expense", hint: "Expenses", run: () => setModal({ kind: "expense" }) },
    { id: "add-bill", label: "Add bill", hint: "Expenses", run: () => setModal({ kind: "bill" }) },
    { id: "import-statement", label: "Import bank statement", hint: "Bank feeds", run: () => setModal({ kind: "statement-import" }) },
    { id: "new-pay-run", label: "New pay run", hint: "Payroll", run: () => setModal({ kind: "payroll-run" }) },
  ];

  return (
    <main className="app-shell d-flex">
      <aside className="sidebar d-none d-lg-flex flex-column p-3">
        <div className="mb-4">
          <div className="brand-mark" aria-hidden="true">§</div><div className="h5 mb-0">Accounting &amp; Payroll</div>
          <small className="opacity-75">{displayName}</small>
        </div>
        <nav className="nav flex-column gap-1" aria-label="Sections">
          {NAV.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`nav-link text-start d-flex align-items-center gap-2 ${tab === key ? "active" : ""}`}
              onClick={() => goTab(key)}
              aria-current={tab === key ? "page" : undefined}
            >
              <NavIcon name={key} /> {label}
            </button>
          ))}
        </nav>
        <div className="mt-auto pt-3">
          <div className="small opacity-75 mb-2">
            {profile === "company" ? "Company books" : "Personal books"} · {d.currency || "CAD"}
          </div>
          <div className="btn-group w-100" role="group" aria-label="Bookkeeping profile">
            <button
              type="button"
              className={`btn btn-sm ${profile === "company" ? "btn-light" : "btn-outline-light"}`}
              onClick={() => setProfile("company")}
            >
              Company
            </button>
            <button
              type="button"
              className={`btn btn-sm ${profile === "personal" ? "btn-light" : "btn-outline-light"}`}
              onClick={() => setProfile("personal")}
            >
              Personal
            </button>
          </div>
        </div>
      </aside>

      <div className="flex-grow-1 min-vw-0">
        <div className="topbar py-2">
          <div className="container-fluid d-flex flex-wrap align-items-center gap-2 justify-content-between">
            <div className="d-flex align-items-center gap-2">
              <strong className="d-lg-none">Accounting &amp; Payroll</strong>
              <span className="badge text-bg-secondary d-none d-lg-inline">
                {NAV.find(([k]) => k === tab)?.[1] ?? ""}
              </span>
              <span className="pill pill-beta" title="Beta — figures are estimates; verify payroll and sales tax before remitting">
                Beta
              </span>
              {isDemoBooks && (
                <span className="pill pill-demo" title="Demo data is loaded — every name, company and figure is fictional sample data">
                  Demo data — fictional
                </span>
              )}
              <small className="text-muted d-none d-md-inline">
                {displayName} · {displayAddr}
              </small>
            </div>
            <div className="d-flex gap-2 align-items-center flex-wrap">
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                onClick={cycleTheme}
                title="Cycle theme: auto (follows your system) → light → dark"
              >
                Theme: {theme === "auto" ? "Auto" : theme === "light" ? "Light" : "Dark"}
              </button>
              {supabaseConfigured && accountUser && (
                <>
                  <span className="small text-muted d-none d-md-inline" title={accountUser.email}>
                    {accountUser.email}
                  </span>
                  {cloudStatus !== "idle" && (
                    <span
                      className={`badge ${
                        cloudStatus === "error"
                          ? "text-bg-danger"
                          : cloudStatus === "saving"
                            ? "text-bg-warning text-dark"
                            : "text-bg-success"
                      }`}
                    >
                      {cloudStatus === "saving"
                        ? "Syncing…"
                        : cloudStatus === "error"
                          ? syncBlockedKeys.has(cloudSyncBlockKey(accountUser.id, profile))
                            ? "Sync paused — account books not loaded"
                            : "Sync failed — saved in this browser"
                          : "✓ Synced to your account"}
                    </span>
                  )}
                  <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => void signOut()}>
                    Sign out
                  </button>
                </>
              )}
              {enteredAs === "guest" && (
                <>
                  <span className="badge text-bg-warning text-dark" title="Guest mode — your books are saved in this browser; sign in to sync them to your account">
                    Guest — saved in this browser
                  </span>
                  <span className="small text-muted" aria-live="polite">
                    {guestSaveStatus === "saving" ? "Saving…" : guestSaveStatus === "saved" ? "✓ Saved in this browser" : guestSaveStatus === "error" ? "Save failed — kept in this tab" : ""}
                  </span>
                  {supabaseConfigured && (
                    <button type="button" className="btn btn-sm btn-outline-primary" onClick={leaveToAuth}>
                      Sign in
                    </button>
                  )}
                </>
              )}
              <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => setPaletteOpen(true)} title="Quick jump — Ctrl/⌘ K">
                Quick jump ⌘K
              </button>
              <button type="button" className="btn btn-sm btn-outline-secondary d-none d-md-inline-block" onClick={() => goTab("setup")}>
                Company &amp; Personal details
              </button>
            </div>
          </div>
        </div>

        <div className="container-fluid container-lg py-3 app-content">
          <p className="text-muted small mb-3">
            {profile === "company"
              ? "Company bookkeeping for " + displayName + ". "
              : "Personal bookkeeping — your own money, kept separate from the company. "}
            {accountUser
              ? `Saved to your account (${accountUser.email}) and synced across devices. `
              : !supabaseConfigured
                ? "Guest mode — your books are saved in this browser; account sign-in is being set up. "
                : "Guest mode — your books are saved in this browser; sign in to sync them to your account. "}
            {isFreshBooks(data)
              ? "Your books start empty — finish the setup above, or add your first record."
              : "Edit or delete any row, and add your own."}{" "}
            Payroll tax figures are estimates from the 2026 CRA payroll tables (T4032-ON); verify before remitting.
          </p>

          {accountUser && syncBlockedKeys.has(cloudSyncBlockKey(accountUser.id, profile)) && (
            <div className="alert alert-warning d-flex flex-wrap justify-content-between align-items-center gap-2">
              <span>
                <strong>Sync is paused.</strong> Your account books could not be loaded, so what you see is
                this browser&rsquo;s copy (or empty books). Edits are saved in this browser only and will
                not overwrite your account. Reload to retry loading your account books — or, only if you
                mean to discard them, use &ldquo;Clear all data&rdquo; in Setup.
              </span>
              <button type="button" className="btn btn-sm btn-warning" onClick={() => window.location.reload()}>
                Reload and retry
              </button>
            </div>
          )}

          {data && !data.details.onboardingDone && isFreshBooks(data) && !showWizard && !bannerDismissed && (
            <div className="alert alert-info d-flex justify-content-between align-items-center gap-2">
              <span>
                <strong>Finish setting up your business</strong> — a few quick screens (business details, accounts,
                chart of accounts) and your books are ready. Your books stay empty until then.
              </span>
              <span className="d-inline-flex gap-2 flex-shrink-0 align-items-center">
                <button type="button" className="btn btn-sm btn-primary" onClick={() => openWizardFor(data)}>
                  Continue setup
                </button>
                <button type="button" className="btn-close btn-sm" aria-label="Dismiss this reminder for now" onClick={() => setBannerDismissed(true)} />
              </span>
            </div>
          )}

        {tab === "overview" && (
          <section className="view-enter">
            <div className="overview-hero mb-4">
              <div>
                <div className="d-flex flex-wrap gap-2 mb-2">
                  <span className="pill pill-beta">Beta</span>
                  {isDemoBooks && <span className="pill pill-demo">Demo data — fictional</span>}
                </div>
                <h2 className="overview-hero-title">{displayName}</h2>
                <p className="overview-hero-sub mb-0">
                  {nextRun
                    ? `Next: ${nextRun.period} payroll (${nextRun.status}) — net ${fmt(nextRun.net)}${nextRemittance ? `, remittance due ${nextRemittance}` : ""}. Ontario payroll figures are estimates; verify before remitting.`
                    : openInvoices.length > 0
                      ? `${openInvoices.length} open invoice${openInvoices.length === 1 ? "" : "s"} totalling ${fmt(openInvTotal)} to collect.`
                      : "No upcoming payroll or open invoices — add a record to get started."}
                </p>
              </div>
              <div className="overview-hero-actions">
                <button type="button" className="btn btn-light" onClick={() => goTab("payroll")}>Review payroll</button>
                <button type="button" className="btn btn-outline-light" onClick={() => goTab("sales")}>View invoices</button>
              </div>
            </div>
            <div className="row g-3 mb-4">
              <div className="col-6 col-md-3">
                <div className="card kpi-card h-100">
                  <div className="card-body">
                    <div className="text-muted small">Cash balance</div>
                    <div className="h4 mb-0">{fmt(cash)}</div>
                    <Sparkline data={cashFlow.map((m) => round2(m.inn - m.out))} color="#198754" />
                    <div className="text-muted small">
                      {cashFlow.length >= 2 ? "Bank account (1000) · monthly net cash trend" : "Bank account (1000)"}
                    </div>
                  </div>
                </div>
              </div>
              <div className="col-6 col-md-3">
                <div className="card kpi-card h-100">
                  <div className="card-body">
                    <div className="text-muted small">Next payroll</div>
                    <div className="h4 mb-0">{nextRun ? fmt(nextRun.net) : "—"}</div>
                    <div className="text-muted small">
                      {nextRun ? `${nextRun.period} · gross ${fmt(nextRun.gross)} · ${nextRun.status}` : "No upcoming pay run"}
                    </div>
                    {nextRun && cash > 0 && (
                      <>
                        <div className="progress progress-thin mt-2" role="progressbar" aria-valuenow={Math.round((nextRun.net / cash) * 100)} aria-valuemin={0} aria-valuemax={100} aria-label="Next payroll as share of cash">
                          <div className="progress-bar bg-warning" style={{ width: `${Math.min(100, (nextRun.net / cash) * 100)}%` }} />
                        </div>
                        <div className="text-muted small mt-1">{Math.round((nextRun.net / cash) * 100)}% of cash</div>
                      </>
                    )}
                  </div>
                </div>
              </div>
              <div className="col-6 col-md-3">
                <div className="card kpi-card h-100">
                  <div className="card-body">
                    <div className="text-muted small">Cash buffer</div>
                    <div className="h4 mb-0">{fmt(cashBuffer)}</div>
                    <div className="text-muted small">Cash after open bills + next payroll</div>
                    {cash > 0 && (
                      <>
                        <div className="progress progress-thin mt-2" role="progressbar" aria-valuenow={Math.round(Math.max(0, Math.min(100, (cashBuffer / cash) * 100)))} aria-valuemin={0} aria-valuemax={100} aria-label="Cash buffer as share of cash">
                          <div className="progress-bar bg-success" style={{ width: `${Math.max(0, Math.min(100, (cashBuffer / cash) * 100))}%` }} />
                        </div>
                        <div className="text-muted small mt-1">{Math.round(Math.max(0, Math.min(100, (cashBuffer / cash) * 100)))}% of cash left</div>
                      </>
                    )}
                  </div>
                </div>
              </div>
              <div className="col-6 col-md-3">
                <div className="card kpi-card h-100">
                  <div className="card-body">
                    <div className="text-muted small">Open invoices / bills</div>
                    <div className="h4 mb-0">
                      {fmt(openInvTotal)} <span className="text-muted fs-6">/ {fmt(openBillTotal)}</span>
                    </div>
                    <div className="text-muted small">
                      {openInvoices.length} invoices · {openBills.length} bills outstanding
                    </div>
                    {(() => {
                      const billed = round2(data.invoices.reduce((s, i) => s + i.total, 0));
                      const pct = billed > 0 ? Math.round(((billed - openInvTotal) / billed) * 100) : 0;
                      return (
                        <>
                          <div className="progress progress-thin mt-2" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Share of invoiced amounts collected">
                            <div className="progress-bar" style={{ width: `${pct}%` }} />
                          </div>
                          <div className="text-muted small mt-1">{pct}% collected</div>
                        </>
                      );
                    })()}
                  </div>
                </div>
              </div>
            </div>

            <div className="d-flex gap-2 flex-wrap mb-4">
              <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "import-records" })}>
                ⇪ Import records (.xlsx / .csv / .pdf / .docx)
              </button>
              <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "statement-import" })}>
                Import bank statement
              </button>
            </div>

            <div className="row g-3">
              <div className="col-md-7">
                <div className="card h-100">
                  <div className="card-body">
                    <h2 className="h6">Cash flow — money in vs money out <span className="text-muted fw-normal">(last 6 months with activity)</span></h2>
                    {cashFlow.length === 0 ? (
                      <div>
                        <p className="text-muted">No cash movements yet.</p>
                        {isFreshBooks(data) && (
                          <div>
                            <button type="button" className="btn btn-primary btn-sm" onClick={loadDemoData}>
                              Explore with sample data
                            </button>
                            <p className="text-muted small mb-0 mt-2">
                              Loads a fictional sample company so you can see the app with books in it. You can clear
                              it any time from Setup.
                            </p>
                          </div>
                        )}
                      </div>
                    ) : (
                      <>
                        <CashFlowChart data={cashFlow} />
                        <p className="small mb-0">
                          <span className="badge bg-success me-1">In</span>
                          <span className="badge bg-danger">Out</span>
                          <span className="text-muted ms-2">
                            Add transactions to build history.
                          </span>
                        </p>
                      </>
                    )}
                  </div>
                </div>
              </div>
              <div className="col-md-5">
                <div className="card h-100">
                  <div className="card-body">
                    <h2 className="h6">Tax &amp; remittance</h2>
                    <dl className="row mb-0">
                      <TaxSummaryRows summary={salesTax} compact />
                      <dt className="col-7">Payroll deductions payable</dt>
                      <dd className="col-5 text-end">{fmt(deductionsPayable)}</dd>
                      <dt className="col-7">Next payroll remittance due</dt>
                      <dd className="col-5 text-end">{nextRemittance ?? "—"}</dd>
                    </dl>
                    <h2 className="h6 mt-4">Recent activity</h2>
                    <ul className="list-unstyled small mb-0">
                      {[...ledger]
                        .filter((l) => round2(l.debit) !== 0 || round2(l.credit) !== 0)
                        .slice(-8)
                        .reverse()
                        .map((l) => (
                          <li key={l.id} className="border-bottom py-1 d-flex justify-content-between gap-2">
                            <span>
                              {dateLabel(l.date)} — {l.description}
                            </span>
                            <span className="text-nowrap">{l.debit > 0 ? fmt(l.debit) : `(${fmt(l.credit)})`}</span>
                          </li>
                        ))}
                    </ul>
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}

        {tab === "sales" && (
          <section>
            <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
              <h2 className="h5 mb-0">Sales</h2>
              <div className="btn-group" role="group" aria-label="Sales sections">
                <button type="button" className={`btn btn-sm ${salesSub === "invoices" ? "btn-primary" : "btn-outline-primary"}`} onClick={() => setSalesSub("invoices")}>
                  Invoices ({data.invoices.length})
                </button>
                <button type="button" className={`btn btn-sm ${salesSub === "customers" ? "btn-primary" : "btn-outline-primary"}`} onClick={() => setSalesSub("customers")}>
                  Customers ({data.customers.length})
                </button>
                <button type="button" className={`btn btn-sm ${salesSub === "products" ? "btn-primary" : "btn-outline-primary"}`} onClick={() => setSalesSub("products")}>
                  Products ({data.products.length})
                </button>
              </div>
            </div>
            {salesSub === "invoices" && (
              <>
                <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
                  <span className="d-flex gap-2 align-items-center flex-wrap">
                    <SearchBox value={invSort.query} onChange={invSort.setQuery} placeholder="Search invoices…" />
                    <select
                      className="form-select form-select-sm"
                      style={{ maxWidth: 150 }}
                      value={invStatusFilter}
                      onChange={(e) => setInvStatusFilter(e.target.value as typeof invStatusFilter)}
                      aria-label="Filter invoices by status"
                    >
                      <option value="all">All statuses</option>
                      <option value="Unpaid">Unpaid</option>
                      <option value="Paid">Paid</option>
                      <option value="Overdue">Overdue</option>
                    </select>
                  </span>
                  <span className="d-flex gap-2 align-items-center">
                    <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "import-records" })}>
                      Import records
                    </button>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => setModal({ kind: "invoice" })}>
                      + Add invoice
                    </button>
                  </span>
                </div>
                {openInvoices.length > 0 && (
                  <div className="d-flex gap-3 flex-wrap small text-muted mb-2" aria-label="Accounts receivable aging">
                    <span>
                      Current: <strong>{fmt(arAging.current)}</strong>
                    </span>
                    <span>
                      1–30 days: <strong>{fmt(arAging.d30)}</strong>
                    </span>
                    <span>
                      31–60 days: <strong>{fmt(arAging.d60)}</strong>
                    </span>
                    <span>
                      61–90 days: <strong>{fmt(arAging.d90)}</strong>
                    </span>
                    <span>
                      90+ days: <strong>{fmt(arAging.over90)}</strong>
                    </span>
                  </div>
                )}
                {selectedInvIds.length > 0 && (
                  <div className="alert alert-info py-2 d-flex justify-content-between align-items-center flex-wrap gap-2">
                    <span>
                      {selectedInvIds.length} invoice{selectedInvIds.length === 1 ? "" : "s"} selected
                    </span>
                    <span className="d-flex gap-2">
                      <button
                        type="button"
                        className="btn btn-success btn-sm"
                        onClick={() => {
                          if (guardLocked(today)) return;
                          const targets = data.invoices.filter((i) => selectedInvIds.includes(i.id) && i.status !== "Paid");
                          if (targets.length === 0) return;
                          update((d2) => {
                            targets.forEach((t) => postInvoicePayment(d2, t));
                          }, `${targets.length} invoice${targets.length === 1 ? "" : "s"} marked paid.`);
                          setSelectedInvIds([]);
                        }}
                      >
                        Mark selected paid
                      </button>
                      <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => setSelectedInvIds([])}>
                        Clear selection
                      </button>
                    </span>
                  </div>
                )}
                <div className="card mb-4">
              <div className="table-responsive">
                <table className="table table-hover mb-0 t-fit t-invoices">
                  <thead>
                    <tr>
                      <th>
                        <input
                          type="checkbox"
                          checked={invRows.length > 0 && invRows.every((i) => selectedInvIds.includes(i.id))}
                          onChange={(e) => setSelectedInvIds(e.target.checked ? invRows.map((i) => i.id) : [])}
                          aria-label="Select all invoices shown"
                        />
                      </th>
                      <SortTh label="Invoice" k="number" sortKey={invSort.sortKey} sortDir={invSort.sortDir} onSort={invSort.toggleSort} className="col-phone-hide" />
                      <th>Customer</th>
                      <SortTh label="Date" k="date" sortKey={invSort.sortKey} sortDir={invSort.sortDir} onSort={invSort.toggleSort} className="col-phone-hide" />
                      <SortTh label="Due" k="due" sortKey={invSort.sortKey} sortDir={invSort.sortDir} onSort={invSort.toggleSort} className="col-phone-hide" />
                      <th className="text-end col-phone-hide">Subtotal</th>
                      <th className="text-end col-phone-hide">Tax</th>
                      <SortTh label="Total" k="total" sortKey={invSort.sortKey} sortDir={invSort.sortDir} onSort={invSort.toggleSort} className="text-end" />
                      <th>Status</th>
                      <th className="col-action"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {invRows.map((inv) => {
                      const cust = data.customers.find((c) => c.id === inv.customerId);
                      return (
                        <tr key={inv.id}>
                          <td>
                            <input
                              type="checkbox"
                              checked={selectedInvIds.includes(inv.id)}
                              onChange={(e) => setSelectedInvIds((ids) => (e.target.checked ? [...ids, inv.id] : ids.filter((x) => x !== inv.id)))}
                              aria-label={`Select invoice ${inv.number}`}
                            />
                          </td>
                          <td className="col-phone-hide">
                            {inv.number}
                            {(inv.attachments?.length ?? 0) > 0 && (
                              <span className="badge bg-secondary ms-1" title={`${inv.attachments.length} image${inv.attachments.length === 1 ? "" : "s"} attached`}>
                                📎 {inv.attachments.length}
                              </span>
                            )}
                          </td>
                          <td>
                            {cust?.name ?? "—"}
                            <small className="text-muted d-block d-lg-none">{inv.number} · {dateLabel(inv.date)}</small>
                          </td>
                          <td className="col-phone-hide">{dateLabel(inv.date)}</td>
                          <td className={`col-phone-hide ${isInvoiceOverdue(inv) ? "text-danger fw-bold" : ""}`}>{dateLabel(inv.dueDate)}</td>
                          <td className="text-end col-phone-hide">{fmt(inv.subtotal)}</td>
                          <td className="text-end col-phone-hide">
                            {fmt(inv.hst)}
                            <div className="small text-muted">
                              {componentsLabel(inv.taxComponents, fmt) || inv.taxLabel || "HST 13%"}
                            </div>
                          </td>
                          <td className="text-end fw-bold">{fmt(inv.total)}</td>
                          <td>
                            <span
                              className={`badge ${inv.status === "Paid" ? "bg-success" : isInvoiceOverdue(inv) ? "bg-danger" : "bg-warning text-dark"}`}
                            >
                              {inv.status === "Paid" ? "Paid" : isInvoiceOverdue(inv) ? "Overdue" : "Unpaid"}
                            </span>
                            {inv.sentAt && <div className="small text-muted">Sent {dateLabel(inv.sentAt)}</div>}
                            {(inv.amountPaid ?? 0) > 0 && inv.status !== "Paid" && (
                              <div className="small text-muted">
                                Paid {fmt(inv.amountPaid ?? 0)} of {fmt(inv.total)}
                              </div>
                            )}
                          </td>
                          <td className="col-action">
                            <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => openDoc({ kind: "invoice", id: inv.id })}>
                              View
                            </button>
                            {inv.status !== "Paid" && (
                              <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setModal({ kind: "invoice", id: inv.id })}>
                                Edit
                              </button>
                            )}
                            {inv.status !== "Paid" && (
                              <button
                                type="button"
                                className="btn btn-sm btn-outline-success me-1"
                                onClick={() => {
                                  if (guardLocked(today)) return;
                                  update(
                                    (d2) => postInvoicePayment(d2, inv),
                                    `Invoice ${inv.number} marked paid — ${fmt(inv.total)} received.`
                                  );
                                }}
                              >
                                Mark paid
                              </button>
                            )}
                            {inv.status !== "Paid" && (
                              <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setPayModal({ invoiceId: inv.id })}>
                                Record payment
                              </button>
                            )}
                            {!inv.sentAt && inv.status !== "Paid" && (
                              <button
                                type="button"
                                className="btn btn-sm btn-outline-secondary me-1"
                                onClick={() =>
                                  update(
                                    (d2) => {
                                      const x = d2.invoices.find((i) => i.id === inv.id);
                                      if (x) x.sentAt = today;
                                    },
                                    `Invoice ${inv.number} marked sent.`
                                  )
                                }
                              >
                                Mark sent
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-sm btn-outline-secondary me-1"
                              onClick={() => {
                                if (guardLocked(today)) return;
                                const number = nextInvoiceNumber(data.invoices);
                                update(
                                  (d2) => {
                                    createInvoiceFromTemplate(d2, inv, today);
                                  },
                                  `Invoice duplicated as ${number} — posted to the ledger.`
                                );
                              }}
                            >
                              Duplicate
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-outline-danger"
                              aria-label={`Delete invoice ${inv.number}`}
                              onClick={() => {
                                if (guardLocked(inv.date) || guardLocked(today)) return;
                                update(
                                  (d2) => {
                                    reverseDocument(d2, inv.number, today, `delete invoice ${inv.number}`);
                                    d2.invoices = d2.invoices.filter((i) => i.id !== inv.id);
                                  },
                                  `Invoice ${inv.number} deleted — ledger entries reversed.`,
                                  "danger"
                                );
                              }}
                            >
                              Delete
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                    {invRows.length === 0 && (
                      <tr>
                        <td colSpan={10} className="text-muted text-center py-3">
                          {data.invoices.length === 0
                            ? "No invoices yet — add your first one."
                            : "No invoices match that search."}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
              </>
            )}

            {salesSub === "customers" && (
              <>
                <div className="d-flex justify-content-between align-items-center mb-2">
                  <h2 className="h5 mb-0">Customers</h2>
                  <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "customer" })}>
                    + Add customer
                  </button>
                </div>
                <div className="card">
                  <ul className="list-group list-group-flush">
                    {data.customers.map((c) => (
                      <li key={c.id} className="list-group-item d-flex justify-content-between align-items-start gap-2">
                        <span>
                          <strong>{c.name}</strong>
                          <br />
                          <small className="text-muted">
                            {c.email} · {c.phone}
                            {customerProvince(c) ? ` · ${customerProvince(c)} (place of supply)` : ""}
                          </small>
                        </span>
                        <span className="text-nowrap">
                          <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setModal({ kind: "customer", id: c.id })}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
                            aria-label={`Delete customer ${c.name}`}
                            onClick={() => update((d2) => { d2.customers = d2.customers.filter((x) => x.id !== c.id); })}
                          >
                            Delete
                          </button>
                        </span>
                      </li>
                    ))}
                    {data.customers.length === 0 && <li className="list-group-item text-muted">No customers yet.</li>}
                  </ul>
                </div>
              </>
            )}

            {salesSub === "products" && (
              <>
                <div className="d-flex justify-content-between align-items-center mb-2">
                  <h2 className="h5 mb-0">Products &amp; services</h2>
                  <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "product" })}>
                    + Add product / service
                  </button>
                </div>
                <div className="card">
                  <ul className="list-group list-group-flush">
                    {data.products.map((p) => (
                      <li key={p.id} className="list-group-item d-flex justify-content-between align-items-start gap-2">
                        <span>
                          <strong>{p.name}</strong> — {fmt(p.price)}
                          <br />
                          <small className="text-muted">
                            {p.description} · {p.taxable ? "Sales tax applies" : "No sales tax"}
                          </small>
                        </span>
                        <span className="text-nowrap">
                          <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setModal({ kind: "product", id: p.id })}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
                            aria-label={`Delete product ${p.name}`}
                            onClick={() => update((d2) => { d2.products = d2.products.filter((x) => x.id !== p.id); })}
                          >
                            Delete
                          </button>
                        </span>
                      </li>
                    ))}
                    {data.products.length === 0 && <li className="list-group-item text-muted">No products yet.</li>}
                  </ul>
                </div>
              </>
            )}
          </section>
        )}

        {tab === "expenses" && (
          <section>
            <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
              <h2 className="h5 mb-0">Bills</h2>
              <span className="d-flex gap-2 align-items-center">
                <SearchBox value={billSort.query} onChange={billSort.setQuery} placeholder="Search bills…" />
                <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "import-records" })}>
                  Import records
                </button>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setModal({ kind: "bill" })}>
                  + Add bill
                </button>
              </span>
            </div>
            <div className="card mb-4">
              <div className="table-responsive">
                <table className="table table-hover mb-0 t-fit t-invoices">
                  <thead>
                    <tr>
                      <SortTh label="Bill" k="number" sortKey={billSort.sortKey} sortDir={billSort.sortDir} onSort={billSort.toggleSort} className="col-phone-hide" />
                      <th>Vendor</th>
                      <SortTh label="Date" k="date" sortKey={billSort.sortKey} sortDir={billSort.sortDir} onSort={billSort.toggleSort} className="col-phone-hide" />
                      <th className="col-phone-hide">Description</th>
                      <th className="text-end col-phone-hide">Subtotal</th>
                      <th className="text-end col-phone-hide">Sales tax</th>
                      <SortTh label="Total" k="total" sortKey={billSort.sortKey} sortDir={billSort.sortDir} onSort={billSort.toggleSort} className="text-end" />
                      <th>Status</th>
                      <th className="col-action"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {billRows.map((b) => {
                      const vend = data.vendors.find((v) => v.id === b.vendorId);
                      return (
                        <tr key={b.id}>
                          <td className="col-phone-hide">
                            {b.number}
                            {(b.attachments?.length ?? 0) > 0 && (
                              <span className="badge bg-secondary ms-1" title={`${b.attachments.length} image${b.attachments.length === 1 ? "" : "s"} attached`}>
                                📎 {b.attachments.length}
                              </span>
                            )}
                          </td>
                          <td>
                            {vend?.name ?? "—"}
                            <small className="text-muted d-block d-lg-none">{b.number} · {dateLabel(b.date)}{b.description ? ` · ${b.description}` : ""}</small>
                          </td>
                          <td className="col-phone-hide">{dateLabel(b.date)}</td>
                          <td className="col-phone-hide">{b.description}</td>
                          <td className="text-end col-phone-hide">{fmt(b.subtotal)}</td>
                          <td className="text-end col-phone-hide">
                            {fmt(b.hst)}
                            <div className="small text-muted">
                              {componentsLabel(b.taxComponents, fmt) || b.taxLabel || ""}
                            </div>
                          </td>
                          <td className="text-end fw-bold">{fmt(b.total)}</td>
                          <td>
                            <span className={`badge ${b.status === "Paid" ? "bg-success" : "bg-warning text-dark"}`}>{b.status}</span>
                          </td>
                          <td className="col-action">
                            <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => openDoc({ kind: "bill", id: b.id })}>
                              View
                            </button>
                            {b.status !== "Paid" && (
                              <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setModal({ kind: "bill", id: b.id })}>
                                Edit
                              </button>
                            )}
                            {b.status !== "Paid" && (
                              <button
                                type="button"
                                className="btn btn-sm btn-outline-success me-1"
                                onClick={() => {
                                  if (guardLocked(today)) return;
                                  update(
                                    (d2) => {
                                      const x = d2.bills.find((i) => i.id === b.id);
                                      if (!x) return;
                                      x.status = "Paid";
                                      postEntries(d2, [
                                        { date: today, description: `Bill paid — ${x.number}`, account: payablesLabel(d2), debit: x.total, credit: 0, ref: paymentRefFor(x.number) },
                                        { date: today, description: `Bill paid — ${x.number}`, account: bankLabel(d2), debit: 0, credit: x.total, ref: paymentRefFor(x.number) },
                                      ]);
                                    },
                                    `Bill ${b.number} paid — ${fmt(b.total)}.`
                                  );
                                }}
                              >
                                Pay
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-sm btn-outline-danger"
                              aria-label={`Delete bill ${b.number}`}
                              onClick={() => {
                                if (guardLocked(b.date) || guardLocked(today)) return;
                                update(
                                  (d2) => {
                                    reverseDocument(d2, b.number, today, `delete bill ${b.number}`);
                                    d2.bills = d2.bills.filter((i) => i.id !== b.id);
                                  },
                                  `Bill ${b.number} deleted — ledger entries reversed.`,
                                  "danger"
                                );
                              }}
                            >
                              Delete
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                    {billRows.length === 0 && (
                      <tr>
                        <td colSpan={9} className="text-muted text-center py-3">
                          {data.bills.length === 0 ? "No bills yet — add your first one." : "No bills match that search."}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="row g-3">
              <div className="col-md-6">
                <div className="d-flex justify-content-between align-items-center mb-2">
                  <h2 className="h5 mb-0">Vendors</h2>
                  <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "vendor" })}>
                    + Add vendor
                  </button>
                </div>
                <div className="card">
                  <ul className="list-group list-group-flush">
                    {data.vendors.map((v) => (
                      <li key={v.id} className="list-group-item d-flex justify-content-between align-items-start gap-2">
                        <span>
                          <strong>{v.name}</strong>
                          <br />
                          <small className="text-muted">
                            {v.category} · {v.email} · {v.phone}
                          </small>
                        </span>
                        <span className="text-nowrap">
                          <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setModal({ kind: "vendor", id: v.id })}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
                            aria-label={`Delete vendor ${v.name}`}
                            onClick={() => update((d2) => { d2.vendors = d2.vendors.filter((x) => x.id !== v.id); })}
                          >
                            Delete
                          </button>
                        </span>
                      </li>
                    ))}
                    {data.vendors.length === 0 && <li className="list-group-item text-muted">No vendors yet.</li>}
                  </ul>
                </div>
              </div>
              <div className="col-md-6">
                <div className="d-flex justify-content-between align-items-center mb-2">
                  <h2 className="h5 mb-0">Expenses</h2>
                  <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "expense" })}>
                    + Add expense
                  </button>
                </div>
                <div className="card">
                  <ul className="list-group list-group-flush">
                    {data.expenses.map((e) => (
                      <li key={e.id} className="list-group-item d-flex justify-content-between align-items-start gap-2">
                        <span>
                          <strong>{e.description}</strong> — {fmt(e.amount)}
                          <br />
                          <small className="text-muted">
                            {dateLabel(e.date)} · {e.category} · {e.account}
                            {(e.hst ?? 0) > 0
                              ? ` · incl. ${componentsLabel(e.taxComponents, fmt) || `${fmt(e.hst ?? 0)} tax`}`
                              : ""}
                          </small>
                        </span>
                        <span className="text-nowrap">
                          <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setModal({ kind: "expense", id: e.id })}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
                            aria-label={`Delete expense ${e.description}`}
                            onClick={() => {
                              if (guardLocked(e.date) || guardLocked(today)) return;
                              update((d2) => {
                                reverseRef(d2, e.id, today, `delete expense ${e.description}`);
                                d2.expenses = d2.expenses.filter((x) => x.id !== e.id);
                              });
                            }}
                          >
                            Delete
                          </button>
                        </span>
                      </li>
                    ))}
                    {data.expenses.length === 0 && <li className="list-group-item text-muted">No expenses yet.</li>}
                  </ul>
                </div>
              </div>
            </div>
          </section>
        )}

        {tab === "books" && (
          <section>
            <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
              <h2 className="h5 mb-0">Books</h2>
              <span className="d-flex gap-2 align-items-center flex-wrap">
                <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "statement-import" })}>
                  Import bank statement
                </button>
                <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "txn" })}>
                  + Add transaction
                </button>
                <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "journal" })}>
                  + Journal entry
                </button>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setModal({ kind: "account" })}>
                  + Add account
                </button>
              </span>
            </div>
            <div className="btn-group mb-3 flex-wrap" role="group" aria-label="Books sections">
              <button type="button" className={`btn btn-sm ${booksSub === "accounts" ? "btn-primary" : "btn-outline-primary"}`} onClick={() => setBooksSub("accounts")}>
                Chart of accounts ({data.accounts.length})
              </button>
              <button type="button" className={`btn btn-sm ${booksSub === "ledger" ? "btn-primary" : "btn-outline-primary"}`} onClick={() => setBooksSub("ledger")}>
                General ledger
              </button>
              <button type="button" className={`btn btn-sm ${booksSub === "trial" ? "btn-primary" : "btn-outline-primary"}`} onClick={() => setBooksSub("trial")}>
                Trial balance
              </button>
              <button type="button" className={`btn btn-sm ${booksSub === "journals" ? "btn-primary" : "btn-outline-primary"}`} onClick={() => setBooksSub("journals")}>
                Journals ({journalGroups.length})
              </button>
              <button type="button" className={`btn btn-sm ${booksSub === "categories" ? "btn-primary" : "btn-outline-primary"}`} onClick={() => setBooksSub("categories")}>
                Categories
              </button>
              <button type="button" className={`btn btn-sm ${booksSub === "transactions" ? "btn-primary" : "btn-outline-primary"}`} onClick={() => setBooksSub("transactions")}>
                Transactions ({data.transactions.length})
              </button>
            </div>
            {booksSub === "accounts" && (
              <>
                <div className="d-flex justify-content-between align-items-center mb-2 flex-wrap gap-2">
                  <h2 className="h5 mb-0">Chart of accounts</h2>
                  <SearchBox value={acctSort.query} onChange={acctSort.setQuery} placeholder="Search accounts…" />
                </div>
                <div className="card mb-4">
              <div className="table-responsive">
                <table className="table table-hover mb-0 t-fit t-chart">
                  <thead>
                    <tr>
                      <th className="c-code">Code</th>
                      <th>Account</th>
                      <th className="col-phone-hide">Type</th>
                      <th className="text-end">Balance</th>
                      <th className="col-action"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {acctRows.map((a) => (
                      <tr key={a.id}>
                        <td>{a.code}</td>
                        <td>{a.name}</td>
                        <td className="col-phone-hide">{a.type}</td>
                        <td className="text-end">{fmt(acctBalance(a.code))}</td>
                        <td className="col-action">
                          <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setModal({ kind: "account", id: a.id })}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
                            aria-label={`Delete account ${a.code} ${a.name}`}
                            onClick={() => update((d2) => { d2.accounts = d2.accounts.filter((x) => x.id !== a.id); })}
                          >
                            Delete
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
              </>
            )}
            {booksSub === "ledger" && (
              <>
                <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
                  <h2 className="h5 mb-0">General ledger</h2>
                  <SearchBox value={ledgerSort.query} onChange={ledgerSort.setQuery} placeholder="Search ledger…" />
                </div>
            <p className="text-muted small">
              Every invoice, bill, payment, expense and pay run posts here automatically. &ldquo;Add transaction&rdquo;
              posts a simple cash entry: income credits the account you pick and debits cash; an expense debits the
              account and credits cash.
            </p>
            <div className="card">
              <div className="table-responsive">
                <table className="table table-hover mb-0 t-fit t-ledger">
                  <thead>
                    <tr>
                      <SortTh label="Date" k="date" sortKey={ledgerSort.sortKey} sortDir={ledgerSort.sortDir} onSort={ledgerSort.toggleSort} />
                      <th>Description</th>
                      <th className="col-phone-hide">Account</th>
                      <SortTh label="Debit" k="debit" sortKey={ledgerSort.sortKey} sortDir={ledgerSort.sortDir} onSort={ledgerSort.toggleSort} className="text-end" />
                      <SortTh label="Credit" k="credit" sortKey={ledgerSort.sortKey} sortDir={ledgerSort.sortDir} onSort={ledgerSort.toggleSort} className="text-end" />
                      <th className="col-phone-hide">Ref</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledgerRows.map((l) => (
                        <tr key={l.id}>
                          <td>{dateLabel(l.date)}</td>
                          <td>
                            {l.description}
                            <small className="text-muted d-block d-lg-none">{l.account}</small>
                          </td>
                          <td className="col-phone-hide">{l.account}</td>
                          <td className="text-end">{l.debit > 0 ? fmt(l.debit) : ""}</td>
                          <td className="text-end">{l.credit > 0 ? fmt(l.credit) : ""}</td>
                          <td className="text-muted small col-phone-hide">{l.ref}</td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
              </>
            )}
            {booksSub === "trial" && (
              <>
                <h2 className="h5 mt-4 mb-3">Trial balance</h2>
            <p className="text-muted small">
              Every account&apos;s balance, split into debit and credit. The two totals must agree — if they
              don&apos;t, something posted out of balance.
            </p>
            <div className="card mb-4">
              <div className="table-responsive">
                <table className="table table-hover mb-0 t-fit t-trial">
                  <thead>
                    <tr>
                      <th>Account</th>
                      <th className="col-phone-hide">Type</th>
                      <th className="text-end">Debit</th>
                      <th className="text-end">Credit</th>
                    </tr>
                  </thead>
                  <tbody>
                    {trialRows.map((r) => (
                      <tr key={r.account.id}>
                        <td>
                          {r.account.code} {r.account.name}
                          <small className="text-muted d-block d-lg-none">{r.account.type}</small>
                        </td>
                        <td className="col-phone-hide">{r.account.type}</td>
                        <td className="text-end">{r.debit > 0 ? fmt(r.debit) : ""}</td>
                        <td className="text-end">{r.credit > 0 ? fmt(r.credit) : ""}</td>
                      </tr>
                    ))}
                    {trialRows.length === 0 && (
                      <tr>
                        <td colSpan={4} className="text-muted text-center py-3">
                          Your books are empty — add accounts to see a trial balance.
                        </td>
                      </tr>
                    )}
                    {/* No colSpan over the phone-hidden Type column:
                        it spanned Account+Debit at 390px and squeezed
                        the Credit total to 0px. */}
                    <tr className="fw-bold border-top">
                      <td>Totals</td>
                      <td className="col-phone-hide"></td>
                      <td className="text-end">{fmt(trialDebit)}</td>
                      <td className="text-end">{fmt(trialCredit)}</td>
                    </tr>
                    <tr>
                      <td>Difference (should be $0.00)</td>
                      <td className="col-phone-hide"></td>
                      <td colSpan={2} className={`text-end fw-bold ${round2(trialDebit - trialCredit) === 0 ? "text-success" : "text-danger"}`}>
                        {fmt(round2(trialDebit - trialCredit))}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
              </>
            )}
            {booksSub === "journals" && (
              <>
                <h2 className="h5 mt-4 mb-3">Journal entries</h2>
            <p className="text-muted small">
              Full double-entry journals you posted by hand. Every journal must balance — debits equal credits —
              before it saves. Reversing a journal posts the mirror image, so the original stays on the record.
            </p>
            <div className="card mb-4">
              <div className="table-responsive">
                <table className="table table-hover mb-0 t-fit t-journal">
                  <thead>
                    <tr>
                      <th className="col-phone-hide">Ref</th>
                      <th className="col-phone-hide">Date</th>
                      <th>Description</th>
                      <th className="text-end">Debit</th>
                      <th className="text-end">Credit</th>
                      <th className="col-action"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {journalGroups.map((g) => (
                      <tr key={g.ref}>
                        <td className="col-phone-hide">{g.ref}</td>
                        <td className="col-phone-hide">{dateLabel(g.date)}</td>
                        <td>
                          {g.description}
                          <small className="text-muted d-block d-lg-none">{g.ref} · {dateLabel(g.date)}</small>
                          <br />
                          <small className="text-muted">
                            {g.lines} lines
                            {g.reversed ? " · Reversed" : ""}
                          </small>
                        </td>
                        <td className="text-end">{fmt(g.debit)}</td>
                        <td className="text-end">{fmt(g.credit)}</td>
                        <td className="col-action">
                          {!g.reversed && (
                            <button
                              type="button"
                              className="btn btn-sm btn-outline-secondary"
                              onClick={() => {
                                if (guardLocked(g.date) || guardLocked(today)) return;
                                update((d2) => {
                                  reverseRef(d2, g.ref, today, `reverse journal ${g.ref}`);
                                }, `Journal ${g.ref} reversed.`);
                              }}
                            >
                              Reverse
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                    {journalGroups.length === 0 && (
                      <tr>
                        <td colSpan={6} className="text-muted text-center py-3">
                          No journal entries yet — use “+ Journal entry” above to post one.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
              </>
            )}
            {booksSub === "categories" && (
              <CategoriesCard
              revenueCategories={data.details.revenueCategories ?? []}
              expenseCategories={data.details.expenseCategories ?? []}
              onChange={(rev, exp) =>
                update((d2) => {
                  d2.details.revenueCategories = rev;
                  d2.details.expenseCategories = exp;
                }, "Categories updated.")
              }
              />
            )}

            {booksSub === "transactions" && (
              <>
                {data.transactions.length === 0 ? (
                  <p className="text-muted">No quick transactions yet — use “+ Add transaction” above to post one.</p>
                ) : (
                  <>
                    <h2 className="h5 mt-4 mb-3">Quick transactions</h2>
                    <div className="card">
                      <ul className="list-group list-group-flush">
                        {data.transactions.map((t) => (
                          <li key={t.id} className="list-group-item d-flex justify-content-between align-items-start gap-2">
                            <span>
                              <strong>{t.description}</strong> — {fmt(t.amount)} · {t.kind}
                              <br />
                              <small className="text-muted">
                                {dateLabel(t.date)} · {t.category} · {t.account}
                                {t.source ? ` · ${t.source}` : ""}
                              </small>
                            </span>
                            <button
                              type="button"
                              className="btn btn-sm btn-outline-danger"
                              aria-label={`Delete transaction ${t.description}`}
                              onClick={() => {
                                if (guardLocked(t.date) || guardLocked(today)) return;
                                update((d2) => {
                                  reverseRef(d2, t.id, today, `delete transaction ${t.description}`);
                                  d2.transactions = d2.transactions.filter((x) => x.id !== t.id);
                                });
                              }}
                            >
                              Delete
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </>
                )}
              </>
            )}
          </section>
        )}

        {tab === "payroll" && (
          <section>
            <div className="card mb-4">
              <div className="card-body">
                <h2 className="h6">Payroll remittance</h2>
                <p className="mb-1">
                  CPP payable {fmt(cppPayable)} · EI payable {fmt(eiPayable)} · Income tax
                  payable {fmt(incomeTaxPayable)} — total <strong>{fmt(deductionsPayable)}</strong>
                </p>
                <p className="text-muted small mb-0">
                  {nextRemittance ? `Next remittance due ${nextRemittance}. ` : "No pay runs yet — remittance dates appear once you have payroll. "}
                  Deductions use the 2026 CRA payroll tables (T4032-ON) structure: CPP 5.95% + CPP2 4% on
                  earnings over $74,600, EI 1.63% (both year-to-date capped), federal/Ontario brackets with
                  basic-personal, CPP-base and EI credits, Ontario surtax and Health Premium. Estimates only —
                  confirm against CRA payroll tables (or the PDOC calculator) before remitting. Contractors
                  have no CPP/EI/tax withheld. Employer CPP is matched
                  dollar for dollar; employer EI is 1.4× the employee premium.
                </p>
              </div>
            </div>

            <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
              <h2 className="h5 mb-0">Employees</h2>
              <span className="d-flex gap-2 align-items-center">
                <SearchBox value={empSort.query} onChange={empSort.setQuery} placeholder="Search employees…" />
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setModal({ kind: "employee" })}>
                  + Add employee
                </button>
              </span>
            </div>
            <div className="card mb-4">
              <div className="table-responsive">
                <table className="table table-hover mb-0 t-fit t-employees">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th className="col-phone-hide">Role</th>
                      <th className="col-phone-hide">Type</th>
                      <th className="text-end">Pay<span className="d-none d-lg-inline"> (per period)</span><span className="d-lg-none"> / period</span></th>
                      <th className="col-action"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {empRows.map((e) => (
                      <tr key={e.id}>
                        <td className="c-namecell">
                          {e.name}
                          <br />
                          <small className="text-muted c-email">{e.email}</small>
                          <small className="text-muted d-block d-lg-none">{e.role} · {e.type === "salary" ? "Salary" : e.type === "hourly" ? "Hourly" : "Contractor"}</small>
                        </td>
                        <td className="col-phone-hide">{e.role}</td>
                        <td className="col-phone-hide">{e.type === "salary" ? "Salary" : e.type === "hourly" ? `Hourly (${e.hours}h × ${fmt(e.hourlyRate)})` : "Contractor"}{e.type !== "contractor" && (e.payPeriodsPerYear ?? 12) !== 12 ? <small className="text-muted d-block">{e.payPeriodsPerYear} pays/yr</small> : null}</td>
                        <td className="text-end">{fmt(grossFor(e))}</td>
                        <td className="col-action">
                          <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setModal({ kind: "employee", id: e.id })}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
                            aria-label={`Delete employee ${e.name}`}
                            onClick={() => update((d2) => { d2.employees = d2.employees.filter((x) => x.id !== e.id); })}
                          >
                            Delete
                          </button>
                        </td>
                      </tr>
                    ))}
                    {empRows.length === 0 && (
                      <tr>
                        <td colSpan={5} className="text-muted text-center py-3">
                          {data.employees.length === 0
                            ? "No employees yet — add your first one."
                            : "No employees match that search."}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="d-flex justify-content-between align-items-center mb-3">
              <h2 className="h5 mb-0">Pay runs</h2>
              <div className="text-end">
                <button
                  type="button"
                  className="btn btn-primary btn-sm me-2"
                  disabled={data.employees.length === 0}
                  onClick={() => setModal({ kind: "payroll-run" })}
                >
                  Guided pay run
                </button>
                <button
                  type="button"
                  className="btn btn-outline-secondary btn-sm"
                  disabled={data.employees.length === 0 || payrollGuestBlocked}
                  onClick={() => {
                    if (guardGuestPayroll()) return;
                    update((d2) => {
                      const n = d2.payRuns.length + 1;
                      // One stub per employee id — duplicate employee
                      // records must not double-withhold against caps.
                      const uniqueEmployees = [...new Map(d2.employees.map((e) => [e.id, e])).values()];
                      const stubs = uniqueEmployees.map((e) => stubForAdjusted(e, {}, ytdForEmployee(e, d2.payRuns, today)));
                      const gross = round2(stubs.reduce((s, x) => s + x.gross, 0));
                      const net = round2(stubs.reduce((s, x) => s + x.net, 0));
                      const totals = payRunTotals(stubs);
                      d2.payRuns.push({
                        id: uid("pr"),
                        period: `Pay run ${n} — ${new Date().toLocaleDateString("en-CA", { month: "long", year: "numeric" })}`,
                        date: today,
                        status: "Draft",
                        stubs,
                        gross,
                        net,
                        employerCpp: totals.employerCpp,
                        employerEi: totals.employerEi,
                        totalRemittance: totals.totalRemittance,
                        remittanceDue: remittanceDueDate(today),
                      });
                    });
                  }}
                >
                  + Quick draft
                </button>
                {data.employees.length === 0 && (
                  <div className="text-muted small mt-1">Add an employee first to run payroll.</div>
                )}
                {payrollGuestBlocked && (
                  <div className="text-muted small mt-1">Guest mode is preview-only for payroll — sign in to save, advance or delete pay runs.</div>
                )}
              </div>
            </div>
            {data.payRuns.map((run) => {
              const nextStatus: Record<string, string> = { Draft: "Review", Review: "Approved", Approved: "Paid" };
              const expanded = expandedRun === run.id;
              // Stale-run recheck: deductions drafted before another
              // run was Approved/Paid may now breach CPP/EI caps.
              const refresh = run.status !== "Paid" ? refreshPayRun(run, data.employees, data.payRuns) : null;
              const staleDetail = (refresh?.changed ?? [])
                .map((c) => `${c.name}: CPP ${fmt(c.before.cpp + (c.before.cpp2 ?? 0))} → ${fmt(c.after.cpp + (c.after.cpp2 ?? 0))}, EI ${fmt(c.before.ei)} → ${fmt(c.after.ei)}, net ${fmt(c.before.net)} → ${fmt(c.after.net)}`)
                .join("; ");
              return (
                <div className="card mb-3" key={run.id}>
                  <div className="card-body">
                    <div className="d-flex flex-wrap justify-content-between align-items-center gap-2">
                      <div>
                        <strong>{run.period}</strong>{" "}
                        <span className={`badge ${run.status === "Paid" ? "bg-success" : run.status === "Draft" ? "bg-secondary" : "bg-warning text-dark"}`}>
                          {run.status}
                        </span>
                        <div className="text-muted small">
                          {dateLabel(run.date)} · {run.stubs.length} people · Gross {fmt(run.gross)} · Net {fmt(run.net)}
                        </div>
                        <Stepper steps={["Draft", "Review", "Approve", "Paid"]} current={["Draft", "Review", "Approved", "Paid"].indexOf(run.status)} />
                      </div>
                      <div className="d-flex gap-2">
                        <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => setExpandedRun(expanded ? null : run.id)}>
                          {expanded ? "Hide stubs" : "View stubs"}
                        </button>
                        {run.status !== "Paid" && (
                          <button
                            type="button"
                            className="btn btn-sm btn-success"
                            disabled={payrollGuestBlocked}
                            onClick={() => {
                              if (guardGuestPayroll()) return;
                              // Period lock gates only the posting of a
                              // pay run dated in a locked period — the
                              // payroll calculation itself is untouched.
                              if (run.status === "Approved" && guardLocked(run.date)) return;
                              // Approve/Paid gate: a stale run is first
                              // recalculated against current Approved/
                              // Paid YTD and held at its current status
                              // for review — never approved/paid with
                              // cap-breaching CPP/EI. A breach recompute
                              // cannot cure blocks outright.
                              const ns0 = nextStatus[run.status];
                              if (refresh && refresh.breaches.length > 0) {
                                showToast(`Blocked — CPP/EI cap breach: ${refresh.breaches.join("; ")}. Fix the earlier run or opening YTD first.`, "danger");
                                return;
                              }
                              if (refresh && refresh.changed.length > 0 && (ns0 === "Approved" || ns0 === "Paid")) {
                                update((d2) => {
                                  const r = d2.payRuns.find((x) => x.id === run.id);
                                  if (!r) return;
                                  const totals = payRunTotals(refresh.stubs);
                                  r.stubs = refresh.stubs;
                                  r.gross = totals.gross;
                                  r.net = totals.net;
                                  r.employerCpp = totals.employerCpp;
                                  r.employerEi = totals.employerEi;
                                  r.totalRemittance = totals.totalRemittance;
                                });
                                setExpandedRun(run.id);
                                showToast(
                                  `This run was stale — recalculated against current Approved/Paid year-to-date before ${ns0 === "Paid" ? "paying" : "approving"} (${staleDetail}). Review the updated stubs, then click again to ${ns0 === "Paid" ? "mark paid" : "approve"}.`,
                                  "info"
                                );
                                return;
                              }
                              if (refresh && refresh.changed.length > 0 && ns0 === "Review") {
                                showToast(`Recalculated against current Approved/Paid year-to-date (${staleDetail}).`, "info");
                              }
                              update((d2) => {
                                const r = d2.payRuns.find((x) => x.id === run.id);
                                if (!r) return;
                                const ns = nextStatus[r.status];
                                if (!ns) return;
                                // Draft → Review refreshes in place.
                                if (refresh && refresh.changed.length > 0) {
                                  const totals = payRunTotals(refresh.stubs);
                                  r.stubs = refresh.stubs;
                                  r.gross = totals.gross;
                                  r.net = totals.net;
                                  r.employerCpp = totals.employerCpp;
                                  r.employerEi = totals.employerEi;
                                  r.totalRemittance = totals.totalRemittance;
                                }
                                r.status = ns as PayRun["status"];
                                if (ns === "Paid") {
                                  const postDate = r.date || today;
                                  const salaries = round2(
                                    r.stubs
                                      .filter((s) => d2.employees.find((e) => e.id === s.employeeId)?.type !== "contractor")
                                      .reduce((s, x) => s + x.gross, 0)
                                  );
                                  const contractor = round2(r.gross - salaries);
                                  const cpp = round2(r.stubs.reduce((s, x) => s + x.cpp + (x.cpp2 ?? 0), 0));
                                  const ei = round2(r.stubs.reduce((s, x) => s + x.ei, 0));
                                  const tax = round2(r.stubs.reduce((s, x) => s + x.fedTax + x.provTax, 0));
                                  // Employer share (CRA T4032-ON 2026): CPP + CPP2
                                  // matched dollar for dollar, EI at 1.4x.
                                  // It is a real employer cost, so it is
                                  // expensed and credited to the same
                                  // payables — the posting stays balanced.
                                  const employerCpp = round2(r.stubs.reduce((s, x) => s + (x.employerCpp ?? 0), 0));
                                  const employerEi = round2(r.stubs.reduce((s, x) => s + (x.employerEi ?? 0), 0));
                                  // Accounts resolved by NAME in the live chart — the
                                  // old hardcoded codes ("5000 Salaries & Wages",
                                  // "2200 CPP Payable" …) didn't exist in a
                                  // wizard-built chart, so the entries landed
                                  // on ghost accounts and every report read $0.
                                  // A line is only added when its amount is
                                  // non-zero, and its account is only created
                                  // then — a pay run with no contractors must
                                  // not mint a blank "Contractor Fees" account
                                  // or a $0 ledger line.
                                  const payLines: { account: string; debit: number; credit: number; description: string }[] = [];
                                  const addPayLine = (
                                    name: string,
                                    type: Account["type"],
                                    qbType: string,
                                    debit: number,
                                    credit: number,
                                    description: string
                                  ) => {
                                    if (round2(debit) === 0 && round2(credit) === 0) return;
                                    payLines.push({ account: ensureAccount(d2, name, type, qbType), debit, credit, description });
                                  };
                                  addPayLine("Salaries & Wages", "Expense", "Expense", salaries, 0, `Payroll — ${r.period}`);
                                  addPayLine("Contractor Fees", "Expense", "Expense", contractor, 0, `Payroll — ${r.period}`);
                                  addPayLine("Employer Payroll Costs", "Expense", "Expense", round2(employerCpp + employerEi), 0, `Payroll — ${r.period} (employer CPP/EI)`);
                                  addPayLine("CPP Payable", "Liability", "Other Current Liability", 0, round2(cpp + employerCpp), `Payroll — ${r.period}`);
                                  addPayLine("EI Payable", "Liability", "Other Current Liability", 0, round2(ei + employerEi), `Payroll — ${r.period}`);
                                  addPayLine("Income Tax Payable", "Liability", "Other Current Liability", 0, tax, `Payroll — ${r.period}`);
                                  if (round2(r.net) !== 0) {
                                    payLines.push({
                                      account: bankLabel(d2),
                                      debit: 0,
                                      credit: r.net,
                                      description: `Payroll — ${r.period} (net pay)`,
                                    });
                                  }
                                  postEntries(
                                    d2,
                                    payLines.map((l) => ({ date: postDate, description: l.description, account: l.account, debit: l.debit, credit: l.credit, ref: `PR-${r.id}` }))
                                  );
                                }
                              });
                            }}
                          >
                            {run.status === "Approved" ? "Mark paid — post to ledger" : `Move to ${nextStatus[run.status]}`}
                          </button>
                        )}
                        {run.status !== "Paid" && (
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
                            disabled={payrollGuestBlocked}
                            aria-label={`Delete pay run ${run.period}`}
                            onClick={() => {
                              if (guardGuestPayroll()) return;
                              update((d2) => { d2.payRuns = d2.payRuns.filter((x) => x.id !== run.id); });
                            }}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </div>
                    {refresh && refresh.changed.length > 0 && (
                      <div className="alert alert-warning py-2 mt-3 mb-0" role="alert">
                        <strong>Stale deductions:</strong> another Approved/Paid run changed the year-to-date since this run was calculated, so its CPP/EI no longer fits the annual caps ({staleDetail}).
                        {run.status === "Draft"
                          ? " Moving to Review recalculates it."
                          : ` ${run.status === "Approved" ? "Marking paid" : "Approving"} first recalculates it and holds for your review — it will not ${run.status === "Approved" ? "post" : "approve"} with the old amounts.`}
                      </div>
                    )}
                    {refresh && refresh.breaches.length > 0 && (
                      <div className="alert alert-danger py-2 mt-3 mb-0" role="alert">
                        <strong>CPP/EI cap breach:</strong> {refresh.breaches.join("; ")}. This run is blocked until the earlier run or opening YTD is fixed.
                      </div>
                    )}
                    {expanded && (
                      <div className="table-responsive mt-3">
                        <table className="table table-sm mb-0 t-fit t-stubs">
                          <thead>
                            <tr>
                              <th>Employee</th>
                              <th className="text-end">Gross</th>
                              <th className="text-end col-phone-hide">CPP</th>
                              {run.stubs.some((s) => (s.cpp2 ?? 0) > 0) && <th className="text-end col-phone-hide">CPP2</th>}
                              <th className="text-end col-phone-hide">EI</th>
                              <th className="text-end col-phone-hide">Fed tax</th>
                              <th className="text-end col-phone-hide">ON tax</th>
                              <th className="text-end">Net</th>
                              <th className="col-action"></th>
                            </tr>
                          </thead>
                          <tbody>
                            {run.stubs.map((s) => (
                              <tr key={s.employeeId}>
                                <td>
                                  {s.name}
                                  {s.bonus ? <small className="text-muted d-block">incl. {fmt(s.bonus)} bonus</small> : null}
                                  {s.hoursWorked !== undefined ? <small className="text-muted d-block">{s.hoursWorked}h this run</small> : null}
                                </td>
                                <td className="text-end">{fmt(s.gross)}</td>
                                <td className="text-end col-phone-hide">{fmt(s.cpp)}</td>
                                {run.stubs.some((x) => (x.cpp2 ?? 0) > 0) && <td className="text-end col-phone-hide">{fmt(s.cpp2 ?? 0)}</td>}
                                <td className="text-end col-phone-hide">{fmt(s.ei)}</td>
                                <td className="text-end col-phone-hide">{fmt(s.fedTax)}</td>
                                <td className="text-end col-phone-hide">{fmt(s.provTax)}</td>
                                <td className="text-end fw-bold">{fmt(s.net)}</td>
                                <td className="col-action">
                                  <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => openDoc({ kind: "stub", runId: run.id, employeeId: s.employeeId })}>
                                    Pay stub
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                    {expanded && (
                      <dl className="row mt-3 mb-0 small">
                        <dt className="col-7">Employer CPP (matched) + CPP2</dt>
                        <dd className="col-5 text-end">{fmt(round2(run.stubs.reduce((s, x) => s + (x.employerCpp ?? 0), 0)))}</dd>
                        <dt className="col-7">Employer EI (1.4× employee)</dt>
                        <dd className="col-5 text-end">{fmt(round2(run.stubs.reduce((s, x) => s + (x.employerEi ?? 0), 0)))}</dd>
                        <dt className="col-7 fw-bold">Total to remit to CRA</dt>
                        <dd className="col-5 text-end fw-bold">
                          {fmt(
                            run.totalRemittance ??
                              payRunTotals(run.stubs).totalRemittance
                          )}
                        </dd>
                        <dt className="col-7">Remittance due</dt>
                        <dd className="col-5 text-end">
                          {dateLabel(run.remittanceDue ?? remittanceDueDate(run.date))} (15th of the month after the pay date)
                        </dd>
                      </dl>
                    )}
                  </div>
                </div>
              );
            })}
            {data.payRuns.length === 0 && <p className="text-muted">No pay runs yet.</p>}

            {data.payRuns.length > 0 && (
              <div className="card mt-4" data-testid="payroll-register">
                <div className="card-body">
                  <div className="d-flex justify-content-between align-items-center flex-wrap gap-2">
                    <h2 className="h6 mb-0">Payroll register</h2>
                    <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => window.print()}>
                      Print register
                    </button>
                  </div>
                  <p className="text-muted small mb-2">
                    Every run, with the gross-to-net totals and what is owed to CRA. Use it for the remittance and
                    for T4 preparation. All figures are estimates from the 2026 CRA tables (T4032-ON).
                  </p>
                  <div className="table-responsive">
                    <table className="table table-sm mb-0 t-fit t-register">
                      <thead>
                        <tr>
                          <th>Period</th>
                          <th className="col-phone-hide">Status</th>
                          <th className="text-end col-phone-hide">Gross</th>
                          <th className="text-end">Net</th>
                          <th className="text-end col-phone-hide">CPP + CPP2</th>
                          <th className="text-end col-phone-hide">EI</th>
                          <th className="text-end col-phone-hide">Income tax</th>
                          <th className="text-end col-phone-hide">Employer share</th>
                          <th className="text-end">Total to remit</th>
                          <th className="text-end col-phone-hide">Due</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.payRuns.map((r) => {
                          const t = payRunTotals(r.stubs);
                          return (
                            <tr key={r.id}>
                              <td>
                                {r.period}
                                <small className="text-muted d-block d-lg-none">
                                  {r.status} · Gross {fmt(t.gross)} · Due {r.remittanceDue ?? remittanceDueDate(r.date)}
                                </small>
                              </td>
                              <td className="col-phone-hide">{r.status}</td>
                              <td className="text-end col-phone-hide">{fmt(t.gross)}</td>
                              <td className="text-end">{fmt(t.net)}</td>
                              <td className="text-end col-phone-hide">{fmt(t.cpp)}</td>
                              <td className="text-end col-phone-hide">{fmt(t.ei)}</td>
                              <td className="text-end col-phone-hide">{fmt(round2(t.fedTax + t.provTax))}</td>
                              <td className="text-end col-phone-hide">{fmt(round2(t.employerCpp + t.employerEi))}</td>
                              <td className="text-end fw-bold">{fmt(t.totalRemittance)}</td>
                              <td className="text-end col-phone-hide">{dateLabel(r.remittanceDue ?? remittanceDueDate(r.date))}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </section>
        )}

        {tab === "planning" && (
          <section>
            <h2 className="h5 mb-1">Financial planning</h2>
            <p className="text-muted small mb-4">
              Budgets, a cash-flow forecast and what-if scenarios — all fed by the same ledger your reports use, so
              the plan and the books can never drift apart. Nothing here is a sample: with empty books the forecast
              is empty too.
            </p>

            <div className="row g-3">
              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h3 className="h6">Budgets</h3>
                    <p className="text-muted small">Set a monthly or annual budget per income or expense account, then watch the actuals land against it.</p>
                    <BudgetForm
                      accounts={data.accounts.filter((a) => a.type === "Income" || a.type === "Expense")}
                      today={today}
                      onSave={(b) =>
                        update((d2) => {
                          const list = d2.details.budgets ?? [];
                          const i = list.findIndex(
                            (x) => x.accountCode === b.accountCode && x.period === b.period && x.year === b.year && (x.month ?? -1) === (b.month ?? -1)
                          );
                          if (i >= 0) list[i] = { ...list[i], amount: b.amount };
                          else list.push({ ...b, id: uid("bud") });
                          d2.details.budgets = list;
                        }, "Budget saved.")
                      }
                    />
                    <div className="table-responsive mt-3">
                      <table className="table table-sm mb-0 t-fit t-budgets">
                        <thead>
                          <tr>
                            <th>Account</th>
                            <th className="col-phone-hide">Period</th>
                            <th className="text-end">Budget</th>
                            <th className="text-end col-phone-hide">Actual</th>
                            <th className="text-end">Variance</th>
                            <th className="col-action"></th>
                          </tr>
                        </thead>
                        <tbody>
                          {budgets.map((b) => {
                            const [s, e] = budgetRange(b);
                            const acct = data.accounts.find((a) => a.code === b.accountCode);
                            const actual = periodActivity(data.accounts, ledger, b.accountCode, s, e);
                            const variance = round2(actual - b.amount);
                            const favourable = acct?.type === "Income" ? variance >= 0 : variance <= 0;
                            return (
                              <tr key={b.id}>
                                <td>
                                  {acct ? `${acct.code} ${acct.name}` : b.accountCode}
                                  <small className="text-muted d-block d-lg-none">
                                    {b.period === "annual" ? `${b.year} (annual)` : `${monthName(b.month ?? 0)} ${b.year}`} · Actual {fmt(actual)}
                                  </small>
                                </td>
                                <td className="col-phone-hide">
                                  {b.period === "annual" ? `${b.year} (annual)` : `${monthName(b.month ?? 0)} ${b.year}`}
                                </td>
                                <td className="text-end">{fmt(b.amount)}</td>
                                <td className="text-end col-phone-hide">{fmt(actual)}</td>
                                <td className={`text-end fw-bold ${variance === 0 ? "" : favourable ? "text-success" : "text-danger"}`}>
                                  {variance > 0 ? "+" : ""}
                                  {fmt(variance)}
                                  <br />
                                  <small className="text-muted">
                                    {b.amount !== 0 ? `${Math.round((variance / b.amount) * 100)}%` : "—"}
                                  </small>
                                </td>
                                <td className="col-action">
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-outline-danger"
                                    aria-label={`Delete budget ${b.accountCode} ${b.period} ${b.year}`}
                                    onClick={() =>
                                      update((d2) => {
                                        d2.details.budgets = (d2.details.budgets ?? []).filter((x) => x.id !== b.id);
                                      })
                                    }
                                  >
                                    Delete
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                          {budgets.length === 0 && (
                            <tr>
                              <td colSpan={6} className="text-muted text-center py-3">
                                No budgets yet — your books are empty until you add your first budget above.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </div>

              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h3 className="h6">Cash-flow forecast</h3>
                    <p className="text-muted small">
                      Average monthly money in {fmt(forecast.avgIn)} and out {fmt(forecast.avgOut)} over the last{" "}
                      {forecast.monthsWithData} month{forecast.monthsWithData === 1 ? "" : "s"} with bank activity
                      {forecast.monthsWithData === 0 ? " (none yet — add transactions or import a statement)" : ""}.
                      Open invoices ({fmt(openInvTotal)}) and open bills ({fmt(openBillTotal)}) land in month 1.
                    </p>
                    <div className="d-flex gap-2 align-items-center mb-2">
                      <label className="form-label mb-0 small" htmlFor="forecast-months">Project</label>
                      <select
                        id="forecast-months"
                        className="form-select form-select-sm"
                        style={{ maxWidth: 110 }}
                        value={forecastMonths}
                        onChange={(e) => setForecastMonths(Number(e.target.value))}
                      >
                        <option value={3}>3 months</option>
                        <option value={6}>6 months</option>
                        <option value={12}>12 months</option>
                      </select>
                    </div>
                    <div className="table-responsive">
                      <table className="table table-sm mb-0 t-fit t-forecast">
                        <thead>
                          <tr>
                            <th>Month</th>
                            <th className="text-end col-phone-hide">Money in</th>
                            <th className="text-end col-phone-hide">Money out</th>
                            <th className="text-end">Net</th>
                            <th className="text-end">Projected cash</th>
                          </tr>
                        </thead>
                        <tbody>
                          {forecast.rows.map((r) => (
                            <tr key={r.month} className={r.cash < 0 ? "table-danger" : ""}>
                              <td>
                                {r.month}
                                <small className="text-muted d-block d-lg-none">In {fmt(r.inn)} · Out {fmt(r.out)}</small>
                              </td>
                              <td className="text-end col-phone-hide">{fmt(r.inn)}</td>
                              <td className="text-end col-phone-hide">{fmt(r.out)}</td>
                              <td className={`text-end ${r.net >= 0 ? "text-success" : "text-danger"}`}>{fmt(r.net)}</td>
                              <td className="text-end fw-bold">{fmt(r.cash)}</td>
                            </tr>
                          ))}
                          {forecast.rows.length === 0 && (
                            <tr>
                              <td colSpan={5} className="text-muted text-center py-3">
                                No forecast yet.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                    {forecast.rows.some((r) => r.cash < 0) && (
                      <p className="text-danger small mt-2 mb-0">
                        The forecast dips below zero — projected cash runs out. That&apos;s a planning flag, not a
                        prediction: averages don&apos;t know about one-off receipts or payments coming up.
                      </p>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div className="card mt-3">
              <div className="card-body">
                <h3 className="h6">What-if scenarios</h3>
                <p className="text-muted small">
                  Trailing 12 months from the ledger: revenue {fmt(trailing.revenue)}, expenses {fmt(trailing.expenses)},
                  net {fmt(trailing.net)}. Shift either side and see the projected net income.
                </p>
                <ScenarioForm
                  onSave={(s) =>
                    update((d2) => {
                      const list = d2.details.scenarios ?? [];
                      list.push({ ...s, id: uid("scn") });
                      d2.details.scenarios = list;
                    }, "Scenario saved.")
                  }
                />
                <div className="table-responsive mt-3">
                  <table className="table table-sm mb-0 t-fit t-scenarios">
                    <thead>
                      <tr>
                        <th>Scenario</th>
                        <th className="col-phone-hide">Revenue shift</th>
                        <th className="col-phone-hide">Expense shift</th>
                        <th className="text-end col-phone-hide">Projected revenue</th>
                        <th className="text-end col-phone-hide">Projected expenses</th>
                        <th className="text-end">Projected net</th>
                        <th className="col-action"></th>
                      </tr>
                    </thead>
                    <tbody>
                      {scenarios.map((s) => {
                        const pRev = round2(trailing.revenue * (1 + s.revenueChangePct / 100));
                        const pExp = round2(trailing.expenses * (1 + s.expenseChangePct / 100));
                        const pNet = round2(pRev - pExp);
                        return (
                          <tr key={s.id}>
                            <td>
                              {s.name}
                              <small className="text-muted d-block d-lg-none">
                                Rev {s.revenueChangePct > 0 ? "+" : ""}{s.revenueChangePct}% · Exp {s.expenseChangePct > 0 ? "+" : ""}{s.expenseChangePct}%
                              </small>
                            </td>
                            <td className="col-phone-hide">{s.revenueChangePct > 0 ? "+" : ""}{s.revenueChangePct}%</td>
                            <td className="col-phone-hide">{s.expenseChangePct > 0 ? "+" : ""}{s.expenseChangePct}%</td>
                            <td className="text-end col-phone-hide">{fmt(pRev)}</td>
                            <td className="text-end col-phone-hide">{fmt(pExp)}</td>
                            <td className={`text-end fw-bold ${pNet >= trailing.net ? "text-success" : "text-danger"}`}>{fmt(pNet)}</td>
                            <td className="col-action">
                              <button
                                type="button"
                                className="btn btn-sm btn-outline-danger"
                                aria-label={`Delete scenario ${s.name}`}
                                onClick={() =>
                                  update((d2) => {
                                    d2.details.scenarios = (d2.details.scenarios ?? []).filter((x) => x.id !== s.id);
                                  })
                                }
                              >
                                Delete
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                      {scenarios.length === 0 && (
                        <tr>
                          <td colSpan={7} className="text-muted text-center py-3">
                            No scenarios yet — try “revenue +10%, expenses −5%” above to see the shape of it.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </section>
        )}

        {tab === "revenue" && (
          <section>
            <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
              <div>
                <h2 className="h5 mb-0">Revenue recognition</h2>
                <p className="text-muted small mb-0">
                  Some revenue is earned over time, not all at once — a 12-month support contract, a project paid
                  up front. Recognised the IFRS 15 / ASC 606 way: the invoice first lands in Deferred Revenue
                  (a liability — money you owe in work, not yet earned), then each slice moves to revenue as it is
                  earned. Every recognition posts a real journal entry.
                </p>
              </div>
              <div className="text-end">
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setModal({ kind: "rev-schedule" })} disabled={data.invoices.length === 0}>
                  + New recognition schedule
                </button>
                {data.invoices.length === 0 && (
                  <div className="text-muted small mt-1">Add an invoice first to create a recognition schedule.</div>
                )}
              </div>
            </div>

            <div className="row g-3 mb-3">
              <div className="col-md-4">
                <div className="card kpi-card h-100">
                  <div className="card-body">
                    <div className="text-muted small">Deferred revenue (unearned)</div>
                    <div className="h4 mb-0">{fmt(balanceByName("Deferred Revenue"))}</div>
                    <div className="text-muted small">Liability — work still owed to customers</div>
                  </div>
                </div>
              </div>
              <div className="col-md-4">
                <div className="card kpi-card h-100">
                  <div className="card-body">
                    <div className="text-muted small">Earned from schedules</div>
                    <div className="h4 mb-0">
                      {fmt(
                        revSchedules.reduce(
                          (s, sc) =>
                            s +
                            sc.entries.filter((e) => e.status === "recognized").reduce((a, e) => a + e.amount, 0) +
                            sc.milestones.filter((m) => m.status === "recognized").reduce((a, m) => a + m.amount, 0),
                          0
                        )
                      )}
                    </div>
                    <div className="text-muted small">Recognised so far across all schedules</div>
                  </div>
                </div>
              </div>
              <div className="col-md-4">
                <div className="card kpi-card h-100">
                  <div className="card-body">
                    <div className="text-muted small">Active schedules</div>
                    <div className="h4 mb-0">{revSchedules.filter((s) => s.status === "active").length}</div>
                    <div className="text-muted small">{revSchedules.filter((s) => s.status === "cancelled").length} cancelled</div>
                  </div>
                </div>
              </div>
            </div>

            {revSchedules.length === 0 && (
              <div className="alert alert-info">
                No recognition schedules yet — your books are empty here until you add one. Pick an invoice and
                spread its revenue over the contract term, or recognise it at milestones.
              </div>
            )}
            {revSchedules.map((s) => {
              const earned =
                s.entries.filter((e) => e.status === "recognized").reduce((a, e) => a + e.amount, 0) +
                s.milestones.filter((m) => m.status === "recognized").reduce((a, m) => a + m.amount, 0);
              const unearned = round2(s.total - earned);
              const pct = s.total > 0 ? Math.round((earned / s.total) * 100) : 0;
              return (
                <div className="card mb-3" key={s.id}>
                  <div className="card-body">
                    <div className="d-flex justify-content-between align-items-start flex-wrap gap-2">
                      <div>
                        <strong>
                          {s.invoiceNumber} — {s.description}
                        </strong>{" "}
                        <span className={`badge ${s.status === "active" ? "bg-success" : "bg-secondary"}`}>{s.status}</span>
                        <div className="text-muted small">
                          {s.customerName} · {s.method === "monthly" ? `${s.months} monthly slices` : "milestone-based"} ·{" "}
                          {dateLabel(s.startDate)} → {dateLabel(s.endDate)} · Total {fmt(s.total)}
                        </div>
                      </div>
                      <div className="text-end">
                        <div>
                          Earned <strong>{fmt(earned)}</strong> · Unearned <strong>{fmt(unearned)}</strong> · {pct}% recognised
                        </div>
                        <div className="progress progress-thin mt-1" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Revenue recognised">
                          <div className="progress-bar bg-success" style={{ width: `${pct}%` }} />
                        </div>
                      </div>
                    </div>
                    <div className="table-responsive mt-3">
                      <table className="table table-sm mb-0 t-fit t-rev">
                        <thead>
                          <tr>
                            <th>{s.method === "monthly" ? "Slice" : "Milestone"}</th>
                            <th className="col-phone-hide">Date</th>
                            <th className="text-end">Amount</th>
                            <th>Status</th>
                            <th className="col-action"></th>
                          </tr>
                        </thead>
                        <tbody>
                          {s.method === "monthly"
                            ? s.entries.map((e, i) => (
                                <tr key={e.id}>
                                  <td>
                                    Month {i + 1}
                                    <small className="text-muted d-block d-lg-none">{dateLabel(e.date)}</small>
                                  </td>
                                  <td className="col-phone-hide">{dateLabel(e.date)}</td>
                                  <td className="text-end">{fmt(e.amount)}</td>
                                  <td>
                                    <span className={`badge ${e.status === "recognized" ? "bg-success" : "bg-warning text-dark"}`}>
                                      {e.status === "recognized" ? "Recognised" : "Scheduled"}
                                    </span>
                                  </td>
                                  <td className="col-action">
                                    {s.status === "active" && e.status !== "recognized" && (
                                      <button
                                        type="button"
                                        className="btn btn-sm btn-outline-success"
                                        onClick={() => {
                                          if (guardLocked(e.date)) return;
                                          update((d2) => {
                                            const sc = (d2.details.revSchedules ?? []).find((x) => x.id === s.id);
                                            if (!sc) return;
                                            const en = sc.entries.find((x) => x.id === e.id);
                                            if (!en || en.status === "recognized") return;
                                            const ref = `REV-${s.id.slice(4, 10).toUpperCase()}-${en.id.slice(-4).toUpperCase()}`;
                                            postEntries(d2, [
                                              { date: en.date, description: `Revenue recognised — ${sc.description}`, account: sc.deferredAccount, debit: en.amount, credit: 0, ref },
                                              { date: en.date, description: `Revenue recognised — ${sc.description}`, account: sc.revenueAccount, debit: 0, credit: en.amount, ref },
                                            ]);
                                            en.status = "recognized";
                                            en.ledgerRef = ref;
                                          }, `Recognised ${fmt(e.amount)} — Dr Deferred Revenue / Cr Revenue.`);
                                        }}
                                      >
                                        Recognise
                                      </button>
                                    )}
                                  </td>
                                </tr>
                              ))
                            : s.milestones.map((m) => (
                                <tr key={m.id}>
                                  <td>
                                    {m.label}
                                    <small className="text-muted d-block d-lg-none">{dateLabel(m.date)}</small>
                                  </td>
                                  <td className="col-phone-hide">{dateLabel(m.date)}</td>
                                  <td className="text-end">{fmt(m.amount)}</td>
                                  <td>
                                    <span className={`badge ${m.status === "recognized" ? "bg-success" : "bg-warning text-dark"}`}>
                                      {m.status === "recognized" ? "Recognised" : "Pending"}
                                    </span>
                                  </td>
                                  <td className="col-action">
                                    {s.status === "active" && m.status !== "recognized" && (
                                      <button
                                        type="button"
                                        className="btn btn-sm btn-outline-success"
                                        onClick={() => {
                                          if (guardLocked(m.date)) return;
                                          update((d2) => {
                                            const sc = (d2.details.revSchedules ?? []).find((x) => x.id === s.id);
                                            if (!sc) return;
                                            const ms = sc.milestones.find((x) => x.id === m.id);
                                            if (!ms || ms.status === "recognized") return;
                                            const ref = `REV-${s.id.slice(4, 10).toUpperCase()}-${ms.id.slice(-4).toUpperCase()}`;
                                            postEntries(d2, [
                                              { date: ms.date, description: `Revenue recognised — ${sc.description} (${ms.label})`, account: sc.deferredAccount, debit: ms.amount, credit: 0, ref },
                                              { date: ms.date, description: `Revenue recognised — ${sc.description} (${ms.label})`, account: sc.revenueAccount, debit: 0, credit: ms.amount, ref },
                                            ]);
                                            ms.status = "recognized";
                                            ms.ledgerRef = ref;
                                          }, `Recognised ${fmt(m.amount)} — Dr Deferred Revenue / Cr Revenue.`);
                                        }}
                                      >
                                        Recognise
                                      </button>
                                    )}
                                  </td>
                                </tr>
                              ))}
                        </tbody>
                      </table>
                    </div>
                    {s.status === "active" && (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-danger mt-3"
                        onClick={() => {
                          if (guardLocked(today)) return;
                          update((d2) => {
                            const sc = (d2.details.revSchedules ?? []).find((x) => x.id === s.id);
                            if (!sc || sc.status !== "active") return;
                            const earnedSoFar =
                              sc.entries.filter((e) => e.status === "recognized").reduce((a, e) => a + e.amount, 0) +
                              sc.milestones.filter((m) => m.status === "recognized").reduce((a, m) => a + m.amount, 0);
                            const left = round2(sc.total - earnedSoFar);
                            if (left > 0) {
                              postEntries(d2, [
                                { date: today, description: `Schedule cancelled — ${sc.description} (unearned returned to revenue)`, account: sc.deferredAccount, debit: left, credit: 0, ref: `REV-${s.id.slice(4, 10).toUpperCase()}-CXL` },
                                { date: today, description: `Schedule cancelled — ${sc.description} (unearned returned to revenue)`, account: sc.revenueAccount, debit: 0, credit: left, ref: `REV-${s.id.slice(4, 10).toUpperCase()}-CXL` },
                              ]);
                            }
                            sc.status = "cancelled";
                          }, "Schedule cancelled — unearned balance returned to revenue.");
                        }}
                      >
                        Cancel schedule
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </section>
        )}

        {tab === "automation" && (
          <section data-testid="automation-review-queue">
            <h2 className="h5 mb-1">Bookkeeping automation</h2>
            <p className="text-muted small mb-4">
              The app suggests — you confirm. Auto-categories, recurring entries and ledger matches are always
              shown with their reason first, and nothing posts until you say so.
            </p>

            <div className="row g-3">
              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h3 className="h6">Auto-categorisation</h3>
                    <p className="text-muted small">
                      Keyword rules (Rogers → Telecom, Shell → Fuel…) plus rules learned from your own books: a
                      payee you have categorised the same way twice or more wins over a keyword rule. Every
                      suggestion still waits for your confirm at import.
                    </p>
                    {learnedRules.length === 0 ? (
                      <p className="text-muted small mb-2">
                        No learned rules yet — import a statement or post a few transactions, then come back and
                        tap “Learn from my books”.
                      </p>
                    ) : (
                      <ul className="list-group list-group-flush mb-2">
                        {learnedRules.slice(0, 8).map((r) => (
                          <li key={r.id} className="list-group-item d-flex justify-content-between align-items-center px-0">
                            <span className="small">
                              <strong>{r.payee}</strong> → {r.account}
                              <span className="text-muted d-block">{r.category} · used {r.hits}×</span>
                            </span>
                            <button
                              type="button"
                              className="btn btn-sm btn-outline-danger"
                              onClick={() =>
                                update((d2) => {
                                  d2.details.learnedRules = (d2.details.learnedRules ?? []).filter((x) => x.id !== r.id);
                                }, "Learned rule removed.")
                              }
                            >
                              Remove
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                    <button
                      type="button"
                      className="btn btn-outline-primary btn-sm"
                      onClick={() => {
                        const items = [
                          ...data.transactions.map((t) => ({ description: t.description, account: t.account, category: t.category })),
                          ...data.expenses.map((e) => ({ description: e.description, account: e.account, category: e.category })),
                          ...data.bills.map((b) => ({ description: b.description, account: b.expenseAccount, category: "" })),
                        ];
                        const fresh = learnRulesFromHistory(items);
                        update((d2) => {
                          d2.details.learnedRules = mergeLearnedRules(d2.details.learnedRules ?? [], fresh);
                        }, fresh.length === 0 ? "Nothing to learn yet — no payee appears twice with the same account." : `Learned ${fresh.length} rule${fresh.length === 1 ? "" : "s"} from your books.`);
                      }}
                    >
                      Learn from my books
                    </button>
                  </div>
                </div>
              </div>

              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h3 className="h6">Recurring transactions</h3>
                    <p className="text-muted small">
                      Same payee + same amount, 3 or more times, roughly monthly, biweekly or weekly. Tap “Create
                      next entry” to post the next one — it still needs your tap, and it never posts into a locked
                      period.
                    </p>
                    {recurringSuggestions.length === 0 ? (
                      <p className="text-muted small mb-0">None detected yet — they appear once a payee repeats 3+ times.</p>
                    ) : (
                      <ul className="list-group list-group-flush">
                        {recurringSuggestions.slice(0, 6).map((r) => (
                          <li key={r.id} className="list-group-item px-0">
                            <div className="d-flex justify-content-between align-items-start gap-2">
                              <span className="small">
                                <strong>{r.description}</strong> · {fmt(r.amount)} · {r.frequency} · {r.occurrences}×
                                <span className="text-muted d-block">
                                  Last {dateLabel(r.lastDate)} · next expected {dateLabel(r.nextDate)} → {r.account}
                                </span>
                              </span>
                              <button
                                type="button"
                                className="btn btn-sm btn-outline-primary text-nowrap"
                                onClick={() => {
                                  if (guardLocked(r.nextDate)) return;
                                  update((d2) => {
                                    const t: Txn = { id: uid("tx"), date: r.nextDate, account: r.account, description: r.description, amount: r.amount, kind: r.kind, category: r.category, source: `Recurring — ${r.frequency}` };
                                    d2.transactions.push(t);
                                    if (r.kind === "income") {
                                      postEntries(d2, [
                                        { date: r.nextDate, description: r.description, account: bankLabel(d2), debit: r.amount, credit: 0, ref: t.id },
                                        { date: r.nextDate, description: r.description, account: r.account, debit: 0, credit: r.amount, ref: t.id },
                                      ]);
                                    } else {
                                      postEntries(d2, [
                                        { date: r.nextDate, description: r.description, account: r.account, debit: r.amount, credit: 0, ref: t.id },
                                        { date: r.nextDate, description: r.description, account: bankLabel(d2), debit: 0, credit: r.amount, ref: t.id },
                                      ]);
                                    }
                                  }, `Posted recurring entry for ${dateLabel(r.nextDate)} — ${fmt(r.amount)}.`);
                                }}
                              >
                                Create next entry
                              </button>
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>

              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h3 className="h6">Recurring invoices</h3>
                    <p className="text-muted small">
                      Same customer + same work + same total, 3 or more times, roughly monthly, biweekly or weekly.
                      Tap “Create next invoice” to raise the next one from the most recent invoice — it still needs
                      your tap, and it never posts into a locked period.
                    </p>
                    {recurringInvoiceSuggestions.length === 0 ? (
                      <p className="text-muted small mb-0">None detected yet — they appear once a customer is billed the same way 3+ times.</p>
                    ) : (
                      <ul className="list-group list-group-flush">
                        {recurringInvoiceSuggestions.slice(0, 6).map((r) => (
                          <li key={r.id} className="list-group-item px-0">
                            <div className="d-flex justify-content-between align-items-start gap-2">
                              <span className="small">
                                <strong>{r.customerName}</strong> · {r.description} · {fmt(r.amount)} · {r.frequency} · {r.occurrences}×
                                <span className="text-muted d-block">
                                  Last {dateLabel(r.lastDate)} · next expected {dateLabel(r.nextDate)}
                                </span>
                              </span>
                              <button
                                type="button"
                                className="btn btn-sm btn-outline-primary text-nowrap"
                                onClick={() => {
                                  if (guardLocked(r.nextDate)) return;
                                  const number = nextInvoiceNumber(data.invoices);
                                  const due = new Date(r.nextDate + "T00:00:00");
                                  due.setDate(due.getDate() + 30);
                                  update((d2) => {
                                    const template = d2.invoices.find((i) => i.id === r.templateInvoiceId);
                                    if (template) createInvoiceFromTemplate(d2, template, r.nextDate);
                                  }, `Invoice ${number} created for ${r.customerName} — ${fmt(r.amount)}, due ${dateLabel(isoLocalDate(due))}.`);
                                }}
                              >
                                Create next invoice
                              </button>
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>

              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h3 className="h6">Filing &amp; payroll reminders</h3>
                    <p className="text-muted small">
                      Dates, not filings — check the CRA&rsquo;s numbers before you file. Your CRA-assigned reporting
                      period decides which GST/HST schedule applies; payroll remittances are due the 15th of the month
                      after each pay date.
                    </p>
                    {hstDue && (
                      <ul className="list-group list-group-flush">
                        <li className="list-group-item px-0 small">
                          <strong>GST/HST return — annual filer</strong>
                          <span className="text-muted d-block">
                            Due {dateLabel(hstDue.annual)} — 3 months after your fiscal year-end ({hstDue.yearEndLabel}
                            {hstDue.yearEndFallback ? ", assumed — set it in Setup if yours differs" : ""}).
                          </span>
                        </li>
                        <li className="list-group-item px-0 small">
                          <strong>GST/HST return — quarterly filer</strong>
                          <span className="text-muted d-block">Due {dateLabel(hstDue.quarterly)} — 1 month after the quarter ends.</span>
                        </li>
                        <li className="list-group-item px-0 small">
                          <strong>Payroll remittance</strong>
                          <span className="text-muted d-block">
                            {nextRemittance
                              ? `Next remittance due ${nextRemittance} — the 15th of the month after the latest pay run (CPP, EI and tax withheld).`
                              : "No pay runs yet — remittance dates appear once you have payroll."}
                          </span>
                        </li>
                        <li className="list-group-item px-0 small">
                          <strong>Sales tax owing</strong>
                          <span className="text-muted d-block">
                            {hstOwing > 0 ? `${fmt(hstOwing)} net owing across all authorities so far — set it aside for the returns.` : hstOwing < 0 ? `${fmt(-hstOwing)} in credits so far — you may be owed a refund.` : "Nothing owing on sales so far."}
                          </span>
                        </li>
                      </ul>
                    )}
                  </div>
                </div>
              </div>

              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h3 className="h6">Reconciliation help — unmatched lines</h3>
                    <p className="text-muted small">
                      Statement lines with no ledger match yet, with the closest match suggested (exact amount +
                      near date scores highest). Confirm a match here, or match by hand in Reconciliation.
                    </p>
                    {unmatchedWithMatches.length === 0 ? (
                      <p className="text-muted small mb-0">
                        Nothing unmatched — import a statement to see lines here.
                      </p>
                    ) : (
                      <ul className="list-group list-group-flush">
                        {unmatchedWithMatches.slice(0, 8).map(({ statementId, statementName, line, matches }) => {
                          const best = matches[0];
                          const bestEntry = best ? ledger.find((l) => l.id === best.ledgerId) : undefined;
                          return (
                            <li key={line.id} className="list-group-item px-0">
                              <div className="small">
                                <strong>{line.description}</strong> · {dateLabel(line.date)} · <span className={line.amount >= 0 ? "text-success" : "text-danger"}>{fmt(line.amount)}</span>
                                <span className="text-muted d-block">{statementName}</span>
                                {best && bestEntry ? (
                                  <span className="d-block">
                                    Suggested: {bestEntry.description} ({dateLabel(bestEntry.date)}, {fmt(round2(bestEntry.debit - bestEntry.credit))}) —{" "}
                                    <span className={`badge ${best.confidence === "high" ? "bg-success" : "bg-warning text-dark"}`}>{best.confidence}</span>{" "}
                                    <span className="text-muted">{best.reason}</span>
                                  </span>
                                ) : (
                                  <span className="text-muted d-block">No close ledger match — match by hand in Reconciliation.</span>
                                )}
                              </div>
                              {best && (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-outline-primary mt-1"
                                  onClick={() =>
                                    update((d2) => {
                                      const st = (d2.details.bankStatements ?? []).find((s) => s.id === statementId);
                                      const ln = st?.lines.find((x) => x.id === line.id);
                                      if (ln) {
                                        ln.status = "matched";
                                        ln.matchedLedgerId = best.ledgerId;
                                      }
                                    }, "Statement line matched to the ledger.")
                                  }
                                >
                                  Match this entry
                                </button>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    <button type="button" className="btn btn-outline-primary btn-sm mt-2" onClick={() => goTab("recon")}>
                      Open Reconciliation
                    </button>
                  </div>
                </div>
              </div>

              <div className="col-md-6">
                <div className="card h-100 border-success">
                  <div className="card-body">
                    <h3 className="h6">Import — the review queue</h3>
                    <p className="mb-2">
                      Import is a 3-step review, not a silent sync: <strong>choose a file → review &amp;
                      categorise → confirm &amp; post</strong>. Every line gets an auto-category suggestion with
                      its reason, possible duplicates are flagged and unticked, and nothing is saved until you
                      confirm.
                    </p>
                    <p className="text-muted small mb-3">
                      Works with CSV and OFX/QFX exports (RBC, TD, Scotiabank, BMO, CIBC) or a photo of the
                      statement (read by OCR in your browser). Direct bank feeds (Plaid / Flinks) are still{" "}
                      <span className="badge text-bg-warning text-dark">Not connected</span> — see Bank feeds for
                      the honest setup steps. The app never asks for a bank login.
                    </p>
                    <span className="d-flex gap-2 flex-wrap">
                      <button type="button" className="btn btn-success btn-sm" onClick={() => setModal({ kind: "statement-import" })}>
                        Import bank statement
                      </button>
                      <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "import-records" })}>
                        Import records
                      </button>
                      <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => goTab("bank-feeds")}>
                        Bank feeds
                      </button>
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}

        {tab === "bank-feeds" && (
          <section>
            <h2 className="h5 mb-1">Bank feeds</h2>
            <p className="text-muted small mb-4">
              A direct bank feed pulls your transactions in automatically. This app does not have one yet — here is
              the honest state of it, what turning one on takes, and the import that works today.
            </p>

            <div className="row g-3">
              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h3 className="h6">
                      Direct feed status: <span className="badge text-bg-warning text-dark">Not connected</span>
                    </h3>
                    <p className="mb-2">
                      No bank is connected, and no bank login has ever been asked for or stored. Banks don&apos;t
                      let apps log in as you — a direct feed runs through a third-party aggregator:
                    </p>
                    <ul className="mb-2">
                      <li>
                        <strong>Plaid</strong> — works with US and Canadian banks.
                      </li>
                      <li>
                        <strong>Flinks</strong> — built for Canadian banks.
                      </li>
                    </ul>
                    <p className="mb-2">Turning a direct feed on needs the owner to:</p>
                    <ol className="mb-2">
                      <li>Create an account with Plaid or Flinks (their sandbox is free for testing; production is usually paid, per connected account).</li>
                      <li>Copy the aggregator&apos;s API keys into this app&apos;s hosting settings (Vercel environment variables) — never into the app itself, and never a bank password.</li>
                      <li>Connect each bank once through the aggregator&apos;s secure window, which the bank itself shows.</li>
                    </ol>
                    <p className="text-muted small mb-3">
                      The app itself will never ask for your bank username or password, and it will never store one.
                      If any screen ever asks for it, don&apos;t enter it.
                    </p>
                    <button
                      type="button"
                      className="btn btn-outline-primary btn-sm"
                      onClick={async () => {
                        const checklist = [
                          "Bank feed setup — Accounting & Payroll",
                          "1. Create a Plaid (US + Canada) or Flinks (Canadian banks) account.",
                          "2. Copy the aggregator API keys into the Vercel environment variables.",
                          "3. Connect each bank once through the aggregator's secure window.",
                          "The app never asks for or stores bank logins.",
                        ].join("\n");
                        try {
                          await navigator.clipboard.writeText(checklist);
                          setChecklistCopied(true);
                          window.setTimeout(() => setChecklistCopied(false), 3000);
                        } catch {
                          showToast("Could not copy — your browser blocked clipboard access.", "danger");
                        }
                      }}
                    >
                      {checklistCopied ? "Checklist copied ✓" : "Copy setup checklist"}
                    </button>
                  </div>
                </div>
              </div>
              <div className="col-md-6">
                <div className="card h-100 border-success">
                  <div className="card-body">
                    <h3 className="h6">What works today — import a statement</h3>
                    <p className="mb-2">
                      Until a direct feed is set up, the working path is the bank-statement import: a photo of the
                      statement (read by OCR in your browser) or a .csv / .ofx / .qfx export from your bank. You review
                      every line before anything is saved — each line gets an auto-category suggestion with its
                      reason, duplicates are flagged and unticked — and every imported line is kept for
                      reconciliation. See the Automation tab for learned rules, recurring entries and match help.
                    </p>
                    <p className="text-muted small mb-3">
                      {bankStatements.length === 0
                        ? "No statements imported yet."
                        : `${bankStatements.length} statement${bankStatements.length === 1 ? "" : "s"} imported — see Reconciliation to match them against the ledger.`}
                    </p>
                    <span className="d-flex gap-2 flex-wrap">
                      <button type="button" className="btn btn-success btn-sm" onClick={() => setModal({ kind: "statement-import" })}>
                        Import bank statement
                      </button>
                      <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => goTab("recon")}>
                        Go to Reconciliation
                      </button>
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}

        {tab === "recon" && (
          <section>
            <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
              <div>
                <h2 className="h5 mb-0">Reconciliation</h2>
                <p className="text-muted small mb-0">
                  One workflow that ties every transaction together: the bank statement against the ledger, the
                  customer and vendor subledgers against their control accounts, and every income and expense entry
                  against its source document. Reports are only as good as this page.
                </p>
              </div>
              <span className="d-flex gap-2 align-items-center">
                <label className="form-label mb-0 small" htmlFor="recon-period">Period</label>
                <input
                  id="recon-period"
                  type="month"
                  className="form-control form-control-sm"
                  style={{ maxWidth: 170 }}
                  value={recPeriod}
                  onChange={(e) => {
                    setReconPeriod(e.target.value);
                    setReconStmtId("");
                    setStmtBalance("");
                  }}
                />
              </span>
            </div>

            {recPeriod === "" ? (
              <div className="alert alert-info">Pick a period above to reconcile it.</div>
            ) : (
              <>
                <div className="alert alert-light border d-flex justify-content-between align-items-center flex-wrap gap-2">
                  <span>
                    Period <strong>{monthLabel(recPeriod + "-01")}</strong> — reconciliation status:{" "}
                    <span
                      className={`badge ${
                        reconStatusForPeriod(recPeriod) === "reconciled"
                          ? "bg-success"
                          : reconStatusForPeriod(recPeriod) === "outstanding"
                            ? "bg-warning text-dark"
                            : "bg-secondary"
                      }`}
                    >
                      {reconStatusForPeriod(recPeriod) === "reconciled"
                        ? "Fully reconciled"
                        : reconStatusForPeriod(recPeriod) === "outstanding"
                          ? "Items outstanding"
                          : "Not checked yet"}
                    </span>
                  </span>
                  <span className="text-muted small">
                    {isPeriodLocked(recPeriod) ? "🔒 This period is locked against back-dated edits." : "Not locked."}
                  </span>
                </div>

                <div className="card mb-3">
                  <div className="card-body">
                    <h3 className="h6">Bank reconciliation</h3>
                    {bankStatements.length === 0 ? (
                      <p className="text-muted small mb-0">
                        No bank statements imported yet — import one from Bank feeds or Books, then match it here.
                        Until then there is nothing to reconcile against.
                      </p>
                    ) : (
                      <>
                        <div className="row g-2 mb-3">
                          <div className="col-md-5">
                            <label className="form-label small" htmlFor="recon-stmt">Statement</label>
                            <select
                              id="recon-stmt"
                              className="form-select form-select-sm"
                              value={reconStmtId}
                              onChange={(e) => setReconStmtId(e.target.value)}
                            >
                              <option value="">Choose a statement…</option>
                              {bankStatements.map((s) => (
                                <option key={s.id} value={s.id}>
                                  {s.name} — {s.lines.length} lines, imported {s.importedAt ? dateLabel(s.importedAt) : "—"}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="col-md-4">
                            <label className="form-label small" htmlFor="recon-stmt-bal">Statement ending balance (CAD)</label>
                            <input
                              id="recon-stmt-bal"
                              type="number"
                              step="0.01"
                              className="form-control form-control-sm"
                              placeholder="e.g. 80250.00"
                              value={stmtBalance}
                              onChange={(e) => setStmtBalance(e.target.value)}
                            />
                          </div>
                          <div className="col-md-3 d-flex align-items-end">
                            <button
                              type="button"
                              className="btn btn-outline-primary btn-sm"
                              disabled={!recStmt}
                              onClick={() => {
                                if (!recStmt) return;
                                const used = new Set(
                                  recStmt.lines.filter((l) => l.status === "matched" && l.matchedLedgerId).map((l) => l.matchedLedgerId as string)
                                );
                                const candidates = ledger.filter(
                                  (l) => isBankCode(l.account.split(" ")[0]) && l.date.slice(0, 7) === recPeriod
                                );
                                const matches = new Map<string, string>();
                                for (const line of recStmt.lines) {
                                  if (line.status === "matched") continue;
                                  const hit = candidates.find(
                                    (l) =>
                                      !used.has(l.id) &&
                                      round2(l.debit - l.credit) === round2(line.amount) &&
                                      Math.abs(new Date(l.date + "T00:00:00").getTime() - new Date(line.date + "T00:00:00").getTime()) <=
                                        3 * 86400000
                                  );
                                  if (hit) {
                                    matches.set(line.id, hit.id);
                                    used.add(hit.id);
                                  }
                                }
                                if (matches.size === 0) {
                                  showToast("Auto-match found nothing — amounts or dates don't line up. Match the rest by hand below.", "info");
                                  return;
                                }
                                update((d2) => {
                                  const st = (d2.details.bankStatements ?? []).find((s) => s.id === recStmt.id);
                                  if (!st) return;
                                  for (const line of st.lines) {
                                    const m = matches.get(line.id);
                                    if (m) {
                                      line.status = "matched";
                                      line.matchedLedgerId = m;
                                    }
                                  }
                                }, `Auto-matched ${matches.size} statement line${matches.size === 1 ? "" : "s"} to ledger entries.`);
                              }}
                            >
                              Auto-match
                            </button>
                          </div>
                        </div>

                        {recStmt && (
                          <>
                            <div className="table-responsive" style={{ maxHeight: 320, overflowY: "auto" }}>
                              <table className="table table-sm mb-0 t-fit t-reconlines">
                                <thead>
                                  <tr>
                                    <th className="col-phone-hide">Date</th>
                                    <th>Description</th>
                                    <th className="text-end">Amount</th>
                                    <th>Status</th>
                                    <th className="col-action">Match to ledger</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {recStmtLines.map((line) => {
                                    const matchedEntry = line.matchedLedgerId
                                      ? ledger.find((l) => l.id === line.matchedLedgerId)
                                      : undefined;
                                    return (
                                      <tr key={line.id} className={line.status === "matched" ? "" : "table-warning"}>
                                        <td className="col-phone-hide">{dateLabel(line.date)}</td>
                                        <td>
                                          {line.description}
                                          <small className="text-muted d-block d-lg-none">{dateLabel(line.date)}</small>
                                        </td>
                                        <td className={`text-end ${line.amount >= 0 ? "text-success" : "text-danger"}`}>{fmt(line.amount)}</td>
                                        <td>
                                          <span className={`badge ${line.status === "matched" ? "bg-success" : "bg-warning text-dark"}`}>
                                            {line.status === "matched" ? "Matched" : "Unmatched"}
                                          </span>
                                          {matchedEntry && (
                                            <small className="text-muted d-block">
                                              → {dateLabel(matchedEntry.date)} · {matchedEntry.description}
                                            </small>
                                          )}
                                        </td>
                                        <td className="col-action">
                                          {line.status === "matched" ? (
                                            <span className="d-flex gap-1">
                                              <button
                                                type="button"
                                                className="btn btn-sm btn-outline-secondary"
                                                onClick={() =>
                                                  update((d2) => {
                                                    const st = (d2.details.bankStatements ?? []).find((s) => s.id === recStmt.id);
                                                    const ln = st?.lines.find((x) => x.id === line.id);
                                                    if (ln) {
                                                      ln.status = "unmatched";
                                                      ln.matchedLedgerId = undefined;
                                                    }
                                                  }, "Match removed — line is unmatched again.")
                                                }
                                              >
                                                Unmatch
                                              </button>
                                              {line.matchedLedgerId && (
                                                <button
                                                  type="button"
                                                  className="btn btn-sm btn-outline-secondary"
                                                  title="Learn a rule from this line, so the next time this payee appears it auto-categorises"
                                                  onClick={() => createRuleFromMatch(line.description, line.matchedLedgerId as string)}
                                                >
                                                  Create rule
                                                </button>
                                              )}
                                            </span>
                                          ) : (
                                            <span className="d-flex gap-1">
                                              <select
                                                className="form-select form-select-sm"
                                                style={{ maxWidth: 220 }}
                                                value={manualMatchSel[line.id] ?? ""}
                                                onChange={(e) => setManualMatchSel((m) => ({ ...m, [line.id]: e.target.value }))}
                                                aria-label="Ledger entry to match"
                                              >
                                                <option value="">Pick a ledger entry…</option>
                                                {recUnmatchedLedger.map((l) => (
                                                  <option key={l.id} value={l.id}>
                                                    {dateLabel(l.date)} · {fmt(round2(l.debit - l.credit))} · {l.description}
                                                  </option>
                                                ))}
                                              </select>
                                              <button
                                                type="button"
                                                className="btn btn-sm btn-outline-primary"
                                                disabled={!manualMatchSel[line.id]}
                                                onClick={() => {
                                                  const ledgerId = manualMatchSel[line.id];
                                                  if (!ledgerId) return;
                                                  update((d2) => {
                                                    const st = (d2.details.bankStatements ?? []).find((s) => s.id === recStmt.id);
                                                    const ln = st?.lines.find((x) => x.id === line.id);
                                                    if (ln) {
                                                      ln.status = "matched";
                                                      ln.matchedLedgerId = ledgerId;
                                                    }
                                                  }, "Statement line matched to the ledger.");
                                                }}
                                              >
                                                Match
                                              </button>
                                              <button
                                                type="button"
                                                className="btn btn-sm btn-outline-secondary"
                                                disabled={!manualMatchSel[line.id]}
                                                title={manualMatchSel[line.id] ? "Learn a rule from this line and the ledger entry you picked" : "Pick a ledger entry first"}
                                                onClick={() => createRuleFromMatch(line.description, manualMatchSel[line.id])}
                                              >
                                                Create rule
                                              </button>
                                            </span>
                                          )}
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>

                            <dl className="row mt-3 mb-0">
                              <dt className="col-7">Statement ending balance</dt>
                              <dd className="col-5 text-end">{recStmtBalance === null ? "— enter it above" : fmt(recStmtBalance)}</dd>
                              <dt className="col-7">Ledger bank balance at {recPeriodEnd}</dt>
                              <dd className="col-5 text-end">{fmt(recBankBalance)}</dd>
                              <dt className="col-7">Unmatched statement lines ({recUnmatchedStmt.length})</dt>
                              <dd className="col-5 text-end">{fmt(recUnmatchedStmtNet)}</dd>
                              <dt className="col-7">Unmatched ledger entries ({recUnmatchedLedger.length})</dt>
                              <dd className="col-5 text-end">{fmt(recUnmatchedLedgerNet)}</dd>
                              <dt className="col-7 fw-bold">Difference (should be $0.00)</dt>
                              <dd className={`col-5 text-end fw-bold ${recDifference === null ? "" : recDifference === 0 ? "text-success" : "text-danger"}`}>
                                {recDifference === null ? "—" : fmt(recDifference)}
                              </dd>
                            </dl>
                            <div className="d-flex gap-2 mt-3 flex-wrap">
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={recDifference === null || recDifference !== 0}
                                onClick={() =>
                                  update((d2) => {
                                    const list = d2.details.reconRecords ?? [];
                                    const i = list.findIndex((r) => r.period === recPeriod && r.kind === "bank");
                                    const rec: ReconRecord = {
                                      id: uid("rec"),
                                      period: recPeriod,
                                      kind: "bank",
                                      statementId: recStmt.id,
                                      statementBalance: recStmtBalance ?? undefined,
                                      ledgerBalance: recBankBalance,
                                      difference: 0,
                                      status: "reconciled",
                                      matchedCount: recMatchedStmt.length,
                                      unmatchedCount: recUnmatchedStmt.length,
                                      completedAt: today,
                                    };
                                    if (i >= 0) list[i] = { ...rec, id: list[i].id };
                                    else list.push(rec);
                                    d2.details.reconRecords = list;
                                  }, `Bank reconciliation for ${monthLabel(recPeriod + "-01")} recorded — difference $0.00.`)
                                }
                              >
                                Mark bank reconciled
                              </button>
                              {recDifference !== null && recDifference !== 0 && (
                                <span className="text-muted small align-self-center">
                                  The difference isn&apos;t zero yet — match the outstanding items above first.
                                </span>
                              )}
                            </div>
                          </>
                        )}
                      </>
                    )}
                  </div>
                </div>

                <div className="row g-3">
                  <div className="col-md-6">
                    <div className="card h-100">
                      <div className="card-body">
                        <h3 className="h6">AR / AP tie-out</h3>
                        <p className="text-muted small">
                          What customers owe and what you owe vendors must tie to the control accounts in the ledger.
                        </p>
                        <dl className="row mb-0">
                          <dt className="col-7">Customers owe (open invoices)</dt>
                          <dd className="col-5 text-end">{fmt(recArSubledger)}</dd>
                          <dt className="col-7">Accounts Receivable (ledger)</dt>
                          <dd className="col-5 text-end">{fmt(recArGl)}</dd>
                          <dt className="col-7 fw-bold">AR difference</dt>
                          <dd className={`col-5 text-end fw-bold ${recArDiff === 0 ? "text-success" : "text-danger"}`}>{fmt(recArDiff)}</dd>
                          <dt className="col-7">Vendors owed (open bills)</dt>
                          <dd className="col-5 text-end">{fmt(recApSubledger)}</dd>
                          <dt className="col-7">Accounts Payable (ledger)</dt>
                          <dd className="col-5 text-end">{fmt(recApGl)}</dd>
                          <dt className="col-7 fw-bold">AP difference</dt>
                          <dd className={`col-5 text-end fw-bold ${recApDiff === 0 ? "text-success" : "text-danger"}`}>{fmt(recApDiff)}</dd>
                        </dl>
                        <button
                          type="button"
                          className="btn btn-outline-primary btn-sm mt-3"
                          onClick={() =>
                            update((d2) => {
                              const list = d2.details.reconRecords ?? [];
                              const upsert = (kind: "ar" | "ap", diff: number, matched: number) => {
                                const i = list.findIndex((r) => r.period === recPeriod && r.kind === kind);
                                const rec: ReconRecord = {
                                  id: uid("rec"),
                                  period: recPeriod,
                                  kind,
                                  difference: diff,
                                  status: diff === 0 ? "reconciled" : "outstanding",
                                  matchedCount: matched,
                                  unmatchedCount: diff === 0 ? 0 : 1,
                                  completedAt: today,
                                };
                                if (i >= 0) list[i] = { ...rec, id: list[i].id };
                                else list.push(rec);
                              };
                              upsert("ar", recArDiff, openInvoices.length);
                              upsert("ap", recApDiff, openBills.length);
                              d2.details.reconRecords = list;
                            }, `AR/AP tie-out for ${monthLabel(recPeriod + "-01")} recorded.`)
                          }
                        >
                          Save AR / AP tie-out
                        </button>
                      </div>
                    </div>
                  </div>
                  <div className="col-md-6">
                    <div className="card h-100">
                      <div className="card-body">
                        <h3 className="h6">Income &amp; expense tie-out</h3>
                        <p className="text-muted small">
                          Every income and expense entry in {monthLabel(recPeriod + "-01")} must trace to a source document — invoice,
                          bill, receipt, journal entry or pay run. Nothing reaches a report without a traceable source.
                        </p>
                        <dl className="row mb-0">
                          <dt className="col-7">Income / expense entries</dt>
                          <dd className="col-5 text-end">{recTrace.total}</dd>
                          <dt className="col-7">Traced to a source</dt>
                          <dd className="col-5 text-end">{recTrace.traced}</dd>
                          <dt className="col-7 fw-bold">Untraceable</dt>
                          <dd className={`col-5 text-end fw-bold ${recTrace.untraceable.length === 0 ? "text-success" : "text-danger"}`}>
                            {recTrace.untraceable.length}
                          </dd>
                        </dl>
                        {recTrace.untraceable.length > 0 && (
                          <ul className="small mt-2 mb-0">
                            {recTrace.untraceable.slice(0, 5).map((l) => (
                              <li key={l.id}>
                                {dateLabel(l.date)} — {l.description} · {l.account} · ref “{l.ref || "—"}”
                              </li>
                            ))}
                            {recTrace.untraceable.length > 5 && <li>…and {recTrace.untraceable.length - 5} more.</li>}
                          </ul>
                        )}
                        <button
                          type="button"
                          className="btn btn-outline-primary btn-sm mt-3"
                          onClick={() =>
                            update((d2) => {
                              const list = d2.details.reconRecords ?? [];
                              const i = list.findIndex((r) => r.period === recPeriod && r.kind === "tieout");
                              const rec: ReconRecord = {
                                id: uid("rec"),
                                period: recPeriod,
                                kind: "tieout",
                                difference: 0,
                                status: recTrace.untraceable.length === 0 ? "reconciled" : "outstanding",
                                matchedCount: recTrace.traced,
                                unmatchedCount: recTrace.untraceable.length,
                                note: `${recTrace.untraceable.length} untraceable income/expense entries`,
                                completedAt: today,
                              };
                              if (i >= 0) list[i] = { ...rec, id: list[i].id };
                              else list.push(rec);
                              d2.details.reconRecords = list;
                            }, `Income/expense tie-out for ${monthLabel(recPeriod + "-01")} recorded.`)
                          }
                        >
                          Save income / expense tie-out
                        </button>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="card mt-3">
                  <div className="card-body">
                    <h3 className="h6">Reports tied to this period</h3>
                    <p className="text-muted small">
                      Every report below is built from the reconciled ledger, and each one carries this period&apos;s
                      reconciliation status — a report is never shown as final while items are outstanding.
                    </p>
                    <div className="row g-3">
                      <div className="col-md-6">
                        <h4 className="h6 small fw-bold">Sales tax return — {monthLabel(recPeriod + "-01")}</h4>
                        <dl className="row mb-0 small">
                          <TaxSummaryRows summary={salesTax} compact />
                        </dl>
                        <p className="text-muted small mt-1 mb-0">
                          Per authority from the ledger — CRA GST/HST net of ITCs, PST/RST to the province,
                          QST net of ITRs to Revenu Québec. Estimates — verify before remitting.
                        </p>
                        <p className="text-muted small mt-1 mb-0">
                          Status: {reconStatusForPeriod(recPeriod) === "reconciled" ? "fully reconciled" : "items outstanding — file only after reconciling"}.
                        </p>
                      </div>
                      <div className="col-md-6">
                        <h4 className="h6 small fw-bold">Payroll remittance &amp; T4</h4>
                        <dl className="row mb-0 small">
                          <dt className="col-7">CPP / EI / income tax payable</dt>
                          <dd className="col-5 text-end">{fmt(deductionsPayable)}</dd>
                          <dt className="col-7">Next remittance due</dt>
                          <dd className="col-5 text-end">{nextRemittance ?? "—"}</dd>
                          <dt className="col-7">Paid pay runs (T4 year to date)</dt>
                          <dd className="col-5 text-end">{data.payRuns.filter((r) => r.status === "Paid").length}</dd>
                        </dl>
                        <p className="text-muted small mt-1 mb-0">
                          Totals trace back to the paid pay runs and the reconciled ledger. Payroll tax figures are
                          estimates from the 2026 CRA payroll tables (T4032-ON).
                        </p>
                      </div>
                      <div className="col-md-6">
                        <h4 className="h6 small fw-bold">AR / AP aging</h4>
                        {/* Phone/tablet: every bucket visible in two
                            stacked rows — the 6-column table pushed
                            61–90d and 90d+ off-screen at 390px. */}
                        <div className="d-lg-none">
                          {([
                            ["Receivable", arAging],
                            ["Payable", apAging],
                          ] as const).map(([label, a]) => (
                            <div key={label} className="aging-row">
                              <div className="fw-bold small mb-1">{label}</div>
                              <div className="aging-grid">
                                {([
                                  ["Current", a.current],
                                  ["1–30d", a.d30],
                                  ["31–60d", a.d60],
                                  ["61–90d", a.d90],
                                  ["90d+", a.over90],
                                ] as const).map(([bucket, v]) => (
                                  <span key={bucket} className="aging-cell">
                                    <small className="text-muted d-block">{bucket}</small>
                                    <strong>{fmt(v)}</strong>
                                  </span>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                        <div className="table-responsive d-none d-lg-block">
                        <table className="table table-sm mb-0 t-fit t-aging">
                          <thead>
                            <tr>
                              <th></th>
                              <th className="text-end">Current</th>
                              <th className="text-end">1–30d</th>
                              <th className="text-end">31–60d</th>
                              <th className="text-end">61–90d</th>
                              <th className="text-end">90d+</th>
                            </tr>
                          </thead>
                          <tbody>
                            <tr>
                              <td>Receivable</td>
                              <td className="text-end">{fmt(arAging.current)}</td>
                              <td className="text-end">{fmt(arAging.d30)}</td>
                              <td className="text-end">{fmt(arAging.d60)}</td>
                              <td className="text-end">{fmt(arAging.d90)}</td>
                              <td className="text-end">{fmt(arAging.over90)}</td>
                            </tr>
                            <tr>
                              <td>Payable</td>
                              <td className="text-end">{fmt(apAging.current)}</td>
                              <td className="text-end">{fmt(apAging.d30)}</td>
                              <td className="text-end">{fmt(apAging.d60)}</td>
                              <td className="text-end">{fmt(apAging.d90)}</td>
                              <td className="text-end">{fmt(apAging.over90)}</td>
                            </tr>
                          </tbody>
                        </table>
                        </div>
                      </div>
                      <div className="col-md-6">
                        <h4 className="h6 small fw-bold">Budget variance — {monthLabel(recPeriod + "-01")}</h4>
                        {budgets.filter((b) => {
                          const [s] = budgetRange(b);
                          return s.slice(0, 7) === recPeriod || (b.period === "annual" && Number(s.slice(0, 4)) === Number(recPeriod.slice(0, 4)));
                        }).length === 0 ? (
                          <p className="text-muted small mb-0">No budgets cover this period — set one in Planning.</p>
                        ) : (
                          <div className="table-responsive">
                          <table className="table table-sm mb-0 t-fit t-budvar">
                            <thead>
                              <tr>
                                <th>Account</th>
                                <th className="text-end">Budget</th>
                                <th className="text-end col-phone-hide">Actual</th>
                                <th className="text-end">Variance</th>
                              </tr>
                            </thead>
                            <tbody>
                              {budgets
                                .filter((b) => {
                                  const [s] = budgetRange(b);
                                  return s.slice(0, 7) === recPeriod || (b.period === "annual" && Number(s.slice(0, 4)) === Number(recPeriod.slice(0, 4)));
                                })
                                .map((b) => {
                                  const [s, e] = budgetRange(b);
                                  const actual = periodActivity(data.accounts, ledger, b.accountCode, s, e);
                                  const acct = data.accounts.find((a) => a.code === b.accountCode);
                                  return (
                                    <tr key={b.id}>
                                      <td>
                                        {acct ? acct.name : b.accountCode}
                                        <small className="text-muted d-block d-lg-none">Actual {fmt(actual)}</small>
                                      </td>
                                      <td className="text-end">{fmt(b.amount)}</td>
                                      <td className="text-end col-phone-hide">{fmt(actual)}</td>
                                      <td className="text-end">{fmt(round2(actual - b.amount))}</td>
                                    </tr>
                                  );
                                })}
                            </tbody>
                          </table>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="card mt-3">
                  <div className="card-body">
                    <h3 className="h6">Period lock</h3>
                    <p className="text-muted small">
                      Once {recPeriod || "a period"} is reconciled, lock it: no back-dated edits or postings can
                      change it afterwards, so a reconciled report can&apos;t silently change. Unlocking needs a
                      reason, and every unlock is logged here.
                    </p>
                    {(() => {
                      const active = periodLocks.find((l) => l.period === recPeriod && !l.unlockedAt);
                      const bankRec = reconRecords.some((r) => r.period === recPeriod && r.kind === "bank" && r.status === "reconciled");
                      if (active) {
                        return (
                          <div>
                            <p className="mb-2">
                              <span className="badge bg-secondary">🔒 Locked {dateLabel(active.lockedAt)}</span>
                            </p>
                            <div className="d-flex gap-2 flex-wrap">
                              <input
                                className="form-control form-control-sm"
                                style={{ maxWidth: 320 }}
                                placeholder="Reason for unlocking (required)"
                                value={unlockReason}
                                onChange={(e) => setUnlockReason(e.target.value)}
                              />
                              <button
                                type="button"
                                className="btn btn-outline-danger btn-sm"
                                disabled={!unlockReason.trim()}
                                onClick={() => {
                                  update((d2) => {
                                    const locks = d2.details.periodLocks ?? [];
                                    const lk = locks.find((l) => l.period === recPeriod && !l.unlockedAt);
                                    if (!lk) return;
                                    lk.unlockedAt = today;
                                    lk.unlockLog.push({ at: today, reason: unlockReason.trim() });
                                    d2.details.periodLocks = locks;
                                  }, `Period ${monthLabel(recPeriod + "-01")} unlocked — reason logged.`);
                                  setUnlockReason("");
                                }}
                              >
                                Unlock period
                              </button>
                            </div>
                          </div>
                        );
                      }
                      return (
                        <div>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={!bankRec}
                            onClick={() =>
                              update((d2) => {
                                const locks = d2.details.periodLocks ?? [];
                                locks.push({ period: recPeriod, lockedAt: today, unlockLog: [] });
                                d2.details.periodLocks = locks;
                              }, `Period ${monthLabel(recPeriod + "-01")} locked.`)
                            }
                          >
                            Lock {recPeriod || "period"}
                          </button>
                          {!bankRec && (
                            <span className="text-muted small ms-2">
                              {bankStatements.length === 0
                                ? "Add a bank statement first — nothing is reconciled yet, so this period can't be locked."
                                : "Locking needs a reconciled bank statement for this period first."}
                            </span>
                          )}
                        </div>
                      );
                    })()}
                    {periodLocks.length > 0 && (
                      <div className="table-responsive mt-3">
                        <table className="table table-sm mb-0 t-fit t-locks">
                          <thead>
                            <tr>
                              <th>Period</th>
                              <th>Locked</th>
                              <th>Unlocked</th>
                              <th>Unlock reasons</th>
                            </tr>
                          </thead>
                          <tbody>
                            {[...periodLocks].sort((a, b) => b.period.localeCompare(a.period)).map((l) => (
                              <tr key={l.period + (l.lockedAt || "")}>
                                <td>{l.period}</td>
                                <td>{dateLabel(l.lockedAt)}</td>
                                <td>{l.unlockedAt ? dateLabel(l.unlockedAt) : "— still locked"}</td>
                                <td>
                                  {l.unlockLog.length === 0
                                    ? "—"
                                    : l.unlockLog.map((u, i) => (
                                        <div key={i} className="small">
                                          {dateLabel(u.at)} — {u.reason}
                                        </div>
                                      ))}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </div>
              </>
            )}
          </section>
        )}

        {tab === "reports" && (
          <section>
            <CustomReportBuilder
              accounts={data.accounts}
              ledger={ledger}
              today={today}
              reconStatusForPeriod={reconStatusForPeriod}
              savedReports={savedReports}
              onSaveReport={(r) =>
                update((d2) => {
                  const list = d2.details.savedReports ?? [];
                  const i = list.findIndex((x) => x.id === r.id);
                  if (i >= 0) list[i] = r;
                  else list.push(r);
                  d2.details.savedReports = list;
                }, `Report “${r.name}” saved.`)
              }
              onDeleteReport={(id) =>
                update((d2) => {
                  d2.details.savedReports = (d2.details.savedReports ?? []).filter((x) => x.id !== id);
                }, "Saved report deleted.")
              }
            />

            <div className="row g-3">
              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h2 className="h5">Profit &amp; loss</h2>
                    <p className="text-muted small">From the general ledger.</p>
                    <p className="small mb-2">
                      Reconciliation status (this month): <ReconBadge status={reconStatusForPeriod(today.slice(0, 7))} />
                    </p>
                    <div className="table-responsive">
                    <table className="table table-sm mb-0 t-fit t-report2">
                      <tbody>
                        {data.accounts
                          .filter((a) => a.type === "Income")
                          .map((a) => (
                            <tr key={a.id}>
                              <td>{a.name}</td>
                              <td className="text-end">{fmt(acctBalance(a.code))}</td>
                            </tr>
                          ))}
                        <tr className="fw-bold border-top">
                          <td>Total revenue</td>
                          <td className="text-end">{fmt(revenueTotal)}</td>
                        </tr>
                        {data.accounts
                          .filter((a) => a.type === "Expense")
                          .map((a) => (
                            <tr key={a.id}>
                              <td>{a.name}</td>
                              <td className="text-end">({fmt(acctBalance(a.code))})</td>
                            </tr>
                          ))}
                        <tr className="fw-bold border-top">
                          <td>Total expenses</td>
                          <td className="text-end">({fmt(expenseTotal)})</td>
                        </tr>
                        <tr className={`fw-bold ${netIncome >= 0 ? "text-success" : "text-danger"}`}>
                          <td>Net income</td>
                          <td className="text-end">{fmt(netIncome)}</td>
                        </tr>
                      </tbody>
                    </table>
                    </div>
                  </div>
                </div>
              </div>
              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h2 className="h5">Balance sheet snapshot</h2>
                    <p className="text-muted small">Assets should equal liabilities + equity + net income.</p>
                    <p className="small mb-2">
                      Reconciliation status (this month): <ReconBadge status={reconStatusForPeriod(today.slice(0, 7))} />
                    </p>
                    <div className="table-responsive">
                    <table className="table table-sm mb-0 t-fit t-report2">
                      <tbody>
                        <tr>
                          <td colSpan={2} className="fw-bold">
                            Assets
                          </td>
                        </tr>
                        {data.accounts
                          .filter((a) => a.type === "Asset")
                          .map((a) => (
                            <tr key={a.id}>
                              <td>{a.name}</td>
                              <td className="text-end">{fmt(acctBalance(a.code))}</td>
                            </tr>
                          ))}
                        <tr className="fw-bold border-top">
                          <td>Total assets</td>
                          <td className="text-end">{fmt(assetTotal)}</td>
                        </tr>
                        <tr>
                          <td colSpan={2} className="fw-bold">
                            Liabilities
                          </td>
                        </tr>
                        {data.accounts
                          .filter((a) => a.type === "Liability")
                          .map((a) => (
                            <tr key={a.id}>
                              <td>{a.name}</td>
                              <td className="text-end">{fmt(acctBalance(a.code))}</td>
                            </tr>
                          ))}
                        <tr className="fw-bold border-top">
                          <td>Total liabilities</td>
                          <td className="text-end">{fmt(liabTotal)}</td>
                        </tr>
                        <tr>
                          <td colSpan={2} className="fw-bold">
                            Equity
                          </td>
                        </tr>
                        {data.accounts
                          .filter((a) => a.type === "Equity")
                          .map((a) => (
                            <tr key={a.id}>
                              <td>{a.name}</td>
                              <td className="text-end">{fmt(acctBalance(a.code))}</td>
                            </tr>
                          ))}
                        <tr>
                          <td>Net income (this period)</td>
                          <td className="text-end">{fmt(netIncome)}</td>
                        </tr>
                        <tr className="fw-bold border-top">
                          <td>Liabilities + equity + net income</td>
                          <td className="text-end">{fmt(round2(liabTotal + equityTotal + netIncome))}</td>
                        </tr>
                        <tr>
                          <td>Difference (should be $0.00)</td>
                          <td className={`text-end fw-bold ${round2(assetTotal - liabTotal - equityTotal - netIncome) === 0 ? "text-success" : "text-danger"}`}>
                            {fmt(round2(assetTotal - liabTotal - equityTotal - netIncome))}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div className="row g-3 mt-1">
              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h2 className="h5">GST / HST summary</h2>
                    <dl className="row mb-0">
                      <TaxSummaryRows summary={salesTax} />
                    </dl>
                    <p className="text-muted small mt-2 mb-0">
                      {data.details.province ? `${data.details.province} ` : ""}default {provinceTaxMode.label}.
                      GST/HST is remitted to the CRA net of input tax credits; PST/RST to the province
                      (PST/RST paid on purchases is not recoverable — it stays in the expense cost);
                      QST to Revenu Québec net of input tax refunds. Legacy combined balances are
                      pre-split history, kept separate until they clear. Estimates — verify before
                      remitting, and file per each authority&apos;s schedule.
                    </p>
                  </div>
                </div>
              </div>
              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h2 className="h5">T4 preparation — year to date</h2>
                    <p className="text-muted small">
                      Totals from paid pay runs only. Add pay runs to build the year.
                    </p>
                    <div className="table-responsive">
                    <table className="table table-sm mb-0 t-fit t-t4">
                      <thead>
                        <tr>
                          <th>Employee</th>
                          <th className="text-end">Gross</th>
                          <th className="text-end col-phone-hide">CPP</th>
                          <th className="text-end col-phone-hide">EI</th>
                          <th className="text-end">Tax withheld</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.employees.map((e) => {
                          const paid = data.payRuns.filter((r) => r.status === "Paid");
                          const gross = round2(paid.reduce((s, r) => s + (r.stubs.find((x) => x.employeeId === e.id)?.gross ?? 0), 0));
                          const cpp = round2(paid.reduce((s, r) => s + (r.stubs.find((x) => x.employeeId === e.id)?.cpp ?? 0), 0));
                          const ei = round2(paid.reduce((s, r) => s + (r.stubs.find((x) => x.employeeId === e.id)?.ei ?? 0), 0));
                          const tax = round2(
                            paid.reduce((s, r) => {
                              const st = r.stubs.find((x) => x.employeeId === e.id);
                              return s + (st ? st.fedTax + st.provTax : 0);
                            }, 0)
                          );
                          return (
                            <tr key={e.id}>
                              <td>
                                {e.name}
                                <small className="text-muted d-block d-lg-none">CPP {fmt(cpp)} · EI {fmt(ei)}</small>
                              </td>
                              <td className="text-end">{fmt(gross)}</td>
                              <td className="text-end col-phone-hide">{fmt(cpp)}</td>
                              <td className="text-end col-phone-hide">{fmt(ei)}</td>
                              <td className="text-end">{fmt(tax)}</td>
                            </tr>
                          );
                        })}
                        {data.employees.length === 0 && (
                          <tr>
                            <td colSpan={5} className="text-muted text-center py-3">
                              No employees yet.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}

        {tab === "setup" && (
          <section>
            <h2 className="h5 mb-1">Company &amp; personal details</h2>
            <p className="text-muted small mb-4">
              These details appear at the top of every invoice, pay stub and report for this profile. Edit them any
              time — saved documents pick up the new details. Switch between the Company and Personal profiles in
              the sidebar to keep the two sets of books separate.
            </p>
            <div className="card mb-3">
              <div className="card-body d-flex flex-wrap justify-content-between align-items-center gap-2">
                <div>
                  <h3 className="h6 mb-0">{data.details.onboardingDone ? "Business setup complete ✓" : "Business setup isn't finished yet"}</h3>
                  <p className="text-muted small mb-0">
                    {data.details.onboardingDone
                      ? "Walk through the setup again to change any step — your books stay safe."
                      : "Walk through business details, accounts, income, categories, assets, incorporation, dates and your Chart of Accounts."}
                  </p>
                </div>
                <button type="button" className="btn btn-primary" onClick={() => openWizardFor(data)}>
                  {data.details.onboardingDone ? "Review your setup" : "Resume setup"}
                </button>
              </div>
            </div>
            <DetailsForm key={profile} initial={data.details} onSave={(details) => update((d2) => { d2.details = details; }, "Details saved — invoices, pay stubs and reports will use the new details.")} />
            {profile === "company" && (
              <div className="card mt-3">
                <div className="card-body">
                  <h3 className="h6">Incorporation documents</h3>
                  <p className="text-muted small">
                    Certificate of incorporation, articles, bylaws — kept privately in your account (or this browser,
                    if you&apos;re not signed in).
                  </p>
                  <IncorporationDocsEditor
                    docs={data.details.incorporationDocs ?? []}
                    userId={accountUser?.id ?? null}
                    onChange={(docs) => update((d2) => { d2.details.incorporationDocs = docs; }, "Documents updated.")}
                  />
                </div>
              </div>
            )}
            <BackupCard onDownload={downloadBackup} />
            <DemoDataCard
              isDemo={
                data.details.isDemo === true ||
                // Legacy fallback: books seeded before the isDemo flag
                // existed carry the seed's own dummy markers.
                data.details.legalName === "Demo Consulting Ltd." ||
                (data.details.fullName === "Alex Morgan" && data.details.email === "alex.morgan@example.com")
              }
              onLoad={() => {
                loadDemoData();
              }}
            />
            <ClearDataCard
              isDemo={
                data.details.isDemo === true ||
                data.details.legalName === "Demo Consulting Ltd." ||
                (data.details.fullName === "Alex Morgan" && data.details.email === "alex.morgan@example.com")
              }
              onClear={() => void clearAllData()}
            />
          </section>
        )}
      </div>
    </div>

    {modal?.kind === "customer" && (
      <Modal title={modal.id ? "Edit customer" : "Add customer"} onClose={() => setModal(null)}>
        <CustomerForm
          initial={modal.id ? data.customers.find((c) => c.id === modal.id) : undefined}
          onClose={() => setModal(null)}
          onSave={(c) => {
            update((d2) => {
              const i = d2.customers.findIndex((x) => x.id === c.id);
              if (i >= 0) d2.customers[i] = c;
              else d2.customers.push(c);
            }, modal.id ? "Customer updated." : "Customer added.");
            setModal(null);
          }}
        />
      </Modal>
    )}

    {modal?.kind === "vendor" && (
      <Modal title={modal.id ? "Edit vendor" : "Add vendor"} onClose={() => setModal(null)}>
        <VendorForm
          initial={modal.id ? data.vendors.find((v) => v.id === modal.id) : undefined}
          expenseAccounts={data.accounts.filter((a) => a.type === "Expense").map((a) => `${a.code} ${a.name}`)}
          onClose={() => setModal(null)}
          onSave={(v) => {
            update((d2) => {
              const i = d2.vendors.findIndex((x) => x.id === v.id);
              if (i >= 0) d2.vendors[i] = v;
              else d2.vendors.push(v);
            }, modal.id ? "Vendor updated." : "Vendor added.");
            setModal(null);
          }}
        />
      </Modal>
    )}

    {modal?.kind === "product" && (
      <Modal title={modal.id ? "Edit product / service" : "Add product / service"} onClose={() => setModal(null)}>
        <ProductForm
          initial={modal.id ? data.products.find((p) => p.id === modal.id) : undefined}
          province={data.details.province}
          onClose={() => setModal(null)}
          onSave={(p) => {
            update((d2) => {
              const i = d2.products.findIndex((x) => x.id === p.id);
              if (i >= 0) d2.products[i] = p;
              else d2.products.push(p);
            }, modal.id ? "Product updated." : "Product added.");
            setModal(null);
          }}
        />
      </Modal>
    )}

    {modal?.kind === "account" && (
      <Modal title={modal.id ? "Edit account" : "Add account"} onClose={() => setModal(null)}>
        <AccountForm
          initial={modal.id ? data.accounts.find((a) => a.id === modal.id) : undefined}
          onClose={() => setModal(null)}
          onSave={(a) => {
            update((d2) => {
              const i = d2.accounts.findIndex((x) => x.id === a.id);
              if (i >= 0) d2.accounts[i] = a;
              else d2.accounts.push(a);
            }, modal.id ? "Account updated." : "Account added to the chart of accounts.");
            setModal(null);
          }}
        />
      </Modal>
    )}

    {modal?.kind === "employee" && (
      <Modal title={modal.id ? "Edit employee" : "Add employee"} onClose={() => setModal(null)}>
        <EmployeeForm
          initial={modal.id ? data.employees.find((e) => e.id === modal.id) : undefined}
          onClose={() => setModal(null)}
          onSave={(e) => {
            update((d2) => {
              const i = d2.employees.findIndex((x) => x.id === e.id);
              if (i >= 0) d2.employees[i] = e;
              else d2.employees.push(e);
            }, modal.id ? "Employee updated." : "Employee added.");
            setModal(null);
          }}
        />
      </Modal>
    )}

    {modal?.kind === "invoice" && (
      <Modal title={modal.id ? "Edit invoice" : "Add invoice"} onClose={() => setModal(null)} wide>
        <InvoiceForm
          initial={modal.id ? data.invoices.find((i) => i.id === modal.id) : undefined}
          customers={data.customers}
          products={data.products}
          province={data.details.province}
          onClose={() => setModal(null)}
          onAddCustomer={(c) =>
            update((d2) => {
              if (!d2.customers.some((x) => x.id === c.id)) d2.customers.push(c);
            })
          }
          onSave={(vals) => {
            if (guardLocked(vals.date)) return;
            if (modal.id) {
              const old = data.invoices.find((i) => i.id === modal.id);
              if (old && guardLocked(old.date)) return;
              // Never edit a partially-paid invoice below what was
              // already received — the payment is real cash in the
              // bank; a smaller total would strand it.
              if (old && (old.amountPaid ?? 0) > vals.total + 0.005) {
                showToast(
                  `${old.number} already has ${fmt(old.amountPaid ?? 0)} paid against it — its total can't go below that.`,
                  "danger"
                );
                return;
              }
            }
            update((d2) => {
              if (modal.id) {
                const old = d2.invoices.find((i) => i.id === modal.id);
                if (!old) return;
                // Exclude payment legs: payments carry their own ref
                // now, and legacy same-ref payments are excluded by
                // description — an edit must never erase cash received.
                reverseRef(d2, old.number, today, `edit invoice ${old.number}`, isPaymentLine);
                const next: Invoice = {
                  ...old,
                  ...vals,
                  status:
                    (old.amountPaid ?? 0) > 0 && (old.amountPaid ?? 0) >= vals.total - 0.005
                      ? "Paid"
                      : "Unpaid",
                };
                d2.invoices = d2.invoices.map((i) => (i.id === modal.id ? next : i));
                const custName = d2.customers.find((c) => c.id === next.customerId)?.name ?? "";
                const base = { date: next.date, description: `Invoice ${next.number} — ${custName}`, ref: next.number };
                postEntries(d2, [
                  { ...base, account: receivablesLabel(d2), debit: next.total, credit: 0 },
                  { ...base, account: revenueLabel(d2, next.lines[0]?.desc ?? ""), debit: 0, credit: next.subtotal },
                  ...invoiceTaxLines(d2, base, next.taxComponents, next.hst),
                ]);
              } else {
                const nums = d2.invoices.map((i) => parseInt(i.number.replace(/\D/g, ""), 10) || 0);
                const number = `INV-${Math.max(1000, ...nums) + 1}`;
                const custName = d2.customers.find((c) => c.id === vals.customerId)?.name ?? "";
                const next: Invoice = { id: uid("inv"), number, status: "Unpaid", ...vals };
                d2.invoices.push(next);
                const base = { date: next.date, description: `Invoice ${next.number} — ${custName}`, ref: next.number };
                postEntries(d2, [
                  { ...base, account: receivablesLabel(d2), debit: next.total, credit: 0 },
                  { ...base, account: revenueLabel(d2, next.lines[0]?.desc ?? ""), debit: 0, credit: next.subtotal },
                  ...invoiceTaxLines(d2, base, next.taxComponents, next.hst),
                ]);
              }
            }, "Invoice saved — posted to the ledger.");
            setModal(null);
          }}
        />
      </Modal>
    )}

    {payInvoice && (
          <Modal title={`Record payment — ${payInvoice.number}`} onClose={() => setPayModal(null)}>
            <RecordPaymentForm
              invoice={payInvoice}
              today={today}
              onClose={() => setPayModal(null)}
              onSave={(amount, payDate) => {
                if (guardLocked(payDate)) return;
                update(
                  (d2) => {
                    const x = d2.invoices.find((i) => i.id === payInvoice.id);
                    if (!x) return;
                    const paid = round2((x.amountPaid ?? 0) + amount);
                    x.amountPaid = paid;
                    if (paid >= x.total - 0.005) x.status = "Paid";
                    postEntries(d2, [
                      { date: payDate, description: `Payment received — ${x.number}`, account: bankLabel(d2), debit: amount, credit: 0, ref: paymentRefFor(x.number) },
                      { date: payDate, description: `Payment received — ${x.number}`, account: receivablesLabel(d2), debit: 0, credit: amount, ref: paymentRefFor(x.number) },
                    ]);
                  },
                  `Payment of ${fmt(amount)} recorded against ${payInvoice.number}.`
                );
                setPayModal(null);
              }}
            />
          </Modal>
    )}

    {modal?.kind === "bill" && (
      <Modal title={modal.id ? "Edit bill" : "Add bill"} onClose={() => setModal(null)}>
        <BillForm
          initial={modal.id ? data.bills.find((b) => b.id === modal.id) : undefined}
          vendors={data.vendors}
          expenseAccounts={data.accounts.filter((a) => a.type === "Expense").map((a) => `${a.code} ${a.name}`)}
          province={data.details.province}
          onClose={() => setModal(null)}
          onAddVendor={(v) =>
            update((d2) => {
              if (!d2.vendors.some((x) => x.id === v.id)) d2.vendors.push(v);
            })
          }
          onSave={(vals) => {
            if (guardLocked(vals.date)) return;
            if (modal.id) {
              const old = data.bills.find((b) => b.id === modal.id);
              if (old && guardLocked(old.date)) return;
            }
            update((d2) => {
              if (modal.id) {
                const old = d2.bills.find((b) => b.id === modal.id);
                if (!old) return;
                reverseRef(d2, old.number, today, `edit bill ${old.number}`, isPaymentLine);
                const next: Bill = { ...old, ...vals };
                d2.bills = d2.bills.map((b) => (b.id === modal.id ? next : b));
                const vendName = d2.vendors.find((v) => v.id === next.vendorId)?.name ?? "";
                const base = { date: next.date, description: `Bill ${next.number} — ${vendName}`, ref: next.number };
                const tax = purchaseTaxLines(d2, base, next.taxComponents, next.hst);
                postEntries(d2, [
                  // Expense keeps non-recoverable PST/RST in its cost;
                  // only GST/HST (ITC) and QST (ITR) are receivables.
                  { ...base, account: next.expenseAccount, debit: round2(next.subtotal + tax.nonRecoverable), credit: 0 },
                  ...tax.lines,
                  { ...base, account: payablesLabel(d2), debit: 0, credit: next.total },
                ]);
              } else {
                const nums = d2.bills.map((b) => parseInt(b.number.replace(/\D/g, ""), 10) || 0);
                const number = `BILL-${Math.max(2000, ...nums) + 1}`;
                const vendName = d2.vendors.find((v) => v.id === vals.vendorId)?.name ?? "";
                const next: Bill = { id: uid("bil"), number, status: "Unpaid", ...vals };
                d2.bills.push(next);
                const base = { date: next.date, description: `Bill ${next.number} — ${vendName}`, ref: next.number };
                const tax = purchaseTaxLines(d2, base, next.taxComponents, next.hst);
                postEntries(d2, [
                  // Expense keeps non-recoverable PST/RST in its cost;
                  // only GST/HST (ITC) and QST (ITR) are receivables.
                  { ...base, account: next.expenseAccount, debit: round2(next.subtotal + tax.nonRecoverable), credit: 0 },
                  ...tax.lines,
                  { ...base, account: payablesLabel(d2), debit: 0, credit: next.total },
                ]);
              }
            }, "Bill saved — posted to the ledger.");
            setModal(null);
          }}
        />
      </Modal>
    )}

    {modal?.kind === "expense" && (
      <Modal title={modal.id ? "Edit expense" : "Add expense"} onClose={() => setModal(null)}>
        <ExpenseForm
          initial={modal.id ? data.expenses.find((e) => e.id === modal.id) : undefined}
          expenseAccounts={data.accounts.filter((a) => a.type === "Expense").map((a) => `${a.code} ${a.name}`)}
          vendors={data.vendors}
          province={data.details.province}
          onClose={() => setModal(null)}
          onAddVendor={(v) =>
            update((d2) => {
              d2.vendors.push(v);
            }, `Vendor “${v.name}” added.`)
          }
          onSave={(vals) => {
            if (guardLocked(vals.date)) return;
            if (modal.id) {
              const old = data.expenses.find((e) => e.id === modal.id);
              if (old && guardLocked(old.date)) return;
            }
            update((d2) => {
              const post = (ex: Expense) => {
                // Component split: expense debit keeps non-recoverable
                // PST/RST in cost; GST/HST (ITC) and QST (ITR) go to
                // their receivable accounts; unsplit exact/legacy tax
                // keeps the historical legacy ITC treatment. Full
                // amount out of the bank. No tax posts exactly as before.
                const split = storedExpenseComponentSplit(ex.amount, ex.hst, ex.taxComponents);
                const base = { date: ex.date, description: ex.description, ref: ex.id };
                const tax = purchaseTaxLines(
                  d2,
                  { ...base, description: `${ex.description} — sales tax (ITC/ITR)` },
                  split.components,
                  split.hst
                );
                postEntries(d2, [
                  { ...base, account: ex.account, debit: split.net, credit: 0 },
                  ...tax.lines,
                  { ...base, account: bankLabel(d2), debit: 0, credit: split.amount },
                ]);
              };
              if (modal.id) {
                reverseRef(d2, modal.id, today, "edit expense");
                const next: Expense = { id: modal.id, ...vals };
                d2.expenses = d2.expenses.map((e) => (e.id === modal.id ? next : e));
                post(next);
              } else {
                const next: Expense = { id: uid("exp"), ...vals };
                d2.expenses.push(next);
                post(next);
              }
            }, "Expense saved — posted to the ledger.");
            setModal(null);
          }}
        />
      </Modal>
    )}

    {modal?.kind === "txn" && (
      <Modal title="Add transaction" onClose={() => setModal(null)}>
        <TxnForm
          incomeAccounts={data.accounts.filter((a) => a.type === "Income").map((a) => `${a.code} ${a.name}`)}
          expenseAccounts={data.accounts.filter((a) => a.type === "Expense").map((a) => `${a.code} ${a.name}`)}
          onClose={() => setModal(null)}
          onSave={(vals) => {
            if (guardLocked(vals.date)) return;
            update((d2) => {
              const t: Txn = { id: uid("tx"), ...vals };
              d2.transactions.push(t);
              if (vals.kind === "income") {
                postEntries(d2, [
                  { date: vals.date, description: vals.description, account: bankLabel(d2), debit: vals.amount, credit: 0, ref: t.id },
                  { date: vals.date, description: vals.description, account: vals.account, debit: 0, credit: vals.amount, ref: t.id },
                ]);
              } else {
                postEntries(d2, [
                  { date: vals.date, description: vals.description, account: vals.account, debit: vals.amount, credit: 0, ref: t.id },
                  { date: vals.date, description: vals.description, account: bankLabel(d2), debit: 0, credit: vals.amount, ref: t.id },
                ]);
              }
            }, `Transaction saved — ${fmt(vals.amount)} ${vals.kind}.`);
            setModal(null);
          }}
        />
      </Modal>
    )}

    {modal?.kind === "journal" && (
      <Modal title="New journal entry" onClose={() => setModal(null)} wide>
        <JournalForm
          accounts={data.accounts}
          today={today}
          onClose={() => setModal(null)}
          onSave={(vals) => {
            if (guardLocked(vals.date)) return;
            update((d2) => {
              const nums = d2.ledger
                .filter((l) => l.ref.startsWith("JE-") && !l.ref.endsWith("-REV"))
                .map((l) => parseInt(l.ref.slice(3), 10) || 0);
              const ref = `JE-${Math.max(0, ...nums) + 1}`;
              postEntries(
                d2,
                vals.lines.map((ln) => ({ date: vals.date, description: vals.description, account: ln.account, debit: ln.debit, credit: ln.credit, ref }))
              );
            }, "Journal entry posted — debits equal credits.");
            setModal(null);
          }}
        />
      </Modal>
    )}

    {modal?.kind === "rev-schedule" && (
      <Modal title="New recognition schedule" onClose={() => setModal(null)} wide>
        <RevScheduleForm
          invoices={data.invoices.filter((i) => !revSchedules.some((s) => s.invoiceId === i.id && s.status === "active"))}
          incomeAccounts={data.accounts.filter((a) => a.type === "Income").map((a) => `${a.code} ${a.name}`)}
          revenueAccountFor={(inv) => revenueLabel(data, inv.lines[0]?.desc ?? "")}
          onClose={() => setModal(null)}
          onSave={(vals) => {
            if (guardLocked(vals.startDate)) return;
            update((d2) => {
              const inv = d2.invoices.find((i) => i.id === vals.invoiceId);
              if (!inv) return;
              const schedId = uid("rev");
              const deferred = ensureAccount(d2, "Deferred Revenue", "Liability", "Other Current Liability");
              const baseRef = `REV-${schedId.slice(4, 10).toUpperCase()}`;
              // Reclassify the full amount: revenue → deferred, dated
              // when the contract period starts.
              postEntries(d2, [
                { date: vals.startDate, description: `Deferred revenue — ${inv.number} (${vals.description})`, account: vals.revenueAccount, debit: inv.subtotal, credit: 0, ref: baseRef },
                { date: vals.startDate, description: `Deferred revenue — ${inv.number} (${vals.description})`, account: deferred, debit: 0, credit: inv.subtotal, ref: baseRef },
              ]);
              const entries: RevSchedule["entries"] = [];
              let milestones: RevSchedule["milestones"] = [];
              let endDate = vals.startDate;
              if (vals.method === "monthly") {
                const per = round2(inv.subtotal / vals.months);
                let assigned = 0;
                for (let i = 0; i < vals.months; i++) {
                  const dt = new Date(
                    Number(vals.startDate.slice(0, 4)),
                    Number(vals.startDate.slice(5, 7)) - 1 + i,
                    Number(vals.startDate.slice(8, 10))
                  );
                  const iso = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
                  const amt = i === vals.months - 1 ? round2(inv.subtotal - assigned) : per;
                  assigned = round2(assigned + amt);
                  entries.push({ id: uid("re"), date: iso, amount: amt, status: "scheduled" });
                  endDate = iso;
                }
              } else {
                milestones = vals.milestones.map((m) => ({ id: uid("rm"), label: m.label, date: m.date, amount: m.amount, status: "pending" as const }));
                endDate = milestones.map((m) => m.date).sort().pop() ?? vals.startDate;
              }
              const list = d2.details.revSchedules ?? [];
              list.push({
                id: schedId,
                invoiceId: inv.id,
                invoiceNumber: inv.number,
                customerName: d2.customers.find((c) => c.id === inv.customerId)?.name ?? "",
                description: vals.description,
                total: inv.subtotal,
                method: vals.method,
                startDate: vals.startDate,
                endDate,
                months: vals.method === "monthly" ? vals.months : 0,
                deferredAccount: deferred,
                revenueAccount: vals.revenueAccount,
                entries,
                milestones,
                status: "active",
                createdAt: today,
              });
              d2.details.revSchedules = list;
            }, "Recognition schedule created — full amount moved to Deferred Revenue.");
            setModal(null);
          }}
        />
      </Modal>
    )}

    {modal?.kind === "statement-import" && (
      <StatementImportModal
        incomeAccounts={data.accounts.filter((a) => a.type === "Income").map((a) => `${a.code} ${a.name}`)}
        expenseAccounts={data.accounts.filter((a) => a.type === "Expense").map((a) => `${a.code} ${a.name}`)}
        accounts={data.accounts}
        learnedRules={learnedRules}
        vendors={data.vendors}
        existingTxns={[
          ...data.transactions.map((t) => ({ date: t.date, description: t.description, amount: t.kind === "income" ? t.amount : -t.amount, label: t.description })),
          ...ledger
            .filter((l) => isBankCode(l.account.split(" ")[0]))
            .map((l) => ({ date: l.date, description: l.description, amount: round2(l.debit - l.credit), label: `${l.description} (ledger)` })),
        ]}
        onLearned={(fresh) =>
          update((d2) => {
            d2.details.learnedRules = mergeLearnedRules(d2.details.learnedRules ?? [], fresh);
          })
        }
        mappingProfiles={data.details.columnMappingProfiles ?? []}
        onSaveMappingProfile={(p) =>
          update((d2) => {
            const list = d2.details.columnMappingProfiles ?? [];
            const i = list.findIndex((x) => x.name.toLowerCase() === p.name.toLowerCase());
            if (i >= 0) list[i] = { ...p, id: list[i].id };
            else list.push(p);
            d2.details.columnMappingProfiles = list;
          }, `Column mapping “${p.name}” saved — next month's file from this bank maps itself.`)
        }
        onClose={() => setModal(null)}
        onStatement={(stmt) => {
          // The statement itself is always kept for reconciliation —
          // even lines dated in a locked period, which are recorded
          // but not posted (see onImport below).
          update((d2) => {
            const statements = d2.details.bankStatements ?? [];
            statements.push({
              id: uid("stmt"),
              name: stmt.name,
              importedAt: today,
              lines: stmt.lines.map((l) => ({ id: uid("sl"), ...l, status: "unmatched" as const })),
            });
            d2.details.bankStatements = statements;
          });
        }}
        onImport={(txns) => {
          // Lines dated in a locked period are recorded on the
          // statement above but never posted to the ledger.
          const locked = txns.filter((v) => isPeriodLocked(v.date));
          const postable = txns.filter((v) => !isPeriodLocked(v.date));
          if (locked.length > 0) {
            showToast(
              `${locked.length} statement line${locked.length === 1 ? " is" : "s are"} dated in a locked period — recorded on the statement for reconciliation, but not posted. Unlock the period in Reconciliation to post ${locked.length === 1 ? "it" : "them"}.`,
              "info"
            );
          }
          if (postable.length === 0) return;
          update((d2) => {
            for (const v of postable) {
              const t: Txn = { id: uid("tx"), date: v.date, account: v.account, description: v.description, amount: v.amount, kind: v.kind, category: "Bank import", source: v.source };
              d2.transactions.push(t);
              if (v.kind === "income") {
                postEntries(d2, [
                  { date: v.date, description: v.description, account: bankLabel(d2), debit: v.amount, credit: 0, ref: t.id },
                  { date: v.date, description: v.description, account: v.account, debit: 0, credit: v.amount, ref: t.id },
                ]);
              } else {
                postEntries(d2, [
                  { date: v.date, description: v.description, account: v.account, debit: v.amount, credit: 0, ref: t.id },
                  { date: v.date, description: v.description, account: bankLabel(d2), debit: 0, credit: v.amount, ref: t.id },
                ]);
              }
            }
          }, `Imported ${postable.length} bank transaction${postable.length === 1 ? "" : "s"} — posted to the ledger.`);
        }}
      />
    )}

    {modal?.kind === "payroll-run" && (
      <PayrollRunModal
        employees={data.employees}
        payRuns={data.payRuns}
        today={today}
        guestBlocked={payrollGuestBlocked}
        onClose={() => setModal(null)}
        onApprove={(stubsIn, period, date) => {
          if (guardGuestPayroll()) return;
          // Same stale gate as list runs: recompute against the
          // current Approved/Paid YTD before saving as Approved.
          const refresh = refreshPayRun(
            { id: "__guided__", period, date, status: "Draft", stubs: stubsIn, gross: 0, net: 0 },
            data.employees,
            data.payRuns
          );
          if (refresh.breaches.length > 0) {
            showToast(`Blocked — CPP/EI cap breach: ${refresh.breaches.join("; ")}.`, "danger");
            return;
          }
          const stubs = refresh.stubs;
          if (refresh.changed.length > 0) {
            showToast(
              `Recalculated against current Approved/Paid year-to-date before approving (${refresh.changed.map((c) => `${c.name}: CPP ${fmt(c.before.cpp + (c.before.cpp2 ?? 0))} → ${fmt(c.after.cpp + (c.after.cpp2 ?? 0))}, EI ${fmt(c.before.ei)} → ${fmt(c.after.ei)}`).join("; ")}).`,
              "info"
            );
          }
          const totals = payRunTotals(stubs);
          update((d2) => {
            d2.payRuns.push({
              id: uid("pr"),
              period,
              date,
              status: "Approved",
              stubs,
              gross: totals.gross,
              net: totals.net,
              employerCpp: totals.employerCpp,
              employerEi: totals.employerEi,
              totalRemittance: totals.totalRemittance,
              remittanceDue: remittanceDueDate(date),
            });
          }, `Pay run approved — ${period}. Mark it Paid to post it to the ledger.`);
          setModal(null);
        }}
      />
    )}

    {modal?.kind === "import-records" && (
      <ImportRecordsModal
        defaultKind={tab === "expenses" ? "bill" : tab === "sales" ? "invoice" : "bill"}
        existingInvoices={data.invoices.map((i) => ({ party: data.customers.find((c) => c.id === i.customerId)?.name ?? "", number: i.number, total: i.total, label: i.number }))}
        existingBills={data.bills.map((b) => ({ party: data.vendors.find((v) => v.id === b.vendorId)?.name ?? "", number: b.number, total: b.total, label: b.number }))}
        incomeAccounts={data.accounts.filter((a) => a.type === "Income").map((a) => `${a.code} ${a.name}`)}
        expenseAccounts={data.accounts.filter((a) => a.type === "Expense").map((a) => `${a.code} ${a.name}`)}
        province={data.details.province}
        onClose={() => setModal(null)}
        onImport={(cands, source) => {
          // Records dated in a locked period are skipped, not posted.
          const locked = cands.filter((c) => c.date && isPeriodLocked(c.date));
          if (locked.length > 0) {
            showToast(
              `${locked.length} record${locked.length === 1 ? " is" : "s are"} dated in a locked period — skipped. Unlock the period in Reconciliation to import ${locked.length === 1 ? "it" : "them"}.`,
              "info"
            );
          }
          const usable = cands.filter((c) => !(c.date && isPeriodLocked(c.date)));
          if (usable.length === 0) return;
          update((d2) => {
            for (const c of usable) {
              if (c.kind === "invoice") {
                let cust = d2.customers.find((x) => x.name.toLowerCase() === c.party.toLowerCase());
                if (!cust && c.party) {
                  cust = { id: uid("c"), name: c.party, email: "", phone: "", address: "" };
                  d2.customers.push(cust);
                }
                const nums = d2.invoices.map((i) => parseInt(i.number.replace(/\D/g, ""), 10) || 0);
                const number = `INV-${Math.max(1000, ...nums) + 1}`;
                const subtotal = round2(c.subtotal);
                // Honour the tax on the file (reviewed/edited by the
                // user) — a zero-rated import stays $0, never forced
                // to the province rate. Separate GST/PST/QST columns
                // or document lines keep their exact split (B2) and
                // post per component; a file with only one combined
                // figure stays unsplit exact in the legacy account —
                // no split is invented either way. Editing amounts/
                // tax choices in the form converts it to the mode's
                // split.
                const mode = taxModeById(defaultTaxModeId(d2.details.province));
                const hst = safeAmount(c.hst);
                const taxComponents = exactTaxComponents(c.taxComponents, hst, { legacy: false });
                const total = round2(subtotal + hst);
                const desc = c.number ? `[#${c.number}] ${c.description}` : c.description;
                const next: Invoice = { id: uid("inv"), number, customerId: cust?.id ?? "", date: c.date, dueDate: c.date, lines: [{ desc, qty: 1, rate: subtotal, taxable: hst > 0, tax: hst > 0 ? "taxable" : "exempt" }], subtotal, hst, total, status: c.status, attachments: [], source, taxMode: mode.id, taxLabel: hst > 0 ? taxComponentsShortLabel(taxComponents) : mode.label, taxRate: mode.totalRate, taxComponents };
                d2.invoices.push(next);
                const custName = cust?.name ?? "";
                const base = { date: next.date, description: `Invoice ${next.number} — ${custName}`, ref: next.number };
                postEntries(d2, [
                  { ...base, account: receivablesLabel(d2), debit: next.total, credit: 0 },
                  { ...base, account: revenueLabel(d2, desc), debit: 0, credit: next.subtotal },
                  ...invoiceTaxLines(d2, base, next.taxComponents, next.hst),
                ]);
                if (c.status === "Paid") {
                  postEntries(d2, [
                    { date: next.date, description: `Payment received — ${next.number}`, account: bankLabel(d2), debit: next.total, credit: 0, ref: paymentRefFor(next.number) },
                    { date: next.date, description: `Payment received — ${next.number}`, account: receivablesLabel(d2), debit: 0, credit: next.total, ref: paymentRefFor(next.number) },
                  ]);
                }
              } else if (c.kind === "bill") {
                let vend = d2.vendors.find((x) => x.name.toLowerCase() === c.party.toLowerCase());
                if (!vend && c.party) {
                  vend = { id: uid("v"), name: c.party, email: "", phone: "", category: "" };
                  d2.vendors.push(vend);
                }
                const nums = d2.bills.map((b) => parseInt(b.number.replace(/\D/g, ""), 10) || 0);
                const number = `BILL-${Math.max(2000, ...nums) + 1}`;
                const subtotal = round2(c.subtotal);
                const hst = safeAmount(c.hst);
                const total = round2(subtotal + hst);
                const desc = c.number ? `[#${c.number}] ${c.description}` : c.description;
                const expAcct = d2.accounts.find((a) => a.type === "Expense") ? `${d2.accounts.find((a) => a.type === "Expense")!.code} ${d2.accounts.find((a) => a.type === "Expense")!.name}` : "";
                const mode = taxModeById(defaultTaxModeId(d2.details.province));
                // Same B2 rule as invoices: exact per-tax split when
                // the source showed one (PST/RST then stays in the
                // expense cost via purchaseTaxLines), else unsplit.
                const taxComponents = exactTaxComponents(c.taxComponents, hst, { legacy: false });
                const next: Bill = { id: uid("bil"), number, vendorId: vend?.id ?? "", date: c.date, dueDate: c.date, description: desc, subtotal, hst, total, status: c.status, expenseAccount: expAcct, attachments: [], source, taxMode: mode.id, taxLabel: hst > 0 ? taxComponentsShortLabel(taxComponents) : mode.label, taxRate: mode.totalRate, taxComponents };
                d2.bills.push(next);
                const vendName = vend?.name ?? "";
                const base = { date: next.date, description: `Bill ${next.number} — ${vendName}`, ref: next.number };
                const tax = purchaseTaxLines(d2, base, next.taxComponents, next.hst);
                postEntries(d2, [
                  // Expense keeps non-recoverable PST/RST in its cost;
                  // only GST/HST (ITC) and QST (ITR) are receivables.
                  { ...base, account: next.expenseAccount, debit: round2(next.subtotal + tax.nonRecoverable), credit: 0 },
                  ...tax.lines,
                  { ...base, account: payablesLabel(d2), debit: 0, credit: next.total },
                ]);
                if (c.status === "Paid") {
                  postEntries(d2, [
                    { date: next.date, description: `Bill paid — ${next.number}`, account: payablesLabel(d2), debit: next.total, credit: 0, ref: paymentRefFor(next.number) },
                    { date: next.date, description: `Bill paid — ${next.number}`, account: bankLabel(d2), debit: 0, credit: next.total, ref: paymentRefFor(next.number) },
                  ]);
                }
              } else {
                const t: Txn = {
                  id: uid("tx"),
                  date: c.date,
                  account: c.payAccount,
                  description: c.number ? `[#${c.number}] ${c.description}` : c.description,
                  amount: round2(c.total),
                  kind: c.payDir === "in" ? "income" : "expense",
                  category: "Import",
                  source,
                };
                d2.transactions.push(t);
                if (t.kind === "income") {
                  postEntries(d2, [
                    { date: t.date, description: t.description, account: bankLabel(d2), debit: t.amount, credit: 0, ref: t.id },
                    { date: t.date, description: t.description, account: t.account, debit: 0, credit: t.amount, ref: t.id },
                  ]);
                } else {
                  postEntries(d2, [
                    { date: t.date, description: t.description, account: t.account, debit: t.amount, credit: 0, ref: t.id },
                    { date: t.date, description: t.description, account: bankLabel(d2), debit: 0, credit: t.amount, ref: t.id },
                  ]);
                }
              }
            }
          }, `Imported ${cands.length} record${cands.length === 1 ? "" : "s"} — posted to the ledger.`);
        }}
      />
    )}

    {migration && accountUser && (
      <Modal title="Move your browser records into your account?" onClose={() => setMigration(null)}>
        <p>
          We found books saved in this browser — {migration.customers.length} customers,{" "}
          {migration.employees.length} employees, {migration.invoices.length} invoices, {migration.bills.length} bills,{" "}
          {migration.expenses.length} expenses, {migration.transactions.length} quick transactions and{" "}
          {migration.ledger.length} ledger entries. Move them into {accountUser.email} so they sync across
          devices? Starting fresh gives you empty books and the setup wizard instead, and removes those
          browser records so they are not offered again.
        </p>
        <div className="d-flex gap-2 justify-content-end">
          <button type="button" className="btn btn-outline-secondary" onClick={() => void startFresh()}>
            Start fresh &amp; empty
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void migrateLocal()}>
            Move them in
          </button>
        </div>
      </Modal>
    )}

    {doc?.kind === "invoice" &&
      (() => {
        const inv = data.invoices.find((i) => i.id === doc.id);
        if (!inv) return null;
        const cust = data.customers.find((c) => c.id === inv.customerId);
        return <InvoiceDoc inv={inv} customer={cust} details={data.details} onClose={() => openDoc(null)} />;
      })()}

    {doc?.kind === "bill" &&
      (() => {
        const b = data.bills.find((x) => x.id === doc.id);
        if (!b) return null;
        const vend = data.vendors.find((v) => v.id === b.vendorId);
        return <BillDoc bill={b} vendor={vend} details={data.details} onClose={() => openDoc(null)} />;
      })()}

    {doc?.kind === "stub" &&
      (() => {
        const run = data.payRuns.find((r) => r.id === doc.runId);
        const stub = run?.stubs.find((s) => s.employeeId === doc.employeeId);
        if (!run || !stub) return null;
        return <StubDoc run={run} stub={stub} details={data.details} onClose={() => openDoc(null)} />;
      })()}

    {showWizard && wizardDraft && (
      <OnboardingWizard
        key={`${profile}-${enteredAs ?? "none"}-${accountUser?.id ?? "local"}-${wizardReset}`}
        profile={profile}
        draft={wizardDraft}
        existingAccounts={data.accounts}
        userId={accountUser?.id ?? null}
        initialStep={wizardStep}
        hasExistingBooks={!isFreshBooks(data)}
        onboardingDone={data.details.onboardingDone}
        onClearAll={clearAllData}
        onSaveDraft={saveWizardDraft}
        onFinish={finishWizard}
        onExit={exitWizard}
        onLoadDemo={loadDemoData}
        hintDismissed={wizardHintDismissed}
        onDismissHint={() => setWizardHintDismissed(true)}
      />
    )}

    <nav
      ref={bottomNavRef}
      className={`bottom-nav d-lg-none ${bottomNavAtEnd ? "nav-at-end" : ""}`}
      aria-label="Sections"
      onScroll={(e) => {
        const el = e.currentTarget;
        setBottomNavAtEnd(el.scrollLeft + el.clientWidth >= el.scrollWidth - 4);
      }}
    >
      {NAV.map(([key, label]) => (
        <button
          key={key}
          type="button"
          className={`bottom-nav-item ${tab === key ? "active" : ""}`}
          onClick={() => goTab(key)}
          aria-current={tab === key ? "page" : undefined}
        >
          <NavIcon name={key} />
          <span>{label}</span>
        </button>
      ))}
    </nav>

    <div className="toast-stack" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`toast-item alert alert-${t.kind === "danger" ? "danger" : t.kind === "info" ? "info" : "success"} mb-0 shadow`}
          role="status"
        >
          {t.text}
        </div>
      ))}
    </div>

    {paletteOpen && <CommandPalette items={paletteItems} onClose={() => setPaletteOpen(false)} />}

    <Genie ctx={genieCtx} />
    </main>
  );
}

/* ================= form + document components ================= */

/** Reconciliation status badge, shared by Reports, the custom report
    builder and the Recon tab. */
function ReconBadge({ status }: { status: "reconciled" | "outstanding" | "not-checked" }) {
  if (status === "reconciled") return <span className="badge bg-success">Fully reconciled</span>;
  if (status === "outstanding") return <span className="badge bg-warning text-dark">Items outstanding</span>;
  return <span className="badge bg-secondary">Not checked yet</span>;
}

function Modal({ title, onClose, wide, children }: { title: string; onClose: () => void; wide?: boolean; children: ReactNode }) {
  return (
    <div className="modal-backdrop-custom no-print" onClick={onClose} role="presentation">
      <div
        className={`modal-card ${wide ? "wide" : ""} p-4`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="d-flex justify-content-between align-items-start mb-3">
          <h2 className="h5 mb-0">{title}</h2>
          <button type="button" className="btn-close" aria-label="Close" onClick={onClose} />
        </div>
        {children}
      </div>
    </div>
  );
}

/* ---------- command palette (Cmd/Ctrl+K quick jump) ---------- */

export interface PaletteItem {
  id: string;
  label: string;
  hint: string;
  run: () => void;
}

/** Quick jump: every section plus the common "start something" actions.
    Type to filter, ↑↓ to move, Enter to run, Esc to close. It only ever
    navigates or opens a form — it never posts anything on its own. */
function CommandPalette({ items, onClose }: { items: PaletteItem[]; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const q = query.trim().toLowerCase();
  const filtered = q === "" ? items : items.filter((it) => `${it.label} ${it.hint}`.toLowerCase().includes(q));
  const active = filtered[Math.min(sel, Math.max(0, filtered.length - 1))];
  const run = (it: PaletteItem) => {
    onClose();
    it.run();
  };
  return (
    <div className="modal-backdrop-custom no-print" onClick={onClose} role="presentation">
      <div
        className="modal-card p-3"
        role="dialog"
        aria-modal="true"
        aria-label="Quick jump"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setSel((s) => Math.min(s + 1, filtered.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setSel((s) => Math.max(s - 1, 0));
          } else if (e.key === "Enter" && active) {
            e.preventDefault();
            run(active);
          } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
      >
        <input
          autoFocus
          className="form-control"
          placeholder="Jump to a section or start something…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSel(0);
          }}
          aria-label="Quick jump — type to filter"
          role="combobox"
          aria-expanded={filtered.length > 0}
          aria-controls="palette-list"
        />
        <ul className="list-group list-group-flush mt-2" id="palette-list" role="listbox" aria-label="Commands">
          {filtered.length === 0 && <li className="list-group-item text-muted small">Nothing matches “{query}”.</li>}
          {filtered.map((it, i) => (
            <li key={it.id} role="option" aria-selected={i === sel}>
              <button
                type="button"
                className={`list-group-item list-group-item-action d-flex justify-content-between align-items-center ${i === sel ? "active" : ""}`}
                onMouseEnter={() => setSel(i)}
                onClick={() => run(it)}
              >
                <span>{it.label}</span>
                <span className={`small ${i === sel ? "" : "text-muted"}`}>{it.hint}</span>
              </button>
            </li>
          ))}
        </ul>
        <p className="text-muted small mb-0 mt-2">↑↓ to move · Enter to run · Esc to close · ⌘K / Ctrl+K to open</p>
      </div>
    </div>
  );
}

/* ---------- image attachments (bills & invoices) ---------- */

/** Does this browser offer a camera API at all? (No prompt involved.) */
function cameraSupported(): boolean {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
}

/** Camera permission state without prompting: granted | prompt | denied | unknown. */
async function checkCameraPermission(): Promise<"granted" | "prompt" | "denied" | "unknown"> {
  try {
    const perms = navigator.permissions;
    if (!perms?.query) return "unknown";
    const status = await perms.query({ name: "camera" as PermissionName });
    return status.state;
  } catch {
    return "unknown";
  }
}

function ImageLightbox({
  att,
  onClose,
  onDelete,
  onOcr,
}: {
  att: Attachment;
  onClose: () => void;
  onDelete?: () => void;
  onOcr?: (att: Attachment) => void;
}) {
  return (
    <div className="modal-backdrop-custom no-print" onClick={onClose} role="presentation" style={{ zIndex: 1080 }}>
      <div
        className="modal-card wide p-3"
        role="dialog"
        aria-modal="true"
        aria-label={att.name}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="d-flex justify-content-between align-items-start gap-2 mb-2">
          <div className="text-break">
            <strong>{att.name}</strong>
            <br />
            <small className="text-muted">
              Added {att.addedAt}
              {att.dataUrl.startsWith("data:") ? ` · ${formatBytes(dataUrlBytes(att.dataUrl))}` : ""}
              {att.ocrText ? " · Read by OCR ✓" : ""}
            </small>
          </div>
          <button type="button" className="btn-close" aria-label="Close" onClick={onClose} />
        </div>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={att.dataUrl} alt={att.name} className="img-fluid rounded w-100" style={{ maxHeight: "70vh", objectFit: "contain", background: "var(--bs-tertiary-bg)" }} />
        <div className="d-flex gap-2 justify-content-end mt-3 flex-wrap">
          {onOcr && (
            <button
              type="button"
              className="btn btn-outline-primary"
              onClick={() => {
                onOcr(att);
                onClose();
              }}
            >
              🔍 Read details from image
            </button>
          )}
          {onDelete && (
            <button
              type="button"
              className="btn btn-outline-danger"
              onClick={() => {
                onDelete();
                onClose();
              }}
            >
              Delete image
            </button>
          )}
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function AttachmentThumbs({
  attachments,
  onDelete,
  onOcr,
}: {
  attachments: Attachment[];
  onDelete?: (id: string) => void;
  onOcr?: (att: Attachment) => void;
}) {
  const [viewing, setViewing] = useState<Attachment | null>(null);
  if (attachments.length === 0) return null;
  return (
    <>
      <div className="d-flex flex-wrap gap-2">
        {attachments.map((a) => (
          <div key={a.id} className="position-relative" style={{ width: 76, height: 76 }}>
            <button
              type="button"
              className="p-0 border rounded overflow-hidden bg-transparent"
              style={{ width: 76, height: 76 }}
              onClick={() => setViewing(a)}
              aria-label={`View ${a.name}`}
              title={a.name}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={a.dataUrl} alt={a.name} style={{ width: 76, height: 76, objectFit: "cover", display: "block" }} />
            </button>
            {onDelete && (
              <button
                type="button"
                className="btn btn-sm btn-danger position-absolute top-0 end-0 p-0"
                style={{ width: 22, height: 22, lineHeight: 1, borderRadius: "0 0 0 6px" }}
                onClick={() => onDelete(a.id)}
                aria-label={`Delete ${a.name}`}
                title="Delete image"
              >
                ×
              </button>
            )}
          </div>
        ))}
      </div>
      {viewing && (
        <ImageLightbox
          att={viewing}
          onClose={() => setViewing(null)}
          onDelete={onDelete ? () => onDelete(viewing.id) : undefined}
          onOcr={onOcr}
        />
      )}
    </>
  );
}

function AttachmentPicker({
  attachments,
  onChange,
  disabled,
  onOcr,
}: {
  attachments: Attachment[];
  onChange: (atts: Attachment[]) => void;
  disabled?: boolean;
  onOcr?: (att: Attachment) => void;
}) {
  const chooseRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [warn, setWarn] = useState("");

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setWarn("");
    setBusy(true);
    const next = [...attachments];
    let added = 0;
    for (const file of Array.from(files)) {
      const res = await processImageFile(file);
      if (res.ok) {
        next.push(makeAttachment(file.name, res.dataUrl));
        added++;
      } else {
        setWarn(res.error);
      }
    }
    if (added > 0) onChange(next);
    setBusy(false);
  };

  /** "Take photo": opens the device camera (rear camera on phones). When the
      camera is unavailable or permission is denied, fall back to the library
      picker with a plain message instead of failing silently. */
  const takePhoto = async () => {
    setWarn("");
    if (!cameraSupported()) {
      setWarn("This browser can't open the camera — choose a photo from your library instead.");
      return;
    }
    const perm = await checkCameraPermission();
    if (perm === "denied") {
      setWarn("Camera permission is denied for this site — choose a photo from your library instead. You can allow the camera again in your browser settings.");
      chooseRef.current?.click();
      return;
    }
    cameraRef.current?.click();
  };

  /** The camera UI was dismissed without a photo (backed out, or the camera
      failed to open): say so plainly and offer the library instead. React's
      types don't declare onCancel for inputs, so this is wired via
      addEventListener below. */
  const onCameraCancel = useCallback(() => {
    setWarn("Camera didn't open — choose a photo from your library instead.");
    chooseRef.current?.click();
  }, []);
  useEffect(() => {
    const el = cameraRef.current;
    if (!el) return;
    el.addEventListener("cancel", onCameraCancel);
    return () => el.removeEventListener("cancel", onCameraCancel);
  }, [onCameraCancel]);

  return (
    <div className="mb-3">
      <label className="form-label">Attached images {attachments.length > 0 && `(${attachments.length})`}</label>
      <AttachmentThumbs attachments={attachments} onOcr={onOcr} onDelete={disabled ? undefined : (id) => onChange(attachments.filter((a) => a.id !== id))} />
      {warn && (
        <div className="alert alert-warning py-2 mt-2 mb-2" role="alert">
          {warn}
          <button type="button" className="btn-close float-end" aria-label="Dismiss" onClick={() => setWarn("")} />
        </div>
      )}
      {!disabled && (
        <>
          <div className="d-flex flex-wrap gap-2 mt-2">
            <button type="button" className="btn btn-sm btn-outline-primary" onClick={() => chooseRef.current?.click()} disabled={busy}>
              {busy ? "Processing…" : "🖼 Choose from library"}
            </button>
            {cameraSupported() && (
              <button type="button" className="btn btn-sm btn-outline-primary" onClick={() => void takePhoto()} disabled={busy}>
                📷 Take photo
              </button>
            )}
          </div>
          <small className="text-muted d-block mt-1">
            Take photo opens your camera (rear camera on phones). Choose from library picks an existing photo.
            Photos are shrunk to max 1200px before saving, so they fit in browser storage. Tap a thumbnail to view it full-size.
          </small>
          <input
            ref={chooseRef}
            type="file"
            accept="image/*"
            multiple
            className="d-none"
            onChange={(e) => {
              void handleFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <input
            ref={cameraRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="d-none"
            onChange={(e) => {
              void handleFiles(e.target.files);
              e.target.value = "";
            }}
          />
        </>
      )}
    </div>
  );
}

function AttachmentGallery({ attachments }: { attachments: Attachment[] }) {
  if (attachments.length === 0) return null;
  return (
    <div className="mt-4">
      <h3 className="h6">
        Attached images ({attachments.length})
      </h3>
      <AttachmentThumbs attachments={attachments} />
      <small className="text-muted d-block mt-1">Tap a thumbnail to view it full-size.</small>
    </div>
  );
}

/* ---------- OCR / import review screens ----------
   Accuracy rule for every import path (OCR, bank statement, file import):
   nothing becomes a record until the user reviews the extracted fields,
   corrects them inline, and confirms. The review shows exactly what will
   be saved; imported records stay editable afterwards like manual ones. */

function ConfBadge({ c }: { c: "high" | "medium" | "low" }) {
  if (c === "high") return <span className="badge text-bg-success ms-1">✓ Confident</span>;
  if (c === "medium") return <span className="badge text-bg-warning text-dark ms-1">~ Check this</span>;
  return <span className="badge text-bg-danger ms-1">! Low confidence — check</span>;
}

interface OcrApply {
  partyId: string;
  /** Name typed for a brand-new vendor/customer (partyId === "" then). */
  partyName: string;
  date: string;
  dueDate: string;
  description: string;
  number: string;
  lines: InvoiceLine[];
  subtotal: number;
  /** HST that will be saved — the document's exact amount when it
      was partial, $0 when none was read, else 13% per the ticks. */
  hst: number;
  /** Exact per-tax split read from the document (GST+PST, GST+QST…)
      when it showed one and review kept it; undefined for a combined
      figure (saved unsplit) or a recalculated province split. (B2) */
  taxComponents?: TaxComponent[];
  /** Total to save — subtotal + sales tax for bills/invoices, the
      receipt total itself for expenses (no tax split). */
  total: number;
  ocrText: string;
}

function OcrReviewModal({
  kind,
  imageName,
  imageDataUrl,
  parsed,
  parties,
  partyLabel,
  defaultTaxRate,
  defaultTaxLabel,
  onConfirm,
  onClose,
}: {
  kind: "bill" | "invoice" | "expense";
  imageName: string;
  imageDataUrl: string;
  parsed: ParsedInvoiceDoc;
  parties: { id: string; name: string }[];
  partyLabel: "Vendor" | "Customer";
  /** Sales-tax rate/label the app recalculates with — the business
      province's default (was hardcoded HST 13%). */
  defaultTaxRate?: number;
  defaultTaxLabel?: string;
  onConfirm: (apply: OcrApply) => void;
  onClose: () => void;
}) {
  const match = parties.find((p) => p.name.toLowerCase() === parsed.vendor.value.toLowerCase())
    ?? parties.find((p) => parsed.vendor.value && p.name.toLowerCase().includes(parsed.vendor.value.toLowerCase()))
    ?? parties.find((p) => parsed.vendor.value && parsed.vendor.value.toLowerCase().includes(p.name.toLowerCase()));
  const [partySel, setPartySel] = useState(match?.id ?? "__new__");
  const [partyName, setPartyName] = useState(parsed.vendor.value);
  const [number, setNumber] = useState(parsed.number.value);
  const [date, setDate] = useState(parsed.date.value);
  const [dueDate, setDueDate] = useState(parsed.dueDate.value);
  const [description, setDescription] = useState(parsed.description.value);
  // Defaults come from the HST actually read on the document: $0
  // starts unticked / lines non-taxable, a partial (non-13%) charge
  // is kept as an exact override, full 13% is the normal ticked path.
  const ocrSubtotal =
    parsed.subtotal.value ||
    (parsed.total.value > parsed.hst.value ? round2(parsed.total.value - parsed.hst.value) : parsed.total.value) ||
    0;
  const ocrDefaults = ocrHstDefaults(
    parsed.hst.value,
    kind === "bill"
      ? ocrSubtotal
      : parsed.lines.length > 0
        ? round2(parsed.lines.reduce((t, l) => t + l.qty * l.rate, 0))
        : ocrSubtotal,
    defaultTaxRate ?? HST_RATE
  );
  const [lines, setLines] = useState<InvoiceLine[]>(
    parsed.lines.length > 0
      ? parsed.lines.map((l) => ({ desc: l.desc, qty: l.qty, rate: l.rate, taxable: ocrDefaults.linesTaxable, tax: ocrDefaults.linesTaxable ? "taxable" as const : "exempt" as const }))
      : [{ desc: parsed.description.value || "Item", qty: 1, rate: ocrSubtotal, taxable: ocrDefaults.linesTaxable }]
  );
  const [hstApplies, setHstApplies] = useState(ocrDefaults.applies);
  // Exact tax from the document — cleared when amounts/lines/taxable change.
  const [hstOverride, setHstOverride] = useState<number | null>(ocrDefaults.override);
  // Exact per-tax split from the document (B2) — editable in the
  // summary below; cleared by the same edits that clear the exact
  // combined override, after which the province rate recalculates.
  const [exactComponents, setExactComponents] = useState<TaxComponent[] | null>(
    isSplitComponents(parsed.taxComponents) ? parsed.taxComponents! : null
  );
  /* Receipts carry one number — the total paid — so the expense amount
     field starts from the parsed total, not the pre-tax subtotal. */
  const [subtotalStr, setSubtotalStr] = useState(
    String(kind === "expense" ? parsed.total.value || parsed.subtotal.value || 0 : ocrSubtotal)
  );
  const [amountPaidStr, setAmountPaidStr] = useState(parsed.amountPaid.value > 0 ? String(parsed.amountPaid.value) : "");
  const [paymentMethod, setPaymentMethod] = useState(parsed.paymentMethod.value);
  const [showRaw, setShowRaw] = useState(false);
  const [err, setErr] = useState("");

  const isBill = kind === "bill";
  const isExpense = kind === "expense";
  const taxRate = defaultTaxRate ?? HST_RATE;
  const lineTotals = invoiceTotals(lines, null, taxRate);
  const effSubtotal = isBill ? parseFloat(subtotalStr) || 0 : lineTotals.subtotal;
  /* Expense receipts: saved at the receipt total, with the tax the
     receipt actually shows carried as the exact ITC (the checkbox
     below opts out; editing the total recalculates at the province
     rate). This used to hard-code $0, silently dropping the OCR'd
     HST. Bills/invoices: exact document tax when kept as an
     override, else the province rate on taxable lines / when tax
     applies — a document showing no tax never gains a forced charge. */
  const hstCalc = exactComponents
    ? componentsTotal(exactComponents)
    : isExpense
      ? expenseFormSplit(parseFloat(subtotalStr) || 0, hstApplies, hstOverride, taxRate).hst
      : isBill
        ? billTotals(effSubtotal, hstApplies, hstOverride, taxRate).hst
        : invoiceTotals(lines, hstOverride, taxRate).hst;
  const totalCalc = isExpense ? round2(parseFloat(subtotalStr) || 0) : round2(effSubtotal + hstCalc);
  const amountPaid = parseFloat(amountPaidStr) || 0;
  const paymentNote = amountPaid > 0 ? ` — Paid ${fmt(amountPaid)}${paymentMethod ? ` via ${paymentMethod}` : ""}` : "";
  const finalDescription = isBill
    ? `${number ? `[#${number}] ` : ""}${description}${paymentNote}`.trim()
    : description;
  const ocrTotalMismatch = parsed.total.value > 0 && Math.abs(parsed.total.value - totalCalc) > 0.02;

  const setLine = (i: number, patch: Partial<InvoiceLine>) => {
    // Amount/quantity/taxable edits end the exact-HST override and
    // the exact per-tax split; a description-only edit keeps both.
    if (patch.qty !== undefined || patch.rate !== undefined || patch.taxable !== undefined || patch.tax !== undefined) {
      setHstOverride(null);
      setExactComponents(null);
    }
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  };

  const confirm = () => {
    const partyId = partySel === "__new__" ? "" : partySel;
    if (partySel === "__new__" && !partyName.trim()) {
      setErr(`Enter the ${partyLabel.toLowerCase()} name — or pick an existing one.`);
      return;
    }
    if (!date) {
      setErr("Pick a date for this record.");
      return;
    }
    if (isExpense ? totalCalc <= 0 : effSubtotal <= 0) {
      setErr(isExpense ? "Enter a total greater than $0." : isBill ? "Enter a subtotal greater than $0." : "Add at least one line with an amount.");
      return;
    }
    onConfirm({
      partyId,
      partyName: partySel === "__new__" ? partyName.trim() : parties.find((p) => p.id === partySel)?.name ?? "",
      date,
      dueDate: dueDate || date,
      description: finalDescription,
      number,
      lines,
      subtotal: round2(effSubtotal),
      hst: hstCalc,
      taxComponents: exactComponents
        ? exactComponents.filter((c) => c.amount > 0)
        : undefined,
      total: round2(totalCalc),
      ocrText: parsed.rawText,
    });
  };

  return (
    <div className="modal-backdrop-custom no-print" role="presentation" style={{ zIndex: 1070 }}>
      <div className="modal-card wide p-4" role="dialog" aria-modal="true" aria-label="Review what was read from the image" onClick={(e) => e.stopPropagation()} onChange={() => { if (err) setErr(""); }}>
        <div className="d-flex justify-content-between align-items-start mb-2">
          <h2 className="h5 mb-0">Review what was read — nothing is saved yet</h2>
          <button type="button" className="btn-close" aria-label="Close" onClick={onClose} />
        </div>
        <p className="text-muted small">
          From <strong>{imageName}</strong> · OCR confidence {parsed.meanConfidence}% · Correct any field below, then confirm.
          The image and its OCR text stay attached to the record so you can always check it against the original.
        </p>
        <div className="row g-3">
          <div className="col-md-4">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={imageDataUrl} alt={imageName} className="img-fluid rounded border" style={{ maxHeight: 320, objectFit: "contain", background: "var(--bs-tertiary-bg)" }} />
            <button type="button" className="btn btn-sm btn-link p-0 mt-1" onClick={() => setShowRaw((v) => !v)}>
              {showRaw ? "Hide raw OCR text" : "Show raw OCR text"}
            </button>
            {showRaw && <pre className="small bg-body-tertiary p-2 rounded mt-1" style={{ maxHeight: 220, overflow: "auto", whiteSpace: "pre-wrap" }}>{parsed.rawText}</pre>}
          </div>
          <div className="col-md-8">
            <div className="row g-2">
              <div className="col-md-6">
                <label className="form-label" htmlFor="ocr-party">{partyLabel} <ConfBadge c={parsed.vendor.confidence} /></label>
                <select id="ocr-party" className="form-select mb-1" value={partySel} onChange={(e) => setPartySel(e.target.value)}>
                  {parties.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                  <option value="__new__">+ New {partyLabel.toLowerCase()}…</option>
                </select>
                {partySel === "__new__" && (
                  <input id="ocr-party-name" aria-label={`${partyLabel} name`} className="form-control" value={partyName} onChange={(e) => setPartyName(e.target.value)} placeholder={`${partyLabel} name`} />
                )}
                {partySel !== "__new__" && <small className="text-muted">Will use the existing {partyLabel.toLowerCase()}.</small>}
              </div>
              {!isExpense && (
                <div className="col-md-6">
                  <label className="form-label" htmlFor="ocr-number">Document number <ConfBadge c={parsed.number.confidence} /></label>
                  <input id="ocr-number" className="form-control" value={number} onChange={(e) => setNumber(e.target.value)} placeholder="e.g. INV-1234" />
                  <small className="text-muted">{isBill ? "Saved at the start of the description." : "The app numbers invoices itself; the document number is kept with the image."}</small>
                </div>
              )}
              <div className="col-md-6">
                <label className="form-label" htmlFor="ocr-date">Date <ConfBadge c={parsed.date.confidence} /></label>
                <input id="ocr-date" type="date" className="form-control" value={date} onChange={(e) => setDate(e.target.value)} />
                {parsed.date.note && <small className="text-warning d-block">{parsed.date.note}</small>}
              </div>
              {!isExpense && (
                <div className="col-md-6">
                  <label className="form-label" htmlFor="ocr-due-date">Due date <ConfBadge c={parsed.dueDate.confidence} /></label>
                  <input id="ocr-due-date" type="date" className="form-control" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
                </div>
              )}
              <div className="col-12">
                <label className="form-label" htmlFor="ocr-description">Description</label>
                <input id="ocr-description" className="form-control" value={description} onChange={(e) => setDescription(e.target.value)} />
              </div>
              {isBill ? (
                <>
                <div className="col-md-6">
                  <label className="form-label" htmlFor="ocr-subtotal">Subtotal (before tax) <ConfBadge c={parsed.subtotal.confidence} /></label>
                  <input id="ocr-subtotal" type="number" min="0" step="0.01" className="form-control" value={subtotalStr} onChange={(e) => { setSubtotalStr(e.target.value); setHstOverride(null); setExactComponents(null); }} />
                </div>
                <div className="col-md-6 d-flex align-items-end">
                  <div className="form-check mb-2">
                    <input type="checkbox" className="form-check-input" id="ocr-tax-applies" checked={hstApplies} onChange={(e) => { setHstApplies(e.target.checked); setHstOverride(null); setExactComponents(null); }} />
                    <label className="form-check-label" htmlFor="ocr-tax-applies">Tax applies ({defaultTaxLabel ?? "HST 13%"}) — untick if none was charged</label>
                  </div>
                </div>
                </>
              ) : isExpense ? (
                <>
                <div className="col-md-6">
                  <label className="form-label" htmlFor="ocr-total">Total on the receipt <ConfBadge c={parsed.total.confidence} /></label>
                  <input id="ocr-total" type="number" min="0" step="0.01" className="form-control" value={subtotalStr} onChange={(e) => { setSubtotalStr(e.target.value); setHstOverride(null); setExactComponents(null); }} />
                  <small className="text-muted">The full amount paid — saved as the expense total, with the tax below split out as its input tax credit.</small>
                </div>
                <div className="col-md-6 d-flex align-items-end">
                  <div className="form-check mb-2">
                    <input type="checkbox" className="form-check-input" id="ocr-tax-applies" checked={hstApplies} onChange={(e) => { setHstApplies(e.target.checked); setHstOverride(null); setExactComponents(null); }} />
                    <label className="form-check-label" htmlFor="ocr-tax-applies">Amount includes tax ({defaultTaxLabel ?? "HST 13%"}) — untick if none was charged</label>
                  </div>
                </div>
                </>
              ) : (
                <div className="col-12">
                  <label className="form-label" htmlFor="ocr-line-items">Line items <ConfBadge c={parsed.lines.length > 0 ? "medium" : "low"} /></label>
                  {lines.map((l, i) => (
                    <div className="row g-2 mb-2" key={i}>
                      <div className="col-6">
                        <input aria-label={`Line ${i + 1} description`} className="form-control" placeholder="Description" value={l.desc} onChange={(e) => setLine(i, { desc: e.target.value })} />
                        <div className="form-check mt-1">
                          <input type="checkbox" className="form-check-input" id={`ocr-line-hst-${i}`} checked={l.taxable !== false && (l.tax ?? "taxable") === "taxable"} onChange={(e) => setLine(i, { taxable: e.target.checked, tax: e.target.checked ? "taxable" : "exempt" })} />
                          <label className="form-check-label small" htmlFor={`ocr-line-hst-${i}`}>Tax applies</label>
                        </div>
                      </div>
                      <div className="col-2">
                        <input aria-label={`Line ${i + 1} quantity`} type="number" min="0" step="1" className="form-control" placeholder="Qty" value={l.qty} onChange={(e) => setLine(i, { qty: parseFloat(e.target.value) || 0 })} />
                      </div>
                      <div className="col-3">
                        <input aria-label={`Line ${i + 1} rate`} type="number" min="0" step="0.01" className="form-control" placeholder="Rate" value={l.rate} onChange={(e) => setLine(i, { rate: parseFloat(e.target.value) || 0 })} />
                      </div>
                      <div className="col-1 d-flex align-items-center">
                        <button type="button" className="btn btn-sm btn-outline-danger" onClick={() => { setHstOverride(null); setExactComponents(null); setLines((ls) => ls.filter((_, j) => j !== i)); }} disabled={lines.length <= 1} aria-label={`Remove line ${i + 1}${l.desc ? `: ${l.desc}` : ""}`}>×</button>
                      </div>
                    </div>
                  ))}
                  <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => { setHstOverride(null); setExactComponents(null); setLines((ls) => [...ls, { desc: "", qty: 1, rate: 0, taxable: ls.some((l) => l.taxable !== false) }]); }}>+ Add line</button>
                </div>
              )}
              {!isExpense && (
                <>
                  <div className="col-md-6">
                    <label className="form-label" htmlFor="ocr-paid">Amount already paid</label>
                    <input id="ocr-paid" type="number" min="0" step="0.01" className="form-control" value={amountPaidStr} onChange={(e) => setAmountPaidStr(e.target.value)} placeholder="0.00" />
                  </div>
                  <div className="col-md-6">
                    <label className="form-label" htmlFor="ocr-method">Payment method</label>
                    <input id="ocr-method" className="form-control" value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)} placeholder="e.g. Visa, Interac, cash" />
                    <small className="text-muted">Kept as a note on the description — mark the record paid from the list when ready.</small>
                  </div>
                </>
              )}
            </div>
            <div className="card mt-3">
              <div className="card-body py-2">
                {!isExpense && <div className="d-flex justify-content-between"><span>Subtotal</span><strong>{fmt(effSubtotal)}</strong></div>}
                <div className="d-flex justify-content-between">
                  <span>{exactComponents ? `Tax (${taxComponentsShortLabel(exactComponents)} — exact split from the document)` : hstOverride !== null ? "Tax (exact amount from the document)" : isExpense ? `Tax included above (${defaultTaxLabel ?? "HST 13%"} — split into components in the form)` : isBill ? `Tax (${defaultTaxLabel ?? "HST 13%"} if it applies)` : `Tax (${defaultTaxLabel ?? "HST 13%"} on taxable lines only)`}</span>
                  <strong>{fmt(hstCalc)}</strong>
                </div>
                {exactComponents && (
                  <div className="mt-1">
                    {exactComponents.map((c, i) => (
                      <div className="d-flex justify-content-between align-items-center gap-2 mb-1" key={c.code}>
                        <label className="text-muted small mb-0" htmlFor={`ocr-tax-${c.code.toLowerCase()}`}>
                          {c.label}{c.rate > 0 ? ` ${c.rate === 0.09975 ? "9.975" : Math.round(c.rate * 1000) / 10}%` : ""}
                          {(isBill || isExpense) && (c.code === "PST" || c.code === "RST") ? " (not recoverable — stays in cost)" : ""}
                          {(isBill || isExpense) && c.code === "QST" ? " (ITR)" : ""}
                        </label>
                        <input
                          id={`ocr-tax-${c.code.toLowerCase()}`}
                          aria-label={`${c.label} amount`}
                          type="number"
                          min="0"
                          step="0.01"
                          className="form-control form-control-sm text-end"
                          style={{ maxWidth: 130 }}
                          value={c.amount}
                          onChange={(e) =>
                            setExactComponents((cs) =>
                              cs ? cs.map((x, j) => (j === i ? { ...x, amount: round2(parseFloat(e.target.value) || 0) } : x)) : cs
                            )
                          }
                        />
                      </div>
                    ))}
                    <small className="text-muted d-block">
                      Each tax saves exactly as shown and posts to its own account. Correct a misread amount here; changing the subtotal, a line, or the tax tick recalculates at {defaultTaxLabel ?? "HST 13%"} instead.
                    </small>
                  </div>
                )}
                <div className="d-flex justify-content-between border-top pt-1"><span>{isExpense ? "Total on the receipt — this is what will be saved" : "Total — this is what will be saved"}</span><strong>{fmt(totalCalc)}</strong></div>
                {parsed.total.value > 0 && (
                  <small className={ocrTotalMismatch ? "text-warning d-block" : "text-muted d-block"}>
                    Total on the document: {fmt(parsed.total.value)}
                    {parsed.hst.value > 0 ? ` · Tax on the document: ${fmt(parsed.hst.value)}` : ""}
                    {ocrTotalMismatch ? " — doesn't match. Adjust the amounts above until they agree." : " — matches ✓"}
                  </small>
                )}
                {hstOverride !== null && !exactComponents && (
                  <small className="text-muted d-block">
                    Keeping the document&apos;s exact tax of {fmt(hstOverride)} as one unsplit amount (the document showed no per-tax split). Changing an amount, quantity or tax tick recalculates at {defaultTaxLabel ?? "HST 13%"}.
                  </small>
                )}
                {parsed.hst.note && parsed.hst.value > 0 && (
                  <small className="text-warning d-block">{parsed.hst.note}</small>
                )}
                {parsed.hst.value <= 0 && (
                  <small className="text-muted d-block">
                    {parsed.hst.note ?? "No tax was read on this document — tax starts unticked."} Tick tax only if it was charged.
                  </small>
                )}
                {isBill && <small className="text-muted d-block">Description to save: {finalDescription || "—"}</small>}
              </div>
            </div>
            {err && <div className="alert alert-danger py-2 mt-2 mb-0">{err}</div>}
          </div>
        </div>
        <div className="d-flex gap-2 justify-content-end mt-3">
          <button type="button" className="btn btn-outline-secondary" onClick={onClose}>Cancel — don&apos;t use this</button>
          <button type="button" className="btn btn-primary" onClick={confirm}>Use these details →</button>
        </div>
      </div>
    </div>
  );
}

/* ---------- bank statement import (OCR image or CSV) ---------- */

interface StatementRowEdit extends ParsedStatementRow {
  id: string;
  selected: boolean;
  account: string;
  txnKind: "income" | "expense";
  /** Auto-category suggestion (rule or learned) with its reason — shown
      for the user to confirm or change, never posted silently. */
  suggestion?: CategorySuggestion;
  /** Label of the existing record this row looks like a duplicate of. */
  duplicateOf?: string;
}

function StatementImportModal({
  incomeAccounts,
  expenseAccounts,
  accounts,
  learnedRules,
  vendors,
  existingTxns,
  mappingProfiles,
  onSaveMappingProfile,
  onImport,
  onStatement,
  onLearned,
  onClose,
}: {
  incomeAccounts: string[];
  expenseAccounts: string[];
  accounts: Account[];
  learnedRules: LearnedRule[];
  /** Vendors with a default account — statement lines naming one are
      categorised to that account (after learned rules, before
      keywords). */
  vendors: Vendor[];
  existingTxns: { date: string; description: string; amount: number; label: string }[];
  /** Saved column-mapping profiles (CSV only) — applying one maps the
      columns by header, so the same bank's file maps itself. */
  mappingProfiles: ColumnMappingProfile[];
  onSaveMappingProfile: (p: ColumnMappingProfile) => void;
  onImport: (txns: { date: string; description: string; amount: number; kind: "income" | "expense"; account: string; source: string }[]) => void;
  /** The raw statement lines, kept for bank reconciliation — signed:
      positive = money in, negative = money out. */
  onStatement?: (stmt: { name: string; lines: { date: string; description: string; amount: number }[] }) => void;
  /** Rules learned from the rows the user just confirmed, to merge into
      the stored learned rules. */
  onLearned?: (rules: LearnedRule[]) => void;
  onClose: () => void;
}) {
  const [fileName, setFileName] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [rawCsv, setRawCsv] = useState("");
  const [columns, setColumns] = useState<CsvColumn[]>([]);
  const [delimiter, setDelimiter] = useState(",");
  const [hasHeader, setHasHeader] = useState(true);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [rows, setRows] = useState<StatementRowEdit[]>([]);

  /** Parsed rows → editable review rows: each gets an auto-category
      suggestion (learned rules beat vendor defaults beat keyword
      rules) and a duplicate check against the books — flagged rows
      start unticked. */
  const toEditRows = (parsed: ParsedStatementRow[]): StatementRowEdit[] => {
    const signed = parsed.map((r) => ({ date: r.date, description: r.description, amount: r.kind === "credit" ? r.amount : -r.amount }));
    const dupFlags = findDuplicates(signed, existingTxns);
    const dupByIndex = new Map(dupFlags.map((f) => [f.index, f.matchLabel]));
    return parsed.map((r, i) => {
      const txnKind = r.kind === "credit" ? "income" : "expense";
      const suggestion = suggestCategory(r.description, txnKind, accounts, learnedRules, vendors);
      return {
        ...r,
        id: `srow-${i}-${Date.now().toString(36)}`,
        selected: !dupByIndex.has(i),
        txnKind,
        account: suggestion.account || (txnKind === "income" ? incomeAccounts[0] ?? "" : expenseAccounts[0] ?? ""),
        suggestion,
        duplicateOf: dupByIndex.get(i),
      };
    });
  };

  const handleFile = async (file: File) => {
    setError("");
    setWarnings([]);
    setRows([]);
    setFileName(file.name);
    const isCsv = /\.csv$/i.test(file.name) || file.type.includes("csv");
    const isOfx = /\.ofx$/i.test(file.name) || /\.qfx$/i.test(file.name) || file.type.includes("ofx");
    setBusy(isCsv ? "Reading CSV…" : isOfx ? "Reading OFX…" : "Reading image — OCR runs in your browser…");
    try {
      if (isCsv) {
        const text = await file.text();
        const parsed = parseBankCsv(text);
        setRawCsv(text);
        setColumns(parsed.columns);
        setDelimiter(parsed.delimiter);
        setHasHeader(parsed.hasHeader);
        setWarnings(parsed.warnings);
        setRows(toEditRows(parsed.rows));
      } else if (isOfx) {
        const text = await file.text();
        const parsed = parseOfx(text);
        setRawCsv("");
        setColumns([]);
        if (parsed.length === 0) setWarnings(["No transactions found in that OFX file — check it is a bank statement export, or import the CSV instead."]);
        setRows(toEditRows(parsed));
      } else if (file.type.startsWith("image/")) {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error("Could not read that file."));
          reader.readAsDataURL(file);
        });
        const res = await runOcr(dataUrl, (status, p) => setBusy(`Reading image… ${status} ${Math.round(p * 100)}%`));
        const parsed = parseStatementText(res.text, res.meanConfidence);
        if (parsed.length === 0) setWarnings(["No transactions found in the image — try a clearer photo, or import the CSV instead."]);
        setRows(toEditRows(parsed));
      } else {
        setError("Choose an image of the statement, or a .csv / .ofx / .qfx export from your bank.");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read that file.");
    } finally {
      setBusy("");
    }
  };

  const setRow = (id: string, patch: Partial<StatementRowEdit>) =>
    setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const fileRef = useRef<HTMLInputElement | null>(null);
  const stmtCameraRef = useRef<HTMLInputElement | null>(null);
  const [cameraNote, setCameraNote] = useState("");
  const onStmtCameraCancel = useCallback(() => {
    setCameraNote("Camera didn't open — choose the statement file from your device instead.");
    fileRef.current?.click();
  }, []);
  useEffect(() => {
    const el = stmtCameraRef.current;
    if (!el) return;
    el.addEventListener("cancel", onStmtCameraCancel);
    return () => el.removeEventListener("cancel", onStmtCameraCancel);
  }, [onStmtCameraCancel]);

  /** "Take photo of statement": camera first, with a graceful fallback to the
      file picker (with a plain message) when the camera is unavailable or
      permission is denied. */
  const takeStatementPhoto = async () => {
    setCameraNote("");
    if (!cameraSupported()) {
      setCameraNote("This browser can't open the camera — choose the statement file from your device instead.");
      return;
    }
    const perm = await checkCameraPermission();
    if (perm === "denied") {
      setCameraNote("Camera permission is denied for this site — choose the statement file from your device instead. You can allow the camera again in your browser settings.");
      fileRef.current?.click();
      return;
    }
    stmtCameraRef.current?.click();
  };

  const setMapping = (idx: number, role: CsvColumn["role"]) => {
    const next = columns.map((c) => (c.index === idx ? { ...c, role } : c.role === role ? { ...c, role: "ignore" as const } : c));
    setColumns(next);
    setRows(toEditRows(bankCsvRowsWithMapping(rawCsv, next, delimiter, hasHeader)));
  };

  /** Saved column-mapping profiles: apply one by header name AND
      occurrence (the same bank exports the same headers every
      month — including duplicate headers like two "Amount"
      columns), or save the current mapping under a name for next
      time. See lib/automation.ts mappingProfileEntries /
      applyMappingProfile. */
  const [profileName, setProfileName] = useState("");
  const applyMappingProfile = (profile: ColumnMappingProfile) => {
    const next = applyMappingProfileToColumns(columns, profile);
    setColumns(next);
    setRows(toEditRows(bankCsvRowsWithMapping(rawCsv, next, delimiter, hasHeader)));
  };
  const saveCurrentMapping = () => {
    const name = profileName.trim() || fileName.replace(/\.[^.]+$/, "") || "Bank mapping";
    onSaveMappingProfile({
      id: uid("cmp"),
      name,
      mapping: mappingProfileEntries(columns),
    });
    setProfileName("");
  };

  const selected = rows.filter((r) => r.selected);
  const inTotal = selected.filter((r) => r.txnKind === "income").reduce((s, r) => s + r.amount, 0);
  const outTotal = selected.filter((r) => r.txnKind === "expense").reduce((s, r) => s + r.amount, 0);

  return (
    <Modal title="Import bank statement" onClose={onClose} wide>
      <Stepper steps={["Choose file", "Review & categorise", "Confirm & post"]} current={rows.length === 0 && !busy ? 0 : 1} />
      {rows.length === 0 && !busy ? (
        <>
          <p className="text-muted">
            Import a bank statement as a photo (read by OCR in your browser) or as a .csv / .ofx / .qfx export from your
            bank (RBC, TD, Scotiabank, BMO, CIBC and generic layouts). Every line gets an auto-category suggestion
            with its reason, possible duplicates are flagged and unticked, and you review every transaction below
            before anything is saved.
          </p>
          <div className="d-flex flex-wrap gap-2">
            {cameraSupported() && (
              <button type="button" className="btn btn-primary" onClick={() => void takeStatementPhoto()} disabled={!!busy}>
                📷 Take photo of statement
              </button>
            )}
            <button type="button" className="btn btn-outline-primary" onClick={() => fileRef.current?.click()} disabled={!!busy}>
              📁 Choose statement file
            </button>
          </div>
          <small className="text-muted d-block mt-2">
            Take photo opens your camera (rear camera on phones) for a photo of the statement. Choose file picks a photo or a .csv / .ofx / .qfx export from your device.
          </small>
          {cameraNote && <div className="alert alert-warning mt-3 mb-0">{cameraNote}</div>}
          <input
            ref={fileRef}
            type="file"
            accept="image/*,.csv,text/csv,.ofx,.qfx"
            className="d-none"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFile(f);
              e.target.value = "";
            }}
          />
          <input
            ref={stmtCameraRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="d-none"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFile(f);
              e.target.value = "";
            }}
          />
          {error && <div className="alert alert-danger mt-3 mb-0">{error}</div>}
        </>
      ) : (
        <>
          <p className="text-muted small">
            From <strong>{fileName}</strong> · {rows.length} transaction{rows.length === 1 ? "" : "s"} found.
            Correct any field inline, tick only the rows to import, then confirm. Nothing is saved until you confirm.
          </p>
          {warnings.map((w, i) => (
            <div key={i} className="alert alert-warning py-2 mb-2">{w}</div>
          ))}
          {error && <div className="alert alert-danger py-2 mb-2">{error}</div>}
          {columns.length > 0 && (
            <div className="card mb-3">
              <div className="card-body py-2">
                <strong className="small">Column mapping</strong> — change any column the app guessed wrong.
                <div className="row g-2 mt-1">
                  {columns.map((c) => (
                    <div className="col-6 col-md-4" key={c.index}>
                      <label className="form-label small mb-0">{c.header}</label>
                      <select className="form-select form-select-sm" value={c.role} onChange={(e) => setMapping(c.index, e.target.value as CsvColumn["role"])}>
                        <option value="date">Date</option>
                        <option value="description">Description</option>
                        <option value="amount">Amount</option>
                        <option value="debit">Debit (money out)</option>
                        <option value="credit">Credit (money in)</option>
                        <option value="ignore">Ignore</option>
                      </select>
                    </div>
                  ))}
                </div>
                <div className="d-flex gap-2 flex-wrap align-items-center mt-2">
                  {mappingProfiles.length > 0 && (
                    <select
                      className="form-select form-select-sm"
                      style={{ maxWidth: 220 }}
                      value=""
                      onChange={(e) => {
                        const p = mappingProfiles.find((x) => x.id === e.target.value);
                        if (p) applyMappingProfile(p);
                      }}
                      aria-label="Apply a saved column mapping"
                    >
                      <option value="">Apply a saved mapping…</option>
                      {mappingProfiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  )}
                  <input
                    className="form-control form-control-sm"
                    style={{ maxWidth: 200 }}
                    value={profileName}
                    onChange={(e) => setProfileName(e.target.value)}
                    placeholder="Name this mapping…"
                    aria-label="Name for this column mapping"
                  />
                  <button type="button" className="btn btn-outline-secondary btn-sm" onClick={saveCurrentMapping}>
                    Save mapping
                  </button>
                </div>
                <small className="text-muted d-block mt-1">
                  Saved mappings remember which column is the date, description and amount for this bank, so next month&apos;s file maps itself.
                </small>
              </div>
            </div>
          )}
          {busy ? (
            <div className="alert alert-info">{busy}</div>
          ) : (
            <div className="table-responsive" style={{ maxHeight: 420, overflowY: "auto" }}>
              <table className="table table-sm align-middle t-fit t-stmtimport">
                <thead>
                  <tr>
                    <th className="c-check">
                      <input type="checkbox" checked={rows.length > 0 && rows.every((r) => r.selected)} onChange={(e) => setRows((rs) => rs.map((r) => ({ ...r, selected: e.target.checked })))} aria-label="Select all" />
                    </th>
                    <th className="col-phone-hide">Date</th>
                    <th>Description</th>
                    <th className="text-end">Amount</th>
                    <th>Type</th>
                    <th>Account</th>
                    <th className="col-phone-hide">Suggested — why</th>
                    <th className="c-flag"></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} className={r.selected ? "" : "opacity-50"}>
                      <td>
                        <input type="checkbox" checked={r.selected} onChange={(e) => setRow(r.id, { selected: e.target.checked })} aria-label={`Import this row: ${r.description}`} />
                      </td>
                      <td className="col-phone-hide"><input type="date" className="form-control form-control-sm" value={r.date} onChange={(e) => setRow(r.id, { date: e.target.value })} /></td>
                      <td>
                        <input className="form-control form-control-sm" value={r.description} onChange={(e) => setRow(r.id, { description: e.target.value })} />
                        <small className="text-muted d-block d-lg-none">
                          {dateLabel(r.date)}
                          {r.suggestion ? ` · ${r.suggestion.category} (${r.suggestion.confidence})` : ""}
                          {r.duplicateOf ? " · Possible duplicate — unticked" : ""}
                        </small>
                      </td>
                      <td><input type="number" min="0" step="0.01" className="form-control form-control-sm text-end" value={r.amount} onChange={(e) => setRow(r.id, { amount: parseFloat(e.target.value) || 0 })} /></td>
                      <td>
                        <select
                          className="form-select form-select-sm"
                          value={r.txnKind}
                          onChange={(e) => {
                            const k = e.target.value as "income" | "expense";
                            setRow(r.id, { txnKind: k, account: k === "income" ? incomeAccounts[0] ?? "" : expenseAccounts[0] ?? "" });
                          }}
                        >
                          <option value="expense">Money out</option>
                          <option value="income">Money in</option>
                        </select>
                      </td>
                      <td>
                        <select className="form-select form-select-sm" value={r.account} onChange={(e) => setRow(r.id, { account: e.target.value })}>
                          {(r.txnKind === "income" ? incomeAccounts : expenseAccounts).map((a) => (
                            <option key={a} value={a}>{a}</option>
                          ))}
                        </select>
                      </td>
                      <td className="small text-muted col-phone-hide">
                        {r.suggestion ? (
                          <span title={r.suggestion.reason}>
                            {r.suggestion.category} ·{" "}
                            <span className={`badge ${r.suggestion.confidence === "high" ? "bg-success" : r.suggestion.confidence === "medium" ? "bg-warning text-dark" : "bg-secondary"}`}>
                              {r.suggestion.source === "learned" ? "learned" : r.suggestion.source === "rule" ? "rule" : "guess"}
                            </span>
                            <span className="d-block">{r.suggestion.reason}</span>
                          </span>
                        ) : (
                          "—"
                        )}
                        {r.duplicateOf && (
                          <span className="badge text-bg-warning text-dark d-block mt-1" title={r.duplicateOf}>
                            Possible duplicate — unticked
                          </span>
                        )}
                      </td>
                      <td>{r.confidence === "low" && <span className="badge text-bg-warning text-dark" title="Direction or amount is a guess — check it">!</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mt-3">
            <span className="small text-muted">
              {selected.length} selected · Money in {fmt(inTotal)} · Money out {fmt(outTotal)}
            </span>
            <span className="d-flex gap-2">
              <button type="button" className="btn btn-outline-secondary" onClick={() => { setRows([]); setColumns([]); setFileName(""); }}>Choose a different file</button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={selected.length === 0 || selected.some((r) => !r.date || r.amount <= 0 || !r.account)}
                onClick={() => {
                  // Learn from what the user just confirmed: the account
                  // each payee was posted to becomes (or strengthens) a
                  // learned rule for the next import.
                  onLearned?.(
                    learnRulesFromHistory(
                      selected.map((r) => ({
                        description: r.description,
                        account: r.account,
                        category: r.suggestion?.category ?? "",
                      }))
                    )
                  );
                  onStatement?.({
                    name: fileName,
                    lines: selected.map((r) => ({
                      date: r.date,
                      description: r.description.trim(),
                      amount: round2(r.txnKind === "income" ? r.amount : -r.amount),
                    })),
                  });
                  onImport(selected.map((r) => ({ date: r.date, description: r.description.trim(), amount: round2(r.amount), kind: r.txnKind, account: r.account, source: `Bank statement import — ${fileName}` })));
                  onClose();
                }}
              >
                Import {selected.length} transaction{selected.length === 1 ? "" : "s"}
              </button>
            </span>
          </div>
          {selected.some((r) => !r.date || r.amount <= 0 || !r.account) && (
            <small className="text-danger d-block mt-1">Every selected row needs a date, an amount over $0, and an account.</small>
          )}
        </>
      )}
    </Modal>
  );
}

/* ---------- guided payroll run: Period → Review & adjust → Preview & approve ---------- */

function PayrollRunModal({
  employees,
  payRuns,
  today,
  guestBlocked,
  onClose,
  onApprove,
}: {
  employees: Employee[];
  payRuns: PayRun[];
  today: string;
  guestBlocked: boolean;
  onClose: () => void;
  onApprove: (stubs: PayStub[], period: string, date: string) => void;
}) {
  // One stub per employee id — duplicate employee records must not
  // create duplicate stubs double-withholding against the caps.
  const uniqueEmployees = useMemo(
    () => [...new Map(employees.map((e) => [e.id, e])).values()],
    [employees]
  );
  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [period, setPeriod] = useState(() => new Date().toLocaleDateString("en-CA", { month: "long", year: "numeric" }));
  const [payDate, setPayDate] = useState(today);
  const [included, setIncluded] = useState<string[]>(() => uniqueEmployees.map((e) => e.id));
  const [adj, setAdj] = useState<Record<string, { hours: number; bonus: number }>>(() =>
    Object.fromEntries(uniqueEmployees.map((e) => [e.id, { hours: e.hours, bonus: 0 }]))
  );
  const setOne = (id: string, patch: Partial<{ hours: number; bonus: number }>) =>
    setAdj((a) => ({ ...a, [id]: { ...a[id], ...patch } }));

  const chosen = uniqueEmployees.filter((e) => included.includes(e.id));
  const stubs = useMemo(
    () =>
      chosen.map((e) =>
        stubForAdjusted(
          e,
          { hours: adj[e.id]?.hours ?? e.hours, bonus: adj[e.id]?.bonus ?? 0 },
          // YTD caps: opening YTD + Approved/Paid runs this year.
          ytdForEmployee(e, payRuns, payDate || today)
        )
      ),
    [chosen, adj, payRuns, payDate, today]
  );
  const totals = useMemo(() => payRunTotals(stubs), [stubs]);
  const due = remittanceDueDate(payDate || today);
  const hasCpp2 = stubs.some((s) => (s.cpp2 ?? 0) > 0);

  return (
    <Modal title="Guided pay run" onClose={onClose} wide>
      <div data-testid="payroll-run-wizard">
        <Stepper steps={["Period", "Review & adjust", "Preview & approve"]} current={step} />
        {guestBlocked && (
          <div className="alert alert-warning">
            You are in guest mode — you can preview this run as an estimate, but saving it needs a signed-in
            account. Sign in to save pay runs to your books.
          </div>
        )}
        {step === 0 && (
          <>
            <p className="text-muted small">Step 1 — pick the pay period, the pay date, and who is in this run.</p>
            <div className="row g-2 mb-3">
              <div className="col-md-6">
                <label className="form-label small" htmlFor="pr-period">Pay period</label>
                <input id="pr-period" className="form-control" value={period} onChange={(e) => setPeriod(e.target.value)} />
              </div>
              <div className="col-md-6">
                <label className="form-label small" htmlFor="pr-date">Pay date</label>
                <input id="pr-date" type="date" className="form-control" value={payDate} onChange={(e) => setPayDate(e.target.value)} />
              </div>
            </div>
            <div className="list-group">
              {uniqueEmployees.map((e) => (
                <label key={e.id} className="list-group-item d-flex justify-content-between align-items-center">
                  <span>
                    <input
                      type="checkbox"
                      className="form-check-input me-2"
                      checked={included.includes(e.id)}
                      onChange={(ev) =>
                        setIncluded((ids) => (ev.target.checked ? [...ids, e.id] : ids.filter((x) => x !== e.id)))
                      }
                    />
                    {e.name} <span className="text-muted small">· {e.role} · {e.type === "salary" ? `Salary ${fmt(e.salary)}/period (${e.payPeriodsPerYear ?? 12}/yr)` : e.type === "hourly" ? `Hourly ${fmt(e.hourlyRate)} × ${e.hours}h` : `Contractor ${fmt(e.salary)}`}</span>
                  </span>
                  <span className="text-muted small">{fmt(grossFor(e))}</span>
                </label>
              ))}
            </div>
            <div className="d-flex justify-content-end gap-2 mt-3">
              <button type="button" className="btn btn-outline-secondary" onClick={onClose}>Cancel</button>
              <button type="button" className="btn btn-primary" disabled={chosen.length === 0} onClick={() => setStep(1)}>
                Next — review pay →
              </button>
            </div>
            {chosen.length === 0 && <small className="text-danger d-block mt-1">Pick at least one employee.</small>}
          </>
        )}
        {step === 1 && (
          <>
            <p className="text-muted small">
              Step 2 — adjust hours (hourly staff) or add a bonus for this run only. Deductions update live below.
            </p>
            <div className="table-responsive">
              <table className="table table-sm align-middle t-fit t-payadjust">
                <thead>
                  <tr>
                    <th>Employee</th>
                    <th>Hours</th>
                    <th>Bonus</th>
                    <th className="text-end">Gross</th>
                    <th className="text-end col-phone-hide">CPP</th>
                    <th className="text-end col-phone-hide">EI</th>
                    <th className="text-end col-phone-hide">Tax</th>
                    <th className="text-end">Net</th>
                  </tr>
                </thead>
                <tbody>
                  {chosen.map((e, i) => {
                    const s = stubs[i];
                    return (
                      <tr key={e.id}>
                        <td>
                          {e.name}
                          <small className="text-muted d-block">{e.type === "salary" ? "Salary" : e.type === "hourly" ? "Hourly" : "Contractor"}</small>
                        </td>
                        <td>
                          {e.type === "hourly" ? (
                            <input
                              type="number"
                              min="0"
                              step="0.5"
                              className="form-control form-control-sm"
                              style={{ maxWidth: 90 }}
                              value={adj[e.id]?.hours ?? e.hours}
                              onChange={(ev) => setOne(e.id, { hours: parseFloat(ev.target.value) || 0 })}
                              aria-label={`Hours for ${e.name}`}
                            />
                          ) : (
                            <span className="text-muted small">—</span>
                          )}
                        </td>
                        <td>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            className="form-control form-control-sm"
                            style={{ maxWidth: 110 }}
                            value={adj[e.id]?.bonus ?? 0}
                            onChange={(ev) => setOne(e.id, { bonus: parseFloat(ev.target.value) || 0 })}
                            aria-label={`Bonus for ${e.name}`}
                          />
                        </td>
                        <td className="text-end">{fmt(s.gross)}</td>
                        <td className="text-end col-phone-hide">{fmt(s.cpp + (s.cpp2 ?? 0))}</td>
                        <td className="text-end col-phone-hide">{fmt(s.ei)}</td>
                        <td className="text-end col-phone-hide">{fmt(round2(s.fedTax + s.provTax))}</td>
                        <td className="text-end fw-bold">
                          {fmt(s.net)}
                          <small className="text-muted d-block d-lg-none fw-normal">
                            CPP {fmt(s.cpp + (s.cpp2 ?? 0))} · EI {fmt(s.ei)} · Tax {fmt(round2(s.fedTax + s.provTax))}
                          </small>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="d-flex justify-content-between mt-3">
              <button type="button" className="btn btn-outline-secondary" onClick={() => setStep(0)}>← Back</button>
              <button type="button" className="btn btn-primary" onClick={() => setStep(2)}>
                Next — preview →
              </button>
            </div>
          </>
        )}
        {step === 2 && (
          <>
            <p className="text-muted small">Step 3 — check the gross-to-net preview and the remittance, then approve.</p>
            <div className="table-responsive">
              <table className="table table-sm mb-3 t-fit t-payreview">
                <thead>
                  <tr>
                    <th>Employee</th>
                    <th className="text-end">Gross</th>
                    <th className="text-end col-phone-hide">CPP</th>
                    {hasCpp2 && <th className="text-end col-phone-hide">CPP2</th>}
                    <th className="text-end col-phone-hide">EI</th>
                    <th className="text-end col-phone-hide">Fed tax</th>
                    <th className="text-end col-phone-hide">ON tax</th>
                    <th className="text-end">Net</th>
                  </tr>
                </thead>
                <tbody>
                  {stubs.map((s) => (
                    <tr key={s.employeeId}>
                      <td>{s.name}</td>
                      <td className="text-end">{fmt(s.gross)}</td>
                      <td className="text-end col-phone-hide">{fmt(s.cpp)}</td>
                      {hasCpp2 && <td className="text-end col-phone-hide">{fmt(s.cpp2 ?? 0)}</td>}
                      <td className="text-end col-phone-hide">{fmt(s.ei)}</td>
                      <td className="text-end col-phone-hide">{fmt(s.fedTax)}</td>
                      <td className="text-end col-phone-hide">{fmt(s.provTax)}</td>
                      <td className="text-end fw-bold">
                        {fmt(s.net)}
                        <small className="text-muted d-block d-lg-none fw-normal">
                          CPP {fmt(s.cpp + (s.cpp2 ?? 0))} · EI {fmt(s.ei)} · Tax {fmt(round2(s.fedTax + s.provTax))}
                        </small>
                      </td>
                    </tr>
                  ))}
                  <tr className="fw-bold border-top">
                    <td>Total</td>
                    <td className="text-end">{fmt(totals.gross)}</td>
                    <td className="text-end col-phone-hide">{fmt(round2(totals.cpp - stubs.reduce((t, s) => t + (s.cpp2 ?? 0), 0)))}</td>
                    {hasCpp2 && <td className="text-end col-phone-hide">{fmt(stubs.reduce((t, s) => t + (s.cpp2 ?? 0), 0))}</td>}
                    <td className="text-end col-phone-hide">{fmt(totals.ei)}</td>
                    <td className="text-end col-phone-hide">{fmt(totals.fedTax)}</td>
                    <td className="text-end col-phone-hide">{fmt(totals.provTax)}</td>
                    <td className="text-end">{fmt(totals.net)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div className="card mb-3">
              <div className="card-body py-2">
                <h3 className="h6 mb-1">Remittance summary — what is owed to CRA</h3>
                <dl className="row mb-0 small">
                  <dt className="col-7">Employee CPP + CPP2</dt>
                  <dd className="col-5 text-end">{fmt(totals.cpp)}</dd>
                  <dt className="col-7">Employer CPP + CPP2 (matched)</dt>
                  <dd className="col-5 text-end">{fmt(totals.employerCpp)}</dd>
                  <dt className="col-7">Employee EI</dt>
                  <dd className="col-5 text-end">{fmt(totals.ei)}</dd>
                  <dt className="col-7">Employer EI (1.4×)</dt>
                  <dd className="col-5 text-end">{fmt(totals.employerEi)}</dd>
                  <dt className="col-7">Income tax (federal + Ontario)</dt>
                  <dd className="col-5 text-end">{fmt(round2(totals.fedTax + totals.provTax))}</dd>
                  <dt className="col-7 fw-bold">Total to remit</dt>
                  <dd className="col-5 text-end fw-bold">{fmt(totals.totalRemittance)}</dd>
                  <dt className="col-7">Due</dt>
                  <dd className="col-5 text-end">{due} (15th of the month after the pay date)</dd>
                </dl>
              </div>
            </div>
            <p className="text-muted small">
              Rates: 2026 CRA payroll tables (T4032-ON) structure — CPP 5.95% + CPP2 4%, EI 1.63% (year-to-date
              capped), basic-personal/CPP-base/EI credits, Ontario surtax and Health Premium included. Estimates
              only: the PDOC calculator is more accurate for high earners and one-off bonuses. Confirm against
              CRA tables before remitting.
              Approving saves the run as Approved; mark it Paid to post it to the ledger and generate pay stubs.
            </p>
            <div className="d-flex justify-content-between">
              <button type="button" className="btn btn-outline-secondary" onClick={() => setStep(1)}>← Back</button>
              <button
                type="button"
                className="btn btn-success"
                disabled={guestBlocked || chosen.length === 0 || !period.trim() || !payDate}
                onClick={() => onApprove(stubs, period.trim(), payDate)}
              >
                Approve run — {fmt(totals.net)} net
              </button>
            </div>
            {guestBlocked && <small className="text-muted d-block mt-1">Sign in to save this pay run to your account.</small>}
          </>
        )}
      </div>
    </Modal>
  );
}

/* ---------- bulk import: Excel / CSV / PDF / Word ---------- */

type ReviewCand = CandidateRecord & { payDir: "in" | "out"; payAccount: string };

function ImportRecordsModal({
  defaultKind,
  existingInvoices,
  existingBills,
  incomeAccounts,
  expenseAccounts,
  province,
  onImport,
  onClose,
}: {
  defaultKind: CandidateKind;
  existingInvoices: { party: string; number: string; total: number; label: string }[];
  existingBills: { party: string; number: string; total: number; label: string }[];
  incomeAccounts: string[];
  expenseAccounts: string[];
  /** Business province — the review recalculates sales tax at its default rate. */
  province?: string;
  onImport: (cands: ReviewCand[], source: string) => void;
  onClose: () => void;
}) {
  const [fileName, setFileName] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [step, setStep] = useState<"pick" | "map" | "review">("pick");
  const [headers, setHeaders] = useState<string[]>([]);
  const [gridRows, setGridRows] = useState<unknown[][]>([]);
  const [columns, setColumns] = useState<ImportColumn[]>([]);
  const [kind, setKind] = useState<CandidateKind>(defaultKind);
  const [cands, setCands] = useState<ReviewCand[]>([]);

  const toReview = (list: CandidateRecord[]): ReviewCand[] =>
    list.map((c) => ({ ...c, payDir: "out", payAccount: expenseAccounts[0] ?? "" }));

  const existing = [
    ...existingInvoices.map((e) => ({ ...e, kind: "invoice" as CandidateKind })),
    ...existingBills.map((e) => ({ ...e, kind: "bill" as CandidateKind })),
  ];

  const handleFile = async (file: File) => {
    setError("");
    setFileName(file.name);
    const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
    setBusy(`Reading ${file.name}…`);
    try {
      if (ext === "xlsx" || ext === "xls" || ext === "csv") {
        const data = await parseSpreadsheetFile(file);
        setHeaders(data.headers);
        setGridRows(data.rows);
        setColumns(detectColumns(data.headers));
        setStep("map");
      } else if (ext === "pdf") {
        const text = await parsePdfFile(file);
        setCands(toReview(flagDuplicates(documentTextToCandidates(text), existing)));
        setStep("review");
      } else if (ext === "docx") {
        const { text, tables } = await parseDocxFile(file);
        const table = tables.find((t) => t.length >= 2);
        if (table) {
          const [h, ...rows] = table;
          setHeaders(h.map((x, i) => x || `Column ${i + 1}`));
          setGridRows(rows);
          setColumns(detectColumns(h));
          setStep("map");
        } else {
          setCands(toReview(flagDuplicates(documentTextToCandidates(text), existing)));
          setStep("review");
        }
      } else {
        setError("That file type isn't supported — choose .xlsx, .csv, .pdf or .docx.");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read that file.");
    } finally {
      setBusy("");
    }
  };

  const buildCandidates = (cols: ImportColumn[], k: CandidateKind) => {
    setCands(toReview(flagDuplicates(gridToCandidates(headers, gridRows, cols, k), existing)));
    setStep("review");
  };

  const setCand = (i: number, patch: Partial<ReviewCand>) =>
    setCands((cs) => cs.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  const setRole = (idx: number, role: ColumnRole) =>
    setColumns((cs) => cs.map((c) => (c.index === idx ? { ...c, role } : c.role === role ? { ...c, role: "ignore" as const } : c)));

  const selected = cands.filter((c) => c.selected);
  const badSelected = selected.filter((c) => !c.party || !c.date || c.total <= 0 || (c.kind === "payment" && !c.payAccount));

  return (
    <Modal title="Import records" onClose={onClose} wide>
      {step === "pick" && (
        <>
          <p className="text-muted">
            Import bills, invoices or payments from a spreadsheet (.xlsx, .csv), a PDF, or a Word document (.docx).
            Everything is parsed in your browser — review every row below before anything is saved.
            Separate GST/PST/QST columns (or per-tax lines in a document) keep their exact split and post to
            each tax&apos;s own account; a file with only one combined tax figure is kept unsplit (exact from
            document) in the legacy account — no split is guessed.
          </p>
          <label className="btn btn-primary">
            Choose file
            <input
              type="file"
              accept=".xlsx,.xls,.csv,.pdf,.docx"
              className="d-none"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleFile(f);
                e.target.value = "";
              }}
            />
          </label>
          {busy && <div className="alert alert-info mt-3 mb-0">{busy}</div>}
          {error && <div className="alert alert-danger mt-3 mb-0">{error}</div>}
        </>
      )}

      {step === "map" && (
        <>
          <p className="text-muted small">
            From <strong>{fileName}</strong> · {gridRows.length} rows. Check the column mapping — change anything the app guessed wrong.
          </p>
          <div className="mb-3">
            <label className="form-label">Import these rows as</label>
            <select className="form-select" value={kind} onChange={(e) => setKind(e.target.value as CandidateKind)}>
              <option value="bill">Bills</option>
              <option value="invoice">Invoices</option>
              <option value="payment">Payments</option>
            </select>
          </div>
          <div className="row g-2">
            {columns.map((c) => (
              <div className="col-6 col-md-4" key={c.index}>
                <label className="form-label small mb-0">{c.header}</label>
                <select className="form-select form-select-sm" value={c.role} onChange={(e) => setRole(c.index, e.target.value as ColumnRole)}>
                  <option value="party">Vendor / customer</option>
                  <option value="date">Date</option>
                  <option value="number">Invoice / bill number</option>
                  <option value="description">Description</option>
                  <option value="subtotal">Subtotal</option>
                  <option value="gst">GST amount</option>
                  <option value="hst">HST amount</option>
                  <option value="pst">PST amount</option>
                  <option value="rst">RST amount</option>
                  <option value="qst">QST amount</option>
                  <option value="tax">Sales tax (combined — unsplit)</option>
                  <option value="total">Total</option>
                  <option value="status">Status</option>
                  <option value="kind">Type (bill/invoice/payment)</option>
                  <option value="ignore">Ignore</option>
                </select>
              </div>
            ))}
          </div>
          <div className="d-flex gap-2 justify-content-end mt-3">
            <button type="button" className="btn btn-outline-secondary" onClick={() => setStep("pick")}>Choose a different file</button>
            <button type="button" className="btn btn-primary" onClick={() => buildCandidates(columns, kind)}>Review rows →</button>
          </div>
        </>
      )}

      {step === "review" && (
        <>
          <p className="text-muted small">
            From <strong>{fileName}</strong> · {cands.length} row{cands.length === 1 ? "" : "s"} parsed.
            Edit any field inline, tick only the rows to import, then confirm. Nothing is saved until you confirm.
            Imported records stay editable afterwards, exactly like manual ones.
          </p>
          <div className="table-responsive" style={{ maxHeight: 440, overflowY: "auto" }}>
            <table className="table table-sm align-middle t-fit t-recimport">
              <thead>
                <tr>
                  <th className="c-check">
                    <input type="checkbox" checked={cands.length > 0 && cands.every((c) => c.selected)} onChange={(e) => setCands((cs) => cs.map((c) => ({ ...c, selected: e.target.checked })))} aria-label="Select all" />
                  </th>
                  <th>Type</th>
                  <th>Vendor / customer</th>
                  <th className="col-phone-hide">Date</th>
                  <th className="col-phone-hide">Number</th>
                  <th className="col-phone-hide">Description</th>
                  <th className="text-end col-phone-hide">Subtotal</th>
                  <th className="text-end">Tax (will save)</th>
                  <th className="text-end">Total — will save</th>
                  <th>Flags</th>
                </tr>
              </thead>
              <tbody>
                {cands.map((c, i) => {
                  const sub = c.kind === "payment" ? 0 : c.subtotal;
                  // The tax column is what saves (editable): a
                  // zero-rated row keeps $0 instead of being forced
                  // to the province rate.
                  const taxMode = taxModeById(defaultTaxModeId(province));
                  const hstCalc = safeAmount(c.hst);
                  const totalCalc = c.kind === "payment" ? c.total : round2(sub + hstCalc);
                  return (
                    <tr key={i} className={c.selected ? "" : "opacity-50"}>
                      <td>
                        <input type="checkbox" checked={c.selected} onChange={(e) => setCand(i, { selected: e.target.checked })} aria-label={`Import this record: ${c.description}`} />
                      </td>
                      <td>
                        <select className="form-select form-select-sm" value={c.kind} onChange={(e) => setCand(i, { kind: e.target.value as CandidateKind })}>
                          <option value="bill">Bill</option>
                          <option value="invoice">Invoice</option>
                          <option value="payment">Payment</option>
                        </select>
                      </td>
                      <td>
                        <input className="form-control form-control-sm" value={c.party} onChange={(e) => setCand(i, { party: e.target.value })} />
                        <small className="text-muted d-block d-lg-none">
                          {[dateLabel(c.date), c.number, c.description, c.kind === "payment" ? "" : `Subtotal ${fmt(sub)}`, c.kind !== "payment" && isSplitComponents(c.taxComponents) ? componentsLabel(c.taxComponents, fmt) : ""].filter(Boolean).join(" · ")}
                        </small>
                      </td>
                      <td className="col-phone-hide"><input type="date" className="form-control form-control-sm" value={c.date} onChange={(e) => setCand(i, { date: e.target.value })} /></td>
                      <td className="col-phone-hide"><input className="form-control form-control-sm" value={c.number} onChange={(e) => setCand(i, { number: e.target.value })} /></td>
                      <td className="col-phone-hide"><input className="form-control form-control-sm" value={c.description} onChange={(e) => setCand(i, { description: e.target.value })} /></td>
                      <td className="col-phone-hide">
                        {c.kind === "payment" ? (
                          <span className="text-muted">—</span>
                        ) : (
                          <input type="number" min="0" step="0.01" className="form-control form-control-sm text-end" value={c.subtotal} onChange={(e) => setCand(i, { subtotal: parseFloat(e.target.value) || 0 })} />
                        )}
                      </td>
                      <td>
                        {c.kind === "payment" ? (
                          <span className="text-muted">—</span>
                        ) : isSplitComponents(c.taxComponents) ? (
                          <div className="d-flex flex-column gap-1 tax-split-inputs">
                            {c.taxComponents!.map((tc, j) => (
                              <label key={tc.code} className="d-flex align-items-center gap-1 mb-0">
                                <small className="text-muted" style={{ minWidth: 34 }}>{tc.label}</small>
                                <input
                                  type="number"
                                  min="0"
                                  step="0.01"
                                  className="form-control form-control-sm text-end"
                                  aria-label={`${tc.label} amount for ${c.description}`}
                                  value={tc.amount}
                                  onChange={(e) => {
                                    const next = c.taxComponents!.map((x, k) =>
                                      k === j ? { ...x, amount: round2(parseFloat(e.target.value) || 0) } : x
                                    );
                                    setCand(i, { taxComponents: next, hst: componentsTotal(next) });
                                  }}
                                />
                              </label>
                            ))}
                            <small className="text-muted text-end">Total tax {fmt(hstCalc)}</small>
                          </div>
                        ) : (
                          <input type="number" min="0" step="0.01" className="form-control form-control-sm text-end" aria-label={`Combined tax amount for ${c.description}`} value={c.hst} onChange={(e) => { const v = round2(parseFloat(e.target.value) || 0); setCand(i, { hst: v, taxComponents: unsplitComponent(v) }); }} />
                        )}
                      </td>
                      <td>
                        {c.kind === "payment" ? (
                          <input type="number" min="0" step="0.01" className="form-control form-control-sm text-end" value={c.total} onChange={(e) => setCand(i, { total: parseFloat(e.target.value) || 0 })} />
                        ) : (
                          <strong>{fmt(totalCalc)}</strong>
                        )}
                      </td>
                      <td>
                        <div className="d-flex flex-column gap-1">
                          {c.flags.map((f, j) => (
                            <span key={j} className={`badge ${/duplicate/i.test(f) ? "text-bg-danger" : "text-bg-warning text-dark"}`}>{f}</span>
                          ))}
                          {c.kind !== "payment" && c.hst === 0 && sub > 0 && (
                            <span className="badge text-bg-warning text-dark" title="No tax will be saved for this row. Type the tax amount if tax was charged.">No tax — zero-rated?</span>
                          )}
                          {c.kind !== "payment" && isSplitComponents(c.taxComponents) && (
                            <span className="badge text-bg-info" title={`Separate per-tax amounts from the source (${componentsLabel(c.taxComponents, fmt)}) — each posts to its own tax account. PST/RST on a bill stays in the expense cost; QST is an ITR.`}>Exact split: {taxComponentsShortLabel(c.taxComponents)}</span>
                          )}
                          {c.kind !== "payment" && !isSplitComponents(c.taxComponents) && c.hst > 0 && Math.abs(c.hst - round2(sub * taxMode.totalRate)) > 0.02 && (
                            <span className="badge text-bg-warning text-dark" title={`The tax on file is kept exactly as shown, not recalculated at ${taxMode.label}.`}>Tax on file {fmt(c.hst)} ≠ {taxMode.label} — kept exact unsplit</span>
                          )}
                          {c.kind !== "payment" && Math.abs(c.total - totalCalc) > 0.02 && (
                            <span className="badge text-bg-warning text-dark">File total {fmt(c.total)} ≠ will save {fmt(totalCalc)}</span>
                          )}
                          {c.kind === "payment" && (
                            <span className="d-flex gap-1">
                              <select className="form-select form-select-sm" value={c.payDir} onChange={(e) => setCand(i, { payDir: e.target.value as "in" | "out" })}>
                                <option value="out">Money out</option>
                                <option value="in">Money in</option>
                              </select>
                              <select className="form-select form-select-sm" value={c.payAccount} onChange={(e) => setCand(i, { payAccount: e.target.value })}>
                                {(c.payDir === "in" ? incomeAccounts : expenseAccounts).map((a) => (
                                  <option key={a} value={a}>{a}</option>
                                ))}
                              </select>
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mt-3">
            <span className="small text-muted">
              {selected.length} selected · Tax saves exactly as shown in the Tax column — per-tax amounts where the source split them, one unsplit amount where it didn&apos;t (edit if the file was wrong; $0 stays zero-rated) — the “Total — will save” column is what lands in the books.
            </span>
            <span className="d-flex gap-2">
              {headers.length > 0 && <button type="button" className="btn btn-outline-secondary" onClick={() => setStep("map")}>← Back to mapping</button>}
              <button
                type="button"
                className="btn btn-primary"
                disabled={selected.length === 0 || badSelected.length > 0}
                onClick={() => {
                  onImport(selected, `Imported from ${fileName}`);
                  onClose();
                }}
              >
                Import {selected.length} record{selected.length === 1 ? "" : "s"}
              </button>
            </span>
          </div>
          {badSelected.length > 0 && (
            <small className="text-danger d-block mt-1">Selected rows need a vendor/customer, a date, and an amount over $0 (payments also need an account). Fix them or untick them.</small>
          )}
        </>
      )}
    </Modal>
  );
}

function F({ label, error, children }: { label: string; error?: string; children: ReactNode }) {
  const autoId = useId();
  // Associate the label with its control: when the child is a single
  // input/select/textarea without an id, give it one and point the
  // label at it (screen readers + tap-to-focus). Composite children
  // (input groups, custom pickers) keep their own aria-labels.
  let control = children;
  let htmlFor: string | undefined;
  if (isValidElement(children) && typeof children.type === "string" && ["input", "select", "textarea"].includes(children.type)) {
    const child = children as ReactElement<{ id?: string }>;
    htmlFor = child.props.id ?? autoId;
    if (!child.props.id) control = cloneElement(child, { id: autoId });
  }
  return (
    <div className="mb-3">
      <label className="form-label" htmlFor={htmlFor}>{label}</label>
      {control}
      {error && <div className="invalid-feedback d-block">{error}</div>}
    </div>
  );
}

function FormActions({ onClose, saveLabel }: { onClose: () => void; saveLabel: string }) {
  return (
    <div className="d-flex gap-2 justify-content-end mt-2">
      <button type="button" className="btn btn-outline-secondary" onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className="btn btn-primary">
        {saveLabel}
      </button>
    </div>
  );
}

function CustomerForm({ initial, onSave, onClose }: { initial?: Customer; onSave: (c: Customer) => void; onClose: () => void }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [email, setEmail] = useState(initial?.email ?? "");
  const [phone, setPhone] = useState(initial?.phone ?? "");
  const [address, setAddress] = useState(initial?.address ?? "");
  const [province, setProvince] = useState(initial?.province ?? "");
  const [err, setErr] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setErr("Name is required.");
      return;
    }
    onSave({ id: initial?.id ?? uid("c"), name: name.trim(), email: email.trim(), phone: phone.trim(), address: address.trim(), province: province || undefined });
  };
  return (
    <form onSubmit={submit} onChange={() => { if (err) setErr(""); }}>
      <F label="Customer name *" error={err}>
        <input className={`form-control ${err ? "is-invalid" : ""}`} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      </F>
      <F label="Email">
        <input type="email" className="form-control" value={email} onChange={(e) => setEmail(e.target.value)} />
      </F>
      <F label="Phone">
        <input className="form-control" value={phone} onChange={(e) => setPhone(e.target.value)} />
      </F>
      <F label="Address">
        <input className="form-control" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="e.g. 123 Main St, Vancouver, BC V6B 1A1" />
      </F>
      <F label="Province (place of supply)">
        <select className="form-select" value={province} onChange={(e) => setProvince(e.target.value)} aria-label="Customer province (place of supply)">
          <option value="">Not set — read from address, else your province</option>
          {PROVINCES.filter((p) => p !== "Federal (Canada)").map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <small className="text-muted">
          New invoices for this customer default to this province&apos;s sales tax
          {province ? ` (${taxModeById(defaultTaxModeId(province)).label})` : ""}. You can still change the tax on each invoice.
        </small>
      </F>
      <FormActions onClose={onClose} saveLabel={initial ? "Save changes" : "Add customer"} />
    </form>
  );
}

function VendorForm({ initial, expenseAccounts, onSave, onClose }: { initial?: Vendor; /** Expense accounts to offer as the vendor's default — bills and receipts from this vendor prefill it. */ expenseAccounts: string[]; onSave: (v: Vendor) => void; onClose: () => void }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [email, setEmail] = useState(initial?.email ?? "");
  const [phone, setPhone] = useState(initial?.phone ?? "");
  const [category, setCategory] = useState(initial?.category ?? "");
  const [defaultAccount, setDefaultAccount] = useState(initial?.defaultAccount ?? "");
  const [err, setErr] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setErr("Name is required.");
      return;
    }
    onSave({ id: initial?.id ?? uid("v"), name: name.trim(), email: email.trim(), phone: phone.trim(), category: category.trim(), defaultAccount: defaultAccount || undefined });
  };
  return (
    <form onSubmit={submit} onChange={() => { if (err) setErr(""); }}>
      <F label="Vendor name *" error={err}>
        <input className={`form-control ${err ? "is-invalid" : ""}`} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      </F>
      <F label="Category">
        <input className="form-control" value={category} onChange={(e) => setCategory(e.target.value)} placeholder="e.g. Software, Telecom, Office supplies" />
      </F>
      <F label="Default expense account">
        <select className="form-select" value={defaultAccount} onChange={(e) => setDefaultAccount(e.target.value)}>
          <option value="">— No default —</option>
          {expenseAccounts.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <small className="text-muted">Bills and receipts from this vendor prefill this account, and imported statement lines naming this vendor are categorised here.</small>
      </F>
      <F label="Email">
        <input type="email" className="form-control" value={email} onChange={(e) => setEmail(e.target.value)} />
      </F>
      <F label="Phone">
        <input className="form-control" value={phone} onChange={(e) => setPhone(e.target.value)} />
      </F>
      <FormActions onClose={onClose} saveLabel={initial ? "Save changes" : "Add vendor"} />
    </form>
  );
}

function ProductForm({ initial, province, onSave, onClose }: { initial?: Product; /** Business province — the tax label follows it. */ province?: string; onSave: (p: Product) => void; onClose: () => void }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [price, setPrice] = useState(initial ? String(initial.price) : "");
  const [taxable, setTaxable] = useState(initial?.taxable ?? true);
  const [err, setErr] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setErr("Name is required.");
      return;
    }
    const p = parseFloat(price);
    if (isNaN(p) || p < 0) {
      setErr("Enter a valid price of $0 or more.");
      return;
    }
    onSave({ id: initial?.id ?? uid("p"), name: name.trim(), description: description.trim(), price: round2(p), taxable });
  };
  return (
    <form onSubmit={submit} onChange={() => { if (err) setErr(""); }}>
      <F label="Product / service name *" error={err}>
        <input className={`form-control ${err ? "is-invalid" : ""}`} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      </F>
      <F label="Description">
        <input className="form-control" value={description} onChange={(e) => setDescription(e.target.value)} />
      </F>
      <F label="Price (CAD)">
        <input type="number" min="0" step="0.01" className="form-control" value={price} onChange={(e) => setPrice(e.target.value)} />
      </F>
      <div className="form-check mb-3">
        <input type="checkbox" className="form-check-input" id="prod-taxable" checked={taxable} onChange={(e) => setTaxable(e.target.checked)} />
        <label className="form-check-label" htmlFor="prod-taxable">
          Sales tax applies ({taxModeById(defaultTaxModeId(province)).label})
        </label>
      </div>
      <FormActions onClose={onClose} saveLabel={initial ? "Save changes" : "Add product / service"} />
    </form>
  );
}

function AccountForm({ initial, onSave, onClose }: { initial?: Account; onSave: (a: Account) => void; onClose: () => void }) {
  const [code, setCode] = useState(initial?.code ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [type, setType] = useState<Account["type"]>(initial?.type ?? "Expense");
  const [err, setErr] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!code.trim() || !name.trim()) {
      setErr("Code and name are both required.");
      return;
    }
    onSave({ id: initial?.id ?? uid("a"), code: code.trim(), name: name.trim(), type });
  };
  return (
    <form onSubmit={submit} onChange={() => { if (err) setErr(""); }}>
      <F label="Account code *" error={err}>
        <input className={`form-control ${err ? "is-invalid" : ""}`} value={code} onChange={(e) => setCode(e.target.value)} placeholder="e.g. 5500" autoFocus />
      </F>
      <F label="Account name *">
        <input className="form-control" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Marketing" />
      </F>
      <F label="Type">
        <select className="form-select" value={type} onChange={(e) => setType(e.target.value as Account["type"])}>
          <option>Asset</option>
          <option>Liability</option>
          <option>Equity</option>
          <option>Income</option>
          <option>Expense</option>
        </select>
      </F>
      <FormActions onClose={onClose} saveLabel={initial ? "Save changes" : "Add account"} />
    </form>
  );
}

/* ---------- financial planning: budget form ---------- */

function BudgetForm({
  accounts,
  today,
  onSave,
}: {
  accounts: Account[];
  today: string;
  onSave: (b: Omit<Budget, "id">) => void;
}) {
  const [accountCode, setAccountCode] = useState(accounts[0]?.code ?? "");
  const [period, setPeriod] = useState<"monthly" | "annual">("monthly");
  const [year, setYear] = useState("");
  const [month, setMonth] = useState("");
  const [amount, setAmount] = useState("");
  const [err, setErr] = useState("");
  const yearVal = year || (today ? today.slice(0, 4) : "");
  const monthVal = month === "" ? (today ? Number(today.slice(5, 7)) - 1 : 0) : Number(month);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const amt = parseFloat(amount);
    if (!accountCode) {
      setErr("Pick an account first.");
      return;
    }
    if (isNaN(amt) || amt <= 0) {
      setErr("Enter a budget amount greater than $0.");
      return;
    }
    const y = parseInt(yearVal, 10);
    if (isNaN(y) || y < 2000 || y > 2100) {
      setErr("Enter a year (e.g. 2026).");
      return;
    }
    onSave({ accountCode, period, year: y, month: period === "monthly" ? monthVal : undefined, amount: round2(amt) });
    setAmount("");
    setErr("");
  };
  return (
    <form onSubmit={submit} onChange={() => { if (err) setErr(""); }}>
      <div className="row g-2">
        <div className="col-md-6">
          <F label="Account">
            <select className="form-select" value={accountCode} onChange={(e) => setAccountCode(e.target.value)}>
              {accounts.map((a) => (
                <option key={a.id} value={a.code}>
                  {a.code} {a.name} ({a.type})
                </option>
              ))}
            </select>
          </F>
        </div>
        <div className="col-md-3">
          <F label="Period">
            <select className="form-select" value={period} onChange={(e) => setPeriod(e.target.value as "monthly" | "annual")}>
              <option value="monthly">Monthly</option>
              <option value="annual">Annual</option>
            </select>
          </F>
        </div>
        <div className="col-md-3">
          <F label="Year">
            <input className="form-control" inputMode="numeric" value={yearVal} onChange={(e) => setYear(e.target.value.replace(/\D/g, "").slice(0, 4))} />
          </F>
        </div>
        {period === "monthly" && (
          <div className="col-md-6">
            <F label="Month">
              <select className="form-select" value={monthVal} onChange={(e) => setMonth(e.target.value)}>
                {Array.from({ length: 12 }, (_, i) => (
                  <option key={i} value={i}>
                    {monthName(i)}
                  </option>
                ))}
              </select>
            </F>
          </div>
        )}
        <div className="col-md-6">
          <F label="Budget amount (CAD) *" error={err}>
            <input
              type="number"
              min="0"
              step="0.01"
              className={`form-control ${err ? "is-invalid" : ""}`}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="e.g. 5000"
            />
          </F>
        </div>
      </div>
      <button type="submit" className="btn btn-primary btn-sm">
        Save budget
      </button>
      <p className="text-muted small mt-2 mb-0">Saving a budget for an account and period that already has one replaces it.</p>
    </form>
  );
}

/* ---------- financial planning: what-if scenario form ---------- */

function ScenarioForm({ onSave }: { onSave: (s: Omit<Scenario, "id">) => void }) {
  const [name, setName] = useState("");
  const [rev, setRev] = useState("10");
  const [exp, setExp] = useState("-5");
  const [err, setErr] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const r = parseFloat(rev);
    const x = parseFloat(exp);
    if (!name.trim()) {
      setErr("Give the scenario a name.");
      return;
    }
    if (isNaN(r) || isNaN(x)) {
      setErr("Both shifts need a number (e.g. 10 or -5).");
      return;
    }
    onSave({ name: name.trim(), revenueChangePct: r, expenseChangePct: x });
    setName("");
    setErr("");
  };
  return (
    <form onSubmit={submit} className="row g-2 align-items-end">
      <div className="col-md-4">
        <F label="Scenario name *" error={err}>
          <input className={`form-control ${err ? "is-invalid" : ""}`} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Busy winter" />
        </F>
      </div>
      <div className="col-md-3">
        <F label="Revenue shift %">
          <input type="number" step="0.5" className="form-control" value={rev} onChange={(e) => setRev(e.target.value)} />
        </F>
      </div>
      <div className="col-md-3">
        <F label="Expense shift %">
          <input type="number" step="0.5" className="form-control" value={exp} onChange={(e) => setExp(e.target.value)} />
        </F>
      </div>
      <div className="col-md-2">
        <button type="submit" className="btn btn-primary btn-sm w-100">
          Save scenario
        </button>
      </div>
    </form>
  );
}

/* ---------- accounting depth: manual journal entry ---------- */

function JournalForm({
  accounts,
  today,
  onSave,
  onClose,
}: {
  accounts: Account[];
  today: string;
  onSave: (v: { date: string; description: string; lines: { account: string; debit: number; credit: number }[] }) => void;
  onClose: () => void;
}) {
  const label = (a: Account) => `${a.code} ${a.name}`;
  const [date, setDate] = useState(today);
  const [description, setDescription] = useState("");
  const [lines, setLines] = useState<{ account: string; debit: string; credit: string }[]>([
    { account: accounts[0] ? label(accounts[0]) : "", debit: "", credit: "" },
    { account: accounts[1] ? label(accounts[1]) : accounts[0] ? label(accounts[0]) : "", debit: "", credit: "" },
  ]);
  const [err, setErr] = useState("");
  const setLine = (i: number, patch: Partial<{ account: string; debit: string; credit: string }>) =>
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const totalDebit = round2(lines.reduce((s, l) => s + (parseFloat(l.debit) || 0), 0));
  const totalCredit = round2(lines.reduce((s, l) => s + (parseFloat(l.credit) || 0), 0));
  const balanced = totalDebit > 0 && totalDebit === totalCredit;
  const bothSides = lines.some((l) => (parseFloat(l.debit) || 0) > 0 && (parseFloat(l.credit) || 0) > 0);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!description.trim()) {
      setErr("Description is required.");
      return;
    }
    if (bothSides) {
      setErr("Each line is either a debit or a credit — not both.");
      return;
    }
    const parsed = lines
      .map((l) => ({ account: l.account, debit: round2(parseFloat(l.debit) || 0), credit: round2(parseFloat(l.credit) || 0) }))
      .filter((l) => l.account && (l.debit > 0 || l.credit > 0));
    if (parsed.length < 2) {
      setErr("A journal needs at least two lines with amounts.");
      return;
    }
    if (!balanced) {
      setErr("Debits must equal credits before a journal can save.");
      return;
    }
    onSave({ date: date || today, description: description.trim(), lines: parsed });
  };
  return (
    <form onSubmit={submit} onChange={() => { if (err) setErr(""); }}>
      <F label="Description *" error={err}>
        <input className={`form-control ${err ? "is-invalid" : ""}`} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="e.g. Year-end accrual" autoFocus />
      </F>
      <div className="row mb-2">
        <div className="col-md-6">
          <F label="Date">
            <input type="date" className="form-control" value={date} onChange={(e) => setDate(e.target.value)} />
          </F>
        </div>
        <div className="col-md-6 d-flex align-items-end gap-2">
          <span className="small">
            Debits <strong>{fmt(totalDebit)}</strong> · Credits <strong>{fmt(totalCredit)}</strong>{" "}
            <span className={balanced ? "text-success fw-bold" : "text-danger fw-bold"}>{balanced ? "✓ Balanced" : "— not balanced yet"}</span>
          </span>
        </div>
      </div>
      {lines.map((l, i) => (
        <div className="row g-2 mb-2" key={i}>
          <div className="col-md-6">
            <select className="form-select" value={l.account} onChange={(e) => setLine(i, { account: e.target.value })} aria-label={`Line ${i + 1} account`}>
              {accounts.map((a) => (
                <option key={a.id} value={label(a)}>
                  {label(a)} ({a.type})
                </option>
              ))}
            </select>
          </div>
          <div className="col-md-2">
            <input
              type="number"
              min="0"
              step="0.01"
              className="form-control"
              placeholder="Debit"
              value={l.debit}
              onChange={(e) => setLine(i, { debit: e.target.value, credit: e.target.value ? "" : l.credit })}
              aria-label={`Line ${i + 1} debit`}
            />
          </div>
          <div className="col-md-2">
            <input
              type="number"
              min="0"
              step="0.01"
              className="form-control"
              placeholder="Credit"
              value={l.credit}
              onChange={(e) => setLine(i, { credit: e.target.value, debit: e.target.value ? "" : l.debit })}
              aria-label={`Line ${i + 1} credit`}
            />
          </div>
          <div className="col-md-2">
            <button type="button" className="btn btn-outline-danger btn-sm" disabled={lines.length <= 2} onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>
              Remove
            </button>
          </div>
        </div>
      ))}
      <button
        type="button"
        className="btn btn-outline-primary btn-sm mb-3"
        onClick={() => setLines((ls) => [...ls, { account: accounts[0] ? label(accounts[0]) : "", debit: "", credit: "" }])}
      >
        + Add line
      </button>
      <FormActions onClose={onClose} saveLabel="Post journal entry" />
    </form>
  );
}

/* ---------- revenue recognition: schedule form ---------- */

function RevScheduleForm({
  invoices,
  incomeAccounts,
  revenueAccountFor,
  onSave,
  onClose,
}: {
  invoices: Invoice[];
  incomeAccounts: string[];
  revenueAccountFor: (inv: Invoice) => string;
  onSave: (v: {
    invoiceId: string;
    description: string;
    method: "monthly" | "milestone";
    startDate: string;
    months: number;
    milestones: { label: string; amount: number; date: string }[];
    revenueAccount: string;
  }) => void;
  onClose: () => void;
}) {
  const [invoiceId, setInvoiceId] = useState(invoices[0]?.id ?? "");
  const inv = invoices.find((i) => i.id === invoiceId);
  const [description, setDescription] = useState("");
  const [method, setMethod] = useState<"monthly" | "milestone">("monthly");
  const [startDate, setStartDate] = useState("");
  const [months, setMonths] = useState("12");
  const [milestones, setMilestones] = useState<{ label: string; amount: string; date: string }[]>([{ label: "", amount: "", date: "" }]);
  const [revenueAccount, setRevenueAccount] = useState("");
  const [err, setErr] = useState("");
  /* Keep the description and revenue account in step with the chosen
     invoice — render-time adjustment only when the invoice changes,
     so the user's own edits are never clobbered. */
  const [prevInvoiceId, setPrevInvoiceId] = useState<string | null>(null);
  if (invoiceId !== prevInvoiceId) {
    setPrevInvoiceId(invoiceId);
    if (inv) {
      setDescription(inv.lines[0]?.desc ?? "");
      setRevenueAccount(revenueAccountFor(inv));
    }
  }
  const milestoneTotal = round2(milestones.reduce((s, m) => s + (parseFloat(m.amount) || 0), 0));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!inv) {
      setErr("Pick an invoice first.");
      return;
    }
    if (!startDate) {
      setErr("Pick the date the contract period starts.");
      return;
    }
    if (!revenueAccount) {
      setErr("Pick the revenue account the invoice was posted to.");
      return;
    }
    if (method === "monthly") {
      const n = parseInt(months, 10);
      if (isNaN(n) || n < 2 || n > 60) {
        setErr("Monthly schedules run 2 to 60 months.");
        return;
      }
      onSave({ invoiceId: inv.id, description: description.trim() || inv.lines[0]?.desc || inv.number, method, startDate, months: n, milestones: [], revenueAccount });
      return;
    }
    const parsed = milestones.map((m) => ({ label: m.label.trim(), amount: round2(parseFloat(m.amount) || 0), date: m.date }));
    if (parsed.some((m) => !m.label || m.amount <= 0 || !m.date)) {
      setErr("Every milestone needs a label, an amount over $0, and a date.");
      return;
    }
    if (Math.abs(round2(parsed.reduce((s, m) => s + m.amount, 0)) - inv.subtotal) > 0.01) {
      setErr(`Milestones must add up to the invoice's revenue (${fmt(inv.subtotal)}) — they add up to ${fmt(milestoneTotal)}.`);
      return;
    }
    onSave({ invoiceId: inv.id, description: description.trim() || inv.lines[0]?.desc || inv.number, method, startDate, months: 0, milestones: parsed, revenueAccount });
  };
  if (invoices.length === 0) {
    return (
      <div>
        <p className="text-muted">Every invoice already has an active recognition schedule — or there are no invoices yet. Add an invoice first.</p>
        <FormActions onClose={onClose} saveLabel="Done" />
      </div>
    );
  }
  return (
    <form onSubmit={submit} onChange={() => { if (err) setErr(""); }}>
      <F label="Invoice *" error={err}>
        <select className="form-select" value={invoiceId} onChange={(e) => setInvoiceId(e.target.value)}>
          {invoices.map((i) => (
            <option key={i.id} value={i.id}>
              {i.number} — {fmt(i.subtotal)} revenue · {dateLabel(i.date)}
            </option>
          ))}
        </select>
      </F>
      {inv && (
        <p className="text-muted small">
          Revenue on this invoice: <strong>{fmt(inv.subtotal)}</strong> (sales tax {fmt(inv.hst)} is not revenue — it stays
          in the sales-tax payable accounts). The full {fmt(inv.subtotal)} moves to Deferred Revenue when you save, then comes back as
          revenue slice by slice.
        </p>
      )}
      <F label="Description">
        <input className="form-control" value={description} onChange={(e) => setDescription(e.target.value)} />
      </F>
      <div className="row">
        <div className="col-md-6">
          <F label="Method">
            <select className="form-select" value={method} onChange={(e) => setMethod(e.target.value as "monthly" | "milestone")}>
              <option value="monthly">Monthly — equal slices over a term</option>
              <option value="milestone">Milestone — recognise at agreed points</option>
            </select>
          </F>
        </div>
        <div className="col-md-6">
          <F label="Contract start date *">
            <input type="date" className="form-control" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          </F>
        </div>
      </div>
      {method === "monthly" ? (
        <F label="Term (months)">
          <input type="number" min="2" max="60" className="form-control" value={months} onChange={(e) => setMonths(e.target.value)} />
        </F>
      ) : (
        <>
          {milestones.map((m, i) => (
            <div className="row g-2 mb-2" key={i}>
              <div className="col-md-5">
                <input className="form-control" placeholder="Milestone label, e.g. Delivery" value={m.label} onChange={(e) => setMilestones((ms) => ms.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} aria-label={`Milestone ${i + 1} label`} />
              </div>
              <div className="col-md-3">
                <input type="number" min="0" step="0.01" className="form-control" placeholder="Amount" value={m.amount} onChange={(e) => setMilestones((ms) => ms.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} aria-label={`Milestone ${i + 1} amount`} />
              </div>
              <div className="col-md-3">
                <input type="date" className="form-control" value={m.date} onChange={(e) => setMilestones((ms) => ms.map((x, j) => (j === i ? { ...x, date: e.target.value } : x)))} aria-label={`Milestone ${i + 1} date`} />
              </div>
              <div className="col-md-1">
                <button type="button" className="btn btn-outline-danger btn-sm" disabled={milestones.length <= 1} onClick={() => setMilestones((ms) => ms.filter((_, j) => j !== i))}>
                  ×
                </button>
              </div>
            </div>
          ))}
          <button type="button" className="btn btn-outline-primary btn-sm mb-2" onClick={() => setMilestones((ms) => [...ms, { label: "", amount: "", date: "" }])}>
            + Add milestone
          </button>
          <p className="small mb-0">
            Milestones total <strong>{fmt(milestoneTotal)}</strong>
            {inv ? ` — must equal ${fmt(inv.subtotal)}` : ""}
          </p>
        </>
      )}
      <F label="Revenue account (where the invoice posted its revenue)">
        <select className="form-select" value={revenueAccount} onChange={(e) => setRevenueAccount(e.target.value)}>
          {incomeAccounts.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
      </F>
      <p className="text-muted small">Deferred Revenue is created automatically if it isn&apos;t in the chart yet.</p>
      <FormActions onClose={onClose} saveLabel="Create schedule" />
    </form>
  );
}

/* ---------- accounting depth: revenue & expense categories ---------- */

function CategoriesCard({
  revenueCategories,
  expenseCategories,
  onChange,
}: {
  revenueCategories: { name: string; opening?: number }[];
  expenseCategories: { name: string; opening?: number }[];
  onChange: (rev: { name: string; opening?: number }[], exp: { name: string; opening?: number }[]) => void;
}) {
  const [newRev, setNewRev] = useState("");
  const [newExp, setNewExp] = useState("");
  const add = (list: { name: string }[], name: string, which: "rev" | "exp") => {
    const n = name.trim();
    if (!n) return;
    if (which === "rev") onChange([...list.map((c) => ({ name: c.name })), { name: n }], expenseCategories);
    else onChange(revenueCategories, [...list.map((c) => ({ name: c.name })), { name: n }]);
  };
  return (
    <div className="card mb-4">
      <div className="card-body">
        <h2 className="h5">Categories</h2>
        <p className="text-muted small">
          The revenue and expense categories from setup. Add a category here and it is available everywhere the
          books ask for one.
        </p>
        <div className="row g-3">
          <div className="col-md-6">
            <h3 className="h6">Revenue categories</h3>
            <ul className="list-group list-group-flush mb-2">
              {revenueCategories.map((c, i) => (
                <li key={i} className="list-group-item d-flex justify-content-between align-items-center py-1 px-0">
                  {c.name}
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-danger"
                    aria-label={`Delete revenue category ${c.name}`}
                    onClick={() => onChange(revenueCategories.filter((_, j) => j !== i), expenseCategories)}
                  >
                    Delete
                  </button>
                </li>
              ))}
              {revenueCategories.length === 0 && <li className="list-group-item text-muted px-0">No revenue categories yet.</li>}
            </ul>
            <span className="d-flex gap-2">
              <input className="form-control form-control-sm" placeholder="New revenue category" value={newRev} onChange={(e) => setNewRev(e.target.value)} aria-label="New revenue category" />
              <button
                type="button"
                className="btn btn-outline-primary btn-sm"
                onClick={() => {
                  add(revenueCategories, newRev, "rev");
                  setNewRev("");
                }}
              >
                Add
              </button>
            </span>
          </div>
          <div className="col-md-6">
            <h3 className="h6">Expense categories</h3>
            <ul className="list-group list-group-flush mb-2">
              {expenseCategories.map((c, i) => (
                <li key={i} className="list-group-item d-flex justify-content-between align-items-center py-1 px-0">
                  {c.name}
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-danger"
                    aria-label={`Delete expense category ${c.name}`}
                    onClick={() => onChange(revenueCategories, expenseCategories.filter((_, j) => j !== i))}
                  >
                    Delete
                  </button>
                </li>
              ))}
              {expenseCategories.length === 0 && <li className="list-group-item text-muted px-0">No expense categories yet.</li>}
            </ul>
            <span className="d-flex gap-2">
              <input className="form-control form-control-sm" placeholder="New expense category" value={newExp} onChange={(e) => setNewExp(e.target.value)} aria-label="New expense category" />
              <button
                type="button"
                className="btn btn-outline-primary btn-sm"
                onClick={() => {
                  add(expenseCategories, newExp, "exp");
                  setNewExp("");
                }}
              >
                Add
              </button>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------- reports: custom report builder ---------- */

interface BuilderRow {
  key: string;
  account: string;
  type: string;
  month: string;
  debit: number;
  credit: number;
  balance: number;
}

const BUILDER_COLUMNS = [
  { key: "account", label: "Account" },
  { key: "type", label: "Type" },
  { key: "month", label: "Month" },
  { key: "debit", label: "Debit" },
  { key: "credit", label: "Credit" },
  { key: "balance", label: "Balance" },
] as const;

function CustomReportBuilder({
  accounts,
  ledger,
  today,
  reconStatusForPeriod,
  savedReports,
  onSaveReport,
  onDeleteReport,
}: {
  accounts: Account[];
  ledger: LedgerEntry[];
  today: string;
  reconStatusForPeriod: (period: string) => "reconciled" | "outstanding" | "not-checked";
  savedReports: SavedReport[];
  onSaveReport: (r: SavedReport) => void;
  onDeleteReport: (id: string) => void;
}) {
  const [type, setType] = useState<SavedReportType>("pl");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [columns, setColumns] = useState<string[]>(["account", "type", "debit", "credit", "balance"]);
  const [groupBy, setGroupBy] = useState<"account" | "type" | "month">("account");
  const [sortBy, setSortBy] = useState<"name" | "amount-desc" | "amount-asc">("name");
  const [reportName, setReportName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [err, setErr] = useState("");

  const start = startDate || "0000-01-01";
  const end = endDate || "9999-12-31";
  const typeFiltered = accounts.filter((a) => {
    if (type === "pl") return a.type === "Income" || a.type === "Expense";
    if (type === "bs") return a.type === "Asset" || a.type === "Liability" || a.type === "Equity";
    if (type === "cashflow") return a.type === "Asset" && isBankCode(a.code);
    return true;
  });
  const chosen = selected.length === 0 ? typeFiltered : typeFiltered.filter((a) => selected.includes(a.code));

  const natural = (a: Account, debit: number, credit: number): number => {
    const net = round2(debit - credit);
    return a.type === "Liability" || a.type === "Equity" || a.type === "Income" ? round2(-net) : net;
  };

  const rows: BuilderRow[] = [];
  for (const a of chosen) {
    const label = `${a.code} ${a.name}`;
    const entries = ledger.filter((l) => l.account === label && l.date >= start && l.date <= end);
    if (groupBy === "month") {
      const byMonth = new Map<string, { debit: number; credit: number }>();
      for (const l of entries) {
        const m = l.date.slice(0, 7);
        const cur = byMonth.get(m) ?? { debit: 0, credit: 0 };
        cur.debit += l.debit;
        cur.credit += l.credit;
        byMonth.set(m, cur);
      }
      for (const [m, v] of [...byMonth.entries()].sort()) {
        rows.push({
          key: `${a.code}-${m}`,
          account: label,
          type: a.type,
          month: m,
          debit: round2(v.debit),
          credit: round2(v.credit),
          balance: natural(a, v.debit, v.credit),
        });
      }
    } else {
      const debit = round2(entries.reduce((s, l) => s + l.debit, 0));
      const credit = round2(entries.reduce((s, l) => s + l.credit, 0));
      rows.push({ key: a.code, account: label, type: a.type, month: "", debit, credit, balance: natural(a, debit, credit) });
    }
  }
  const sorted = [...rows].sort((a, b) => {
    if (sortBy === "amount-desc") return b.balance - a.balance;
    if (sortBy === "amount-asc") return a.balance - b.balance;
    if (groupBy === "type") return a.type.localeCompare(b.type) || a.account.localeCompare(b.account);
    return a.account.localeCompare(b.account) || a.month.localeCompare(b.month);
  });
  const totalDebit = round2(sorted.reduce((s, r) => s + r.debit, 0));
  const totalCredit = round2(sorted.reduce((s, r) => s + r.credit, 0));
  const totalBalance = round2(sorted.reduce((s, r) => s + r.balance, 0));

  /** Months the chosen range covers (capped at 24, for the status line). */
  const rangeMonths: string[] = [];
  if (startDate && endDate) {
    let y = Number(startDate.slice(0, 4));
    let m = Number(startDate.slice(5, 7));
    const endKey = endDate.slice(0, 7);
    while (`${y}-${String(m).padStart(2, "0")}` <= endKey && rangeMonths.length < 24) {
      rangeMonths.push(`${y}-${String(m).padStart(2, "0")}`);
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
  } else if (today) {
    rangeMonths.push(today.slice(0, 7));
  }
  const rangeStatus =
    rangeMonths.length === 0
      ? "not-checked"
      : rangeMonths.every((mo) => reconStatusForPeriod(mo) === "reconciled")
        ? "reconciled"
        : rangeMonths.some((mo) => reconStatusForPeriod(mo) === "outstanding")
          ? "outstanding"
          : "not-checked";

  const shownColumns = BUILDER_COLUMNS.filter((c) => columns.includes(c.key));
  const cell = (r: BuilderRow, key: string): string => {
    if (key === "account") return r.account;
    if (key === "type") return r.type;
    if (key === "month") return r.month || "—";
    if (key === "debit") return r.debit > 0 ? fmt(r.debit) : "";
    if (key === "credit") return r.credit > 0 ? fmt(r.credit) : "";
    return fmt(r.balance);
  };

  const exportCsv = () => {
    const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
    const header = shownColumns.map((c) => esc(c.label)).join(",");
    const lines = sorted.map((r) => shownColumns.map((c) => esc(cell(r, c.key))).join(","));
    const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(reportName || "custom-report").replace(/[^A-Za-z0-9-_]+/g, "-")}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const save = () => {
    if (!reportName.trim()) {
      setErr("Name the report before saving it.");
      return;
    }
    setErr("");
    onSaveReport({
      id: editingId ?? uid("rep"),
      name: reportName.trim(),
      type,
      startDate,
      endDate,
      accountCodes: selected,
      groupBy,
      sortBy,
      columns,
      createdAt: today,
    });
    setEditingId(null);
  };

  const load = (r: SavedReport) => {
    setType(r.type);
    setStartDate(r.startDate);
    setEndDate(r.endDate);
    setSelected(r.accountCodes);
    setGroupBy(r.groupBy);
    setSortBy(r.sortBy);
    setColumns(r.columns);
    setReportName(r.name);
    setEditingId(r.id);
  };

  const toggle = (list: string[], key: string, set: (v: string[]) => void) =>
    set(list.includes(key) ? list.filter((x) => x !== key) : [...list, key]);

  return (
    <div className="card mb-3">
      <div className="card-body">
        <h2 className="h5">Custom report builder</h2>
        <p className="text-muted small">
          Pick a report, a date range and the accounts — the preview builds live from the ledger, and it carries the
          reconciliation status of the months it covers, so a report is never presented as final while items are
          outstanding.
        </p>
        <div className="row g-2 mb-3">
          <div className="col-md-3">
            <F label="Report type">
              <select
                className="form-select"
                value={type}
                onChange={(e) => {
                  setType(e.target.value as SavedReportType);
                  setSelected([]);
                }}
              >
                <option value="pl">Profit &amp; loss</option>
                <option value="bs">Balance sheet</option>
                <option value="cashflow">Cash flow</option>
                <option value="trial">Trial balance</option>
                <option value="custom">Custom</option>
              </select>
            </F>
          </div>
          <div className="col-md-3">
            <F label="From">
              <input type="date" className="form-control" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
            </F>
          </div>
          <div className="col-md-3">
            <F label="To">
              <input type="date" className="form-control" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
            </F>
          </div>
          <div className="col-md-3">
            <F label="Group by">
              <select className="form-select" value={groupBy} onChange={(e) => setGroupBy(e.target.value as "account" | "type" | "month")}>
                <option value="account">Account</option>
                <option value="type">Account type</option>
                <option value="month">Month</option>
              </select>
            </F>
          </div>
          <div className="col-md-3">
            <F label="Sort by">
              <select className="form-select" value={sortBy} onChange={(e) => setSortBy(e.target.value as "name" | "amount-desc" | "amount-asc")}>
                <option value="name">Name</option>
                <option value="amount-desc">Amount — largest first</option>
                <option value="amount-asc">Amount — smallest first</option>
              </select>
            </F>
          </div>
          <div className="col-md-9">
            <F label="Columns">
              <span className="d-flex flex-wrap gap-3">
                {BUILDER_COLUMNS.map((c) => (
                  <label key={c.key} className="form-check-label small">
                    <input
                      type="checkbox"
                      className="form-check-input me-1"
                      checked={columns.includes(c.key)}
                      onChange={() => toggle(columns, c.key, setColumns)}
                    />
                    {c.label}
                  </label>
                ))}
              </span>
            </F>
          </div>
        </div>
        <div className="mb-3">
          <span className="form-label small d-block">Accounts (none ticked = all in this report type)</span>
          <div className="d-flex flex-wrap gap-3">
            {typeFiltered.map((a) => (
              <label key={a.id} className="form-check-label small">
                <input
                  type="checkbox"
                  className="form-check-input me-1"
                  checked={selected.includes(a.code)}
                  onChange={() => toggle(selected, a.code, setSelected)}
                />
                {a.code} {a.name}
              </label>
            ))}
            {typeFiltered.length === 0 && <span className="text-muted small">No accounts in this report type yet.</span>}
          </div>
        </div>

        <p className="small mb-2">
          Reconciliation status for this range: <ReconBadge status={rangeStatus} />
          {rangeStatus !== "reconciled" && (
            <span className="text-muted"> — reconcile the months in Reconciliation before treating this report as final.</span>
          )}
        </p>
        <div className="print-area">
          <div className="table-responsive" style={{ maxHeight: 380, overflowY: "auto" }}>
            <table className="table table-sm mb-0 t-fit t-builder">
              <thead>
                <tr>
                  {shownColumns.map((c) => (
                    <th
                      key={c.key}
                      className={`${c.key === "debit" || c.key === "credit" || c.key === "balance" ? "text-end" : ""}${c.key === "type" || c.key === "month" ? " col-phone-hide" : ""}${c.key === "account" ? " c-account" : ""}`}
                    >
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sorted.map((r) => (
                  <tr key={r.key}>
                    {shownColumns.map((c) => (
                      <td
                        key={c.key}
                        className={`${c.key === "debit" || c.key === "credit" || c.key === "balance" ? "text-end" : ""}${c.key === "type" || c.key === "month" ? " col-phone-hide" : ""}${c.key === "account" ? " c-account" : ""}`}
                      >
                        {cell(r, c.key)}
                        {c.key === "account" && (columns.includes("type") || columns.includes("month")) && (
                          <small className="text-muted d-block d-lg-none">
                            {[columns.includes("type") ? r.type : "", columns.includes("month") ? r.month : ""].filter(Boolean).join(" · ")}
                          </small>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
                {sorted.length === 0 && (
                  <tr>
                    <td colSpan={shownColumns.length} className="text-muted text-center py-3">
                      Nothing in this range yet — your books are empty here until you add records.
                    </td>
                  </tr>
                )}
                {sorted.length > 0 && (
                  <tr className="fw-bold border-top">
                    {shownColumns.map((c) => (
                      <td
                        key={c.key}
                        className={`${c.key === "debit" || c.key === "credit" || c.key === "balance" ? "text-end" : ""}${c.key === "type" || c.key === "month" ? " col-phone-hide" : ""}${c.key === "account" ? " c-account" : ""}`}
                      >
                        {c.key === "account" ? "Totals" : c.key === "debit" ? fmt(totalDebit) : c.key === "credit" ? fmt(totalCredit) : c.key === "balance" ? fmt(totalBalance) : ""}
                      </td>
                    ))}
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="d-flex flex-wrap gap-2 mt-3 align-items-end">
          <span>
            <label className="form-label small mb-0" htmlFor="builder-name">Report name</label>
            <input
              id="builder-name"
              className={`form-control form-control-sm ${err ? "is-invalid" : ""}`}
              style={{ maxWidth: 240 }}
              value={reportName}
              onChange={(e) => setReportName(e.target.value)}
              placeholder="e.g. November P&L"
            />
            {err && <small className="text-danger d-block">{err}</small>}
          </span>
          <button type="button" className="btn btn-primary btn-sm" onClick={save}>
            {editingId ? "Save changes" : "Save report"}
          </button>
          <button type="button" className="btn btn-outline-primary btn-sm" onClick={exportCsv} disabled={sorted.length === 0}>
            Export CSV
          </button>
          <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => window.print()} disabled={sorted.length === 0}>
            Print / PDF
          </button>
          {sorted.length === 0 && (
            <small className="text-muted">Nothing to export yet — add records to your books first.</small>
          )}
        </div>

        {savedReports.length > 0 && (
          <div className="mt-3">
            <h3 className="h6">Saved reports</h3>
            <ul className="list-group list-group-flush">
              {savedReports.map((r) => (
                <li key={r.id} className="list-group-item d-flex justify-content-between align-items-center gap-2 px-0">
                  <span>
                    <strong>{r.name}</strong>{" "}
                    <small className="text-muted">
                      {r.type === "pl" ? "Profit & loss" : r.type === "bs" ? "Balance sheet" : r.type === "cashflow" ? "Cash flow" : r.type === "trial" ? "Trial balance" : "Custom"}
                      {r.startDate || r.endDate ? ` · ${r.startDate ? dateLabel(r.startDate) : "…"} → ${r.endDate ? dateLabel(r.endDate) : "…"}` : " · all dates"} · grouped by {r.groupBy}
                    </small>
                  </span>
                  <span className="text-nowrap">
                    <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => load(r)}>
                      Load
                    </button>
                    <button type="button" className="btn btn-sm btn-outline-danger" aria-label={`Delete report ${r.name}`} onClick={() => onDeleteReport(r.id)}>
                      Delete
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

function EmployeeForm({ initial, onSave, onClose }: { initial?: Employee; onSave: (e: Employee) => void; onClose: () => void }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [email, setEmail] = useState(initial?.email ?? "");
  const [role, setRole] = useState(initial?.role ?? "");
  const [type, setType] = useState<Employee["type"]>(initial?.type ?? "salary");
  const [salary, setSalary] = useState(initial ? String(initial.salary) : "");
  const [hourlyRate, setHourlyRate] = useState(initial ? String(initial.hourlyRate) : "");
  const [hours, setHours] = useState(initial ? String(initial.hours) : "160");
  const [periods, setPeriods] = useState(String(initial?.payPeriodsPerYear ?? 12));
  const [td1Fed, setTd1Fed] = useState(initial?.td1FederalClaim === undefined ? "" : String(initial.td1FederalClaim));
  const [td1On, setTd1On] = useState(initial?.td1OntarioClaim === undefined ? "" : String(initial.td1OntarioClaim));
  const [extraTax, setExtraTax] = useState(initial?.additionalTaxPerPeriod ? String(initial.additionalTaxPerPeriod) : "");
  const [ytdGross, setYtdGross] = useState(initial?.openingYtdGross ? String(initial.openingYtdGross) : "");
  const [ytdCpp, setYtdCpp] = useState(initial?.openingYtdCpp ? String(initial.openingYtdCpp) : "");
  const [ytdCpp2, setYtdCpp2] = useState(initial?.openingYtdCpp2 ? String(initial.openingYtdCpp2) : "");
  const [ytdEi, setYtdEi] = useState(initial?.openingYtdEi ? String(initial.openingYtdEi) : "");
  const [err, setErr] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setErr("Name is required.");
      return;
    }
    const sal = parseFloat(salary) || 0;
    const rate = parseFloat(hourlyRate) || 0;
    const hrs = parseFloat(hours) || 0;
    if (type === "hourly" && (rate <= 0 || hrs <= 0)) {
      setErr("Enter an hourly rate and hours per pay period.");
      return;
    }
    if (type !== "hourly" && sal <= 0) {
      setErr(type === "contractor" ? "Enter the flat amount per pay period." : "Enter the salary per pay period.");
      return;
    }
    const optAmount = (v: string) => {
      const n = parseFloat(v);
      return v.trim() === "" || !Number.isFinite(n) || n < 0 ? undefined : round2(n);
    };
    onSave({
      id: initial?.id ?? uid("e"),
      name: name.trim(),
      email: email.trim(),
      role: role.trim(),
      type,
      salary: round2(sal),
      hourlyRate: round2(rate),
      hours: hrs,
      payPeriodsPerYear: type === "contractor" ? undefined : parseInt(periods, 10) || 12,
      td1FederalClaim: type === "contractor" ? undefined : optAmount(td1Fed),
      td1OntarioClaim: type === "contractor" ? undefined : optAmount(td1On),
      additionalTaxPerPeriod: type === "contractor" ? undefined : optAmount(extraTax),
      openingYtdGross: type === "contractor" ? undefined : optAmount(ytdGross),
      openingYtdCpp: type === "contractor" ? undefined : optAmount(ytdCpp),
      openingYtdCpp2: type === "contractor" ? undefined : optAmount(ytdCpp2),
      openingYtdEi: type === "contractor" ? undefined : optAmount(ytdEi),
    });
  };
  return (
    <form onSubmit={submit} onChange={() => { if (err) setErr(""); }}>
      <F label="Full name *" error={err}>
        <input className={`form-control ${err ? "is-invalid" : ""}`} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      </F>
      <F label="Email">
        <input type="email" className="form-control" value={email} onChange={(e) => setEmail(e.target.value)} />
      </F>
      <F label="Role / title">
        <input className="form-control" value={role} onChange={(e) => setRole(e.target.value)} />
      </F>
      <F label="Pay type">
        <select className="form-select" value={type} onChange={(e) => setType(e.target.value as Employee["type"])}>
          <option value="salary">Salary (per pay period)</option>
          <option value="hourly">Hourly</option>
          <option value="contractor">Contractor (flat amount, no deductions)</option>
        </select>
      </F>
      {type !== "contractor" && (
        <F label="Pay frequency">
          <select className="form-select" value={periods} onChange={(e) => setPeriods(e.target.value)}>
            <option value="12">Monthly (12 pays/yr)</option>
            <option value="24">Semi-monthly (24 pays/yr)</option>
            <option value="26">Bi-weekly (26 pays/yr)</option>
            <option value="52">Weekly (52 pays/yr)</option>
          </select>
        </F>
      )}
      {type === "hourly" ? (
        <div className="row">
          <div className="col-6">
            <F label="Hourly rate (CAD)">
              <input type="number" min="0" step="0.01" className="form-control" value={hourlyRate} onChange={(e) => setHourlyRate(e.target.value)} />
            </F>
          </div>
          <div className="col-6">
            <F label="Hours per pay period">
              <input type="number" min="0" step="1" className="form-control" value={hours} onChange={(e) => setHours(e.target.value)} />
            </F>
          </div>
        </div>
      ) : (
        <F label={type === "contractor" ? "Flat amount per pay period (CAD)" : "Salary per pay period (CAD)"}>
          <input type="number" min="0" step="0.01" className="form-control" value={salary} onChange={(e) => setSalary(e.target.value)} />
        </F>
      )}
      {type !== "contractor" && (
        <>
          <p className="text-muted small mb-2">
            Tax forms (optional): leave TD1 claims blank for the basic personal amounts
            (federal $16,452 / Ontario $12,989 for 2026). Opening YTD is only for a mid-year
            hire whose earlier pay is not in these books — it caps CPP/EI correctly.
          </p>
          <div className="row">
            <div className="col-6">
              <F label="TD1 federal claim (CAD/yr)">
                <input type="number" min="0" step="0.01" className="form-control" value={td1Fed} onChange={(e) => setTd1Fed(e.target.value)} placeholder="16452" />
              </F>
            </div>
            <div className="col-6">
              <F label="TD1ON claim (CAD/yr)">
                <input type="number" min="0" step="0.01" className="form-control" value={td1On} onChange={(e) => setTd1On(e.target.value)} placeholder="12989" />
              </F>
            </div>
            <div className="col-6">
              <F label="Extra tax per period (CAD)">
                <input type="number" min="0" step="0.01" className="form-control" value={extraTax} onChange={(e) => setExtraTax(e.target.value)} placeholder="0" />
              </F>
            </div>
            <div className="col-6">
              <F label="Opening YTD gross (CAD)">
                <input type="number" min="0" step="0.01" className="form-control" value={ytdGross} onChange={(e) => setYtdGross(e.target.value)} placeholder="0" />
              </F>
            </div>
            <div className="col-4">
              <F label="Opening YTD CPP">
                <input type="number" min="0" step="0.01" className="form-control" value={ytdCpp} onChange={(e) => setYtdCpp(e.target.value)} placeholder="0" />
              </F>
            </div>
            <div className="col-4">
              <F label="Opening YTD CPP2">
                <input type="number" min="0" step="0.01" className="form-control" value={ytdCpp2} onChange={(e) => setYtdCpp2(e.target.value)} placeholder="0" />
              </F>
            </div>
            <div className="col-4">
              <F label="Opening YTD EI">
                <input type="number" min="0" step="0.01" className="form-control" value={ytdEi} onChange={(e) => setYtdEi(e.target.value)} placeholder="0" />
              </F>
            </div>
          </div>
        </>
      )}
      <FormActions onClose={onClose} saveLabel={initial ? "Save changes" : "Add employee"} />
    </form>
  );
}

function InvoiceForm({
  initial,
  customers,
  products,
  province,
  onSave,
  onClose,
  onAddCustomer,
}: {
  initial?: Invoice;
  customers: Customer[];
  products: Product[];
  /** Business province — fallback when the customer has no province
      of supply on file. */
  province?: string;
  onSave: (v: Omit<Invoice, "id" | "number" | "status">) => void;
  onClose: () => void;
  onAddCustomer: (c: Customer) => void;
}) {
  const [customerId, setCustomerId] = useState(initial?.customerId ?? customers[0]?.id ?? "");
  const [date, setDate] = useState(initial?.date ?? "");
  const [dueDate, setDueDate] = useState(initial?.dueDate ?? "");
  const [lines, setLines] = useState<InvoiceLine[]>(initial?.lines ?? [{ desc: "", qty: 1, rate: 0 }]);
  // Exact tax stored on an imported/OCR invoice (partial, $0 with
  // taxable-looking lines, or an unsplit exact component) survives
  // the edit until an amount, line quantity/rate, taxable flag, or
  // tax mode changes — then the mode's component split governs.
  // An unsplit component is preserved even when its amount happens
  // to equal the computed split: the document never showed a split.
  const [hstOverride, setHstOverride] = useState<number | null>(
    initial
      ? isUnsplitComponents(initial.taxComponents)
        ? initial.hst
        : storedExactComponents(initial.taxComponents)
          ? null
          : storedHstOverride(initial.hst, calcTax(initial.lines, taxModeById(initial.taxMode ?? defaultTaxModeId(province))).tax)
      : null
  );
  // Exact per-tax split from the source document (B2 import/OCR) —
  // preserved until an amount, line, taxable flag or mode changes,
  // even when it differs from this business's province mode (a BC
  // GST+PST invoice in Ontario books). Description-only edits keep it.
  const [exactComponents, setExactComponents] = useState<TaxComponent[] | null>(
    initial ? storedExactComponents(initial.taxComponents) : null
  );
  const [attachments, setAttachments] = useState<Attachment[]>(initial?.attachments ?? []);
  const [err, setErr] = useState("");
  const [ocrBusy, setOcrBusy] = useState<string | null>(null);
  const [ocrError, setOcrError] = useState("");
  const [ocrResult, setOcrResult] = useState<{ att: Attachment; parsed: ParsedInvoiceDoc } | null>(null);
  /** Sales-tax mode for this invoice — a new invoice defaults from
      the customer's province (place of supply: explicit province,
      else read from their address), falling back to the business
      province. Picking a mode by hand sticks: changing the
      customer afterwards no longer re-defaults it. An existing
      invoice keeps its stored mode until the customer changes. */
  const [taxModeId, setTaxModeId] = useState(
    initial?.taxMode ??
      placeOfSupplyTaxModeId(customers.find((c) => c.id === customerId), province)
  );
  const [taxModeTouched, setTaxModeTouched] = useState(false);
  const taxMode = taxModeById(taxModeId);
  const selectedCustomer = customers.find((c) => c.id === customerId);
  const supplyProvince = customerProvince(selectedCustomer);
  const provincialSpec = provincialLineOf(taxMode);
  const federalSpec = federalLineOf(taxMode);
  /** Customer change re-defaults the mode from the new customer's
      place of supply (unless the mode was picked by hand). A mode
      change ends any exact-tax preservation — the tax basis the
      document amount was read under no longer applies. */
  const changeCustomer = (id: string, known?: Customer) => {
    setCustomerId(id);
    if (taxModeTouched) return;
    const nextMode = placeOfSupplyTaxModeId(known ?? customers.find((c) => c.id === id), province);
    if (nextMode !== taxModeId) {
      setTaxModeId(nextMode);
      setHstOverride(null);
      setExactComponents(null);
    }
  };
  /** Inline "add a customer" — the customer dropdown used to be a dead
      end for new users (empty list, no escape hatch). */
  const [showNewCustomer, setShowNewCustomer] = useState(false);
  const [newCustomerName, setNewCustomerName] = useState("");
  const [newCustomerEmail, setNewCustomerEmail] = useState("");
  const [newCustomerProvince, setNewCustomerProvince] = useState("");

  const runOcrFor = async (att: Attachment) => {
    setOcrError("");
    setOcrBusy("Starting…");
    try {
      const res = await runOcr(att.dataUrl, (status, p) => setOcrBusy(`Reading image… ${status} ${Math.round(p * 100)}%`));
      const parsed = parseInvoiceText(res.text, res.meanConfidence);
      if (!parsed.rawText.trim()) {
        setOcrError("No text found in that image — try a clearer photo.");
        return;
      }
      setOcrResult({ att, parsed });
    } catch (e) {
      setOcrError(e instanceof Error ? e.message : "Could not read that image.");
    } finally {
      setOcrBusy(null);
    }
  };

  const applyOcr = (apply: OcrApply) => {
    let cid = apply.partyId;
    if (!cid) {
      cid = uid("c");
      onAddCustomer({ id: cid, name: apply.partyName, email: "", phone: "", address: "" });
    }
    setCustomerId(cid);
    setDate(apply.date);
    setDueDate(apply.dueDate);
    setLines(apply.lines);
    setExactComponents(apply.taxComponents && apply.taxComponents.length > 0 ? apply.taxComponents : null);
    setHstOverride(
      apply.taxComponents && apply.taxComponents.length > 0
        ? null
        : storedHstOverride(apply.hst, calcTax(apply.lines, taxMode).tax)
    );
    setAttachments((atts) => atts.map((a) => (a.id === ocrResult!.att.id ? { ...a, ocrText: apply.ocrText.slice(0, 4000) } : a)));
    setOcrResult(null);
  };
  const locked = initial?.status === "Paid";
  /* Province tax mode on taxable lines, unless an exact stored tax
     amount is being preserved (imported/OCR partial or $0) — that
     override wins until an amount/line/tax choice changes. */
  const calc = calcTax(lines, taxMode);
  const subtotal = calc.subtotal;
  const taxableSubtotal = calc.taxableBase;
  const hst = exactComponents
    ? componentsTotal(exactComponents)
    : hstOverride !== null
      ? safeAmount(hstOverride)
      : calc.tax;
  const taxComponents = exactComponents ?? (hstOverride !== null ? unsplitComponent(hst) : calc.components);
  const total = round2(subtotal + hst);
  const setLine = (i: number, patch: Partial<InvoiceLine>) => {
    // Keep the two per-line spellings (taxable / tax) in sync.
    const synced: Partial<InvoiceLine> = { ...patch };
    if (patch.taxable !== undefined && patch.tax === undefined) synced.tax = patch.taxable ? "taxable" : "exempt";
    if (patch.tax !== undefined && patch.taxable === undefined) synced.taxable = patch.tax === "taxable";
    if (
      synced.qty !== undefined || synced.rate !== undefined ||
      synced.taxable !== undefined || synced.tax !== undefined || synced.productId !== undefined ||
      "provincialTaxable" in synced || "federalTaxable" in synced
    ) {
      setHstOverride(null);
      setExactComponents(null);
    }
    patch = synced;
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (locked) return;
    if (!customerId) {
      setErr("Pick a customer — or add a new one below.");
      return;
    }
    if (lines.length === 0 || lines.some((l) => !l.desc.trim() || l.qty <= 0 || l.rate < 0)) {
      setErr("Every line needs a description, quantity and rate.");
      return;
    }
    if ((initial?.amountPaid ?? 0) > total + 0.005) {
      setErr(
        `Already paid ${fmt(initial?.amountPaid ?? 0)} against this invoice — its total can't go below that. Raise the total, or delete the invoice to reverse it and the payment.`
      );
      return;
    }
    const d = date || localToday();
    onSave({ customerId, date: d, dueDate: dueDate || d, lines, subtotal, hst, total, taxMode: taxMode.id, taxLabel: exactComponents && hst > 0 ? taxComponentsShortLabel(exactComponents) : hstOverride !== null && hst > 0 ? "Sales tax (unsplit — exact from document)" : taxComponents.length > 0 ? taxComponentsShortLabel(taxComponents) : taxMode.label, taxRate: taxMode.totalRate, taxComponents, attachments });
  };
  const addCustomerInline = () => {
    const name = newCustomerName.trim();
    if (!name) {
      setErr("Type the new customer's name first.");
      return;
    }
    const c: Customer = { id: uid("c"), name, email: newCustomerEmail.trim(), phone: "", address: "", province: newCustomerProvince || undefined };
    onAddCustomer(c);
    changeCustomer(c.id, c);
    setNewCustomerName("");
    setNewCustomerEmail("");
    setNewCustomerProvince("");
    setShowNewCustomer(false);
    setErr("");
  };
  return (
    <>
    <form onSubmit={submit} onChange={() => { if (err) setErr(""); }}>
      {locked && (
        <div className="alert alert-warning">
          This invoice is already paid, so its amounts are locked. Delete it to reverse it, then create a new one.
        </div>
      )}
      {!locked && (initial?.amountPaid ?? 0) > 0 && (
        <div className="alert alert-info">
          {fmt(initial?.amountPaid ?? 0)} has already been paid against this invoice. Editing keeps that
          payment in the bank — the total just can&apos;t go below the amount paid.
        </div>
      )}
      <div className="row">
        <div className="col-md-4">
          <F label="Customer *" error={err}>
            <select className="form-select" value={customerId} onChange={(e) => changeCustomer(e.target.value)} disabled={locked} aria-label="Customer">
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            {!locked && (
              <div className="mt-2">
                {showNewCustomer ? (
                  <div className="d-flex flex-column gap-2">
                    <input
                      className="form-control form-control-sm"
                      placeholder="New customer name"
                      value={newCustomerName}
                      onChange={(e) => setNewCustomerName(e.target.value)}
                      aria-label="New customer name"
                    />
                    <input
                      type="email"
                      className="form-control form-control-sm"
                      placeholder="Email (optional)"
                      value={newCustomerEmail}
                      onChange={(e) => setNewCustomerEmail(e.target.value)}
                      aria-label="New customer email"
                    />
                    <select
                      className="form-select form-select-sm"
                      value={newCustomerProvince}
                      onChange={(e) => setNewCustomerProvince(e.target.value)}
                      aria-label="New customer province (place of supply)"
                    >
                      <option value="">Province (place of supply) — optional</option>
                      {PROVINCES.filter((p) => p !== "Federal (Canada)").map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                    </select>
                    <span className="d-flex gap-2">
                      <button type="button" className="btn btn-sm btn-primary" onClick={addCustomerInline}>
                        Add customer
                      </button>
                      <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => setShowNewCustomer(false)}>
                        Cancel
                      </button>
                    </span>
                  </div>
                ) : (
                  <button type="button" className="btn btn-sm btn-outline-primary" onClick={() => setShowNewCustomer(true)}>
                    + New customer
                  </button>
                )}
              </div>
            )}
          </F>
        </div>
        <div className="col-md-4">
          <F label="Invoice date">
            <input type="date" className="form-control" value={date} onChange={(e) => setDate(e.target.value)} disabled={locked} />
          </F>
        </div>
        <div className="col-md-4">
          <F label="Due date">
            <input type="date" className="form-control" value={dueDate} onChange={(e) => setDueDate(e.target.value)} disabled={locked} />
          </F>
        </div>
      </div>
      <label className="form-label">Line items</label>
      {lines.map((l, i) => (
        <div className="row g-2 mb-2" key={i}>
          {/* Phone (390px): description/ticks take the full row and
              qty/rate/tax share the next — the fixed 5/2/2/3 split
              truncated the rate ("10…"), the Taxable select and
              clipped the remove × at phone width (Dec 26 UAT). */}
          <div className="col-12 col-md-5">
            <select
              className="form-select"
              value=""
              onChange={(e) => {
                const p = products.find((x) => x.id === e.target.value);
                if (p) setLine(i, { desc: p.name, rate: p.price, taxable: p.taxable, tax: p.taxable ? "taxable" : "exempt", productId: p.id, provincialTaxable: undefined, federalTaxable: undefined });
              }}
              disabled={locked}
              aria-label="Fill from product"
            >
              <option value="">Fill from product…</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} — {fmt(p.price)}{p.taxable ? "" : " (no sales tax)"}
                </option>
              ))}
            </select>
            <input
              className="form-control mt-1"
              placeholder="Description"
              value={l.desc}
              onChange={(e) => setLine(i, { desc: e.target.value })}
              disabled={locked}
            />
            <div className="form-check mt-1">
              <input
                type="checkbox"
                className="form-check-input"
                id={`inv-line-hst-${i}`}
                checked={l.taxable !== false && (l.tax ?? "taxable") === "taxable"}
                onChange={(e) => setLine(i, { taxable: e.target.checked })}
                disabled={locked}
              />
              <label className="form-check-label small" htmlFor={`inv-line-hst-${i}`}>Tax applies</label>
            </div>
            {provincialSpec && federalSpec && l.taxable !== false && (l.tax ?? "taxable") === "taxable" && (
              <div className="form-check mt-1">
                <input
                  type="checkbox"
                  className="form-check-input"
                  id={`inv-line-fed-${i}`}
                  checked={l.federalTaxable !== false}
                  onChange={(e) => setLine(i, { federalTaxable: e.target.checked })}
                  disabled={locked}
                />
                <label className="form-check-label small" htmlFor={`inv-line-fed-${i}`}>
                  {federalSpec.label} applies
                </label>
              </div>
            )}
            {provincialSpec && l.taxable !== false && (l.tax ?? "taxable") === "taxable" && (
              <div className="form-check mt-1">
                <input
                  type="checkbox"
                  className="form-check-input"
                  id={`inv-line-prov-${i}`}
                  checked={l.provincialTaxable !== false}
                  onChange={(e) => setLine(i, { provincialTaxable: e.target.checked })}
                  disabled={locked}
                />
                <label className="form-check-label small" htmlFor={`inv-line-prov-${i}`}>
                  {provincialSpec.label} applies
                </label>
              </div>
            )}
          </div>
          <div className="col-3 col-md-2">
            <input
              type="number"
              min="0"
              step="1"
              className="form-control"
              placeholder="Qty"
              value={l.qty}
              onChange={(e) => setLine(i, { qty: parseFloat(e.target.value) || 0 })}
              disabled={locked}
            />
          </div>
          <div className="col-4 col-md-2">
            <input
              type="number"
              min="0"
              step="0.01"
              className="form-control"
              placeholder="Rate"
              value={l.rate}
              onChange={(e) => setLine(i, { rate: parseFloat(e.target.value) || 0 })}
              disabled={locked}
            />
          </div>
          <div className="col-5 col-md-3 d-flex flex-column gap-1">
            <select
              className="form-select form-select-sm"
              value={l.tax ?? (l.taxable === false ? "exempt" : "taxable")}
              onChange={(e) => setLine(i, { tax: e.target.value as InvoiceLine["tax"] })}
              disabled={locked}
              aria-label="Tax on this line"
            >
              <option value="taxable">Taxable</option>
              <option value="zero">Zero-rated</option>
              <option value="exempt">Exempt</option>
            </select>
            <span className="d-flex align-items-start gap-1">
              <span className="form-control-plaintext text-end flex-grow-1">{fmt(round2(l.qty * l.rate))}</span>
              <button
                type="button"
                className="btn btn-sm btn-outline-danger"
                onClick={() => { setHstOverride(null); setExactComponents(null); setLines((ls) => ls.filter((_, j) => j !== i)); }}
                disabled={locked || lines.length <= 1}
                aria-label={`Remove line ${i + 1}${l.desc ? `: ${l.desc}` : ""}`}
              >
                ×
              </button>
            </span>
          </div>
        </div>
      ))}
      <button
        type="button"
        className="btn btn-sm btn-outline-secondary mb-3"
        onClick={() => { setHstOverride(null); setExactComponents(null); setLines((ls) => [...ls, { desc: "", qty: 1, rate: 0, taxable: true, tax: "taxable" }]); }}
        disabled={locked}
      >
        + Add line
      </button>
      <div className="card mb-3">
        <div className="card-body py-2">
          <div className="d-flex justify-content-between">
            <span>Subtotal</span>
            <strong>{fmt(subtotal)}</strong>
          </div>
          <div className="d-flex justify-content-between align-items-center gap-2 flex-wrap">
            <label className="mb-0" htmlFor="inv-tax-mode">
              {exactComponents ? `Sales tax (${taxComponentsShortLabel(exactComponents)} — exact split from the source document)` : hstOverride !== null ? "Sales tax (exact amount from the source record)" : provincialSpec ? "Sales tax (each tax on its own base)" : `Sales tax (on ${fmt(taxableSubtotal)} taxable)`}
            </label>
            <span className="d-flex align-items-center gap-2 flex-wrap" style={{ minWidth: 0, maxWidth: "100%" }}>
              <select
                id="inv-tax-mode"
                className="form-select form-select-sm w-auto"
                style={{ maxWidth: "100%", minWidth: 0 }}
                value={taxModeId}
                onChange={(e) => { setTaxModeId(e.target.value); setTaxModeTouched(true); setHstOverride(null); setExactComponents(null); }}
                disabled={locked}
                aria-label="Sales tax on this invoice"
              >
                {TAX_MODES.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.longLabel}
                  </option>
                ))}
              </select>
              <strong>{fmt(hst)}</strong>
            </span>
          </div>
          <TaxComponentLines components={taxComponents} />
          <div className="d-flex justify-content-between border-top pt-1">
            <span>Total</span>
            <strong>{fmt(total)}</strong>
          </div>
          <small className="text-muted">
            {exactComponents
              ? `Keeping the exact per-tax split from the source document (${componentsLabel(exactComponents, fmt)}); each part posts to its own payable account. Changing an amount, quantity, tax tick or tax mode recalculates the split at the selected mode on taxable lines.`
              : hstOverride !== null
                ? `Keeping the stored exact tax of ${fmt(hstOverride)} from the imported/OCR record, unsplit. Changing an amount, quantity, tax tick or tax mode recalculates the split at the selected mode on taxable lines.`
                : "Totals update live. Tax is charged on taxable lines only — pick Zero-rated/Exempt on a line and it adds no tax. Each component posts to its own payable account (GST/HST to the CRA, PST/RST to the province, QST to Revenu Québec)."}
            {provincialSpec && federalSpec &&
              ` Untick "${provincialSpec.label} applies" on a GST-taxable but ${provincialSpec.label}-exempt line, or untick "${federalSpec.label} applies" on a ${provincialSpec.label}-taxable but ${federalSpec.label}-exempt line (reverse split) — ${federalSpec.label} is charged on ${fmt(calc.federalTaxableBase)}, ${provincialSpec.label} on ${fmt(calc.provincialTaxableBase)}.`}
            {supplyProvince
              ? ` Tax mode defaults from the customer's province (${supplyProvince}, place of supply) — change it above if this supply is taxed elsewhere.`
              : " No province on file for this customer, so the tax mode defaults from your business province — set the customer's province (place of supply) on their record, or change the mode above."}
          </small>
        </div>
      </div>
      {ocrBusy && <div className="alert alert-info py-2">{ocrBusy}</div>}
      {ocrError && <div className="alert alert-danger py-2">{ocrError}<button type="button" className="btn-close float-end" aria-label="Dismiss" onClick={() => setOcrError("")} /></div>}
      <AttachmentPicker attachments={attachments} onChange={setAttachments} disabled={locked} onOcr={locked ? undefined : (att) => void runOcrFor(att)} />
      <FormActions onClose={onClose} saveLabel={initial ? "Save changes" : "Create invoice"} />
    </form>
    {ocrResult && (
      <OcrReviewModal
        kind="invoice"
        imageName={ocrResult.att.name}
        imageDataUrl={ocrResult.att.dataUrl}
        parsed={ocrResult.parsed}
        parties={customers}
        partyLabel="Customer"
        defaultTaxRate={taxModeById(defaultTaxModeId(province)).totalRate}
        defaultTaxLabel={taxModeById(defaultTaxModeId(province)).label}
        onConfirm={applyOcr}
        onClose={() => setOcrResult(null)}
      />
    )}
    </>
  );
}

/** Record a payment against one invoice — full or partial. A partial
    payment leaves the invoice Unpaid with the amount paid so far
    shown; paying the rest marks it Paid. Posts Dr bank / Cr Accounts
    Receivable, the same entries "Mark paid" posts. */
function RecordPaymentForm({
  invoice,
  today,
  onSave,
  onClose,
}: {
  invoice: Invoice;
  today: string;
  onSave: (amount: number, date: string) => void;
  onClose: () => void;
}) {
  const remaining = round2(invoice.total - (invoice.amountPaid ?? 0));
  const [amountStr, setAmountStr] = useState(String(remaining));
  const [date, setDate] = useState(today);
  const [err, setErr] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const amount = round2(parseFloat(amountStr) || 0);
    if (amount <= 0) {
      setErr("Enter an amount greater than zero.");
      return;
    }
    if (amount > remaining + 0.005) {
      setErr(`That is more than the ${fmt(remaining)} still owed on this invoice.`);
      return;
    }
    onSave(amount, date || today);
  };
  return (
    <form onSubmit={submit} onChange={() => { if (err) setErr(""); }}>
      <p className="text-muted small">
        Invoice {invoice.number} — total {fmt(invoice.total)}
        {(invoice.amountPaid ?? 0) > 0 ? ` · already paid ${fmt(invoice.amountPaid ?? 0)}` : ""} ·{" "}
        <strong>{fmt(remaining)} still owed</strong>.
      </p>
      <F label="Amount received (CAD) *" error={err}>
        <input
          type="number"
          min="0"
          step="0.01"
          className="form-control"
          value={amountStr}
          onChange={(e) => setAmountStr(e.target.value)}
          autoFocus
        />
      </F>
      <F label="Payment date">
        <input type="date" className="form-control" value={date} onChange={(e) => setDate(e.target.value)} />
      </F>
      <FormActions onClose={onClose} saveLabel="Record payment" />
    </form>
  );
}

function BillForm({
  initial,
  vendors,
  expenseAccounts,
  province,
  onSave,
  onClose,
  onAddVendor,
}: {
  initial?: Bill;
  vendors: Vendor[];
  expenseAccounts: string[];
  /** Business province — the bill's ITC rate and the OCR review's
      tax recalculation default from it (was hardcoded Ontario 13%). */
  province?: string;
  onSave: (v: Omit<Bill, "id" | "number" | "status">) => void;
  onClose: () => void;
  onAddVendor: (v: Vendor) => void;
}) {
  const [vendorId, setVendorId] = useState(initial?.vendorId ?? vendors[0]?.id ?? "");
  const [date, setDate] = useState(initial?.date ?? "");
  const [dueDate, setDueDate] = useState(initial?.dueDate ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [subtotal, setSubtotal] = useState(initial ? String(initial.subtotal) : "");
  const [hstApplies, setHstApplies] = useState(initial ? initial.hst > 0 : true);
  /** Sales-tax mode for this bill — defaults from the business
      province (or the mode stored on the bill), overridable when
      the purchase was taxed in another province. */
  const [taxModeId, setTaxModeId] = useState(initial?.taxMode ?? defaultTaxModeId(province));
  const taxMode = taxModeById(taxModeId);
  /** GST/HST charged but no PST/RST/QST (provincial-exempt purchase). */
  const [provincialTaxable, setProvincialTaxable] = useState(initial?.provincialTaxable ?? true);
  /** Reverse split: PST/RST/QST charged but no GST/HST. */
  const [federalTaxable, setFederalTaxable] = useState(initial?.federalTaxable ?? true);
  const provincialSpec = provincialLineOf(taxMode);
  const federalSpec = federalLineOf(taxMode);
  // Exact tax from the source document/record (OCR/import, unsplit)
  // — wins over the mode split until the amount, tax tick, or mode
  // changes. Seeded from the stored bill so editing a partial-tax
  // or legacy bill keeps its exact amount unsplit.
  const [hstOverride, setHstOverride] = useState<number | null>(
    initial
      ? isUnsplitComponents(initial.taxComponents)
        ? initial.hst
        : storedExactComponents(initial.taxComponents)
          ? null
          : storedHstOverride(initial.hst, billTaxComponents(initial.subtotal, initial.hst > 0, null, taxModeById(initial.taxMode ?? defaultTaxModeId(province)), { provincialTaxable: initial.provincialTaxable, federalTaxable: initial.federalTaxable }).hst)
      : null
  );
  // Exact per-tax split from the source document (B2) — preserved
  // until the amount, tax tick or mode changes, so a BC bill's PST
  // stays in the expense cost instead of becoming an ITC on edit.
  const [exactComponents, setExactComponents] = useState<TaxComponent[] | null>(
    initial ? storedExactComponents(initial.taxComponents) : null
  );
  const [expenseAccount, setExpenseAccount] = useState(initial?.expenseAccount ?? expenseAccounts[0] ?? "");
  const [attachments, setAttachments] = useState<Attachment[]>(initial?.attachments ?? []);
  const [err, setErr] = useState("");
  const [ocrBusy, setOcrBusy] = useState<string | null>(null);
  const [ocrError, setOcrError] = useState("");
  const [ocrResult, setOcrResult] = useState<{ att: Attachment; parsed: ParsedInvoiceDoc } | null>(null);

  const runOcrFor = async (att: Attachment) => {
    setOcrError("");
    setOcrBusy("Starting…");
    try {
      const res = await runOcr(att.dataUrl, (status, p) => setOcrBusy(`Reading image… ${status} ${Math.round(p * 100)}%`));
      const parsed = parseInvoiceText(res.text, res.meanConfidence);
      if (!parsed.rawText.trim()) {
        setOcrError("No text found in that image — try a clearer photo.");
        return;
      }
      setOcrResult({ att, parsed });
    } catch (e) {
      setOcrError(e instanceof Error ? e.message : "Could not read that image.");
    } finally {
      setOcrBusy(null);
    }
  };

  const applyOcr = (apply: OcrApply) => {
    let vid = apply.partyId;
    if (!vid) {
      vid = uid("v");
      onAddVendor({ id: vid, name: apply.partyName, email: "", phone: "", category: "" });
    }
    setVendorId(vid);
    setDate(apply.date);
    setDueDate(apply.dueDate);
    setDescription(apply.description);
    setSubtotal(String(apply.subtotal));
    setHstApplies(apply.hst > 0);
    setExactComponents(apply.taxComponents && apply.taxComponents.length > 0 ? apply.taxComponents : null);
    setHstOverride(
      apply.taxComponents && apply.taxComponents.length > 0
        ? null
        : storedHstOverride(apply.hst, billTaxComponents(apply.subtotal, apply.hst > 0, null, taxMode, { provincialTaxable, federalTaxable }).hst)
    );
    setAttachments((atts) => atts.map((a) => (a.id === ocrResult!.att.id ? { ...a, ocrText: apply.ocrText.slice(0, 4000) } : a)));
    setOcrResult(null);
  };
  const locked = initial?.status === "Paid";
  const sub = parseFloat(subtotal) || 0;
  const billTax = exactComponents
    ? {
        subtotal: round2(sub),
        hst: componentsTotal(exactComponents),
        total: round2(sub + componentsTotal(exactComponents)),
        components: exactComponents,
      }
    : billTaxComponents(sub, hstApplies, hstOverride, taxMode, { provincialTaxable, federalTaxable });
  const hst = billTax.hst;
  const total = billTax.total;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (locked) return;
    if (!vendorId) {
      setErr("Pick a vendor — add one first if the list is empty.");
      return;
    }
    if (!description.trim()) {
      setErr("Description is required.");
      return;
    }
    if (sub <= 0) {
      setErr("Enter an amount greater than $0.");
      return;
    }
    const d = date || localToday();
    onSave({ vendorId, date: d, dueDate: dueDate || d, description: description.trim(), subtotal: round2(sub), hst, total, expenseAccount, attachments, taxMode: taxMode.id, taxLabel: exactComponents && hst > 0 ? taxComponentsShortLabel(exactComponents) : hstOverride !== null && hst > 0 ? "Sales tax (unsplit — exact from document)" : billTax.components.length > 0 ? taxComponentsShortLabel(billTax.components) : taxMode.label, taxRate: taxMode.totalRate, taxComponents: billTax.components, provincialTaxable: provincialSpec ? provincialTaxable : undefined, federalTaxable: provincialSpec ? federalTaxable : undefined });
  };
  return (
    <>
    <form onSubmit={submit} onChange={() => { if (err) setErr(""); }}>
      {locked && (
        <div className="alert alert-warning">
          This bill is already paid, so its amounts are locked. Delete it to reverse it, then create a new one.
        </div>
      )}
      <div className="row">
        <div className="col-md-6">
          <F label="Vendor *" error={err}>
            <select
              className="form-select"
              value={vendorId}
              onChange={(e) => {
                const id = e.target.value;
                setVendorId(id);
                const v = vendors.find((x) => x.id === id);
                if (v?.defaultAccount) setExpenseAccount(v.defaultAccount);
              }}
              disabled={locked}
            >
              {vendors.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          </F>
        </div>
        <div className="col-md-6">
          <F label="Expense account">
            <select className="form-select" value={expenseAccount} onChange={(e) => setExpenseAccount(e.target.value)} disabled={locked}>
              {expenseAccounts.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </F>
        </div>
      </div>
      <div className="row">
        <div className="col-md-6">
          <F label="Bill date">
            <input type="date" className="form-control" value={date} onChange={(e) => setDate(e.target.value)} disabled={locked} />
          </F>
        </div>
        <div className="col-md-6">
          <F label="Due date">
            <input type="date" className="form-control" value={dueDate} onChange={(e) => setDueDate(e.target.value)} disabled={locked} />
          </F>
        </div>
      </div>
      <F label="Description *">
        <input className="form-control" value={description} onChange={(e) => setDescription(e.target.value)} disabled={locked} />
      </F>
      <F label="Amount before tax (CAD)">
        <input type="number" min="0" step="0.01" className="form-control" value={subtotal} onChange={(e) => { setSubtotal(e.target.value); setHstOverride(null); setExactComponents(null); }} disabled={locked} />
      </F>
      <div className="form-check mb-2">
        <input
          type="checkbox"
          className="form-check-input"
          id="bill-hst-applies"
          checked={hstApplies}
          onChange={(e) => { setHstApplies(e.target.checked); setHstOverride(null); setExactComponents(null); }}
          disabled={locked}
        />
        <label className="form-check-label" htmlFor="bill-hst-applies">
          Tax was charged — untick for a zero-rated/exempt purchase (no ITC/ITR)
        </label>
      </div>
      {hstApplies && provincialSpec && (
        <div className="form-check mb-2">
          <input
            type="checkbox"
            className="form-check-input"
            id="bill-prov-applies"
            checked={provincialTaxable}
            onChange={(e) => { setProvincialTaxable(e.target.checked); setHstOverride(null); setExactComponents(null); }}
            disabled={locked}
          />
          <label className="form-check-label" htmlFor="bill-prov-applies">
            {provincialSpec.label} was charged — untick if GST was charged but this purchase is {provincialSpec.label}-exempt
          </label>
        </div>
      )}
      {hstApplies && provincialSpec && federalSpec && (
        <div className="form-check mb-2">
          <input
            type="checkbox"
            className="form-check-input"
            id="bill-fed-applies"
            checked={federalTaxable}
            onChange={(e) => { setFederalTaxable(e.target.checked); setHstOverride(null); setExactComponents(null); }}
            disabled={locked}
          />
          <label className="form-check-label" htmlFor="bill-fed-applies">
            {federalSpec.label} was charged — untick if {provincialSpec.label} was charged but this purchase is {federalSpec.label}-exempt
          </label>
        </div>
      )}
      <div className="mb-3">
        <label className="form-label" htmlFor="bill-tax-mode">Sales tax on this bill</label>
        <select
          id="bill-tax-mode"
          className="form-select"
          value={taxModeId}
          onChange={(e) => { setTaxModeId(e.target.value); setHstOverride(null); setExactComponents(null); }}
          disabled={locked || !hstApplies}
        >
          {TAX_MODES.map((m) => (
            <option key={m.id} value={m.id}>
              {m.longLabel}
            </option>
          ))}
        </select>
      </div>
      <div className="card mb-3">
        <div className="card-body py-2">
          <div className="d-flex justify-content-between">
            <span>Tax {exactComponents ? `(${taxComponentsShortLabel(exactComponents)} — exact split from the source document)` : hstOverride !== null ? "(exact amount from the source record, unsplit)" : hstApplies ? `(${taxMode.label})` : "(none charged)"}</span>
            <strong>{fmt(hst)}</strong>
          </div>
          <TaxComponentLines components={billTax.components} purchase />
          <div className="d-flex justify-content-between border-top pt-1">
            <span>Total</span>
            <strong>{fmt(total)}</strong>
          </div>
          {exactComponents ? (
            <small className="text-muted">
              Keeping the exact per-tax split from the source document ({componentsLabel(exactComponents, fmt)}). Only GST/HST (ITC) and QST (ITR) are recoverable — PST/RST stays in the expense cost. Changing the amount, the tax tick or the mode recalculates the split at {taxMode.label}.
            </small>
          ) : hstOverride !== null ? (
            <small className="text-muted">
              Keeping the stored exact tax of {fmt(hstOverride)} from the imported/OCR record, unsplit in the legacy account. Changing the amount, the tax tick or the mode recalculates the split at {taxMode.label}.
            </small>
          ) : (
            <small className="text-muted">
              Only GST/HST (ITC) and QST (ITR) are recoverable — PST/RST paid stays in the expense cost.
              {provincialSpec && !provincialTaxable && federalTaxable &&
                ` No ${provincialSpec.label} on this bill — GST only, claimed as an ITC.`}
              {provincialSpec && provincialTaxable && !federalTaxable &&
                ` No GST on this bill — ${provincialSpec.label} only${provincialSpec.code === "QST" ? ", claimed as an ITR" : ", kept in the expense cost (no ITC)"}.`}
              {provincialSpec && !provincialTaxable && !federalTaxable &&
                " Neither GST nor the provincial tax on this bill — no tax is split out."}
            </small>
          )}
        </div>
      </div>
      {ocrBusy && <div className="alert alert-info py-2">{ocrBusy}</div>}
      {ocrError && <div className="alert alert-danger py-2">{ocrError}<button type="button" className="btn-close float-end" aria-label="Dismiss" onClick={() => setOcrError("")} /></div>}
      <AttachmentPicker attachments={attachments} onChange={setAttachments} disabled={locked} onOcr={locked ? undefined : (att) => void runOcrFor(att)} />
      <FormActions onClose={onClose} saveLabel={initial ? "Save changes" : "Create bill"} />
    </form>
    {ocrResult && (
      <OcrReviewModal
        kind="bill"
        imageName={ocrResult.att.name}
        imageDataUrl={ocrResult.att.dataUrl}
        parsed={ocrResult.parsed}
        parties={vendors}
        partyLabel="Vendor"
        defaultTaxRate={taxModeById(defaultTaxModeId(province)).totalRate}
        defaultTaxLabel={taxModeById(defaultTaxModeId(province)).label}
        onConfirm={applyOcr}
        onClose={() => setOcrResult(null)}
      />
    )}
    </>
  );
}

function ExpenseForm({
  initial,
  expenseAccounts,
  vendors,
  province,
  onSave,
  onClose,
  onAddVendor,
}: {
  initial?: Expense;
  expenseAccounts: string[];
  /** Vendors — the receipt's vendor fills the description and, when
      the vendor has a default account, the account and category. */
  vendors: Vendor[];
  /** Business province — the ITC split rate and the OCR review's
      tax recalculation default from it (was hardcoded Ontario 13%). */
  province?: string;
  onSave: (v: Omit<Expense, "id">) => void;
  onClose: () => void;
  onAddVendor: (v: Vendor) => void;
}) {
  const [date, setDate] = useState(initial?.date ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [category, setCategory] = useState(initial?.category ?? "");
  const [amount, setAmount] = useState(initial ? String(initial.amount) : "");
  const [hstIncluded, setHstIncluded] = useState((initial?.hst ?? 0) > 0);
  /** Sales-tax mode for this expense — defaults from the business
      province (or the mode stored on the record), overridable. */
  const [taxModeId, setTaxModeId] = useState(initial?.taxMode ?? defaultTaxModeId(province));
  const taxMode = taxModeById(taxModeId);
  /** Amount includes GST/HST only, no PST/RST/QST. */
  const [provincialTaxable, setProvincialTaxable] = useState(initial?.provincialTaxable ?? true);
  /** Reverse split: amount includes PST/RST/QST only, no GST/HST. */
  const [federalTaxable, setFederalTaxable] = useState(initial?.federalTaxable ?? true);
  const provincialSpec = provincialLineOf(taxMode);
  const federalSpec = federalLineOf(taxMode);
  // Exact tax already stored unsplit on the record (legacy/import/
  // OCR) — kept until the amount, tax tick, or mode changes, so
  // editing only the description never rewrites it into a split.
  // A record with a real component split recomputes from its mode.
  const [exactHst, setExactHst] = useState<number | null>(
    initial && (initial.hst ?? 0) > 0 &&
      (isUnsplitComponents(initial.taxComponents) || !initial.taxComponents)
      ? initial.hst ?? null
      : null
  );
  // Exact per-tax split from the receipt/record (B2) — preserved
  // until amount/tick/mode changes; PST/RST stays in the cost.
  const [exactComponents, setExactComponents] = useState<TaxComponent[] | null>(
    initial ? storedExactComponents(initial.taxComponents) : null
  );
  const [account, setAccount] = useState(initial?.account ?? expenseAccounts[0] ?? "");
  const [attachments, setAttachments] = useState<Attachment[]>(initial?.attachments ?? []);
  const [err, setErr] = useState("");
  /** True once the user picks an account by hand in the dropdown — the
      category then stops re-mapping it. Until then the account follows
      the category, so "Meals" no longer saves against the chart's first
      expense account ("5000 Salaries & Wages"). */
  const [accountTouched, setAccountTouched] = useState(false);
  const onCategoryChange = (v: string) => {
    setCategory(v);
    if (accountTouched) return;
    const mapped = accountForExpenseCategory(v, expenseAccounts);
    if (mapped) setAccount(mapped);
  };
  const [ocrBusy, setOcrBusy] = useState<string | null>(null);
  const [ocrError, setOcrError] = useState("");
  const [ocrResult, setOcrResult] = useState<{ att: Attachment; parsed: ParsedInvoiceDoc } | null>(null);

  const runOcrFor = async (att: Attachment) => {
    setOcrError("");
    setOcrBusy("Starting…");
    try {
      const res = await runOcr(att.dataUrl, (status, p) => setOcrBusy(`Reading image… ${status} ${Math.round(p * 100)}%`));
      const parsed = parseInvoiceText(res.text, res.meanConfidence);
      if (!parsed.rawText.trim()) {
        setOcrError("No text found in that image — try a clearer photo.");
        return;
      }
      setOcrResult({ att, parsed });
    } catch (e) {
      setOcrError(e instanceof Error ? e.message : "Could not read that image.");
    } finally {
      setOcrBusy(null);
    }
  };

  /** A receipt fills the form: date, description and the total paid.
      The vendor's default account (when the user set one) becomes the
      account, and the vendor's category becomes the category — both
      still editable before saving. */
  const applyOcr = (apply: OcrApply) => {
    let vid = apply.partyId;
    if (!vid) {
      vid = uid("v");
      onAddVendor({ id: vid, name: apply.partyName, email: "", phone: "", category: "" });
    }
    const v = vendors.find((x) => x.id === vid);
    if (v?.defaultAccount) setAccount(v.defaultAccount);
    if (v?.category) {
      setCategory(v.category);
      // A vendor with a category but no default account still gets the
      // category's account (e.g. a restaurant vendor → Travel & Meals).
      if (!v.defaultAccount) {
        const mapped = accountForExpenseCategory(v.category, expenseAccounts);
        if (mapped) setAccount(mapped);
      }
    }
    setDate(apply.date);
    setDescription(apply.description);
    setAmount(String(apply.total));
    // Carry the receipt's tax: when it matches the mode's split it
    // splits (GST ITC / PST cost / QST ITR); when it doesn't, the
    // exact amount is kept unsplit — never dropped, never invented.
    setHstIncluded(apply.hst > 0);
    // A receipt showing GST+PST / GST+QST lines keeps that exact
    // split (B2); a combined-only receipt tax even 1¢ off the mode
    // split is kept unsplit-exact, never silently recomputed.
    setExactComponents(apply.taxComponents && apply.taxComponents.length > 0 ? apply.taxComponents : null);
    setExactHst(
      apply.taxComponents && apply.taxComponents.length > 0
        ? null
        : apply.hst > 0
          ? storedHstOverride(apply.hst, expenseComponentSplit(apply.total, true, null, taxMode, { provincialTaxable, federalTaxable }).hst)
          : null
    );
    setAttachments((atts) => atts.map((a) => (a.id === ocrResult!.att.id ? { ...a, ocrText: apply.ocrText.slice(0, 4000) } : a)));
    setOcrResult(null);
  };
  // Exact document split wins over the mode recomputation; the
  // recoverable part (GST/HST ITC + QST ITR) leaves the cost,
  // PST/RST stays in it.
  const splitFor = (amt: number) =>
    exactComponents && hstIncluded
      ? storedExpenseComponentSplit(amt, componentsTotal(exactComponents), exactComponents)
      : expenseComponentSplit(amt, hstIncluded, exactHst, taxMode, { provincialTaxable, federalTaxable });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const amt = parseFloat(amount);
    if (!description.trim()) {
      setErr("Description is required.");
      return;
    }
    if (isNaN(amt) || amt <= 0) {
      setErr("Enter an amount greater than $0.");
      return;
    }
    const d = date || localToday();
    const split = splitFor(amt);
    onSave({
      date: d, description: description.trim(), category: category.trim(),
      amount: split.amount, account, hst: split.hst > 0 ? split.hst : undefined, attachments,
      taxMode: taxMode.id,
      taxLabel: exactComponents && split.hst > 0 ? taxComponentsShortLabel(exactComponents) : exactHst !== null && split.hst > 0 ? "Sales tax (unsplit — exact from document)" : split.components.length > 0 ? taxComponentsShortLabel(split.components) : taxMode.label,
      taxRate: taxMode.totalRate,
      taxComponents: split.components.length > 0 ? split.components : undefined,
      provincialTaxable: provincialSpec ? provincialTaxable : undefined,
      federalTaxable: provincialSpec ? federalTaxable : undefined,
    });
  };
  const splitPreview = splitFor(parseFloat(amount) || 0);
  return (
    <>
    <form onSubmit={submit} onChange={() => { if (err) setErr(""); }}>
      <F label="Description *" error={err}>
        <input className="form-control" value={description} onChange={(e) => setDescription(e.target.value)} autoFocus />
      </F>
      <div className="row">
        <div className="col-md-6">
          <F label="Date">
            <input type="date" className="form-control" value={date} onChange={(e) => setDate(e.target.value)} />
          </F>
        </div>
        <div className="col-md-6">
          <F label="Amount paid (CAD, total)">
            <input type="number" min="0" step="0.01" className="form-control" value={amount} onChange={(e) => { setAmount(e.target.value); setExactHst(null); setExactComponents(null); }} />
          </F>
        </div>
      </div>
      <div className="row">
        <div className="col-md-6">
          <F label="Category">
            <input className="form-control" value={category} onChange={(e) => onCategoryChange(e.target.value)} placeholder="e.g. Travel, Meals, Software" />
          </F>
        </div>
        <div className="col-md-6">
          <F label="Account">
            <select className="form-select" value={account} onChange={(e) => { setAccount(e.target.value); setAccountTouched(true); }}>
              {expenseAccounts.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </F>
        </div>
      </div>
      <div className="form-check mb-2">
        <input type="checkbox" className="form-check-input" id="exp-hst-included" checked={hstIncluded} onChange={(e) => { setHstIncluded(e.target.checked); setExactHst(null); setExactComponents(null); }} />
        <label className="form-check-label" htmlFor="exp-hst-included">
          Amount includes tax — split out the recoverable part
        </label>
      </div>
      {hstIncluded && (
        <div className="mb-2">
          <label className="form-label" htmlFor="exp-tax-mode">Sales tax on this expense</label>
          <select
            id="exp-tax-mode"
            className="form-select"
            value={taxModeId}
            onChange={(e) => { setTaxModeId(e.target.value); setExactHst(null); setExactComponents(null); }}
          >
            {TAX_MODES.map((m) => (
              <option key={m.id} value={m.id}>
                {m.longLabel}
              </option>
            ))}
          </select>
          {provincialSpec && (
            <div className="form-check mt-2">
              <input
                type="checkbox"
                className="form-check-input"
                id="exp-prov-applies"
                checked={provincialTaxable}
                onChange={(e) => { setProvincialTaxable(e.target.checked); setExactHst(null); setExactComponents(null); }}
              />
              <label className="form-check-label" htmlFor="exp-prov-applies">
                Amount includes {provincialSpec.label} — untick if it includes GST only ({provincialSpec.label}-exempt purchase)
              </label>
            </div>
          )}
          {provincialSpec && federalSpec && (
            <div className="form-check mt-2">
              <input
                type="checkbox"
                className="form-check-input"
                id="exp-fed-applies"
                checked={federalTaxable}
                onChange={(e) => { setFederalTaxable(e.target.checked); setExactHst(null); setExactComponents(null); }}
              />
              <label className="form-check-label" htmlFor="exp-fed-applies">
                Amount includes {federalSpec.label} — untick if it includes {provincialSpec.label} only ({federalSpec.label}-exempt purchase)
              </label>
            </div>
          )}
        </div>
      )}
      {hstIncluded && splitPreview.amount > 0 && (
        <div className="text-muted small mb-2">
          <div>
            {fmt(splitPreview.amount)} paid = {fmt(splitPreview.net)} expense
            {splitPreview.recoverable > 0 ? ` + ${fmt(splitPreview.recoverable)} tax receivable (ITC/ITR)` : ""}
            {splitPreview.nonRecoverable > 0 ? ` (incl. ${fmt(splitPreview.nonRecoverable)} PST/RST kept in the expense cost)` : ""}
            {exactComponents ? ` — the exact per-tax split from the receipt/record (${componentsLabel(exactComponents, fmt)})` : exactHst !== null ? " — the exact tax from the receipt/record, unsplit" : ""}. Only tick this when the receipt shows tax.
          </div>
          <TaxComponentLines components={splitPreview.components} purchase />
        </div>
      )}
      <p className="text-muted small mb-2">Attach a receipt photo — the app reads the date, vendor and total for you, and the photo stays with the expense.</p>
      {ocrBusy && <div className="alert alert-info py-2">{ocrBusy}</div>}
      {ocrError && <div className="alert alert-danger py-2">{ocrError}<button type="button" className="btn-close float-end" aria-label="Dismiss" onClick={() => setOcrError("")} /></div>}
      <AttachmentPicker attachments={attachments} onChange={setAttachments} onOcr={(att) => void runOcrFor(att)} />
      <FormActions onClose={onClose} saveLabel={initial ? "Save changes" : "Add expense"} />
    </form>
    {ocrResult && (
      <OcrReviewModal
        kind="expense"
        imageName={ocrResult.att.name}
        imageDataUrl={ocrResult.att.dataUrl}
        parsed={ocrResult.parsed}
        parties={vendors}
        partyLabel="Vendor"
        defaultTaxRate={taxModeById(defaultTaxModeId(province)).totalRate}
        defaultTaxLabel={taxModeById(defaultTaxModeId(province)).label}
        onConfirm={applyOcr}
        onClose={() => setOcrResult(null)}
      />
    )}
    </>
  );
}

function TxnForm({
  incomeAccounts,
  expenseAccounts,
  onSave,
  onClose,
}: {
  incomeAccounts: string[];
  expenseAccounts: string[];
  onSave: (v: Omit<Txn, "id">) => void;
  onClose: () => void;
}) {
  const [date, setDate] = useState("");
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [kind, setKind] = useState<"income" | "expense">("income");
  const [category, setCategory] = useState("");
  const [account, setAccount] = useState(incomeAccounts[0] ?? "");
  const [err, setErr] = useState("");
  const accounts = kind === "income" ? incomeAccounts : expenseAccounts;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const amt = parseFloat(amount);
    if (!description.trim()) {
      setErr("Description is required.");
      return;
    }
    if (isNaN(amt) || amt <= 0) {
      setErr("Enter an amount greater than $0.");
      return;
    }
    const d = date || localToday();
    onSave({ date: d, description: description.trim(), amount: round2(amt), kind, category: category.trim(), account: account || accounts[0] || "" });
  };
  return (
    <form onSubmit={submit} onChange={() => { if (err) setErr(""); }}>
      <F label="Description *" error={err}>
        <input className="form-control" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="e.g. Client payment, Office rent" autoFocus />
      </F>
      <div className="row">
        <div className="col-md-6">
          <F label="Date">
            <input type="date" className="form-control" value={date} onChange={(e) => setDate(e.target.value)} />
          </F>
        </div>
        <div className="col-md-6">
          <F label="Amount (CAD)">
            <input type="number" min="0" step="0.01" className="form-control" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </F>
        </div>
      </div>
      <div className="row">
        <div className="col-md-4">
          <F label="Type">
            <select
              className="form-select"
              value={kind}
              onChange={(e) => {
                const k = e.target.value as "income" | "expense";
                setKind(k);
                setAccount(k === "income" ? incomeAccounts[0] ?? "" : expenseAccounts[0] ?? "");
              }}
            >
              <option value="income">Income</option>
              <option value="expense">Expense</option>
            </select>
          </F>
        </div>
        <div className="col-md-4">
          <F label="Category">
            <input className="form-control" value={category} onChange={(e) => setCategory(e.target.value)} placeholder="e.g. Salary, Rent" />
          </F>
        </div>
        <div className="col-md-4">
          <F label="Account">
            <select className="form-select" value={account} onChange={(e) => setAccount(e.target.value)}>
              {accounts.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </F>
        </div>
      </div>
      <p className="text-muted small">
        Income debits Cash and credits the account you pick; an expense debits the account and credits Cash.
      </p>
      <FormActions onClose={onClose} saveLabel="Add transaction" />
    </form>
  );
}

/** Download the current profile's books as a .json file — the guest's
    way to keep a copy outside the browser (and the signed-in user's
    way to keep a local copy too). It only ever writes a file; it never
    changes the books. */
function BackupCard({ onDownload }: { onDownload: () => void }) {
  return (
    <div className="card mt-3">
      <div className="card-body">
        <h3 className="h6">Back up your books</h3>
        <p className="text-muted small">
          Downloads this profile&apos;s books — invoices, bills, expenses, transactions, pay runs, accounts and
          settings — as a .json file you can keep anywhere. Guest books live in this browser, so a backup is the
          copy that survives clearing browser data or switching computers.
        </p>
        <button type="button" className="btn btn-outline-secondary btn-sm" onClick={onDownload}>
          Download a backup (.json)
        </button>
      </div>
    </div>
  );
}

/** Clear all data — start fresh and empty. Two taps to confirm, and
    it only ever touches this profile (the other profile's books stay).
    When the current books are the demo seed, the card says so and
    reads "Clear demo data" instead — the labels come from the books
    themselves, so they stay right when you re-enter Setup. */
function ClearDataCard({ onClear, isDemo }: { onClear: () => void; isDemo: boolean }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="card mt-3 border-danger">
      <div className="card-body">
        <h3 className="h6">{isDemo ? "Clear demo data" : "Clear all data — start fresh"}</h3>
        <p className="text-muted small">
          {isDemo
            ? "Deletes the demo books in this profile — invoices, bills, expenses, transactions, pay runs, accounts and attachments — and resets your company and personal details to blank, so you start completely fresh. It takes you back to the empty setup wizard. The other profile is not touched. This can't be undone."
            : "Deletes every invoice, bill, expense, transaction, pay run, account and attachment in this profile — in this browser and in your account — and resets your company and personal details to blank, so you start completely fresh. It takes you back to the empty setup wizard. The other profile is not touched. This can't be undone."}
        </p>
        {confirm ? (
          <span className="d-inline-flex gap-2">
            <button type="button" className="btn btn-danger btn-sm" onClick={() => { onClear(); setConfirm(false); }}>
              Yes, delete everything in this profile
            </button>
            <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => setConfirm(false)}>
              Cancel
            </button>
          </span>
        ) : (
          <button type="button" className="btn btn-outline-danger btn-sm" onClick={() => setConfirm(true)}>
            {isDemo ? "Clear demo data…" : "Clear all data…"}
          </button>
        )}
      </div>
    </div>
  );
}

/** Demo books, behind an explicit button only — new accounts start empty.
    When demo data is already loaded, the button reads "Replace demo
    data" instead of "Load demo data"; the label comes from the books
    themselves, so it stays right when you re-enter Setup. */
function DemoDataCard({ onLoad, isDemo }: { onLoad: () => void; isDemo: boolean }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="card mt-3">
      <div className="card-body">
        <h3 className="h6">Demo data</h3>
        <p className="text-muted small">
          {isDemo
            ? "Demo data is loaded right now. Loading again replaces the current books with a fresh copy of the demo (Demo Consulting Ltd. for a company profile, or a sample personal profile). Every name, company and figure in the demo is fictional sample data."
            : "Curious how the app looks with books in it? Load a sample company (Demo Consulting Ltd.) or a sample personal profile. Every name, company and figure in the demo is fictional sample data. This replaces the current books for this profile — anything you haven't saved elsewhere is lost."}
        </p>
        {confirm ? (
          <span className="d-inline-flex gap-2">
            <button type="button" className="btn btn-warning btn-sm" onClick={() => { onLoad(); setConfirm(false); }}>
              {isDemo ? "Yes, replace the demo data" : "Yes, replace my books with demo data"}
            </button>
            <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => setConfirm(false)}>
              Cancel
            </button>
          </span>
        ) : (
          <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => setConfirm(true)}>
            {isDemo ? "Replace demo data" : "Load demo data"}
          </button>
        )}
      </div>
    </div>
  );
}

function DetailsForm({ initial, onSave }: { initial: ProfileDetails; onSave: (d: ProfileDetails) => void }) {
  const [v, setV] = useState<ProfileDetails>(initial);
  const [saved, setSaved] = useState(false);
  const set = (k: keyof ProfileDetails, val: string) => setV((p) => ({ ...p, [k]: val }));
  const btInList = BUSINESS_TYPES.includes(v.businessType ?? "");
  const [btOther, setBtOther] = useState(btInList || !v.businessType ? "" : v.businessType ?? "");
  const [btSelect, setBtSelect] = useState(btInList ? v.businessType ?? "" : v.businessType ? "Other" : "");
  const jurInList = PROVINCES.includes(v.incorporationJurisdiction ?? "");
  const [jurOther, setJurOther] = useState(jurInList || !v.incorporationJurisdiction ? "" : v.incorporationJurisdiction ?? "");
  const [jurSelect, setJurSelect] = useState(jurInList ? v.incorporationJurisdiction ?? "" : v.incorporationJurisdiction ? "Other" : "");
  /* The form edits a local copy, but the details behind it can change
     without a submit — the wizard saves its draft as the user types,
     and "Clear all data" resets them to blank. Without this, the form
     keeps showing the old business (and the old incorporation/dates)
     until the page reloads. Only reset when the incoming details
     actually differ, so typing here is never clobbered. */
  const lastInitialRef = useRef(JSON.stringify(initial));
  useEffect(() => {
    const sig = JSON.stringify(initial);
    if (sig === lastInitialRef.current) return;
    lastInitialRef.current = sig;
    setV(initial);
    const bt = initial.businessType ?? "";
    const btIn = BUSINESS_TYPES.includes(bt);
    setBtOther(btIn || !bt ? "" : bt);
    setBtSelect(btIn ? bt : bt ? "Other" : "");
    const jur = initial.incorporationJurisdiction ?? "";
    const jurIn = PROVINCES.includes(jur);
    setJurOther(jurIn || !jur ? "" : jur);
    setJurSelect(jurIn ? jur : jur ? "Other" : "");

  }, [initial]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSave(v);
    setSaved(true);
    window.setTimeout(() => setSaved(false), 3000);
  };
  return (
    <form onSubmit={submit}>
      <div className="row g-3">
        <div className="col-md-6">
          <div className="card h-100">
            <div className="card-body">
              <h3 className="h6">Personal details</h3>
              <p className="text-muted small">Used for the Personal profile and as the owner on company documents.</p>
              <F label="Full name">
                <input className="form-control" value={v.fullName} onChange={(e) => set("fullName", e.target.value)} />
              </F>
              <F label="Email">
                <input type="email" className="form-control" value={v.email} onChange={(e) => set("email", e.target.value)} />
              </F>
              <F label="Phone">
                <input className="form-control" value={v.phone} onChange={(e) => set("phone", e.target.value)} />
              </F>
              <F label="Address">
                <input className="form-control" value={v.address} onChange={(e) => set("address", e.target.value)} />
              </F>
              <F label="Role / title">
                <input className="form-control" value={v.role} onChange={(e) => set("role", e.target.value)} />
              </F>
            </div>
          </div>
        </div>
        <div className="col-md-6">
          <div className="card h-100">
            <div className="card-body">
              <h3 className="h6">Company details</h3>
              <p className="text-muted small">Shown on invoice, pay stub and report headers for the Company profile.</p>
              <F label="Legal business name">
                <input className="form-control" value={v.legalName} onChange={(e) => set("legalName", e.target.value)} />
              </F>
              <F label="Operating name">
                <input className="form-control" value={v.operatingName} onChange={(e) => set("operatingName", e.target.value)} />
              </F>
              <div className="row">
                <div className="col-12 col-sm-6">
                  <F label="Business number">
                    <input className="form-control" value={v.businessNumber} onChange={(e) => set("businessNumber", e.target.value)} />
                  </F>
                </div>
                <div className="col-12 col-sm-6">
                  <F label="HST / GST number">
                    <input className="form-control" value={v.hstNumber} onChange={(e) => set("hstNumber", e.target.value)} />
                  </F>
                </div>
              </div>
              <F label="Company address">
                <input className="form-control" value={v.companyAddress} onChange={(e) => set("companyAddress", e.target.value)} />
              </F>
              <div className="row">
                <div className="col-12 col-sm-6">
                  <F label="Company phone">
                    <input className="form-control" value={v.companyPhone} onChange={(e) => set("companyPhone", e.target.value)} />
                  </F>
                </div>
                <div className="col-12 col-sm-6">
                  <F label="Company email">
                    <input type="email" className="form-control" value={v.companyEmail} onChange={(e) => set("companyEmail", e.target.value)} />
                  </F>
                </div>
              </div>
              <div className="row">
                <div className="col-12 col-sm-6">
                  <F label="Fiscal year-end">
                    <input className="form-control" value={v.fiscalYearEnd} onChange={(e) => set("fiscalYearEnd", e.target.value)} />
                  </F>
                </div>
                <div className="col-12 col-sm-6">
                  <F label="Payroll account (RP)">
                    <input className="form-control" value={v.payrollAccount} onChange={(e) => set("payrollAccount", e.target.value)} />
                  </F>
                </div>
              </div>
              <F label="Business type">
                <select
                  className="form-select"
                  value={btSelect}
                  onChange={(e) => {
                    setBtSelect(e.target.value);
                    if (e.target.value !== "Other") set("businessType", e.target.value);
                    else set("businessType", btOther);
                  }}
                >
                  <option value="">Pick one…</option>
                  {BUSINESS_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                  <option value="Other">Other — type your own</option>
                </select>
                {btSelect === "Other" && (
                  <input
                    className="form-control mt-2"
                    value={btOther}
                    placeholder="Type your own…"
                    onChange={(e) => {
                      setBtOther(e.target.value);
                      set("businessType", e.target.value);
                    }}
                  />
                )}
              </F>
              <F label="Province — sets the sales tax on invoices">
                <select className="form-select" value={v.province ?? ""} onChange={(e) => set("province", e.target.value)}>
                  <option value="">Pick one…</option>
                  {PROVINCES.filter((p) => p !== "Federal (Canada)").map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </F>
              <div className="row">
                <div className="col-12 col-sm-6">
                  <F label="Business start date">
                    <DateField label="Business start date" value={v.businessStartDate ?? ""} onChange={(d) => set("businessStartDate", d)} />
                  </F>
                </div>
                <div className="col-12 col-sm-6">
                  <F label="Income start date">
                    <DateField label="Income start date" value={v.incomeStartDate ?? ""} onChange={(d) => set("incomeStartDate", d)} />
                  </F>
                </div>
              </div>
              <h4 className="h6 mt-2">Incorporation (corporations only)</h4>
              <div className="row">
                <div className="col-12 col-sm-6">
                  <F label="Incorporation date">
                    <DateField label="Incorporation date" value={v.incorporationDate ?? ""} onChange={(d) => set("incorporationDate", d)} />
                  </F>
                </div>
                <div className="col-12 col-sm-6">
                  <F label="Jurisdiction">
                    <select
                      className="form-select"
                      value={jurSelect}
                      onChange={(e) => {
                        setJurSelect(e.target.value);
                        if (e.target.value !== "Other") set("incorporationJurisdiction", e.target.value);
                        else set("incorporationJurisdiction", jurOther);
                      }}
                    >
                      <option value="">Pick one…</option>
                      {PROVINCES.map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                      <option value="Other">Other — type your own</option>
                    </select>
                    {jurSelect === "Other" && (
                      <input
                        className="form-control mt-2"
                        value={jurOther}
                        placeholder="Type your own…"
                        onChange={(e) => {
                          setJurOther(e.target.value);
                          set("incorporationJurisdiction", e.target.value);
                        }}
                      />
                    )}
                  </F>
                </div>
              </div>
              <div className="row">
                <div className="col-12 col-sm-6">
                  <F label="Corporation number">
                    <input className="form-control" value={v.corporationNumber ?? ""} onChange={(e) => set("corporationNumber", e.target.value)} />
                  </F>
                </div>
                <div className="col-12 col-sm-6">
                  <F label="Directors">
                    <input className="form-control" value={v.directors ?? ""} onChange={(e) => set("directors", e.target.value)} />
                  </F>
                </div>
              </div>
              <F label="Currency">
                <select className="form-select" value={v.currency} onChange={(e) => set("currency", e.target.value)}>
                  <option>CAD</option>
                  <option>USD</option>
                </select>
              </F>
            </div>
          </div>
        </div>
      </div>
      <div className="d-flex gap-2 align-items-center mt-3">
        <button type="submit" className="btn btn-primary">
          Save details
        </button>
        {saved && <span className="text-success small">Saved.</span>}
      </div>
    </form>
  );
}

function DocHeader({ details }: { details: ProfileDetails }) {
  return (
    <div className="doc-header d-flex justify-content-between gap-3">
      <div>
        <h2 className="h4 mb-0">{details.operatingName || details.legalName || details.fullName}</h2>
        <small className="text-muted">
          {details.companyAddress || details.address}
          <br />
          {details.companyEmail || details.email} · {details.companyPhone || details.phone}
        </small>
        {details.hstNumber && (
          <div>
            <small>HST #: {details.hstNumber}</small>
          </div>
        )}
      </div>
      <div className="text-end">
        <small className="text-muted">
          {details.legalName && details.operatingName ? details.legalName : ""}
          {details.businessNumber ? (
            <>
              <br />
              BN: {details.businessNumber}
            </>
          ) : null}
        </small>
      </div>
    </div>
  );
}

function InvoiceDoc({ inv, customer, details, onClose }: { inv: Invoice; customer?: Customer; details: ProfileDetails; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  /** Shareable link to this invoice — opens the app on the Sales tab
      with this invoice open (after the first-page entry, per the
      fresh-open rule). */
  const copyLink = async () => {
    const url = `${window.location.origin}${window.location.pathname}?tab=sales&invoice=${inv.id}`;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = url;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2500);
  };
  return (
    <div className="modal-backdrop-custom" onClick={onClose} role="presentation">
      <div className="modal-card wide p-4 print-area" role="dialog" aria-modal="true" aria-label={`Invoice ${inv.number}`} onClick={(e) => e.stopPropagation()}>
        <DocHeader details={details} />
        <div className="d-flex justify-content-between mb-3">
          <div>
            <div className="h5 mb-0">INVOICE {inv.number}</div>
            <small className="text-muted">
              Date {dateLabel(inv.date)} · Due {dateLabel(inv.dueDate)}
              {inv.sentAt ? ` · Sent ${dateLabel(inv.sentAt)}` : ""}
              {inv.source ? ` · ${inv.source}` : ""}
            </small>
          </div>
          <span className={`badge ${inv.status === "Paid" ? "bg-success" : "bg-warning text-dark"}`}>{inv.status}</span>
        </div>
        <p>
          <strong>Bill to:</strong> {customer?.name ?? "—"}
          <br />
          <small className="text-muted">
            {customer?.address ?? ""} · {customer?.email ?? ""}
          </small>
        </p>
        <table className="table t-fit t-doclines">
          <thead>
            <tr>
              <th>Description</th>
              <th className="text-end">Qty</th>
              <th className="text-end">Rate</th>
              <th className="text-end">Amount</th>
            </tr>
          </thead>
          <tbody>
            {inv.lines.map((l, i) => (
              <tr key={i}>
                <td>{l.desc}{l.taxable === false || (l.provincialTaxable === false && l.federalTaxable === false) ? <small className="text-muted"> (no sales tax)</small> : l.federalTaxable === false ? <small className="text-muted"> ({provincialLineOf(taxModeById(inv.taxMode))?.label ?? "Provincial tax"} only — GST-exempt)</small> : l.provincialTaxable === false ? <small className="text-muted"> (GST only — provincial-exempt)</small> : null}</td>
                <td className="text-end">{l.qty}</td>
                <td className="text-end">{fmt(l.rate)}</td>
                <td className="text-end">{fmt(round2(l.qty * l.rate))}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="d-flex justify-content-end">
          <table className="table table-sm w-auto">
            <tbody>
              <tr>
                <td>Subtotal</td>
                <td className="text-end">{fmt(inv.subtotal)}</td>
              </tr>
              {inv.taxComponents && inv.taxComponents.length > 0 ? (
                inv.taxComponents.map((c, i) => (
                  <tr key={i}>
                    <td>
                      {c.code === "UNSPLIT"
                        ? c.label
                        : c.rate > 0
                          ? `${c.label} ${c.rate === 0.09975 ? "9.975" : Math.round(c.rate * 1000) / 10}%`
                          : c.label}
                    </td>
                    <td className="text-end">{fmt(c.amount)}</td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td>{inv.taxLabel ?? "HST (13%)"}</td>
                  <td className="text-end">{fmt(inv.hst)}</td>
                </tr>
              )}
              <tr className="fw-bold">
                <td>Total</td>
                <td className="text-end">{fmt(inv.total)}</td>
              </tr>
              {(inv.amountPaid ?? 0) > 0 && (
                <>
                  <tr>
                    <td>Paid</td>
                    <td className="text-end">({fmt(inv.amountPaid ?? 0)})</td>
                  </tr>
                  <tr className="fw-bold">
                    <td>Balance due</td>
                    <td className="text-end">{fmt(round2(inv.total - (inv.amountPaid ?? 0)))}</td>
                  </tr>
                </>
              )}
            </tbody>
          </table>
        </div>
        <AttachmentGallery attachments={inv.attachments ?? []} />
        <div className="d-flex gap-2 justify-content-end no-print">
          <button type="button" className="btn btn-outline-secondary" onClick={() => void copyLink()}>
            {copied ? "Link copied ✓" : "Copy link"}
          </button>
          <button type="button" className="btn btn-outline-secondary" onClick={() => window.print()}>
            Print
          </button>
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function BillDoc({ bill, vendor, details, onClose }: { bill: Bill; vendor?: Vendor; details: ProfileDetails; onClose: () => void }) {
  return (
    <div className="modal-backdrop-custom" onClick={onClose} role="presentation">
      <div className="modal-card wide p-4 print-area" role="dialog" aria-modal="true" aria-label={`Bill ${bill.number}`} onClick={(e) => e.stopPropagation()}>
        <DocHeader details={details} />
        <div className="d-flex justify-content-between mb-3">
          <div>
            <div className="h5 mb-0">BILL {bill.number}</div>
            <small className="text-muted">
              Date {dateLabel(bill.date)} · Due {dateLabel(bill.dueDate)}
              {bill.source ? ` · ${bill.source}` : ""}
            </small>
          </div>
          <span className={`badge ${bill.status === "Paid" ? "bg-success" : "bg-warning text-dark"}`}>{bill.status}</span>
        </div>
        <p>
          <strong>Vendor:</strong> {vendor?.name ?? "—"}
          <br />
          <small className="text-muted">{vendor?.email ?? ""}</small>
        </p>
        <table className="table t-fit t-report2">
          <tbody>
            <tr>
              <td>Description</td>
              <td className="text-end">{bill.description}</td>
            </tr>
            <tr>
              <td>Expense account</td>
              <td className="text-end">{bill.expenseAccount}</td>
            </tr>
            <tr>
              <td>Subtotal</td>
              <td className="text-end">{fmt(bill.subtotal)}</td>
            </tr>
            {bill.taxComponents && bill.taxComponents.length > 0 ? (
              bill.taxComponents.map((c, i) => (
                <tr key={i}>
                  <td>
                    {c.code === "UNSPLIT"
                      ? c.label
                      : c.rate > 0
                        ? `${c.label} ${c.rate === 0.09975 ? "9.975" : Math.round(c.rate * 1000) / 10}%`
                        : c.label}
                    {c.code === "PST" || c.code === "RST" ? " (in expense cost)" : ""}
                  </td>
                  <td className="text-end">{fmt(c.amount)}</td>
                </tr>
              ))
            ) : (
              <tr>
                <td>{bill.taxLabel ?? "Sales tax"}</td>
                <td className="text-end">{fmt(bill.hst)}</td>
              </tr>
            )}
            <tr className="fw-bold">
              <td>Total</td>
              <td className="text-end">{fmt(bill.total)}</td>
            </tr>
          </tbody>
        </table>
        <AttachmentGallery attachments={bill.attachments ?? []} />
        <div className="d-flex gap-2 justify-content-end no-print">
          <button type="button" className="btn btn-outline-secondary" onClick={() => window.print()}>
            Print
          </button>
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function StubDoc({ run, stub, details, onClose }: { run: PayRun; stub: { name: string; gross: number; cpp: number; cpp2?: number; ei: number; fedTax: number; provTax: number; net: number; bonus?: number }; details: ProfileDetails; onClose: () => void }) {
  return (
    <div className="modal-backdrop-custom" onClick={onClose} role="presentation">
      <div className="modal-card wide p-4 print-area" role="dialog" aria-modal="true" aria-label={`Pay stub for ${stub.name}`} onClick={(e) => e.stopPropagation()}>
        <DocHeader details={details} />
        <div className="d-flex justify-content-between mb-3">
          <div>
            <div className="h5 mb-0">Pay stub — {stub.name}</div>
            <small className="text-muted">
              Pay period {run.period} · {dateLabel(run.date)} · Status {run.status}
            </small>
          </div>
        </div>
        <table className="table t-fit t-report2">
          <tbody>
            <tr>
              <td>Gross pay{stub.bonus ? ` (incl. ${fmt(stub.bonus)} bonus)` : ""}</td>
              <td className="text-end">{fmt(stub.gross)}</td>
            </tr>
            <tr>
              <td colSpan={2} className="fw-bold">
                Deductions
              </td>
            </tr>
            <tr>
              <td>Canada Pension Plan (CPP)</td>
              <td className="text-end">({fmt(stub.cpp)})</td>
            </tr>
            {(stub.cpp2 ?? 0) > 0 && (
              <tr>
                <td>Second additional CPP (CPP2)</td>
                <td className="text-end">({fmt(stub.cpp2 ?? 0)})</td>
              </tr>
            )}
            <tr>
              <td>Employment Insurance (EI)</td>
              <td className="text-end">({fmt(stub.ei)})</td>
            </tr>
            <tr>
              <td>Federal income tax</td>
              <td className="text-end">({fmt(stub.fedTax)})</td>
            </tr>
            <tr>
              <td>Ontario income tax</td>
              <td className="text-end">({fmt(stub.provTax)})</td>
            </tr>
            <tr className="fw-bold border-top">
              <td>Net pay</td>
              <td className="text-end">{fmt(stub.net)}</td>
            </tr>
          </tbody>
        </table>
        <p className="text-muted small">
          Deductions are estimates from the 2026 CRA payroll tables (T4032-ON): CPP 5.95% + CPP2 4%, EI 1.63%,
          Ontario tax including surtax and the Health Premium. Verify against official payroll tables.
        </p>
        <div className="d-flex gap-2 justify-content-end no-print">
          <button type="button" className="btn btn-outline-secondary" onClick={() => window.print()}>
            Print
          </button>
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
