# Deploying the orderbook preview (GIWA Sepolia)

The owner runs every step below. Nothing in this repo deploys, funds keys or
changes Coolify by itself.

The preview shares nothing with the existing Writ desk. Its keys, contracts
(including a new adapter instance), Coolify apps and database volume are all
its own. The desk's `web/`, root `Dockerfile`, environment, contracts and
database stay as they are.

Secrets live in a file outside the repo (for example `~/writ-preview.env`,
`chmod 600`). Load it with `set -a; . ~/writ-preview.env; set +a`. Never put a
key in a command line, a commit, a chat or a log; both check scripts below
print addresses only.

## Runbook, in order

### 0. Get the code to the server

Coolify builds from GitHub. The code is on branch `orderbook-v1` of the
private repository (`erenyegit/WritFi`). The desk's app keeps building from
its own branch, so nothing reaches it. Steps 1 and 2 below describe how the
branch was made; they are needed again only for later changes.

1. Commit only the orderbook files on `orderbook-v1`:
   - `contracts/src/orderbook/`, `contracts/test/orderbook/` and
     `contracts/script/DeployOrderbook.s.sol`;
   - `matcher/`, `maker/`, `trader/` and `docs/orderbook/`;
   - `pnpm-workspace.yaml` and `pnpm-lock.yaml`.

   Leave out the `web/` changes and `web/components/motion/Grain.tsx` (desk
   and grain work), and `reports/`. Check `git diff --cached --stat` before
   committing.
2. Push with the branch named explicitly:
   `git push -u origin orderbook-v1`. The local branch tracks `origin/main`,
   so a bare `git push` could aim at `main`.
3. In Coolify, point the three new apps at `orderbook-v1`. Make sure the
   desk's app is not set to that branch.

Facts behind this path:
- The lockfile change only adds entries.
- The desk's Docker install (`pnpm install --frozen-lockfile` with only
  `web/package.json` in the image) was rehearsed with these workspace and
  lockfile files and succeeds. The orderbook folders are skipped because
  they are not in that image. Nothing changes for the desk until this branch
  is merged.

### 1. Create new keys

Use one new key per role and never reuse a desk key. Generate them in your
own terminal, for example with `cast wallet new`.

| Role | Env var | Pays gas for | Notes |
| --- | --- | --- | --- |
| Deployer / owner | `ORDERBOOK_DEPLOYER_PRIVATE_KEY` (deploy), `OWNER_PRIVATE_KEY` (series) | the deploy, series listings, maker inventory transfer | Lists series and funds the vault. It cannot mint or change an open series. It is also the treasury (5,000,000 tUSDC genesis) unless `ORDERBOOK_TREASURY` is set. |
| Filler | `FILLER_PRIVATE_KEY` (matcher); its address as `ORDERBOOK_FILLER_ADDRESS` (deploy) | every fill | The only address allowed to call `fill`. |
| Keeper | `KEEPER_PRIVATE_KEY` (matcher) | settlement calls | No role on chain; settlement calls are permissionless. |
| Team maker | `MAKER_PRIVATE_KEY` (maker) | approve, deposit, session key renewals | Its tUSDC comes from the treasury in step 6. |
| Relayer, join | `RELAYER_JOIN_PRIVATE_KEY` (matcher) | sponsored joins and session renewals (`authorizeSessionBySig`, with the 25,000 tUSDC faucet credit on a first join) | No role on chain: the user's signature is the authority, and the relayer's address enters no record. |
| Relayer, revoke | `RELAYER_REVOKE_PRIVATE_KEY` (matcher) | sponsored emergency revokes (`revokeBySig`) only | Its own nonce sequence, so a pending join never holds up a revoke. |

The two relayer keys are needed together (the matcher refuses to start with
only one), must be two different keys, and must differ from the filler and
keeper keys. Do not rotate a relayer key while `/health` shows a relayer
queue or a request `in_flight`: a transaction signed by the old key is then
only followed and sent again as it is (the new key cannot replace it), and
its request waits until it lands or its deadline (at most 1 h) has passed.

### 2. Fund the keys with GIWA Sepolia ETH

- **Deployer:** what the step 4 dry run reports, plus a margin for the
  listings in step 7.
- **Filler and keeper:** the preflight fails below 0.001 ETH. The health check
  (step 9) fails below 0.001 ETH and warns below 0.002 ETH. Fund at least
  0.002 ETH each, and more for long test runs.

Costs measured on GIWA Sepolia on 30 Nov 2026 (gas about 0.001 gwei, L1 data
fee included as an upper bound):
- a fill: about 0.000008 ETH;
- a settlement record: about 0.000005 ETH;
- the contract deploy: about 0.00024 ETH.

So 0.001 ETH is about 120 fills.
- **Maker:** a little, for a handful of transactions.
- **Relayer join and revoke:** about 0.005 ETH each. The health check
  (step 9) fails below 0.001 ETH and warns below 0.002 ETH on either key. The
  matcher also stops sponsoring for the rest of the UTC day once it has spent
  `RELAY_DAILY_GAS_BUDGET_ETH` (default 0.01 ETH, both keys together). That
  cap is a guard against abuse, not a funding target: watch the `relayer gas`
  line and top a key up when it warns. A sponsored join has not been measured
  on GIWA yet; after the first P8 run, `relayer.budget.used_eth` in `/health`
  shows what it cost.

### 3. Preflight from the server, before any deploy

This checks from the server itself that Pyth (index), Hermes (settlement
proofs, including 7 days back) and Deribit (IV) answer with the key, that
the marks come out valid, and that the clock is right.

In Coolify, create the matcher app (section "Services" below: Dockerfile build
pack, `matcher/Dockerfile`). Give it these runtime env values:
- `PREFLIGHT=1`: the container then runs the preflight once instead of the
  matcher, and waits 10 minutes so the log can be read;
- `RPC_URL`, `PYTH_API_KEY`, `FILLER_PRIVATE_KEY`, `KEEPER_PRIVATE_KEY`;
- `HERMES_URL` and `DERIBIT_URL`, only if they are not the defaults.

Deploy it and read the container log. Any other shell on that server with Node ≥ 22.18
and a checkout of the branch works too.

Use Writ's existing Pyth access as `PYTH_API_KEY`. The three `hermes` lines
are then the O2 measurement: can a signed proof from 1 h, 24 h and 7 days ago
be fetched from this server with that key?

