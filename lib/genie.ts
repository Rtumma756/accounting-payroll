/**
 * Accounting & Payroll "Genie" — a floating helper built on the app's own books.
 *
 * Client-side only: keyword/intent matching over a fixed knowledge base
 * in English only. No API key, no backend call, no cost,
 * no LLM — Genie answers from the app's live state (cash, open invoices
 * and bills, employees, pay runs, budgets, schedules, statements) and
 * from fixed step-by-step guidance about how each part of the app works.
 *
 * Genie never invents values: when the books are empty it says so, and
 * when a figure comes from the books it is read from the live data passed
 * in as GenieContext. Payroll tax figures are estimates from simplified
 * CRA brackets — Genie says that whenever it talks about payroll.
 */
import { fmt } from "./types";
import type { FunctionDeclaration } from "@google/genai";

/** English only — this app has no language toggle and no other language. */
export type Lang = "en";

/** Language detection is a no-op: Genie always answers in English. */
export function detectLang(_text: string, _fallback: Lang): Lang {
  return "en";
}

export interface GenieContext {
  displayName: string;
  profile: "company" | "personal";
  currency: string;
  isGuest: boolean;
  isDemo: boolean;
  isFresh: boolean;
  cash: number;
  openInvCount: number;
  openInvTotal: number;
  openBillCount: number;
  openBillTotal: number;
  expenseCount: number;
  employeeCount: number;
  payRunCount: number;
  latestPayRunDate: string;
  latestPayRunNet: number;
  latestPayRunStatus: string;
  nextRemittance: string | null;
  hstOwing: number;
  budgetCount: number;
  scenarioCount: number;
  revScheduleCount: number;
  statementCount: number;
  reconCount: number;
  savedReportCount: number;
}

/** UI chrome strings, English only. */
export const GENIE_UI: Record<
  Lang,
  {
    title: string;
    ask: string;
    placeholder: string;
    clear: string;
    thinking: string;
    listening: string;
    tapToSpeak: string;
    talkLive: string;
    stop: string;
    voiceReplies: string;
    hearReply: string;
    minimize: string;
    close: string;
    greeting: string;
    voiceUnsupported: string;
    micDenied: string;
    voiceNoSpeech: string;
  }
> = {
  en: {
    title: "Genie",
    ask: "Ask Genie",
    placeholder: "Ask Genie anything…",
    clear: "Clear chat",
    thinking: "Genie is thinking…",
    listening: "Listening…",
    tapToSpeak: "Tap to speak",
    talkLive: "Talk live",
    stop: "Stop",
    voiceReplies: "Voice replies",
    hearReply: "Hear reply",
    minimize: "Minimize",
    close: "Close",
    greeting:
      "Hello! I'm Genie, your helper for Accounting & Payroll. Ask me how to do anything in the app — invoices, bills, expenses, payroll, budgets, revenue recognition, bank feeds, reconciliation, reports — or ask how your books look right now. You can type, or tap Talk and speak to me.",
    voiceUnsupported:
      "Voice isn't supported in this browser — type your question instead, or try Chrome.",
    micDenied:
      "Microphone access was denied — type your question instead. You can allow the mic in your browser settings and try again.",
    voiceNoSpeech: "I didn't hear anything — try again, or type your question.",
  },
  
  
};

export interface Suggestion {
  id: string;
  label: Record<Lang, string>;
  q: Record<Lang, string>;
}

export const SUGGESTIONS: Suggestion[] = [
  {
    id: "books",
    label: { en: "How do my books look?", },
    q: { en: "How do my books look?", },
  },
  {
    id: "invoice",
    label: { en: "How do I create an invoice?", },
    q: { en: "How do I create an invoice?", },
  },
  {
    id: "payroll",
    label: { en: "How do I run payroll?", },
    q: { en: "How do I run payroll?", },
  },
  {
    id: "reconcile",
    label: { en: "How do I reconcile my bank?", },
    q: { en: "How do I reconcile my bank?", },
  },
  {
    id: "reports",
    label: { en: "What reports can I get?", },
    q: { en: "What reports can I get?", },
  },
];

