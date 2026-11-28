"use client";

import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import type {
  Account,
  AppData,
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
  | { kind: "txn" };

type DocState = { kind: "invoice"; id: string } | { kind: "stub"; runId: string; employeeId: string };

const KEY = (p: ProfileKey) => `ap-${p}-v1`;

function loadProfile(p: ProfileKey): AppData {
  try {
    const raw = localStorage.getItem(KEY(p));
    if (raw) return JSON.parse(raw) as AppData;
  } catch {
    /* fall through to seed */
  }
  const d = p === "company" ? seedCompany() : seedPersonal();
  try {
    localStorage.setItem(KEY(p), JSON.stringify(d));
  } catch {
    /* storage unavailable */
  }
  return d;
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

export default function Home() {
  const [profile, setProfile] = useState<ProfileKey>("company");
  const [data, setData] = useState<AppData | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const [modal, setModal] = useState<ModalState | null>(null);
  const [doc, setDoc] = useState<DocState | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [expandedRun, setExpandedRun] = useState<string | null>(null);
  const [toasts, setToasts] = useState<{ id: string; text: string; kind: string }[]>([]);
  const [theme, setTheme] = useState<"light" | "dark" | "auto">("auto");

  const showToast = (text: string, kind: "success" | "danger" | "info" = "success") => {
    const id = uid("toast");
    setToasts((t) => [...t, { id, text, kind }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  };

  useEffect(() => {
    setToday(new Date().toISOString().slice(0, 10));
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
    setData(loadProfile(profile));
    setTab("overview");
    setModal(null);
    setDoc(null);
    setConfirmReset(false);
  }, [profile]);

  const save = (next: AppData) => {
    setData(next);
    try {
      localStorage.setItem(KEY(profile), JSON.stringify(next));
    } catch {
      /* storage unavailable */
    }
  };

  const update = (fn: (d: AppData) => void, toastMsg?: string, toastKind: "success" | "danger" | "info" = "success") => {
    if (!data) return;
    const next = structuredClone(data);
    fn(next);
    save(next);
    if (toastMsg) showToast(toastMsg, toastKind);
  };

  /* ---------- derived figures ---------- */
  const ledger = data?.ledger ?? [];
  const cash = useMemo(() => {
    return round2(
      ledger
        .filter((l) => l.account.startsWith("1000"))
        .reduce((s, l) => s + l.debit - l.credit, 0)
    );
  }, [ledger]);

  const acctBalance = (code: string): number => {
    const acct = data?.accounts.find((a) => a.code === code);
    const rows = ledger.filter((l) => l.account.startsWith(code));
    const net = rows.reduce((s, l) => s + l.debit - l.credit, 0);
    if (!acct) return round2(net);
    if (acct.type === "Liability" || acct.type === "Equity" || acct.type === "Income") return round2(-net);
    return round2(net);
  };

  const openInvoices = useMemo(() => (data?.invoices ?? []).filter((i) => i.status !== "Paid"), [data]);
  const openBills = useMemo(() => (data?.bills ?? []).filter((b) => b.status !== "Paid"), [data]);
  const openInvTotal = round2(openInvoices.reduce((s, i) => s + i.total, 0));
  const openBillTotal = round2(openBills.reduce((s, b) => s + b.total, 0));

  const nextRun = useMemo(() => {
    const runs = (data?.payRuns ?? []).filter((r) => r.status !== "Paid");
    runs.sort((a, b) => a.date.localeCompare(b.date));
    return runs[0] ?? null;
  }, [data]);

  const hstCollected = acctBalance("2100");
  const hstItc = acctBalance("1200");
  const hstOwing = round2(hstCollected - hstItc);
  const deductionsPayable = round2(acctBalance("2200") + acctBalance("2300") + acctBalance("2400"));
  const cashBuffer = round2(cash - openBillTotal - (nextRun ? nextRun.net : 0));

  const invSort = useSortFilter<Invoice>();
  const billSort = useSortFilter<Bill>();
  const empSort = useSortFilter<Employee>();
  const acctSort = useSortFilter<Account>();
  const ledgerSort = useSortFilter<LedgerEntry>();

  const cashFlow = useMemo(() => {
    const byMonth = new Map<string, { inn: number; out: number }>();
    for (const l of ledger) {
      if (!l.account.startsWith("1000")) continue;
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
    for (const e of entries) {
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

  const [today, setToday] = useState("2026-11-28");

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

  const resetDemo = () => {
    const fresh = profile === "company" ? seedCompany() : seedPersonal();
    save(fresh);
    setConfirmReset(false);
  };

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
              <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => setTab("setup")}>
                Company &amp; Personal details
              </button>
              {confirmReset ? (
                <span className="d-inline-flex gap-2">
                  <button type="button" className="btn btn-sm btn-warning" onClick={resetDemo}>
                    Yes, reset demo data
                  </button>
                  <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => setConfirmReset(false)}>
                    Cancel
                  </button>
                </span>
              ) : (
                <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => setConfirmReset(true)}>
                  Reset demo data
                </button>
              )}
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
            Everything is saved in this browser only (localStorage). Demo figures are samples — edit or delete any
            row, and add your own. Payroll tax figures are estimates from simplified CRA brackets; verify before
            remitting.
          </p>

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
                            Demo data covers November 2026 — add transactions to build history.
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
                      <dt className="col-7">Demo remittance due</dt>
                      <dd className="col-5 text-end">Dec 15, 2026</dd>
                    </dl>
                    <h2 className="h6 mt-4">Recent activity</h2>
                    <ul className="list-unstyled small mb-0">
                      {[...ledger]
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
                          <td>{inv.number}</td>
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
                                        { date: today, description: `Payment received — ${x.number}`, account: "1000 Cash — Bank", debit: x.total, credit: 0, ref: x.number },
                                        { date: today, description: `Payment received — ${x.number}`, account: "1100 Accounts Receivable", debit: 0, credit: x.total, ref: x.number },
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
                          <td>{b.number}</td>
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
                                        { date: today, description: `Bill paid — ${x.number}`, account: "2000 Accounts Payable", debit: x.total, credit: 0, ref: x.number },
                                        { date: today, description: `Bill paid — ${x.number}`, account: "1000 Cash — Bank", debit: 0, credit: x.total, ref: x.number },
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
                  CPP payable {fmt(acctBalance("2200"))} · EI payable {fmt(acctBalance("2300"))} · Income tax
                  payable {fmt(acctBalance("2400"))} — total <strong>{fmt(deductionsPayable)}</strong>
                </p>
                <p className="text-muted small mb-0">
                  Demo remittance due Dec 15, 2026. Deductions use simplified 2026 CPP (5.95%), EI (1.64%) and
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
                                  const salaries = round2(
                                    r.stubs
                                      .filter((s) => d2.employees.find((e) => e.id === s.employeeId)?.type !== "contractor")
                                      .reduce((s, x) => s + x.gross, 0)
                                  );
                                  const contractor = round2(r.gross - salaries);
                                  const cpp = round2(r.stubs.reduce((s, x) => s + x.cpp, 0));
                                  const ei = round2(r.stubs.reduce((s, x) => s + x.ei, 0));
                                  const tax = round2(r.stubs.reduce((s, x) => s + x.fedTax + x.provTax, 0));
                                  postEntries(d2, [
                                    { date: today, description: `Payroll — ${r.period}`, account: "5000 Salaries & Wages", debit: salaries, credit: 0, ref: `PR-${r.id}` },
                                    { date: today, description: `Payroll — ${r.period}`, account: "5100 Contractor Fees", debit: contractor, credit: 0, ref: `PR-${r.id}` },
                                    { date: today, description: `Payroll — ${r.period}`, account: "2200 CPP Payable", debit: 0, credit: cpp, ref: `PR-${r.id}` },
                                    { date: today, description: `Payroll — ${r.period}`, account: "2300 EI Payable", debit: 0, credit: ei, ref: `PR-${r.id}` },
                                    { date: today, description: `Payroll — ${r.period}`, account: "2400 Income Tax Payable", debit: 0, credit: tax, ref: `PR-${r.id}` },
                                    { date: today, description: `Payroll — ${r.period} (net pay)`, account: "1000 Cash — Bank", debit: 0, credit: r.net, ref: `PR-${r.id}` },
                                  ]);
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
                    <p className="text-muted small">From the general ledger, demo period November 2026.</p>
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
                      Totals from paid pay runs only. Demo data covers one pay period — add pay runs to build the
                      year.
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
            <DetailsForm key={profile} initial={data.details} onSave={(details) => update((d2) => { d2.details = details; }, "Details saved — invoices, pay stubs and reports will use the new details.")} />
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
          onSave={(vals) => {
            update((d2) => {
              const revAcct = (desc: string) =>
                desc.toLowerCase().includes("support") ? "4100 Support Revenue" : "4000 Consulting Revenue";
              if (modal.id) {
                const old = d2.invoices.find((i) => i.id === modal.id);
                if (!old) return;
                reverseRef(d2, old.number, today, `edit invoice ${old.number}`);
                const next: Invoice = { ...old, ...vals };
                d2.invoices = d2.invoices.map((i) => (i.id === modal.id ? next : i));
                const custName = d2.customers.find((c) => c.id === next.customerId)?.name ?? "";
                postEntries(d2, [
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: "1100 Accounts Receivable", debit: next.total, credit: 0, ref: next.number },
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: revAcct(next.lines[0]?.desc ?? ""), debit: 0, credit: next.subtotal, ref: next.number },
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: "2100 HST Payable", debit: 0, credit: next.hst, ref: next.number },
                ]);
              } else {
                const nums = d2.invoices.map((i) => parseInt(i.number.replace(/\D/g, ""), 10) || 0);
                const number = `INV-${Math.max(1000, ...nums) + 1}`;
                const custName = d2.customers.find((c) => c.id === vals.customerId)?.name ?? "";
                const next: Invoice = { id: uid("inv"), number, status: "Unpaid", ...vals };
                d2.invoices.push(next);
                postEntries(d2, [
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: "1100 Accounts Receivable", debit: next.total, credit: 0, ref: next.number },
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: revAcct(next.lines[0]?.desc ?? ""), debit: 0, credit: next.subtotal, ref: next.number },
                  { date: next.date, description: `Invoice ${next.number} — ${custName}`, account: "2100 HST Payable", debit: 0, credit: next.hst, ref: next.number },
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
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: "1200 HST Receivable (ITC)", debit: next.hst, credit: 0, ref: next.number },
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: "2000 Accounts Payable", debit: 0, credit: next.total, ref: next.number },
                ]);
              } else {
                const nums = d2.bills.map((b) => parseInt(b.number.replace(/\D/g, ""), 10) || 0);
                const number = `BILL-${Math.max(2000, ...nums) + 1}`;
                const vendName = d2.vendors.find((v) => v.id === vals.vendorId)?.name ?? "";
                const next: Bill = { id: uid("bil"), number, status: "Unpaid", ...vals };
                d2.bills.push(next);
                postEntries(d2, [
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: next.expenseAccount, debit: next.subtotal, credit: 0, ref: next.number },
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: "1200 HST Receivable (ITC)", debit: next.hst, credit: 0, ref: next.number },
                  { date: next.date, description: `Bill ${next.number} — ${vendName}`, account: "2000 Accounts Payable", debit: 0, credit: next.total, ref: next.number },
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
                  { date: ex.date, description: ex.description, account: "1000 Cash — Bank", debit: 0, credit: ex.amount, ref: ex.id },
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
                  { date: vals.date, description: vals.description, account: "1000 Cash — Bank", debit: vals.amount, credit: 0, ref: t.id },
                  { date: vals.date, description: vals.description, account: vals.account, debit: 0, credit: vals.amount, ref: t.id },
                ]);
              } else {
                postEntries(d2, [
                  { date: vals.date, description: vals.description, account: vals.account, debit: vals.amount, credit: 0, ref: t.id },
                  { date: vals.date, description: vals.description, account: "1000 Cash — Bank", debit: 0, credit: vals.amount, ref: t.id },
                ]);
              }
            }, `Transaction saved — ${fmt(vals.amount)} ${vals.kind}.`);
            setModal(null);
          }}
        />
      </Modal>
    )}

    {doc?.kind === "invoice" &&
      (() => {
        const inv = data.invoices.find((i) => i.id === doc.id);
        if (!inv) return null;
        const cust = data.customers.find((c) => c.id === inv.customerId);
        return <InvoiceDoc inv={inv} customer={cust} details={data.details} onClose={() => setDoc(null)} />;
      })()}

    {doc?.kind === "stub" &&
      (() => {
        const run = data.payRuns.find((r) => r.id === doc.runId);
        const stub = run?.stubs.find((s) => s.employeeId === doc.employeeId);
        if (!run || !stub) return null;
        return <StubDoc run={run} stub={stub} details={data.details} onClose={() => setDoc(null)} />;
      })()}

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
}: {
  initial?: Invoice;
  customers: Customer[];
  products: Product[];
  onSave: (v: Omit<Invoice, "id" | "number" | "status">) => void;
  onClose: () => void;
}) {
  const [customerId, setCustomerId] = useState(initial?.customerId ?? customers[0]?.id ?? "");
  const [date, setDate] = useState(initial?.date ?? "");
  const [dueDate, setDueDate] = useState(initial?.dueDate ?? "");
  const [lines, setLines] = useState<InvoiceLine[]>(initial?.lines ?? [{ desc: "", qty: 1, rate: 0 }]);
  const [err, setErr] = useState("");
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
    const d = date || new Date().toISOString().slice(0, 10);
    onSave({ customerId, date: d, dueDate: dueDate || d, lines, subtotal, hst, total });
  };
  return (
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
      <FormActions onClose={onClose} saveLabel={initial ? "Save changes" : "Create invoice"} />
    </form>
  );
}

