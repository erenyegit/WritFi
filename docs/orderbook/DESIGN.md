# Orderbook prototype: design choices and limits

Isolated BTC options orderbook on GIWA Sepolia (chain 91342), settled in test
USDC. This note lists the deliberate choices and what they do not cover. The
full specification (Turkish) is the Fable prompt the work was built from.

## Who decides what

- **Order of equal-price orders.** Writ's sequencer decides. Every book event
  is appended to the matcher's persistent log with a strictly increasing
  sequence number; price-time priority uses that sequence. The chain does not
  see or enforce queue position.
- **Fill price.** Each leg fills at the maker's limit. Only the `filler`
  address can call `fill`; one taker meets at most 10 makers atomically.
- **Races with the account owner** (withdrawal, `revokeSession`, `bumpEpoch`,
  `cancelOrders`) are decided by the chain: a fill that no longer passes
  `balance >= locked`, the session check, the epoch or the nonce state reverts
  whole. A revoke stops new matches in the matcher at once, but cannot pull
  back a fill that already reached the chain; whichever lands first wins.

## Submitter guarantees

- Before a queued fill is signed, both sides are checked again against the
  current mark, band, session, epoch, order expiry and the series cut-off.
  Legs that no longer qualify are dropped (`fill_amended`); out-of-band
  session orders are cancelled `price_band`; without a valid mark a session
  order is skipped, not cancelled.
- The signed raw transaction and its hash are written before broadcast. From
  then on only the chain decides: a lost RPC response, a timeout or a node
  error never turns a fill into `reverted`. A fill is given up as `dropped`
  only when the filler's nonce is used, no receipt exists for any of its
  hashes, the node knows none of them and the contract's own order record
  shows no fill, three times a second apart.
- If the node refuses the stored transaction for its fee, the same calldata is
  signed again with the same nonce at a higher fee (written before it is sent)
  and every hash is watched. If the filler cannot pay at all, the fill stays
  queued, first send or not, is reported as stuck (`dev/status`, `/health`),
  and is checked and signed afresh every 15 s until the owner funds the
  filler. Nothing is matched again meanwhile. A transaction the node calls
  invalid for another reason was never sent: it is signed afresh up to five
  times, then the fill is reverted `broadcast_rejected` and its taker ends
  `fill_failed`.
- When the contract refuses a fill because of one order (`OrderClosedErr`,
  `NonceBoundToOtherOrder`, `Overfill`), the order's own record on chain says
  which one: that order ends (`onchain_cancel`, or `onchain_mismatch` when the
  chain holds another order under its nonce or counts more filled lots than
  the matcher) and the other side stays. If the record does not show which,
  the taker ends `fill_failed`, so the pair cannot match and fail in a loop.
- A GTC that still crosses after a full fill (ten makers) keeps matching in a
  further fill; a book left crossed (a dropped leg, a revert, a crash during
  matching) is matched again every second once both sides can trade.
- Reserve checks after a withdrawal wait while a fill of that account is
  unresolved (the chain balance may already include it) and run when it is;
  a check that fails in that follow-up is retried every second until it runs.
  Only orders that hold cash are cancelled.
- A confirmed fill credits what the receipt's `Trade` events say, per maker
  order; planned lots that did not trade (a clipped reduce-only taker) return.
- On restart, every fill still `matched` is reconciled from its stored
  submissions (rebroadcasting the same bytes when needed) before anything new
  is sent. An IOC never stays open: its rest is cancelled by the log entry that
  ends its last pending fill, and an IOC accepted just before a crash is
  closed when the book is rebuilt.
- An unsigned fill that cannot be checked or simulated for a sustained period
  (a node error that does not clear) is given up locally so it cannot block
  the queue; nothing was signed, so nothing can land.

## Keys and trust

- **`filler` compromised.** It can fill signed orders that are still valid on
  chain, including orders cancelled only off-chain. It cannot mint, withdraw,
  list series or change anything else. Users close orders for good with
  "Cancel on-chain" (`cancelOrders`) or "Cancel all on-chain" (`bumpEpoch`).
- **Session keys** are generated and kept in the browser (IndexedDB). They
  sign orders and the API login only; withdrawals, key management and on-chain
  cancels need the account's own key (or, for the sponsored path, its own
  EIP-712 signature).
- **Main-key orders are outside the session band.** It is a deliberate
  exception: the band protects against a stolen session key. The terminal
  offers main-key signing only for the manual exit.

## Session price band and its residual risk

- Sell floor `max(1, ceil(0.5 M))`; buy cap
  `floor(min(2 M, M + max(0.5 M, 0.005 I)))`; checked at acceptance and at the
  actual fill price, for both session sides and for maker quotes.
- Within the band a stolen session key can still trade at a loss of at most
  `(M − floor) × BTC` or `(cap − M) × BTC` per fill against the mark. Lot and
  rate limits and the session lifetime bound the total; they do not remove it.
- The mark is a model estimate (Black-Scholes, r = 0) from the index and the
  implied vol. Index and IV have separate source times and thresholds (10 s,
  5 min). A model IV never makes a mark valid. Before the first Deribit expiry
  the IV of the nearest valid Deribit expiry at the same strike is used
  (`deribit_front`), a convention labelled as such.
- **Manual exit.** When the mark is invalid or a normal Close finds nothing
  inside the band, the terminal offers one reduce-only IOC signed by the main
  wallet, 60 s lifetime, at a price the user sets. It lists only counter
  orders that pass their own rules, stops at the user's own order
  (self-match), and does not create liquidity.

## Oracle

