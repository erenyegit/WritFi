# Earn deployment & operations

Operator reference for `web/` and WritOptions on `main`. This is separate from
[Trader operations](https://github.com/erenyegit/WritFi/blob/orderbook-v1/docs/orderbook/DEPLOY.md).
For the public product overview see the [README](../README.md); for user-facing
WP rules see [Campaigns](EARLY-ACCESS-CAMPAIGNS.md).

## Environment and local development

Use [`web/.env.example`](../web/.env.example) as the variable reference. Keep
real secrets outside Git. The development server reads `web/.env.local`.
An unset `QUOTER_PRIVATE_KEY` uses the published Anvil development key in
development and is refused in production; that key is not an authorized signer
for the hosted maker. Use your own funded, registered test maker for executable
quotes. Pyth price and proof requests require `PYTH_API_KEY`.

For a local fork, start `anvil --fork-url https://sepolia-rpc.giwa.io --chain-id
91342` and set `RPC_URL` and `NEXT_PUBLIC_RPC_URL` to its URL. Forking alone does
not register or fund a new signer. Public contract addresses are configured in
[`web/lib/deployments.ts`](../web/lib/deployments.ts).

## Contract deployment

```bash
cd contracts
# .env: DEPLOYER_PRIVATE_KEY, QUOTE_SIGNER, BTC_USD_FEED_ID
# optional: USDC_ADDRESS, BTC_ADDRESS (reuse tokens), MAX_PREMIUM_PER_BTC, OWNER
forge script script/Deploy.s.sol --rpc-url giwa_sepolia --broadcast
```

Then update `web/lib/deployments.ts` and fund the maker with
`depositMakerUsdc` / `depositMakerBtc`.

## Self-hosting (Coolify on a VPS)

The root `Dockerfile` builds the site into one container: pnpm installs the
workspace, Next builds a standalone server, and only that server, its static
files and `web/public` go into the image. `.dockerignore` keeps every `.env`
file out; runtime values come from the platform.

- Build arguments: `COMING_SOON` and `NEXT_PUBLIC_RPC_URL` are read while
  building (in Coolify, tick "Build Variable"). Everything else in
  `web/.env.example` is read at runtime, including `BETA_CODE` (the beta link
  that shows the desk pages while `COMING_SOON` is on), `TEST_WRITERS` (short
  test positions for the wallets listed) and the `BETA_*` cohort settings
  ([controlled beta runbook](BETA-RUNBOOK.md)).
- Going public: with `COMING_SOON` unset the site is public. `/` is the landing
  page, Earn and Portfolio open to everyone, and any wallet is quoted with no
  sign-in. Every quote is held against the maker's shared capacity, so concurrent
  writers are accounted for within that single app process. By decision, the
  public has no size
  cap on Friday fixings; `EARN_WALLET_CAP_USDC` bounds what one wallet has open. Short tests are open to all,
  on the quarter hours only (`PUBLIC_SHORT_TESTS=off` stops them for the
  public). What to fund and watch first is in the runbook, under Going public.
- Tests: `pnpm test` runs the unit tests (the beta's limits, the cohort
  snapshot, the beta count). `web/tests/integration/beta-access.mjs` checks the beta against a
  production build on a local fork; its header says how to run it.
- Evidence: `node web/scripts/verify-run.mjs <tx hash> ...` reads openings and
  settlements from GIWA Sepolia with no key: what the writer locked, was paid
  and got back, the Pyth price each settlement used and whether it was the
  first tick at or after the expiry, and the contract's solvency.
- Health: `/api/ping` answers when the server is up (the container's health
  check); `/api/health` reports whether trading and settlement work.
- Settlement: the daily keeper call that Vercel Cron makes from
  `web/vercel.json` becomes a scheduled task at `5 8 * * *` (UTC) running
  `curl -sS --fail-with-body -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/settle`.
  A failed run still fails the task, and its log keeps the reason.
  Set `CRON_SECRET`; without it anyone can trigger the keeper.
- Database: a PostgreSQL resource next to the app, with its internal URL as
  `DATABASE_URL` and daily backups to storage off the server.

## Operations

- `GET /api/health` returns 503 when trading or settlement is impaired (price
  feed, Pyth not answering for five minutes, a chain head older than 30 s, maker signer, pause, positions still unsettled
  `KEEPER_OVERDUE_MIN` minutes after their fixing (30 by default), a keeper
  holding less than `LOW_KEEPER_WEI`, in wei, default 1000000000000000 = 0.001
  ETH); point an uptime monitor at it. It also shows the keeper's last run in
  this process and the beta's state, neither of which changes the status.
- Overdue positions come from the newest positions scan (`checks.settlement.scan`:
  its block, age, whether one is running, the last failure). Each keeper run
  scans on its own endpoints. Health, `/api/beta/status` and keeper dry runs
  reuse a scan while it is no older than `KEEPER_OVERDUE_MIN` minutes plus
  60 s; past that age a position written after the scan could already be
  overdue. Otherwise they join the running scan or start one on the read
  pool; calls at the same moment share it. When no young enough scan can be
  had, `overdue` is null with an error, not 0, and the status is 503.
- Capacity: `/api/health` also says what new positions can still open, in
  `checks.capacity` and a one-word `state`. The room is the maker's free
  balance less the floors (`BETA_FLOOR_USDC`, `BETA_FLOOR_BTC`) and the quotes
  held in this process. With `EARN_PUT_RESERVE_USDC` set, calls must also
  leave that much USDC above the floor for put premiums: the call side is
  measured against `callRoomUsdc` (the room less the reserve), puts against the
  whole room. While a reserve is set, the team's calls are held in the same
  pool as everyone's quotes and leave the floor plus the reserve, so several
  live team calls cannot add up into it; the team's puts are not held and its
  other privileges (no BTC floor, wallet limit or cap) stay. A put needs its size in BTC and its premium in USDC; a
  covered call needs its notional plus its premium in USDC, priced as quotes
  are priced; the market's open-interest cap counts too, and nothing opens
  while the market is paused or the maker inactive. Each side is `open`
  when its smallest position (the fewest lots that reach the contract's minimum
  notional) fits at every listed Friday cell, `partial` at some, `closed` at
  none, and `unknown` when the maker's book or the price cannot be read.
  It adds no chain read: it uses the book the check reads anyway.
  `state` is `ok`, `limited` (a side closed or partial), `no_capacity` (both
  closed), `capacity_unknown` or `impaired` (the 503 case). Capacity never
  changes the status code: a desk at its floors is working, just full; fund
  the maker (`depositMakerUsdc`, `depositMakerBtc`). `maker.lowUsdc` and
  `maker.lowBtc` warn when the room above the floors is below
  `LOW_LIQUIDITY_USDC` and `LOW_LIQUIDITY_BTC`, and are null when it is not
  known.
- The keeper needs a little ETH on its key (`KEEPER_PRIVATE_KEY`, or the quoter
  key when unset). `GET /api/cron/settle?dry=1` shows what is due.
- When `RPC_URL` refuses, the keeper moves on to `RPC_FALLBACK_URL` (by default
  GIWA's standard endpoint `https://sepolia-rpc.giwa.io` after a GIWA
  `RPC_URL`; `none` turns it off). On 4 December 2026 the public Flashblocks
  endpoint answered every keeper run from 08:02 to 10:48 UTC with `-32016 over
  rate limit`, and the Friday fixing waited 90 minutes for a user to settle it
  ([EARN-INCIDENT-2026-12-04.md](EARN-INCIDENT-2026-12-04.md)).
- The server's reads (quote checks, wallet-room, `/api/health`, sign-in) use
  the same endpoint list (`web/lib/desk/readPool.ts`). An endpoint that refuses
  is left alone for 5 seconds while the next one answers; nothing is retried on
  the endpoint that refused. A metered fallback (a host that is not GIWA's) is
  used for reads only within `RPC_READ_METERED_PER_MIN` requests a minute per
  process, 0 by default, so users' traffic cannot spend the keeper's provider
  quota unless an operator sets it. `checks.chain.reads` in `/api/health` counts
  requests and refusals per endpoint role since the process started. After the
  12 December 2026 restart the Flashblocks endpoint refused these reads with
  `over rate limit` from 13:30 to 13:36 UTC, and quote checks and wallet-room
  polls failed in that window while the keeper kept settling.
- `RPC_READ_URL` (server-only, comma-separated) puts a provider for these reads
  in front of that list, role `dedicated` in `checks.chain.reads`. GIWA's public
  endpoints limit requests per client IP, and every server read leaves from
  one shared IP; on 20 December 2026 about 15% of health checks failed with
  `No RPC endpoint free.` A dedicated endpoint is never budgeted, and when it
  refuses or runs out of quota it rests while GIWA's endpoints answer, as
  before. The keeper's sends, its reads and its position scan keep `RPC_URL` and
  `RPC_FALLBACK_URL`. Only a scan started by a reader (health, the settlement
  queue, a dry run) when no recent one is kept goes through these reads. Unset,
  nothing changes.
- Historical proof availability depends on the Hermes service and the adapter's
  pinned guardian set. Do not assume indefinite retention or compatibility;
  fetch and settle promptly, and monitor failures.

## Early access administration and X operations

The following material was moved from the original README. Its dollar figures
are **legacy planning estimates**, not a verified current X tariff. Check the
Developer Console's current pricing and spend before planning a campaign.

X API credit exhaustion (402) prevents X checks from completing. Monitor the
Developer Console balance and configure spend alerts before inviting a group.
The old README estimated $0.005 per returned post, $0.001 per owned follower
read, $0.025 for a five-like check and about $180 for 5,000 people doing one of
each check. Profile-read billing was not established in that estimate. These
figures are retained for context only; do not treat them as current prices or
assume profile reads are free. A failed or refunded local verification attempt
does not refund API resources already read.

The like and repost steps ask for the post in `X_POST_ID` (`web/lib/site.ts`).
X's own list of who liked a post stops at 100 people and is not billed as an
owned read, so likes are read from each person's side instead.

The follow check keeps a copy of @Writ_Fi's followers in the database. The
first check reads the whole list once; after that only the newest followers are
read, at most once a minute across all servers and within `X_DAILY_READ_LIMIT`
followers a day (`0` stops the reads). A read cut short (an X error, the daily limit) stores nothing
and the next one starts over; a full read that cannot
finish resumes where it stopped. Reading your own followers is an X "owned
read"; the legacy estimate for 10,000 followers was $10. Check current billing
before a full scan. Post, like and repost checks share a limit of 20 paid reads per
wallet a day.

Storage is Postgres (`DATABASE_URL`); without it, local development runs an
embedded Postgres in `web/.data`. The public board shows shortened wallets only.
`/early/admin` (with `EARLY_ADMIN_TOKEN`) lists everyone with full wallets, X
accounts and inviters, and downloads a CSV. To take an account off the board,
set `hidden = true` on its `early_users` row.

### Task configuration and contests

- `EARLY_TESTNET_QUEST=on` enables position WP. Current daily limits and counting
  rules are in the [public campaign document](EARLY-ACCESS-CAMPAIGNS.md).
- `NEXT_PUBLIC_EARLY_TRADE_TIERS` (build time, optional) changes the extra-position
  tiers, written as count x WP in order: the default is `2x50,8x40`. The daily cap
  is the sum of the counts. An invalid value is ignored and the default holds.
  The page and the server read it at build, so a change takes a redeploy with the
  variable available at build time; positions already counted keep their WP.
  Update the campaign document with it.
- `NEXT_PUBLIC_EARLY_TRADE_TIERS_FROM` (build time, optional, `YYYY-MM-DD`) is the
  UTC day the tiers start, at 00:00 UTC; the default is in `tradePoints.ts`
  (`DEFAULT_TRADE_TIERS_FROM`). Before it, extra positions earn 50 WP each, 10 a
  day, and the page shows both rules with the start day. Deploy before that day.
- `EARLY_FINAL_WAVE_POST` selects the final-wave announcement at runtime. Until
  configured, the task is hidden and verification is disabled. It accepts the
  @Writ_Fi status URL, an `x.com/i/status/` URL, or a post id; another task's post
  cannot be reused. Parsing is not verification of the post's author on X.
- Configure the contest challenge and UTC closing time in `/early/admin`.
  New or reloaded pages see saved configuration within ten seconds. Signed-in
  open pages refresh every 30 seconds; signed-out pages need a reload.
- Contest entries are saved exactly as sent. Only valid absolute HTTP(S) URLs
  are clickable; other values remain text. Admin list and CSV retain the raw
  input. Treat spreadsheet formula prefixes (`=`, `+`, `-`, `@`) as untrusted
  data when opening CSV exports.
- Contest submission credits no points automatically. Review entries, select
  winners, give WP using the gift tool and send any test-token reward separately.
  Gift identifiers are part of replay protection: reuse the campaign's identifier,
  not a fresh name for a retry. Preview the exact recipient list before applying.

### Weekly path

A trial, and its rules may still change. What is paid today is not affected by it:
it is off unless `EARLY_WEEKLY` is set, and in `shadow` it pays nobody. No page
shows it in this version. The first start after a deploy only adds its
empty tables (`early_week_*`). The settings are in `web/.env.example`, the rules
in `web/lib/early/weekly.ts`.

Once it is set, every setting has to be said, `none` for what is not wanted. One
that is left out, misspelt or unreadable is refused by its name, by `finalise` and
by `POST /api/early/admin/week`, and no week is worked out: nothing is ever assumed
instead. The settings in force are one line in both answers, and each
week keeps the line it was worked out with (`early_week_runs.settings`, `inForce`),
with how many wallets each list had and its fingerprint (`lists`).

What it does. A week is named by its Friday and runs from the Saturday before,
00:00 UTC, to the end of that Friday. An option opened at least 72 hours before
the fixing and carried to settlement completes it (60 WP). A visit to Portfolio
on a later day (30) and the week's task (30) add to a completed week only. The
second completed week brings a start bonus (200), once, and not to a wallet that
was credited the 200 WP of the first position before (`testnet` in
`early_quests`): nobody gets both, whichever comes first. An inviter gets 10% of
what a friend's week paid, not of the start bonus, up to 500 WP a season, when
both are proven; this is beside the pool and the caps. A position closed before
its fixing completes nothing.

Who pays a week. One fund, decided in one place (`placeOf` in
`web/lib/early/weeklyCalc.ts`): the first line that fits holds, whatever else is
true of the wallet, so nobody is paid from two limits in one week.

| | The wallet | Paid from |
| --- | --- | --- |
| 0 | one of the team's own | nothing: it is no user |
| 1 | said by a person to be unproven | the pool |
| 2 | on `x_list` or `path_b` | in full (or its cap, if one is set) |
| | `manual` | the weekly limit of `manual` |
| 3 | on `path_a` | the weekly limit of `path_a`, also with an X account linked |
| 4 | an X account made before `EARLY_WEEKLY_X_BEFORE` linked, and not after the week's check | from its second completed week the weekly limit of `new_x` |
| 5 | on `early`: a closed list of wallets with no proof that were here before | the weekly limit of `early`; no invites count, either way |
| 6 | any other | the pool |

`manual`, `path_a`, `new_x` and `early` take part only where a cap is set for
them; without one the wallet goes on to the next line. A wallet on `early` with
such an X account is therefore paid as `early` for its first completed week and as
`new_x` from its second; one on no list, from the pool and then as `new_x`.
A wallet marked `review` has the line it would have without the mark, and waits.

The team's own wallets (`web/lib/early/wpTeam.ts`) are marked in the database, by
`public.writ_is_team_wallet(text)`, which an operator's SQL makes; until it exists
nobody is marked. The mark is a label and no sanction. It is looked at first, also
again when a wallet is paid: such a wallet has a row that says `team` and takes no
part in any limit, joining week, list, invite or total. A list with one on it is
refused. Each week keeps how many were left out and their fingerprint
(`settings.team`).

With `EARLY_WEEKLY_POOL_BY=joined` the pool goes in equal parts to the weeks its
wallets joined in. What one part is not asked for goes to the others.

Positions are sent in by a job of its own (`web/scripts/week-positions.mjs`), on an
endpoint that is not the keeper's; around Friday's settlement it does nothing. Before
a week is worked out, a check done elsewhere can name wallets a person should look
at (`POST /api/early/week/check`). What it looks at is not part of this repository.
A week is worked out once it is over and its positions have settled
(`POST /api/early/week/finalise`), and nothing is paid before a person has approved
it. Running it again, or twice at once, pays nobody twice:
`web/tests/weekly-races.test.mjs` checks that on a real Postgres.

Shadow. `shadow` works weeks out from the same records and keeps them for the
team. It pays nobody, changes no page and stops nothing: the earlier rules go on
paying beside it. It adds nothing to the keeper or to the site's chain reads; the
positions come from the job, on its own endpoint.

- Only positions opened since `EARLY_WEEKLY_FROM`'s Saturday count. Set to the
  first compared week it would miss those that are open already, so set it some
  weeks back, to a Friday whose Saturday is before the oldest open position, and
  the job's first block before that. The first compared week goes in
  `EARLY_WEEKLY_SHADOW_FROM`: what the earlier rules paid until its Saturday
  counts as paid, what they pay later beside the shadow does not. For `live`,
  choose `EARLY_WEEKLY_FROM` anew; `EARLY_WEEKLY_SHADOW_FROM` is then not read.
- Nobody is told of the visit or the task. With the build made with
  `NEXT_PUBLIC_EARLY_WEEKLY=on` the visits people make anyway are noted.
  The task is not shown, so leave it out: the results are a floor, and what everyone doing both would add is worked out beside it.

Back, fastest first: stop the job; unset `EARLY_WEEKLY` and restart (its routes
are gone and nothing is noted any more); put the site version before it back. The
`early_week_*` tables can stay: nothing else reads them, and no balance was
changed by any of it, so no backup is needed to go back.

This version is for `shadow` only: no page tells anyone of the weekly path, so it is
not to be set to `live`.

The [controlled beta runbook](BETA-RUNBOOK.md) remains the detailed reference for
cohort snapshots, limits, runtime variables, safe deploy/restart ordering,
keeper schedules, gifts and going public.
