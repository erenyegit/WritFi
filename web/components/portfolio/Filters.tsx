import { longDay } from "@/lib/earnDates";
import { daysOf, type Choice, type SideFilter, type SortBy } from "@/lib/positionView";
import type { Row } from "@/lib/usePositions";

const SIDES: [SideFilter, string][] = [
  ["all", "All"],
  ["call", "Call"],
  ["put", "Put"],
];
const OPEN: [SortBy, string][] = [
  ["date", "Nearest expiry"],
  ["date-last", "Latest expiry"],
  ["near", "Closest to BTC price"],
  ["amount", "Largest amount"],
  ["premium", "Highest premium"],
];
const PAST: [SortBy, string][] = [
  ["date", "Latest expiry"],
  ["amount", "Largest amount"],
  ["premium", "Highest premium"],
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
    <div className={days.length > 1 ? "pf-filters" : "pf-filters pf-short"} role="group" aria-label="Filter and sort positions">
      <div className="pf-sides" role="group" aria-label="Side">
        {SIDES.map(([side, name]) => (
          <button key={side} type="button" aria-pressed={pick.side === side} onClick={() => onPick({ side })}>
            {name}
          </button>
        ))}
      </div>
      {days.length > 1 && (
        <select
          aria-label="Expiry"
          value={pick.day ?? ""}
          onChange={(e) => onPick({ day: e.target.value ? Number(e.target.value) : null })}
        >
          <option value="">All expiries</option>
          {days.map((d) => (
            <option key={d} value={d}>
              {longDay(d)}
            </option>
          ))}
        </select>
      )}
      <select aria-label="Sort by" value={pick.by} onChange={(e) => onPick({ by: e.target.value as SortBy })}>
        {orders.map(([by, name]) => (
          <option key={by} value={by}>
            {name}
          </option>
        ))}
      </select>
    </div>
  );
}