const PAYROLL_NOTE: Record<Lang, string> = {
  en: "Payroll tax figures in this app are estimates from simplified CRA brackets — verify against official payroll tables before remitting.",
  
  
};

type AnswerFn = (lang: Lang, ctx: GenieContext) => string;

interface Intent {
  id: string;
  keywords: Record<Lang, string[]>;
  answer: AnswerFn | Record<Lang, string>;
}

function fixed(text: Record<Lang, string>): (lang: Lang) => string {
  return (lang) => text[lang];
}

function withPayrollNote(lang: Lang, body: string): string {
  return `${body}\n\n${PAYROLL_NOTE[lang]}`;
}

/* ---------------- Contextual answers (from the live books) ---------------- */

function booksAnswer(lang: Lang, ctx: GenieContext): string {
  if (ctx.isFresh) {
    return {
      en: `Your books are empty right now — nothing has been added yet. ${ctx.isDemo ? "" : "Finish the setup wizard (or tap \"Company & Personal details\" at the top), then add your first invoice, bill or expense. "}If you want to see how the app looks with books in it, go to Setup and tap \"Load demo data\" — it loads a fictional sample company, Demo Consulting Ltd.`,
      
      
    }[lang];
  }
  const demoNote = ctx.isDemo
    ? {
        en: " These are the demo books (Demo Consulting Ltd.) — every name and figure is fictional sample data.",
        
        
      }[lang]
    : "";
  const payPart =
    ctx.payRunCount > 0
      ? {
          en: ` Latest pay run: ${ctx.latestPayRunDate}, net ${fmt(ctx.latestPayRunNet)} (${ctx.latestPayRunStatus}).${ctx.nextRemittance ? ` Next payroll remittance is due ${ctx.nextRemittance}.` : ""}`,
          
          
        }[lang]
      : "";
  return {
    en: `Here's how ${ctx.displayName}'s books look right now. Cash balance: ${fmt(ctx.cash)}. Open invoices: ${ctx.openInvCount} totalling ${fmt(ctx.openInvTotal)}. Open bills: ${ctx.openBillCount} totalling ${fmt(ctx.openBillTotal)}. Expenses recorded: ${ctx.expenseCount}. Employees: ${ctx.employeeCount}. Pay runs: ${ctx.payRunCount}.${payPart} HST owing (collected minus input tax credits): ${fmt(ctx.hstOwing)}.${demoNote}`,
    
    
  }[lang];
}

/* ---------------- Knowledge base ---------------- */

