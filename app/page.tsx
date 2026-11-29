"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import type {
  Account,
  AppData,
  Attachment,
  Bill,
  Customer,
  Employee,
  Expense,
  Invoice,
  InvoiceLine,
  LedgerEntry,
  PayRun,
  Product,
  ProfileDetails,
  ProfileKey,
  Txn,
  Vendor,
} from "@/lib/types";
import { fmt, HST_RATE, round2, uid } from "@/lib/types";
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
import { clearCloudData, loadCloudData, saveCloudData } from "@/lib/cloud";
import { emptyData } from "@/lib/seed";
import { applyDraftDetails, applyOnboardingDraft, defaultDraft, isFreshBooks, localToday, BUSINESS_TYPES, PROVINCES } from "@/lib/onboarding";
import {
  accountBalance,
  balanceByName as balanceByNameLib,
  bankLabel,
  cashBalance,
  ensureAccount,
  hstPayableLabel,
  hstReceivableLabel,
  isBankCode,
  payablesLabel,
  receivablesLabel,
  revenueLabel,
} from "@/lib/accounts";
import { OnboardingWizard, DateField, IncorporationDocsEditor } from "./onboarding-wizard";
import type { OnboardingDraft } from "@/lib/types";
import type { User } from "@supabase/supabase-js";
import { grossFor, seedCompany, seedPersonal, stubFor } from "@/lib/seed";

type Tab = "overview" | "sales" | "expenses" | "books" | "payroll" | "reports" | "setup";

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
  | { kind: "statement-import" }
  | { kind: "import-records" };

type DocState = { kind: "invoice"; id: string } | { kind: "bill"; id: string } | { kind: "stub"; runId: string; employeeId: string };

const KEY = (p: ProfileKey) => `ap-${p}-v1`;

function loadProfile(p: ProfileKey): AppData {
  try {
    const raw = localStorage.getItem(KEY(p));
    if (raw) return JSON.parse(raw) as AppData;
  } catch {
    /* fall through to empty start */
  }
  // Brand-new browser profile: empty books. The setup wizard fills
  // the details in; the demo books are only loaded from Settings.
  const d = emptyData(p);
  try {
    localStorage.setItem(KEY(p), JSON.stringify(d));
  } catch {
    /* storage unavailable */
  }
  return d;
}

/** Browser copy only — no seeding. Used to offer migration on first sign-in. */
function readLocalProfile(p: ProfileKey): AppData | null {
  try {
    const raw = localStorage.getItem(KEY(p));
    if (raw) return JSON.parse(raw) as AppData;
  } catch {
    /* ignore */
  }
  return null;
}

function monthLabel(iso: string): string {
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString("en-CA", { month: "short", year: "numeric" });
}

function dateLabel(iso: string): string {
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString("en-CA", { year: "numeric", month: "short", day: "numeric" });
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
    let out = q ? list.filter((x) => search(x).toLowerCase().includes(q)) : [...list];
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

function CashFlowChart({ data }: { data: { month: string; inn: number; out: number }[] }) {
  const W = 640;
  const H = 220;
  const PAD = 36;
  const max = Math.max(...data.flatMap((d) => [d.inn, d.out]), 1);
  const bw = (W - PAD * 2) / data.length;
  const barW = Math.min(34, bw / 2 - 6);
  const y = (v: number) => H - PAD - (v / max) * (H - PAD * 2);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-100" role="img" aria-label="Cash flow chart, money in versus money out by month">
      {[0.25, 0.5, 0.75, 1].map((f) => (
        <line key={f} x1={PAD} x2={W - PAD} y1={y(max * f)} y2={y(max * f)} stroke="var(--bs-border-color)" strokeWidth="1" />
      ))}
      {data.map((d, i) => {
        const x = PAD + i * bw + bw / 2;
        return (
          <g key={d.month}>
            <rect x={x - barW - 3} y={y(d.inn)} width={barW} height={H - PAD - y(d.inn)} fill="#198754" rx="3">
              <title>{`In: ${fmt(d.inn)}`}</title>
            </rect>
            <rect x={x + 3} y={y(d.out)} width={barW} height={H - PAD - y(d.out)} fill="#dc3545" rx="3">
              <title>{`Out: ${fmt(d.out)}`}</title>
            </rect>
            <text x={x} y={H - 12} textAnchor="middle" fontSize="11" fill="var(--app-muted)">
              {monthLabel(d.month + "-01")}
            </text>
            <text x={x - barW / 2 - 3} y={y(d.inn) - 4} textAnchor="middle" fontSize="10" fill="#198754" fontWeight="700">
              {fmt(d.inn)}
            </text>
            <text x={x + barW / 2 + 3} y={y(d.out) - 4} textAnchor="middle" fontSize="10" fill="#dc3545" fontWeight="700">
              {fmt(d.out)}
            </text>
          </g>
        );
      })}
    </svg>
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

function AuthCard({ onLocal }: { onLocal: () => void }) {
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
          // Signed in immediately (email confirmation off).
          return;
        }
        setNotice("Account created — check your email to confirm it, then sign in.");
      } else {
        const { error: err } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (err) throw err;
      }
    } catch (err) {
      setError(friendlyAuthError(err instanceof Error ? err.message : ""));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="container py-5" style={{ maxWidth: 480 }}>
      <div className="card p-4 shadow-sm">
        <h1 className="h4">Accounting &amp; Payroll</h1>
        <p className="text-muted">
          Sign in to keep your books in your account — synced across devices, safe if you clear the
          browser or change phones.
        </p>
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
        <button type="button" className="btn btn-outline-secondary w-100" onClick={onLocal}>
          Continue without an account — records stay in this browser only
        </button>
      </div>
    </main>
  );
}

