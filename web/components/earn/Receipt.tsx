"use client";

import Link from "next/link";
import { useEffect, useId, useState } from "react";

import { GAS_FAUCET_URL } from "@/lib/addresses";
import { connectError } from "@/lib/connectError";
import { adversePrice, budgetText, effectivePrice, lotsToSize, parseBudget, tradesAt, versusHolding } from "@/lib/earnScenario";
import { earnAmounts } from "@/lib/earnSelection";
import { fmtBtc8, fmtPremium, fmtUsd, fmtUsd0, fmtUsdcExact, fmtVersus } from "@/lib/format";
import { txLine } from "@/lib/hooks";
import type { AmountControl } from "@/lib/useAmount";
import type { EarnTicket } from "@/lib/useTicket";
import { requestWalletConnect } from "@/lib/walletLinks";

import { Icon } from "./icons";
import type { InfoTopic } from "./InfoDialog";
import { TicketDialogs, WRITE } from "./TicketDialogs";

const PRESETS = ["0.001", "0.005", "0.01", "0.03"];

/** What the button does next, and the line above it that says why. */
interface Step {
  label: string;
  note?: React.ReactNode;
  onClick?: () => void;
  /** A page of the site, or an outside one when it starts with http. */
  href?: string;
}

/**
 * One position: its size, what gets locked, the premium, both outcomes, the
 * simulated one next to holding, and the next step. Everything past this point
 * (approval, review, signature, result) happens in dialogs over it.
 */
