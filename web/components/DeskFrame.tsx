"use client";

import { usePathname } from "next/navigation";

import { EarnShell } from "./earn/EarnShell";

/** The pages on the V3 design. Before the desk opens, the desk's own show the site's frame like the rest. */
const DESK = new Set(["/", "/earn", "/positions"]);

/** Earn, Portfolio, the Settlement Center and Writ Points have a frame of their own; every other page gets the site's (`site`). */
export function DeskFrame({
  homeHref,
  soon,
  site,
  children,
}: {
  homeHref: string;
  soon: boolean;
  /** The site's header and footer around the page: [above, below]. */
  site: [React.ReactNode, React.ReactNode];
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  if (pathname === "/early" || pathname.startsWith("/settlements") || (!soon && DESK.has(pathname))) {
    return (
      <EarnShell homeHref={homeHref} soon={soon}>
        {children}
      </EarnShell>
    );
  }
  return (
    // isolate: the backdrop's negative z-index stays inside this layer, above the body.
    <div className="relative isolate flex min-h-screen flex-col">
      {site[0]}
      <main className="mx-auto w-full max-w-page flex-1 px-5 pb-24 sm:px-8">{children}</main>
      {site[1]}
    </div>
  );
}
