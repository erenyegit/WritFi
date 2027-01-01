import type { Metadata } from "next";

import { DeskFrame } from "@/components/DeskFrame";
import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { Backdrop } from "@/components/motion/Backdrop";
import { deskLocked } from "@/lib/beta";

import { Providers } from "./providers";

/** While the public site shows the splash, keep the working desk out of search. */
export const metadata: Metadata =
  process.env.COMING_SOON === "true" ? { robots: { index: false, follow: false } } : {};

export default function DeskLayout({ children }: { children: React.ReactNode }) {
  // A beta tester's browser gets the desk's own header and footer.
  const comingSoon = deskLocked();
  // But "/" serves the splash to everyone while COMING_SOON is on (next.config.mjs),
  // beta testers included, so home is Early access then and the explainer link
  // (/#how, on the landing page) is left out.
  const homeHref = process.env.COMING_SOON === "true" ? "/early" : "/";
  return (
    <Providers>
      <DeskFrame
        homeHref={homeHref}
        soon={comingSoon}
        site={[
          <>
            <Backdrop />
            <Header homeHref={homeHref} soon={comingSoon} />
          </>,
          <Footer homeHref={homeHref} soon={comingSoon} />,
        ]}
      >
        {children}
      </DeskFrame>
    </Providers>
  );
}