export function Receipt({
  ticket,
  amount,
  spot,
  scenario,
  marketError = null,
  onInfo,
  onSimulate,
  onOtherSide,
}: {
  ticket: EarnTicket;
  amount: AmountControl;
  /** The BTC price the risk example is set from. */
  spot: number;
  /** The BTC price the simulator stands at. Without one, an example of a bad outcome takes its place. */
  scenario?: number;
  marketError?: string | null;
  onInfo: (topic: InfoTopic) => void;
  /** Opens the simulation, where there is a simulator. */
  onSimulate?: () => void;
  /** Offered when this side is full and the other one is not. */
  onOtherSide?: () => void;
}) {
  const id = useId();
  const { isPut, token, strike, wallet, tx, terms, firm, problem, minQty, maxQty, quote } = ticket;
  const [approving, setApproving] = useState(false);
  /** The dialog on a sent transaction can be put away while it goes on. */
  const [hidden, setHidden] = useState(false);
  const { unconfirmed } = ticket;
  useEffect(() => setHidden(false), [unconfirmed?.hash]);
  // The approval was for the question on screen when it was asked.
  useEffect(() => setApproving(false), [ticket.key]);

  const approx = firm ? "" : "≈ ";
  const cash = terms ? `${fmtUsdcExact(terms.notional)} USDC` : "—";
  const coins = terms ? `${fmtBtc8(terms.sats)} BTC` : "—";
  const locked = isPut ? cash : coins;
  const effective = terms ? effectivePrice(terms, firm ? 2 : 0) : null;
  const end = terms ? (scenario ?? adversePrice(terms, spot)) : null;
  const diff = terms && end !== null ? versusHolding(terms, end) : null;
  const trades = terms && scenario !== undefined ? tradesAt(terms, scenario) : null;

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
  const { room, walletCap, capHeldFor } = ticket;
  /** The same four sizes in either unit; a budget reads as what each one locks at this target. */
  const presets = PRESETS.map((size) => {
    const notional = earnAmounts(strike, size)?.notional ?? 0n;
    const usdc = amount.unit === "USDC";
    return {
      size,
      text: usdc ? budgetText(notional) : size,
      label: usdc ? (Number(notional) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 }) : size,
      chosen: usdc ? amount.budget !== null && amount.budget === parseBudget(budgetText(notional)) : Number(amount.size) === Number(size),
      over: Number(size) > room.qty + 1e-12,
    };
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
  const button = { className: "earn-primary desk-go", "aria-describedby": `${id}risk ${id}note` };
  const legs = [
    { when: `${isPut ? "Below" : "Above"} ${fmtUsd0(strike)}`, then: `${isPut ? "Buy" : "Sell"} ${coins}`, hit: trades === true },
    { when: `${isPut ? "At or above" : "At or below"} ${fmtUsd0(strike)}`, then: `Get ${locked} back`, hit: trades === false },
  ];
  return (
    <>
      <aside className="desk-ticket" aria-label="Your position" data-testid="earn-ticket">
        <div className="desk-size">
          <div className="desk-between desk-size-head">
            <h2>
              <label htmlFor={`${id}amount`}>{amount.unit === "BTC" ? "Position size" : "USDC budget"}</label>
            </h2>
            <span>
              {amount.unit === "USDC" && terms && <span>{coins}</span>}
              {most && (
                <button
                  type="button"
                  disabled={locks}
                  aria-label={`Use the most available, ${mostText}`}
                  onClick={() => amount.setMost(most)}
                >
                  {mostText}
                </button>
              )}
            </span>
          </div>
          <div className={`desk-amount${amountError ? " desk-invalid" : ""}`}>
            <input
              type="text"
              id={`${id}amount`}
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
                const typed = Number(amount.budget) / 1e6;
                amount.setText(typed.toLocaleString("en-US", { minimumFractionDigits: typed >= 1000 ? 2 : 0, maximumFractionDigits: 2 }));
              }}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            />
            {isPut ? (
              <div role="group" aria-label="Enter the amount in">
                {(["BTC", "USDC"] as const).map((u) => (
                  <button key={u} type="button" aria-pressed={amount.unit === u} disabled={locks} onClick={() => amount.switchUnit(u)}>
                    {u}
                  </button>
                ))}
              </div>
            ) : (
              <span>BTC</span>
            )}
          </div>
          <div className="desk-presets">
            {presets.map((p) => (
              <button
                key={p.size}
                type="button"
                disabled={locks || p.over}
                title={p.over && presetNote ? presetNote : undefined}
                aria-describedby={p.over ? `${id}presets` : undefined}
                aria-pressed={p.chosen}
                onClick={() => amount.setText(p.text)}
              >
                {p.label}
              </button>
            ))}
          </div>
          {presetNote && (
            <p id={`${id}presets`} className="desk-note">
              {presetNote}
            </p>
          )}
          {amountError && (
            <p id={`${id}error`} className="desk-error" role="alert">
              {amountError}
            </p>
          )}
        </div>

        <div className="desk-act">
          <dl className="desk-terms">
            <div>
              <dt>You lock</dt>
              <dd data-testid="earn-collateral">{locked}</dd>
            </div>
            {amount.unit === "USDC" && amount.unused !== null && amount.unused > 0n && (
              <div id={`${id}budget`}>
                <dt>Unused budget</dt>
                <dd>{fmtUsdcExact(amount.unused)} USDC</dd>
              </div>
            )}
            <div>
              <dt>
                <button type="button" onClick={() => onInfo("premium")}>
                  {firm ? "Signed maker premium" : "Est. upfront premium"} <Icon name="info" small />
                </button>
              </dt>
              <dd data-testid="earn-premium" className={terms ? "desk-up" : undefined}>{terms ? `${approx}${fmtPremium(terms.premium)} USDC` : "—"}</dd>
            </div>
            <div>
              <dt>
                <button type="button" onClick={() => onInfo("effective")}>
                  Effective {isPut ? "buy" : "sell"} price <Icon name="info" small />
                </button>
              </dt>
              <dd>{effective === null ? "—" : `${approx}${firm ? fmtUsd(effective) : fmtUsd0(effective)}`}</dd>
            </div>
            {firm && (
              <div className="desk-life">
                <dt>
                  <button type="button" onClick={() => onInfo("quote")}>
                    Quote refreshes by itself <Icon name="info" small />
                  </button>
                </dt>
                <dd>{left}s left</dd>
              </div>
            )}
          </dl>

          <dl className="desk-legs" data-testid="earn-outcomes">
            {legs.map((l) => (
              <div key={l.when} className={l.hit ? "desk-hit" : undefined}>
                <dt>
                  {l.when}
                  {l.hit && scenario !== undefined && <small>Simulated at {fmtUsd0(scenario)}</small>}
                </dt>
                <dd>{terms ? l.then : "—"}</dd>
              </div>
            ))}
          </dl>

          {end !== null && diff !== null && (
            <div id={`${id}risk`} className="desk-versus">
              <span>If BTC ends at {fmtUsd0(end)}</span>
              <b className={diff < 0n ? "desk-down" : diff > 0n ? "desk-up" : undefined}>
                {approx}
                {fmtVersus(diff)} USDC
              </b>
              <small>vs holding {token} · incl. premium</small>
            </div>
          )}
          <div id={`${id}note`} role="status">
            {notes.map((n, i) => (
              <p key={i} className="desk-error">
                {n}
              </p>
            ))}
            {claimed && <p className="desk-done">{claimed}</p>}
          </div>
          {step.href?.startsWith("http") ? (
            <a {...button} href={step.href} target="_blank" rel="noreferrer">
              {step.label}
            </a>
          ) : step.href ? (
            <Link {...button} href={step.href}>
              {step.label}
              <Icon name="arrow" />
            </Link>
          ) : (
            <button {...button} type="button" disabled={!step.onClick} onClick={step.onClick}>
              {step.label}
              {step.onClick && <Icon name="arrow" />}
            </button>
          )}
        </div>
      </aside>

      <TicketDialogs
        ticket={ticket}
        unused={amount.unit === "USDC" ? amount.unused : null}
        budget={amount.unit === "USDC"}
        spot={spot}
        scenario={scenario}
        onSimulate={onSimulate}
        approving={approving}
        onApproving={setApproving}
        hidden={hidden}
        onHidden={setHidden}
      />
    </>
  );
}