export default function Home() {
  const [profile, setProfile] = useState<ProfileKey>("company");
  const [data, setData] = useState<AppData | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const [modal, setModal] = useState<ModalState | null>(null);
  const [doc, setDoc] = useState<DocState | null>(null);
  const [expandedRun, setExpandedRun] = useState<string | null>(null);
  const [toasts, setToasts] = useState<{ id: string; text: string; kind: string }[]>([]);
  const [theme, setTheme] = useState<"light" | "dark" | "auto">("auto");

  /* ---------- accounts (Supabase) ---------- */
  const [user, setUser] = useState<User | null>(null);
  const [authState, setAuthState] = useState<"loading" | "auth" | "ready">("loading");
  const [cloudStatus, setCloudStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [migration, setMigration] = useState<AppData | null>(null);
  const dataRef = useRef<AppData | null>(null);
  const userRef = useRef<User | null>(null);
  const profileRef = useRef<ProfileKey>(profile);
  const cloudTimer = useRef<number | null>(null);

  useEffect(() => {
    userRef.current = user;
  }, [user]);
  useEffect(() => {
    profileRef.current = profile;
  }, [profile]);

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

  /* Sign-in state: when Supabase is configured, the session decides whether
     the books come from the cloud or the browser. Without env vars the app
     stays in local mode and shows a "being set up" notice. */
  useEffect(() => {
    if (!supabaseConfigured || !supabase) {
      setAuthState("ready");
      return;
    }
    let cancelled = false;
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (cancelled) return;
      setUser(session?.user ?? null);
      setAuthState(session ? "ready" : "auth");
    });
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(session?.user ?? null);
      setAuthState(session ? "ready" : "auth");
    });
    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, []);

  const loadProfileData = async (p: ProfileKey, u: User | null) => {
    setData(null);
    setMigration(null);
    if (u && supabase) {
      try {
        const cloud = await loadCloudData(supabase, u.id, p);
        if (cloud) {
          dataRef.current = cloud;
          setData(cloud);
          try {
            localStorage.setItem(KEY(p), JSON.stringify(cloud));
          } catch {
            /* ignore */
          }
          setCloudStatus("saved");
          return;
        }
        // Fresh account: offer to move this browser's records in first.
        // Show EMPTY books behind the dialog — never the previous
        // account's browser-local books, which look like they already
        // belong to this new account before the user has chosen anything.
        const local = readLocalProfile(p);
        if (local && (local.invoices.length > 0 || local.bills.length > 0 || local.transactions.length > 0)) {
          const blank = emptyData(p);
          dataRef.current = blank;
          setData(blank);
          setMigration(local);
          return;
        }
        // Fresh account with nothing to move: empty books. The setup
        // wizard opens on top of them (see the auto-open effect below).
        const fresh = emptyData(p);
        dataRef.current = fresh;
        setData(fresh);
        await saveCloudData(supabase, u.id, p, fresh);
        setCloudStatus("saved");
      } catch (e) {
        showToast(e instanceof Error ? `Could not load your account data: ${e.message}` : "Could not load your account data.", "danger");
        setData(loadProfile(p));
      }
    } else {
      setData(loadProfile(p));
    }
  };

  const syncCloud = async () => {
    const db = supabase;
    const u = userRef.current;
    const snapshot = dataRef.current;
    if (!db || !u || !snapshot) return;
    try {
      const updated = await saveCloudData(db, u.id, profileRef.current, snapshot);
      // STALE-SYNC GUARD: saving takes seconds (13 tables), and the
      // user can keep working meanwhile. If a newer local save landed
      // while this one was in flight (Finish, Mark paid, Approve…),
      // dataRef.current is no longer this snapshot — applying the old
      // result here would silently undo the newer change (the first
      // Finish after Clear, reverted approvals and flickering pay-run
      // lists were all this bug). Discard it: the newer save scheduled
      // its own sync, which will carry the fresh data to the cloud.
      if (dataRef.current !== snapshot) return;
      dataRef.current = updated;
      setData(updated);
      try {
        localStorage.setItem(KEY(profileRef.current), JSON.stringify(updated));
      } catch {
        /* ignore */
      }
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

  const migrateLocal = async () => {
    if (!migration || !user || !supabase) return;
    setCloudStatus("saving");
    try {
      const updated = await saveCloudData(supabase, user.id, profile, migration);
      dataRef.current = updated;
      setData(updated);
      try {
        localStorage.setItem(KEY(profile), JSON.stringify(updated));
      } catch {
        /* ignore */
      }
      setCloudStatus("saved");
      setMigration(null);
      showToast("Your browser records are now in your account.");
    } catch (e) {
      setCloudStatus("error");
      showToast(e instanceof Error ? `Move failed: ${e.message}` : "Move failed.", "danger");
    }
  };

  const startFresh = async () => {
    if (!user || !supabase) return;
    // Start empty: blank books, then the setup wizard.
    const fresh = emptyData(profile);
    setCloudStatus("saving");
    try {
      await saveCloudData(supabase, user.id, profile, fresh);
      dataRef.current = fresh;
      setData(fresh);
      setCloudStatus("saved");
      setMigration(null);
      openWizardFor(fresh);
    } catch (e) {
      setCloudStatus("error");
      showToast(e instanceof Error ? `Could not start fresh: ${e.message}` : "Could not start fresh.", "danger");
    }
  };

  const signOut = async () => {
    if (supabase) await supabase.auth.signOut();
    setUser(null);
    setData(null);
    setAuthState("auth");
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
    // fire afterwards and resurrect the old books.
    if (cloudTimer.current) {
      window.clearTimeout(cloudTimer.current);
      cloudTimer.current = null;
    }
    const fresh = emptyData(profile);
    setCloudStatus("saving");
    try {
      if (user && supabase) {
        await clearCloudData(supabase, user.id, profile);
        await saveCloudData(supabase, user.id, profile, fresh);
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
    setToday(localToday());
    try {
      const t = localStorage.getItem("ap-theme");
      if (t === "light" || t === "dark" || t === "auto") setTheme(t);
    } catch {
      /* ignore */
    }
  }, []);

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

  useEffect(() => {
    if (authState === "loading") return;
    setTab("overview");
    setModal(null);
    setDoc(null);
    setBannerDismissed(false);
    void loadProfileData(profile, user);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile, authState]);

  const save = (next: AppData) => {
    setData(next);
    dataRef.current = next;
    try {
      localStorage.setItem(KEY(profile), JSON.stringify(next));
    } catch {
      // Most likely the ~5 MB localStorage quota — attached images are the
      // usual cause. The in-memory data still shows, but tell the user the
      // save did not stick so nothing is silently lost on reload.
      showToast("Couldn't save — browser storage is full. Remove some attached images and try again.", "danger");
    }
    // Cloud sync is debounced: every edit saves instantly in this browser
    // and syncs to the account ~1 second after the last change.
    if (user && supabase) {
      setCloudStatus("saving");
      if (cloudTimer.current) window.clearTimeout(cloudTimer.current);
      cloudTimer.current = window.setTimeout(() => void syncCloud(), 1200);
    }
  };

  const update = (fn: (d: AppData) => void, toastMsg?: string, toastKind: "success" | "danger" | "info" = "success") => {
    if (!data) return;
    const next = structuredClone(data);
    fn(next);
    save(next);
    if (toastMsg) showToast(toastMsg, toastKind);
  };

  /* ---------- chart-account resolution (by NAME, not hardcoded codes) ----------
     See lib/accounts.ts: the wizard numbers accounts by QuickBooks type
     range, so every posting below resolves the account by name in the
     LIVE chart (creating it when missing) instead of using seed-era
     codes that pointed at the wrong accounts or none at all. */
  const ledger = data?.ledger ?? [];
  const cash = useMemo(() => cashBalance(data?.accounts ?? [], ledger), [data, ledger]);

  const acctBalance = (code: string): number => accountBalance(data?.accounts ?? [], ledger, code);

  const openInvoices = useMemo(() => (data?.invoices ?? []).filter((i) => i.status !== "Paid"), [data]);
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
  const balanceByName = (name: string): number => balanceByNameLib(data?.accounts ?? [], ledger, name);

  const hstCollected = balanceByName("HST Payable");
  const hstItc = balanceByName("HST Receivable (ITC)");
  const hstOwing = round2(hstCollected - hstItc);
  const cppPayable = balanceByName("CPP Payable");
  const eiPayable = balanceByName("EI Payable");
  const incomeTaxPayable = balanceByName("Income Tax Payable");
  const deductionsPayable = round2(cppPayable + eiPayable + incomeTaxPayable);
  /** Next payroll remittance: the 15th of the month after the latest pay
      run — never a hard-coded demo date on fresh books. */
  const nextRemittance: string | null = useMemo(() => {
    if (!data || data.payRuns.length === 0) return null;
    const latest = [...data.payRuns].map((r) => r.date).sort().pop()!;
    const [y, m] = latest.split("-").map(Number);
    const d = new Date(y, m, 15); // month m (0-based m) = the month after
    return d.toLocaleDateString("en-CA", { month: "short", day: "numeric", year: "numeric" });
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

  const reverseRef = (d: AppData, ref: string, date: string, note: string) => {
    const orig = d.ledger.filter((l) => l.ref === ref);
    for (const l of orig) {
      d.ledger.push({
        id: uid("le"),
        date,
        description: `Reversal — ${note}`,
        account: l.account,
        debit: l.credit,
        credit: l.debit,
        ref: ref + "-REV",
      });
    }
  };

  // Placeholder until the mount effect below sets the real local date —
  // calling new Date() during render breaks the static prerender.
  const [today, setToday] = useState("");

  if (authState === "loading") {
    return (
      <main className="container py-5">
        <p className="text-muted">Loading…</p>
      </main>
    );
  }

  if (authState === "auth") {
    return <AuthCard onLocal={() => setAuthState("ready")} />;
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

  const invRows = invSort.apply(
    data.invoices,
    (i) => `${i.number} ${data.customers.find((c) => c.id === i.customerId)?.name ?? ""} ${i.status}`,
    (i, k) => (k === "date" ? i.date : k === "total" ? i.total : k === "subtotal" ? i.subtotal : i.number)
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

  const NAV: [Tab, string][] = [
    ["overview", "Overview"],
    ["sales", "Sales"],
    ["expenses", "Expenses"],
    ["books", "Books"],
    ["payroll", "Payroll"],
    ["reports", "Reports"],
    ["setup", "Setup"],
  ];

  return (
    <main className="app-shell d-flex">
      <aside className="sidebar d-none d-lg-flex flex-column p-3">
        <div className="mb-4">
          <div className="h5 mb-0">Accounting &amp; Payroll</div>
          <small className="opacity-75">{displayName}</small>
        </div>
        <nav className="nav flex-column gap-1" aria-label="Sections">
          {NAV.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`nav-link text-start ${tab === key ? "active" : ""}`}
              onClick={() => setTab(key)}
              aria-current={tab === key ? "page" : undefined}
            >
              {label}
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
              {supabaseConfigured && user && (
                <>
                  <span className="small text-muted d-none d-md-inline" title={user.email}>
                    {user.email}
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
                      {cloudStatus === "saving" ? "Syncing…" : cloudStatus === "error" ? "Sync failed — saved in this browser" : "✓ Synced to your account"}
                    </span>
                  )}
                  <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => void signOut()}>
                    Sign out
                  </button>
                </>
              )}
              {supabaseConfigured && !user && (
                <button type="button" className="btn btn-sm btn-outline-primary" onClick={() => setAuthState("auth")}>
                  Sign in
                </button>
              )}
              <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => setTab("setup")}>
                Company &amp; Personal details
              </button>
            </div>
          </div>
          <div className="container-fluid d-lg-none mt-2">
            <nav className="mobile-nav d-flex gap-1" aria-label="Sections">
              {NAV.map(([key, label]) => (
                <button key={key} type="button" className={`nav-link ${tab === key ? "active" : ""}`} onClick={() => setTab(key)}>
                  {label}
                </button>
              ))}
            </nav>
          </div>
        </div>

        <div className="container-fluid container-lg py-3">
          <p className="text-muted small mb-3">
            {profile === "company"
              ? "Company bookkeeping for " + displayName + ". "
              : "Personal bookkeeping — your own money, kept separate from the company. "}
            {user
              ? `Saved to your account (${user.email}) and synced across devices. `
              : !supabaseConfigured
                ? "Everything is saved in this browser only (localStorage). Account sign-in is being set up — your records will move to your account when it's ready. "
                : "Everything is saved in this browser only (localStorage) until you sign in. "}
            {isFreshBooks(data)
              ? "Your books start empty — finish the setup above, or add your first record."
              : "Edit or delete any row, and add your own."}{" "}
            Payroll tax figures are estimates from simplified CRA brackets; verify before remitting.
          </p>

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
          <section>
            <div className="row g-3 mb-4">
              <div className="col-md-3">
                <div className="card kpi-card h-100">
                  <div className="card-body">
                    <div className="text-muted small">Cash balance</div>
                    <div className="h4 mb-0">{fmt(cash)}</div>
                    <Sparkline data={cashFlow.map((m) => round2(m.inn - m.out))} color="#198754" />
                    <div className="text-muted small">Bank account (1000) · monthly net cash trend</div>
                  </div>
                </div>
              </div>
              <div className="col-md-3">
                <div className="card kpi-card h-100">
                  <div className="card-body">
                    <div className="text-muted small">Next payroll</div>
                    <div className="h4 mb-0">{nextRun ? fmt(nextRun.net) : "—"}</div>
                    <div className="text-muted small">
                      {nextRun ? `${nextRun.period} · gross ${fmt(nextRun.gross)} · ${nextRun.status}` : "No upcoming pay run"}
                    </div>
                    {nextRun && cash > 0 && (
                      <div className="progress progress-thin mt-2" role="progressbar" aria-valuenow={Math.round((nextRun.net / cash) * 100)} aria-valuemin={0} aria-valuemax={100} aria-label="Next payroll as share of cash">
                        <div className="progress-bar bg-warning" style={{ width: `${Math.min(100, (nextRun.net / cash) * 100)}%` }} />
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div className="col-md-3">
                <div className="card kpi-card h-100">
                  <div className="card-body">
                    <div className="text-muted small">Cash buffer</div>
                    <div className="h4 mb-0">{fmt(cashBuffer)}</div>
                    <div className="text-muted small">Cash after open bills + next payroll</div>
                    {cash > 0 && (
                      <div className="progress progress-thin mt-2" role="progressbar" aria-valuenow={Math.round(Math.max(0, Math.min(100, (cashBuffer / cash) * 100)))} aria-valuemin={0} aria-valuemax={100} aria-label="Cash buffer as share of cash">
                        <div className="progress-bar bg-success" style={{ width: `${Math.max(0, Math.min(100, (cashBuffer / cash) * 100))}%` }} />
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div className="col-md-3">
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
                        <div className="progress progress-thin mt-2" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Share of invoiced amounts collected">
                          <div className="progress-bar" style={{ width: `${pct}%` }} />
                        </div>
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
                    <h2 className="h6">Cash flow — money in vs money out</h2>
                    {cashFlow.length === 0 ? (
                      <p className="text-muted">No cash movements yet.</p>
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
                      <dt className="col-7">HST collected</dt>
                      <dd className="col-5 text-end">{fmt(hstCollected)}</dd>
                      <dt className="col-7">HST paid (input tax credits)</dt>
                      <dd className="col-5 text-end">{fmt(hstItc)}</dd>
                      <dt className="col-7 fw-bold">HST net owing</dt>
                      <dd className="col-5 text-end fw-bold">{fmt(hstOwing)}</dd>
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
              <h2 className="h5 mb-0">Invoices</h2>
              <span className="d-flex gap-2 align-items-center">
                <SearchBox value={invSort.query} onChange={invSort.setQuery} placeholder="Search invoices…" />
                <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "import-records" })}>
                  Import records
                </button>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setModal({ kind: "invoice" })}>
                  + Add invoice
                </button>
              </span>
            </div>
            <div className="card mb-4">
              <div className="table-responsive">
                <table className="table table-hover mb-0">
                  <thead>
                    <tr>
                      <SortTh label="Invoice" k="number" sortKey={invSort.sortKey} sortDir={invSort.sortDir} onSort={invSort.toggleSort} />
                      <th>Customer</th>
                      <SortTh label="Date" k="date" sortKey={invSort.sortKey} sortDir={invSort.sortDir} onSort={invSort.toggleSort} />
                      <th>Due</th>
                      <th className="text-end">Subtotal</th>
                      <th className="text-end">HST 13%</th>
                      <SortTh label="Total" k="total" sortKey={invSort.sortKey} sortDir={invSort.sortDir} onSort={invSort.toggleSort} className="text-end" />
                      <th>Status</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {invRows.map((inv) => {
                      const cust = data.customers.find((c) => c.id === inv.customerId);
                      return (
                        <tr key={inv.id}>
                          <td>
                            {inv.number}
                            {(inv.attachments?.length ?? 0) > 0 && (
                              <span className="badge bg-secondary ms-1" title={`${inv.attachments.length} image${inv.attachments.length === 1 ? "" : "s"} attached`}>
                                📎 {inv.attachments.length}
                              </span>
                            )}
                          </td>
                          <td>{cust?.name ?? "—"}</td>
                          <td>{dateLabel(inv.date)}</td>
                          <td>{dateLabel(inv.dueDate)}</td>
                          <td className="text-end">{fmt(inv.subtotal)}</td>
                          <td className="text-end">{fmt(inv.hst)}</td>
                          <td className="text-end fw-bold">{fmt(inv.total)}</td>
                          <td>
                            <span className={`badge ${inv.status === "Paid" ? "bg-success" : "bg-warning text-dark"}`}>
                              {inv.status}
                            </span>
                          </td>
                          <td className="text-nowrap">
                            <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setDoc({ kind: "invoice", id: inv.id })}>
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
                                onClick={() =>
                                  update(
                                    (d2) => {
                                      const x = d2.invoices.find((i) => i.id === inv.id);
                                      if (!x) return;
                                      x.status = "Paid";
                                      postEntries(d2, [
                                        { date: today, description: `Payment received — ${x.number}`, account: bankLabel(d2), debit: x.total, credit: 0, ref: x.number },
                                        { date: today, description: `Payment received — ${x.number}`, account: receivablesLabel(d2), debit: 0, credit: x.total, ref: x.number },
                                      ]);
                                    },
                                    `Invoice ${inv.number} marked paid — ${fmt(inv.total)} received.`
                                  )
                                }
                              >
                                Mark paid
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-sm btn-outline-danger"
                              onClick={() =>
                                update(
                                  (d2) => {
                                    reverseRef(d2, inv.number, today, `delete invoice ${inv.number}`);
                                    d2.invoices = d2.invoices.filter((i) => i.id !== inv.id);
                                  },
                                  `Invoice ${inv.number} deleted — ledger entries reversed.`,
                                  "danger"
                                )
                              }
                            >
                              Delete
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                    {invRows.length === 0 && (
                      <tr>
                        <td colSpan={9} className="text-muted text-center py-3">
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

            <div className="row g-3">
              <div className="col-md-6">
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
                          </small>
                        </span>
                        <span className="text-nowrap">
                          <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setModal({ kind: "customer", id: c.id })}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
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
              </div>
              <div className="col-md-6">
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
                            {p.description} · {p.taxable ? "HST applies" : "No HST"}
                          </small>
                        </span>
                        <span className="text-nowrap">
                          <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setModal({ kind: "product", id: p.id })}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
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
              </div>
            </div>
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
                <table className="table table-hover mb-0">
                  <thead>
                    <tr>
                      <SortTh label="Bill" k="number" sortKey={billSort.sortKey} sortDir={billSort.sortDir} onSort={billSort.toggleSort} />
                      <th>Vendor</th>
                      <SortTh label="Date" k="date" sortKey={billSort.sortKey} sortDir={billSort.sortDir} onSort={billSort.toggleSort} />
                      <th>Description</th>
                      <th className="text-end">Subtotal</th>
                      <th className="text-end">HST 13%</th>
                      <SortTh label="Total" k="total" sortKey={billSort.sortKey} sortDir={billSort.sortDir} onSort={billSort.toggleSort} className="text-end" />
                      <th>Status</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {billRows.map((b) => {
                      const vend = data.vendors.find((v) => v.id === b.vendorId);
                      return (
                        <tr key={b.id}>
                          <td>
                            {b.number}
                            {(b.attachments?.length ?? 0) > 0 && (
                              <span className="badge bg-secondary ms-1" title={`${b.attachments.length} image${b.attachments.length === 1 ? "" : "s"} attached`}>
                                📎 {b.attachments.length}
                              </span>
                            )}
                          </td>
                          <td>{vend?.name ?? "—"}</td>
                          <td>{dateLabel(b.date)}</td>
                          <td>{b.description}</td>
                          <td className="text-end">{fmt(b.subtotal)}</td>
                          <td className="text-end">{fmt(b.hst)}</td>
                          <td className="text-end fw-bold">{fmt(b.total)}</td>
                          <td>
                            <span className={`badge ${b.status === "Paid" ? "bg-success" : "bg-warning text-dark"}`}>{b.status}</span>
                          </td>
                          <td className="text-nowrap">
                            <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setDoc({ kind: "bill", id: b.id })}>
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
                                onClick={() =>
                                  update(
                                    (d2) => {
                                      const x = d2.bills.find((i) => i.id === b.id);
                                      if (!x) return;
                                      x.status = "Paid";
                                      postEntries(d2, [
                                        { date: today, description: `Bill paid — ${x.number}`, account: payablesLabel(d2), debit: x.total, credit: 0, ref: x.number },
                                        { date: today, description: `Bill paid — ${x.number}`, account: bankLabel(d2), debit: 0, credit: x.total, ref: x.number },
                                      ]);
                                    },
                                    `Bill ${b.number} paid — ${fmt(b.total)}.`
                                  )
                                }
                              >
                                Pay
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-sm btn-outline-danger"
                              onClick={() =>
                                update(
                                  (d2) => {
                                    reverseRef(d2, b.number, today, `delete bill ${b.number}`);
                                    d2.bills = d2.bills.filter((i) => i.id !== b.id);
                                  },
                                  `Bill ${b.number} deleted — ledger entries reversed.`,
                                  "danger"
                                )
                              }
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
                          </small>
                        </span>
                        <span className="text-nowrap">
                          <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setModal({ kind: "expense", id: e.id })}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
                            onClick={() =>
                              update((d2) => {
                                reverseRef(d2, e.id, today, `delete expense ${e.description}`);
                                d2.expenses = d2.expenses.filter((x) => x.id !== e.id);
                              })
                            }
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
              <h2 className="h5 mb-0">Chart of accounts</h2>
              <span className="d-flex gap-2 align-items-center flex-wrap">
                <SearchBox value={acctSort.query} onChange={acctSort.setQuery} placeholder="Search accounts…" />
                <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "statement-import" })}>
                  Import bank statement
                </button>
                <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setModal({ kind: "txn" })}>
                  + Add transaction
                </button>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setModal({ kind: "account" })}>
                  + Add account
                </button>
              </span>
            </div>
            <div className="card mb-4">
              <div className="table-responsive">
                <table className="table table-hover mb-0">
                  <thead>
                    <tr>
                      <th>Code</th>
                      <th>Account</th>
                      <th>Type</th>
                      <th className="text-end">Balance</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {acctRows.map((a) => (
                      <tr key={a.id}>
                        <td>{a.code}</td>
                        <td>{a.name}</td>
                        <td>{a.type}</td>
                        <td className="text-end">{fmt(acctBalance(a.code))}</td>
                        <td className="text-nowrap">
                          <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setModal({ kind: "account", id: a.id })}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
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
                <table className="table table-hover mb-0">
                  <thead>
                    <tr>
                      <SortTh label="Date" k="date" sortKey={ledgerSort.sortKey} sortDir={ledgerSort.sortDir} onSort={ledgerSort.toggleSort} />
                      <th>Description</th>
                      <th>Account</th>
                      <SortTh label="Debit" k="debit" sortKey={ledgerSort.sortKey} sortDir={ledgerSort.sortDir} onSort={ledgerSort.toggleSort} className="text-end" />
                      <SortTh label="Credit" k="credit" sortKey={ledgerSort.sortKey} sortDir={ledgerSort.sortDir} onSort={ledgerSort.toggleSort} className="text-end" />
                      <th>Ref</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledgerRows.map((l) => (
                        <tr key={l.id}>
                          <td>{dateLabel(l.date)}</td>
                          <td>{l.description}</td>
                          <td>{l.account}</td>
                          <td className="text-end">{l.debit > 0 ? fmt(l.debit) : ""}</td>
                          <td className="text-end">{l.credit > 0 ? fmt(l.credit) : ""}</td>
                          <td className="text-muted small">{l.ref}</td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>

            {data.transactions.length > 0 && (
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
                          onClick={() =>
                            update((d2) => {
                              reverseRef(d2, t.id, today, `delete transaction ${t.description}`);
                              d2.transactions = d2.transactions.filter((x) => x.id !== t.id);
                            })
                          }
                        >
                          Delete
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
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
                  Deductions use simplified 2026 CPP (5.95%), EI (1.64%) and
                  federal + Ontario brackets — estimates only; confirm against CRA payroll tables before remitting.
                  Contractors have no CPP/EI/tax withheld.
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
                <table className="table table-hover mb-0">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Role</th>
                      <th>Type</th>
                      <th className="text-end">Pay (monthly)</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {empRows.map((e) => (
                      <tr key={e.id}>
                        <td>
                          {e.name}
                          <br />
                          <small className="text-muted">{e.email}</small>
                        </td>
                        <td>{e.role}</td>
                        <td>{e.type === "salary" ? "Salary" : e.type === "hourly" ? `Hourly (${e.hours}h × ${fmt(e.hourlyRate)})` : "Contractor"}</td>
                        <td className="text-end">{fmt(grossFor(e))}</td>
                        <td className="text-nowrap">
                          <button type="button" className="btn btn-sm btn-outline-secondary me-1" onClick={() => setModal({ kind: "employee", id: e.id })}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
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
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={data.employees.length === 0}
                onClick={() =>
                  update((d2) => {
                    const n = d2.payRuns.length + 1;
                    const stubs = d2.employees.map(stubFor);
                    const gross = round2(stubs.reduce((s, x) => s + x.gross, 0));
                    const net = round2(stubs.reduce((s, x) => s + x.net, 0));
                    d2.payRuns.push({
                      id: uid("pr"),
                      period: `Pay run ${n} — ${new Date().toLocaleDateString("en-CA", { month: "long", year: "numeric" })}`,
                      date: today,
                      status: "Draft",
                      stubs,
                      gross,
                      net,
                    });
                  })
                }
              >
                + New pay run
              </button>
            </div>
            {data.payRuns.map((run) => {
              const nextStatus: Record<string, string> = { Draft: "Review", Review: "Approved", Approved: "Paid" };
              const expanded = expandedRun === run.id;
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
                            onClick={() =>
                              update((d2) => {
                                const r = d2.payRuns.find((x) => x.id === run.id);
                                if (!r) return;
                                const ns = nextStatus[r.status];
                                if (!ns) return;
                                r.status = ns as PayRun["status"];
                                if (ns === "Paid") {
                                  const postDate = r.date || today;
                                  const salaries = round2(
                                    r.stubs
                                      .filter((s) => d2.employees.find((e) => e.id === s.employeeId)?.type !== "contractor")
                                      .reduce((s, x) => s + x.gross, 0)
                                  );
                                  const contractor = round2(r.gross - salaries);
                                  const cpp = round2(r.stubs.reduce((s, x) => s + x.cpp, 0));
                                  const ei = round2(r.stubs.reduce((s, x) => s + x.ei, 0));
                                  const tax = round2(r.stubs.reduce((s, x) => s + x.fedTax + x.provTax, 0));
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
                                  addPayLine("CPP Payable", "Liability", "Other Current Liability", 0, cpp, `Payroll — ${r.period}`);
                                  addPayLine("EI Payable", "Liability", "Other Current Liability", 0, ei, `Payroll — ${r.period}`);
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
                              })
                            }
                          >
                            {run.status === "Approved" ? "Mark paid — post to ledger" : `Move to ${nextStatus[run.status]}`}
                          </button>
                        )}
                        {run.status !== "Paid" && (
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
                            onClick={() => update((d2) => { d2.payRuns = d2.payRuns.filter((x) => x.id !== run.id); })}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </div>
                    {expanded && (
                      <div className="table-responsive mt-3">
                        <table className="table table-sm mb-0">
                          <thead>
                            <tr>
                              <th>Employee</th>
                              <th className="text-end">Gross</th>
                              <th className="text-end">CPP</th>
                              <th className="text-end">EI</th>
                              <th className="text-end">Fed tax</th>
                              <th className="text-end">ON tax</th>
                              <th className="text-end">Net</th>
                              <th></th>
                            </tr>
                          </thead>
                          <tbody>
                            {run.stubs.map((s) => (
                              <tr key={s.employeeId}>
                                <td>{s.name}</td>
                                <td className="text-end">{fmt(s.gross)}</td>
                                <td className="text-end">{fmt(s.cpp)}</td>
                                <td className="text-end">{fmt(s.ei)}</td>
                                <td className="text-end">{fmt(s.fedTax)}</td>
                                <td className="text-end">{fmt(s.provTax)}</td>
                                <td className="text-end fw-bold">{fmt(s.net)}</td>
                                <td>
                                  <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => setDoc({ kind: "stub", runId: run.id, employeeId: s.employeeId })}>
                                    Pay stub
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
            {data.payRuns.length === 0 && <p className="text-muted">No pay runs yet.</p>}
          </section>
        )}

        {tab === "reports" && (
          <section>
            <div className="row g-3">
              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h2 className="h5">Profit &amp; loss</h2>
                    <p className="text-muted small">From the general ledger.</p>
                    <table className="table table-sm">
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
              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h2 className="h5">Balance sheet snapshot</h2>
                    <p className="text-muted small">Assets should equal liabilities + equity + net income.</p>
                    <table className="table table-sm">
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

            <div className="row g-3 mt-1">
              <div className="col-md-6">
                <div className="card h-100">
                  <div className="card-body">
                    <h2 className="h5">GST / HST summary</h2>
                    <dl className="row mb-0">
                      <dt className="col-7">HST collected on sales (13%)</dt>
                      <dd className="col-5 text-end">{fmt(hstCollected)}</dd>
                      <dt className="col-7">HST paid on purchases (ITCs)</dt>
                      <dd className="col-5 text-end">{fmt(hstItc)}</dd>
                      <dt className="col-7 fw-bold">Net HST owing</dt>
                      <dd className="col-5 text-end fw-bold">{fmt(hstOwing)}</dd>
                    </dl>
                    <p className="text-muted small mt-2 mb-0">
                      Ontario HST at 13%. File and remit per your CRA schedule.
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
                    <table className="table table-sm mb-0">
                      <thead>
                        <tr>
                          <th>Employee</th>
                          <th className="text-end">Gross</th>
                          <th className="text-end">CPP</th>
                          <th className="text-end">EI</th>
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
                              <td>{e.name}</td>
                              <td className="text-end">{fmt(gross)}</td>
                              <td className="text-end">{fmt(cpp)}</td>
                              <td className="text-end">{fmt(ei)}</td>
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
                    userId={user?.id ?? null}
                    onChange={(docs) => update((d2) => { d2.details.incorporationDocs = docs; }, "Documents updated.")}
                  />
                </div>
              </div>
            )}
            <DemoDataCard
              onLoad={() => {
                const fresh = profile === "company" ? seedCompany() : seedPersonal();
                save(fresh);
                showToast("Demo data loaded — it replaced the current books for this profile.");
              }}
            />
            <ClearDataCard onClear={() => void clearAllData()} />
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
          onClose={() => setModal(null)}
          onAddCustomer={(c) =>
            update((d2) => {
              if (!d2.customers.some((x) => x.id === c.id)) d2.customers.push(c);
            })
          }
          onSave={(vals) => {
            update((d2) => {
              if (modal.id) {
                const old = d2.invoices.find((i) => i.id === modal.id);
                if (!old) return;
                reverseRef(d2, old.number, today, `edit invoice ${old.number}`);
                const next: Invoice = { ...old, ...vals };
                d2.invoices = d2.invoices.map((i) => (i.id === modal.id ? next : i));
                const custName = d2.customers.find((c) => c.id === next.customerId)?.name ?? "";
                postEntries(d2, [
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: receivablesLabel(d2), debit: next.total, credit: 0, ref: next.number },
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: revenueLabel(d2, next.lines[0]?.desc ?? ""), debit: 0, credit: next.subtotal, ref: next.number },
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: hstPayableLabel(d2), debit: 0, credit: next.hst, ref: next.number },
                ]);
              } else {
                const nums = d2.invoices.map((i) => parseInt(i.number.replace(/\D/g, ""), 10) || 0);
                const number = `INV-${Math.max(1000, ...nums) + 1}`;
                const custName = d2.customers.find((c) => c.id === vals.customerId)?.name ?? "";
                const next: Invoice = { id: uid("inv"), number, status: "Unpaid", ...vals };
                d2.invoices.push(next);
                postEntries(d2, [
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: receivablesLabel(d2), debit: next.total, credit: 0, ref: next.number },
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: revenueLabel(d2, next.lines[0]?.desc ?? ""), debit: 0, credit: next.subtotal, ref: next.number },
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: hstPayableLabel(d2), debit: 0, credit: next.hst, ref: next.number },
                ]);
              }
            }, "Invoice saved — posted to the ledger.");
            setModal(null);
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
          onClose={() => setModal(null)}
          onAddVendor={(v) =>
            update((d2) => {
              if (!d2.vendors.some((x) => x.id === v.id)) d2.vendors.push(v);
            })
          }
          onSave={(vals) => {
            update((d2) => {
              if (modal.id) {
                const old = d2.bills.find((b) => b.id === modal.id);
                if (!old) return;
                reverseRef(d2, old.number, today, `edit bill ${old.number}`);
                const next: Bill = { ...old, ...vals };
                d2.bills = d2.bills.map((b) => (b.id === modal.id ? next : b));
                const vendName = d2.vendors.find((v) => v.id === next.vendorId)?.name ?? "";
                postEntries(d2, [
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: next.expenseAccount, debit: next.subtotal, credit: 0, ref: next.number },
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: hstReceivableLabel(d2), debit: next.hst, credit: 0, ref: next.number },
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: payablesLabel(d2), debit: 0, credit: next.total, ref: next.number },
                ]);
              } else {
                const nums = d2.bills.map((b) => parseInt(b.number.replace(/\D/g, ""), 10) || 0);
                const number = `BILL-${Math.max(2000, ...nums) + 1}`;
                const vendName = d2.vendors.find((v) => v.id === vals.vendorId)?.name ?? "";
                const next: Bill = { id: uid("bil"), number, status: "Unpaid", ...vals };
                d2.bills.push(next);
                postEntries(d2, [
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: next.expenseAccount, debit: next.subtotal, credit: 0, ref: next.number },
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: hstReceivableLabel(d2), debit: next.hst, credit: 0, ref: next.number },
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: payablesLabel(d2), debit: 0, credit: next.total, ref: next.number },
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
          onClose={() => setModal(null)}
          onSave={(vals) => {
            update((d2) => {
              const post = (ex: Expense) =>
                postEntries(d2, [
                  { date: ex.date, description: ex.description, account: ex.account, debit: ex.amount, credit: 0, ref: ex.id },
                  { date: ex.date, description: ex.description, account: bankLabel(d2), debit: 0, credit: ex.amount, ref: ex.id },
                ]);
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

    {modal?.kind === "statement-import" && (
      <StatementImportModal
        incomeAccounts={data.accounts.filter((a) => a.type === "Income").map((a) => `${a.code} ${a.name}`)}
        expenseAccounts={data.accounts.filter((a) => a.type === "Expense").map((a) => `${a.code} ${a.name}`)}
        onClose={() => setModal(null)}
        onImport={(txns) => {
          update((d2) => {
            for (const v of txns) {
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
          }, `Imported ${txns.length} bank transaction${txns.length === 1 ? "" : "s"} — posted to the ledger.`);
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
        onClose={() => setModal(null)}
        onImport={(cands, source) => {
          update((d2) => {
            for (const c of cands) {
              if (c.kind === "invoice") {
                let cust = d2.customers.find((x) => x.name.toLowerCase() === c.party.toLowerCase());
                if (!cust && c.party) {
                  cust = { id: uid("c"), name: c.party, email: "", phone: "", address: "" };
                  d2.customers.push(cust);
                }
                const nums = d2.invoices.map((i) => parseInt(i.number.replace(/\D/g, ""), 10) || 0);
                const number = `INV-${Math.max(1000, ...nums) + 1}`;
                const subtotal = round2(c.subtotal);
                const hst = round2(subtotal * HST_RATE);
                const total = round2(subtotal + hst);
                const desc = c.number ? `[#${c.number}] ${c.description}` : c.description;
                const next: Invoice = { id: uid("inv"), number, customerId: cust?.id ?? "", date: c.date, dueDate: c.date, lines: [{ desc, qty: 1, rate: subtotal }], subtotal, hst, total, status: c.status, attachments: [], source };
                d2.invoices.push(next);
                const custName = cust?.name ?? "";
                postEntries(d2, [
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: receivablesLabel(d2), debit: next.total, credit: 0, ref: next.number },
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: revenueLabel(d2, desc), debit: 0, credit: next.subtotal, ref: next.number },
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: hstPayableLabel(d2), debit: 0, credit: next.hst, ref: next.number },
                ]);
                if (c.status === "Paid") {
                  postEntries(d2, [
                    { date: next.date, description: `Payment received — ${next.number}`, account: bankLabel(d2), debit: next.total, credit: 0, ref: next.number },
                    { date: next.date, description: `Payment received — ${next.number}`, account: receivablesLabel(d2), debit: 0, credit: next.total, ref: next.number },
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
                const hst = round2(subtotal * HST_RATE);
                const total = round2(subtotal + hst);
                const desc = c.number ? `[#${c.number}] ${c.description}` : c.description;
                const expAcct = d2.accounts.find((a) => a.type === "Expense") ? `${d2.accounts.find((a) => a.type === "Expense")!.code} ${d2.accounts.find((a) => a.type === "Expense")!.name}` : "";
                const next: Bill = { id: uid("bil"), number, vendorId: vend?.id ?? "", date: c.date, dueDate: c.date, description: desc, subtotal, hst, total, status: c.status, expenseAccount: expAcct, attachments: [], source };
                d2.bills.push(next);
                const vendName = vend?.name ?? "";
                postEntries(d2, [
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: next.expenseAccount, debit: next.subtotal, credit: 0, ref: next.number },
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: hstReceivableLabel(d2), debit: next.hst, credit: 0, ref: next.number },
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: payablesLabel(d2), debit: 0, credit: next.total, ref: next.number },
                ]);
                if (c.status === "Paid") {
                  postEntries(d2, [
                    { date: next.date, description: `Bill paid — ${next.number}`, account: payablesLabel(d2), debit: next.total, credit: 0, ref: next.number },
                    { date: next.date, description: `Bill paid — ${next.number}`, account: bankLabel(d2), debit: 0, credit: next.total, ref: next.number },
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

    {migration && user && (
      <Modal title="Move your browser records into your account?" onClose={() => setMigration(null)}>
        <p>
          We found books saved in this browser — {migration.invoices.length} invoices, {migration.bills.length} bills
          and {migration.transactions.length} quick transactions. Move them into {user.email} so they sync across
          devices? Starting fresh gives you empty books and the setup wizard instead.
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
        return <InvoiceDoc inv={inv} customer={cust} details={data.details} onClose={() => setDoc(null)} />;
      })()}

    {doc?.kind === "bill" &&
      (() => {
        const b = data.bills.find((x) => x.id === doc.id);
        if (!b) return null;
        const vend = data.vendors.find((v) => v.id === b.vendorId);
        return <BillDoc bill={b} vendor={vend} details={data.details} onClose={() => setDoc(null)} />;
      })()}

    {doc?.kind === "stub" &&
      (() => {
        const run = data.payRuns.find((r) => r.id === doc.runId);
        const stub = run?.stubs.find((s) => s.employeeId === doc.employeeId);
        if (!run || !stub) return null;
        return <StubDoc run={run} stub={stub} details={data.details} onClose={() => setDoc(null)} />;
      })()}

    {showWizard && wizardDraft && (
      <OnboardingWizard
        key={`${profile}-${user?.id ?? "local"}-${wizardReset}`}
        profile={profile}
        draft={wizardDraft}
        existingAccounts={data.accounts}
        userId={user?.id ?? null}
        initialStep={wizardStep}
        hasExistingBooks={!isFreshBooks(data)}
        onboardingDone={data.details.onboardingDone}
        onClearAll={clearAllData}
        onSaveDraft={saveWizardDraft}
        onFinish={finishWizard}
        onExit={exitWizard}
        hintDismissed={wizardHintDismissed}
        onDismissHint={() => setWizardHintDismissed(true)}
      />
    )}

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
    </main>
  );
}

/* ================= form + document components ================= */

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
  ocrText: string;
}

function OcrReviewModal({
  kind,
  imageName,
  imageDataUrl,
  parsed,
  parties,
  partyLabel,
  onConfirm,
  onClose,
}: {
  kind: "bill" | "invoice";
  imageName: string;
  imageDataUrl: string;
  parsed: ParsedInvoiceDoc;
  parties: { id: string; name: string }[];
  partyLabel: "Vendor" | "Customer";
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
  const [lines, setLines] = useState<InvoiceLine[]>(
    parsed.lines.length > 0
      ? parsed.lines.map((l) => ({ desc: l.desc, qty: l.qty, rate: l.rate }))
      : [{ desc: parsed.description.value || "Item", qty: 1, rate: parsed.total.value || 0 }]
  );
  const [subtotalStr, setSubtotalStr] = useState(String(parsed.subtotal.value || parsed.total.value || 0));
  const [amountPaidStr, setAmountPaidStr] = useState(parsed.amountPaid.value > 0 ? String(parsed.amountPaid.value) : "");
  const [paymentMethod, setPaymentMethod] = useState(parsed.paymentMethod.value);
  const [showRaw, setShowRaw] = useState(false);
  const [err, setErr] = useState("");

  const isBill = kind === "bill";
  const lineSubtotal = round2(lines.reduce((s, l) => s + l.qty * l.rate, 0));
  const effSubtotal = isBill ? parseFloat(subtotalStr) || 0 : lineSubtotal;
  const hstCalc = round2(effSubtotal * HST_RATE);
  const totalCalc = round2(effSubtotal + hstCalc);
  const amountPaid = parseFloat(amountPaidStr) || 0;
  const paymentNote = amountPaid > 0 ? ` — Paid ${fmt(amountPaid)}${paymentMethod ? ` via ${paymentMethod}` : ""}` : "";
  const finalDescription = isBill
    ? `${number ? `[#${number}] ` : ""}${description}${paymentNote}`.trim()
    : description;
  const ocrTotalMismatch = parsed.total.value > 0 && Math.abs(parsed.total.value - totalCalc) > 0.02;

  const setLine = (i: number, patch: Partial<InvoiceLine>) =>
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));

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
    if (effSubtotal <= 0) {
      setErr(isBill ? "Enter a subtotal greater than $0." : "Add at least one line with an amount.");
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
      ocrText: parsed.rawText,
    });
  };

  return (
    <div className="modal-backdrop-custom no-print" role="presentation" style={{ zIndex: 1070 }}>
      <div className="modal-card wide p-4" role="dialog" aria-modal="true" aria-label="Review what was read from the image" onClick={(e) => e.stopPropagation()}>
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
                <label className="form-label">{partyLabel} <ConfBadge c={parsed.vendor.confidence} /></label>
                <select className="form-select mb-1" value={partySel} onChange={(e) => setPartySel(e.target.value)}>
                  {parties.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                  <option value="__new__">+ New {partyLabel.toLowerCase()}…</option>
                </select>
                {partySel === "__new__" && (
                  <input className="form-control" value={partyName} onChange={(e) => setPartyName(e.target.value)} placeholder={`${partyLabel} name`} />
                )}
                {partySel !== "__new__" && <small className="text-muted">Will use the existing {partyLabel.toLowerCase()}.</small>}
              </div>
              <div className="col-md-6">
                <label className="form-label">Document number <ConfBadge c={parsed.number.confidence} /></label>
                <input className="form-control" value={number} onChange={(e) => setNumber(e.target.value)} placeholder="e.g. INV-1234" />
                <small className="text-muted">{isBill ? "Saved at the start of the description." : "The app numbers invoices itself; the document number is kept with the image."}</small>
              </div>
              <div className="col-md-6">
                <label className="form-label">Date <ConfBadge c={parsed.date.confidence} /></label>
                <input type="date" className="form-control" value={date} onChange={(e) => setDate(e.target.value)} />
                {parsed.date.note && <small className="text-warning d-block">{parsed.date.note}</small>}
              </div>
              <div className="col-md-6">
                <label className="form-label">Due date <ConfBadge c={parsed.dueDate.confidence} /></label>
                <input type="date" className="form-control" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
              </div>
              <div className="col-12">
                <label className="form-label">Description</label>
                <input className="form-control" value={description} onChange={(e) => setDescription(e.target.value)} />
              </div>
              {isBill ? (
                <div className="col-md-6">
                  <label className="form-label">Subtotal (before HST) <ConfBadge c={parsed.subtotal.confidence} /></label>
                  <input type="number" min="0" step="0.01" className="form-control" value={subtotalStr} onChange={(e) => setSubtotalStr(e.target.value)} />
                </div>
              ) : (
                <div className="col-12">
                  <label className="form-label">Line items <ConfBadge c={parsed.lines.length > 0 ? "medium" : "low"} /></label>
                  {lines.map((l, i) => (
                    <div className="row g-2 mb-2" key={i}>
                      <div className="col-6">
                        <input className="form-control" placeholder="Description" value={l.desc} onChange={(e) => setLine(i, { desc: e.target.value })} />
                      </div>
                      <div className="col-2">
                        <input type="number" min="0" step="1" className="form-control" placeholder="Qty" value={l.qty} onChange={(e) => setLine(i, { qty: parseFloat(e.target.value) || 0 })} />
                      </div>
                      <div className="col-3">
                        <input type="number" min="0" step="0.01" className="form-control" placeholder="Rate" value={l.rate} onChange={(e) => setLine(i, { rate: parseFloat(e.target.value) || 0 })} />
                      </div>
                      <div className="col-1 d-flex align-items-center">
                        <button type="button" className="btn btn-sm btn-outline-danger" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))} disabled={lines.length <= 1} aria-label="Remove line">×</button>
                      </div>
                    </div>
                  ))}
                  <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => setLines((ls) => [...ls, { desc: "", qty: 1, rate: 0 }])}>+ Add line</button>
                </div>
              )}
              <div className="col-md-6">
                <label className="form-label">Amount already paid</label>
                <input type="number" min="0" step="0.01" className="form-control" value={amountPaidStr} onChange={(e) => setAmountPaidStr(e.target.value)} placeholder="0.00" />
              </div>
              <div className="col-md-6">
                <label className="form-label">Payment method</label>
                <input className="form-control" value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)} placeholder="e.g. Visa, Interac, cash" />
                <small className="text-muted">Kept as a note on the description — mark the record paid from the list when ready.</small>
              </div>
            </div>
            <div className="card mt-3">
              <div className="card-body py-2">
                <div className="d-flex justify-content-between"><span>Subtotal</span><strong>{fmt(effSubtotal)}</strong></div>
                <div className="d-flex justify-content-between">
                  <span>HST (13%, calculated by the app)</span>
                  <strong>{fmt(hstCalc)}</strong>
                </div>
                <div className="d-flex justify-content-between border-top pt-1"><span>Total — this is what will be saved</span><strong>{fmt(totalCalc)}</strong></div>
                {parsed.total.value > 0 && (
                  <small className={ocrTotalMismatch ? "text-warning d-block" : "text-muted d-block"}>
                    Total on the document: {fmt(parsed.total.value)}
                    {parsed.hst.value > 0 ? ` · HST on the document: ${fmt(parsed.hst.value)}` : ""}
                    {ocrTotalMismatch ? " — doesn't match. Adjust the amounts above until they agree." : " — matches ✓"}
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
}

function StatementImportModal({
  incomeAccounts,
  expenseAccounts,
  onImport,
  onClose,
}: {
  incomeAccounts: string[];
  expenseAccounts: string[];
  onImport: (txns: { date: string; description: string; amount: number; kind: "income" | "expense"; account: string; source: string }[]) => void;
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

  const toEditRows = (parsed: ParsedStatementRow[]): StatementRowEdit[] =>
    parsed.map((r, i) => ({
      ...r,
      id: `srow-${i}-${Date.now().toString(36)}`,
      selected: true,
      txnKind: r.kind === "credit" ? "income" : "expense",
      account: r.kind === "credit" ? incomeAccounts[0] ?? "" : expenseAccounts[0] ?? "",
    }));

  const handleFile = async (file: File) => {
    setError("");
    setWarnings([]);
    setRows([]);
    setFileName(file.name);
    const isCsv = /\.csv$/i.test(file.name) || file.type.includes("csv");
    setBusy(isCsv ? "Reading CSV…" : "Reading image — OCR runs in your browser…");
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
        setError("Choose an image of the statement, or a .csv export from your bank.");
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

  const selected = rows.filter((r) => r.selected);
  const inTotal = selected.filter((r) => r.txnKind === "income").reduce((s, r) => s + r.amount, 0);
  const outTotal = selected.filter((r) => r.txnKind === "expense").reduce((s, r) => s + r.amount, 0);

  return (
    <Modal title="Import bank statement" onClose={onClose} wide>
      {rows.length === 0 && !busy ? (
        <>
          <p className="text-muted">
            Import a bank statement as a photo (read by OCR in your browser) or as a .csv export from your bank
            (RBC, TD, Scotiabank, BMO, CIBC and generic layouts). Review every transaction below before anything is saved.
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
            Take photo opens your camera (rear camera on phones) for a photo of the statement. Choose file picks a photo or a .csv export from your device.
          </small>
          {cameraNote && <div className="alert alert-warning mt-3 mb-0">{cameraNote}</div>}
          <input
            ref={fileRef}
            type="file"
            accept="image/*,.csv,text/csv"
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
              </div>
            </div>
          )}
          {busy ? (
            <div className="alert alert-info">{busy}</div>
          ) : (
            <div className="table-responsive" style={{ maxHeight: 420, overflowY: "auto" }}>
              <table className="table table-sm align-middle">
                <thead>
                  <tr>
                    <th>
                      <input type="checkbox" checked={rows.length > 0 && rows.every((r) => r.selected)} onChange={(e) => setRows((rs) => rs.map((r) => ({ ...r, selected: e.target.checked })))} aria-label="Select all" />
                    </th>
                    <th>Date</th>
                    <th>Description</th>
                    <th className="text-end">Amount</th>
                    <th>Type</th>
                    <th>Account</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} className={r.selected ? "" : "opacity-50"}>
                      <td>
                        <input type="checkbox" checked={r.selected} onChange={(e) => setRow(r.id, { selected: e.target.checked })} aria-label="Import this row" />
                      </td>
                      <td><input type="date" className="form-control form-control-sm" value={r.date} onChange={(e) => setRow(r.id, { date: e.target.value })} /></td>
                      <td><input className="form-control form-control-sm" value={r.description} onChange={(e) => setRow(r.id, { description: e.target.value })} /></td>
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

/* ---------- bulk import: Excel / CSV / PDF / Word ---------- */

type ReviewCand = CandidateRecord & { payDir: "in" | "out"; payAccount: string };

function ImportRecordsModal({
  defaultKind,
  existingInvoices,
  existingBills,
  incomeAccounts,
  expenseAccounts,
  onImport,
  onClose,
}: {
  defaultKind: CandidateKind;
  existingInvoices: { party: string; number: string; total: number; label: string }[];
  existingBills: { party: string; number: string; total: number; label: string }[];
  incomeAccounts: string[];
  expenseAccounts: string[];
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
                  <option value="hst">HST / GST</option>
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
            <table className="table table-sm align-middle">
              <thead>
                <tr>
                  <th>
                    <input type="checkbox" checked={cands.length > 0 && cands.every((c) => c.selected)} onChange={(e) => setCands((cs) => cs.map((c) => ({ ...c, selected: e.target.checked })))} aria-label="Select all" />
                  </th>
                  <th>Type</th>
                  <th>Vendor / customer</th>
                  <th>Date</th>
                  <th>Number</th>
                  <th>Description</th>
                  <th className="text-end">Subtotal</th>
                  <th className="text-end">HST (on file)</th>
                  <th className="text-end">Total — will save</th>
                  <th>Flags</th>
                </tr>
              </thead>
              <tbody>
                {cands.map((c, i) => {
                  const sub = c.kind === "payment" ? 0 : c.subtotal;
                  const hstCalc = round2(sub * HST_RATE);
                  const totalCalc = c.kind === "payment" ? c.total : round2(sub + hstCalc);
                  return (
                    <tr key={i} className={c.selected ? "" : "opacity-50"}>
                      <td>
                        <input type="checkbox" checked={c.selected} onChange={(e) => setCand(i, { selected: e.target.checked })} aria-label="Import this row" />
                      </td>
                      <td>
                        <select className="form-select form-select-sm" value={c.kind} onChange={(e) => setCand(i, { kind: e.target.value as CandidateKind })}>
                          <option value="bill">Bill</option>
                          <option value="invoice">Invoice</option>
                          <option value="payment">Payment</option>
                        </select>
                      </td>
                      <td><input className="form-control form-control-sm" value={c.party} onChange={(e) => setCand(i, { party: e.target.value })} /></td>
                      <td><input type="date" className="form-control form-control-sm" value={c.date} onChange={(e) => setCand(i, { date: e.target.value })} /></td>
                      <td><input className="form-control form-control-sm" value={c.number} onChange={(e) => setCand(i, { number: e.target.value })} /></td>
                      <td><input className="form-control form-control-sm" value={c.description} onChange={(e) => setCand(i, { description: e.target.value })} /></td>
                      <td>
                        {c.kind === "payment" ? (
                          <span className="text-muted">—</span>
                        ) : (
                          <input type="number" min="0" step="0.01" className="form-control form-control-sm text-end" value={c.subtotal} onChange={(e) => setCand(i, { subtotal: parseFloat(e.target.value) || 0 })} />
                        )}
                      </td>
                      <td>
                        {c.kind === "payment" ? (
                          <span className="text-muted">—</span>
                        ) : (
                          <input type="number" min="0" step="0.01" className="form-control form-control-sm text-end" value={c.hst} onChange={(e) => setCand(i, { hst: parseFloat(e.target.value) || 0 })} />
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
                          {c.kind !== "payment" && Math.abs(c.hst - hstCalc) > 0.02 && c.hst > 0 && (
                            <span className="badge text-bg-warning text-dark" title="The app always calculates HST at 13% from the subtotal — the saved total uses that figure.">HST on file {fmt(c.hst)} ≠ 13% ({fmt(hstCalc)})</span>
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
              {selected.length} selected · HST is always calculated at 13% from the subtotal when saving — the “Total — will save” column is what lands in the books.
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
  return (
    <div className="mb-3">
      <label className="form-label">{label}</label>
      {children}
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
  const [err, setErr] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setErr("Name is required.");
      return;
    }
    onSave({ id: initial?.id ?? uid("c"), name: name.trim(), email: email.trim(), phone: phone.trim(), address: address.trim() });
  };
  return (
    <form onSubmit={submit}>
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
        <input className="form-control" value={address} onChange={(e) => setAddress(e.target.value)} />
      </F>
      <FormActions onClose={onClose} saveLabel={initial ? "Save changes" : "Add customer"} />
    </form>
  );
}

function VendorForm({ initial, onSave, onClose }: { initial?: Vendor; onSave: (v: Vendor) => void; onClose: () => void }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [email, setEmail] = useState(initial?.email ?? "");
  const [phone, setPhone] = useState(initial?.phone ?? "");
  const [category, setCategory] = useState(initial?.category ?? "");
  const [err, setErr] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setErr("Name is required.");
      return;
    }
    onSave({ id: initial?.id ?? uid("v"), name: name.trim(), email: email.trim(), phone: phone.trim(), category: category.trim() });
  };
  return (
    <form onSubmit={submit}>
      <F label="Vendor name *" error={err}>
        <input className={`form-control ${err ? "is-invalid" : ""}`} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      </F>
      <F label="Category">
        <input className="form-control" value={category} onChange={(e) => setCategory(e.target.value)} placeholder="e.g. Software, Telecom, Office supplies" />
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

function ProductForm({ initial, onSave, onClose }: { initial?: Product; onSave: (p: Product) => void; onClose: () => void }) {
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
    <form onSubmit={submit}>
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
          HST applies (13%)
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
    <form onSubmit={submit}>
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

function EmployeeForm({ initial, onSave, onClose }: { initial?: Employee; onSave: (e: Employee) => void; onClose: () => void }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [email, setEmail] = useState(initial?.email ?? "");
  const [role, setRole] = useState(initial?.role ?? "");
  const [type, setType] = useState<Employee["type"]>(initial?.type ?? "salary");
  const [salary, setSalary] = useState(initial ? String(initial.salary) : "");
  const [hourlyRate, setHourlyRate] = useState(initial ? String(initial.hourlyRate) : "");
  const [hours, setHours] = useState(initial ? String(initial.hours) : "160");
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
      setErr(type === "contractor" ? "Enter the flat amount per pay period." : "Enter the monthly salary.");
      return;
    }
    onSave({
      id: initial?.id ?? uid("e"),
      name: name.trim(),
      email: email.trim(),
      role: role.trim(),
      type,
      salary: round2(sal),
      hourlyRate: round2(rate),
      hours: hrs,
    });
  };
  return (
    <form onSubmit={submit}>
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
          <option value="salary">Salary (monthly)</option>
          <option value="hourly">Hourly</option>
          <option value="contractor">Contractor (flat amount, no deductions)</option>
        </select>
      </F>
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
        <F label={type === "contractor" ? "Flat amount per pay period (CAD)" : "Monthly salary (CAD)"}>
          <input type="number" min="0" step="0.01" className="form-control" value={salary} onChange={(e) => setSalary(e.target.value)} />
        </F>
      )}
      <FormActions onClose={onClose} saveLabel={initial ? "Save changes" : "Add employee"} />
    </form>
  );
}

function InvoiceForm({
  initial,
  customers,
  products,
  onSave,
  onClose,
  onAddCustomer,
}: {
  initial?: Invoice;
  customers: Customer[];
  products: Product[];
  onSave: (v: Omit<Invoice, "id" | "number" | "status">) => void;
  onClose: () => void;
  onAddCustomer: (c: Customer) => void;
}) {
  const [customerId, setCustomerId] = useState(initial?.customerId ?? customers[0]?.id ?? "");
  const [date, setDate] = useState(initial?.date ?? "");
  const [dueDate, setDueDate] = useState(initial?.dueDate ?? "");
  const [lines, setLines] = useState<InvoiceLine[]>(initial?.lines ?? [{ desc: "", qty: 1, rate: 0 }]);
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
    let cid = apply.partyId;
    if (!cid) {
      cid = uid("c");
      onAddCustomer({ id: cid, name: apply.partyName, email: "", phone: "", address: "" });
    }
    setCustomerId(cid);
    setDate(apply.date);
    setDueDate(apply.dueDate);
    setLines(apply.lines);
    setAttachments((atts) => atts.map((a) => (a.id === ocrResult!.att.id ? { ...a, ocrText: apply.ocrText.slice(0, 4000) } : a)));
    setOcrResult(null);
  };
  const locked = initial?.status === "Paid";
  const subtotal = round2(lines.reduce((s, l) => s + l.qty * l.rate, 0));
  const hst = round2(subtotal * HST_RATE);
  const total = round2(subtotal + hst);
  const setLine = (i: number, patch: Partial<InvoiceLine>) =>
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (locked) return;
    if (!customerId) {
      setErr("Pick a customer — add one first if the list is empty.");
      return;
    }
    if (lines.length === 0 || lines.some((l) => !l.desc.trim() || l.qty <= 0 || l.rate < 0)) {
      setErr("Every line needs a description, quantity and rate.");
      return;
    }
    const d = date || localToday();
    onSave({ customerId, date: d, dueDate: dueDate || d, lines, subtotal, hst, total, attachments });
  };
  return (
    <>
    <form onSubmit={submit}>
      {locked && (
        <div className="alert alert-warning">
          This invoice is already paid, so its amounts are locked. Delete it to reverse it, then create a new one.
        </div>
      )}
      <div className="row">
        <div className="col-md-4">
          <F label="Customer *" error={err}>
            <select className="form-select" value={customerId} onChange={(e) => setCustomerId(e.target.value)} disabled={locked}>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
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
          <div className="col-5">
            <select
              className="form-select"
              value=""
              onChange={(e) => {
                const p = products.find((x) => x.id === e.target.value);
                if (p) setLine(i, { desc: p.name, rate: p.price });
              }}
              disabled={locked}
              aria-label="Fill from product"
            >
              <option value="">Fill from product…</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} — {fmt(p.price)}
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
          </div>
          <div className="col-2">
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
          <div className="col-3">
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
          <div className="col-2 d-flex align-items-start gap-1">
            <span className="form-control-plaintext text-end flex-grow-1">{fmt(round2(l.qty * l.rate))}</span>
            <button
              type="button"
              className="btn btn-sm btn-outline-danger"
              onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}
              disabled={locked || lines.length <= 1}
              aria-label="Remove line"
            >
              ×
            </button>
          </div>
        </div>
      ))}
      <button
        type="button"
        className="btn btn-sm btn-outline-secondary mb-3"
        onClick={() => setLines((ls) => [...ls, { desc: "", qty: 1, rate: 0 }])}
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
          <div className="d-flex justify-content-between">
            <span>HST (13%)</span>
            <strong>{fmt(hst)}</strong>
          </div>
          <div className="d-flex justify-content-between border-top pt-1">
            <span>Total</span>
            <strong>{fmt(total)}</strong>
          </div>
          <small className="text-muted">Totals update live as you edit the lines.</small>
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
        onConfirm={applyOcr}
        onClose={() => setOcrResult(null)}
      />
    )}
    </>
  );
}

function BillForm({
  initial,
  vendors,
  expenseAccounts,
  onSave,
  onClose,
  onAddVendor,
}: {
  initial?: Bill;
  vendors: Vendor[];
  expenseAccounts: string[];
  onSave: (v: Omit<Bill, "id" | "number" | "status">) => void;
  onClose: () => void;
  onAddVendor: (v: Vendor) => void;
}) {
  const [vendorId, setVendorId] = useState(initial?.vendorId ?? vendors[0]?.id ?? "");
  const [date, setDate] = useState(initial?.date ?? "");
  const [dueDate, setDueDate] = useState(initial?.dueDate ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [subtotal, setSubtotal] = useState(initial ? String(initial.subtotal) : "");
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
    setAttachments((atts) => atts.map((a) => (a.id === ocrResult!.att.id ? { ...a, ocrText: apply.ocrText.slice(0, 4000) } : a)));
    setOcrResult(null);
  };
  const locked = initial?.status === "Paid";
  const sub = parseFloat(subtotal) || 0;
  const hst = round2(sub * HST_RATE);
  const total = round2(sub + hst);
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
    onSave({ vendorId, date: d, dueDate: dueDate || d, description: description.trim(), subtotal: round2(sub), hst, total, expenseAccount, attachments });
  };
  return (
    <>
    <form onSubmit={submit}>
      {locked && (
        <div className="alert alert-warning">
          This bill is already paid, so its amounts are locked. Delete it to reverse it, then create a new one.
        </div>
      )}
      <div className="row">
        <div className="col-md-6">
          <F label="Vendor *" error={err}>
            <select className="form-select" value={vendorId} onChange={(e) => setVendorId(e.target.value)} disabled={locked}>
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
      <F label="Amount before HST (CAD)">
        <input type="number" min="0" step="0.01" className="form-control" value={subtotal} onChange={(e) => setSubtotal(e.target.value)} disabled={locked} />
      </F>
      <div className="card mb-3">
        <div className="card-body py-2">
          <div className="d-flex justify-content-between">
            <span>HST (13%)</span>
            <strong>{fmt(hst)}</strong>
          </div>
          <div className="d-flex justify-content-between border-top pt-1">
            <span>Total</span>
            <strong>{fmt(total)}</strong>
          </div>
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
  onSave,
  onClose,
}: {
  initial?: Expense;
  expenseAccounts: string[];
  onSave: (v: Omit<Expense, "id">) => void;
  onClose: () => void;
}) {
  const [date, setDate] = useState(initial?.date ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [category, setCategory] = useState(initial?.category ?? "");
  const [amount, setAmount] = useState(initial ? String(initial.amount) : "");
  const [account, setAccount] = useState(initial?.account ?? expenseAccounts[0] ?? "");
  const [err, setErr] = useState("");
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
    onSave({ date: d, description: description.trim(), category: category.trim(), amount: round2(amt), account });
  };
  return (
    <form onSubmit={submit}>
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
          <F label="Amount (CAD)">
            <input type="number" min="0" step="0.01" className="form-control" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </F>
        </div>
      </div>
      <div className="row">
        <div className="col-md-6">
          <F label="Category">
            <input className="form-control" value={category} onChange={(e) => setCategory(e.target.value)} placeholder="e.g. Travel, Meals, Software" />
          </F>
        </div>
        <div className="col-md-6">
          <F label="Account">
            <select className="form-select" value={account} onChange={(e) => setAccount(e.target.value)}>
              {expenseAccounts.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </F>
        </div>
      </div>
      <FormActions onClose={onClose} saveLabel={initial ? "Save changes" : "Add expense"} />
    </form>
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
    <form onSubmit={submit}>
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

/** Clear all data — start fresh and empty. Two taps to confirm, and
    it only ever touches this profile (the other profile's books stay). */
function ClearDataCard({ onClear }: { onClear: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="card mt-3 border-danger">
      <div className="card-body">
        <h3 className="h6">Clear all data — start fresh</h3>
        <p className="text-muted small">
          Deletes every invoice, bill, expense, transaction, pay run, account and attachment in this profile — in this
          browser and in your account — and resets your company and personal details to blank, so you start
          completely fresh. It takes you back to the empty setup wizard. The other profile is not touched. This
          can&apos;t be undone.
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
            Clear all data…
          </button>
        )}
      </div>
    </div>
  );
}

/** Demo books, behind an explicit button only — new accounts start empty. */
function DemoDataCard({ onLoad }: { onLoad: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="card mt-3">
      <div className="card-body">
        <h3 className="h6">Demo data</h3>
        <p className="text-muted small">
          Curious how the app looks with books in it? Load a sample company (Allied Informatics) or a sample personal
          profile. This replaces the current books for this profile — anything you haven&apos;t saved elsewhere is lost.
        </p>
        {confirm ? (
          <span className="d-inline-flex gap-2">
            <button type="button" className="btn btn-warning btn-sm" onClick={() => { onLoad(); setConfirm(false); }}>
              Yes, replace my books with demo data
            </button>
            <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => setConfirm(false)}>
              Cancel
            </button>
          </span>
        ) : (
          <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => setConfirm(true)}>
            Load demo data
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
                <div className="col-6">
                  <F label="Business number">
                    <input className="form-control" value={v.businessNumber} onChange={(e) => set("businessNumber", e.target.value)} />
                  </F>
                </div>
                <div className="col-6">
                  <F label="HST / GST number">
                    <input className="form-control" value={v.hstNumber} onChange={(e) => set("hstNumber", e.target.value)} />
                  </F>
                </div>
              </div>
              <F label="Company address">
                <input className="form-control" value={v.companyAddress} onChange={(e) => set("companyAddress", e.target.value)} />
              </F>
              <div className="row">
                <div className="col-6">
                  <F label="Company phone">
                    <input className="form-control" value={v.companyPhone} onChange={(e) => set("companyPhone", e.target.value)} />
                  </F>
                </div>
                <div className="col-6">
                  <F label="Company email">
                    <input type="email" className="form-control" value={v.companyEmail} onChange={(e) => set("companyEmail", e.target.value)} />
                  </F>
                </div>
              </div>
              <div className="row">
                <div className="col-6">
                  <F label="Fiscal year-end">
                    <input className="form-control" value={v.fiscalYearEnd} onChange={(e) => set("fiscalYearEnd", e.target.value)} />
                  </F>
                </div>
                <div className="col-6">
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
              <div className="row">
                <div className="col-6">
                  <F label="Business start date">
                    <DateField label="Business start date" value={v.businessStartDate ?? ""} onChange={(d) => set("businessStartDate", d)} />
                  </F>
                </div>
                <div className="col-6">
                  <F label="Income start date">
                    <DateField label="Income start date" value={v.incomeStartDate ?? ""} onChange={(d) => set("incomeStartDate", d)} />
                  </F>
                </div>
              </div>
              <h4 className="h6 mt-2">Incorporation (corporations only)</h4>
              <div className="row">
                <div className="col-6">
                  <F label="Incorporation date">
                    <DateField label="Incorporation date" value={v.incorporationDate ?? ""} onChange={(d) => set("incorporationDate", d)} />
                  </F>
                </div>
                <div className="col-6">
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
                <div className="col-6">
                  <F label="Corporation number">
                    <input className="form-control" value={v.corporationNumber ?? ""} onChange={(e) => set("corporationNumber", e.target.value)} />
                  </F>
                </div>
                <div className="col-6">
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
  return (
    <div className="modal-backdrop-custom" onClick={onClose} role="presentation">
      <div className="modal-card wide p-4 print-area" role="dialog" aria-modal="true" aria-label={`Invoice ${inv.number}`} onClick={(e) => e.stopPropagation()}>
        <DocHeader details={details} />
        <div className="d-flex justify-content-between mb-3">
          <div>
            <div className="h5 mb-0">INVOICE {inv.number}</div>
            <small className="text-muted">
              Date {dateLabel(inv.date)} · Due {dateLabel(inv.dueDate)}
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
        <table className="table">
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
                <td>{l.desc}</td>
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
              <tr>
                <td>HST (13%)</td>
                <td className="text-end">{fmt(inv.hst)}</td>
              </tr>
              <tr className="fw-bold">
                <td>Total</td>
                <td className="text-end">{fmt(inv.total)}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <AttachmentGallery attachments={inv.attachments ?? []} />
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
        <table className="table">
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
            <tr>
              <td>HST (13%)</td>
              <td className="text-end">{fmt(bill.hst)}</td>
            </tr>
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

function StubDoc({ run, stub, details, onClose }: { run: PayRun; stub: { name: string; gross: number; cpp: number; ei: number; fedTax: number; provTax: number; net: number }; details: ProfileDetails; onClose: () => void }) {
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
        <table className="table">
          <tbody>
            <tr>
              <td>Gross pay</td>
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
          Deductions are estimates from simplified 2026 CRA brackets. Verify against official payroll tables.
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
