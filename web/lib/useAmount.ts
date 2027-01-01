"use client";

import { useCallback, useState } from "react";

import { budgetText, budgetToSize, normalizeAmount, parseBudget, type Unit } from "./earnScenario";
import { earnAmounts, validEarnSize } from "./earnSelection";
import type { Side } from "./useTicket";

/** What one side's amount field holds. `kept` is the budget a BTC amount was switched from, to switch back to. */
interface Entry {
  unit: Unit;
  text: string;
  kept?: { text: string; size: string };
}

/**
 * The amount field. A size is always whole lots of BTC, which is what is quoted
 * and signed; a put's can also be entered as a USDC budget, which buys the most
 * lots it covers at the chosen target. Each side remembers its own amount.
 */
export function useAmount(side: Side, strike: number | null, initial = "0.01") {
  const [entries, setEntries] = useState<{ put: Entry; call: Entry | null }>({
    put: { unit: "BTC", text: initial },
    call: null,
  });
  const entry: Entry = entries[side] ?? { unit: "BTC", text: initial };
  const { unit, text } = entry;
  const budget = unit === "USDC" ? parseBudget(text) : null;

  /** The BTC this field asks for at a target, "" for none: in budget mode it changes with the target. */
  const sizeAt = (target: number) => {
    if (unit === "USDC") return budget === null ? "" : budgetToSize(budget, target);
    const size = normalizeAmount(text, "BTC");
    return validEarnSize(size) ? size : "";
  };
  const size = strike === null ? "" : sizeAt(strike);
  const locked = strike !== null && size ? (earnAmounts(strike, size)?.notional ?? null) : null;

  const write = useCallback(
    (next: Entry) => setEntries((all) => ({ ...all, [side]: next })),
    [side],
  );

  return {
    unit,
    text,
    size,
    sizeAt,
    budget,
    /** What a budget leaves over, USDC 1e6. */
    unused: budget !== null && locked !== null ? budget - locked : null,
    setText: (value: string) => write({ unit, text: value }),
    /** An amount in BTC, whatever the unit was. */
    setSize: (value: string) => write({ unit: "BTC", text: value }),
    /** The most this ticket can take, in the unit on screen. */
    setMost: (most: string) => {
      const usdc = unit === "USDC" && strike !== null ? earnAmounts(strike, most)?.notional : undefined;
      write(usdc === undefined ? { unit: "BTC", text: most } : { unit: "USDC", text: budgetText(usdc) });
    },
    switchUnit: (to: Unit) => {
      if (to === unit || side !== "put") return;
      if (to === "BTC") write({ unit: "BTC", text: size, ...(size ? { kept: { text, size } } : {}) });
      else write({ unit: "USDC", text: entry.kept?.size === size && size ? entry.kept.text : locked === null ? "" : budgetText(locked) });
    },
    /** The first time a side is opened it takes the size of the one before it. */
    carryTo: (to: Side) => setEntries((all) => (all[to] ? all : { ...all, [to]: { unit: "BTC", text: size || initial } })),
  };
}

export type AmountControl = ReturnType<typeof useAmount>;