const INTENTS: Intent[] = [
  {
    id: "greeting",
    keywords: {
      en: ["hello", "hi", "hey", "namaste", "good morning", "good afternoon", "good evening"],
      
      
    },
    answer: (lang) => GENIE_UI[lang].greeting,
  },
  {
    id: "books",
    keywords: {
      en: ["how do my books", "how are my books", "books look", "cash balance", "how much cash", "how much do i owe", "what do i owe", "who owes me", "how much am i owed", "overview", "my books", "financial position"],
      
      
    },
    answer: booksAnswer,
  },
  {
    id: "invoice",
    keywords: {
      en: ["invoice", "invoices", "add invoice", "create invoice", "new invoice", "bill a customer", "charge a customer", "send an invoice"],
      
      
    },
    answer: fixed({
      en: "To create an invoice, step by step:\n1. Open the Sales tab (left menu).\n2. Tap \"+ Add invoice\".\n3. Pick the customer — or tap \"+ Add customer\" first if they are new.\n4. Set the invoice date and due date, then add lines: description, quantity and rate for each item or service. Tap \"+ Add line\" for more lines.\n5. HST at 13% is added automatically on taxable lines.\n6. Tap Save. The invoice posts to the ledger and appears in the Sales list as Unpaid.\nTo record payment later, open the invoice and tap \"Mark paid\". You can also print it or import invoices in bulk with \"Import records\" (.xlsx, .csv, .pdf or .docx).",
      
      
    }),
  },
  {
    id: "bill",
    keywords: {
      en: ["bill", "bills", "add bill", "create bill", "new bill", "vendor bill", "pay a vendor", "supplier"],
      
      
    },
    answer: fixed({
      en: "To record a bill from a vendor, step by step:\n1. Open the Expenses tab (left menu) — bills live there, under Invoices in Sales.\n2. Tap \"+ Add bill\".\n3. Pick the vendor — or tap \"+ Add vendor\" first if they are new.\n4. Enter the description, date, due date, subtotal and HST; pick the expense account the bill belongs to.\n5. Tap Save. The bill posts to the ledger and shows as Unpaid.\nTo record payment later, open the bill and tap \"Mark paid\". Open bills and their total show on the Overview page and in the Reconciliation AP tie-out.",
      
      
    }),
  },
  {
    id: "expense",
    keywords: {
      en: ["expense", "expenses", "add expense", "record expense", "spending"],
      
      
    },
    answer: fixed({
      en: "To record an expense, step by step:\n1. Open the Expenses tab (left menu).\n2. Tap \"+ Add expense\".\n3. Enter the description, date, amount, category and the bank or cash account it was paid from.\n4. Tap Save. The expense posts to the ledger and appears in the Expenses list.\nYou can edit or delete any expense from its row. Expenses feed the Profit & Loss report and the income/expense tie-out in Reconciliation. To import many at once, use \"Import records\" on the Overview page (.xlsx, .csv, .pdf or .docx).",
      
      
    }),
  },
  {
    id: "payroll",
    keywords: {
      en: ["payroll", "pay run", "run payroll", "pay employees", "pay stub", "paystub", "salary", "cpp", "ei", "remittance"],
      
      
    },
    answer: (lang, ctx) =>
      withPayrollNote(
        lang,
        fixed({
          en: "To run payroll, step by step:\n1. Open the Payroll tab (left menu).\n2. If you have no employees yet, tap \"+ Add employee\" first and fill in their name, pay rate and tax details — a pay run needs at least one employee.\n3. Tap \"+ New pay run\", pick the pay period dates, and the app works out gross pay, CPP, EI and federal + Ontario tax for each employee from simplified CRA brackets.\n4. Review the run (still a Draft), then move it to Approved.\n5. When the run is Approved, tap \"Mark paid — post to ledger\" — that posts the pay and the deductions (CPP Payable, EI Payable, Income Tax Payable) to the ledger.\n6. Open any employee's row to print their pay stub.\nPayroll deductions are due to the CRA by the 15th of the month after the pay run. You can see the next remittance date on the Overview page.",
          
          
        })(lang),
      ),
  },
  {
    id: "employee",
    keywords: {
      en: ["employee", "employees", "add employee", "new employee", "hire", "staff"],
      
      
    },
    answer: fixed({
      en: "To add an employee, step by step:\n1. Open the Payroll tab (left menu).\n2. Tap \"+ Add employee\".\n3. Fill in their name, pay rate (hourly or salary), pay frequency and tax details.\n4. Tap Save. The employee appears in the Payroll list and can be included in the next pay run.\nYou need at least one employee before the \"+ New pay run\" button will work.",
      
      
    }),
  },
  {
    id: "books-ledger",
    keywords: {
      en: ["journal", "journal entry", "ledger", "trial balance", "chart of accounts", "general ledger", "debit", "credit", "account"],
      
      
    },
    answer: fixed({
      en: "The Books tab is your general ledger and chart of accounts.\n- Chart of accounts: every account the app uses (bank, income, expenses, assets, liabilities). Tap \"+ Add account\" to add one; the setup wizard also builds this list for you.\n- Journal entry: tap \"+ Journal entry\" to post a manual entry. Pick the date, then add debit and credit lines — the entry only saves when debits equal credits, so the books always balance.\n- Transactions: tap \"+ Add transaction\" for a single bank or cash movement.\n- Trial balance: at the bottom of the Books tab, the trial balance lists every account with its debit or credit balance, and the two columns must match — if they don't, a journal entry is out of balance.\nInvoices, bills, expenses and pay runs all post to this same ledger automatically, so the trial balance always reflects everything.",
      
      
    }),
  },
  {
    id: "planning",
    keywords: {
      en: ["budget", "budgets", "planning", "forecast", "cash flow forecast", "what-if", "what if", "scenario", "financial planning"],
      
      
    },
    answer: fixed({
      en: "The Planning tab covers budgets, cash-flow forecasts and what-if scenarios.\n- Budgets: set a monthly budget per income or expense category, then the app compares actual spending against it and shows the variance (over or under).\n- Cash-flow forecast: projects your cash forward from today's balance, the open invoices you expect to collect and the open bills you expect to pay.\n- What-if scenarios: copy your current plan into a scenario, change a number (for example, lose a client or hire someone), and see the effect on cash without touching your real books.\nEverything in Planning reads your live books — add an invoice or a bill and the forecast moves.",
      
      
    }),
  },
  {
    id: "revenue",
    keywords: {
      en: ["revenue recognition", "recognise revenue", "recognize revenue", "deferred revenue", "revenue schedule", "milestone"],
      
      
    },
    answer: fixed({
      en: "Revenue recognition (IFRS 15 / ASC 606) is on the Revenue tab. It is for money you have invoiced but have not earned yet — for example, a 12-month service contract paid up front.\nStep by step:\n1. First create the invoice in Sales — the \"+ New recognition schedule\" button stays disabled until you have at least one invoice.\n2. Open the Revenue tab and tap \"+ New recognition schedule\".\n3. Pick the invoice, choose the method (straight-line over time, or by milestones), set the start date and the amounts.\n4. Tap Save. The schedule shows what is still deferred and what has been earned so far.\n5. When a slice is earned, the app posts a real journal entry moving it from deferred revenue to revenue — nothing is recognised by hand-waving.",
      
      
    }),
  },
  {
    id: "bank-feeds",
    keywords: {
      en: ["bank feed", "bank feeds", "bank statement", "import statement", "connect bank", "connect my bank", "connect to my bank", "connect my bank account", "link my bank", "link bank", "link my bank account", "bank connection", "plaid", "flinks", "statement import"],
      
      
    },
    answer: fixed({
      en: "Bank feeds: the app does NOT connect directly to your bank yet — the Bank feeds page says so honestly (\"Not connected\").\nTo bring bank activity in, step by step:\n1. Download a statement from your bank as a .csv or .pdf file.\n2. Open the Bank feeds tab and tap \"Import bank statement\".\n3. Pick the file. The app reads the rows (OCR for scanned PDFs) and shows them as unmatched lines.\n4. Go to Reconciliation to match each line against the ledger.\nA direct feed through Plaid or Flinks is explained on the Bank feeds page — it needs the owner's own aggregator account and keys, so it is not wired in yet. Import is the working path today.",
      
      
    }),
  },
  {
    id: "recon",
    keywords: {
      en: ["reconcile", "reconciliation", "recon", "match", "tie-out", "tie out", "period lock", "lock period"],
      
      
    },
    answer: fixed({
      en: "To reconcile, step by step:\n1. Import a bank statement first (Bank feeds tab → \"Import bank statement\").\n2. Open the Reconciliation tab.\n3. For the period (YYYY-MM), match each imported statement line against a ledger transaction — matched lines clear; anything left unmatched is still outstanding.\n4. The tab also runs three tie-outs for the period: bank, accounts receivable (open invoices) and accounts payable (open bills), plus an income/expense trace that ties the period's activity into the Profit & Loss.\n5. When all four checks are reconciled, the period counts as reconciled — and you can lock it. A locked period can't be changed: back-dated edits and postings in that month are blocked until you unlock it in Reconciliation.",
      
      
    }),
  },
  {
    id: "reports",
    keywords: {
      en: ["report", "reports", "profit and loss", "p&l", "balance sheet", "cash flow", "custom report", "export"],
      
      
    },
    answer: fixed({
      en: "The Reports tab gives you the standard statements plus a custom builder.\n- Profit & Loss: income minus expenses for a period, from the ledger.\n- Balance Sheet: what the business owns and owes (assets, liabilities, equity).\n- Cash Flow: cash in and out, tied to the bank accounts.\n- Custom report builder: pick the rows you want, save the report with a name, and export it as CSV or print it.\nEvery report reads the live ledger — post an invoice, a bill or a pay run and the numbers move. The Overview page also shows the headline numbers (cash, open invoices, open bills, HST owing) at a glance.",
      
      
    }),
  },
  {
    id: "guest",
    keywords: {
      en: ["guest", "sign in", "sign-in", "sign up", "account", "login", "log in", "save my books", "cloud"],
      
      
    },
    answer: fixed({
      en: "Guest mode vs sign-in, step by step:\n- Guest mode (no account): your books start completely empty and live only in this browser tab (session storage). Close the tab and they are gone — a fresh guest entry is always empty, and you never see anyone else's books or sample data you didn't ask for.\n- Sign-in: tap \"Sign in\" at the top. Your books are saved to your account and synced across devices.\n- Demo data: if you want to explore with sample books, go to Setup and tap \"Load demo data\". It loads a fictional company (Demo Consulting Ltd.) and replaces the current books for this profile — only ever through that explicit button.\n- Company vs Personal: the sidebar switcher keeps two separate books — company bookkeeping and your own personal money, kept apart.",
      
      
    }),
  },
  {
    id: "demo",
    keywords: {
      en: ["demo", "demo data", "sample data", "sample company", "demo consulting"],
      
      
    },
    answer: fixed({
      en: "Demo data is fictional sample books you can load to explore the app.\nStep by step:\n1. Open the Setup tab (left menu).\n2. Find the \"Demo data\" card and tap \"Load demo data\".\n3. It loads a sample company (Demo Consulting Ltd. for a company profile, or a sample personal profile) with invoices, bills, expenses, pay runs and accounts already filled in.\nIt replaces the current books for this profile — anything you haven't saved elsewhere is lost — so only load it on purpose. Every name, company and figure in the demo is fictional. To go back to empty books, use \"Clear demo data\" in the same card.",
      
      
    }),
  },
  {
    id: "setup",
    keywords: {
      en: ["setup", "onboarding", "wizard", "get started", "set up", "business details", "company details"],
      
      
    },
    answer: fixed({
      en: "Setting up, step by step:\n1. When your books are fresh, a blue banner says \"Finish setting up your business\" — tap \"Continue setup\". (Or open Setup and tap \"Company & Personal details\" at the top.)\n2. The wizard walks through 10 steps: business or personal details, bank accounts, income sources, revenue and expense categories, assets and liabilities, incorporation, business start date, income start date, and chart of accounts.\n3. Tap Finish. Your chart of accounts is built from your picks, and the books are ready.\n4. Your books stay empty until you add records — setup never invents data. If you want sample books to look at, load demo data from Setup afterwards.",
      
      
    }),
  },
  {
    id: "hst",
    keywords: {
      en: ["hst", "tax", "sales tax", "input tax credit", "itc", "gst"],
      
      
    },
    answer: fixed({
      en: "HST in this app is 13% (Ontario).\n- On invoices: HST is added automatically on taxable lines, and the amount collected sits in \"HST Payable\" on the ledger.\n- On bills and expenses: the HST you paid sits in \"HST Receivable (ITC)\" — your input tax credits.\n- What you owe the CRA is collected minus credits. You can see \"HST owing\" on the Overview page, and the full picture in Reports.\nPayroll taxes are separate — CPP, EI and income tax from pay runs sit in their own payable accounts (CPP Payable, EI Payable, Income Tax Payable).",
      
      
    }),
  },
  {
    id: "import",
    keywords: {
      en: ["import", "upload", "spreadsheet", "csv", "xlsx", "pdf import", "scan", "ocr"],
      
      
    },
    answer: fixed({
      en: "To import records in bulk, step by step:\n1. Open the Overview page and tap \"Import records (.xlsx / .csv / .pdf / .docx)\".\n2. Pick your file. The app reads it — OCR for scanned PDFs and images — and shows candidate invoices, bills or expenses it found.\n3. Review each candidate, fix anything wrong, and confirm. Duplicates are flagged before you save.\n4. Bank statements have their own path: Bank feeds tab → \"Import bank statement\" (.csv or .pdf), then match the lines in Reconciliation.\nYou can also attach files to any invoice, bill or expense from its row.",
      
      
    }),
  },
  {
    id: "limits",
    keywords: {
      en: ["not do", "limit", "limitation", "advice", "accountant", "real bank", "does it file", "file taxes", "cra filing"],
      
      
    },
    answer: fixed({
      en: "What this app does NOT do:\n- It is not an accountant and never gives tax advice. Payroll tax figures are estimates from simplified CRA brackets — verify against official tables before remitting.\n- It does not file anything with the CRA, and it does not connect directly to your bank — bank activity comes in by importing a statement file.\n- It does not send invoices or pay anyone by itself. Invoices are created here; you send them, and you pay bills and employees through your bank.\n- In guest mode your books live only in this browser tab. Sign in to save them to your account.",
      
      
    }),
  },
  {
    id: "help",
    keywords: {
      en: ["help", "how do i use", "how to use", "what can you", "guide", "how does this app work", "what does this app do"],
      
      
    },
    answer: fixed({
      en: "I can help with how to use Accounting & Payroll — invoices, bills, expenses, payroll, the ledger and trial balance, budgets and forecasts, revenue recognition, bank feeds, reconciliation, reports, guest mode and demo data. Try one of the suggestions below, or ask how your books look right now.",
      
      
    }),
  },
];

