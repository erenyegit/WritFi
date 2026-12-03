import type { Metadata } from "next";

import { DeskComingSoon } from "@/components/DeskComingSoon";
import { deskLocked } from "@/lib/beta";

export const metadata: Metadata = {
  title: "Earn",
  description: "Choose your BTC amount, price and expiry. Preview your collateral, upfront premium and both settlement outcomes before connecting a wallet.",
};

export default function EarnLayout({ children }: { children: React.ReactNode }) {
  // Pre-launch only early access is open, and the desk for beta testers.
  if (deskLocked()) {
    return (
      <DeskComingSoon
        section="Earn"
        body="Name a BTC price and a date, and get paid the moment you sign. The desk opens to early access members first."
        points={["Fully collateralized", "Paid when you sign", "Settles on Pyth"]}
      />
    );
  }
  return children;
}
