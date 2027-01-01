"use client";

import Link from "next/link";
import { useState } from "react";
import { useAccount } from "wagmi";

import { PositionState } from "@/lib/abi";
import { longDay } from "@/lib/earnDates";
import { fmtBtc8, fmtPrice8 } from "@/lib/format";
import { outcomeVerb, placeHref } from "@/lib/positionView";
import { usePositionIds, usePositions } from "@/lib/usePositions";

import { EarnDialog } from "../earn/EarnDialog";
import { Icon } from "../earn/icons";
import { sideName } from "../portfolio/parts";

/** The connected wallet's own receipts of one expiry, if it had positions there. */
export function MyReceipts({ expiry }: { expiry: number }) {
  const { address } = useAccount();
  return address ? <Mine key={address} addr={address} expiry={expiry} /> : null;
}

const receipt = (id: bigint) => placeHref({ addr: null, history: true, receipt: id });

function Mine({ addr, expiry }: { addr: `0x${string}`; expiry: number }) {
  const { ids } = usePositionIds(addr);
  const { rows } = usePositions(ids);
  const [open, setOpen] = useState(false);
  const mine = (rows ?? []).filter((r) => Number(r.pos.expiry) === expiry && r.pos.state === PositionState.Settled);
  if (mine.length === 0) return null;
  const name = (
    <>
      <Icon name="paper" />
      My receipts ({mine.length.toLocaleString("en-US")})
    </>
  );
  if (mine.length === 1) {
    return (
      <Link className="pf-link" href={receipt(mine[0].id)}>
        {name}
      </Link>
    );
  }
  return (
    <>
      <button type="button" className="pf-link" onClick={() => setOpen(true)}>
        {name}
      </button>
      {open && (
        <EarnDialog title={`My receipts · ${longDay(expiry)}`} onClose={() => setOpen(false)}>
          <ul className="st-mine">
            {mine.map(({ id, pos }) => (
              <li key={String(id)}>
                <Link href={receipt(id)}>
                  <span>
                    <small>
                      {sideName(pos.isPut)} · #{String(id)}
                    </small>
                    {outcomeVerb(pos) ? `${outcomeVerb(pos)} ${fmtBtc8(pos.qty)} BTC at ${fmtPrice8(pos.strike)}` : "Collateral returned"}
                  </span>
                  <Icon name="right" small />
                </Link>
              </li>
            ))}
          </ul>
        </EarnDialog>
      )}
    </>
  );
}
