import type { Metadata } from "next";
import "bootstrap/dist/css/bootstrap.min.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "Accounting & Payroll — Allied Informatics",
  description:
    "Canadian small-business bookkeeping and payroll: invoices with HST, bills, general ledger, pay runs with CPP/EI/tax, and reports. Free, demo data stored in your browser.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-CA">
      <body>{children}</body>
    </html>
  );
}
