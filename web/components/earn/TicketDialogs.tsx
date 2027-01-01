"use client";

import Link from "next/link";

import { txUrl } from "@/lib/addresses";
import { localStamp, utcStamp } from "@/lib/earnDates";
import { effectivePrice, leastPremium, PREMIUM_TOLERANCE_BPS, tradesAt, versusHolding, type Terms } from "@/lib/earnScenario";
import { earnAmounts } from "@/lib/earnSelection";
import { EXTRA_POSITIONS_PER_DAY } from "@/lib/early/tradePoints";
import { DECLINED } from "@/lib/errors";
import { isGridExpiry, SETTLE_AFTER_SEC } from "@/lib/expiry";
import { fmtPct, fmtPremium, fmtTimeUtc, fmtUsd, fmtUsd0, fmtUsdcExact, fmtUsdcPair, fmtVersus } from "@/lib/format";
import { txLine } from "@/lib/hooks";
import { WRITE_LABEL as WRITE, type Earned, type EarnTicket } from "@/lib/useTicket";

import { Detail, EarnDialog, Note } from "./EarnDialog";
import { Icon } from "./icons";
import { cashOf, coinsOf, commitment, furtherOut, lockOf, outcomes, resultAt, riskLine } from "./words";

export { WRITE };

const TxLink = ({ hash }: { hash: string }) => (
  <a className="earn-secondary" href={txUrl(hash)} target="_blank" rel="noreferrer">
    View transaction ↗
  </a>
);

/**
 * From approval to result: the screens over the receipt, one at a time, chosen
 * by where the ticket's transaction stands.
 */
