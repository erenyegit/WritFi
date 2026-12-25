# Earn incident, 4 December 2026: the Friday fixing settled 90 minutes late

All times UTC. Counts come from the writ.fi app container's log (`[keeper]`
lines, one per failed keeper run), the chain, and the `earn-settlement-alert`
messages. A successful keeper run leaves no log line, so a run is counted as
failed only where its error is in the log.

## Summary

The 08:00 weekly fixing had 226 Earn positions (115 wallets, 210 puts and 16
calls). The keeper settled none of them. Every keeper run from 08:02:04 to
10:48:05, 85 runs with none succeeding in between, stopped at its first chain
read: the public GIWA Flashblocks RPC (`sepolia-rpc-flashblocks.giwa.io`, the
desk's default `RPC_URL`) answered JSON-RPC `-32016 over rate limit`. viem does
not retry that code, and the keeper had no second endpoint.

At 09:30:56, 90.9 minutes after the fixing, an Earn user who had 2 positions
in the fixing settled all 226 in one `settleMany` (block 43031540). One call
for a whole expiry is what the Portfolio page's "Settle expiry" button sends;
whether that button was used is not known. Settlement is permissionless and pays at Pyth's price, so
nobody was paid a different amount; they were paid 90 minutes late.

## Timeline

| Time | What happened |
|---|---|
| 08:00:00 | Fixing. 226 positions open. |
| 08:02:04 | First failed keeper run of the episode: `eth_call nextPositionId()` → `-32016 over rate limit`. |
| 08:05:04 | The daily keeper task fails the same way. |
| 08:10 | First late-settlement alert: "226 … still unsettled 10 min after expiry … last keeper error: RPC Request failed." Repeated at 08:25, 08:40, 08:55, 09:10 and 09:25. |
| 08:02–09:30 | 46 keeper runs fail while the fixing is still open (every 2-minute run and the daily one). |
| 09:30:56 | An Earn user settles all 226 positions in one transaction. |
| 09:33 | Alert report: all 226 settled, the last one 90 min after expiry; by the keeper 0, by their writer 2, by another wallet 224. |
| 09:32–10:48:05 | The keeper keeps failing (nothing is due any more); the beta gate's chain reads fail the same way. |
| 11:02:08 | First keeper settlement after the episode (a short test expiry). |

From 08:02:04 to 10:48:05: 85 failed runs, one at every even minute plus the
daily 08:05 run, and no successful run between them. All 576 `Details:` lines
in the log for the day read `over rate limit`. The same error also appears
earlier, without a fixing waiting: 3 December 22:30:04, and 4 December
03:28:04, 06:40:06, 06:48:04 and 07:42:05.

## Settlement price

Read from the signed Pyth update in the settlement transaction's calldata (one
update, accumulator format `PNAU`, BTC/USD feed `0xe62df6c8…5b43`):

- price $50,535.21039972, confidence ±$53.44, exponent −8
- publish time 08:00:00, previous publish time 07:59:59 (so it is the first
  tick at or after the fixing, as the adapter requires)
- all 226 `OptionSettled` events carry `settlementPrice` 5053521039972 (1e8),
  none via the owner's fallback

Independent of Pyth, the 08:00 one-minute opens: Coinbase BTC-USD $50,508.39
(−0.05%), Kraken XBT/USD $50,542.90 (+0.02%). Pyth's own Hermes and Benchmarks
history were not queried: both need an API key.

Keeper settlements after the episode:
[11:02:08](https://sepolia-explorer.giwa.io/tx/0x85562bb3f4a2bfb7ac33391c8101e53bcf9fe3388b1c3a095640e7b31bedcad7),
[11:46:08](https://sepolia-explorer.giwa.io/tx/0x217489260cabcdea3d1aa5a00d87dfa379c37dfff075f63820da1a96bc6425af),
[12:32:08](https://sepolia-explorer.giwa.io/tx/0x3f9e97b05ec1066a546d9784a8506ec9b8c649e736c003b7af53644d975f4980).

## Fix

- The keeper reads and sends through `RPC_URL` and then `RPC_FALLBACK_URL`
  (by default GIWA's standard `https://sepolia-rpc.giwa.io` after a GIWA
  `RPC_URL`), using viem's fallback transport (`web/lib/desk/rpcFallback.ts`).
  A real revert is not retried and not sent to the fallback.
- A settle transaction is signed once and its hash is known before it is sent
  (`sendSigned`). If the first endpoint takes it and the answer is lost, the
  fallback sends the same bytes; the "nonce too low" or "already known" that
  follows is checked against that hash instead of being reported as a failure.
- Errors in `/api/health`, the alert and the cron response carry the
  endpoint's reason: `RPC Request failed. (over rate limit)` instead of
  `RPC Request failed.`, with any URL left out.

The fix shipped in [PR #27](https://github.com/erenyegit/WritFi/pull/27).

## Checked after the deploy

The same day, two short test positions were left to the keeper; neither was
settled by hand.

| Position | Fixing | Settled by the keeper | Pyth price | Result |
|---|---|---|---|---|
| #955, call, 0.001 BTC at $51,900 | 15:00 UTC | [15:02:07](https://sepolia-explorer.giwa.io/tx/0xb7bbb323a56832dc0670c2f7da753902849c45fc30cd927393f6a2e8092ac8b9) (block 43051411), 2.1 min after | $51,412.94 | below the strike: not assigned, the BTC returned |
| #980, put, 0.001 BTC at $51,000 | 16:45 UTC | [16:46:08](https://sepolia-explorer.giwa.io/tx/0x99b97c58361b204caf544aa9256b8a7d16552c6ef3e00cf8857693afaf83c7ff) (block 43057652), 1.1 min after | $50,575.42 | below the strike: assigned, 51 USDC bought 0.001 BTC |

Both transactions were sent by the keeper (`0xFCCF…A788`) at Pyth's price, not
the owner's fallback price, and `/api/health` showed the keeper's run with no
error. The put check waited until the maker's free BTC was above the
`BETA_FLOOR_BTC` floor again: before that, every put quote was refused for
capacity.

These checks show the deployed keeper's normal path. They do not show the
switch to the fallback endpoint: the keeper does not record which endpoint
answered, and nothing points to the primary refusing at those times. That
switch, and the new error text in a live alert, have so far been seen only in
local tests and a local production build.

## Not known

- Whether GIWA's standard endpoint was rate-limited that morning too. If both
  endpoints share one limit for the server, the fallback does not help; a
  keyed RPC provider in `RPC_URL` or `RPC_FALLBACK_URL` would.
- What used up the server's quota. Successful requests are not logged.
- The beta gate, the quote path and `/api/health`'s other checks still read
  from `RPC_URL` alone.
