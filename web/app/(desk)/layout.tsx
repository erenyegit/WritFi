import type { Metadata } from "next";

import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { Backdrop } from "@/components/motion/Backdrop";
import { deskLocked } from "@/lib/beta";
import { deployment } from "@/lib/deployments";

import { Providers } from "./providers";

/**
 * While the public site shows the splash, keep the working desk out of search;
 * a preview deployment (no Points) stays out of it too.
 */
export const metadata: Metadata =
  process.env.COMING_SOON === "true" || !deployment.points ? { robots: { index: false, follow: false } } : {};

export default function DeskLayout({ children }: { children: React.ReactNode }) {
  // A beta tester's browser gets the desk's own header and footer.
  const comingSoon = deskLocked();
  // But "/" serves the splash to everyone while COMING_SOON is on (next.config.mjs),
  // beta testers included, so home is Early access then and the explainer link
  // (/#how, on the landing page) is left out.
  const homeHref = process.env.COMING_SOON === "true" ? "/early" : "/";
  return (
    <Providers>
      {/* isolate: the backdrop's negative z-index stays inside this layer, above the body. */}
      <div className="relative isolate flex min-h-screen flex-col">
        <Backdrop />
        <Header homeHref={homeHref} soon={comingSoon} />
        <main className="mx-auto w-full max-w-page flex-1 px-5 pb-24 sm:px-8">{children}</main>
        <Footer homeHref={homeHref} soon={comingSoon} />
      </div>
    </Providers>
  );
}