Every check is either **required** or **informational**:
- A required check must be PASS; anything else is shown as FAIL.
- Informational lines carry "(informational)": the owner, deployer and maker
  keys (not needed on the matcher server), the Deribit/Pyth index comparison,
  and the adapter before step 5.

The last lines sum it up, for example `Required: 12 of 12 passed.`, then the
informational lines that were not PASS, then the result:
- `Result: required checks passed (exit 0)` only when every required check
  passed;
- otherwise `Result: NOT READY (exit 1)`, listing what was not met.

A required check that could not run (because an earlier one failed) counts as
not met. The required lines:

| Line | Must show |
| --- | --- |
| `runtime` | Node 22.18 or later |
| `rpc` | chain 91342 |
| `key filler`, `key keeper` | the expected addresses and their ETH; no "same address" warning |
| `pyth index` | a BTC/USD price published at most 10 s ago |
| `hermes 1 h ago`, `24 h ago`, `7 d ago` | a tick 0–60 s after each anchor |
| `deribit iv` | expiries with a usable smile |
| `mark weekly`, `mark short` | `status ok` (the short one with `deribit_front`, or `deribit_interpolated` when today's 08:00 UTC expiry is less than 45 min away) |
| `clock` | PASS (server clock within 15 s of the chain and 3 s of Deribit) |

Here `adapter` is SKIP (informational), because the contracts do not exist
yet. Stop unless the result line says `required checks passed`. Without Pyth and Deribit from this server the preview has no
valid mark, and without Hermes nothing settles.

### 4. Deploy the contracts: new token, new adapter, clearing

From `contracts/`, with these in the environment:
- `ORDERBOOK_DEPLOYER_PRIVATE_KEY`;
- `ORDERBOOK_FILLER_ADDRESS`;
- `ORDERBOOK_VAULT_FUNDING` (whole tUSDC, for example `100000`).

Every name starts with `ORDERBOOK_` on purpose. Forge also loads
`contracts/.env`, which holds the desk's own deploy settings, and none of them
may leak into this deploy. Leave `ORDERBOOK_REUSE_ADAPTER` unset, so a new
adapter instance is deployed.

```bash
forge script script/DeployOrderbook.s.sol --rpc-url giwa_sepolia
```

That is the dry run. It prints, first:
- `deployer (owner)`, `filler` and `treasury`: they must be your step 1
  addresses;
- `adapter new instance`;
- the vault funding;
- the gas estimate (about 8.7 M gas).

The script refuses any chain other than 91342, and a filler equal to the
deployer. When everything matches, run the same command with `--broadcast`
added.

```bash
forge script script/DeployOrderbook.s.sol --rpc-url giwa_sepolia --broadcast
```

Write down `ORDERBOOK_TOKEN`, `ORDERBOOK_CLEARING`, `ORDERBOOK_ADAPTER` and
`ORDERBOOK_DEPLOY_BLOCK`. Explorer source verification (`forge
verify-contract`) is optional.

### 5. Preflight again, with the new adapter

Add `ORDERBOOK_ADAPTER=<address from step 4>` to the temporary matcher app and
deploy it again. `adapter` is now a required check: it must be PASS with
`verified <price>` for each of the three anchors, and the result line must say
`required checks passed`. That proves the new adapter instance accepts the
proofs the keeper will fetch.

### 6. Maker inventory

Move tUSDC (6 decimals) from the treasury to the maker, for example
1,000,000, with a plain transfer of `1000000000000` base units on
`ORDERBOOK_TOKEN`. The maker deposits 500,000 of it by itself.

### 7. List series

Run this from any machine, with `OWNER_PRIVATE_KEY`, `RPC_URL`,
`CLEARING_ADDRESS=<ORDERBOOK_CLEARING>` and `PYTH_API_KEY` in the environment.
The script is a dry run by default; check its plan first.

```bash
node matcher/scripts/list-series.ts --weekly --short 45
```

Then send the listings by running it again with `--broadcast`:

```bash
node matcher/scripts/list-series.ts --weekly --short 45 --broadcast
```

The script applies the listing floor (no call below half the index), skips
any series already on chain, plans a repeated strike or expiry once, and
refuses an `--index`, `--offsets` or `--short` that is not a usable number. Short series expire 45 minutes after listing, so
for a later session list only `--short 45`, right before the session.

`--weekly` is the next Friday 08:00 UTC. To list next week's weekly days
ahead, before the current one expires, name its Friday with `--weekly-on`
(a date that is not a Friday, or a fixing less than an hour away, is
refused). Pin the index with `--index`: take the value the first dry run
prints (`index … (pyth)`) and pass the same number to the dry run and to the
broadcast, so both list the same strikes even if BTC moves in between.

```bash
node matcher/scripts/list-series.ts --weekly-on 2026-12-11 --index <index>
node matcher/scripts/list-series.ts --weekly-on 2026-12-11 --index <index> --broadcast
```

For P1, list a second short series (for example `--short 50`), and put the id
of its at-the-money strike in the maker's `MAKER_P1_SERIES`. The script prints
the ids. Then restart the maker: it cancels its normal quotes on that series
and places the P1 pair.

### 8. Start the three services

Remove `PREFLIGHT` from the matcher app (the container then runs the matcher)
and add its remaining env from "Services" below. Then start the apps in this
order:
1. matcher (wait for `GET /health`);
2. maker;
3. trader.

### 9. Health check

Run this from any machine. It needs no key and is read-only.

```bash
MATCHER_URL=https://<matcher domain> TRADER_URL=https://<trader domain> node matcher/scripts/health.ts
```

Give both URLs. Every check is required: the run ends with `All 13 checks
PASS. Result: healthy (exit 0)` only when every line is PASS. A WARN, a SKIP
(for example no `TRADER_URL`) or a check that could not run gives `Result:
NOT HEALTHY (exit 1)` with the list of what was not met.

| Line | Checks |
| --- | --- |
| `health` | the matcher is not on a local chain and reports `ok`; otherwise the line names what is `down` (feeds, indexer, keeper) |
| `feeds` | Pyth index at most 10 s old; IV fetched within 2 min |
| `submitter` | nothing recovering or stuck, and no fill without a result for more than 5 minutes. `insufficient funds` here: send ETH to the filler; the fill goes out within 15 s, no restart needed |
| `keeper` | Hermes proofs, no error; FAIL when a series is not finalized 10 minutes after its expiry, WARN when settling its holders takes more than 30 minutes |
| `series` | open series with a valid Pyth/Deribit mark; FAIL when an expired one is still open after 10 minutes |
| `book` | the maker quotes both sides, and that depth is labelled as the team maker's (`TEAM_MAKER_ADDRESS`) |
| `websocket` | a snapshot through the proxy on `/ws` |
| `dev hooks` | refused |
| `chain` | clearing has code; the indexer keeps up |
| `filler gas`, `keeper gas` | ETH balances |
| `relayer gas` | the relayer is on, both of its keys hold ETH, and both queues move: PASS at 0.002 ETH or more on each, WARN below or while `recovering` or with a relayer `last_error`, FAIL below 0.001, with the relayer off, or when one key has had the same request in flight for more than 5 minutes. The line also shows each non-empty queue with the age of its oldest request, and today's sponsored gas use. |
| `trader` | the bundle was built for this matcher URL |

To check the relayer by itself, ask the matcher (read-only, no key):

```bash
curl -s https://<matcher domain> -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"public/relay_info","params":{}}'
```

It must say `"enabled":true`, with `join_sender` and `revoke_sender` equal to
the addresses of the two relayer keys and `"budget":{"join_ok":true,"revoke_ok":true}`.
`GET /health` has the same in its `relayer` object, plus both balances, the
two queues, the request in flight on each key and for how long
(`in_flight_age_s`), the age of the oldest unfinished request on each key
(`oldest_queued_age_s`), `recovering` (unfinished requests found at start)
and `last_error`.

### 10. P1–P7 with MetaMask

Run them as in `reports/Writ_Trader_Testnet_Fable_Guncel.md`. Before each
session, take a snapshot of the test wallets and write the expected values
down; afterwards, produce the report. Both commands are read-only and need no
key.

```bash
RPC_URL=… CLEARING_ADDRESS=… TOKEN_ADDRESS=… ACCOUNTS=alice=0x…,bob=0x… node matcher/scripts/evidence.ts snapshot before.json
```

```bash
RPC_URL=… CLEARING_ADDRESS=… TOKEN_ADDRESS=… ACCOUNTS=alice=0x…,bob=0x… node matcher/scripts/evidence.ts report before.json --expect expected.json --md report.md
```

`expected.json` gives every account in `ACCOUNTS` both values:
- `free`: clearing balance minus locked, in tUSDC as a string with at most 6
  decimals, for example `"24983.000000"`;
- `positions`: the complete set of non-zero positions, as series id to lots
  (long positive). Use `{}` for flat. A position the file does not list must
  be 0.

The report:
- reads all state at one block per run;
- refuses a snapshot taken for another chain, clearing, token or account
  list;
- compares amounts exactly in token units (6 decimals, no rounding or
  tolerance).

It lists, since the snapshot:
- each account's balance changes against `expected.json`;
- every trade, deposit, withdrawal, on-chain cancel, session and epoch event,
  with its explorer link;
- each settlement: kind, price, minutes after T, the keeper's transaction and
  the per-account settlement. With `PYTH_API_KEY` set, it also checks that
  the price equals Hermes' first tick at the anchor (T, or T + 5 min for a
  fallback).

