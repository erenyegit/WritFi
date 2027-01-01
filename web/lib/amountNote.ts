/**
 * What is wrong with the amount typed on Earn, in the unit it was typed in:
 * nothing there yet, not an amount, or less than the target needs. Said
 * whatever else keeps the position from opening, so a figure that went blank
 * always has its reason next to it.
 */
import { lotsToSize, type Unit } from "./earnScenario";
import { earnAmounts } from "./earnSelection";
import { fmtUsd0, fmtUsdcExact } from "./format";

export interface AmountNote {
  kind: "empty" | "invalid" | "small";
  text: string;
}

export function amountNote(
  a: { unit: Unit; text: string; size: string; budget: bigint | null },
  strike: number,
  /** The least the desk takes at this target, BTC. */
  minQty: number,
): AmountNote | null {
  const least = Number.isFinite(minQty) ? lotsToSize(BigInt(Math.round(minQty * 1e4))) : null;
  const target = `the ${fmtUsd0(strike)} target`;
  if (a.unit === "USDC") {
    if (a.text.trim() === "") return { kind: "empty", text: "Enter a USDC budget." };
    if (a.budget === null) return { kind: "invalid", text: "Enter a positive amount with up to 2 decimals." };
    const floor = least === null ? null : (earnAmounts(strike, least)?.notional ?? null);
    if (floor === null || a.budget >= floor) return null;
    return {
      kind: "small",
      text: `${fmtUsdcExact(a.budget)} USDC is not enough for ${target}. The minimum budget is ${fmtUsdcExact(floor)} USDC.`,
    };
  }
  if (a.text.trim() === "") return { kind: "empty", text: "Enter an amount in steps of 0.0001 BTC." };
  if (!a.size) return { kind: "invalid", text: "Amounts go in steps of 0.0001 BTC." };
  if (least === null || Number(a.size) >= minQty - 1e-12) return null;
  return { kind: "small", text: `${a.size} BTC is not enough for ${target}. The minimum is ${least} BTC.` };
}
