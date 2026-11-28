# Writ Fi

**Fully collateralized BTC options on [GIWA](https://docs.giwa.io), Upbit's OP Stack L2.**
Live on GIWA Sepolia at [writ.fi](https://www.writ.fi).

A writer names a price and a date. A maker pays them a premium the moment they
sign, in the same transaction that locks their collateral. At the fixing the
option settles on Pyth's BTC/USD price: out of the money, the collateral comes
back; in the money, the two sides trade at the price the writer named.

> Testnet. Unaudited. Test tokens only.

## Products

| Product | Writer locks | Price fixes below the strike | Price fixes above the strike |
| --- | --- | --- | --- |
| Cash-secured put ("buy BTC lower") | `strike × qty` USDC | writer buys `qty` BTC at the strike | USDC returned |
| Covered call ("sell BTC higher") | `qty` BTC | BTC returned | writer sells `qty` BTC at the strike |

Settlement is physical. There is no partial payout, because the promise is a
price rather than a difference: a writer who says "I would buy at 78,000" gets
BTC at 78,000. Exactly at the strike neither side is assigned.

Expiries are Fridays at 08:00 UTC, the weekly fixing Deribit uses for BTC
options, so makers can hedge a Writ position with a listed one.

## How it works

**Quoting.** Makers hold their own balances in the contract and sign their own
quotes. `/api/rfq` asks every maker for the same trade, waits two seconds, drops
any bid whose signature, fields or backing do not check out on-chain, and returns
the best premium. The in-house maker prices with Black-Scholes on Deribit's mark
implied volatility (interpolated in total variance for expiries Deribit does not
list), falling back to a parametric surface when Deribit is unreachable, and bids
a spread below fair value. Before signing it checks everything the contract
would: the expiry grid, tenor bounds, out-of-the-money strike, size limits, the
maker's per-BTC premium cap, and that the maker's free balance can back the
position and pay the premium.

**Why GIWA.** A signed quote has two weaknesses: it goes stale, and it can be
front-run. GIWA's Flashblocks preconfirm in about 200ms, so quotes live 20
seconds; and GIWA has no public mempool, so nobody can see a quote and trade
ahead of it.

**Settlement.** `settle()` and `settleMany()` are permissionless. They read the
unique first Pyth tick at or after the fixing (its previous tick must be before
the fixing), so the caller cannot pick a price and settling later never changes
the result. A Vercel cron (`vercel.json`, 08:05 UTC daily) runs the keeper in
`web/lib/desk/keeper.ts`, which settles every expired position one expiry at a
time. Anyone can also settle from the Portfolio page.

**The oracle on GIWA.** Since late August 2026 Pyth signs updates with a new
guardian set and data source. Pyth upgraded its own contracts on Ethereum, Base,
Arbitrum and Optimism (version 1.4.6) but not the one on GIWA Sepolia, which
rejects every current update. `PythAccumulatorAdapter` verifies updates itself:
the accumulator format, at least `n/2 + 1` of the five guardian signatures Pyth's
current receiver accepts (read from its Wormhole receiver on Ethereum and Base),
the Pythnet emitter, and the Merkle proof of each price. Its parameters are fixed
at deployment, with no owner. It returned the same price as Pyth's own upgraded
contract on all 14 real updates it was compared on (an Ethereum Sepolia fork).

## Trust assumptions

- Makers are allowlisted by the owner. Only a maker can rotate its own signing
  key, and a maker can cap the premium per BTC any of its quotes may pay, which
  bounds what a leaked hot key could give away.
- A new oracle takes effect only after a one-day on-chain notice
  (`proposeOracle`, then `acceptOracle`).
- If no verifiable price exists for a fixing, the owner can settle manually,
  but only after `fallbackDelay` (at least one day, three by default).
- `pause()` stops new positions only; settlement and withdrawals keep working.
- During the controlled beta (`COMING_SOON=true`) this app quotes only a wallet
  signed in on Early access, asking for itself, and on the team or cohort list.
  The cohort's limits (size, positions per wallet, the maker's floors) live in
  the memory of one app process and rest on quote nonces the contract takes
  once. That is server policy: the contract stays permissionless. See
  [docs/BETA-RUNBOOK.md](docs/BETA-RUNBOOK.md).

For mainnet the owner should be a multisig (`OWNER` in the deploy script hands
ownership over), and the quote and keeper keys should move to a KMS.

## Repository

```
contracts/  Foundry. WritOptions (market), PythAccumulatorAdapter (oracle for
            GIWA), PythAdapter (for chains with an upgraded Pyth), test tokens.
            forge test: 83 tests, several against real Hermes updates.
web/        Next.js app and the desk API in one deploy:
            /earn, /positions, /api/{market,rfq,quote,settlement,health},
            /api/cron/settle (keeper), /early (early access list).
docs/       Pitch deck, one-pager and testnet evidence.
```

Contract addresses live in `web/lib/deployments.ts`, not in env vars: a new
deployment is one commit, and the browser and the server cannot disagree.

## Current deployment (GIWA Sepolia, chain 91342)

| Contract | Address |
| --- | --- |
| WritOptions | `0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2` |
| PythAccumulatorAdapter | `0x3B47e405e8195F5528958f568a48c6C723a9E5BD` |
| TestUSDC (6 decimals, faucet) | `0x0b76264Bb1eD80e5FB219828464d0C809567e309` |
| TestBTC (8 decimals, faucet) | `0xD23c5fA0f4029874be6338fdaDC66e81709DAbFf` |

What has settled on it so far, checked from the chain:
[docs/TESTNET-EVIDENCE.md](docs/TESTNET-EVIDENCE.md).

The first deployment (`0xd2f64c2fd06AA6B8c295d7C37CE6459D89B4f7B0`) is retired:
its oracle adapter cannot verify updates from Pyth's current guardian set.

| GIWA Sepolia | |
| --- | --- |
| RPC (Flashblocks) | `https://sepolia-rpc-flashblocks.giwa.io` |
| Explorer | `https://sepolia-explorer.giwa.io` |
| Gas faucet | <https://faucet.lambda256.io/giwa-sepolia> |
| Pyth BTC/USD feed | `0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43` |

## Develop

```bash
cd contracts && forge test          # contracts
cd .. && pnpm install && pnpm dev   # app on http://localhost:3000
pnpm abi                            # regenerate web/lib/abi.generated.ts after a contract change
```

Without `QUOTER_PRIVATE_KEY` the app signs with the published anvil dev key in
development and refuses to start in production. `web/.env.example` lists every
variable. To run against a local fork, start `anvil --fork-url
https://sepolia-rpc.giwa.io --chain-id 91342` and set `RPC_URL` and
`NEXT_PUBLIC_RPC_URL` to it.

## Deploy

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
  ([docs/BETA-RUNBOOK.md](docs/BETA-RUNBOOK.md)).
- Going public: with `COMING_SOON` unset the site is public. `/` is the landing
  page, Earn and Portfolio open to everyone, and any wallet is quoted with no
  sign-in. Every quote is held against the maker's shared capacity, so two
  writers are never quoted the same room. By decision, the public has no size
  cap and no per-wallet limit on Friday fixings. Short tests are open to all,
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
  feed, chain, maker signer, pause, positions still unsettled
  `KEEPER_OVERDUE_MIN` minutes after their fixing (30 by default), a keeper
  holding less than `LOW_KEEPER_WEI`, in wei, default 1000000000000000 = 0.001
  ETH); point an uptime monitor at it. It also shows the keeper's last run in
  this process and the beta's state, neither of which changes the status.