For P3 and P7 (settlement), run the report with `PYTH_API_KEY`: without it,
the settlement lines say `Hermes check not requested`, and the price is not
verified. Take the snapshot before the series expires. If a series was
finalized before the snapshot, its price is outside the report; with the key
set, that is NOT VERIFIED.

It ends with a verdict:
- `VERIFIED` (exit 0) only when expectations were given, every one matched,
  and every requested Hermes check succeeded.
- Otherwise `NOT VERIFIED` (exit 1), with the list of what did not match or
  could not be checked. That covers:
  - an account without expectations, or an unknown account or field;
  - a missing `free` or `positions`;
  - an amount with more than 6 decimals;
  - no `--expect`;
  - a failed or disagreeing Hermes check.

With `--md`, the file is first overwritten with a NOT VERIFIED placeholder, so
a failed run never leaves an earlier VERIFIED report behind.

Count a P-test as passed only on `VERIFIED`.

The off-chain cancel evidence is the matcher's log: one `[event]` JSON line
per order step (`order_accepted`, `order_closed` with its reason, and
`fill_matched` / `fill_confirmed` with the transaction), time-ordered,
without signatures.

#### First demo: P1 with MetaMask (no expiry wait)

Do this on a short series listed for P1, with `MAKER_P1_SERIES` set (step 7).
1. Take a snapshot of the test wallet.
2. Record the screen without a cut. In the run, buy 3 lots GTC at or above
   the maker's 1-lot ask: 1 lot fills and 2 rest. Then cancel the 2 lots,
   and close the 1 lot before expiry with Close.
3. Run the report. Its Trades table carries the two explorer links (buy and
   close). The cancel is in the matcher log as `order_closed` with reason
   `user`.

#### Settlement on one short series: T and T + 5 min with real proofs

1. Before T, take a snapshot of the accounts that hold the series.
2. At T, the keeper fetches the Hermes proof itself and records the normal
   price on chain. The series is final at once, and the keeper settles the
   accounts.
3. After T + 5 min (allow a minute), run the preflight on the server with
   `ORDERBOOK_ADAPTER` and the series' two anchors:

   ```bash
   node matcher/scripts/preflight.ts --anchors <T>,<T+300>
   ```

   `T` is printed by `list-series.ts` (`T=…`). Both anchors must show
   `verified <price>` on the `adapter` line: that is the real proof at T and
   at exactly 5 minutes after, for the same series, checked by its adapter.
4. Run the report with `PYTH_API_KEY` and `KEEPER_ADDRESS` (the keeper
   address from `/health`). It must say VERIFIED:
   - the normal price equals Hermes' first tick at T;
   - the recording and the settlement transactions were sent by the keeper;
   - each account's free balance includes its settled amount
     (`expected.json`).

#### P8: zero-ETH join (before any outside invitation)

The relayer is built and passes S21 and S23 locally; P8 on the preview is
still open. No outside invitation until it passes.
1. The health check (step 9) is healthy, including `relayer gas`.
2. Use a brand-new wallet that has never held GIWA Sepolia ETH. Take a
   snapshot of it.