function BillForm({
  initial,
  vendors,
  expenseAccounts,
  onSave,
  onClose,
}: {
  initial?: Bill;
  vendors: Vendor[];
  expenseAccounts: string[];
  onSave: (v: Omit<Bill, "id" | "number" | "status">) => void;
  onClose: () => void;
}) {
  const [vendorId, setVendorId] = useState(initial?.vendorId ?? vendors[0]?.id ?? "");
  const [date, setDate] = useState(initial?.date ?? "");
  const [dueDate, setDueDate] = useState(initial?.dueDate ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [subtotal, setSubtotal] = useState(initial ? String(initial.subtotal) : "");
  const [expenseAccount, setExpenseAccount] = useState(initial?.expenseAccount ?? expenseAccounts[0] ?? "");
  const [err, setErr] = useState("");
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
    const d = date || new Date().toISOString().slice(0, 10);
    onSave({ vendorId, date: d, dueDate: dueDate || d, description: description.trim(), subtotal: round2(sub), hst, total, expenseAccount });
  };
  return (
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
      <FormActions onClose={onClose} saveLabel={initial ? "Save changes" : "Create bill"} />
    </form>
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
    const d = date || new Date().toISOString().slice(0, 10);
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
    const d = date || new Date().toISOString().slice(0, 10);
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

function DetailsForm({ initial, onSave }: { initial: ProfileDetails; onSave: (d: ProfileDetails) => void }) {
  const [v, setV] = useState<ProfileDetails>(initial);
  const [saved, setSaved] = useState(false);
  const set = (k: keyof ProfileDetails, val: string) => setV((p) => ({ ...p, [k]: val }));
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
