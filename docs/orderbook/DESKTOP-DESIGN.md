# Trader desktop design

One desktop system: select a contract on the left, read its market in the
centre, prepare the order on the right. The active call/put is marked in its
side of the chain, beside the strike, and in the ticket.

- Type: General Sans headings, Satoshi text and Manrope prices with tabular
  figures. The page loads them from font CDNs (`trader/app/layout.tsx`):
  General Sans and Satoshi from Fontshare, whose licence keeps the files out of
  this public repo, and Manrope from Google Fonts. Without them it falls back
  to the self-hosted Inter and Outfit files in `trader/public/fonts`.
- Ink market (#101924), blue half-row selection (#223B58), paper ticket
  (#EAE8DD) and blue action (#21559D). Environment, spendable balance and
  session tools are under GIWA Sepolia; wallet/session state stays visible.
- IV/delta and additional position columns have explicit detail toggles.
  Below 1180 px the left column orders chain, positions, then order book.
  Ticket scrolling reserves room for the currency unit. The final tour step
  uses one outer frame around Positions and Open orders.
- Total premium leads the ticket. Lots, BTC size and unit price explain it;
  additional collateral appears separately. It is what the matcher will
  reserve: lots of a long that the account's own resting or unconfirmed sells
  already use cover nothing for a new sell. While the account's rows are not
  current, the ticket shows the most the sell can lock. A reduce-only order
  shows only the lots it can close (`trader/lib/ticket.ts`).
- Nothing old is shown as current. The BTC index and the marks made from it
  count for 10 s, the matcher's own limit; past that the index says since when
  it is not updated and marks, "BTC now" and the ticket's starting price are
  left out (`trader/lib/market.ts`). Without a session, or while the matcher
  does not answer, positions and open orders say when they were last updated,
  marks and unrealized P&L are blank, and Close is not offered.
- A resting order names its end: 24 h after it is placed, the session's end or
  the trading stop, whichever comes first. Trading stops 65 s before expiry,
  5 s before the contract's cut-off.
- Close, Manual exit and the local wallet prompt are modal dialogs for the
  keyboard and screen readers: they take the focus, keep it, and close on
  Escape (except while an order is being sent).
- Close estimates and executed amounts are explicitly labelled. A matched
  order stays pending until terminal order bookkeeping and confirmed trade
  rows agree. Clipped/zero-lot and reverted fills never display a completed
  amount; the actual confirmed legs supply the final size and cash. Order states
  distinguish awaiting a match, awaiting confirmation, partially filled,
  remainder cancelled, filled and reverted using text as well as colour.
  The order signing source remains available on the status tooltip.
- The account table keeps the position Close action visible at 1366×768; the
  additional height at 1440×900 provides room for the chain and account rows.
- Existing gasless join, wallet signing, session restoration/re-login,
  timeout/unknown-outcome, settlement, and cancellation paths are retained.
  No matcher, contract, Earn or database changes are part of this design.

## Comparison method

Before and after are rendered from the same fixed-feed local Anvil stack.
Screenshots are actual browser captures, not generated mockups. The market
index is $59,357.47 and the expiry is 4 Dec 2026, 08:00 UTC.

1. **1366×768, Sell with an open position.** The ticket selects the $59,000
   put, 1 lot, limit 650 tUSDC/BTC, minimum premium if filled 6.50 tUSDC and additional
   collateral 590.00 tUSDC. The wallet holds a separate 1-lot $59,000 call
   at 974 and has 24,990.26 tUSDC spendable. The order rests above the current bid of 564; no payment is claimed
   until it fills. The open Call is independent of the selected Put.
2. **1440×900, first view with no wallet connected.** The nearest two-sided
   call at $59,000 is selected automatically, 1 lot, limit 1,056, premium
   10.56 tUSDC. Contract, index, price, amount, premium and disconnected
   wallet state match. The same four book levels remain in both captures.
3. **1072×768, narrow Sell.** Same Put, limit, amount and open Call as (1).
   Full 590.00 tUSDC collateral and Close remain visible; no page horizontal
   overflow. The book follows the account table.
4. **1366×768, final tour step.** Same Sell state as (1); one frame around
   Positions and Open orders, with the paper card above without covering them.

The local test-wallet label and fixed-feed indication are deliberate; these
images do not claim that a live wallet traded at frozen market prices.
Generated comparison images and JSON checks are delivered as review artifacts
and are not committed as application assets.

## Current kit validation

The December 3 kit pass was checked in the browser at all four requested
viewports using a local Anvil deployment and fixed feeds. It also completed
a real local Close: estimated 9.74 tUSDC, executed 9.74, remaining position
none. These are local integration checks, not new live GIWA evidence.

## Earlier flow validation

- All 59 trader unit/integration tests pass, including existing hanging-read,
  unknown-write-outcome, stale-session and settlement counter cases.
- TypeScript check passes. Production Next build passes in a clean source
  copy with public preview API settings, without reading local env files.
- Browser at 1366×768: Join is visible at y=665–699, Sell at y=659–702, and
  the position Close action at y=670–696 (rounded).
- A separate local wallet joined without gas. A 7-lot GTC filled 5 lots,
  leaving 2, then cancelled its remainder; status read partially filled /
  rest cancelled. A resting order read awaiting a match.
- Long Close: estimate and actual proceeds 6.78 tUSDC for 3 lots, followed by
  4.52 for the remaining 2. Short put: 11.13 premium, 600 collateral, closed
  for 12.05. After reload: zero open orders/positions and 24,998.08 spendable,
  consistent with the two realized losses (1.00 + 0.92).
- Delayed close confirmation was held on the local submitter: the modal
  showed awaiting confirmation with no final cash claim, then switched to
  a confirmed 9.74 tUSDC after release.
- Keyboard contract selection, call/put indication, Buy/Sell, session close
  and the post-refresh account state were checked in the browser.

Deploy only the **trader** preview app after pushing; matcher, maker and Earn
need no deployment for these changes. Preserve existing NEXT_PUBLIC_* build
settings. Mobile design, external-user invitations and Friday Earn operations
are outside this change.