const FALLBACK: Record<Lang, string> = {
  en: "I can help with how to use Accounting & Payroll — invoices, bills, expenses, payroll, the ledger and trial balance, budgets and forecasts, revenue recognition, bank feeds, reconciliation, reports, guest mode and demo data. Try one of the suggestions below, or ask how your books look right now.",
  
  
};

/**
 * Answer a user question. Returns the reply text and the language it is in.
 * The best keyword-matching intent wins; ties go to the earlier (more
 * specific) intent, so a how-to question about invoices beats the generic
 * help intent. Then the fallback.
 */
export function answerQuestion(text: string, ctx: GenieContext, appLang: Lang): { text: string; lang: Lang } {
  const lang = detectLang(text, appLang);
  const lower = text.toLowerCase();
  let best: Intent | null = null;
  let bestHits = 0;
  for (const intent of INTENTS) {
    const kws = [...intent.keywords.en];
    let hits = 0;
    for (const kw of kws) {
      if (!kw) continue;
      const k = kw.toLowerCase();
      // Short keywords ("hi", "ei", "cpp") must match as whole words —
      // otherwise "hi" fires inside "this" and "ei" inside "receive".
      if (k.length <= 3) {
        if (new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(lower)) hits++;
      } else if (lower.includes(k)) {
        hits++;
      }
    }
    if (hits > bestHits) {
      bestHits = hits;
      best = intent;
    }
  }
  if (best && bestHits > 0) {
    const fn = best.answer;
    return { text: typeof fn === "function" ? fn(lang, ctx) : fn[lang], lang };
  }
  return { text: FALLBACK[lang], lang };
}

