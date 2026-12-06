import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import Link from "next/link";
import "./globals.css";
import { SiteNav } from "./site-nav";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Ether8: search as ENS resolution",
  description:
    "Live on Sepolia: names that resolve to the providers that won an intent's traffic, the scores behind them, the sponsored auction and RouteHook settlement.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable}`}>
      <body>
        <a href="#main" className="skip">
          Skip to content
        </a>
        <header className="site-header">
          <Link href="/" className="brand">
            Ether8
          </Link>
          <SiteNav />
        </header>
        <main id="main" tabIndex={-1}>
          {children}
        </main>
        <footer className="site-footer">
          <p>Read-only: nothing here signs or sends a transaction. Values are read live from Ethereum Sepolia; what cannot be read is shown as unavailable.</p>
          <Link href="/explore">Explore the live state</Link>
        </footer>
      </body>
    </html>
  );
}