- The keeper needs a little ETH on its key (`KEEPER_PRIVATE_KEY`, or the quoter
  key when unset). `GET /api/cron/settle?dry=1` shows what is due.
- Hermes keeps about two months of history, and an update stops verifying once
  the guardian set that signed it expires. Settle within days, not weeks.

## Early access

`/early` is the pre-launch list the first users are picked from. People sign in
with a wallet (one Sign-In with Ethereum signature, no transaction), complete
steps for Writ Points, and invite friends with `writ.fi/r/<code>` links.

| Step | Points | How it is checked |
| --- | --- | --- |
| Join Early Access | 100 | First sign-in |
| Follow @Writ_Fi on X | 100 | The linked X account must be in @Writ_Fi's follower list, read with the X API as @Writ_Fi. Checked when the account is linked and again on request |
| Post about Writ on X | 100 | Looked up once with the X API: the post's author must be the linked X account (by user id) and the post must carry the person's invite link. A post counts for one wallet |
| Like our post on X | 100 | Read from the person's 5 newest likes: one more Sign in with X, with `like.read`, on the linked account. The token is revoked straight after |
| Repost our post on X | 100 | X's recent search finds the repost from the linked X account (by user id). It reaches back seven days |
| Read Options, Rewritten | 200 | The article is opened from the page (noted on the account), one question is answered right on the server, and the like on the post carrying the article is read like the like step |
| The First 50 Are In | 50 | The beta announcement post, all three checked in one go: the like read like the like step (one more Sign in with X, `like.read`, 5 newest likes), then the repost and a direct reply to the post (its `replied_to` is the post; a reply to a comment does not count) found with X's recent search from the linked account (by user id, seven days back). The reply search reads the account's replies in the conversation newest first, at most 3 pages of 10; when more are left unread it says the check could not finish, not that there is no reply. When the like is missing the two searches are not made |
| The Final 200 Are In | 50 | The final beta wave's announcement (the new post quoting the first wave's), checked exactly like The First 50 Are In, on a different post. That post is read at runtime from `EARLY_FINAL_WAVE_POST` (its link or id), so it can be set once the post is live; until then the step is not listed on the page and cannot be verified. The setting is read as text only, with no X call: a link must name @Writ_Fi (or be the `x.com/i/status/` form, which names no account), and the id must not be a post another step already uses, such as the quoted first-wave post. Who wrote the post is not checked: X opens a status link whatever account it names, and a bare id is taken as given |
| Explain a BTC option to a friend | contest | An X contest. It shows once its challenge post is set in `/early/admin`, with no deploy: pages opened or reloaded after the save show it within ten seconds, and a page already open on its next refresh (every 30 seconds once signed in) or when reloaded. It takes entries until the closing time set there. People quote the challenge post with their answer and invite link, then send the link to their quote post: one entry per wallet and per X account, with no edit or delete. The entry is saved exactly as sent; nothing is checked, not the domain, not the challenge post, nothing on X. Pages make it a link only when it is an absolute http(s) URL and show anything else as plain text; the list and the CSV keep the text as sent. The step credits nothing: the team reviews the entries in `/early/admin` (list and CSV), picks the winners, gives their WP as a gift and the USDC by hand |
| Write your first option | 200 | `getWriterPositionIds` on the market; closed until `EARLY_TESTNET_QUEST=on` |
| Every additional position | +50 each, up to 10 a day | Same switch. Counted once per position (chain, contract, position id) in `early_trades`: right after an opening from its own `OptionWritten` log, and from `getWriterPositionIds` when Early access opens. Puts and calls alike; approvals, faucet claims, settlements and failed transactions write no position. A wallet is credited for at most 10 extra positions a UTC day, by the day each one is counted (checked), not the day it was opened: positions opened on different days and checked together all count on that day. Past that a position is counted with no WP (`credited` false) and never earns later. Positions counted before the limit stay credited |
| Bring the Signal | see below | Per qualified referral, scored once from the friend's X profile snapshot |