/* ---------------- Gemini Live Talk (voice) ---------------- */

/** Talk-mode strings, English only. */
export const GENIE_TALK = {
  type: "Type",
  talk: "Talk",
  endCall: "End call",
  listening: "Listening…",
  speaking: "Speaking…",
  thinking: "Genie is thinking…",
  voicePathLive: "Live voice (Gemini)",
  voicePathBrowser: "Browser voice",
  voicePathText: "Text + Hear reply",
  liveFreeNote:
    "Live voice runs on Gemini's free tier — Google may use audio to improve its products. A paid plan (about $0.84/month) keeps it private.",
  liveFreeDetails:
    "The free tier costs nothing at your usage. The trade-off: Google may use your voice audio to improve its products. A paid Gemini plan costs about $0.84 a month at the same usage and does not use your audio to improve products. Nothing about the app changes — same Genie, same answers.",
  liveFreeMore: "Learn more",
  talkUnsupported:
    "Live talk isn't supported in this browser — type your question instead, then tap Hear reply to hear the answer spoken.",
  talkRetry: "Voice had a hiccup — listening again…",
  voiceUnavailable:
    "Voice listening isn't working in this browser right now — type your question instead, then tap Hear reply to hear the answer spoken.",
  micDenied: "Microphone access was denied — type your question instead. You can allow the mic in your browser settings and try again.",
  micDeniedStatus: "Mic denied — not listening",
  cloudVoiceUnavailable:
    "I couldn't play that out loud on this device — your spoken reply is shown as text above. On iPhone, add an English voice under Settings > Accessibility > Spoken Content > Voices.",
  liveFallbackNoKey:
    "Live voice isn't set up yet, so Talk is using your browser's voice instead. Type still works the same.",
  liveFallbackRateLimited:
    "Live voice is busy right now (free tier limit), so Talk is using your browser's voice instead. Type still works the same.",
  liveFallbackFailed:
    "Live voice couldn't start, so Talk is using your browser's voice instead. Type still works the same.",
  switchToType: "Use Type mode instead",
  stopHearing: "Stop",
  hearReply: "Hear reply",
} as const;

