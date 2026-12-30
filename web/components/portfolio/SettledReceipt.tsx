"use client";

import Link from "next/link";
import { useState } from "react";

import { addressUrl } from "@/lib/addresses";
import { localStamp, utcStamp } from "@/lib/earnDates";
import { fmtBtc8, fmtPrice8, fmtUsdcExact, shortAddr } from "@/lib/format";
import { effectiveTarget, finished, locked, outcomeTitle, paid, sameTermsHref } from "@/lib/positionView";
import { saveReceipt } from "@/lib/receiptImage";
import type { Row } from "@/lib/usePositions";

import { Icon } from "../earn/icons";
import { Badge, LineArt, money, Rule, SideTag, Stack } from "./parts";

/** How one position ended: the price against the target, and what reached the wallet for it. */
export function SettledReceipt({ row, own, onBack }: { row: Row; own: boolean; onBack: () => void }) {
  const { id, pos } = row;
  const [note, setNote] = useState<string | null>(null);
  const title = outcomeTitle(pos);
  const back = money(paid(pos, pos.assigned));
  const qty = `${fmtBtc8(pos.qty)} BTC`;
  const strike = fmtPrice8(pos.strike);
  const term = `${pos.isPut ? "Buy" : "Sell"} ${qty} at ${strike}`;
  const price = fmtPrice8(pos.settlementPrice, 2);
  const premium = `+${fmtUsdcExact(pos.premium)} USDC`;
  const you = own ? "You" : "The writer";
  const what = !pos.assigned
    ? `${own ? "Your" : "The writer's"} ${money(locked(pos))} came back without a trade.`
    : pos.isPut
      ? `${you} bought ${qty} for ${money(locked(pos))}.`
      : `${you} sold ${qty} for ${back}.`;
  const save = async () => {
    setNote(null);
    const ok = await saveReceipt({
      id: String(id),
      title,
      rows: [
        ["Position", term],
        ["BTC at expiry", price],
        ["Premium at opening", premium],
        ["To wallet", back],
      ],
      foot: `${utcStamp(Number(pos.expiry))}  /  GIWA Sepolia testnet  /  Premium already paid at opening`,
    }).catch(() => false);
    if (!ok) setNote("This browser could not save the image. A screenshot works too.");
  };

  return (
    <div className="pf-proof" data-testid="receipt">
      <div className="pf-back">
        <button type="button" className="pf-link" onClick={onBack}>
          ← Position history
        </button>
        <span>
          Wallet{" "}
          <a className="pf-link" href={addressUrl(pos.writer)} target="_blank" rel="noreferrer">
            {shortAddr(pos.writer)} ↗
          </a>
        </span>
      </div>
      <article className="earn-sheet pf-ticket">
        <div className="pf-hero">
          <LineArt />
          <div className="pf-caption">
            <Icon name="paper" /> Writ Earn / #{String(id)}
          </div>
          <h1>{title}</h1>
          <p>
            BTC finished {finished(pos)} {own ? "your" : "the"} {strike} target. {what}
          </p>
        </div>
        <div className="pf-data">
          <div className="pf-idrow">
            <SideTag isPut={pos.isPut} />
            <b>{term}</b>
          </div>
          <Rule label="BTC at expiry">{price}</Rule>
          <Rule label={own ? "Your target" : "Target"}>{strike}</Rule>
          <Rule label="Collateral locked">{money(locked(pos))}</Rule>
          <Rule label="Premium received at opening">{premium}</Rule>
          {pos.assigned && <Rule label="Effective price per BTC">{fmtPrice8(effectiveTarget(pos) ?? pos.strike, 2)}</Rule>}
          <div className="pf-transfer">
            <Stack label={`${pos.assigned ? "Sent" : "Back"} to ${own ? "your" : "the writer's"} wallet`}>{back}</Stack>
            <Badge>Settled</Badge>
          </div>
          <p className="pf-explain">
            {own ? "You already received the premium at opening." : "The premium was paid at opening."} It is not in the
            amount above.
          </p>
          <div className="pf-dash" />
          <Rule label="Expiry">
            {utcStamp(Number(pos.expiry))}
            <small>{localStamp(Number(pos.expiry))}</small>
          </Rule>
          <div className="pf-actions">
            <button type="button" className="pf-button" onClick={save}>
              Save receipt <Icon name="save" small />
            </button>
            <Link href={sameTermsHref(pos)} className="pf-button pf-solid">
              Reuse amount &amp; target
            </Link>
          </div>
          <p className="pf-explain pf-under" role="status">
            {note ?? "Opens Earn on the next listed Friday. If this target is no longer listed, Earn picks another and says so."}
          </p>
        </div>
      </article>
    </div>
  );
}
