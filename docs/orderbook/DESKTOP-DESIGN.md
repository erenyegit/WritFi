# Trader desktop design

One desktop system: select a contract on the left, read its market in the
centre, prepare the order on the right. The active call/put is marked in its
side of the chain, beside the strike, and in the ticket.

- Self-hosted Outfit Variable (SIL OFL, license in trader/public/fonts) and
  tabular figures; prices and quantities align right. No font CDN at runtime.
- Navy surfaces, blue selection and buy action, subdued violet sell action.
  Environment/session information is under Testnet in the header; funds and
  wallet access stay visible.
- Total premium leads the ticket. Lots, BTC size and unit price explain it;
  additional collateral appears separately. Existing premium, collateral,
  band and offset calculations are untouched.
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
   put, 1 lot, limit 564 tUSDC/BTC, total premium 5.64 tUSDC and additional
   collateral 590.00 tUSDC. The wallet holds a separate 1-lot $59,000 call
   at 1,056 and has 24,989.44 tUSDC spendable. Every financial field and the
   viewport were compared between the two captures and match exactly.
2. **1440×900, first view with no wallet connected.** The nearest two-sided
   call at $59,000 is selected automatically, 1 lot, limit 1,056, premium
   10.56 tUSDC. Contract, index, price, amount, premium and disconnected
   wallet state match. The same four book levels remain in both captures.

The local test-wallet label and fixed-feed indication are deliberate; these
images do not claim that a live wallet traded at frozen market prices.
Generated comparison images and JSON checks are delivered as review artifacts
and are not committed as application assets.

## Validation

- All 52 trader unit/integration tests pass, including existing hanging-read,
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
