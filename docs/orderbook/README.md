# Writ orderbook prototype (GIWA Sepolia testnet)

An isolated BTC options orderbook: limit orders, partial fills, cancels and
closing before expiry, settled in test USDC. It shares nothing with the live
Writ desk (`WritOptions`, `web/`, its deployments, positions, WP or database).

| Part | Where | What it is |
| --- | --- | --- |
| Contracts | `contracts/src/orderbook/` | `WritTestUSDC` (genesis, faucet, deficit mints only) and `WritClearing` (accounts, sessions, fills, net positions, collateral, settlement, test-deficit vault) |
| Deploy | `contracts/script/DeployOrderbook.s.sol` | New token, new `PythAccumulatorAdapter` instance (60 s window, 1% max confidence), clearing |
| Matcher | `matcher/` | One process: sequencer with a persistent log, reserve, submitter, indexer, pricing, settlement keeper, JSON-RPC + WebSocket API |
| Maker | `maker/` | Reference team maker, an ordinary API client with its own session key; `maker/examples/independent-maker.ts` is a minimal maker for any test wallet ([MAKERS.md](MAKERS.md)) |
| Terminal | `trader/` | Pro terminal (Next.js) |

## Run locally

```bash
anvil --chain-id 91342
cd matcher && node scripts/local-deploy.ts            # deploys and lists series with anvil's public test keys
INDEX_SOURCE=coinbase IV_SOURCE=local_fixture node src/main.ts
cd maker && node src/maker.ts
cd trader && pnpm dev                                  # http://localhost:3100
```

`local-deploy.ts` and the dev endpoints (`dev/*`) refuse a non-local RPC.

Settlement locally: `MOCK_ORACLE=1 node scripts/local-deploy.ts` deploys a
mock adapter, and `PROOF_SOURCE=mock` lets the keeper settle demo series from
the local index (local chain only). With the real adapter the keeper needs
`PROOF_SOURCE=hermes` and `PYTH_API_KEY`. Deploying to GIWA Sepolia:
[DEPLOY.md](DEPLOY.md).

### Local price inputs

Outside a local chain the matcher only accepts `INDEX_SOURCE=pyth` (needs
`PYTH_API_KEY`, sent as a Bearer header) and `IV_SOURCE=deribit`. Where those
are not reachable, a local run can use `INDEX_SOURCE=coinbase` and
`IV_SOURCE=local_fixture`. Both are labelled in the API (`index_source`,
`iv_source = local_fixture_*`) and in the terminal ("Local test feed · not
market data"). A `model` IV never makes a mark valid.

## Tests

```bash
cd contracts && forge test --match-path "test/orderbook/*"          # C1-C32, C17 invariant
cd contracts && forge test --match-contract OracleProofForkTest --fork-url https://sepolia-rpc.giwa.io -vv   # O1
cd matcher && pnpm test                                               # service tests (spawns its own anvil)
cd maker && pnpm test                                                 # the example maker's cleanup against a failing matcher stand-in
cd trader && node scripts/record-p1.ts <out-dir>                      # P1 continuous recording (local stack running)
```

Preview checks (read-only, print no secrets; see [DEPLOY.md](DEPLOY.md)):
`node matcher/scripts/preflight.ts` on the target server before and after the
contract deploy (Pyth, Hermes 7 days back, Deribit, marks, clock, key
balances, proofs against the new adapter), and `node matcher/scripts/health.ts`
after the services start.

## Starting assumptions ("öneri" in the design note)

These are defaults for this isolated testnet prototype only. The team
approved them for the first internal preview demo (29 Nov 2026); they stay
open for later changes:

- Lot 0.01 BTC, tick 1 USDC/BTC; call collateral 2 x K x 0.01, put K x 0.01.
- Session band: sell floor `max(1, ceil(0.5 M))`, buy cap `floor(min(2 M, M + max(0.5 M, 0.005 I)))`.
- Freshness: index 10 s, IV 5 min; a model IV is not valid for the band.
- Short-dated IV before the first Deribit expiry: the nearest valid expiry's IV at the same strike (`*_front`).
- Session 24 h default, 7 days max, 5 keys per account; signed-action deadline at most 1 h.
- Faucet 25,000 per beneficiary per 24 h; genesis 5,000,000; maker deposit 500,000 locally.
- Limits: 10 orders/s per account, 100 open orders, 100 lots per order, 10 maker legs per fill.
- Manual exit order lifetime 60 s.
- Relayer: 3 sponsored joins per account and 10 per IP per UTC day, within a 0.01 ETH daily gas budget; emergency revokes have 20% of that budget to themselves, 5 per account and 20 per IP per day, one pending per account, and only when the revoke changes chain state.
- Listing floor (product change): no call with K below half the index at listing.
