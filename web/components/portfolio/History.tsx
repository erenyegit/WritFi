import { longDay } from "@/lib/earnDates";
import { fmtBtc8, fmtPremium, fmtPrice8 } from "@/lib/format";
import { outcomeTitle, paid } from "@/lib/positionView";
import type { Row } from "@/lib/usePositions";

import { Icon } from "../earn/icons";
import { money } from "./parts";

/** Settled positions, each opening its receipt. */
export function History({ rows, onReceipt }: { rows: Row[]; onReceipt: (id: bigint) => void }) {
  return (
    <div className="earn-sheet pf-list" data-testid="history">
      <div className="pf-lhead" aria-hidden="true">
        <span>Position</span>
        <span>Outcome</span>
        <span>To wallet</span>
        <span>Upfront premium</span>
        <span />
      </div>
      {rows.map(({ id, pos }) => (
        <button key={String(id)} type="button" className="pf-lrow" title="View the receipt" onClick={() => onReceipt(id)}>
          <span className="pf-what">
            <b>
              {pos.isPut ? "Buy" : "Sell"} {fmtBtc8(pos.qty)} BTC at {fmtPrice8(pos.strike)}
            </b>
            <small>
              #{String(id)} · {longDay(Number(pos.expiry))}
            </small>
          </span>
          <span>{outcomeTitle(pos)}</span>
          <span className="pf-paid">{money(paid(pos, pos.assigned))}</span>
          <span className="pf-upfront">
            <i>Upfront premium</i>
            <span className="earn-pos">+{fmtPremium(pos.premium)} USDC</span>
          </span>
          <Icon name="chevron" small />
        </button>
      ))}
    </div>
  );
}
