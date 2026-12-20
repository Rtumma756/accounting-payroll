import type { Metadata } from "next";
import "bootstrap/dist/css/bootstrap.min.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "Accounting & Payroll (Beta)",
  description:
    "Beta: Canadian small-business bookkeeping and payroll — invoices with HST, bills, general ledger, pay runs with CPP/EI/tax estimates, and reports. Sign in to sync your books to your account, or use guest mode in this tab. Optional demo data is fictional sample data.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-CA">
      <body>{children}</body>
    </html>
  );
}
