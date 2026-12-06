"use client"; // Marks the current page for screen readers and sighted users alike.

import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  ["/", "Search"],
  ["/connect", "Connect"],
  ["/auction", "Auction"],
  ["/explore", "Explore"],
] as const;

export function SiteNav() {
  const path = usePathname();
  return (
    <nav aria-label="Main" className="site-nav">
      <ul>
        {LINKS.map(([href, label]) => (
          <li key={href}>
            <Link href={href} aria-current={path === href ? "page" : undefined}>
              {label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
