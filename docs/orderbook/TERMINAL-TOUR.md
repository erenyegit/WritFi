# Optional desktop terminal tour

A first visit gets a small invitation after the selected order book loads.
Nothing is dimmed until the visitor chooses **Take a quick tour**. The four
steps cover the selected contract, best bid/ask, current ticket premium and
account tabs. Copy follows the selected call/put and Buy/Sell ticket, including
additional collateral and an existing long being offset. Lots of that long
which the account's own earlier sells already use are not counted as offset, so
the collateral is the ticket's and the matcher's. Missing quotes are reported
as missing.

The spotlight reveals the original UI through an SVG mask. Its border animates
once per step; price renders keep the same ring identity. Reduced-motion users
get a static border. The background is inert during the tour, keyboard focus
stays in the dialog, and Escape skips it. The tour never calls wallet, order,
cancel or session APIs. It does not change the ticket or active account tab.

Finish, Skip and Escape save a browser-wide preference under
`writ.trader.tour.v1.dismissed`, independent of the connected wallet. The header
**?** menu always offers a restart. If browser storage cannot be read, automatic
invitations are suppressed; manual help remains available.

## Validation

Run `node --test trader/lib/*.test.ts` from the repository root. Tour tests
cover copy, absent quotes, Buy/Sell/offsetting copy, browser preference failures,
and non-overlapping desktop popover placement. No new runtime dependency.

On 2026-12-03, a local Anvil fixture (not live GIWA) was checked in the browser:

- 1366×768: invitation without dimming; all four steps; Finish then reload;
  Skip then reload; help restart, Back, Escape and keyboard focus loop.
- 1440×900: selected call and its strike remain visible beside the popover.
- Sell put with a manually entered limit: correct payout direction, premium and
  collateral; the limit remained unchanged and its follow label stayed hidden.
- Wallet connection did not re-show a skipped invitation. With an active session
  and one long lot, Sell and Close remained accessible at 1366×768.
- Local 1-lot buy/Close: 10.56 tUSDC paid; close estimate and execution 9.74;
  realized −0.82, remaining position none, open orders 0.

The 1366×768 first-visit recording uses sampled screenshots of those real browser
interactions with their original timings. It uses a labelled local test feed.
The recording and screenshots are delivery artifacts, not committed runtime data.

Deploy only the **trader** application to release this UI. A live GIWA preview
1-lot buy/Close with the team's wallet remains a separate acceptance check;
it requires the user's wallet actions and transaction verification.
