/** Sentences that appear in more than one place on the Earn page, from a position's own terms. */

import { adversePrice, versusHolding, type Terms } from "@/lib/earnScenario";
import { fmtBtc8, fmtLoss, fmtUsd0, fmtUsdcExact } from "@/lib/format";

export const coinsOf = (t: Terms) => `${fmtBtc8(t.sats)} BTC`;
export const cashOf = (t: Terms) => `${fmtUsdcExact(t.notional)} USDC`;
/** What the writer locks. */
export const lockOf = (t: Terms) => (t.isPut ? cashOf(t) : coinsOf(t));

export const commitment = (t: Terms) => `${t.isPut ? "Buy" : "Sell"} ${coinsOf(t)} at ${fmtUsd0(t.strike)}`;

export const outcomes = (t: Terms) =>
  `If BTC finishes ${t.isPut ? "below" : "above"} ${fmtUsd0(t.strike)}, you ${t.isPut ? "buy" : "sell"} ${coinsOf(t)} for ${cashOf(t)}. Otherwise, you get ${lockOf(t)} back.`;

export function riskLine(t: Terms, spot: number, firm: boolean) {
  const price = adversePrice(t, spot);
  return `At ${fmtUsd0(price)}, you’d have ${firm ? "" : "about "}${fmtLoss(-versusHolding(t, price))} USDC less than if you kept your ${t.isPut ? "USDC" : "BTC"}. This includes the premium. The further BTC ${t.isPut ? "falls" : "rises"}, the larger the difference.`;
}
