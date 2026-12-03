# Earn product home preview

The public home page and `/earn` render the same `EarnExperience`. It owns the
side, expiry, strike and BTC amount; the board and Ticket receive that same
amount. Share URLs carry `side`, `expiry`, `strike` and `qty`, retaining other
query parameters and fragments. Old links without `qty` use the documented
0.01 BTC default. An unavailable price/date gets an explicit fallback notice.

The landing-page TermSheet is no longer rendered. The existing wallet,
approval, review/sign, faucet, settlement and Writ Points paths remain. The
beta route, referral route, `/early` and Portfolio internals are unchanged.
The pre-launch COMING_SOON gate remains; its menu still points to `/earn`.

## Money and capacity

- The board shows estimated total premiums for the selected BTC quantity.
- The ticket separates collateral from indicative or signed maker premiums.
- Both physical settlement outcomes use the same quantity and strike. The
  premium is retained separately in both cases; it is not counted twice.
- Contract-compatible integer arithmetic supplies the USDC notional and BTC
  quantity. Signed quotes must match wallet, direction, strike, expiry and
  quantity, including after edits and delayed responses.
- Capacity includes the maker's delivery reserve, upfront premium cash,
  market open-interest room, position limit and (when present) beta limit.
  It is approximate until a fresh signed quote is accepted.
- Capacity updates never overwrite input. A separate button explicitly uses
  the available whole-lot quantity. The wallet's Max remains a separate choice.
- Annual rates and model assignment probabilities are under Pricing details.

## Review artifacts

Desktop 1366×768: Buy lower, 0.01 BTC at $49,500, 495.00 test USDC collateral.
Phone 390 px: Sell higher, 0.0041 BTC at $54,000, 221.40 test USDC on assignment.
Capacity scenario: keep 0.05 BTC selected while maker capacity falls to 0.0041;
then explicitly accept the suggestion and verify all amounts update together.

The local review proxy uses a captured public market response. It blocks RFQ
and write APIs; capacity changes affect only that local fixture. It is not
live pricing or proof of a wallet transaction. Production APIs are unchanged.
Generated screenshots and the proxy stay outside the repository.

Validation: 83 web tests (82 pass, one existing real-Postgres test skipped),
including six amount/selection/capacity tests. TypeScript passes. Browser
checks cover both directions, size-preserving capacity updates, explicit
suggestion selection and `/earn` share-link reloads. The production Next build passes in a clean source copy without local env
files (single worker, webpack cache off; standalone packaging omitted for
local disk usage). This preview has not changed live `writ.fi`.


## Wallet handoff follow-up

The ticket delegates Connect to the header's existing WalletButton. The
no-extension panel therefore opens visibly without duplicating wallet UI or
placing a popover inside the clipped ticket. Its provider detection, network
handling and pending state remain owned by the same header instance.

Copy and app links carry the entire current URL, including selected side,
expiry, strike, quantity, other query parameters and fragment. A validated kept
invite is added as `ref`; an earlier invite keeps precedence. Earn captures
incoming invite parameters using the existing referral hook, so subsequent
navigation to Writ Points retains attribution. Links refresh on Earn selection,
history and fragment changes; copying reads the current URL again.

Acceptance on the production-built local preview without an extension:
- Ticket Connect opened the visible no-wallet panel.
- Copy link was read back from the clipboard and opened in another tab.
- Call, 18 Dec, $55,000 and 0.0037 BTC were restored, including `#how` and ref.
- A later referral URL did not replace the previously kept invite.
- An excessive size showed one capacity status message and its use-size action.
- All five wallet-app URL wrappers passed complete-destination round-trip tests.
Actual installed wallet-app navigation is not claimed by these tests.
