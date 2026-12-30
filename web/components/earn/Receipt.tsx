"use client";

import Link from "next/link";
import { useEffect, useId, useState } from "react";

import { GAS_FAUCET_URL } from "@/lib/addresses";
import { connectError } from "@/lib/connectError";
import { localShort, shortDay, weekDay } from "@/lib/earnDates";
import { adversePrice, budgetToSize, effectivePrice, lotsToSize, versusHolding } from "@/lib/earnScenario";
import { earnAmounts } from "@/lib/earnSelection";
import { fmtBtc8, fmtLoss, fmtPremium, fmtTimeUtc, fmtUsd, fmtUsd0, fmtUsdcExact } from "@/lib/format";
import { txLine } from "@/lib/hooks";
import type { AmountControl } from "@/lib/useAmount";
import type { EarnTicket } from "@/lib/useTicket";
import { requestWalletConnect } from "@/lib/walletLinks";

import { Engraving, Icon } from "./icons";
import type { InfoTopic } from "./InfoDialog";
import { TicketDialogs, WRITE } from "./TicketDialogs";

const PRESETS = { BTC: ["0.001", "0.005", "0.01", "0.03"], USDC: ["100", "250", "500", "1000"] } as const;

/** What the button does next, and the line above it that says why. */
interface Step {
  label: string;
  note?: React.ReactNode;
  onClick?: () => void;
  /** A page of the site, or an outside one when it starts with http. */
  href?: string;
}

/**
 * One position, as a receipt: the premium, the amount, what gets locked, both
 * outcomes, an example of a bad one, and the next step. Everything past this
 * point (approval, review, signature, result) happens in dialogs over it.
 */
