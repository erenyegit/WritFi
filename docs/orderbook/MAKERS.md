# Connecting a maker

Any test wallet can quote on the preview through the same API the terminal
and the team maker use. The team maker has no special access; the matcher
only labels its depth ("team maker"). A working example is
`maker/examples/independent-maker.ts`.

## Quick start

```bash
MATCHER_URL=https://demo-api.writ.fi RPC_URL=https://sepolia-rpc.giwa.io \
MAKER_PRIVATE_KEY=0x<throwaway test key> \
node maker/examples/independent-maker.ts BTC-20261204-61000-C --lots 1 --wait 60
```

It joins (or reuses its session), puts a bid and an ask one tick inside the
best prices (at the best prices when the spread is too tight; it never
crosses them), moves the bid by one tick, prints the fills of the orders it
placed, and cancels those orders at the end, on an error or on Ctrl-C.
`--keep` leaves the quotes in the book; `--gas` joins by paying gas instead
of through the relayer (needed where the relayer is off).

Cleanup handles only the orders this run sent. Each order is recorded with
its nonce before it is sent, so one whose answer was lost is handled too.
Cleanup first waits up to 6 s for a request still on its way. Then it
cancels each order by its nonce, with up to 4 tries per call within 25 s,
and reads the open orders once more to confirm. All of it takes at most
about 30 s, and every retry is printed. An order it could not cancel is
printed as `NOT CANCELLED, may still trade` with its order id and nonce, and
the run exits 1 (130 after a Ctrl-C that cleaned up fully). That includes an
order the matcher had not seen at the cancel: its request may still arrive
and be booked, so cancel that nonce again later. Ctrl-C stops new orders
first. A second Ctrl-C stops at once and lists the orders that may still be
open, with what cleanup has heard about each. Use a key made for this, never
one that holds anything. Before quoting on the shared preview, tell the team:
pilot users see these orders and can trade with them.

The session key is saved in `maker/.local/example-session-<account>.json`
before the join is sent, and reused unless it was revoked; keep that file between runs. A new key on
every run soon hits the limits: 3 sponsored joins per account and 10 per IP
a day, and at most 5 active session keys per account.

## What a maker does

1. **Join.** The trading balance and a session key live in the clearing
   contract (`/health` names it and the token).
   - Without ETH: sign one EIP-712 `SessionGrant` (`SESSION_GRANT_TYPES` in
     `matcher/shared/orders.ts`) and send it to `public/relay_session_grant`.
     The matcher's relayer authorizes the session key and, when the
     faucet is ready for that wallet (`public/relay_info`), credits 25,000
     test USDC (`claimFaucet`). Follow it with `public/relay_status`.
   - With GIWA Sepolia ETH: `faucet` on the token, `approve`, `deposit` and
     `authorizeSession` on the clearing.
2. **Log in.** The session key signs `loginMessage(account, signer,
   timestamp)` (EIP-191), with `timestamp` in milliseconds and within 5
   minutes of the matcher's clock. `private/login` returns a bearer token for
   the HTTP private methods. (Order `expiry` and the grant's times are in
   seconds.)
3. **Quote.** Each order is an EIP-712 `Order` (`ORDER_TYPES`, domain
   `eip712Domain(clearing)`) signed by the session key and sent to
   `private/order`. Prices are whole tUSDC per 1 BTC; a lot is 0.01 BTC.
   Time in force is GTC (rests) or IOC. A resting order reserves its money
   when it is placed: a buy its premium (lots × price × 0.01), a sell that
   opens a short its collateral. An order that does not fit the spendable
   balance (`private/get_balance`, `free`) is rejected `insufficient_balance`.
