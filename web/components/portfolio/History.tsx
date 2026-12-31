import { shortDay } from "@/lib/earnDates";
import { fmtBtc8, fmtPremium, fmtPrice8, fmtVersus } from "@/lib/format";
import { outcomeVerb, paid, versusHeld } from "@/lib/positionView";
import type { Row } from "@/lib/usePositions";

import { Icon } from "../earn/icons";
import { Fact, Kind, money, toneOf } from "./parts";

/** Settled positions, each opening its receipt. */
export function History({ rows, onReceipt }: { rows: Row[]; onReceipt: (id: bigint) => void }) {
  return (
    <div className="pf-past" data-testid="history">
      {rows.map(({ id, pos }) => {
        const verb = outcomeVerb(pos);
        const { difference } = versusHeld(pos, pos.settlementPrice);
        return (
          <button key={String(id)} type="button" className="pf-row" onClick={() => onReceipt(id)}>
            <span className="pf-intent">
              <Kind isPut={pos.isPut} id={id} />
              <b>{verb ? `${verb} ${fmtBtc8(pos.qty)} BTC` : "Collateral returned"}</b>
            </span>
            <Fact label="Expiry">{shortDay(Number(pos.expiry))}</Fact>
            <Fact label="Target" className="pf-end">
              {fmtPrice8(pos.strike)}
            </Fact>
            <Fact label="Received">{money(paid(pos, pos.assigned))}</Fact>
            <Fact label="Premium received" className="pf-end">
              +{fmtPremium(pos.premium)} USDC
            </Fact>
            <Fact label={`vs holding ${pos.isPut ? "USDC" : "BTC"}`} className="pf-diff">
              <span className={toneOf(difference)}>{fmtVersus(difference)} USDC</span>
            </Fact>
            <span className="pf-open">
              <span>Receipt</span> <Icon name="right" small />
            </span>
          </button>
        );
      })}
    </div>
  );
}
