import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import Link from "next/link";
import "./globals.css";
import { Board } from "./board";
import { HeaderActions, HeaderBrand, SiteNav } from "./site-nav";
import { WalletProvider } from "./wallet";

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

/** Light only (the user, 2026-12-06): no dark scheme anywhere. */
export const viewport: Viewport = { colorScheme: "light" };

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable}`}>
      <body>
        <Board />
        <WalletProvider>
          <a href="#main" className="skip">
            Skip to content
          </a>
          <header className="site-header">
            <HeaderBrand />
            <SiteNav />
            <HeaderActions />
          </header>
          <main id="main" tabIndex={-1}>
            {children}
          </main>
          <footer className="site-footer">
            <p>Values are read live from Ethereum Sepolia; what cannot be read is shown as unavailable. Signing in only reads your address: the site never holds a key.</p>
            <Link href="/explore">Explore the live state</Link>
          </footer>
        </WalletProvider>
      </body>
    </html>
  );
}
