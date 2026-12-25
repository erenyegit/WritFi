# Controlled beta runbook

How the desk opens to a picked group of early access members while the public
site still says coming soon (`COMING_SOON=true`), and how to widen, close or stop
it.

## What is enforced, and where

The contract stays permissionless. Anyone holding a maker's signed quote for
their own wallet can write it (`writeOption` requires `msg.sender == writer`),
and anyone can settle. The beta is a **server quote policy**: it decides which
requests this app signs, or passes on to the other makers in the RFQ.

While `COMING_SOON=true`, `/api/quote` and `/api/rfq` quote a wallet only when:

1. it is signed in on Early access (Sign-In with Ethereum, the `writ_early`
   session cookie) and asks for itself: the `writer` must be the signed-in wallet;
2. it is on a list:
   - `TEST_WRITERS`, the team and jury: short test expiries with strikes on both
     sides of spot, and Friday fixings as before;
   - `BETA_WRITERS`, the cohort: small positions out of the money, Friday fixings
     and the short test expiry, while `BETA_STATUS=open`;
3. for the cohort, the wallet and the maker's book have room (see Limits).

Both routes run this check first (`web/lib/desk/gate.ts`), so a request the house
maker would refuse is never fanned out to an outside maker. A cohort wallet is
quoted by the house maker alone: its limits rest on that maker's nonces and
book (see Limits), so the RFQ does not ask outside makers for it. Outside
makers' own endpoints can still be called directly by anyone: binding them is
up to those makers, or to the contract.

The beta link (`/beta?code=…`, `BETA_CODE`) still opens the desk pages for the
team and jury, but it gives no right to a quote: a link can be forwarded, a
signature cannot. A jury member who should trade needs their wallet in
`TEST_WRITERS` and one sign-in on Early access.

A closed beta keeps the desk pages open for its wallets, so positions stay in
view and can be settled. Nothing here can hide a position or stop a settlement.

## Settings (runtime, Coolify)

