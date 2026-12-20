"use client";
import { cloneElement, isValidElement, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode } from "react";
import type {
  Account,
  AssetItem,
  BankAccountItem,
  CategoryItem,
  ChartPick,
  IncorporationDoc,
  LiabilityItem,
  OnboardingDraft,
  ProfileKey,
} from "@/lib/types";
import { uid } from "@/lib/types";
import {
  ASSET_TYPES,
  BUSINESS_TYPES,
  INCOME_CATEGORIES,
  LIABILITY_TYPES,
  PROVINCES,
  QB_TYPES,
  STEP_FAQS,
  STEP_SAMPLES,
  assignChartCodes,
  buildChartPicks,
  parseDateInput,
  qbTypeFor,
} from "@/lib/onboarding";
import { supabase } from "@/lib/supabase";
import { deleteProfileDoc, profileDocUrl, uploadProfileDoc } from "@/lib/cloud";
import { dataUrlBytes, formatBytes, processImageFile } from "@/lib/attachments";

/* ------------------------------------------------------------------ */
/* Small building blocks                                               */
/* ------------------------------------------------------------------ */

/** A "?" button that opens a plain-words pop-up. Click/tap toggles it;
    on a desktop, hovering opens it too. Never blocks — just explains. */
function HelpTip({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  const shown = open || hover;
  return (
    <span className="d-inline-block position-relative ms-1">
      <button
        type="button"
        className="btn btn-sm btn-outline-secondary rounded-circle px-0"
        style={{ width: 22, height: 22, lineHeight: "20px", fontSize: 12 }}
        aria-label="Help for this field"
        aria-expanded={shown}
        onClick={() => setOpen((o) => !o)}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
      >
        ?
      </button>
      {shown && (
        <span
          className="card shadow-sm p-2 position-absolute start-0 mt-1"
          style={{ width: 260, zIndex: 30, fontWeight: 400, fontSize: "0.875rem" }}
          role="note"
        >
          {text}
          <button type="button" className="btn btn-link btn-sm p-0 align-self-end" onClick={() => setOpen(false)}>
            Got it
          </button>
        </span>
      )}
    </span>
  );
}

/** A wizard field: label + optional help pop-up + helper line underneath. */
function WF({ label, hint, help, children }: { label: string; hint?: string; help?: string; children: ReactNode }) {
  const autoId = useId();
  // Same label association as F in page.tsx: single input/select/
  // textarea children get an id the label points at.
  let control = children;
  let htmlFor: string | undefined;
  if (isValidElement(children) && typeof children.type === "string" && ["input", "select", "textarea"].includes(children.type)) {
    const child = children as ReactElement<{ id?: string }>;
    htmlFor = child.props.id ?? autoId;
    if (!child.props.id) control = cloneElement(child, { id: autoId });
  }
  return (
    <div className="mb-3">
      <label className="form-label mb-1" htmlFor={htmlFor}>
        {label}
        {help && <HelpTip text={help} />}
      </label>
      {control}
      {hint && <div className="form-text">{hint}</div>}
    </div>
  );
}

/**
 * A dropdown with sensible presets plus "Other — type your own", which
 * reveals a free-text box. The user is never forced into a preset.
 *
 * Rendered as real DOM buttons, NOT a native <select>: a native
 * select's popup lives outside the page, so a mouse-driven browser
 * can't reliably click its options — step 3's Category picker failed
 * three live re-tests that way while the state logic underneath was
 * correct (a real-Chrome reproduction of the click flow works, and
 * the live bundle matched the source). These options are ordinary
 * buttons, so any real click lands on them, in any browser.
 */
function PresetSelect({
  label,
  hint,
  help,
  value,
  other,
  options,
  otherLabel = "Other — type your own",
  placeholder,
  onChange,
  onOtherChange,
}: {
  label: string;
  hint?: string;
  help?: string;
  value: string;
  other: string;
  options: string[];
  otherLabel?: string;
  placeholder?: string;
  onChange: (v: string) => void;
  onOtherChange: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const wrapRef = useRef<HTMLDivElement>(null);
  // "Other" is always last, exactly once.
  const all = [...options.filter((o) => o !== "Other"), "Other"];
  const display = value === "Other" ? otherLabel : value === "" ? "Pick one…" : value;
  // Close when the user clicks anywhere outside the picker, or Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open ]);
  const pick = (v: string) => {
    onChange(v);
    setOpen(false);
    setHighlight(-1);
  };
  const onToggleKey = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const cur = all.indexOf(value);
      if (!open) {
        setOpen(true);
        setHighlight(e.key === "ArrowDown" ? Math.min(all.length - 1, Math.max(0, cur + 1)) : Math.max(0, cur - 1));
      } else {
        setHighlight((h) => Math.max(0, Math.min(all.length - 1, h + (e.key === "ArrowDown" ? 1 : -1))));
      }
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (open && highlight >= 0) pick(all[highlight]);
      else setOpen((o) => !o);
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };
  return (
    <WF label={label} hint={hint} help={help}>
      <div ref={wrapRef} className="position-relative" data-custom-select="preset">
        <button
          type="button"
          className="form-control text-start d-flex justify-content-between align-items-center"
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => {
            setOpen((o) => !o);
            setHighlight(all.indexOf(value));
          }}
          onKeyDown={onToggleKey}
        >
          <span className={value === "" ? "text-muted" : undefined}>{display}</span>
          <span aria-hidden="true">▾</span>
        </button>
        {open && (
          <div
            className="position-absolute w-100 mt-1 card shadow-sm"
            role="listbox"
            aria-label={label}
            style={{ zIndex: 60, maxHeight: 240, overflowY: "auto" }}
          >
            {all.map((o, i) => (
              <button
                key={o}
                type="button"
                role="option"
                aria-selected={value === o}
                className={`dropdown-item text-start ${highlight === i || value === o ? "active" : ""}`}
                onMouseEnter={() => setHighlight(i)}
                onClick={() => pick(o)}
              >
                {o === "Other" ? otherLabel : o}
              </button>
            ))}
          </div>
        )}
      </div>
      {value === "Other" && (
        <input
          className="form-control mt-2"
          value={other}
          placeholder={placeholder ?? "Type your own…"}
          onChange={(e) => onOtherChange(e.target.value)}
        />
      )}
    </WF>
  );
}

/** "Why we ask" — a short collapsible note for fields that confuse people. */
function WhyAsk({ children }: { children: ReactNode }) {
  return (
    <details className="mb-3">
      <summary className="small text-primary" style={{ cursor: "pointer" }}>
        Why we ask
      </summary>
      <p className="small text-muted mb-0 mt-1">{children}</p>
    </details>
  );
}

/** The 2–4 questions people actually ask at this step. */
function FaqList({ stepId }: { stepId: string }) {
  const faqs = STEP_FAQS[stepId] ?? [];
  if (faqs.length === 0) return null;
  return (
    <div className="card mt-4">
      <div className="card-body">
        <h3 className="h6">Common questions</h3>
        {faqs.map((f) => (
          <details key={f.q} className="mb-2">
            <summary className="small" style={{ cursor: "pointer" }}>
              {f.q}
            </summary>
            <p className="small text-muted mb-0 mt-1">{f.a}</p>
          </details>
        ))}
      </div>
    </div>
  );
}

