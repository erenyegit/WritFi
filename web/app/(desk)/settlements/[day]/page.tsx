import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { SettlementCenter } from "@/components/settlements/SettlementCenter";
import { longDay } from "@/lib/earnDates";
import { expiryOfDay, settlementPath } from "@/lib/settlements";

interface Props {
  params: { day: string };
}

export function generateMetadata({ params }: Props): Metadata {
  const expiry = expiryOfDay(params.day);
  if (expiry === null) return {};
  const title = `${longDay(expiry)} settlement`;
  const description = `Writ Earn's weekly expiry of ${longDay(expiry)}: its BTC settlement price and the positions settled on the chain.`;
  // openGraph set here drops the site's inherited image, so it is named again.
  const images = [{ url: "/opengraph-image", width: 1200, height: 630, alt: "Writ Fi" }];
  return {
    title,
    description,
    alternates: { canonical: settlementPath(expiry) },
    openGraph: { title, description, url: settlementPath(expiry), siteName: "Writ Fi", type: "website", images },
  };
}

/** One expiry, at an address of its own to share. */
export default function SettlementPage({ params }: Props) {
  const expiry = expiryOfDay(params.day);
  if (expiry === null) notFound();
  return <SettlementCenter expiry={expiry} />;
}
