# Trader wallet funnel

This is separate from Earn / early-access points. Do not use the Earn
`early-metrics.mjs` results as Trader usage. No first-five invitations have
been sent as part of this work.

## Definitions

- **Logged in (observed):** a wallet passed `private/login` signature and
  authorization checks. HTTP, WebSocket and automatic token renewal use the
  same path; they count once per wallet per UTC day. A refused login does not
  count. This is not a count of wallet-connect clicks or of new human users.
- **First order:** at least one `order_accepted` in the durable matcher log.
  Rejected orders do not count; an accepted order need not fill.
- **First fill:** a positive-lot `fill_confirmed`, for maker or taker. Pending,
  reverted and clipped-to-zero legs do not count. Cancelled/removed maker legs
  are excluded. Repeated confirmation does not add a second day.
- **Returned on another day:** confirmed trades on at least two distinct UTC
  dates (confirmation timestamps from the matcher log, not browser local
  time). A second login or unfilled order alone is not a return trade.

The report is all-time, as of one read-only database transaction. Login
history starts at `login_tracking_since` after the new matcher first starts.
Old order/fill history remains usable, but **historical login activity was
not recorded**. A blank first-login field is unknown before that timestamp;
`logged_in_observed: 0` must not be described as "no one has ever logged in".
Consequently the four totals need not be a monotone funnel during this
transition. New invitees can be tracked after the deployment.

Wallets are grouped by explicit operator-maintained lists: `external`, `team`,
`bot`, `test`; anything else is `unclassified`, never silently an external
user. The configured team maker is always `bot`. Conflicting classifications,
unknown group names and malformed addresses fail the export. These lists
cannot prove that several wallets are distinct people or detect unknown bots.

## Deployment and export

1. Deploy the matcher changes after review. Trader and existing Earn need no
   changes. The existing matcher's database creates `trader_login_days` and
   one tracking-start meta value; existing balances/orders are untouched.
   Logins thereafter write a wallet address and first-login time per UTC day.
   No IP, session key, signature or bearer token is recorded for this feature.
2. Copy `matcher/scripts/trader-wallet-classes.example.json` to
   `/data/trader-wallet-classes.json` in the matcher container. Complete the
   team/test/bot lists and add the five invited wallets to `external` when
   invitations are actually approved. The example is not a complete staff
   inventory. Do not commit the real external-user roster.
3. In the **matcher container's terminal**, run:

   ```sh
   node /app/matcher/scripts/trader-funnel.ts --classes /data/trader-wallet-classes.json
   node /app/matcher/scripts/trader-funnel.ts --classes /data/trader-wallet-classes.json --csv > /data/trader-funnel.csv
   ```

   The summary prints each group's wallet, login, first-order, first-fill and
   return counts. The CSV contains one row per observed wallet with its group,
   first dates, UTC trading days, tracking-start and snapshot time. It is an
   operator export, not a public endpoint. `PORT` defaults to 8790 as in matcher.
   It fails nonzero if no valid report can be produced.
4. Send the external summary to the team; keep the full wallet CSV private.
   Unknown wallets remain in the unclassified row until reviewed. Counts alone
   do not establish why a user dropped out.

The script calls the running matcher through loopback. The export refuses a
non-loopback socket, non-local Host, Origin, forwarded headers, preflight,
missing custom header or non-GET request, and sends no CORS permission. It
never signs a transaction or calls a public metrics URL. **Do not open the
live PGlite directory with a second process** to run SQL. An offline report
can be reclassified with `--input <snapshot.json>`.

## Example (synthetic, not production usage)

Three explicitly external test wallets: two log in, two have an accepted
order, one fills and trades again on the next UTC day:

```json
{"category":"external","wallets":3,"logged_in_observed":2,"first_order":2,"first_fill":1,"traded_on_another_utc_day":1}
```

Test this on local PGlite and a local HTTP server:

```sh
node --test matcher/test/trader-funnel.test.ts
```
