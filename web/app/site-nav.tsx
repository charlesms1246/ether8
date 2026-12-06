"use client"; // Marks the current page for screen readers and sighted users alike.

import Link from "next/link";
import { usePathname } from "next/navigation";
import { BrandLoop, Logo } from "./logo";
import { SignIn } from "./wallet";

/** The centred pill: search · logo · auction. The logo is the home link. */
export function SiteNav() {
  const path = usePathname();
  const current = (href: string) => (path === href ? "page" : undefined);
  return (
    <nav aria-label="Main" className="site-nav">
      <Link href="/" aria-current={current("/")} className="pill-link">
        search
      </Link>
      <Link href="/" className="logo-link" aria-label="Ether8 home">
        <Logo />
      </Link>
      <Link href="/auction" aria-current={current("/auction")} className="pill-link">
        auction
      </Link>
    </nav>
  );
}

/** Top left: the brand loop on the pages that fit the screen; an empty cell elsewhere, keeping the nav centred. */
export function HeaderBrand() {
  const path = usePathname();
  return <div className="header-brand">{path === "/" || path === "/auction" || path === "/connect" ? <BrandLoop /> : null}</div>;
}

/** Top right: Sign in everywhere; Connect agent too, except on search (it has it at the bottom) and on connect itself. */
export function HeaderActions() {
  const path = usePathname();
  return (
    <div className="header-actions">
      {path !== "/" && path !== "/connect" ? (
        <Link href="/connect" className="pill-button quiet">
          Connect agent
        </Link>
      ) : null}
      <SignIn />
    </div>
  );
}