| Variable | Default | What it does |
| --- | --- | --- |
| `BETA_COHORT` | none | The cohort's id, for the record (health, logs). |
| `BETA_WRITERS` | none | The cohort's wallets, comma separated, from the snapshot. |
| `BETA_STATUS` | closed | `open` lets the cohort be quoted; anything else keeps new positions closed. |
| `BETA_MAX_QTY_BTC` | 0.0003 | Largest position a cohort wallet is quoted, normal ticket included. |
| `BETA_MAX_OPEN` | 1 | Open positions, plus live quote slots, per cohort wallet. One to start. |
| `BETA_FLOOR_USDC` | 250 | Maker free USDC the cohort's quotes never dip into. |
| `BETA_FLOOR_BTC` | 0.05 | Maker free BTC the cohort's quotes never dip into. |
| `EARN_PUT_RESERVE_USDC` | 0 | Maker free USDC above `BETA_FLOOR_USDC` kept for put premiums. A call quote must leave the floor plus this (after every held quote, both sides); a put only the floor. While it is above 0, team calls are held in the same capacity pool as cohort and public quotes and must leave the floor plus this too, so live team calls add up; team puts stay unheld, and the team still has no BTC floor, wallet limit or cap. After a restart, held quotes (team calls included) wait ~65 s. 0 = both sides share the room, and team calls are unheld and may use the floor as before. `/api/health` shows it as `capacity.putReserveUsdc`, and the call side's room as `capacity.callRoomUsdc`. |
| `EARN_WALLET_CAP_USDC` | 2000 | Most notional (strike × size) one wallet may have in open positions plus live quotes, cohort and public alike; the smallest ticket has no exception. The ticket shows the room before quoting (`/api/wallet-room`). |
| `KEEPER_OVERDUE_MIN` | 30 | Minutes after a fixing before /api/health calls a position overdue. |
| `TEST_QUOTE_TTL_SEC` | 60 | Seconds a quote for a short test expiry stays valid; long enough for a slow wallet to confirm. Friday quotes keep `QUOTE_TTL_SEC` (20). |
| `EARLY_TESTNET_QUEST` | off | `on` opens "Write your first option" on Early access: 200 WP for the wallet's first position, then the day's tiers for every position after it (`TRADE_TIERS` in `web/lib/early/tradePoints.ts`: +50 WP each for the day's first 2, +40 WP each for the next 8, from `TRADE_TIERS_FROM`; +50 WP each before it), puts and calls alike, open or settled (a reverted transaction writes none). Each position counts once, by chain, contract and position id (`early_trades`): right after the ticket opens it, from its `OptionWritten` log, and when Early access opens. Counts for one wallet take its `early_users` row lock, so they run one after the other. Wallets outside the cohort see the step as open to the beta group. Points never change `BETA_WRITERS`: the cohort stays the snapshot it was taken from. |

The first deploy with position points writes to the production database: when
the app first connects, it creates the `early_trades` table and its index
(`create … if not exists`, as for every table in `web/lib/early/db.ts`).
Nothing else in the database changes until wallets are counted.

These are read at runtime, but a running container keeps its environment: save
and redeploy after a change, as Deploying during the beta says. `COMING_SOON`
is read at build time.

## Limits and what they guarantee

A signed quote stays usable until its deadline (20 seconds, `QUOTE_TTL_SEC`; 60
for a short test expiry, `TEST_QUOTE_TTL_SEC`) whatever the server does next,
and an open ticket asks for a new one every few seconds. So the limits are kept
per nonce, not per question (`web/lib/desk/admission.ts`):

- Every cohort quote is signed with one of its wallet's slot nonces, and the
  contract takes each (maker, nonce) once. A refreshed ticket stays on its
  slot; at the limit, a new question shares the wallet's latest slot, so the
  two quotes exclude each other. However many quotes a wallet collects, at
  most one per slot can become a position.
- A wallet's open positions on chain plus its live slots stay within
  `BETA_MAX_OPEN`. A slot whose nonce has been used counts as the open
  position it became.
- Each slot holds, of the maker's book, the most any one of its quotes would
  take: the BTC (put) or USDC notional (call) the maker reserves, plus the USDC
  premium it pays at once. The maker's free balances minus every live slot stay
  above the floors.
- Every check reads the chain once, at one block. A quote counts until that
  block is past its deadline, whatever the server's clock says, and a read more
  than 30 seconds old is not checked against.
- The check and the hold happen in one synchronous step, so parallel requests
  cannot both pass on the same room, and a request that fails after its check
  releases only its own quote.

A refusal says why: `wallet_limit` or `capacity` (HTTP 409). When the chain
cannot be read to check them, no quote is made (`limits_unavailable`, HTTP 503).
These are server limits; the contract's own caps and the maker's balances stay
the hard ones.

### One process, and restarts

The slots live in the app's memory. So:

- **Run one app process.** A second instance keeps its own slots, and a wallet
  could hold usable quotes from both. Keep the Coolify app at one container for
  the beta.
- **After a restart, cohort quotes pause for about a minute.** Quotes signed
  before it stay usable until their deadline, and the new process does not know
  them. It answers `limits_unavailable` until the chain is past its start plus
  the longer quote lifetime (60 seconds) and 5 seconds; by then every earlier
  quote has run out, and any that landed is on chain, where the checks read it.
  `/api/health` shows that time as `checks.beta.quotesFrom`. A page that got the
  refusal quotes again when the writer changes the ticket or reloads.
- **A rolling deploy runs two containers at once.** See Deploying during the
  beta, below.
- Each process counts its own keeper runs as well (see the keeper below).

### Deploying during the beta

Every deploy replaces the app's container, and both the cohort's slots and the
keeper's lock live in that container's memory. How Coolify swaps the two
containers decides what a deploy needs
([Coolify: rolling updates](https://coolify.io/docs/applications/deployments/rolling-updates)).

**For the first beta: stop, then start.** In the app's settings in Coolify, set
container naming to "Consistent name (no rolling updates)". Coolify then stops
the old container before it starts the new one, so two memories never quote at
once, and the new container's pause after starting covers the old one's last
quotes.
The cost: the site does not answer from the old container's stop until the new
one is up, and a new container that fails its health check leaves the site down
until the next deploy, with no old container to fall back on.

Check it in the deployment log of the next deploy. Coolify v4 writes these lines
(`app/Jobs/ApplicationDeploymentJob.php`):

- stop, then start: `Consistent container name feature enabled, rolling update
  is not supported.`, and `Removing old containers.` comes before `New
  container started.`;
- rolling: `Rolling update started.`, then `New container started.` and the
  health check, and only after them `Removing old containers.` and `Rolling
  update completed.`

**If the app keeps rolling updates,** Coolify starts the new container while
the old one runs, and removes the old one once the new one passes its health
check (the image's `HEALTHCHECK` on `/api/ping`). For those seconds both may
answer, each signing cohort quotes on slots the other cannot see. So while the
beta is open a deploy goes in three steps:

1. **Close.** Set `BETA_STATUS=closed`, with whatever else is changing, and
   deploy. While the two overlap, only the old container quotes the cohort.
2. **Wait.** Let the deploy finish (`Rolling update completed.`, the old
   container removed), then one more minute: the old container's quotes have run
   out by then (they live at most 60 seconds).
3. **Reopen.** Set `BETA_STATUS=open` and deploy again. While these two overlap,
   only the new container quotes the cohort.

Between steps 1 and 3 the cohort's tickets say the beta is closed to new
positions. Open positions, Portfolio, settlement and team wallets are untouched.
Starting and closing a cohort already deploy with one side closed. Coolify does
not document whether a Restart from the dashboard overlaps: treat it as a
deploy.

**The keeper, either way.** `BETA_STATUS=closed` does not stop the keeper: a
closed beta still settles. The keeper's lock (a second call returns `skipped`
while a run is sending) lives in one container's memory and does not reach
another container, so two containers can both send settlements. Around every
deploy:

1. Turn off the keeper's Scheduled Tasks in Coolify, the daily one and the
   two-minute one.
2. Wait for a run in progress to end: on `/api/health`,
   `settlement.lastRun.finishedAt` is set (it is null while a run is sending).
3. Deploy, in one step or in three as above.
4. Once the deploy is done, turn the tasks back on. Positions that came due in
   between settle on the next run, and `/api/health` counts any still overdue.

A run cut short by a stop leaves nothing half done on chain: each `settleMany`
is one transaction, simulated first, and the next run sends whatever is still
due.

## Starting a cohort

1. On `writ.fi/early/admin`, load the export with the admin token and download
   the CSV. Keep it outside the repository, for example in `~/dev/writ2-notes/beta/`.
2. Build the snapshot and its dry run. Put the team's wallets in a text file so
   they are left out of the ranking:

   ```bash
   node web/scripts/cohort-snapshot.mjs --export ~/dev/writ2-notes/beta/writ-early-access-YYYY-MM-DD.csv --size 50 --team ~/dev/writ2-notes/beta/team.txt
   ```

   The board's rule ranks it: points high to low, then the earlier `joined_at`,
   then the wallet as a last tie-break. Hidden accounts and team wallets are left
   out. It writes `<cohort>.json` (time, source hash, rule, full ranking),
   `<cohort>-dry-run.md` (the cohort with referral patterns flagged for review)
   and `<cohort>.env` (`BETA_COHORT`, `BETA_WRITERS`).
3. Read the dry run. The flags are prompts to look, not findings; the script
   removes nobody. Hide an account (`hidden = true`) only after a review, then
   export and snapshot again.
4. In Coolify, set `BETA_COHORT` and `BETA_WRITERS` from the `.env` file, keep
   `BETA_STATUS` closed, redeploy, and check `/api/health` (`checks.beta`). The
   first group starts on the defaults: 0.0003 BTC a position
   (`BETA_MAX_QTY_BTC`) and one open position per wallet (`BETA_MAX_OPEN`).
5. Set `BETA_STATUS=open` and redeploy when the announcement goes out.

Each member signs in on `writ.fi/early`, sees "Your Writ beta access is live." and
opens the desk from there.

## Widening, closing, stopping

- **Widen:** run the snapshot again on the same CSV with a larger `--size`. The
  ranking is the same, so everyone already in stays in; paste the new
  `BETA_WRITERS` and deploy as Deploying during the beta says (with rolling
  updates: close with the new list, wait, reopen).
- **Widen from today's board:** a fresh export ranks today's board, so on its
  own it can drop people who are in. Pass the current list with `--keep`: copy
  the server's `BETA_WRITERS` into a text file (team wallets added by hand
  included), then `--size` counts the wallets added on top of it:

  ```bash
  node web/scripts/cohort-snapshot.mjs --export ~/dev/writ2-notes/beta/writ-early-access-YYYY-MM-DD.csv --keep ~/dev/writ2-notes/beta/current-writers.txt --size 200 --team ~/dev/writ2-notes/beta/team.txt
  ```

  Everyone kept stays in as they were; the dry run lists any kept wallet that
  is now hidden or on the team list, and flags the added ones as for a first
  cohort.
- **Gift points:** on `writ.fi/early/admin`, under "Gift points", paste the
  wallets (any text with the addresses in it), name the gift and its WP, press
  Preview, then Give. Give sends exactly what was previewed; the fields are
  locked while a request is out, and any edit asks for a new preview. A wallet
  gets each gift name once, so giving it again adds nothing; keep the same name
  when running a gift again. It shows on the pass as "Gifts". Giving is a write
  to the production database, done by the app with the admin token; the
  preview writes nothing.
  - Paste a fixed list made from the snapshot the gift is for, kept in the
    notes next to it (the first wave's is `gift-beta_wave1-recipients.txt`,
    from `lb-20261125-top50.json`). Not today's top of the board, and not the
    widened `BETA_WRITERS`: those name other people.
- **Close to new positions:** `BETA_STATUS=closed`, redeploy. Open positions,
  Portfolio and settlement are untouched.
- **Stop new positions at once, for everyone:** the owner calls `pause()` on
  WritOptions. It takes effect in the next block, needs no deploy, and stops
  `writeOption` only: settlement keeps working. `unpause()` reverses it.

## Short expiries and the keeper

A short test expiry (`TEST_EXPIRY_MINUTES`) fixes minutes after the offer, and
nothing settles it until someone calls `settle`. The daily keeper (08:05 UTC)
would leave it open until the next morning, so during a beta session run the
same task every two minutes as well:

- Coolify Scheduled Task, `*/2 * * * *`, the same command as the daily one:
  `curl -sS --fail-with-body -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/settle`.
- A run finds the open positions, fetches one Pyth update per due expiry, and
  settles each expiry with `settleMany` (100 positions per transaction). The
  first run after a start reads every position, 1,000 per `getPositions` call
  (about a minute for 232,000 positions on 25 December 2026). Later runs read
  only the newest ids, the pages of known open positions that have expired, and
  once more those of positions just settled (about a second), and everything
  again every six hours. If that full read fails, the short one goes on and the
  full one is tried again after half an hour.
- A batch is read again just before it is sent, so a position somebody else
  settled meanwhile does not revert it. A price the oracle refuses is tried once
  per run, and a transaction with no receipt within 30 s ends the run: the next
  one starts from what is still open.
- Runs in one container never overlap: a call that arrives while one is
  sending returns `skipped`. That lock does not reach another container; see
  Deploying during the beta. Each `settleMany` is simulated first, so a
  position the chain has already seen settled is not sent again.
- `/api/health` shows `settlement.lastRun` (this process's last run) and counts a
  position overdue `KEEPER_OVERDUE_MIN` minutes after its fixing; with the
  two-minute task, 10 is a reasonable value.

Until that task exists, the product text keeps telling people to settle from
Portfolio after the fixing, which always works.

## Going public

`COMING_SOON` is a build setting. Unsetting it (or setting anything but
`true`) and redeploying makes the site public. What changes:

- `/` is the landing page instead of the splash. Earn and Portfolio are open to
  everyone, and the pages may be indexed.
- Quotes go to any wallet, with no Early access sign-in: the `public` tier,
  from this desk's maker only (outside makers in `MAKER_ENDPOINTS` are asked
  for the team's quotes only).
- **Capacity.** Every public quote is held against the maker's book like a
  cohort quote (admission.ts): one pool for all held quotes, kept until each
  quote's deadline, so two writers are never quoted the same room. The floors
  (`BETA_FLOOR_USDC`, `BETA_FLOOR_BTC`) still keep room for the team and for
  assignment. As in the beta, held quotes wait about a minute after every
  restart (`beta.quotesFrom` on `/api/health`).
- **No size cap on Friday fixings, by decision.** The public has no size cap and
  no limit on the number of positions; the wallet cap below is what bounds one
  wallet. The
  cohort's limits (`BETA_MAX_QTY_BTC`, `BETA_MAX_OPEN`) are not applied to it.
  This was decided on 2026-11-28, with the risk below in view.
- **Wallet cap, for everyone.** Since 2026-12-09 one per-wallet limit applies
  to the public too: the notional (strike × size) of a wallet's open positions
  plus its live quotes stays within `EARN_WALLET_CAP_USDC` (2,000 by default).
  Quotes still able to land count toward it; positions already open, and their
  settlement, are untouched. Settling a position past its fixing frees its room.
  A public quote needs no signature, so anyone can ask for one in any wallet's
  name: a wallet has two live quotes at most, and at its cap a new question
  shares the nonce of an earlier one, of which only one can land.
- **Wallets per connection.** One client (IP) may hold public quotes for
  `QUOTE_WRITERS_PER_IP` different wallets at a time (30 by default); past that
  it gets a 429 until one of them has run out. An open ticket renews its place,
  and people behind one address (an office, a mobile carrier) share the limit.
- **Short tests** are open to every wallet, out of the money, up to
  `TEST_MAX_QTY_BTC` each, on GIWA Sepolia only, and on shared slots: the
  quarter hours, UTC (testSlots.ts). The server refuses any other time, so a
  different minute sent to the API gets no quote. One slot's positions settle
  together. `PUBLIC_SHORT_TESTS=off` (runtime, no rebuild) stops them for the
  public; the team keeps its own, on any minute.
- **Writ Points.** The first position is still the 200 WP step. Extra positions
  earn by tiers (from `TRADE_TIERS_FROM`, 21 Dec 2026), per wallet and UTC day: +50 WP each for the day's first 2, +40
  WP each for the next 8 (420 WP a day at most), by the day each position is
  counted (checked: right after the opening, when Early access opens, or on
  Check my wallet), not the day it was opened. Past that a position is counted
  with no WP, and never earns later. Each position keeps the WP it was credited
  with (`early_trades.wp`).
- Early access says the desk is open to everyone, and shows how to start.

Before turning it off:

1. **Maker.** A covered call reserves its whole strike in the maker's USDC until
   its fixing, up to `EARN_WALLET_CAP_USDC` per wallet. The capacity check refuses whatever does
   not fit, so nothing is oversold, but everyone else is then told the desk is
   at capacity. Fund the maker for launch-day traffic (`depositMakerUsdc`, and
   BTC for puts), and watch `checks.capacity` and `state` on `/api/health`
   (`LOW_LIQUIDITY_*` warn on the room above the floors).
2. **Keeper.** Each due slot is one Pyth update and a `settleMany` per 100
   positions. Top up the keeper's GIWA Sepolia ETH and watch `LOW_KEEPER_WEI` on
   `/api/health`.
3. **X.** More people means more paid X calls: Sign in with X, like checks and
   searches. Check the spending alerts on the X developer app.
4. Deploy as Deploying during the beta says, with `COMING_SOON` unset as a
   build variable.

Before the announcement, check on the live site: the public pages, a first
opening from a wallet outside the cohort, and its settlement by the keeper on
Pyth's price.

To go back, set `COMING_SOON=true` and redeploy: the cohort gate and the beta
limits apply again, and positions already open still settle.

## Measuring

```bash
node web/scripts/beta-count.mjs ~/dev/writ2-notes/beta/baseline.json --cohort ~/dev/writ2-notes/beta/<cohort>.json
```

It reads one block and reports the cohort, first positions by unique outside
wallet (invited and not), positions written, expired, settled and still open,
and every expired position still waiting for settlement. People who get stuck
before any transaction leave no trace on chain: keep a short issues log.