3. Record the screen without a cut. Join with one signature: the clearing
   balance becomes 25,000 tUSDC and a session key is registered. Then run
   P1's order, partial fill, cancel and Close with no ETH in the wallet.
4. Sign a revoke from the same wallet. Its orders are cancelled at once
   (`order_closed` with reason `session_revoked` in the log), and the
   revoke transaction lands from the revoke key.
5. Run the report. Keep the relayer's transaction links (`relay_confirmed`
   lines in the matcher log carry them, and `public/relay_status` returns
   them by request id) and the wallet's ETH balance, which must still be 0.

The relayer writes one `[event]` line per step (`relay_accepted`,
`relay_signed`, `relay_broadcast`, `relay_confirmed`, and
`relay_offchain_revoke` for a revoke), without signatures or keys.

To stop the preview, stop the three apps. The contracts are testnet-only and
stay; nothing on the desk changes.

## Services (Coolify)

All three apps build from the **repository root** (base directory `/`). The
maker and the trader import `matcher/shared/`, so a build from `maker/` or
`trader/` alone cannot start. Do not use the root `Dockerfile`; it builds the
existing desk.

Commit the three folders, `docs/orderbook/`, `pnpm-workspace.yaml` and
`pnpm-lock.yaml` together; without the lockfile changes `--frozen-lockfile`
fails. The lockfile change only adds the three packages' entries: no existing
line changes, so the desk's resolved dependencies stay the same.

Each app has its own Dockerfile. In Coolify:
- build pack **Dockerfile**;
- base directory `/`;
- Dockerfile location as in the table below.

