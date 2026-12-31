/** Sentences that appear in more than one place on the Earn page, from a position's own terms. */

import { adversePrice, tradesAt, versusHolding, type Terms } from "@/lib/earnScenario";
import { fmtBtc8, fmtLoss, fmtUsd0, fmtUsdcExact } from "@/lib/format";
import type { PayoffTerms } from "@/lib/payoff";

export const coinsOf = (t: Terms) => `${fmtBtc8(t.sats)} BTC`;
export const cashOf = (t: Terms) => `${fmtUsdcExact(t.notional)} USDC`;
/** What the writer locks. */
export const lockOf = (t: Terms) => (t.isPut ? cashOf(t) : coinsOf(t));
/** What an exchange at expiry pays the writer. */
export const takeOf = (t: Terms) => (t.isPut ? coinsOf(t) : cashOf(t));

export const commitment = (t: Terms) => `${t.isPut ? "Buy" : "Sell"} ${coinsOf(t)} at ${fmtUsd0(t.strike)}`;

export const outcomes = (t: Terms) =>
  `If BTC finishes ${t.isPut ? "below" : "above"} ${fmtUsd0(t.strike)}, you ${t.isPut ? "buy" : "sell"} ${coinsOf(t)} for ${cashOf(t)}. Otherwise, you get ${lockOf(t)} back.`;

/** What happens with BTC at `price` at expiry: "you buy 0.01 BTC at $48,500". */
export const resultAt = (t: Terms, price: number) =>
  tradesAt(t, price)
    ? `you ${t.isPut ? "buy" : "sell"} ${coinsOf(t)} at ${fmtUsd0(t.strike)}`
    : `you get ${lockOf(t)} back`;

export const furtherOut = (t: Pick<Terms, "isPut">) => `The further BTC ${t.isPut ? "falls" : "rises"}, the larger the difference.`;

export function riskLine(t: Terms, spot: number, firm: boolean) {
  const price = adversePrice(t, spot);
  return `At ${fmtUsd0(price)}, you’d have ${firm ? "" : "about "}${fmtLoss(-versusHolding(t, price))} USDC less than if you kept your ${t.isPut ? "USDC" : "BTC"}. This includes the premium. ${furtherOut(t)}`;
}

/** The same terms for a chart, which only places lines. */
export const drawn = (t: Terms): PayoffTerms => ({
  isPut: t.isPut,
  strike: t.strike,
  btc: Number(t.sats) / 1e8,
  premium: Number(t.premium) / 1e6,
});