/** A date you can type or paste into, as well as pick from a calendar.
    The plain <input type="date"> couldn't be filled by pasting, and its
    month/year label closed the picker instead of letting the user jump
    to another month or year — so this replaces it on the wizard's date
    steps. Accepts 2026-01-15, 2026/01/15, 01/15/2026, 15 Jan 2026,
    Jan 15, 2026. Exported for the Setup form, which has the same
    problem with its native date inputs. */
export function DateField({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  const [text, setText] = useState(value);
  const [showPicker, setShowPicker] = useState(false);
  // Adjust state during render when the parent value changes (React's
  // recommended alternative to a setState-in-effect sync).
  const [prevValue, setPrevValue] = useState(value);
  if (value !== prevValue) {
    setPrevValue(value);
    setText(value);
  }
  const commit = (raw: string) => {
    const parsed = parseDateInput(raw);
    if (parsed) {
      onChange(parsed);
      setText(parsed);
    } else if (raw.trim() === "") {
      onChange("");
      setText("");
    }
    // Unreadable text stays as typed so the user can fix it — nothing
    // is saved until it parses as a real date.
  };
  return (
    <div className="position-relative" style={{ maxWidth: 320 }}>
      <div className="input-group">
        <input
          className="form-control"
          value={text}
          placeholder="YYYY-MM-DD"
          aria-label={label}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => commit(text)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              commit(text);
              (e.target as HTMLInputElement).blur();
            }
          }}
        />
        <button
          type="button"
          className="btn btn-outline-secondary"
          aria-label={`Pick a date for ${label}`}
          aria-expanded={showPicker}
          onClick={() => setShowPicker((s) => !s)}
        >
          📅
        </button>
      </div>
      {showPicker && (
        <div className="card shadow-sm p-2 position-absolute mt-1" style={{ zIndex: 40, background: "var(--bs-body-bg)" }}>
          <DatePickerPanel
            value={value}
            onPick={(d) => {
              onChange(d);
              setText(d);
              setShowPicker(false);
            }}
            onClose={() => setShowPicker(false)}
          />
        </div>
      )}
      <div className="form-text">Type or paste a date (2026-01-15, 01/15/2026 or 15 Jan 2026), or pick from the calendar.</div>
    </div>
  );
}

const PICKER_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Small month calendar. The month/year label is a button that opens
    month selection, then year selection — it never just closes. */
