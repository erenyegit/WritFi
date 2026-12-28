/**
 * When Earn has no room left for anyone, and what a writer is told then.
 *
 * The contract caps the open interest of the whole market. At the cap every
 * new position is refused, whatever the wallet, side, price or size, until
 * open positions settle; "try the other side" or "adjust the size" would send
 * the writer looking for something that is not there. Shared by the server's
 * refusals and the page, so both say the same.
 */
import { DAY, lastExpiry, WEEK } from "./expiry";

/** Below this much room, USDC, the market counts as full: the smallest position does not fit, or only just. */
const least = (minNotionalUsdc: number) => Math.max(0, minNotionalUsdc);

export function marketFull(limits: { openNotionalUsdc: number; maxTotalNotionalUsdc: number; minNotionalUsdc: number } | null): boolean {
  if (!limits || !(limits.maxTotalNotionalUsdc > 0)) return false;
  return limits.maxTotalNotionalUsdc - limits.openNotionalUsdc < least(limits.minNotionalUsdc);
}

/** A large fixing takes hours to pay out: until then it is still the one that makes room. */
const SETTLING_SEC = DAY / 4;

/** The Friday fixing whose settlement is expected to make room: this week's until it has had time to settle, then the next. */
export function reopensAfter(now: number): number {
  const last = lastExpiry(now);
  return now - last < SETTLING_SEC ? last : last + WEEK;
}

/** "1 January", in UTC. */
const day = (ts: number) => new Date(ts * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });

export const MARKET_FULL_TITLE = "Earn is full right now.";

export function marketFullText(now: number): string {
  return `${MARKET_FULL_TITLE} New positions are expected to reopen after the ${day(reopensAfter(now))} settlement. Your open positions are not affected.`;
}