export function TicketDialogs({
  ticket,
  budget,
  unused,
  spot,
  scenario,
  onSimulate,
  approving,
  onApproving,
  hidden,
  onHidden,
}: {
  ticket: EarnTicket;
  /** The amount was entered in USDC, and this much of it is left over (USDC 1e6). */
  budget: boolean;
  unused: bigint | null;
  /** The BTC price the risk example is set from. */
  spot: number;
  /** The BTC price the simulator stands at, where there is one. */
  scenario?: number;
  onSimulate?: () => void;
  approving: boolean;
  onApproving: (open: boolean) => void;
  /** The screens about a sent transaction were put away. */
  hidden: boolean;
  onHidden: (hidden: boolean) => void;
}) {
  const { tx, terms, quote, opened, unconfirmed, isPut, token, expiry } = ticket;
  const writing = tx.busy && tx.state.label === WRITE;

  if (opened) {
    const amounts = earnAmounts(opened.strike, String(opened.qty));
    const done: Terms | null = amounts && { ...opened, sats: amounts.sats, notional: amounts.notional };
    return (
      <EarnDialog title="Position opened" onClose={ticket.dismissOpened}>
        <div className="earn-success">
          <Icon name="tick" />
        </div>
        <div className="earn-highlight">
          <span>Premium received</span>
          <b>+{fmtUsdcExact(opened.premium)} USDC</b>
        </div>
        {done && (
          <>
            <Detail label={opened.id === null ? "Position" : `Position #${opened.id}`}>{commitment(done)}</Detail>
            <Detail label="Locked">{lockOf(done)}</Detail>
          </>
        )}
        <Detail label="Expiry">{utcStamp(opened.expiry)}</Detail>
        {done && <p>{outcomes(done)}</p>}
        <Note>
          {isGridExpiry(opened.expiry)
            ? "Settlement happens by itself shortly after expiry."
            : `From ${fmtTimeUtc(opened.expiry + SETTLE_AFTER_SEC)} you can settle it in Portfolio; if you don’t, the keeper settles it for you.`}{" "}
          The premium was paid once. The final value of the position depends on BTC at expiry.
        </Note>
        {ticket.earned && <Points earned={ticket.earned} />}
        <Link href="/positions" className="earn-primary">
          View in Portfolio
        </Link>
        <TxLink hash={opened.hash} />
        <button type="button" className="earn-secondary" onClick={ticket.dismissOpened}>
          Back to Earn
        </button>
      </EarnDialog>
    );
  }

  if (unconfirmed && !hidden) {
    return (
      <EarnDialog title="Confirmation pending" onClose={() => onHidden(true)}>
        <p>
          Your wallet sent the transaction but the network has not confirmed it to us yet. It may still open the position,
          so check it before doing anything else.
        </p>
        {ticket.checkNote && (
          <div className="earn-changed" role="status">
            {ticket.checkNote}
          </div>
        )}
        {ticket.canLetGo && (
          <Note>
            Its quote has run out, so it can no longer open a position if it has not already. Check it once more, and look
            in Portfolio, before starting over.
          </Note>
        )}
        <button type="button" className="earn-primary" disabled={ticket.checking} onClick={() => void ticket.checkSent()}>
          {ticket.checking ? "Checking…" : "Check transaction"}
        </button>
        <TxLink hash={unconfirmed.hash} />
        {ticket.canLetGo && (
          <button type="button" className="earn-secondary" onClick={ticket.letGo}>
            Start over
          </button>
        )}
        <button type="button" className="earn-secondary" onClick={() => onHidden(true)}>
          Back to Earn
        </button>
      </EarnDialog>
    );
  }

  if (writing) {
    if (hidden) return null;
    const sent = tx.state.status === "pending";
    return (
      <EarnDialog title={sent ? "Waiting for confirmation" : "Confirm in your wallet"} onClose={() => onHidden(true)}>
        <Note>{txLine(tx.state)}</Note>
        <div className="earn-wait-line">
          <i />
        </div>
        <p>
          {sent
            ? "Your position is on its way. You can close this window while you wait."
            : "Check the request in your wallet and confirm it there. Nothing is sent before you do."}
        </p>
        {tx.state.hash && <TxLink hash={tx.state.hash} />}
      </EarnDialog>
    );
  }

  if (ticket.stage === "review" && quote && terms) {
    const back = () => {
      tx.reset();
      ticket.setDrift(null);
      ticket.setStage("edit");
      onHidden(false);
    };
    const failed = tx.state.status === "error" && tx.state.label === WRITE ? tx.state : null;
    if (failed?.error === DECLINED) {
      return (
        <EarnDialog title="Signature declined" onClose={back}>
          <p>Nothing was sent. Your price, expiry and amount are still selected.</p>
          <button type="button" className="earn-primary" onClick={tx.reset}>
            Review again
          </button>
          <button type="button" className="earn-secondary" onClick={back}>
            Back to Earn
          </button>
        </EarnDialog>
      );
    }
    const left = Math.max(0, ticket.left);
    // A quote that ran out, or was used, is fixed by a fresh one: one click, then sign again.
    const spent = failed?.reason === "QuoteExpired" || failed?.reason === "NonceAlreadyUsed";
    const refresh = left === 0 || spent;
    const effective = effectivePrice(terms, 2);
    // What signing agrees to: a fresh quote taken on the way may pay this little and no less.
    const least = leastPremium(terms.premium);
    const { drift } = ticket;
    const [from, to] = drift ? fmtUsdcPair(drift.from, drift.to) : ["", ""];
    return (
      <EarnDialog title="Review position" onClose={back}>
        {drift && (
          <div className="earn-changed" role="status">
            <b>Premium changed</b>
            <div>
              {from} → {to} USDC
            </div>
            <p>Nothing was sent. Check the new premium before signing.</p>
          </div>
        )}
        {failed && (
          <div className="earn-changed" role="alert">
            {failed.error}
          </div>
        )}
        <div className="desk-card">
          <div className="desk-between">
            <span>GIWA Sepolia · Signed maker quote</span>
            <span className={left ? undefined : "desk-down"}>{left ? `${left}s left` : "Expired"}</span>
          </div>
          <h3>
            {isPut ? "Buy" : "Sell"} BTC at {fmtUsd0(terms.strike)}
          </h3>
          <p>Premium {fmtUsdcExact(terms.premium)} USDC, paid when you sign</p>
        </div>
        <Detail label="Target">{fmtUsd0(terms.strike)}</Detail>
        <Detail label="Expiry">{utcStamp(expiry)}</Detail>
        <Detail label="Local time">{localStamp(expiry)}</Detail>
        <Detail label="Size">{coinsOf(terms)}</Detail>
        <Detail label="Collateral">{lockOf(terms)}</Detail>
        {budget && unused !== null && unused > 0n && <Detail label="Unused budget">{fmtUsdcExact(unused)} USDC</Detail>}
        <Detail label="Premium in this quote">{fmtUsdcExact(terms.premium)} USDC</Detail>
        <Detail label={`Minimum you accept (${fmtPct(PREMIUM_TOLERANCE_BPS / 100)} less)`}>{fmtUsdcExact(least)} USDC</Detail>
        <Detail label={`Effective ${isPut ? "buy" : "sell"} price`}>{effective === null ? "—" : fmtUsd(effective)}</Detail>
        <Legs terms={terms} scenario={scenario} />
        {scenario !== undefined && (
          <p className="earn-review-text">
            If BTC ends at {fmtUsd0(scenario)}, {resultAt(terms, scenario)}.{" "}
            <b className={versusHolding(terms, scenario) < 0n ? "desk-down" : "desk-up"}>
              {fmtVersus(versusHolding(terms, scenario))} USDC
            </b>{" "}
            vs holding {token}, premium included.
          </p>
        )}
        <p className="earn-review-risk">
          {scenario !== undefined && versusHolding(terms, scenario) < 0n ? furtherOut(terms) : riskLine(terms, spot, true)}
        </p>
        <button
          type="button"
          className="earn-primary"
          disabled={ticket.quoting}
          onClick={() => {
            onHidden(false);
            if (refresh) {
              tx.reset();
              void ticket.refreshQuote();
            } else void ticket.sign();
          }}
        >
          {ticket.quoting ? "Getting a fresh quote…" : refresh ? "Refresh quote" : `Sign for at least ${least < 1_000_000n ? fmtUsdcExact(least) : fmtPremium(least)} USDC`}
        </button>
        {scenario !== undefined && onSimulate && (
          <button type="button" className="earn-secondary desk-simulate" onClick={onSimulate}>
            Preview simulation at {fmtUsd0(scenario)} <Icon name="arrow" small />
          </button>
        )}
        <button type="button" className="earn-secondary" onClick={back}>
          Edit position
        </button>
        <Note>
          Signing can take a fresh quote. Your minimum is {fmtPct(PREMIUM_TOLERANCE_BPS / 100)} under the premium above: if
          the fresh quote pays less than that, nothing is sent and you see the new premium first. Your collateral stays locked until expiry; it cannot be closed early. It settles on
          Pyth BTC/USD. Testnet contracts, unaudited.
        </Note>
      </EarnDialog>
    );
  }

  if (approving && terms) {
    const label = lockOf(terms);
    const close = () => onApproving(false);
    const failed = tx.state.status === "error" && tx.state.label === `Approve ${token}` ? tx.state.error : null;
    return (
      <EarnDialog title="Approve collateral" onClose={close}>
        <Note>Step 1 of 2</Note>
        <Detail label="Token">Test {token}</Detail>
        <Detail label="Spending limit">{label}</Detail>
        <Detail label="Network">GIWA Sepolia</Detail>
        <p>Allow Writ to use up to {label}. Nothing moves until you review and sign the position.</p>
        {failed && (
          <div className="earn-changed" role="alert">
            {failed}
          </div>
        )}
        <button
          type="button"
          className="earn-primary"
          disabled={tx.busy}
          onClick={async () => {
            if (await ticket.approve()) close();
          }}
        >
          {tx.busy ? txLine(tx.state) : `Approve ${label}`}
        </button>
        <button type="button" className="earn-secondary" onClick={close}>
          {tx.busy ? "Close" : "Cancel"}
        </button>
      </EarnDialog>
    );
  }

  return null;
}

