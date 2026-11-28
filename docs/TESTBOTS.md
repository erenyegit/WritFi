# Internal test wallets (testbots)

`web/scripts/testbots` runs our own test wallets on GIWA Sepolia without a
browser. Each wallet signs in on Early access and asks `/api/rfq` for a firm
quote, as the desk's ticket does. It then checks the quote, signs `writeOption`
and sends it itself. It follows the position to expiry, sees the keeper's
settlement and writes its next one.

These wallets are internal. They earn Writ Points like any wallet, by the same
paths, but stay off the public WP board, and they are kept out of user metrics,
the cohort and the numbers we report. They never count as a user's referral:
see [How they stay out of the numbers](#how-they-stay-out-of-the-numbers).

## What each wallet does

The behaviour follows the wallet's place in the keystore (`lib/strategy.mjs`),
so a restart keeps it.

| Profile | Writes | At once | Expiry | After a settlement |
| --- | --- | --- | --- | --- |
| put-sprint | cash-secured puts | 2 | the earliest allowed | the next one within 20 s |
| call-sprint | covered calls | 1 | the earliest allowed | within 20 s |
| switch-sprint | put, then call, in turn | 1 | the earliest allowed | within 20 s |
| put-steady | puts | 1 | any short expiry within the hour | rests 2 to 10 minutes |
| call-pair | covered calls | 2 | any short expiry within the hour | rests 1 to 5 minutes |
| mixed-relaxed | put or call at random; 15% on the next 08:00 UTC fixing | 1 | spread | rests 10 to 40 minutes |

Wallets 1 to 6 take these profiles in order, wallets 7 to 12 again, and so on.

**Size.** Whole 0.0001 BTC lots, up to the beta's `BETA_MAX_QTY_BTC`, each at
least the contract's minimum notional (10 USDC). At today's price that means
0.0002 or 0.0003 BTC.

**Strike.** Out of the money, inside the short expiry's 2% band around spot,
in tens of dollars. A strike close to expiry sits nearer spot, where the maker
still pays a premium. After a "premium rounds to zero" refusal, the next try
stays within 0.5%. A fixing takes a listed strike near spot.

**Expiry.** "The earliest allowed" is read, never assumed: the contract's
`minTenor`, plus the quote service's 120 s headroom, plus 60 s of margin. Short
expiries sit on a common grid (`--align`, 5 minutes by default), so the keeper
settles many positions in one transaction.

**Open positions.** At most the server's `BETA_MAX_OPEN` per wallet, read from
`/api/beta/status`. The two-position profiles (put-sprint, call-pair) need it at
2 or more; at 1 they hold one position each, and the status page marks them
"(server 1)". The bots never change it.

**Collateral and gas.** Collateral comes from the test tokens' own faucets
(2,000 USDC and 1 BTC per claim, once every 8 hours), and each token is
approved once. A wallet short of one collateral switches sides when its profile
allows; otherwise it waits for the faucet. A wallet without gas waits and says
so, and starts by itself once it has some.

**Settlement.** The keeper settles, as for everyone. The wallet notes the
settlement transaction and how the position ended:

- expired: collateral back, premium kept;
- assigned: BTC bought (a put) or sold (a call) at the strike.

**When the site says wait.** A "wallet limit" or "capacity" refusal waits for
a settlement. Rate limits, the restart guard and a closed beta wait and retry.
Every refusal and failure is journaled with its reason, and with its
transaction when there is one.

New positions also pause while the market is paused or the maker is not
quoting. They pause too when the maker's free balance would fall under
`--reserve-usdc` / `--reserve-btc` (1,500 USDC and 0.2 BTC by default), so real
users keep their room, and when `--max-open` positions (30) are open or being
written across the wallets.

## Safeguards

- **One process per state directory** (`lib/lock.mjs`). A lock file holds the
  process id, its machine and a heartbeat renewed every 20 s. A second process
  refuses to start while the first is alive on this machine, however late its
  heartbeat (a loaded machine slows a process down; it does not stop it), or
  while its heartbeat is fresh on another machine (another container on a
  shared volume). On the same machine, a lock whose process is gone is taken
  over at once. A lock with the starting process's own id may be an earlier
  run's or another container's with the same hostname (in a container every
  start is pid 1), so, like a lock from another machine, it is taken over only
  after 90 s of silence.

  The owner checks, by a token of its own, that it still holds the lock: at the
  start of every round, before every transaction and at every heartbeat. A
  process that has lost it asks for no quote (a quote holds one of the wallet's
  slots on the server), sends nothing more and stops.
- **Another sender pauses the wallet.** Two processes with different state
  directories are not stopped by the lock. A wallet pauses, and does nothing
  more until restarted, when any of these shows another sender:
  - its next nonce is not the one this process expects;
  - its pending transaction's nonce was used by another transaction;
  - at start, the mempool holds transactions from it that no pending record
    knows;
  - a position appears that this process did not write.
- **Every transaction is on disk before it is broadcast** (`lib/pending.mjs`).
  The record holds the hash, nonce and signed bytes; a signed transaction holds
  no key. A broadcast drops its record only when the node refused the
  transaction outright (no funds for gas, a nonce already used, a fee too low).
  A timeout or a dropped connection proves nothing: the transaction may be out
  there, so the record stays. While a wallet has one, it starts nothing new:
  after a timeout, a crash and a restart alike. The chain settles the record:
  - mined or reverted, from its receipt;
  - sent again while the node has lost it and it can still land;
  - given up once it cannot land (a write past its quote's deadline, or 30
    minutes unknown), and its nonce is used again;
  - its nonce used by another transaction, which pauses the wallet.
- **The maker's room is shared** (`lib/capacity.mjs`). A write takes its share
  before its quote, in one synchronous step:
  - a put takes BTC, a covered call the strike in USDC, and each takes the
    most the maker's cap allows for its premium;
  - every write in flight and every position mined since the last chain read
    counts;
  - wallets acting at once never take the maker under the reserve, nor past
    `--max-open`;
  - a wallet that switches sides for room holds the share of the side it
    writes, and its pending record keeps that share across a restart.

  Real users' positions show in the next read, every 15 s. The server's own
  `BETA_FLOOR_USDC` / `BETA_FLOOR_BTC` stay the hard floor underneath.
- **The journal survives a crash.** Each line is flushed to disk before the bot
  goes on. A line cut short is skipped on its own, and nothing written after it
  is lost.

## How they stay out of the numbers

`INTERNAL_WRITERS` on the web app lists the wallets.

| Where | What happens to them |
| --- | --- |
| Quotes (`web/lib/desk/access.ts`) | Quoted exactly like the cohort: its size cap, open-position limit, maker floors and short expiry, while `BETA_STATUS=open`. They are not cohort members, and `BETA_WRITERS` stays the snapshot. |
| Early access | Their accounts are created hidden, with no referrer. An account a wallet already had is hidden at its next sign-in. They never appear on the WP board or in its count. |
| Writ Points | Earned like any wallet's, by the same paths (`web/lib/early/store.ts`): the join step, quests, positions and gifts. The bot counts each position for points right after writing it, as the desk's ticket does, and the status page shows each wallet's total. They are never anyone's referral, even through a user's link, so no user's points grow through them. |
| `/early/admin` export | An `internal` column says yes; the rank column says "internal". |
| `cohort-snapshot.mjs` | An `internal` row is left out like a hidden account. |
| `beta-count.mjs` | `--internal <file>` (or the baseline's `internal` list) leaves them out of every count and reports their positions apart. |
| `/api/health` | `beta.internal` counts them; `beta.members` is the cohort alone. |

Their positions are public on chain like any other. Leave them out of reported
figures with `beta-count.mjs --internal`, or by their addresses.

## Setting it up

1. **The web app** (once, with this code deployed): set `INTERNAL_WRITERS` to
   the wallets' addresses, comma separated, then redeploy as BETA-RUNBOOK says,
   with both keeper tasks off around it. Step 2 prints the line.
2. **The keys**, on a trusted machine. Paste each key at the prompt; nothing is
   shown, and an empty line ends the list:

   ```bash
   node web/scripts/testbots/keys.mjs add
   ```

   Or read them from a file you already have, and delete that file afterwards:

   ```bash
   node web/scripts/testbots/keys.mjs add --from ~/path/to/keys.txt
   ```

   It asks for a passphrase of at least 12 characters, twice. It writes
   `~/.writ-testbots/keystore.json`, readable by you only, and prints the
   `INTERNAL_WRITERS=` line, also saved as `~/.writ-testbots/addresses.txt`.
   `keys.mjs list` shows the addresses again; `keys.mjs check` tests the
   passphrase.
3. **Gas.** This shows every wallet's ETH, USDC and BTC, whether its faucets are
   open, and which ones need GIWA Sepolia ETH:

   ```bash
   node web/scripts/testbots/bot.mjs check
   ```

   About 0.0001 ETH keeps a wallet going for days: a write costs about 0.000002
   to 0.00001 ETH.
4. **Run.** It asks for the passphrase, writes the wallets' first positions and
   keeps going. The status page is at http://127.0.0.1:4100/. Ctrl-C stops new
   positions; open ones stay on chain and settle as usual:

   ```bash
   node web/scripts/testbots/bot.mjs run
   ```

### On the server (Coolify), to run around the clock

A second application from this repository, with Dockerfile
`web/scripts/testbots/Dockerfile` and build context the repository root.

| Setting | Value |
| --- | --- |
| `TESTBOTS_KEYSTORE_JSON` (secret) | The keystore file's content, as is or base64 |
| `TESTBOTS_PASSPHRASE` (secret) | Its passphrase |
| `TESTBOTS_STATUS_TOKEN` (secret) | A long random hex string, for example from `openssl rand -hex 32` (a `+` would read as a space in the link). The page then answers at `/?token=<it>` |
| Persistent storage | A volume at `/data`, for the journal and the sessions |
| Port | 4100, with a domain only if you want the page from outside |

Both secrets together open the keys. Anyone who can read this application's
environment can therefore use the wallets: give it to the team members who may.

## Watching it

- **The status page:** each wallet's balances, Writ Points, open positions and
  current state; every position with its write and settlement links and how it ended;
  every problem with its reason and transaction. `/status.json` is the same as
  data.
- **The report:** a Markdown summary of the same, from the journal:

  ```bash
  node web/scripts/testbots/bot.mjs report
  ```

- **The journal:** `~/.writ-testbots/state/journal.jsonl` (`/data` on the server),
  one line per event.

## Restarts

The chain is the record. On start every wallet reads its positions back
(`getWriterPositionIds`) and carries on:

- open positions are followed to settlement, and free slots are filled;
- a transaction in flight when it stopped is settled from its pending record
  first, and keeps its share of the maker's room meanwhile;
- a write mined while it was down is journaled with its transaction, and if it
  has settled since, as settled too: its slot is free again;
- sessions are kept in the state directory, so a restart does not sign everyone
  in again.

A stop (Ctrl-C, or SIGTERM from the container) writes nothing new and lets a
send in flight finish. If the process is killed first, the pending record and
the lock cover the gap. A restarted container, or a new one on the same
volume, waits up to 90 s for the old heartbeat to stop, unless the old process
released the lock on its way out.

## The code

| File | What it does |
| --- | --- |
| `bot.mjs` | The commands (`check`, `run`, `report`), the process: lock, heartbeat, status page, stop. |
| `keys.mjs` | The keystore: `add`, `list`, `check`. |
| `lib/engine.mjs` | One round: read every wallet and the maker's book at one block, settle pending transactions, let each wallet take its next step. |
| `lib/strategy.mjs` | The profiles: side, expiry, strike and size. |
| `lib/pending.mjs`, `lib/capacity.mjs`, `lib/lock.mjs`, `lib/journal.mjs` | The safeguards above. |
| `lib/site.mjs`, `lib/chain.mjs` | Early access sign-in, the quote and the trade count; the contract's reads and the RPC. |

`pnpm test` in `web` runs them with the rest of the unit tests. The main flow
runs round by round against a stand-in chain and site that take the bots' real
signed transactions (`web/tests/helpers/fake-world.mjs`): a broadcast without an
answer, one the node refused, a write mined and settled while the bot was down,
a side switch for room, a lock lost between rounds and in the middle of one.
No chain, no network, and no keys but Anvil's published dev keys.

## The keys

- Each key is encrypted with AES-256-GCM under a key that scrypt derives from
  the passphrase (N = 2^17), with the wallet's address as associated data. A
  wrong passphrase fails; it never opens to garbage. The file holds the
  addresses in the clear, and nothing else readable.
- Keys and the passphrase are read from the terminal without echo. They are
  never printed, logged, written in the clear or sent anywhere. The bot only
  sends signed transactions to the RPC and signed messages to the site.
- These are testnet wallets. Do not reuse their keys for anything that holds
  value.

## Costs to watch

- **The keeper** pays one `settleMany` per due expiry, about 0.000005 ETH at
  recent gas prices. The expiry grid keeps that to at most one per grid step
  (12 an hour at 5 minutes). Watch `keeperEth` on `/api/health` and top it up
  from the faucets.
- **The maker** pays every premium in USDC, a few cents to a few tenths of a
  cent each. It also holds what it may owe. The reserves stop new bot positions
  before real users run short. Top it up as BETA-RUNBOOK says.
- **Pyth:** one Hermes update per due expiry, through the keeper.