/**
 * Live snapshot: the app's own books, as plain text the Live model
 * reads as its only source of numbers. Never invents a figure — when
 * the books are empty it says so.
 */
export function buildLiveSnapshot(ctx: GenieContext): string {
  const lines: string[] = [];
  lines.push(`Books for: ${ctx.displayName} (${ctx.profile} profile; ${ctx.isGuest ? "guest mode — books live only in this browser tab" : "signed in"}).`);
  if (ctx.isDemo) {
    lines.push("These are the DEMO books (Demo Consulting Ltd.) — every name and figure is fictional sample data.");
  }
  if (ctx.isFresh) {
    lines.push("The books are EMPTY right now — no invoices, bills, expenses, transactions or ledger entries yet.");
    return lines.join("\n");
  }
  lines.push(
    `Cash balance: ${fmt(ctx.cash)}. Open invoices: ${ctx.openInvCount} totalling ${fmt(ctx.openInvTotal)}. Open bills: ${ctx.openBillCount} totalling ${fmt(ctx.openBillTotal)}. Expenses recorded: ${ctx.expenseCount}. Employees: ${ctx.employeeCount}. Pay runs: ${ctx.payRunCount}.`,
  );
  if (ctx.payRunCount > 0) {
    lines.push(
      `Latest pay run: ${ctx.latestPayRunDate}, net ${fmt(ctx.latestPayRunNet)} (${ctx.latestPayRunStatus}).${ctx.nextRemittance ? ` Next payroll remittance is due ${ctx.nextRemittance}.` : ""}`,
    );
  }
  lines.push(`HST owing (collected minus input tax credits): ${fmt(ctx.hstOwing)}.`);
  lines.push(
    `Budgets: ${ctx.budgetCount}. What-if scenarios: ${ctx.scenarioCount}. Revenue recognition schedules: ${ctx.revScheduleCount}. Bank statements imported: ${ctx.statementCount}. Reconciliation records: ${ctx.reconCount}. Saved custom reports: ${ctx.savedReportCount}.`,
  );
  lines.push("Bank feeds: NOT connected — there is no direct bank connection. Bank activity comes in by importing a statement file (.csv or .pdf). A direct feed through Plaid or Flinks needs the owner's own aggregator account and keys.");
  return lines.join("\n");
}