export function Receipt({
  ticket,
  amount,
  spot,
  marketError = null,
  onInfo,
  onExample,
  onOtherSide,
}: {
  ticket: EarnTicket;
  amount: AmountControl;
  /** The BTC price the example is set from. */
  spot: number;
  marketError?: string | null;
  onInfo: (topic: InfoTopic) => void;
  /** Opens the example in the simulator, where there is one. */
  onExample?: (price: number) => void;
  /** Offered when this side is full and the other one is not. */
  onOtherSide?: () => void;
}) {
  const id = useId();
  const { isPut, token, strike, expiry, wallet, tx, terms, firm, problem, minQty, maxQty, quote } = ticket;
  const [approving, setApproving] = useState(false);
  /** The dialog on a sent transaction can be put away while it goes on. */
  const [hidden, setHidden] = useState(false);
  const { unconfirmed } = ticket;
  useEffect(() => setHidden(false), [unconfirmed?.hash]);
  // The approval was for the question on screen when it was asked.
  useEffect(() => setApproving(false), [ticket.key]);

  const approx = firm ? "" : "≈";
  const cash = terms ? `${fmtUsdcExact(terms.notional)} USDC` : "—";
  const coins = terms ? `${fmtBtc8(terms.sats)} BTC` : "—";
  const locked = isPut ? cash : coins;
  const effective = terms ? effectivePrice(terms, firm ? 2 : 0) : null;
  const example = terms ? adversePrice(terms, spot) : null;
  const exampleDiff = terms && example !== null ? versusHolding(terms, example) : null;

  // ---------------------------------------------------------------- amount
  const smallest = Number.isFinite(minQty) ? earnAmounts(strike, lotsToSize(BigInt(Math.round(minQty * 1e4)))) : null;
  const amountError = ((): string | null => {
    if (problem?.kind !== "amount") return null;
    if (amount.unit === "USDC") {
      if (amount.budget === null) return "Enter a positive amount with up to 2 decimals.";
      return smallest ? `The smallest amount at this price is ${fmtUsdcExact(smallest.notional)} USDC.` : problem.text;
    }
    return amount.text.trim() === "" ? "Enter an amount in steps of 0.0001 BTC." : problem.text;
  })();
  const most =
    wallet.isConnected && !wallet.wrongChain && Number.isFinite(maxQty) && maxQty >= minQty
      ? lotsToSize(BigInt(Math.round(maxQty * 1e4)))
      : null;
  const mostText = most
    ? amount.unit === "USDC"
      ? `Max ${fmtUsdcExact(earnAmounts(strike, most)?.notional ?? 0n)} USDC`
      : `Max ${most} BTC`
    : "";
  const locks = tx.busy || !!unconfirmed;
  const typed = Number(amount.unit === "USDC" ? (amount.budget ?? 0n) : 0n) / 1e6;
  const { room, walletCap, capHeldFor } = ticket;
  const presets = PRESETS[amount.unit].map((text) => {
    const size = Number(amount.unit === "USDC" ? budgetToSize(BigInt(text) * 1_000_000n, strike) : text);
    return { text, over: size > room.qty + 1e-12 };
  });
  /** Why some of them cannot be picked. The tightest limit is the one they are all over. */
  const presetNote = ((): string | null => {
    // With the whole market full, the button's own line says so.
    if (problem?.kind === "market" || !presets.some((p) => p.over)) return null;
    const fits = room.qty >= minQty ? lotsToSize(BigInt(Math.round(room.qty * 1e4))) : null;
    const most = fits && (amount.unit === "USDC" ? `${fmtUsdcExact(earnAmounts(strike, fits)?.notional ?? 0n)} USDC` : `${fits} BTC`);
    if (room.by === "ticket") return `This ticket takes up to ${most ?? "less than the smallest amount"}.`;
    if (room.by === "maker") return most ? `Up to ${most} available at this price right now.` : "Nothing available at this price right now.";
    const limit = fmtUsd0(walletCap?.capUsdc ?? 0);
    if (capHeldFor !== null) {
      return `Wallet limit ${limit}: ${most ? `up to ${most} fits now, more` : "room again"} once earlier quotes end (${capHeldFor}s).`;
    }
    return most ? `Wallet limit ${limit}: up to ${most} fits here.` : `This wallet has reached its ${limit} limit.`;
  })();

  // ---------------------------------------------------------------- the next step
  const step = ((): Step => {
    if (tx.busy) return { label: txLine(tx.state) ?? "Working…" };
    if (unconfirmed) {
      return {
        label: "Check transaction",
        note: "Waiting for confirmation. No need to submit again.",
        onClick: () => setHidden(false),
      };
    }
    if (ticket.paused) return { label: "New positions paused", note: "Open positions still settle. Try again later." };
    if (problem?.kind === "market") return { label: "Earn is full right now", note: problem.text };
    if (problem?.kind === "amount") return { label: "Enter an amount" };
    // The beta allows no more open positions for this wallet: nothing here can be
    // signed, so there is nothing to claim or approve either.
    if (ticket.atLimit) return { label: "View open positions", href: "/positions", note: ticket.quoteError };
    if (problem?.kind === "wallet") {
      return ticket.capHeldFor !== null
        ? { label: "Waiting for earlier quotes…", note: problem.text }
        : { label: "View positions", href: "/positions", note: problem.text };
    }
    if (problem?.kind === "full") {
      return onOtherSide
        ? { label: isPut ? "See sell offers" : "See buy offers", note: problem.text, onClick: onOtherSide }
        : { label: "No room right now", note: problem.text };
    }
    if (problem) {
      const { suggested } = ticket;
      if (suggested === null) return { label: "Adjust the amount", note: problem.text };
      const size = lotsToSize(BigInt(Math.round(suggested * 1e4)));
      return { label: `Use ${size} BTC`, note: problem.text, onClick: () => amount.setSize(size) };
    }
    if (!wallet.isConnected) return { label: "Connect wallet", onClick: requestWalletConnect };
    if (wallet.wrongChain) {
      return ticket.switching
        ? { label: "Switching to GIWA Sepolia…" }
        : {
            label: "Switch to GIWA Sepolia",
            note: ticket.switchError ? connectError(ticket.switchError) : "Switch networks to request a maker quote.",
            onClick: ticket.switchNetwork,
          };
    }
    if (ticket.noGas) {
      return { label: "Get test ETH ↗", note: "Your wallet needs test ETH for network fees.", href: GAS_FAUCET_URL };
    }
    if (ticket.holding) return { label: ticket.holding };
    if (ticket.short) {
      return {
        label: `Get test ${token}`,
        note: `Not enough test ${token} for ${locked} of collateral. The test faucet gives ${isPut ? "2,000 USDC" : "1 BTC"} every 8 hours.`,
        onClick: ticket.claim,
      };
    }
    // Approve only once the desk has quoted this trade: a quote it refused (the
    // wallet's limit, a closed beta, a size cap) is a trade an allowance cannot help.
    if (!quote) {
      if (!ticket.quoteError || ticket.quoting) return { label: "Asking makers…" };
      return {
        label: "Try again",
        note: (
          <>
            {ticket.quoteError}
            {ticket.signInNeeded && (
              <>
                {" "}
                <Link href="/early">Go to Early access</Link>
              </>
            )}
          </>
        ),
        onClick: () => void ticket.fetchQuote(),
      };
    }
    if (ticket.needsApproval) return { label: `Approve ${locked}`, onClick: () => setApproving(true) };
    return {
      label: "Review position",
      onClick: () => {
        tx.reset();
        ticket.setStage("review");
      },
    };
  })();

  // What the last transaction ran into, when no dialog is open to say it.
  const txError =
    tx.state.status === "error" && !tx.state.unconfirmed && ticket.stage === "edit" && !approving ? tx.state.error : null;
  const claimed = tx.state.status === "done" && tx.state.label !== WRITE ? `${tx.state.label}: done.` : null;
  const notes = [
    txError,
    ticket.checkNote && !unconfirmed ? ticket.checkNote : null,
    step.note,
    marketError ? "The market data could not be refreshed. These are the last estimates; the maker's signed quote is what counts." : null,
  ].filter(Boolean);

  const left = Math.max(0, ticket.left);
  const life = quote ? Math.max(1, quote.until - quote.arrivedAt) : 1;
  const premiumText = terms ? `${approx}${fmtPremium(terms.premium)}` : "—";

  const button = { className: "earn-primary", "aria-describedby": `${id}risk ${id}note ${id}foot` };
  return (
    <>
      <aside
        className={`earn-sheet earn-receipt${isPut ? "" : " earn-iscall"}`}
        aria-label="Your position"
        data-testid="earn-ticket"
      >
        <div className="earn-payout">
          <Engraving />
          <div>
            <button type="button" className="earn-help" onClick={() => onInfo("premium")}>
              <span>{firm ? "Signed maker premium" : "Est. premium today"}</span> <Icon name="info" small />
            </button>
            <div className="earn-premium">
              <b className={`earn-premium-value${premiumText.length > 8 ? " earn-long" : ""}`} data-testid="earn-premium">
                {premiumText}
              </b>
              <span>USDC</span>
            </div>
            <span className="earn-mobile-summary">
              {isPut ? "Buy" : "Sell"} at {fmtUsd0(strike)} · {shortDay(expiry)}
            </span>
            <p>
              {firm
                ? "Paid at opening · Quote refreshes automatically"
                : "Paid at opening. Your final result depends on BTC."}
            </p>
            {firm && (
              <>
                <button type="button" className="earn-timer" title="Quote validity and refresh" onClick={() => onInfo("quote")}>
                  {left}s
                </button>
                <div className="earn-line-meter">
                  <i style={{ width: `${Math.min(100, (left / life) * 100)}%` }} />
                </div>
              </>
            )}
          </div>
        </div>

        <div className="earn-entry">
          <div className="earn-row earn-amounthead">
            <label htmlFor={`${id}amount`}>{amount.unit === "BTC" ? "BTC amount" : "USDC budget"}</label>
            {most && (
              <button
                type="button"
                className="earn-help earn-max"
                disabled={locks}
                aria-label={`Use the most available, ${mostText}`}
                onClick={() => amount.setMost(most)}
              >
                {mostText}
              </button>
            )}
          </div>
          <div className={`earn-amount-box${amountError ? " earn-invalid" : ""}`}>
            <input
              type="text"
              id={`${id}amount`}
              className="earn-amount"
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              maxLength={22}
              value={amount.text}
              disabled={locks}
              aria-invalid={!!amountError}
              aria-describedby={`${id}budget ${id}error`}
              onChange={(e) => amount.setText(e.target.value.replace(/[^0-9., ]/g, ""))}
              onBlur={() => {
                if (amount.unit !== "USDC" || amount.budget === null || !amount.size) return;
                amount.setText(typed.toLocaleString("en-US", { minimumFractionDigits: typed >= 1000 ? 2 : 0, maximumFractionDigits: 2 }));
              }}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            />
            <div className="earn-units" role="group" aria-label="Enter the amount in">
              {(["BTC", "USDC"] as const).map((u) => (
                <button key={u} type="button" aria-pressed={amount.unit === u} disabled={locks} onClick={() => amount.switchUnit(u)}>
                  {u}
                </button>
              ))}
            </div>
            <span className="earn-unit-btc">BTC</span>
          </div>
          <div className="earn-presets">
            {presets.map(({ text, over }) => (
              <button
                key={text}
                type="button"
                className="earn-preset"
                disabled={locks || over}
                title={over && presetNote ? presetNote : undefined}
                aria-describedby={over ? `${id}presets` : undefined}
                aria-pressed={amount.unit === "USDC" ? typed === Number(text) : Number(amount.size) === Number(text)}
                onClick={() => amount.setText(text)}
              >
                {amount.unit === "USDC" ? "$" : ""}
                {text}
              </button>
            ))}
          </div>
          {presetNote && (
            <p id={`${id}presets`} className="earn-preset-note">
              {presetNote}
            </p>
          )}
          {amountError && (
            <div id={`${id}error`} className="earn-error" role="alert">
              {amountError}
            </div>
          )}
        </div>

        <div className="earn-terms">
          <div className="earn-row">
            <span>You lock</span>
            <strong data-testid="earn-collateral">{locked}</strong>
          </div>
          {amount.unit === "USDC" && amount.unused !== null && (
            <div className="earn-row earn-budget-hint" id={`${id}budget`}>
              <span>{coins}</span>
              <strong>{fmtUsdcExact(amount.unused)} USDC unused</strong>
            </div>
          )}
          <div className="earn-row">
            <button type="button" className="earn-help" onClick={() => onInfo("effective")}>
              <span>Effective {isPut ? "buy" : "sale"} price</span>
              <Icon name="info" small />
            </button>
            <strong>{effective === null ? "—" : firm ? fmtUsd(effective) : `≈${fmtUsd0(effective)}`}</strong>
          </div>
        </div>

        <div className="earn-expiry" data-testid="earn-outcomes">
          <div className="earn-row">
            <h3>{weekDay(expiry)}</h3>
            <button type="button" className="earn-help earn-expiry-time" onClick={() => onInfo("expiry")}>
              {fmtTimeUtc(expiry)} / {localShort(expiry)}
            </button>
          </div>
          <div className="earn-fork">
            <div>
              <span>
                BTC {isPut ? "below" : "above"} {fmtUsd0(strike)}
              </span>
              <b>{terms ? (isPut ? `You buy ${coins} for ${cash}` : `You sell ${coins} for ${cash}`) : "—"}</b>
            </div>
            <div>
              <span>
                BTC {isPut ? "at or above" : "at or below"} {fmtUsd0(strike)}
              </span>
              <b>{terms ? `You get ${locked} back` : "—"}</b>
            </div>
          </div>
        </div>

        <div className="earn-submit">
          {example !== null && exampleDiff !== null && (
            <Example
              id={`${id}risk`}
              price={example}
              loss={`${firm ? "" : "≈ "}−${fmtLoss(-exampleDiff)} USDC`}
              token={token}
              onOpen={onExample && (() => onExample(example))}
            />
          )}
          <div id={`${id}note`} role="status">
            {notes.map((n, i) => (
              <div key={i} className="earn-notice">
                {n}
              </div>
            ))}
            {claimed && <div className="earn-notice earn-pos">{claimed}</div>}
          </div>
          {step.href?.startsWith("http") ? (
            <a {...button} href={step.href} target="_blank" rel="noreferrer">
              {step.label}
            </a>
          ) : step.href ? (
            <Link {...button} href={step.href}>
              {step.label}
            </Link>
          ) : (
            <button {...button} type="button" disabled={!step.onClick} onClick={step.onClick}>
              {step.label}
            </button>
          )}
          <span className="earn-footnote" id={`${id}foot`}>
            GIWA Sepolia · Test tokens only
          </span>
        </div>
      </aside>

      <TicketDialogs
        ticket={ticket}
        unused={amount.unit === "USDC" ? amount.unused : null}
        budget={amount.unit === "USDC"}
        spot={spot}
        approving={approving}
        onApproving={setApproving}
        hidden={hidden}
        onHidden={setHidden}
      />
    </>
  );
}

function Example({
  id,
  price,
  loss,
  token,
  onOpen,
}: {
  id: string;
  price: number;
  loss: string;
  token: string;
  onOpen?: () => void;
}) {
  const body = (
    <div>
      <b>If BTC ends at {fmtUsd0(price)}</b>
      <div className="earn-risk-value">
        <strong>{loss}</strong> vs holding {token}
      </div>
    </div>
  );
  if (!onOpen) {
    return (
      <div id={id} className="earn-risk">
        {body}
      </div>
    );
  }
  return (
    <button
      id={id}
      type="button"
      className="earn-risk"
      title="An example, not the worst case. Open it in the chart."
      onClick={onOpen}
    >
      {body}
      <Icon name="arrow" />
    </button>
  );
}
