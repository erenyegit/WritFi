"use client";

import Link from "next/link";
import { useState } from "react";

import { addressUrl } from "@/lib/addresses";
import { localStamp, shortDay, utcStamp } from "@/lib/earnDates";
import { savePicture } from "@/lib/earnPicture";
import { isGridExpiry } from "@/lib/expiry";
import { fmtBtc8, fmtPrice8, fmtTimeUtc, fmtUsdcExact, shortAddr } from "@/lib/format";
import { effectiveTarget, finished, locked, outcomeVerb, paid, paidTitle, sameTermsHref, tradeUsdc, versusHeld } from "@/lib/positionView";
import { settlementPath } from "@/lib/settlements";
import type { Row } from "@/lib/usePositions";
import { useSize } from "@/lib/useSize";

import { Icon } from "../earn/icons";
import { Payoff } from "../earn/Payoff";
import { drawnOf, Line, money, sideName, signed, toneOf } from "./parts";

const NO_NAMES = "No wallet address or position number in the image.";

/** How one position ended: the price against the target, what reached the wallet for it, and next to holding. */
export function SettledReceipt({ row: { id, pos }, own, onBack }: { row: Row; own: boolean; onBack: () => void }) {
  const [note, setNote] = useState(NO_NAMES);
  const [saving, setSaving] = useState(false);
  const { isPut } = pos;
  const base = isPut ? "USDC" : "BTC";
  const verb = outcomeVerb(pos);
  const expiry = Number(pos.expiry);
  const qty = `${fmtBtc8(pos.qty)} BTC`;
  const strike = fmtPrice8(pos.strike);
  const price = fmtPrice8(pos.settlementPrice);
  const premium = `${fmtUsdcExact(pos.premium)} USDC`;
  const got = money(paid(pos, pos.assigned));
  const end = versusHeld(pos, pos.settlementPrice);
  const drawn = drawnOf(pos);
  const at = Number(pos.settlementPrice) / 1e8;
  const half = Math.max(drawn.strike * 0.1, Math.abs(at - drawn.strike) * 1.4);
  const range = { low: Math.max(0, Math.round((drawn.strike - half) / 100) * 100), high: Math.round((drawn.strike + half) / 100) * 100 };

  const save = async () => {
    setSaving(true);
    const ok = await savePicture({
      simulated: false,
      terms: { isPut, strike: drawn.strike, sats: pos.qty, notional: tradeUsdc(pos), premium: pos.premium },
      price: at,
      expiry,
      locked: money(locked(pos)),
      received: got,
      premium,
      difference: signed(end.difference),
    }).catch(() => false);
    setSaving(false);
    setNote(ok ? `PNG ready. ${NO_NAMES}` : "Could not save the receipt. Please try again.");
  };

  return (
    <div data-testid="receipt">
      <section className="desk-sky">
        <div className="earn-wrap pf-slip">
          <div>
            <button type="button" className="pf-back" onClick={onBack}>
              <Icon name="back" small />
              Position history
            </button>
            <p className="pf-kicker">
              <Icon name="paper" />
              Earn receipt <span>#{String(id)}</span> <span>·</span> {sideName(isPut)}
              {!own && (
                <>
                  {" "}
                  <span>·</span> Read-only
                </>
              )}
            </p>
            <h1>
              {verb ? (
                <>
                  {verb} <em>{qty}</em>
                </>
              ) : (
                <>
                  Collateral <em>returned</em>
                </>
              )}
            </h1>
            <p className="pf-say">
              BTC finished {finished(pos)} the {strike} target.{" "}
              {verb
                ? `The ${isPut ? "purchase" : "sale"} settled at the target price.`
                : `The ${sideName(isPut).toLowerCase()} expired without a trade.`}
            </p>
            <p className="pf-date">{utcStamp(expiry)}</p>
          </div>
          <div className="pf-slipchart">
            <div className="desk-between pf-compare">
              <span>
                BTC at expiry<strong>{price}</strong>
              </span>
              <span>
                vs holding {base} · incl. premium<strong className={toneOf(end.difference)}>{signed(end.difference)}</strong>
              </span>
            </div>
            <Chart terms={drawn} price={at} range={range} />
          </div>
        </div>
      </section>
      <div className="earn-wrap pf-body">
        <section>
          <h2>Settlement breakdown</h2>
          <dl className="pf-lines">
            <Line label="Position">
              {isPut ? "Buy" : "Sell"} {qty} at {strike}
            </Line>
            <Line label="Collateral locked">{money(locked(pos))}</Line>
            {verb && (
              <Line label={`Effective ${isPut ? "buy" : "sell"} price per BTC`}>
                {fmtPrice8(effectiveTarget(pos) ?? pos.strike, 2)}
              </Line>
            )}
            <Line label="Expiry">
              {isGridExpiry(expiry) ? (
                <Link href={settlementPath(expiry)} className="pf-link">
                  {shortDay(expiry)} · {fmtTimeUtc(expiry)} <Icon name="right" small />
                </Link>
              ) : (
                `${shortDay(expiry)} · ${fmtTimeUtc(expiry)}`
              )}
              <small>{localStamp(expiry)}</small>
            </Line>
            {!own && (
              <Line label="Wallet">
                <a className="pf-link" href={addressUrl(pos.writer)} target="_blank" rel="noreferrer">
                  {shortAddr(pos.writer)} ↗
                </a>
              </Line>
            )}
          </dl>
          <h3>Difference vs holding {base}</h3>
          <dl className="pf-calc">
            <Line label={end.inBtc ? `${qty} at ${price}` : "USDC at settlement"}>{fmtUsdcExact(end.ends)} USDC</Line>
            <Line label="Premium received at opening">+{premium}</Line>
            <Line label={isPut ? "Less original USDC" : `Less ${qty} at ${price}`}>−{fmtUsdcExact(end.held)} USDC</Line>
            <Line label="Difference at expiry">
              <span className={toneOf(end.difference)}>{signed(end.difference)}</span>
            </Line>
          </dl>
          <p className="pf-small">
            {isPut
              ? "Only the settlement amount is transferred at expiry. This difference is for comparison."
              : "Both amounts use the BTC price at expiry. The difference excludes BTC’s own price change."}
          </p>
        </section>
        <section className="pf-side">
          <p className="pf-payout">
            {paidTitle(pos)}
            <strong>{got}</strong>
          </p>
          <p className="pf-small">
            {own ? "You" : "The writer"} received the {premium} premium separately at opening.
          </p>
          <Link href={sameTermsHref(pos)} className="earn-primary desk-go">
            Reuse amount &amp; target <Icon name="arrow" />
          </Link>
          <button type="button" className="pf-button" disabled={saving} onClick={() => void save()}>
            <Icon name="save" />
            {saving ? "Saving…" : "Save receipt as PNG"}
          </button>
          <p className="pf-small pf-names" role="status">
            {note}
          </p>
        </section>
      </div>
    </div>
  );
}

/** The payoff drawn to the width it gets, so its text keeps its size. */
function Chart(props: { terms: ReturnType<typeof drawnOf>; price: number; range: { low: number; high: number } }) {
  const [box, size] = useSize<HTMLDivElement>();
  return (
    <div ref={box} className="pf-final">
      {size.width > 0 && <Payoff {...props} {...size} still named />}
    </div>
  );
}
