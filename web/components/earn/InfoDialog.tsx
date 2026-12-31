"use client";

import type { Market } from "@/lib/api";
import { localStamp, timeZoneName, utcStamp } from "@/lib/earnDates";
import { effectivePrice, PREMIUM_TOLERANCE_BPS } from "@/lib/earnScenario";
import { isGridExpiry } from "@/lib/expiry";
import { fmtAge, fmtPct, fmtPremium, fmtUsd, fmtUsd0 } from "@/lib/format";
import type { EarnTicket } from "@/lib/useTicket";

import { Detail, EarnDialog, More, Note } from "./EarnDialog";
import { coinsOf, riskLine } from "./words";

export type InfoTopic = "premium" | "effective" | "quote" | "board" | "expiry" | "spot";

const SOURCE: Record<string, string> = { pyth: "Pyth", coinbase: "Coinbase", kraken: "Kraken" };

/** The explanations behind the page's (i) buttons, with the numbers of the position on screen. */
export function InfoDialog({
  topic,
  onTopic,
  market,
  ticket,
  spot,
}: {
  topic: InfoTopic;
  onTopic: (topic: InfoTopic | null) => void;
  market: Market;
  ticket: EarnTicket;
  /** The BTC price the risk example is set from. */
  spot: number;
}) {
  const close = () => onTopic(null);
  const { isPut, terms, firm, quote, strike, expiry } = ticket;

  if (topic === "expiry") {
    return (
      <EarnDialog title="One expiry price" onClose={close}>
        <Detail label="UTC">{utcStamp(expiry)}</Detail>
        <Detail label="Local">{localStamp(expiry)}</Detail>
        <Note>{timeZoneName()}</Note>
        <p>
          The decision uses the first verifiable Pyth BTC/USD price at or after expiry. Trading through your target
          earlier does not trigger a trade. If BTC finishes exactly at your target, the collateral comes back.
        </p>
        <Note>Your collateral stays locked until then. A position cannot be closed early.</Note>
        <button type="button" className="earn-primary" onClick={close}>
          Got it
        </button>
      </EarnDialog>
    );
  }

  if (topic === "spot") {
    return (
      <EarnDialog title="BTC reference price" onClose={close}>
        <Detail label="BTC / USD">{fmtUsd(market.spot.usd)}</Detail>
        <Detail label="Source">{SOURCE[market.spot.source] ?? market.spot.source}</Detail>
        <Detail label="Updated">{fmtAge(Math.floor(market.spot.at / 1000), ticket.now)}</Detail>
        <p>Targets and estimates follow this price. Your result does not: it uses the Pyth price at expiry.</p>
        <button type="button" className="earn-list" onClick={() => onTopic("expiry")}>
          How expiry works
        </button>
        <button type="button" className="earn-secondary" onClick={close}>
          Done
        </button>
      </EarnDialog>
    );
  }

  const title = {
    premium: "Upfront premium",
    effective: `Effective ${isPut ? "buy" : "sale"} price`,
    quote: "Quote timing",
    board: "Read the board",
  }[topic];
  const perBtc = terms && terms.sats > 0n ? Number(terms.premium) / 1e6 / (Number(terms.sats) / 1e8) : null;
  const effective = terms ? effectivePrice(terms, firm ? 2 : 0) : null;
  const approx = firm ? "" : "≈ ";

  return (
    <EarnDialog title={title} onClose={close}>
      {topic === "board" && (
        <p>
          Choose a Friday and a target. Each cell gives the estimated USDC premium for your amount. With a USDC budget,
          the BTC amount changes with the target.
        </p>
      )}
      {topic === "quote" && (
        <p>
          A maker&apos;s quote holds for {quote ? `about ${quote.until - quote.arrivedAt} seconds` : "a few seconds"}. The
          ticket renews it while you choose. Review holds the premium on screen until you sign or refresh. If a fresh
          quote is needed as you sign and it pays over {fmtPct(PREMIUM_TOLERANCE_BPS / 100)} less, nothing is sent until you have seen the
          new premium.
        </p>
      )}
      {(topic === "premium" || topic === "effective") && (
        <p>
          You receive the premium for taking on a commitment. If the trade happens, your effective price includes this
          payment. The exchange itself uses the original target.
        </p>
      )}
      {terms && perBtc !== null && effective !== null && (
        <>
          <Detail label={`Premium for ${coinsOf(terms)}`}>
            {approx}
            {fmtPremium(terms.premium)} USDC
          </Detail>
          <Detail label="Target per BTC">{fmtUsd0(strike)}</Detail>
          <Detail label="Premium per BTC">
            {approx}
            {isPut ? "−" : "+"}
            {fmtUsd(perBtc)}
          </Detail>
          <Detail label="Effective price">
            {approx}
            {firm ? fmtUsd(effective) : fmtUsd0(effective)}
          </Detail>
          <Note>{riskLine(terms, spot, firm)}</Note>
        </>
      )}
      <More title="Estimates and quotes">
        The board shows estimates, cut to display precision. A maker&apos;s signed quote fixes the exact premium for a
        limited time, before you approve or sign anything. Writ takes no fee; network gas is not included.
      </More>
      <details>
        <summary>Pricing details</summary>
        {/* Annualized, minutes to an expiry read as hundreds of percent: true, and not a rate anyone earns. */}
        {isGridExpiry(expiry) && (
          <Detail label="Annual rate">{ticket.aprPct === undefined ? "—" : fmtPct(ticket.aprPct)}</Detail>
        )}
        <Detail label="Chance of the trade (model)">
          {ticket.probAssigned === undefined ? "—" : `${Math.round(ticket.probAssigned * 100)}%`}
        </Detail>
        {quote && <Detail label="Makers quoting">{quote.competingBids ?? 1}</Detail>}
        <Detail label="Volatility">
          {(quote?.meta.ivSource ?? market.ivSource) === "deribit" ? "Deribit implied volatility" : "The maker’s model"}
        </Detail>
      </details>
      <button type="button" className="earn-primary" onClick={close}>
        Done
      </button>
    </EarnDialog>
  );
}