An X account is linked to a wallet with Sign in with X (OAuth 2.0 with PKCE,
read-only). At sign-in the site reads the X profile once (id, username,
followers, account creation date, verified) as a snapshot, then revokes the
token. Identity is the X user id: one X account per wallet and one wallet per X
account. A wallet can switch X accounts until an X step is credited or its own
referral is decided. The X steps stay closed until the `X_*` keys are set.

### Bring the Signal (referrals)

A friend who arrived through someone's invite link qualifies once they have
signed in with a wallet and linked an X account that is at least 30 days old.
The first invite link a visitor arrives with is the one that counts, and the
inviter cannot change after sign-in. Qualification is decided once, when the
friend links X, and written to `early_referral_rewards` (keyed by the friend, so
it cannot pay twice) together with the snapshot it was scored from:

- 120 WP base, on each of the inviter's first 10 qualified referrals
- Audience Signal Bonus by the friend's followers, highest tier only: 500+ 50,
  2.5K+ 150, 10K+ 350, 25K+ 750, 100K+ 1,500, 500K+ 3,000, 1M+ 5,000
- 75 WP if the friend's X account is verified

Signal Bonuses have no referral limit, so a strong account still pays after the
first 10. An account under 30 days old is recorded as `account_too_new` and pays
nothing; the friend can still use early access. A follower count that changes
later does not rescore the referral.

X bills per resource and stops answering (402) when the credit runs out, which
stops every X step. A post lookup is about $0.005 and follower reads $0.001 each
(owned reads). A like check is about $0.025, five posts at $0.005, because X bills
each post a likes page returns, and a repost check about $0.005, or nothing when
no repost is found. Sign-in profile reads have not appeared on the bill so far.
For 5,000 connected people that is roughly $180 with one check of each; keep the
credit topped up and set spending alerts on the X developer account.

The like and repost steps ask for the post in `X_POST_ID` (`web/lib/site.ts`).
X's own list of who liked a post stops at 100 people and is not billed as an
owned read, so likes are read from each person's side instead.

The follow check keeps a copy of @Writ_Fi's followers in the database. The
first check reads the whole list once; after that only the newest followers are
read, at most once a minute across all servers and within `X_DAILY_READ_LIMIT`
followers a day. A read cut short (an X error, the daily limit) stores nothing
and the next one starts over, so nobody is skipped; a full read that cannot
finish resumes where it stopped. Reading your own followers is an X "owned
read", $0.001 per follower, so a 10,000-follower account costs about $10 to
read in full. Post, like and repost checks share a limit of 20 paid reads per
wallet a day.

Storage is Postgres (`DATABASE_URL`); without it, local development runs an
embedded Postgres in `web/.data`. The public board shows shortened wallets only.
`/early/admin` (with `EARLY_ADMIN_TOKEN`) lists everyone with full wallets, X
accounts and inviters, and downloads a CSV. To take an account off the board,
set `hidden = true` on its `early_users` row.

## License

MIT