/**
 * System instruction for the Live session. The snapshot is the model's
 * only source of numbers — it must never invent a figure, and must say
 * when the books are empty or a number is missing. Payroll tax figures
 * are estimates from simplified CRA brackets; the model says so when
 * it talks about payroll.
 */
export function buildLiveSystemInstruction(snapshot: string): string {
  return [
    "You are Genie, the voice helper inside the Accounting & Payroll app (Canadian small-business bookkeeping and payroll, Ontario HST 13%). Reply in English only. Keep spoken replies short — one or two sentences where possible, plain numbers, no markdown, no lists unless asked.",
    "Use ONLY the numbers in the live snapshot below, and numbers returned by the getBooksSnapshot tool. Never invent a cash balance, invoice total, pay-run figure, tax amount or percentage. If a number is missing or the books are empty, say so plainly instead of guessing.",
    "Payroll tax figures in this app are estimates from simplified CRA brackets — say that briefly when you talk about payroll, and tell the user to verify against official payroll tables before remitting.",
    "The app does NOT connect directly to any bank, does NOT file anything with the CRA, does NOT send invoices and does NOT pay anyone by itself. Say so if asked — bank activity comes in by importing a statement file.",
    "If the user asks how to use a feature (invoices, bills, expenses, payroll, journals, trial balance, budgets, revenue recognition, bank feeds, reconciliation, reports, guest mode, demo data), explain the steps briefly.",
    `Live snapshot (data as stated inside it):\n${snapshot}`,
  ].join("\n\n");
}