The images use Node 24 and pnpm 11.0.9 (the lockfile's version). The matcher
and maker run TypeScript through Node's type stripping, with no build step.

Do not use Nixpacks. It installs Node 22.11, while pnpm 11 needs 22.13 and the
matcher needs 22.18; the first preview build failed on exactly that.

The root `.dockerignore` (the desk's) applies. It drops `contracts/`, `docs/`,
`.env*` and `node_modules`; none of them is needed at runtime. All three
images were rehearsed without Docker: the same files in a clean folder, the
same frozen install, then the entry command and the terminal build.

| App | Dockerfile location | Port | Runs |
| --- | --- | --- | --- |
| Matcher | `/matcher/Dockerfile` | 8790 | `node matcher/src/main.ts` (with `PREFLIGHT=1`: the preflight once, then 10 min of waiting) |
| Maker | `/maker/Dockerfile` | none | `node maker/src/maker.ts` |
| Trader | `/trader/Dockerfile` | 3100 | `next start` |

Health checks, if enabled:
- matcher: `GET /health` on 8790;
- trader: `GET /` on 3100;
- maker: off, because it serves nothing.

Auto deploy can stay off ("Manual deployments only").

### Matcher

It needs a public HTTPS domain and one persistent volume for `DATA_DIR`.

| Env | Value |
| --- | --- |
| `RPC_URL` | GIWA Sepolia RPC |
| `CLEARING_ADDRESS`, `TOKEN_ADDRESS`, `DEPLOY_BLOCK` | `ORDERBOOK_CLEARING`, `ORDERBOOK_TOKEN`, `ORDERBOOK_DEPLOY_BLOCK` from step 4 |
| `FILLER_PRIVATE_KEY`, `KEEPER_PRIVATE_KEY` | secrets |
| `PYTH_API_KEY` | secret; index and settlement proofs |
| `HERMES_URL`, `DERIBIT_URL` | optional |
| `INDEX_SOURCE=pyth`, `IV_SOURCE=deribit`, `PROOF_SOURCE=hermes` | required outside a local chain |
| `PORT`, `DATA_DIR` | for example `8790`, `/data/matcher` |
| `HOST` | `0.0.0.0` (the default `127.0.0.1` cannot be reached from the proxy or the maker container) |
| `LOGIN_TTL_S` | optional; API login lifetime, default `86400` (5–86400) |
| `MATCHER_ORDERS_PER_IP_S`, `MATCHER_LOGINS_PER_IP_MIN`, `MATCHER_RELAY_PER_IP_MIN`, `MATCHER_SOCKETS_PER_IP` | optional; limits per client IP: `50` order attempts a second, `60` logins a minute, `120` relay requests a minute (revokes counted apart), `100` open WebSocket connections. `0` turns one off. The IP is found as for the relayer (`RELAY_TRUSTED_PROXIES` below): behind a CDN or a second proxy all users share one address, so raise these or turn them off there. |
| `MATCHER_FUNDS_RETRY_MS` | optional, default `15000`: how often a fill that waits for the filler's ETH is tried again |
| `MATCHER_DROP_CHECK_MS`, `MATCHER_MAX_UNSIGNED_ATTEMPTS`, `MATCHER_RELAY_MAX_WAITERS` | leave unset; for tests. Defaults: `30000` ms before a missing transaction is checked for being dropped, `60` tries of a fill or relayed request that cannot be signed, `50` relay requests waiting to be checked |
| `DEPLOYMENT_FILE` | leave unset; the local stack's deployment file, whose values are used for what the env does not set |
| `INDEXER_OVERLAP_BLOCKS` | optional, default `10` (0–1000): blocks below the cursor that every read covers again, for RPC backends that are behind. The overlap and the range together stay within 10,000 blocks. |
| `INDEXER_INTERVAL_MS`, `INDEXER_CATCHUP_INTERVAL_MS`, `INDEXER_RANGE_BLOCKS` | optional; how fast the indexer reads: every `500` ms at the head, every `2000` ms while catching up after a restart, `2000` blocks per `eth_getLogs` (at most `10000`). A read the RPC refuses for load waits 5 s, doubling to 60 s, and the cursor stays where it was. The public RPC limits each server IP, and the Earn keeper on the same host shares that limit: a catch-up at the head pace got its settlement runs refused. Raise the catch-up interval if the Earn keeper still reports `over rate limit` while the matcher catches up. |
| `TEAM_MAKER_ADDRESS` | the maker's main account address, as the maker logs it (`[maker] team maker 0x…`); not its session key, and not a private key. Book levels and exit quotes then report the team maker's part (`team_lots`), and trades flag it on either side, so the terminal labels it "team maker" (P6). Unset: the terminal shows "unknown" and the health check's `book` line is WARN. A mixed-case value must have a correct checksum. |

Sponsored (zero-ETH) join and emergency revoke:

| Env | Value |
| --- | --- |
| `RELAYER_JOIN_PRIVATE_KEY`, `RELAYER_REVOKE_PRIVATE_KEY` | secrets (step 1); both or neither. Without them the relayer is off: `relay_info` says `enabled: false`, `relay_session_grant`, `relay_revoke` and `relay_status` answer `-32010`, and the health check's `relayer gas` line is FAIL. |
| `RELAY_JOINS_PER_ACCOUNT_DAY`, `RELAY_JOINS_PER_IP_DAY`, `RELAY_REVOKES_PER_ACCOUNT_DAY`, `RELAY_REVOKES_PER_IP_DAY` | optional; defaults `3`, `10`, `5` and `20` per UTC day. An account also has at most one sponsored revoke pending at a time. |
| `RELAY_DAILY_GAS_BUDGET_ETH` | optional; default `0.01`, both keys together, per UTC day |
| `RELAY_REVOKE_BUDGET_SHARE` | optional; default `0.2`, the part of that budget only revokes may spend (joins may spend the rest) |
| `RELAY_MIN_RESERVE_ETH` | optional; default `0.00003`, the least each request holds against the budget until its receipt says what it cost (the estimate is gas x fee cap plus GIWA's L1 data fee, checked again before the transaction is stored and sent) |
| `RELAY_TRUSTED_PROXIES` | optional; the socket addresses (or CIDR ranges, comma-separated) whose `X-Forwarded-For` is believed; default the private and loopback ranges, where Coolify's proxy connects from; `none` to never use the header |

A revoke is sponsored only when its transaction changes chain state: the key
is still active on chain, or the epoch bump is still owed. A revoke with
nothing to stop (no open orders, and no key or bump the chain would still
honour) is answered `-32017` and nothing is recorded. A refusal says in its
`data` whether the off-chain revoke was applied (`offchain_applied`, with
`offchain_cancelled` when it was). `-32014` is a daily limit; `-32018` is
temporary (too many requests being checked, or a revoke of the account still
pending) and the client retries.

The per-IP limits use the rightmost `X-Forwarded-For` hop, the one the proxy
in front of the matcher appended, and only when the connection comes from a
trusted proxy (`RELAY_TRUSTED_PROXIES`); otherwise the socket address. IPv6
clients count per /64. Only a salted hash of that is stored. This assumes one
proxy in front of the matcher (Coolify's Traefik): what a client writes into
the header itself is to the left of that hop and is ignored. With a CDN or a
second proxy in front, the rightmost hop is that proxy's own address and all
its users share one per-IP limit (the per-account limits and the daily
budget still hold). Every request and every signed relayer transaction is in
`DATA_DIR` before it is sent, so a restart never sends a second transaction
for the same signature.

The matcher refuses to start outside a local chain with any other index, IV or
proof source. The `dev/*` methods answer only on a local chain and only to a
loopback peer, even with `HOST=0.0.0.0`.

HTTP JSON-RPC and the WebSocket (`/ws`) share one port; `GET /health` is the
health check. It answers HTTP 200 as long as the matcher runs, also when its
`ok` is false: a container health check on it does not restart the matcher
over a feed or RPC outage, which a restart would not fix. For an alert, read
`ok` and `down`, or run the health check of step 9. The terminal runs in the browser, so `NEXT_PUBLIC_MATCHER_URL`
must be the matcher's public HTTPS address, and the proxy must pass WebSocket
upgrades on `/ws`. The maker can use the internal address Coolify gives the
matcher, or the same public URL.

### Maker

It needs one small persistent volume.

| Env | Value |
| --- | --- |
| `RPC_URL`, `MATCHER_URL`, `CLEARING_ADDRESS`, `TOKEN_ADDRESS` | as above |
| `MAKER_PRIVATE_KEY` | secret |
| `MAKER_SESSION_FILE` | on the volume, for example `/data/maker/session.json`. Without a volume every redeploy authorizes a new session key, and an account allows 5 live keys. |
| `MAKER_INTERVAL_MS` | optional, default `5000` |
| `MAKER_RPC_TIMEOUT_MS` | optional, default `15000`: a matcher call without an answer ends after this, and the next round starts over |
| `MAKER_MAX_ORDERS` | optional, default `100`: the matcher's open-order limit per account. The maker fills it in this order: level 1 bid and ask on the 7 strikes nearest the index for each expiry, then level 2 on those strikes (closest first, across expiries), then the other strikes. See `maker/src/plan.ts`. |
| `MAKER_ORDER_MARGIN` | optional, default `4`: open orders the maker leaves free under `MAKER_MAX_ORDERS` |
| `MAKER_ORDER_JOURNAL` | optional, default `orders.jsonl` next to `MAKER_SESSION_FILE`, so on the same volume. The maker writes every order (nonce and client order id `mk.L1.…`, `mk.L2.…`, `mk.P1.…`) here before sending it, and treats an open order as its own only if this file has it. Without the volume a redeploy forgets them: the maker then leaves its earlier orders alone and quotes in what is left of the budget. Each of those orders stays until it fills, is cancelled or reaches its signed expiry, at the latest the series cutoff, and the maker logs when and how it ended. |
| `MAKER_STATUS_MS` | optional, default `600000` (10 min): how often the maker logs its status lines (open orders by owner, near series quoted on both sides per expiry, and why the others are not). They are also logged on the first round and whenever an order that is not the maker's opens or ends; for each such order that ends, the matcher's record (status, reason, time) is logged. The matcher does not show an order's signed expiry: the log gives the series cutoff as the bound that holds for every order. |
| `MAKER_ADOPT_NONCES` | optional, for a changeover only: nonces (comma separated) of orders on the maker account that the operator confirms an earlier maker placed. The maker cancels them and quotes in their place. Every other order on the account that is not in the journal is left alone and counts against `MAKER_MAX_ORDERS`; the maker logs each one once (`left alone, not in the maker's records: nonce …`). Remove the value once those orders are gone. |
| `MAKER_P1_SERIES` | for P1 only: the series id(s) the maker quotes on fixed, never-refreshed P1 terms (a 1-lot ask near the mark and a funded 3-lot bid below it); set it, then restart the maker |

How the maker behaves on its own:
- It logs in again when the matcher restarts or its login ends.
- It renews its session key on chain when less than a day is left and pays
  that gas. A failed renewal is logged as a WARNING, and the key is used
  until it ends.
- If its deposit fails, it keeps quoting with what is already deposited.
- A revoked key stops it. It logs the reason and does not authorize another
  key until the session file is removed and the maker is restarted.

### Trader

These values are build-time env: in Coolify, mark them "Available during
build", since the Dockerfile reads them as build arguments. They end up in the
browser bundle, so none of them may be a secret:
`NEXT_PUBLIC_MATCHER_URL`, `NEXT_PUBLIC_RPC_URL`,
`NEXT_PUBLIC_CLEARING`, `NEXT_PUBLIC_TOKEN`, `NEXT_PUBLIC_EXPLORER`,
`NEXT_PUBLIC_LOCAL=0`.

The terminal takes every "team maker" label from the matcher
(`TEAM_MAKER_ADDRESS`), so the trader has no team maker setting of its own;
an old `NEXT_PUBLIC_TEAM_MAKER` in Coolify is ignored and can be deleted.
Without `TEAM_MAKER_ADDRESS` the book and trades show "unknown".

`next start` listens on every interface by default. A production build writes
about 100 MB to `trader/.next`.

The trader also serves `/evidence` (`trader/app/evidence/page.tsx`): a static
page with the four preview transactions of 30 Nov 2026 and one line each on
what they prove. It is prerendered at build time and reads neither the chain
nor the env, so a change of config cannot change it.

## Earn late-settlement alert

`matcher/scripts/earn-settlement-alert.ts` runs as a scheduled task in the
matcher container. Each run is one check. It counts the Earn positions (the
desk's core, WritOptions v2 `0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2`)
that are past their expiry and still Open, grouped by expiry, and tells
settlement that goes on from settlement that stands still. A large fixing
takes the keeper most of an hour, and that is not a problem; none settling is.
It posts to the team's chat:
- an alarm when `ALERT_STALL_MIN` passes without one position settling, from
  the expiry on, whatever `ALERT_AFTER_MIN` is:
  `Writ Earn: SETTLEMENT HAS NOT STARTED. 81000 positions of the 2027-01-01 08:00 UTC fixing are unsettled 6 min after expiry, and none of them has settled. Check the keeper's ETH and Pyth first, then the runbook's fallback. Keeper 0xFCCF… 0.0077 ETH · Pyth ok. https://writ.fi/api/health`,
  or `SETTLEMENT HAS STOPPED … and none has settled for 6 min`; again about
  every `ALERT_REPEAT_MIN` ("still"), and once when it goes on again;
- news, not an alarm, when positions are still waiting `ALERT_AFTER_MIN` after
  expiry and settling, and again about every `ALERT_REPEAT_MIN`:
  `Writ Earn: settlement is under way, nothing to do. 38795 positions of the 2027-01-01 08:00 UTC fixing left 25 min after expiry. About 1,835 a minute, about 21 min to go.`;
- `SLOWER THAN PLANNED`, once at once and then with the news, when at its
  pace of the last 10 minutes a fixing would end later than `ALERT_SLOW_MIN`
  after its expiry;
- once when none is left ("resolved");
- with `ALERT_STALL_MIN=0` none of this: the count alone, as before Dec 28,
  2026 ("37 positions … are still unsettled 12 min after expiry"), again when
  it rises, falls by a quarter or more, or about every `ALERT_REPEAT_MIN`;
- when the chain cannot be read for `ALERT_AFTER_MIN` in a row (nothing is
  being watched then), and once when it can be read again;
- for a weekly Friday 08:00 UTC fixing (`ALERT_REPORT`), once every one of
  its positions is settled, late or not: the settlement report, for example
  `Writ Earn: all 226 positions of the 2026-12-04 08:00 UTC fixing are settled, the last one 6 min after expiry. Settled by the keeper 226, by their writer 0, by another wallet 0. Example: https://sepolia-explorer.giwa.io/tx/0x…`.
  It replaces "resolved" for such a fixing, and adds how many were still
  unsettled at the first late alert when there was one. "Who settled it" is
  the sender of the transaction that emitted each position's
  `OptionSettled`, as `web/scripts/expiry-report.mjs` reads it. If those
  reads fail, the report waits for the next run, up to 5 runs (about 5
  minutes), and is then sent once, saying the details could not be read;
- with `ALERT_CAPACITY=on`, when `/api/health` has said for `ALERT_AFTER_MIN`
  that new puts or calls cannot open, for example
  `Writ Earn capacity: no new puts or calls can open, for 10 min. The site is otherwise healthy. Room above the floors: 0.0000 BTC and 2.81 USDC, held quotes counted. Fund the maker (depositMakerUsdc, depositMakerBtc).`;
  again about every `ALERT_REPEAT_MIN`, at once when the closed sides change,
  and once when new positions have been able to open for `ALERT_AFTER_MIN`
  again. A desk hovering at its floors (open one minute, closed the next) is
  one problem with its repeats, and a health read that fails now and then
  while the desk is closed changes nothing until the failures have lasted
  `ALERT_AFTER_MIN`. A capacity the desk cannot
  compute, or a health answer that cannot be had, is its own message ("could
  not be read … Treat it as unknown, not as open"), never counted as open.
  A desk that does not report `checks.capacity` yet sends nothing.
- with `ALERT_CAPACITY=on`, early, before a side closes. Puts and calls are
  watched apart: puts on the maker's BTC room (`roomBtc`), calls on its USDC
  room for calls (`callRoomUsdc`, the room less the put reserve). A side is
  low when its room is under `ALERT_CAPACITY_WARN_BTC` or
  `ALERT_CAPACITY_WARN_USDC`, or when, at the rate it fell over the last
  `ALERT_CAPACITY_RATE_HOURS`, it would be used up within
  `ALERT_CAPACITY_WARN_HOURS`. For example
  `Writ Earn capacity warning (puts): the BTC room for puts is 1.5000 BTC, under the 2.0000 BTC warning level. Over the last 6 h 00 min it fell 0.5000 BTC an hour: about 3 h 00 min left at that rate. Every Friday cell still takes up to 0.3000 BTC. Fund the maker (depositMakerBtc) before it closes.`
  It is said once it has lasted `ALERT_AFTER_MIN`, again every
  `ALERT_CAPACITY_WARN_REPEAT_MIN`, and once when the side has been fine for
  `ALERT_AFTER_MIN`. The rate is the net fall from the oldest reading in the
  window (one is kept every 5 minutes in the state file) to now, so a deposit
  or a settlement in the window slows it, and it is not known until the
  readings cover half the window. A side that is already closed is left to
  the alert above.

A fixing is watched from the first check that sees it Open. If that check
comes after its expiry (the task started late, or the state was lost), the
report counts its positions from id 1, so the total stays right. Short test
expiries get late alerts only, no report (`ALERT_REPORT=all` reports them
too). A message lists a report and the weekly fixings' lines first; only
short test expiries beyond eight lines fold into an "and N more" line.

For the Friday 4 Dec 08:00 UTC fixing (11:00 Istanbul), the first possible
alert is at 08:10 UTC (11:10), and the report comes in the first minute after
the last position settles. Do not rely on the alert alone that day: at
08:10 UTC, open the task's log in Coolify and check that the last line is a
minute old and says `overdue: none` or names the fixing.

The script reads the chain only. It sends no transaction and needs no key.
The count comes from the chain alone. `/api/health` only adds the keeper's ETH
and the Pyth status to a message, and it is called only on runs that send,
unless `ALERT_CAPACITY=on`: then every run reads it once (one request a minute
to writ.fi, which reads the chain a few times for it).
The script never prints a webhook URL, bot token, chat id or heartbeat URL.

| Env (on the matcher app) | Value |
| --- | --- |
| `ALERT_WEBHOOK_KIND` | `discord`, `slack` or `telegram` |
| `ALERT_WEBHOOK_URL` | secret; Discord or Slack incoming webhook URL |
| `ALERT_TELEGRAM_BOT_TOKEN`, `ALERT_TELEGRAM_CHAT_ID` | Telegram only; the token is a secret |
| `ALERT_AFTER_MIN` | optional, default `10` |
| `ALERT_REPEAT_MIN` | optional, default `15` |
| `ALERT_STALL_MIN` | optional, default `6`; none settled for this long is an alarm. The keeper starts a run every 2 minutes. `0` goes back to messages by count alone |
| `ALERT_SLOW_MIN` | optional, default `120`; a fixing that would end later than this after its expiry is said to be slower than planned |
| `ALERT_STATE_FILE` | optional, default `/data/earn-alert-state.json`; must be on the volume. Without it, a redeploy forgets what was sent, and every expiry still overdue is alerted once more. |
| `ALERT_RPC_URL` | optional; default `RPC_URL`, else `https://sepolia-rpc.giwa.io` |
| `ALERT_HEALTH_URL` | optional; default `https://writ.fi/api/health`, `off` to skip it |
| `ALERT_CAPACITY` | optional; `on` watches `checks.capacity` on `ALERT_HEALTH_URL` (needs it on), default `off` |
| `ALERT_CAPACITY_WARN_BTC` | optional, default `2`; early warning when the BTC room for puts is below this; `0` turns this check off |
| `ALERT_CAPACITY_WARN_USDC` | optional, default `100000`; early warning when the USDC room for calls is below this; `0` turns this check off |
| `ALERT_CAPACITY_WARN_HOURS` | optional, default `12`; early warning when a side would run out within this at its recent rate; `0` turns this check off |
| `ALERT_CAPACITY_RATE_HOURS` | optional, default `6`; the window the rate is measured over |
| `ALERT_CAPACITY_WARN_REPEAT_MIN` | optional, default `180` |
| `EARN_CORE_ADDRESS` | optional; default the address above (`web/lib/deployments.ts`) |
| `ALERT_REPORT` | optional; `weekly` (default, Friday 08:00 UTC fixings), `all` or `off` |
| `ALERT_KEEPER_ADDRESSES` | optional; the keeper's sender(s), comma separated; default `0xFCCFf4324BE8cB6c42eC1a382942E715EdbeA788` |
| `ALERT_EXPLORER_URL` | optional; default `https://sepolia-explorer.giwa.io` (the report's example link) |
| `ALERT_HEARTBEAT_URL` | optional, secret; called (GET) after every check that read the chain. Point it at a dead-man switch (a monitor that warns when the calls stop), so a task that stopped running is noticed too. A failed call is logged and changes nothing else. |

The script must be in the image Coolify builds, which comes from the pushed
`orderbook-v1` branch. So, in order:
1. Commit and push `matcher/scripts/earn-settlement-alert.ts` (with its test).
2. Set the env above on the matcher app.
3. Redeploy the matcher, so that its image has the script and its container
   has the env. Do this well before Friday 08:00 UTC, never between 07:30 and
   08:30 UTC that day, and not near an orderbook series' T or T + 5 min.
4. Add the scheduled task below and run the tests under "Testing".

Coolify scheduled task (matcher app → Scheduled Tasks → Add):
- name `earn-settlement-alert`;
- command `node /app/matcher/scripts/earn-settlement-alert.ts`;
- frequency `* * * * *`;
- container name empty (the matcher is one container);
- timeout, if the form asks, `120` seconds. A run stops starting chain reads
  after 55 s and stays under 2 minutes even when the RPC is slow, so it never
  overlaps the next minute's run past the 3-minute lock.

Exit codes:
- 0: checked; sent or nothing to send. A chain read that failed also exits 0:
  the failure is recorded in the state, and once reads have failed for
  `ALERT_AFTER_MIN` minutes in a row it becomes its own message. One slow RPC answer does not
  mark the run as failed.
- 1: a send failed, or the state could not be saved after a send. Coolify
  marks the run as failed. After a failed send the state is left as it was,
  so the next minute sends again. With `--dry-run`, a failed read is also 1.
- 2: configuration. A webhook env is missing, or the state file's directory
  does not exist.

If Coolify's own notifications are set up, turn on its scheduled task failure
notice too. A lock next to the state file stops a slow run from overlapping
the next minute's.

Getting a webhook:
- **Discord:** Server Settings → Integrations → Webhooks → New Webhook. Pick
  the channel and copy the webhook URL. The message never pings
  `@everyone` or a role.
- **Slack:** create an app at api.slack.com/apps. Turn on Incoming
  Webhooks, then "Add New Webhook to Workspace". Pick the channel and copy the
  URL.
- **Telegram:** create a bot with `@BotFather` (`/newbot`), which gives the
  token, and add the bot to the team's group. Then send a command in the group
  (for example `/start@<bot name>`). To find the group's chat id, run
  `node matcher/scripts/earn-settlement-alert.ts --telegram-chats` from the
  repository. It asks for the token without echoing it (or takes
  `ALERT_TELEGRAM_BOT_TOKEN`), and lists the chats the bot has seen in the
  last 24 hours. It sends nothing and never prints the token. A group's id is
  negative, `-100…`. If a token was ever pasted into a chat, revoke it with
  `@BotFather` (`/revoke`) and put the new one only into Coolify.

Testing, from the matcher container's terminal in Coolify:
1. Run `node /app/matcher/scripts/earn-settlement-alert.ts --dry-run`. It
   reads the chain and the saved state and prints what a run would send. It
   sends nothing and writes nothing, and it needs no webhook env. On 1 Dec
   2026 it printed:
   ```
   earn-alert: block 42794701 · 907 of 907 positions read (ids 1-907) · overdue: none
   earn-alert: --dry-run: nothing to send
   ```
   When something is overdue, it prints `--dry-run: would send via …`
   followed by the message.
2. Once the webhook env is set, run
   `node /app/matcher/scripts/earn-settlement-alert.ts --send-test`. It posts
   one example message to the channel (a real message) and touches no state.
   `--report <expiry>` (an ISO time with its zone, such as
   `2026-12-04T08:00Z`, or unix seconds) builds one expiry's settlement
   report from the chain and posts it; with `--dry-run` it only prints it.
   Neither touches the state. An expiry no position has is refused (exit 1). On 1 Dec 2026,
   `--report 2026-11-30T05:15Z --dry-run` printed:
   ```
   Writ Earn: all 30 positions of the 2026-11-30 05:15 UTC fixing are settled, the last one 1 min after expiry. Settled by the keeper 30, by their writer 0, by another wallet 0. Example: https://sepolia-explorer.giwa.io/tx/0x2b5ab2ffc8bac7c3f34ec292b9d16534323a44fb1f3a17d812481ffdcf846e1f
   ```
   `web/scripts/expiry-report.mjs` gave the same figures for that expiry.
3. After the task is saved, its log has one line a minute, in the form
   `earn-alert: block … · … new read (ids …) · … past expiry read again · … open of … · overdue: none`
   (`no new ids` when no position was written since the last check).

How a check reads the chain. The state keeps the ids it has read
(`scannedTo`) and, of those, the ones last read Open with their expiry
(`openIds`). A position leaves Open only by settling, which WritOptions allows
once its expiry has passed, and Settled is final. So a check reads, at one
block, only:
- the known Open positions whose expiry has passed, through Multicall3, 500 per
  call (on a Friday fixing, about 6 calls for 3,000 positions);
- the ids from `scannedTo` on, 200 per `getPositions` call.

When more than 2,000 known Open positions are past their expiry, a check does
not read them all: 81,000 took 57 s on 28 Dec 2026, more than a run's 40 s. It
follows their `OptionSettled` logs from the expiry's block on (`logsTo` in the
state), then reads 2,000 of the ones left, spread over all of them. If one of
those has settled without its log, or the logs cannot be had, the logs are not
used and every position is read, over as many runs as that takes. Under 2,000,
every one is read each time, so "resolved" always rests on the positions
themselves.

Before this, every check read from the lowest Open id on. With weekly
positions open for weeks, that was about 180 pages a minute in December 2026,
more than a run's 40 s, and the runs failed "out of time for this run".

A check that runs out of time or fails part way keeps what it read in the
state (`scannedTo`, `openIds`, and `recheck` for the positions already read
again), and the next run goes on from there; no id is skipped. Until a check
has read every id, it counts as a failed check: it never says "overdue: none",
it adds to the failed-check count, and "can be read again" is sent only after
a complete check. The first runs after this version, or after the state is
lost, read from the old `scanFrom` watermark (from id 1 without one) over as
many runs as that takes.

`--once` (one check, then exit) is the default. Tests:
`cd matcher && node --test test/earn-alert.test.ts`. They use local stand-ins
for the chain and for each webhook kind.

## Moving the preview to HTTPS

Use your own subdomains: one A record per app, pointing to the server's IP
(DNS only, no CDN proxy, so the HTTP-01 challenge reaches Traefik). Adding
these records does not touch the domain's other records.

Coolify's documentation advises against switching its generated sslip.io
names to `https://`. sslip.io is not on the Public Suffix List, so every
sslip.io certificate requested anywhere counts against one shared Let's
Encrypt limit, and issuance can fail. A failed issuance does not stop the
app: Traefik then serves its self-signed `TRAEFIK DEFAULT CERT`, which
browsers warn about and Node rejects.

Switch in this order, each step only once the previous one works:
1. **Matcher.** Set its domain to `https://<matcher domain>`, with no path
   and no trailing slash, and leave "Redirect HTTP to HTTPS" off for now. If
   it is not set yet, add `TEAM_MAKER_ADDRESS` (the maker's main account):
   the rebuilt trader takes the "team maker" label only from the matcher.
   Redeploy. Check the certificate:
   `curl -sSI https://<matcher domain>/health` must succeed without `-k`.
2. **Maker.** Set `MATCHER_URL=https://<matcher domain>` and redeploy. Do not
   rely on a redirect: on the http-to-https redirect `fetch` drops the
   `authorization` header (another origin), so private calls fail with
   `LOGIN_REQUIRED`.
3. **Trader.** Set `NEXT_PUBLIC_MATCHER_URL=https://<matcher domain>` (no
   trailing slash, "Available during build") and its domain to
   `https://<trader domain>`, then redeploy so it rebuilds. The WebSocket URL
   becomes `wss://` by itself. An https page built with an http matcher URL
   does not work: the browser blocks the calls as mixed content.
4. **Health check** (step 9) with both https URLs.
5. Turn "Redirect HTTP to HTTPS" on if wanted, and redeploy.

Notes:
- Do not redeploy the matcher near a series' T or T + 5 min: the keeper runs
  inside it.
- Browser storage is per origin. On the new address a tester connects MetaMask
  again and starts a new session (one transaction with gas). The old
  address's session key stays valid until it ends and counts toward the
  5-key limit.
