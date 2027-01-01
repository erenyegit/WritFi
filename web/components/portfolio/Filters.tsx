import { shortDay } from "@/lib/earnDates";
import { daysOf, type Choice, type SideFilter, type SortBy } from "@/lib/positionView";
import type { Row } from "@/lib/usePositions";

import { Icon } from "../earn/icons";

const SIDES: [SideFilter, string][] = [
  ["all", "All"],
  ["put", "Put"],
  ["call", "Call"],
];
const OPEN: [SortBy, string][] = [
  ["date", "Soonest first"],
  ["date-last", "Latest first"],
  ["near", "Closest to BTC"],
  ["amount", "BTC size"],
  ["premium", "Premium"],
];
const PAST: [SortBy, string][] = [
  ["date", "Newest first"],
  ["amount", "BTC size"],
  ["premium", "Premium"],
];

/** Side, expiry and order of the list under it. */
export function Filters({
  rows,
  pick,
  past,
  onPick,
}: {
  /** All of the list's rows, which say what days there are. */
  rows: Row[];
  pick: Choice;
  past: boolean;
  onPick: (to: Partial<Choice>) => void;
}) {
  const days = daysOf(rows);
  // With one day there is none to choose or order by, and the list is newest first.
  const orders = (past ? PAST : OPEN)
    .filter(([by]) => days.length > 1 || by !== "date-last")
    .map(([by, name]) => [by, days.length === 1 && by === "date" ? "Newest first" : name] as const);
  return (
    <div className="pf-filters" role="group" aria-label="Filter and sort positions">
      <div className="pf-sides" role="group" aria-label="Side">
        {SIDES.map(([side, name]) => (
          <button key={side} type="button" aria-pressed={pick.side === side} onClick={() => onPick({ side })}>
            {name}
          </button>
        ))}
      </div>
      {days.length > 1 && (
        <span className="pf-select">
          <select
            aria-label="Expiry"
            value={pick.day ?? ""}
            onChange={(e) => onPick({ day: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">All expiries</option>
            {days.map((d) => (
              <option key={d} value={d}>
                {shortDay(d)}
              </option>
            ))}
          </select>
          <Icon name="chevron" small />
        </span>
      )}
      <span className="pf-select pf-sort">
        <Icon name="order" small />
        <select aria-label="Sort by" value={pick.by} onChange={(e) => onPick({ by: e.target.value as SortBy })}>
          {orders.map(([by, name]) => (
            <option key={by} value={by}>
              {name}
            </option>
          ))}
        </select>
        <Icon name="chevron" small />
      </span>
    </div>
  );
}