/** The function tool the model can call for anything not in the snapshot. */
export const BOOKS_SNAPSHOT_TOOL: FunctionDeclaration = {
  name: "getBooksSnapshot",
  description:
    "Get the latest Accounting & Payroll books snapshot from the app's live data: cash balance, open invoices and bills with totals, employees, pay runs, HST owing, budgets, scenarios, revenue schedules, bank statements and reconciliation records. Call this when the user asks about anything not already in the conversation context, or when you need fresh numbers. It costs nothing — it reads data already loaded in the app.",
  parametersJsonSchema: {
    type: "object",
    properties: {
      include: {
        type: "array",
        items: { type: "string", enum: ["books", "payroll", "planning", "bank"] },
        description: "Optional sections to include. Omit for the full snapshot.",
      },
    },
  },
};

/**
 * Execute the getBooksSnapshot tool call client-side, against the
 * already-loaded books context — zero extra API cost. Returns a plain
 * JSON object the model can read.
 */
export function executeBooksSnapshot(
  ctx: GenieContext,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const include = Array.isArray(args.include)
    ? (args.include as unknown[]).map(String)
    : null;
  const want = (section: string) => !include || include.includes(section);
  const out: Record<string, unknown> = {
    displayName: ctx.displayName,
    profile: ctx.profile,
    isGuest: ctx.isGuest,
    isDemo: ctx.isDemo,
    isFresh: ctx.isFresh,
  };
  if (want("books")) {
    out.books = {
      cash: ctx.cash,
      openInvoices: { count: ctx.openInvCount, total: ctx.openInvTotal },
      openBills: { count: ctx.openBillCount, total: ctx.openBillTotal },
      expenses: ctx.expenseCount,
      hstOwing: ctx.hstOwing,
    };
  }
  if (want("payroll")) {
    out.payroll = {
      employees: ctx.employeeCount,
      payRuns: ctx.payRunCount,
      latestPayRun:
        ctx.payRunCount > 0
          ? { date: ctx.latestPayRunDate, net: ctx.latestPayRunNet, status: ctx.latestPayRunStatus }
          : null,
      nextRemittance: ctx.nextRemittance,
      note: "Payroll tax figures are estimates from simplified CRA brackets.",
    };
  }
  if (want("planning")) {
    out.planning = {
      budgets: ctx.budgetCount,
      scenarios: ctx.scenarioCount,
      revenueSchedules: ctx.revScheduleCount,
      savedReports: ctx.savedReportCount,
    };
  }
  if (want("bank")) {
    out.bank = {
      feedsConnected: false,
      statementsImported: ctx.statementCount,
      reconRecords: ctx.reconCount,
      note: "No direct bank connection. Import a statement file (.csv or .pdf); a direct Plaid/Flinks feed needs the owner's own aggregator account and keys.",
    };
  }
  return out;
}
