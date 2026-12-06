import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import Link from "next/link";
import "./globals.css";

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
          <h1 className="brand">
            <Link href="/">Ether8</Link>
          </h1>
          <p className="tagline">Search as ENS resolution. Chain values are read live from Ethereum Sepolia; search answers come from the signed search gateway, and the root, qualifiers and intents from the published dictionary, checked against the hash pinned on chain.</p>
        </header>
        <main id="main" tabIndex={-1}>{children}</main>
        <footer className="site-footer">
          <p>
            Read-only. Nothing here signs or sends a transaction. Data that cannot be read is shown as unavailable, never filled in.
          </p>
        </footer>
      </body>
    </html>
  );
}