- Settlement reads a new `PythAccumulatorAdapter` instance: the unique first
  tick in `[T, T + 60 s]` whose previous publish time is before T, confidence
  at most 1%. Normal and fallback (`F = T + 5 min`) paths use the same data
  source and the same pinned guardian keys: one failure mode can affect both.
- **Key rotation.** If Pyth's router/guardian keys change, the pinned adapter
  stops verifying. Open series then fall to the fallback or, after
  `D = T + 7 days`, to cancellation (collateral released, long payoff 0, no
  mint). A new adapter instance is needed for new series.
- Being able to submit proofs until D does not mean the provider keeps them
  for seven days; accepted proofs are archived with feed id, anchor, publish
  time and hash.

## API logins and network

- A login lasts at most 24 h (`LOGIN_TTL_S`) and never outlives the session
  key that signed it: once the key is revoked (on chain or off chain) or
  expires, its tokens are refused and its private WebSocket feeds stop.
  Tokens live in the matcher's memory, so a restart drops them. Clients log in again with the same session key, with no wallet
  prompt: the maker and the terminal do this on their own when a call comes
  back "login required", and repeat the call (the login is checked before
  anything else, so the refused call did nothing).
- The matcher listens on `127.0.0.1` unless `HOST` says otherwise (a
  container needs `0.0.0.0`). The `dev/*` test hooks answer only on a local
  chain and only to loopback peers. Request bodies and WebSocket frames are
  capped at 64 KB; a malformed frame or an aborted request ends that
  connection, not the process.

- Limits, all in memory: 10 order attempts a second per account and 50 per
  client IP, 60 logins and 120 relay requests a minute per IP (revokes have
  their own count of 120, so nothing else can use them up), 100 WebSocket
  connections per IP, 500 channels per socket. They are taken before a
  signature is recovered or the chain is read. A socket that answers no ping
  for 30 to 60 s, or leaves more than 4 MB unread, is ended. The IP is the one
  the relayer limits use (`RELAY_TRUSTED_PROXIES`, IPv6 per /64).
- An account's state leaves memory after 30 idle minutes, unless it has an
  open order, a fill without a result, a position or a logged-in socket. It is
  read from the chain again when the account comes back.

## Operations

- A refused order costs no row in the log unless its signature is good, the
  account has something on the clearing contract or an order on record, and
  fewer than 30 rejections of it were recorded in the last minute. Every other
  refusal (malformed, badly signed, over a rate limit) is answered in the same
  form but not written, not logged, not in `private/get_orders`, and does not
  use up its nonce. Older logs that hold such rejections replay unchanged.
- The indexer reads the last 10 blocks (`INDEXER_OVERLAP_BLOCKS`) again with
  every new range: an RPC backend that is behind answers `eth_getLogs` without
  the newest events and without an error. A log is applied once per process,
  and every handler may safely run again after a restart. Once a minute the
  contract's series count is compared with the known series, and one whose
  event was missed is added.
- `/health` answers HTTP 200 whenever the matcher runs. `ok` is false while
  something in `down` does not work: `feeds` (no index for 60 s, or the IV is
  older than 300 s), `indexer` (no successful read for 120 s), `keeper`
  (nothing done for 300 s, or a series still open 900 s after its expiry). A
  retry, a backoff or a catch-up is not down.
- Every log entry (order accepted, rejected or closed, fill matched, amended,
  confirmed or reverted, key revoked) is also written to stdout as one
  `[event]` JSON line with ids, sizes, prices, reasons and transaction
  hashes, never signatures (`LOG_EVENTS=0` turns it off). This is the
  time-ordered service record for off-chain cancels.
- Errors shown by `/health` (feed, keeper, stuck fills) are one short line
  with every URL cut to its origin, since an RPC provider key can sit in a
  URL path. A feed error clears when that feed next succeeds. A keeper error
  stays until its step succeeds or the series is finalized (`keeper.errors`
  has one per series and step), and a call the contract refuses is one too.
  Trouble with one series does not hold up the others.

## Book feed

- Every `orderbook.<instrument>` message is a full snapshot with a
  `publish_id` that rises by one per change. A client that sees a gap reads a
  fresh snapshot (`public/get_order_book`) instead of trusting its copy; the
  terminal does this.

## Differences from Derive worth knowing

- Writ's own EIP-712 `Order` (with `tif` and `reduceOnly` inside the
  signature); an unmodified Derive client cannot sign it. The API is
  Derive-shaped, not Derive-compatible.
- Pure price-time priority (Derive options use a pro-rata component).
- Reduce-only FOK that cannot be filled whole reverts; Derive clips it.

## Testnet-only constructs

- Test USDC with three supply sources (genesis, faucet, deficit mint); the
  owner cannot mint. Faucet 25,000 per beneficiary per 24 h, shared between
  the direct and the sponsored path.
- Test deficit vault and capped deficit mint per series; subsidies are not
  P&L, volume or WP.
- Listing floor (product change): no call below half the index at listing. It
  limits the initial easy exploit; it does not prevent a deficit.
- Local runs can use labelled stand-ins (`coinbase_spot` index,
  `local_fixture` IV, mock oracle via `MOCK_ORACLE=1` and `PROOF_SOURCE=mock`)
  and `dev/*` RPC hooks. All of them refuse a non-local chain.
- The sponsored (zero-ETH) contract path (`authorizeSessionBySig`,
  `revokeBySig`, `faucetFor`): the matcher's relayer (`matcher/src/relayer.ts`)
  submits these calls from two keys of its own, one for joins and one for
  revokes, and has no role on chain. P8 on the preview is still open.
