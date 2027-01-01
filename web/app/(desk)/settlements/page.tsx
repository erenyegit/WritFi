import type { Metadata } from "next";

import { SettlementCenter } from "@/components/settlements/SettlementCenter";

export const metadata: Metadata = {
  title: "Settlement Center",
  description: "Every weekly Writ Earn expiry: the BTC price it settled at and how many positions have been settled on the chain.",
};

export default function SettlementsPage() {
  return <SettlementCenter />;
}