4. **Update and cancel.** There is no amend. Move a price by cancelling
   (`private/cancel` with the order's nonce) and sending a new order.
   `private/cancel_all` with `instrument_name` clears one series.
5. **Watch.** The methods `public/get_order_book`, `public/get_ticker`,
   `private/get_open_orders` and `private/get_trades` give the state
   (`private/get_trades` lists the account's whole history; match on
   `order_id`). On the WebSocket at `/ws`, send `public/subscribe` with
   `{"channels": [...]}`: `orderbook.<instrument>` and `trades.<instrument>`
   for anyone. The account channels `<account>.orders`, `<account>.trades`
   and `<account>.balances` need a `private/login` sent on that same socket
   first; the HTTP token does not carry over, and the answer lists only the
   channels it accepted.

## Rules the matcher applies

- Price, then time. An incoming order trades with the best price first,
  whoever quotes it.
- **Session band.** A session-signed buy must be at or under the band's cap,
  a sell at or over its floor (`public/get_ticker`). No valid mark, no
  session order. The same check runs when a resting session order would
  trade: without a valid mark it is skipped, and outside the band it is
  cancelled (`price_band`). Re-quote from the ticker's band.
- **Limits.** 1 to 100 lots per order; 10 order attempts a second and 100
  open orders per account; per client IP 50 order attempts a second, 60 logins
  a minute and 100 WebSocket connections. Cancels and reads are not limited.
  An order over a limit is answered `rejected` / `rate_limited`; nothing is
  recorded and its nonce is not used up, so the same signed order may be sent
  again. (The team maker waits 130 ms before each order: at most 7.7 a
  second.) A login over the limit is error `-32005`. One fill carries at most 10 maker orders: an IOC gets
  one fill, and a GTC that still crosses goes on into further fills.
- **Rejected orders.** The answer always has `status: "rejected"`, the
  `reason` and the order. Malformed, badly signed and rate-limited orders are
  not in `private/get_orders`, nor are rejections beyond 30 a minute.
  `client_order_id` is a string of at most 128 characters.
- **Orders the chain refuses.** An order the contract cannot fill any more is
  closed: `onchain_cancel` (closed on chain), `onchain_mismatch` (its nonce
  carries another order there, or more of it is filled than the matcher
  knows) or `fill_failed`. Send a new order with a new nonce.
- **Self-match.** An order that would trade with the same account's own
  resting order is cancelled.
- **Collateral.** A sell that opens a short locks collateral per lot: a call
  2 × strike × 0.01, a put strike × 0.01 (tUSDC). There is no trading fee.
- **Trading stops** for new orders and matching 65 s before expiry; resting
  orders are expired at the series' `cutoff`, 60 s before expiry. An order
  also ends at its own `expiry` field.
- **Settlement.** Fills settle on GIWA Sepolia through the matcher's filler.
  A trade shows `matched`, then either `confirmed` (with its transaction) or
  `reverted` (with a reason). Only `confirmed` counts.

## Checked on a local chain, 2 December 2026

Setup: a local anvil chain with this repository's contracts and matcher, the
relayer on, and a team bot quoting 710 / 790 on `BTC-20261204-61000-C`. A
separate test wallet ran the example:

1. It joined without gas and got 25,000 tUSDC.
2. It quoted 711 / 789, then moved its bid to 712.
3. A third wallet sent an IOC buy at 790. It filled 1 lot at 789 against
   the example's ask (the better price), not the team's 790. The fill
   settled on chain.
4. The example cancelled its bid, and the book was left with the team's
   quotes only.

## Checked on the live preview, 2 December 2026

An internal integration test on demo-api.writ.fi (GIWA Sepolia), one series
and 1 lot, with throwaway wallets:

1. On `BTC-20261204-59000-P` the team maker quoted 588 / 522. The example
   joined without gas and quoted 587 / 524 (then moved its bid from 523 to
   524), so both makers' quotes were in the book at once.
2. A third wallet sent an IOC buy of 1 lot at the team's ask, 588. It filled
   at 587 against the example's ask, not the team's, and settled on chain:
   [0xc5eb…d741](https://sepolia-explorer.giwa.io/tx/0xc5ebc227f12a894fbaafae121d2d3a3dadefbdc80cfffd7d5bb65dad190bd741).
3. The example cancelled its bid and exited 0. A separate
   `private/get_open_orders` for that wallet returned no open orders.
