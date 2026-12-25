# Early access & Writ Points campaigns

Public reference for Earn's `/early` points programme. **Earn is now in public
beta**; this points programme is not required to trade in the public app and
Trader has its own balances and sessions. Open [Early access](https://writ.fi/early)
for the tasks currently available to your wallet. This document also preserves
past beta-wave and contest rules; listing a task here does not mean it is still
open. [Product overview](../README.md).

## Signing in and identity

Sign in with a wallet using Sign-In with Ethereum: one signature, no transaction.
For X tasks, link an X account through read-only OAuth with PKCE. Identity is the
X user id, not a changeable username: one X account per wallet and one wallet per
X account. An account can be switched until an X task is credited or its referral
qualification has been decided.

At linking, the app takes a snapshot of the X profile (id, username, followers,
creation date and verified status) and revokes the token. Tasks requiring a like
ask for a further X authorization with `like.read` and revoke it after the check.
The public leaderboard shows shortened wallet addresses.

## Tasks

| Task | WP | Rule |
| --- | --- | --- |
| Join Early Access | 100 | First wallet sign-in. |
| Follow @Writ_Fi | 100 | The linked account is found in @Writ_Fi's follower list; checked on linking and on request. |
| Post about Writ | 100 | The linked account authored a post containing its invite link. A post can count for one wallet. |
| Like our post | 100 | The designated post must appear in the linked account's **five newest likes**. Verify before liking more posts. |
| Repost our post | 100 | The linked account reposted the designated post; verify within **seven days** of the repost. |
| Read Options, Rewritten | 200 | Open the article through the task, answer its question and verify the like on the article post. |
| The First 50 Are In | 50, once | Like, repost and reply directly to that beta announcement; all three required. A reply to someone else's comment does not count. |
| The Final 200 Are In | 50, once | Same three actions, on the final-wave announcement rather than the first-wave post. |
| Friday settlement on X | 50, once | Like the settlement post and reply directly to it from the linked account, then submit the reply's link. A reply can count for one wallet; what it says is not judged. |
| December settlements on X | 50, once | Like the December settlements post. No repost or reply is needed. |
| Explain a BTC option to a friend | Contest | Quote the challenge with an answer and invite link, then submit the quote-post link before the displayed deadline. One entry per wallet and X account, no edits or deletion. Submission awards no automatic WP; winners are reviewed by the team. |
| Write your first option | 200, once | Any successful position written by that wallet on the configured Earn contract, including a position opened earlier and already settled. The task must be enabled. |
| Every additional position | From 21 December 2026: +50 each for the day's first 2, +40 each for the next 8 (at most 10 and 420 WP per UTC day). Before: +50 each, at most 10 per UTC day | Successful Earn openings only, with the counting rules below. |
| Bring the Signal | Variable | Qualified referrals, described below. |

Past-wave task names describe their announcements, not access restrictions on
today's public Earn app. Contests and gifts are separate from trading mechanics.

### Like, repost and reply verification

The announcement tasks read at most the five newest likes, then use X's recent
search for the repost and direct reply from the linked account. Search reaches
back seven days; verify within seven days of performing those actions. The
comment's `replied_to` id must equal the announcement id: a nested reply does not
qualify.

Reply verification reads newest first, at most **three pages of ten replies**
from that account in the conversation. If unread results remain, the check is
reported as incomplete, not as proof that no direct reply exists; no WP is given
until all required actions can be verified. A missing like skips the two search
calls. A failed, rate-limited or incomplete check does not award the task.

For contests, the submitted text is stored as sent; submission is not automatic
verification of its author, content or challenge relationship. Valid absolute
HTTP(S) URLs are shown as links; other entries remain plain text.

### Position points

A position is counted once by **chain, contract and position id**, whether put
or call. Approvals, faucet requests, settlements and reverted transactions are
not new positions. Counting happens after opening and when the wallet opens
Early access, so historical positions can be picked up later.

The first position gives 200 WP. From 21 December 2026 (00:00 UTC), additional
positions earn by their place in the wallet's UTC day: the day's first 2 credited additional positions give 50 WP each
and the next 8 give 40 WP each, so at most 10 credited additional positions and
420 WP per wallet per UTC day. The day is the day the position is **counted**, not
opened: positions from different opening days checked together share that day's
tiers and cap. Beyond the cap, a position remains counted with no WP and cannot
earn later. Until then, additional positions give 50 WP each, at most 10 per UTC
day. Each position keeps the WP it was credited with: positions credited before
the tiers (50 WP each) or before the daily cap keep their existing credit. Re-checking or reloading never awards the same position again.

## Bring the Signal

A referral qualifies once the friend signs in with a wallet and links an X
account **at least 30 days old**. The visitor's first invite link is retained,
and the inviter cannot change after sign-in. Qualification is decided once from
the friend's profile snapshot; later follower changes do not rescore it.

| Component | WP |
| --- | --- |
| Base, first 10 qualified referrals per inviter | 120 each |
| Audience: 500+ followers | 50 |
| Audience: 2,500+ | 150 |
| Audience: 10,000+ | 350 |
| Audience: 25,000+ | 750 |
| Audience: 100,000+ | 1,500 |
| Audience: 500,000+ | 3,000 |
| Audience: 1,000,000+ | 5,000 |
| Verified X account | +75 |

Only the highest audience tier applies. Audience and verified bonuses continue
past the first ten qualified referrals. A profile younger than 30 days earns no
referral reward, but its owner can still use Early access.

Operator configuration, API billing, access tokens, CSV exports and award
administration are documented separately in [Earn operations](EARN-OPERATIONS.md).