/** Both outcomes at expiry, the simulated one marked. */
function Legs({ terms, scenario }: { terms: Terms; scenario?: number }) {
  const { isPut } = terms;
  const target = fmtUsd0(terms.strike);
  const trades = scenario === undefined ? null : tradesAt(terms, scenario);
  const legs = [
    {
      when: `BTC ${isPut ? "below" : "above"} ${target}`,
      then: `${isPut ? "Buy" : "Sell"} ${coinsOf(terms)} for ${cashOf(terms)}`,
      hit: trades === true,
    },
    { when: `BTC at or ${isPut ? "above" : "below"} ${target}`, then: `Get ${lockOf(terms)} back`, hit: trades === false },
  ];
  return (
    <dl className="desk-ways">
      {legs.map((l) => (
        <div key={l.when} className={l.hit ? "desk-hit" : undefined}>
          <dt>
            {l.when}
            {l.hit && scenario !== undefined && <small>Simulated at {fmtUsd0(scenario)}</small>}
          </dt>
          <dd>{l.then}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The Writ Points Early access counted for this opening. */
function Points({ earned }: { earned: Earned }) {
  const { own, total, pending, capped } = earned;
  if (total === 0 && pending === 0 && !capped) return null;
  return (
    <p>
      {total === 0 && capped && (
        <>
          Counted, with no WP: today&apos;s {EXTRA_POSITIONS_PER_DAY} extra positions have earned theirs. The limit goes by
          the day a position is checked (UTC), not the day it was opened; positions checked from 00:00 UTC earn again.{" "}
        </>
      )}
      {total > 0 &&
        (!own
          ? `${total} WP added to your Early access pass for your positions. `
          : total > own
            ? `+${own} WP for this position. With earlier positions counted now, ${total} WP in all were added to your Early access pass. `
            : `+${own} WP for this position, added to your Early access pass. `)}
      {pending > 0 &&
        `${pending} WP for your first position are pending. They are not in your total yet, and are confirmed after this day ends at 00:00 UTC. `}
      <Link href="/early#steps" className="earn-link">
        See your points
      </Link>
    </p>
  );
}
