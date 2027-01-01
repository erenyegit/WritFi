import { Suspense } from "react";

import { Portfolio } from "@/components/portfolio/Portfolio";

/** The page reads its wallet, tab and receipt from the address, which only the browser knows. */
export default function PortfolioPage() {
  return (
    <Suspense>
      <Portfolio />
    </Suspense>
  );
}
