import type { Metadata } from "next";
import Link from "next/link";
import styles from "./landing.module.css";

export const metadata: Metadata = {
  title: "Accounting & Payroll (Beta) — Free Canadian bookkeeping & payroll",
  description:
    "Beta: invoices, HST, bills, ledger and payroll for your Canadian small business — right in your browser. Free, no paywall. Demo data is fictional.",
};

/**
 * Landing page (pattern W6 in ~/workspace/design-templates/TEMPLATES.md,
 * Framer picks Saasbright for SaaS + Clario for finance dashboards).
 *
 * The app itself lives at /app. A bookmarked deep link (?tab= / ?invoice=)
 * still opens the app directly — next.config.ts redirects it to /app with
 * the same query string, so shared invoice links keep working.
 */
export default function LandingPage() {
  return (
    <div className={styles.page}>
      {/* ---- Sticky nav ---- */}
      <header className={`${styles.nav} sticky-top`}>
        <div className="container d-flex align-items-center justify-content-between py-2">
          <a href="#top" className={styles.brand}>
            <span className={styles.brandMark} aria-hidden="true">
              $
            </span>
            Accounting &amp; Payroll
          </a>
          <nav className={`d-none d-md-flex gap-4 ${styles.navLinks}`} aria-label="Landing">
            <a href="#features">Features</a>
            <a href="#how">How it works</a>
            <a href="#free">Free</a>
          </nav>
          <Link href="/app" className="btn btn-primary btn-sm">
            Launch app
          </Link>
        </div>
      </header>

      <main id="top">
        {/* ---- Hero ---- */}
        <section className={`${styles.hero} container`}>
          <div className="row align-items-center g-4">
            <div className="col-12 col-lg-6">
              <p className={`${styles.pill} ${styles.anim}`} style={{ animationDelay: "0ms" }}>
                Beta · Free · Canadian · Try as a guest
              </p>
              <h1 className={styles.anim} style={{ animationDelay: "60ms" }}>
                Your books and payroll, calmly in order.
              </h1>
              <p className={`${styles.lede} ${styles.anim}`} style={{ animationDelay: "120ms" }}>
                Invoices, HST, bills, ledger and payroll for your Canadian
                small business — right in your browser.
              </p>
              <div
                className={`d-flex flex-wrap gap-2 ${styles.anim}`}
                style={{ animationDelay: "180ms" }}
              >
                <Link href="/app" className="btn btn-primary btn-lg">
                  Launch app
                </Link>
                <a href="#how" className="btn btn-outline-secondary btn-lg">
                  See how it works
                </a>
              </div>
              <p className={`${styles.microcopy} ${styles.anim}`} style={{ animationDelay: "240ms" }}>
                No card. No sign-up to try — guest mode opens empty books you can fill.
              </p>
            </div>
            <div className="col-12 col-lg-6">
              {/* Dashboard preview — figures are the real demo seed, labelled as sample */}
              <div className={`${styles.preview} ${styles.anim}`} style={{ animationDelay: "150ms" }}>
                <div className="d-flex justify-content-between align-items-baseline">
                  <strong>Demo Consulting Ltd.</strong>
                  <span className="badge text-bg-success">Sample data</span>
                </div>
                <p className={styles.previewSub}>What the dashboard looks like with demo books loaded.</p>
                <div className={styles.previewStats}>
                  <div>
                    <span className={styles.previewLabel}>Cash</span>
                    <span className={styles.previewValue}>$67,689.33</span>
                  </div>
                  <div>
                    <span className={styles.previewLabel}>Sales tax owing</span>
                    <span className={styles.previewValue}>$3,305.90</span>
                  </div>
                  <div>
                    <span className={styles.previewLabel}>Nov payroll · gross</span>
                    <span className={styles.previewValue}>$26,000</span>
                  </div>
                </div>
                <div className={styles.previewBar} aria-hidden="true">
                  <span style={{ width: "72%" }} />
                </div>
                <p className={styles.previewNote}>72% of invoices collected · demo books, fictional figures</p>
              </div>
            </div>
          </div>
        </section>

        {/* ---- Proof strip ---- */}
        <section className={`${styles.proof} container`}>
          <div className="row g-2 text-center">
            <div className="col-12 col-md-4">
              <strong>Double-entry, always balanced</strong>
              <span>Debits equal credits — every time.</span>
            </div>
            <div className="col-12 col-md-4">
              <strong>2026 CRA tables</strong>
              <span>CPP, EI, federal + Ontario tax on every pay run.</span>
            </div>
            <div className="col-12 col-md-4">
              <strong>Every province</strong>
              <span>GST / HST / PST / QST, charged per invoice.</span>
            </div>
          </div>
        </section>

        {/* ---- Features ---- */}
        <section id="features" className={`${styles.section} container`}>
          <h2>What it does</h2>
          <p className={styles.sectionSub}>Three things, done properly.</p>
          <div className="row g-3">
            <div className="col-12 col-md-4">
              <article className={styles.card}>
                <span className={styles.icon} aria-hidden="true">
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M9 13h6M9 17h6"/></svg>
                </span>
                <h3>Invoice &amp; get paid</h3>
                <p>Invoices with line items, HST per province, and payments that post straight to the ledger.</p>
              </article>
            </div>
            <div className="col-12 col-md-4">
              <article className={styles.card}>
                <span className={styles.icon} aria-hidden="true">
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6"/></svg>
                </span>
                <h3>Run payroll</h3>
                <p>Guided 3-step pay run, pay stubs, remittance totals — Draft to Paid, posted to the books.</p>
              </article>
            </div>
            <div className="col-12 col-md-4">
              <article className={styles.card}>
                <span className={styles.icon} aria-hidden="true">
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 3v18h18"/><path d="M7 15v-4M12 17V7M17 13v-2"/></svg>
                </span>
                <h3>Reports &amp; reconciliation</h3>
                <p>P&amp;L, balance sheet, sales-tax owing per authority (GST/HST/PST/QST), bank import with auto-categorisation.</p>
              </article>
            </div>
          </div>
        </section>

        {/* ---- How it works ---- */}
        <section id="how" className={`${styles.section} container`}>
          <h2>How it works</h2>
          <p className={styles.sectionSub}>Three steps. Minutes, not a setup project.</p>
          <ol className={`${styles.steps} row g-3 list-unstyled`}>
            <li className="col-12 col-md-4">
              <article className={styles.step}>
                <span className={styles.stepNum} aria-hidden="true">1</span>
                <h3>Set up in minutes</h3>
                <p>Three fields and you are in — the rest can wait. Or load the demo books and explore first.</p>
              </article>
            </li>
            <li className="col-12 col-md-4">
              <article className={styles.step}>
                <span className={styles.stepNum} aria-hidden="true">2</span>
                <h3>Invoice, pay, run payroll</h3>
                <p>Create invoices, record bills, run a guided pay run. Everything lands in the ledger.</p>
              </article>
            </li>
            <li className="col-12 col-md-4">
              <article className={styles.step}>
                <span className={styles.stepNum} aria-hidden="true">3</span>
                <h3>See it all, remit on time</h3>
                <p>Reports, reminders and exports — HST filing and payroll remittance dates, on the dashboard.</p>
              </article>
            </li>
          </ol>
        </section>

        {/* ---- Free note + closing CTA ---- */}
        <section id="free" className={`${styles.section} container`}>
          <div className={styles.closing}>
            <p className={styles.freeNote}>Free. No paywall, no billing.</p>
            <h2>Open your books.</h2>
            <p>Your books stay in your browser. Sign in only if you want cloud sync.</p>
            <Link href="/app" className="btn btn-primary btn-lg">
              Launch app — it&rsquo;s free
            </Link>
          </div>
        </section>
      </main>

      <footer className={`${styles.footer} container`}>
        <p>
          Accounting &amp; Payroll (Beta) — demo data is fictional sample data.
          Payroll figures are estimates from 2026 CRA tables; confirm against
          CRA tables / PDOC before remitting.
        </p>
      </footer>
    </div>
  );
}