function DatePickerPanel({ value, onPick, onClose }: { value: string; onPick: (d: string) => void; onClose: () => void }) {
  const parsed = value ? new Date(`${value}T00:00:00`) : null;
  const start = parsed && !isNaN(parsed.getTime()) ? parsed : new Date();
  const [view, setView] = useState({ y: start.getFullYear(), m: start.getMonth() });
  const [mode, setMode] = useState<"days" | "months" | "years">("days");
  const [yearPage, setYearPage] = useState(Math.floor(start.getFullYear() / 12) * 12);
  const selected = value || "";
  const daysInMonth = new Date(view.y, view.m + 1, 0).getDate();
  const firstWeekday = new Date(view.y, view.m, 1).getDay();
  const cells: (number | null)[] = [...Array<null>(firstWeekday).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => i + 1)];
  const shiftMonth = (delta: number) => {
    const d = new Date(view.y, view.m + delta, 1);
    setView({ y: d.getFullYear(), m: d.getMonth() });
  };
  return (
    <div style={{ width: 264 }}>
      <div className="d-flex justify-content-between align-items-center mb-2">
        {mode === "days" ? (
          <>
            <button type="button" className="btn btn-sm btn-outline-secondary" aria-label="Previous month" onClick={() => shiftMonth(-1)}>
              ‹
            </button>
            <button type="button" className="btn btn-sm btn-link text-decoration-none" onClick={() => setMode("months")}>
              {PICKER_MONTHS[view.m]} {view.y}
            </button>
            <button type="button" className="btn btn-sm btn-outline-secondary" aria-label="Next month" onClick={() => shiftMonth(1)}>
              ›
            </button>
          </>
        ) : mode === "months" ? (
          <>
            <button type="button" className="btn btn-sm btn-outline-secondary" aria-label="Previous year" onClick={() => setView((v) => ({ ...v, y: v.y - 1 }))}>
              ‹
            </button>
            <button type="button" className="btn btn-sm btn-link text-decoration-none" onClick={() => setMode("years")}>
              {view.y}
            </button>
            <button type="button" className="btn btn-sm btn-outline-secondary" aria-label="Next year" onClick={() => setView((v) => ({ ...v, y: v.y + 1 }))}>
              ›
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-sm btn-outline-secondary" aria-label="Earlier years" onClick={() => setYearPage((y) => y - 12)}>
              ‹
            </button>
            <span className="small fw-semibold">
              {yearPage}–{yearPage + 11}
            </span>
            <button type="button" className="btn btn-sm btn-outline-secondary" aria-label="Later years" onClick={() => setYearPage((y) => y + 12)}>
              ›
            </button>
          </>
        )}
        <button type="button" className="btn btn-sm btn-outline-secondary ms-1" aria-label="Close calendar" onClick={onClose}>
          ✕
        </button>
      </div>
      {mode === "days" && (
        <div className="d-grid" style={{ gridTemplateColumns: "repeat(7, 1fr)", gap: 2 }}>
          {["S", "M", "T", "W", "T", "F", "S"].map((d, i) => (
            <div key={i} className="text-center text-muted small">
              {d}
            </div>
          ))}
          {cells.map((day, i) =>
            day === null ? (
              <div key={i} />
            ) : (
              <button
                key={i}
                type="button"
                className={`btn btn-sm ${selected === `${view.y}-${String(view.m + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}` ? "btn-primary" : "btn-outline-secondary"}`}
                onClick={() => onPick(`${view.y}-${String(view.m + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`)}
              >
                {day}
              </button>
            )
          )}
        </div>
      )}
      {mode === "months" && (
        <div className="d-grid" style={{ gridTemplateColumns: "repeat(3, 1fr)", gap: 4 }}>
          {PICKER_MONTHS.map((name, i) => (
            <button
              key={name}
              type="button"
              className={`btn btn-sm ${i === view.m ? "btn-primary" : "btn-outline-secondary"}`}
              onClick={() => {
                setView((v) => ({ ...v, m: i }));
                setMode("days");
              }}
            >
              {name.slice(0, 3)}
            </button>
          ))}
        </div>
      )}
      {mode === "years" && (
        <div className="d-grid" style={{ gridTemplateColumns: "repeat(3, 1fr)", gap: 4 }}>
          {Array.from({ length: 12 }, (_, i) => yearPage + i).map((y) => (
            <button
              key={y}
              type="button"
              className={`btn btn-sm ${y === view.y ? "btn-primary" : "btn-outline-secondary"}`}
              onClick={() => {
                setView((v) => ({ ...v, y }));
                setMode("months");
              }}
            >
              {y}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** "See an example" — a filled-in sample of this step. Examples only:
    nothing here is ever saved unless the user types it themselves. */
function ExampleModal({ stepId, onClose }: { stepId: string; onClose: () => void }) {
  const s = STEP_SAMPLES[stepId];
  if (!s) return null;
  return (
    <div className="modal-backdrop-custom" onClick={onClose} role="presentation">
      <div
        className="modal-card p-4"
        role="dialog"
        aria-modal="true"
        aria-label={s.title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="d-flex justify-content-between align-items-start gap-2">
          <h2 className="h5 mb-1">{s.title}</h2>
          <button type="button" className="btn btn-sm btn-outline-secondary" onClick={onClose}>
            Close ✕
          </button>
        </div>
        <p className="text-muted small">{s.intro}</p>
        <ul className="mb-0">
          {s.lines.map((l) => (
            <li key={l} className="mb-1">
              {l}
            </li>
          ))}
        </ul>
        <p className="small text-muted mt-3 mb-0">
          This is just an example to look at — type your own values on the step itself.
        </p>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Incorporation documents (also used in Setup)                        */
/* ------------------------------------------------------------------ */

const LOCAL_DOC_MAX_BYTES = 1.5 * 1024 * 1024;
const CLOUD_DOC_MAX_BYTES = 10 * 1024 * 1024;

/** Upload + list incorporation papers. Cloud accounts store the file in
    the private Storage bucket (only the path is kept); local mode keeps a
    data URL in the profile. */
export function IncorporationDocsEditor({
  docs,
  userId,
  onChange,
}: {
  docs: IncorporationDoc[];
  userId: string | null;
  onChange: (docs: IncorporationDoc[]) => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const photoRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setError("");
    for (const file of Array.from(files)) {
      const max = userId ? CLOUD_DOC_MAX_BYTES : LOCAL_DOC_MAX_BYTES;
      if (file.size > max) {
        setError(
          `"${file.name}" is ${formatBytes(file.size)} — too large to keep ${userId ? "in your account" : "in this browser"} (max ${formatBytes(max)}). Try a photo instead of a scan, or a smaller file.`
        );
        continue;
      }
      setBusy(true);
      try {
        let dataUrl: string;
        if (file.type.startsWith("image/")) {
          const processed = await processImageFile(file);
          if (!processed.ok) throw new Error(processed.error);
          dataUrl = processed.dataUrl;
        } else if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
          dataUrl = await new Promise<string>((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(String(r.result));
            r.onerror = () => reject(new Error("Could not read that file."));
            r.readAsDataURL(file);
          });
          if (dataUrlBytes(dataUrl) > max) throw new Error(`"${file.name}" is too large to keep (over ${formatBytes(max)}).`);
        } else {
          throw new Error(`"${file.name}" isn't a photo or PDF — those are the two kinds we keep.`);
        }
        const doc: IncorporationDoc = {
          id: uid("doc"),
          name: file.name,
          addedAt: new Date().toISOString().slice(0, 10),
        };
        if (userId && supabase) {
          doc.storagePath = await uploadProfileDoc(supabase, userId, "company", doc, dataUrl);
        } else {
          doc.dataUrl = dataUrl;
        }
        onChange([...docs, doc]);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not add that document.");
      } finally {
        setBusy(false);
      }
    }
  };

  const viewDoc = async (doc: IncorporationDoc) => {
    if (doc.storagePath && supabase) {
      const url = await profileDocUrl(supabase, doc.storagePath);
      if (url) window.open(url, "_blank");
      return;
    }
    if (doc.dataUrl) window.open(doc.dataUrl, "_blank");
  };

  const removeDoc = async (doc: IncorporationDoc) => {
    if (doc.storagePath && supabase) {
      try {
        await deleteProfileDoc(supabase, doc.storagePath);
      } catch {
        /* file may already be gone — still remove the listing */
      }
    }
    onChange(docs.filter((d) => d.id !== doc.id));
  };

  return (
    <div>
      <div className="d-flex gap-2 flex-wrap">
        <button type="button" className="btn btn-outline-primary btn-sm" disabled={busy} onClick={() => photoRef.current?.click()}>
          📷 Take photo
        </button>
        <button type="button" className="btn btn-outline-secondary btn-sm" disabled={busy} onClick={() => fileRef.current?.click()}>
          Choose file (PDF or photo)
        </button>
        <input
          ref={photoRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="d-none"
          onChange={(e) => void handleFiles(e.target.files)}
        />
        <input
          ref={fileRef}
          type="file"
          accept=".pdf,.jpg,.jpeg,.png,image/*,application/pdf"
          className="d-none"
          onChange={(e) => void handleFiles(e.target.files)}
        />
      </div>
      {busy && <p className="small text-muted mt-2 mb-0">Uploading…</p>}
      {error && <div className="alert alert-warning py-2 mt-2 mb-0">{error}</div>}
      {docs.length > 0 && (
        <ul className="list-group mt-2">
          {docs.map((d) => (
            <li key={d.id} className="list-group-item d-flex justify-content-between align-items-center gap-2">
              <span className="text-break">
                📄 {d.name} <small className="text-muted">· added {d.addedAt}</small>
              </span>
              <span className="d-inline-flex gap-2 flex-shrink-0">
                <button type="button" className="btn btn-sm btn-outline-primary" onClick={() => void viewDoc(d)}>
                  View
                </button>
                <button type="button" className="btn btn-sm btn-outline-danger" onClick={() => void removeDoc(d)}>
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* The wizard                                                          */
/* ------------------------------------------------------------------ */

type StepId =
  | "business"
  | "accounts"
  | "income"
  | "categories"
  | "assets"
  | "incorporation"
  | "startdate"
  | "incomedate"
  | "chart"
  | "summary";

interface StepDef {
  id: StepId;
  title: string;
  sub: string;
  encourage?: string;
}

function stepsFor(profile: ProfileKey): StepDef[] {
  const steps: StepDef[] = [
    {
      id: "business",
      title: profile === "company" ? "Let's set up your business" : "About you",
      sub:
        profile === "company"
          ? "Tell us about your business — this is what shows on your invoices and reports."
          : "A few details about you — they show on your documents.",
    },
    { id: "accounts", title: "Your accounts", sub: "Which bank, credit card and cash accounts does the business use?" },
    { id: "income", title: "How money comes in", sub: "List the ways your business earns money — one line per stream." },
    {
      id: "categories",
      title: "What you earn and spend on",
      sub: "A few categories keep your reports tidy. You can add more any time.",
    },
    {
      id: "assets",
      title: "What you own and owe",
      sub: "List the bigger things the business owns, and what it owes.",
      encourage: "Halfway there — nice going.",
    },
  ];
  if (profile === "company") {
    steps.push({
      id: "incorporation",
      title: "Incorporation",
      sub: "Only for corporations. If you're not incorporated, skip this step — it doesn't apply to you.",
    });
  }
  steps.push(
    {
      id: "startdate",
      title: "When did the business start?",
      sub: "Your books start counting from this day.",
      encourage: "Almost there — two quick dates, then your Chart of Accounts.",
    },
    {
      id: "incomedate",
      title: "When does income tracking start?",
      sub: "Usually the same day the business started — but not always.",
    },
    {
      id: "chart",
      title: "Your Chart of Accounts",
      sub: "These are the buckets your money goes into. Tick the ones that fit your business.",
      encourage: "Last big step — then you're done.",
    },
    { id: "summary", title: "You're all set", sub: "Here's what you set up — check it over, then start using your books." }
  );
  return steps;
}

function resolvedBusinessType(d: OnboardingDraft): string {
  return d.businessType === "Other" ? d.businessTypeOther : d.businessType;
}

function MoneyInput({ value, onChange, placeholder }: { value: number; onChange: (v: number) => void; placeholder?: string }) {
  return (
    <div className="input-group">
      <span className="input-group-text">$</span>
      <input
        type="number"
        min="0"
        step="0.01"
        className="form-control"
        value={value === 0 ? "" : String(value)}
        placeholder={placeholder ?? "0.00"}
        onChange={(e) => onChange(parseFloat(e.target.value) || 0)}
      />
    </div>
  );
}

export function OnboardingWizard({
  profile,
  draft: initialDraft,
  existingAccounts,
  userId,
  initialStep = 0,
  hasExistingBooks = false,
  onboardingDone = false,
  onClearAll,
  onSaveDraft,
  onFinish,
  onExit,
  hintDismissed = false,
  onDismissHint,
}: {
  profile: ProfileKey;
  draft: OnboardingDraft;
  existingAccounts: Account[];
  userId: string | null;
  initialStep?: number;
  /** True when this account already has books (e.g. demo books from
      before the empty-start change). The wizard asks up front whether
      to keep them or clear them, instead of silently mixing. */
  hasExistingBooks?: boolean;
  onboardingDone?: boolean;
  onClearAll?: () => Promise<void>;
  onSaveDraft: (draft: OnboardingDraft, step: number) => void;
  onFinish: (draft: OnboardingDraft) => void;
  onExit: () => void;
  /** "How this works" hint dismissal, owned by the parent so it
      survives wizard remounts (Skip setup / Continue setup, Clear).
      Dismissing once hides it for the whole page session. */
  hintDismissed?: boolean;
  onDismissHint?: () => void;
}) {
  const steps = stepsFor(profile);
  const [step, setStep] = useState(Math.min(initialStep, steps.length - 1));
  const [draft, setDraft] = useState<OnboardingDraft>(initialDraft);
  const [exampleStep, setExampleStep] = useState<string | null>(null);
  /* First question when the account already has books and setup was
     never finished: keep them, or clear everything and start empty?
     Only asked once, at the start — "Review your setup" on a finished
     account never asks again. */
  const [existingChoice, setExistingChoice] = useState<"pending" | "keep">(hasExistingBooks && !onboardingDone ? "pending" : "keep");
  const [clearConfirm, setClearConfirm] = useState(false);
  const [clearing, setClearing] = useState(false);

  const set = (patch: Partial<OnboardingDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const current = steps[step];

  /* The draft is saved as the user types (debounced), not only on
     Next/Back — so "Skip setup for now", a reload, or a remount never
     loses the current step's entries. The hint says "Nothing is final
     until the last screen", so entries must survive leaving mid-step.
     Saved via refs so the timers never go stale; the unmount save is
     skipped after Finish (Finish already applied the draft). */
  const draftRef = useRef(draft);
  const stepRef = useRef(step);
  const saveDraftRef = useRef(onSaveDraft);
  const finishedRef = useRef(false);
  const firstSaveRef = useRef(true);
  useEffect(() => {
    draftRef.current = draft;
  });
  useEffect(() => {
    stepRef.current = step;
  });
  useEffect(() => {
    saveDraftRef.current = onSaveDraft;
  });
  useEffect(() => {
    if (firstSaveRef.current) {
      firstSaveRef.current = false;
      return;
    }
    const t = window.setTimeout(() => saveDraftRef.current(draftRef.current, stepRef.current), 500);
    return () => window.clearTimeout(t);

  }, [draft, step]);
  useEffect(() => {
    return () => {
      if (!finishedRef.current) saveDraftRef.current(draftRef.current, stepRef.current);
    };

  }, []);
  const exit = () => {
    saveDraftRef.current(draftRef.current, stepRef.current);
    onExit();
  };
  const finish = () => {
    finishedRef.current = true;
    onFinish(draft);
  };

  /* When the Chart of Accounts step opens, rebuild its picks from
     everything collected so far (bank accounts, income sources,
     categories, assets, liabilities) — keeping the user's earlier
     ticks and renames. Render-time adjustment keyed by step entry
     (React's alternative to a setState-in-effect sync): runs once
     each time the step is entered, never while editing it. */
  const [chartEnteredAt, setChartEnteredAt] = useState(-1);
  if (steps[step].id === "chart" && chartEnteredAt !== step) {
    setChartEnteredAt(step);
    setDraft((d) => {
      const fresh = buildChartPicks({
        businessType: resolvedBusinessType(d),
        existing: existingAccounts,
        bankAccounts: d.bankAccounts,
        incomeSources: d.incomeSources,
        revenueCategories: d.revenueCategories,
        expenseCategories: d.expenseCategories,
        assets: d.assets,
        liabilities: d.liabilities,
      });
      const saved = new Map(d.chart.map((p) => [p.key, p]));
      const merged = fresh.map((p) => {
        const s = saved.get(p.key);
        return s ? { ...p, ticked: s.ticked, name: s.name } : p;
      });
      const savedNames = new Set(merged.map((p) => p.name.trim().toLowerCase()));
      for (const p of d.chart) {
        if (p.source === "custom" && !merged.some((m) => m.key === p.key) && !savedNames.has(p.name.trim().toLowerCase())) {
          merged.push(p);
        }
      }
      return { ...d, chart: merged };
    });
  }

  const goTo = (i: number) => {
    onSaveDraft(draft, Math.max(0, Math.min(steps.length - 1, i)));
    setStep(Math.max(0, Math.min(steps.length - 1, i)));
  };
  const goNext = () => goTo(step + 1);
  const goBack = () => goTo(step - 1);

  const tickedCount = draft.chart.filter((p) => p.ticked).length;
  const bankTotal = draft.bankAccounts.reduce((s, b) => s + (b.type === "credit-card" ? -b.openingBalance : b.openingBalance), 0);
  const assetTotal = draft.assets.reduce((s, a) => s + a.value, 0);
  const liabTotal = draft.liabilities.reduce((s, l) => s + l.value, 0);

  /* ---------------- step bodies ---------------- */

  const businessStep = (
    <div>
      {profile === "company" ? (
        <>
          <WF
            label="Legal business name"
            hint="The official name on your registration — it goes on legal documents."
            help="Your legal name is the name the business is registered under. For a sole proprietor it's usually your own name; for a corporation it's the name on the certificate of incorporation."
          >
            <input className="form-control" value={draft.legalName} placeholder="e.g. Demo Consulting Ltd." onChange={(e) => set({ legalName: e.target.value })} />
          </WF>
          <WF
            label="Operating name"
            hint="The name customers see — often the same as the legal name."
            help="Your operating name (or “trade name”) is what you put on invoices and your website. If you trade under the legal name, just repeat it here."
          >
            <input className="form-control" value={draft.operatingName} placeholder="e.g. Demo Consulting Ltd." onChange={(e) => set({ operatingName: e.target.value })} />
          </WF>
          <PresetSelect
            label="Business type"
            hint="This changes a few things later — for example, which equity accounts your chart gets."
            help="Sole proprietorship: you are the business. Partnership: two or more owners. Corporation: a separate legal company. Pick the closest one, or choose Other and type it in."
            value={draft.businessType}
            other={draft.businessTypeOther}
            options={BUSINESS_TYPES}
            placeholder="e.g. Non-profit"
            onChange={(v) => set({ businessType: v })}
            onOtherChange={(v) => set({ businessTypeOther: v })}
          />
          <WF label="Business address" help="Where the business is based. It prints on invoices so customers know where to find you.">
            <input className="form-control" value={draft.companyAddress} placeholder="e.g. 123 Sample Street, Toronto, ON M1M 1M1" onChange={(e) => set({ companyAddress: e.target.value })} />
          </WF>
          <div className="row">
            <div className="col-md-6">
              <WF label="Business phone" help="The number customers and suppliers call you on.">
                <input className="form-control" value={draft.companyPhone} placeholder="e.g. +1 416-555-0100" onChange={(e) => set({ companyPhone: e.target.value })} />
              </WF>
            </div>
            <div className="col-md-6">
              <WF label="Business email" help="The email for invoices and bills.">
                <input type="email" className="form-control" value={draft.companyEmail} placeholder="e.g. hello@democonsulting.example" onChange={(e) => set({ companyEmail: e.target.value })} />
              </WF>
            </div>
          </div>
          <div className="row">
            <div className="col-md-6">
              <WF label="Business Number (BN)" help="The 9-digit number the CRA gave you when you registered, usually followed by letters and digits (like 123456789RC0001). It's on your CRA letters. Leave it blank if you don't have one yet — you can add it later in Setup.">
                <input className="form-control" value={draft.businessNumber} placeholder="e.g. 123456789RC0001" onChange={(e) => set({ businessNumber: e.target.value })} />
              </WF>
            </div>
            <div className="col-md-6">
              <WF label="HST / GST number" help="Your sales-tax number, if you're registered for GST/HST. It prints on your invoices so customers can claim their tax credits.">
                <input className="form-control" value={draft.hstNumber} placeholder="e.g. 123456789RT0001" onChange={(e) => set({ hstNumber: e.target.value })} />
              </WF>
            </div>
          </div>
          <WhyAsk>
            The Business Number and HST number are how the tax office identifies your business. We only ask so they can
            print correctly on your invoices — if you don&apos;t have them yet, skip them and add them later.
          </WhyAsk>
          <WF
            label="Fiscal year-end"
            hint="The last day of your business year — most small businesses use December 31."
            help="Your fiscal year-end is the day your annual books close. It decides which year your income and expenses belong to. December 31 is the usual choice; some businesses pick a different date."
          >
            <input className="form-control" value={draft.fiscalYearEnd} placeholder="e.g. December 31" onChange={(e) => set({ fiscalYearEnd: e.target.value })} />
          </WF>
        </>
      ) : (
        <>
          <WF label="Full name" hint="Your name, as it should appear on your documents." help="This is the name that shows at the top of your personal reports and documents.">
            <input className="form-control" value={draft.fullName} placeholder="e.g. Alex Morgan" onChange={(e) => set({ fullName: e.target.value })} />
          </WF>
          <WF label="Email" help="Where we reach you about your books.">
            <input type="email" className="form-control" value={draft.email} placeholder="e.g. alex.morgan@example.com" onChange={(e) => set({ email: e.target.value })} />
          </WF>
          <WF label="Phone" help="A number where you can be reached.">
            <input className="form-control" value={draft.phone} placeholder="e.g. +1 416-555-0100" onChange={(e) => set({ phone: e.target.value })} />
          </WF>
          <WF label="Address" help="Your home address, for your records.">
            <input className="form-control" value={draft.address} placeholder="e.g. 123 Sample Street, Toronto, ON M1M 1M1" onChange={(e) => set({ address: e.target.value })} />
          </WF>
        </>
      )}
    </div>
  );

  const accountsStep = (
    <div>
      <p className="text-muted small">
        Only the accounts the business uses — not your personal ones. The opening balance is how much was in the
        account on your business start date.
      </p>
      {draft.bankAccounts.length === 0 && <p className="text-muted">No accounts added yet — add your main one below.</p>}
      {draft.bankAccounts.map((b, i) => (
        <div key={b.id} className="card p-3 mb-2">
          <div className="row g-2 align-items-end">
            <div className="col-md-5">
              <WF label="Account name" help="Give it a name you'll recognise — your bank and the kind of account.">
                <input
                  className="form-control"
                  value={b.name}
                  placeholder="e.g. TD Business Chequing"
                  onChange={(e) =>
                    set({ bankAccounts: draft.bankAccounts.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })
                  }
                />
              </WF>
            </div>
            <div className="col-md-3">
              <WF label="Type" help="Bank account or cash: money you have. Credit card: money you owe.">
                <select
                  className="form-select"
                  value={b.type}
                  onChange={(e) =>
                    set({
                      bankAccounts: draft.bankAccounts.map((x, j) =>
                        j === i ? { ...x, type: e.target.value as BankAccountItem["type"] } : x
                      ),
                    })
                  }
                >
                  <option value="bank">Bank account</option>
                  <option value="credit-card">Credit card</option>
                  <option value="cash">Cash</option>
                </select>
              </WF>
            </div>
            <div className="col-md-3">
              <WF
                label="Opening balance"
                help="How much was in the account (or owed on the card) on your business start date. It tells the books where you started, so today's balance comes out right."
              >
                <MoneyInput
                  value={b.openingBalance}
                  onChange={(v) =>
                    set({ bankAccounts: draft.bankAccounts.map((x, j) => (j === i ? { ...x, openingBalance: v } : x)) })
                  }
                />
              </WF>
            </div>
            <div className="col-md-1">
              <button
                type="button"
                className="btn btn-sm btn-outline-danger mb-3"
                aria-label="Remove this account"
                onClick={() => set({ bankAccounts: draft.bankAccounts.filter((_, j) => j !== i) })}
              >
                ✕
              </button>
            </div>
          </div>
        </div>
      ))}
      <button
        type="button"
        className="btn btn-outline-primary btn-sm"
        onClick={() =>
          set({
            bankAccounts: [...draft.bankAccounts, { id: uid("ba"), name: "", type: "bank", openingBalance: 0 }],
          })
        }
      >
        + Add an account
      </button>
      <WhyAsk>
        Your opening balances are the starting point for every report. Without them, the books think you started with
        nothing — with them, your cash balance is right from day one.
      </WhyAsk>
    </div>
  );

  const incomeStep = (
    <div>
      <p className="text-muted small">
        A source is a <em>kind</em> of money — like “Consulting fees” — not a customer. You&apos;ll add customers when
        you send your first invoice.
      </p>
      {draft.incomeSources.length === 0 && <p className="text-muted">No income sources yet — add the main one below.</p>}
      {draft.incomeSources.map((s, i) => (
        <div key={s.id} className="card p-3 mb-2">
          <div className="row g-2 align-items-end">
            <div className="col-md-6">
              <WF label="Income source" help="What do you call this way of earning money? Use words you'd recognise in a report.">
                <input
                  className="form-control"
                  value={s.name}
                  placeholder="e.g. Consulting fees"
                  onChange={(e) =>
                    set({ incomeSources: draft.incomeSources.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })
                  }
                />
              </WF>
            </div>
            <div className="col-md-5">
              <PresetSelect
                label="Category"
                help="A broad group for this source — it keeps your income report tidy."
                value={INCOME_CATEGORIES.includes(s.category) ? s.category : s.category === "Other" ? "Other" : ""}
                other={s.categoryOther ?? ""}
                options={INCOME_CATEGORIES}
                placeholder="e.g. Training"
                onChange={(v) =>
                  set({
                    incomeSources: draft.incomeSources.map((x, j) =>
                      j === i ? { ...x, category: v, categoryOther: v === "Other" ? x.categoryOther ?? "" : undefined } : x
                    ),
                  })
                }
                onOtherChange={(v) =>
                  set({ incomeSources: draft.incomeSources.map((x, j) => (j === i ? { ...x, categoryOther: v } : x)) })
                }
              />
            </div>
            <div className="col-md-1">
              <button
                type="button"
                className="btn btn-sm btn-outline-danger mb-3"
                aria-label="Remove this income source"
                onClick={() => set({ incomeSources: draft.incomeSources.filter((_, j) => j !== i) })}
              >
                ✕
              </button>
            </div>
          </div>
        </div>
      ))}
      <button
        type="button"
        className="btn btn-outline-primary btn-sm"
        onClick={() => set({ incomeSources: [...draft.incomeSources, { id: uid("is"), name: "", category: "Services" }] })}
      >
        + Add an income source
      </button>
    </div>
  );

  const categoryRows = (
    title: string,
    items: CategoryItem[],
    kind: "revenue" | "expense",
    hint: string
  ) => (
    <div className="mb-3">
      <h3 className="h6">{title}</h3>
      <p className="text-muted small">{hint}</p>
      {items.map((c, i) => (
        <div key={`${kind}-${i}`} className="row g-2 align-items-end mb-2">
          <div className="col-md-7">
            <input
              className="form-control"
              value={c.name}
              placeholder={kind === "revenue" ? "e.g. Consulting Revenue" : "e.g. Rent"}
              aria-label={`${title} name`}
              onChange={(e) => {
                const next = [...items];
                next[i] = { ...next[i], name: e.target.value };
                set(kind === "revenue" ? { revenueCategories: next } : { expenseCategories: next });
              }}
            />
          </div>
          <div className="col-md-4">
            <MoneyInput
              value={c.opening ?? 0}
              placeholder="Opening (optional)"
              onChange={(v) => {
                const next = [...items];
                next[i] = { ...next[i], opening: v };
                set(kind === "revenue" ? { revenueCategories: next } : { expenseCategories: next });
              }}
            />
          </div>
          <div className="col-md-1">
            <button
              type="button"
              className="btn btn-sm btn-outline-danger"
              aria-label="Remove this category"
              onClick={() => {
                const next = items.filter((_, j) => j !== i);
                set(kind === "revenue" ? { revenueCategories: next } : { expenseCategories: next });
              }}
            >
              ✕
            </button>
          </div>
        </div>
      ))}
      <button
        type="button"
        className="btn btn-outline-primary btn-sm"
        onClick={() => {
          const next = [...items, { name: "", opening: 0 }];
          set(kind === "revenue" ? { revenueCategories: next } : { expenseCategories: next });
        }}
      >
        + Add a {kind === "revenue" ? "revenue" : "expense"} category
      </button>
    </div>
  );

  const categoriesStep = (
    <div>
      <p className="text-muted small">
        Categories are the labels on your money. Start with a handful — the ones you&apos;ll actually use. The
        opening figure is money already earned or spent in that category before your start date, just for reference.
      </p>
      {categoryRows("Revenue categories — money coming in", draft.revenueCategories, "revenue", "Each one becomes an income account in your Chart of Accounts.")}
      {categoryRows("Expense categories — money going out", draft.expenseCategories, "expense", "Each one becomes an expense account in your Chart of Accounts.")}
      <WhyAsk>
        Opening figures don&apos;t change any totals — your ledger starts from your start date. They&apos;re recorded
        so you can see what happened before the books began.
      </WhyAsk>
    </div>
  );

  const itemRows = <T extends { id: string; name: string; type: string; value: number }>(
    title: string,
    items: T[],
    typeOptions: string[],
    onChange: (items: T[]) => void,
    namePlaceholder: string,
    valueLabel: string
  ) => (
    <div className="mb-3">
      <h3 className="h6">{title}</h3>
      {items.map((it, i) => (
        <div key={it.id} className="card p-3 mb-2">
          <div className="row g-2 align-items-end">
            <div className="col-md-5">
              <WF label="Name" help="What do you call it? Use a name you'll recognise later.">
                <input
                  className="form-control"
                  value={it.name}
                  placeholder={namePlaceholder}
                  onChange={(e) => {
                    const next = [...items];
                    next[i] = { ...next[i], name: e.target.value };
                    onChange(next);
                  }}
                />
              </WF>
            </div>
            <div className="col-md-4">
              <PresetSelect
                label="Type"
                help="The broad group this belongs to — it decides where it sits in your reports."
                value={typeOptions.includes(it.type) ? it.type : it.type ? "Other" : ""}
                other={typeOptions.includes(it.type) ? "" : it.type}
                options={typeOptions}
                onChange={(v) => {
                  const next = [...items];
                  next[i] = { ...next[i], type: v === "Other" ? next[i].type : v };
                  onChange(next);
                }}
                onOtherChange={(v) => {
                  const next = [...items];
                  next[i] = { ...next[i], type: v };
                  onChange(next);
                }}
              />
            </div>
            <div className="col-md-2">
              <WF label={valueLabel} help="What it's worth (assets) or what you owe on it (liabilities) on your start date.">
                <MoneyInput
                  value={it.value}
                  onChange={(v) => {
                    const next = [...items];
                    next[i] = { ...next[i], value: v };
                    onChange(next);
                  }}
                />
              </WF>
            </div>
            <div className="col-md-1">
              <button type="button" className="btn btn-sm btn-outline-danger mb-3" aria-label={`Remove ${it.name || "this item"}`} onClick={() => onChange(items.filter((_, j) => j !== i))}>
                ✕
              </button>
            </div>
          </div>
        </div>
      ))}
      <button
        type="button"
        className="btn btn-outline-primary btn-sm"
        onClick={() =>
          onChange([...items, { id: uid("al"), name: "", type: typeOptions[0], value: 0 } as T])
        }
      >
        + Add one
      </button>
    </div>
  );

  const assetsStep = (
    <div>
      <p className="text-muted small">
        Only what belongs to the business — not your house or personal car. Small everyday items don&apos;t need
        listing. The value is what it was worth (or what you owed) on your business start date.
      </p>
      {itemRows<AssetItem>("Assets — what the business owns", draft.assets, ASSET_TYPES, (v) => set({ assets: v }), "e.g. Laptop", "Value")}
      {itemRows<LiabilityItem>("Liabilities — what the business owes", draft.liabilities, LIABILITY_TYPES, (v) => set({ liabilities: v }), "e.g. Business loan — TD", "Amount owed")}
    </div>
  );

  const incorporationStep = (
    <div>
      <p className="text-muted small">
        This step is only for corporations. Your incorporation papers stay with your books, so the details that matter
        are always at hand.
      </p>
      <div className="row">
        <div className="col-md-6">
          <WF label="Incorporation date" help="The date on your certificate of incorporation — the day the company legally came into being.">
            <DateField label="Incorporation date" value={draft.incorporationDate} onChange={(v) => set({ incorporationDate: v })} />
          </WF>
        </div>
        <div className="col-md-6">
          <PresetSelect
            label="Jurisdiction"
            hint="Where the company was incorporated."
            help="The province (or federal Canada) that issued your incorporation. It decides which corporate rules apply to you."
            value={draft.incorporationJurisdiction}
            other={draft.incorporationJurisdictionOther}
            options={PROVINCES}
            onChange={(v) => set({ incorporationJurisdiction: v })}
            onOtherChange={(v) => set({ incorporationJurisdictionOther: v })}
          />
        </div>
      </div>
      <div className="row">
        <div className="col-md-6">
          <WF label="Corporation number" help="The number on your certificate of incorporation — Ontario numbers are 7 digits. It's different from your Business Number.">
            <input className="form-control" value={draft.corporationNumber} placeholder="e.g. 1000123456" onChange={(e) => set({ corporationNumber: e.target.value })} />
          </WF>
        </div>
        <div className="col-md-6">
          <WF label="Directors" help="The people on the board — one per line or separated by commas.">
            <input className="form-control" value={draft.directors} placeholder="e.g. Alex Morgan" onChange={(e) => set({ directors: e.target.value })} />
          </WF>
        </div>
      </div>
      <WF
        label="Incorporation documents"
        hint="Certificate of incorporation, articles, bylaws — photos or PDFs. Stored privately in your account."
        help="Upload the papers so they're always with your books. Photos are shrunk to save space; PDFs are kept as-is. Only you can see them."
      >
        <IncorporationDocsEditor docs={draft.incorporationDocs} userId={userId} onChange={(docs) => set({ incorporationDocs: docs })} />
      </WF>
    </div>
  );

  const startDateStep = (
    <div>
      <WF
        label="Business start date"
        hint="Your books start counting from this day."
        help="The first day the business existed. Anything before this date doesn't belong in this set of books, and your reports start counting from here."
      >
        <DateField label="Business start date" value={draft.businessStartDate} onChange={(v) => set({ businessStartDate: v })} />
      </WF>
      <p className="text-muted small">Not sure of the exact day? Your best guess is fine — you can change it later in Setup.</p>
      <WhyAsk>
        The start date is the line in the sand. Opening balances are posted on this date, and every report runs from
        here forward — so picking the real start date keeps your first-year reports honest.
      </WhyAsk>
    </div>
  );

  const incomeDateStep = (
    <div>
      <WF
        label="Income start date"
        hint="When income tracking begins. For most businesses, it's the same as the business start date."
        help="The first day you started earning money. Sometimes a business exists for a while before its first client pays — say you incorporated in January but your first invoice went out in March."
      >
        <DateField label="Income start date" value={draft.incomeStartDate} onChange={(v) => set({ incomeStartDate: v })} />
      </WF>
      <button
        type="button"
        className="btn btn-link btn-sm p-0"
        onClick={() => set({ incomeStartDate: draft.businessStartDate })}
        disabled={!draft.businessStartDate}
      >
        Same as business start date
      </button>
      <WhyAsk>
        Splitting the two dates matters when the business existed before it earned anything. If you&apos;re not sure,
        use the same date for both — that&apos;s right for most businesses.
      </WhyAsk>
    </div>
  );

  const [customName, setCustomName] = useState("");
  const [customType, setCustomType] = useState(QB_TYPES[0].label);

  /* Account numbers shown next to each chart row — the same numbers
     the finish step will assign, so the preview never lies. */
  const chartCodes = assignChartCodes(draft.chart, existingAccounts);

  const chartStep = (
    <div>
      <p className="text-muted small">
        Your Chart of Accounts is the list of buckets your money goes into — one bucket per bank account, per kind of
        income, per kind of expense. Every invoice, bill and payment lands in one of these buckets, and your reports
        are just the buckets added up. Tick the ones that fit; untick the rest. You can rename any bucket, and add
        your own at the bottom of the list. The number next to each bucket is its account number — 1000s are things
        you own, 2000s things you owe, 3000s your stake, 4000s income, 5000s and up costs.
      </p>
      {QB_TYPES.map((t) => {
        const picks = draft.chart.filter((p) => p.qbType === t.label);
        if (picks.length === 0) return null;
        return (
          <div key={t.label} className="card mb-3">
            <div className="card-body">
              <h3 className="h6 mb-0">
                {t.label} <HelpTip text={t.blurb} />
              </h3>
              <p className="text-muted small mb-2">{t.blurb}</p>
              {picks.map((p) => (
                <div key={p.key} className="d-flex gap-2 align-items-center mb-1">
                  <input
                    type="checkbox"
                    className="form-check-input flex-shrink-0"
                    checked={p.ticked}
                    aria-label={`Include ${p.name}`}
                    onChange={(e) =>
                      set({ chart: draft.chart.map((x) => (x.key === p.key ? { ...x, ticked: e.target.checked } : x)) })
                    }
                  />
                  <span className="text-muted small flex-shrink-0" style={{ width: 40 }} title="Account number">
                    {chartCodes.get(p.key) ?? ""}
                  </span>
                  <input
                    className="form-control form-control-sm"
                    value={p.name}
                    aria-label="Account name"
                    onChange={(e) =>
                      set({ chart: draft.chart.map((x) => (x.key === p.key ? { ...x, name: e.target.value } : x)) })
                    }
                  />
                  {p.source !== "standard" && p.source !== "existing" && (
                    <span className="badge text-bg-light text-muted flex-shrink-0">
                      {p.source === "bank"
                        ? "from your accounts"
                        : p.source === "income"
                          ? "from your income"
                          : p.source === "category"
                            ? "from your categories"
                            : p.source === "asset"
                              ? "from your assets"
                              : p.source === "liability"
                                ? "from what you owe"
                                : "added by you"}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        );
      })}
      <div className="card">
        <div className="card-body">
          <h3 className="h6">Add your own account</h3>
          <div className="row g-2 align-items-end">
            <div className="col-md-4">
              <label className="form-label" htmlFor="custom-acct-type">
                Type
              </label>
              <select id="custom-acct-type" className="form-select" value={customType} onChange={(e) => setCustomType(e.target.value)}>
                {QB_TYPES.map((t) => (
                  <option key={t.label} value={t.label}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="col-md-6">
              <label className="form-label" htmlFor="custom-acct-name">
                Account name
              </label>
              <input
                id="custom-acct-name"
                className="form-control"
                value={customName}
                placeholder="e.g. Client gifts"
                onChange={(e) => setCustomName(e.target.value)}
              />
            </div>
            <div className="col-md-2">
              <button
                type="button"
                className="btn btn-outline-primary w-100"
                disabled={!customName.trim()}
                onClick={() => {
                  const pick: ChartPick = {
                    key: `custom:${uid("cp")}`,
                    qbType: customType,
                    name: customName.trim(),
                    ticked: true,
                    source: "custom",
                  };
                  set({ chart: [...draft.chart, pick] });
                  setCustomName("");
                }}
              >
                Add
              </button>
            </div>
          </div>
          <p className="text-muted small mb-0 mt-2">
            Pick the group it belongs to, type the name, and it joins your chart. {qbTypeFor(customType).blurb}
          </p>
        </div>
      </div>
    </div>
  );

  const summaryStep = (
    <div>
      <p className="text-muted">
        Here&apos;s what you set up. Check it over — anything wrong, jump back and fix it. When you finish, your books
        open with these details in place.
      </p>
      {[
        { step: "business", label: profile === "company" ? "Business" : "About you", text: profile === "company" ? [draft.operatingName || draft.legalName || "—", draft.businessType ? (resolvedBusinessType(draft) || "") : "", draft.companyAddress || ""].filter(Boolean).join(" · ") : [draft.fullName || "—", draft.email || ""].filter(Boolean).join(" · ") },
        { step: "accounts", label: "Accounts", text: draft.bankAccounts.length === 0 ? "None added" : `${draft.bankAccounts.length} account${draft.bankAccounts.length === 1 ? "" : "s"} · opening ${bankTotal >= 0 ? "+" : "−"}$${Math.abs(bankTotal).toLocaleString("en-CA", { minimumFractionDigits: 2 })}` },
        { step: "income", label: "Income sources", text: draft.incomeSources.length === 0 ? "None added" : draft.incomeSources.map((s) => s.name || "Unnamed").join(", ") },
        { step: "categories", label: "Categories", text: `${draft.revenueCategories.length} revenue · ${draft.expenseCategories.length} expense` },
        { step: "assets", label: "Assets & liabilities", text: `$${assetTotal.toLocaleString("en-CA")} owned · $${liabTotal.toLocaleString("en-CA")} owed` },
        ...(profile === "company"
          ? [{ step: "incorporation", label: "Incorporation", text: draft.incorporationDate ? `Incorporated ${draft.incorporationDate} · ${draft.incorporationJurisdiction || ""} · ${draft.incorporationDocs.length} document${draft.incorporationDocs.length === 1 ? "" : "s"}` : "Skipped — not incorporated" }]
          : []),
        { step: "startdate", label: "Business start date", text: draft.businessStartDate || "Not set" },
        { step: "incomedate", label: "Income start date", text: draft.incomeStartDate || "Not set" },
        { step: "chart", label: "Chart of Accounts", text: `${tickedCount} account${tickedCount === 1 ? "" : "s"} in your chart` },
      ].map((row) => (
        <div key={row.step} className="d-flex justify-content-between align-items-center gap-2 border-bottom py-2">
          <div>
            <strong className="small">{row.label}</strong>
            <div className="text-muted small">{row.text}</div>
          </div>
          <button type="button" className="btn btn-sm btn-outline-secondary flex-shrink-0" onClick={() => goTo(steps.findIndex((s) => s.id === row.step))}>
            Change
          </button>
        </div>
      ))}
      <div className="card mt-4">
        <div className="card-body">
          <h3 className="h6">What happens next</h3>
          <ul className="mb-0 small">
            <li>Your opening balances are posted to the books on your business start date.</li>
            <li>Your Chart of Accounts becomes the live chart used by Books and the ledger.</li>
            <li>You can change any of this later in Setup — or add your first invoice, bill or payment right away.</li>
          </ul>
        </div>
      </div>
    </div>
  );

  const body = (() => {
    switch (current.id) {
      case "business":
        return businessStep;
      case "accounts":
        return accountsStep;
      case "income":
        return incomeStep;
      case "categories":
        return categoriesStep;
      case "assets":
        return assetsStep;
      case "incorporation":
        return incorporationStep;
      case "startdate":
        return startDateStep;
      case "incomedate":
        return incomeDateStep;
      case "chart":
        return chartStep;
      case "summary":
        return summaryStep;
    }
  })();

  return (
    <div className="modal-backdrop-custom" role="presentation">
      <div className="modal-card wide p-4" role="dialog" aria-modal="true" aria-label="Set up your business">
        {!hintDismissed && (
          <div className="alert alert-info d-flex justify-content-between gap-2 py-2">
            <span className="small">
              <strong>How this works:</strong> one screen at a time. <strong>Next</strong> saves and moves on,{" "}
              <strong>Back</strong> goes back, <strong>Skip</strong> jumps past a step that doesn&apos;t apply. Nothing
              is final until the last screen — you can change anything later in Setup.
            </span>
            <button type="button" className="btn-close btn-sm" aria-label="Dismiss this hint" onClick={() => onDismissHint?.()} />
          </div>
        )}
        <div className="d-flex justify-content-between align-items-baseline gap-2">
          <div>
            {existingChoice === "pending" ? (
              <>
                <div className="text-muted small">Before we start</div>
                <h2 className="h4 mb-0">This account already has books in it</h2>
                <p className="text-muted mb-0">
                  There are already invoices, bills and accounts here — for example demo books from an earlier
                  version. Choose what to do with them before we set anything up.
                </p>
              </>
            ) : (
              <>
                <div className="text-muted small">
                  Step {step + 1} of {steps.length}
                  {current.encourage ? ` · ${current.encourage}` : ""}
                </div>
                <h2 className="h4 mb-0">{current.title}</h2>
                <p className="text-muted mb-0">{current.sub}</p>
              </>
            )}
          </div>
          <button type="button" className="btn btn-sm btn-link text-muted flex-shrink-0" onClick={exit}>
            Skip setup for now
          </button>
        </div>
        {existingChoice !== "pending" && (
          <div className="progress mt-3 mb-4" role="progressbar" aria-valuenow={step + 1} aria-valuemin={1} aria-valuemax={steps.length} aria-label="Setup progress">
            <div className="progress-bar" style={{ width: `${((step + 1) / steps.length) * 100}%` }} />
          </div>
        )}

        {existingChoice === "pending" ? (
          <div className="mt-3">
            <div className="card mb-3">
              <div className="card-body">
                <h3 className="h6">Keep my existing books</h3>
                <p className="text-muted small mb-2">
                  Carry on with what&apos;s already here. Your details and opening balances are added around the
                  existing invoices, bills and accounts — nothing is deleted.
                </p>
                <button type="button" className="btn btn-primary" onClick={() => setExistingChoice("keep")}>
                  Keep my existing books
                </button>
              </div>
            </div>
            <div className="card border-danger">
              <div className="card-body">
                <h3 className="h6">Clear everything and start fresh</h3>
                <p className="text-muted small mb-2">
                  Delete every invoice, bill, expense, transaction, pay run, account and attachment in this profile —
                  in this browser and in your account — and reset your company and personal details too, so you start
                  completely empty. This can&apos;t be undone.
                </p>
                {clearConfirm ? (
                  <span className="d-inline-flex gap-2">
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={clearing}
                      onClick={async () => {
                        setClearing(true);
                        await onClearAll?.();
                      }}
                    >
                      {clearing ? "Clearing…" : "Yes, delete everything and start fresh"}
                    </button>
                    <button type="button" className="btn btn-outline-secondary" disabled={clearing} onClick={() => setClearConfirm(false)}>
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button type="button" className="btn btn-outline-danger" onClick={() => setClearConfirm(true)}>
                    Clear everything and start fresh…
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <>
            {body}

            <div className="d-flex flex-wrap gap-2 justify-content-between align-items-center mt-4">
              <div className="d-flex gap-2">
                {step > 0 && (
                  <button type="button" className="btn btn-outline-secondary" onClick={goBack}>
                    ← Back
                  </button>
                )}
                {step < steps.length - 1 && (
                  <button type="button" className="btn btn-outline-secondary" onClick={goNext}>
                    Skip this step
                  </button>
                )}
              </div>
              <div className="d-flex gap-2">
                <button type="button" className="btn btn-outline-primary" onClick={() => setExampleStep(current.id)}>
                  See an example
                </button>
                {step < steps.length - 1 ? (
                  <button type="button" className="btn btn-primary" onClick={goNext}>
                    Next →
                  </button>
                ) : (
                  <button type="button" className="btn btn-primary" onClick={finish}>
                    Finish setup — go to my books
                  </button>
                )}
              </div>
            </div>

            {current.id !== "summary" && <FaqList stepId={current.id} />}
          </>
        )}
      </div>
      {exampleStep && <ExampleModal stepId={exampleStep} onClose={() => setExampleStep(null)} />}
    </div>
  );
}
