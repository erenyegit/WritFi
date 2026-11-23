# Testnet evidence: GIWA Sepolia

Two runs of Writ's options market on GIWA Sepolia (chain 91342), each checked from chain data alone with [`web/scripts/verify-run.mjs`](../web/scripts/verify-run.mjs). Between them they reach all four ways a position can settle: put kept, put assigned, call kept and call assigned. Test tokens only, at small sizes.

**This is not a security audit.** It shows that these transactions moved exactly what the contract's rules say they should, at the Pyth price of each fixing. It does not review the code for vulnerabilities, try hostile inputs, or say anything about mainnet conditions or what the tokens are worth.

| Run | Positions | Expiry | Settled by | Checks passed |
| --- | --- | --- | --- | --- |
| [Live test run](#live-test-run-2026-11-23) | #3 to #6: two cash-secured puts and two covered calls, 0.0002 BTC each | 2026-11-23 19:48 UTC | the writer | 33 of 33 |
| [October run](#october-run-fixing-2026-11-06) | #1 and #2: two cash-secured puts, 0.005 BTC each | 2026-11-06 08:00 UTC | the desk's keeper | 19 of 19 |

## Contracts

| Contract | Address |
| --- | --- |
| WritOptions | [`0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2`](https://sepolia-explorer.giwa.io/address/0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2?tab=contract) |
| PythAccumulatorAdapter, the oracle | [`0x3B47e405e8195F5528958f568a48c6C723a9E5BD`](https://sepolia-explorer.giwa.io/address/0x3B47e405e8195F5528958f568a48c6C723a9E5BD?tab=contract) |
| TestUSDC, 6 decimals | [`0x0b76264Bb1eD80e5FB219828464d0C809567e309`](https://sepolia-explorer.giwa.io/address/0x0b76264Bb1eD80e5FB219828464d0C809567e309) |
| TestBTC, 8 decimals | [`0xD23c5fA0f4029874be6338fdaDC66e81709DAbFf`](https://sepolia-explorer.giwa.io/address/0xD23c5fA0f4029874be6338fdaDC66e81709DAbFf) |

The source of WritOptions and of the adapter is verified on the explorer. On 2026-11-23 it was byte for byte the same as [`contracts/src`](../contracts/src) in this repository, so the code that ran can be read there too.

Nothing on chain was changed for these runs. The explorer lists 13 transactions for WritOptions since its deployment on 2026-09-24: the deployment itself, the maker's registration, premium cap and two deposits, the six openings and the two settlements below. None of them is `setRiskParams`, an oracle change, `pause` or `settleFallback`. The risk limits read the same before the first position and after the last settlement, and match the defaults in the code: tenor 20 minutes to 30 days, 10 to 100,000 USDC per position, 1,000,000 USDC open in total.

## Live test run, 2026-11-23

Four short test positions from one wallet on one expiry, settled together in one transaction. Short expiries like this one are offered only to wallets on the desk's test list, with a small size cap and a strike within 2% of spot; everyone else is quoted the Friday 08:00 UTC fixings. The strikes were set to reach every settlement branch: on each side, one just out of the money and one about 1% in the money, measured from the spot the desk showed when the offer was made, $61,531. That spot comes from the desk, not the chain; everything else here is read from the chain.

| What | Value |
| --- | --- |
| Writer | [`0x9264B212Db4ba4378AC0FbB6a3dA32d047770B6B`](https://sepolia-explorer.giwa.io/address/0x9264B212Db4ba4378AC0FbB6a3dA32d047770B6B) |
| Maker | [`0xD8654bB768b3D37bCf0f4211743a8149481E1eEa`](https://sepolia-explorer.giwa.io/address/0xD8654bB768b3D37bCf0f4211743a8149481E1eEa) |
| Expiry | 2026-11-23 19:48:00 UTC, about 35 minutes after the first opening |
| Size | 0.0002 BTC each |

### Openings

Each opening is one `writeOption` call: the writer's collateral goes in and the maker's premium comes out in the same transaction.

| # | Leg | Strike | Aimed at | Transaction | Premium to the writer | Collateral locked |
| --- | --- | --- | --- | --- | --- | --- |
| 3 | put | $61,400 | kept, just out of the money | [0x1356775c…815bf2](https://sepolia-explorer.giwa.io/tx/0x1356775cf83bdeca0894c0fc594c9be879a2bcb86f83d40264d766495a815bf2) | 0.009101 USDC | 12.28 USDC |
| 4 | put | $62,200 | assigned, 1% in the money | [0x1ab62ffe…cd7407](https://sepolia-explorer.giwa.io/tx/0x1ab62ffe95f3d0c485177a3fdd5492a2d8a67f796dda7f30f16fb6854acd7407) | 0.120221 USDC | 12.44 USDC |
| 5 | call | $61,700 | kept, just out of the money | [0x8bd3465a…9e88bf](https://sepolia-explorer.giwa.io/tx/0x8bd3465a1b07a501c177ce0a39ba7d2c651f3440ef347c2e8b37945e319e88bf) | 0.006284 USDC | 0.0002 BTC |
| 6 | call | $60,900 | assigned, 1% in the money | [0x1c4456ca…682bb3](https://sepolia-explorer.giwa.io/tx/0x1c4456cadfe1704be2559fb3a839211a92c8bf06d26304a5e0028e36e5682bb3) | 0.120283 USDC | 0.0002 BTC |

### Settlement

All four in one `settleMany`: [0xc8d4cf17…3a34e2](https://sepolia-explorer.giwa.io/tx/0xc8d4cf17131478d294ea642a01984ecc86040f7a4044f1d575aa7265933a34e2), block 42118491, 2026-11-23 19:53:27 UTC.

The writer's own wallet sent it, so no operator or keeper took part. That alone does not show that anyone else could have sent it. That part comes from the contract: [`settle` and `settleMany`](../contracts/src/WritOptions.sol#L345-L375) do not check who calls them. The October run below was settled by a different wallet, the desk's keeper.

**Pyth BTC/USD: $61,039.03160095**, published at 19:48:00 UTC. The previous publish was at 19:47:59 UTC.

The price was checked twice:

- **On chain, by the oracle adapter.** If any of these checks had failed, the settlement would have reverted. The update has to carry signatures from at least 3 members of the guardian set pinned in the adapter, a majority. It has to come from Pythnet, and the BTC/USD message has to be proven against the signed Merkle root. The price's confidence interval has to be within 1% of the price. The tick has to be the first at or after the expiry: published within 3600 seconds after it, with the previous publish before it, so whoever settles cannot pick a better tick. The adapter has no owner and no setter, so these rules are fixed. WritOptions can move to another adapter only after a one-day notice on chain.
- **Off chain, by the script,** from the same bytes the settlement carried. It reads the BTC/USD message, checks the timing rule against the expiry, and checks that the price the contract recorded for each position is that message's price. It does not check the signatures again; the adapter did that.

| # | Leg | Strike | Aimed at | Outcome at $61,039.03 | Writer got back |
| --- | --- | --- | --- | --- | --- |
| 3 | put | $61,400 | kept | **assigned** | 0.0002 BTC, bought at $61,400 with the collateral |
| 4 | put | $62,200 | assigned | assigned | 0.0002 BTC, bought at $62,200 with the collateral |
| 5 | call | $61,700 | kept | kept | its 0.0002 BTC collateral |
| 6 | call | $60,900 | assigned | assigned | 12.18 USDC: its 0.0002 BTC sold at $60,900 |

A put is assigned when the fixing is below its strike, a call when it is above. BTC fell about 0.8% between the offer and the expiry, so #3, meant to stay out of the money, finished in the money and was assigned. The other three ended as aimed. With the two kept puts of the October run, all four branches have now settled on GIWA Sepolia.

### The writer's balances

Read at the blocks themselves:

| When | Block | USDC | BTC |
| --- | --- | --- | --- |
| Before the first opening | 42116076 | 2,000.000000 | 0 |
| After the four openings | 42116337 | 1,975.535889 | 0.9996 |
| After the settlement | 42118491 | 1,987.715889 | 1.0002 |

| Movement | USDC | BTC |
| --- | --- | --- |
| Four openings: 0.255889 USDC of premium in, 24.72 USDC and 0.0004 BTC of collateral out | −24.464111 | −0.0004 |
| A TestBTC faucet claim between the openings, not part of the run: [0x11676b52…f56ff7](https://sepolia-explorer.giwa.io/tx/0x11676b521431164a975b583a126decc6f52124387124d4ba27ddc0becdf56ff7) | 0 | +1 |
| Settlement: 12.18 USDC for call #6, 0.0004 BTC from puts #3 and #4, 0.0002 BTC back from call #5 | +12.180000 | +0.0006 |

The balance before the run plus these movements is the balance after the settlement, to the unit, in both tokens.

**Net for the writer over the run: −12.284111 USDC and +0.0002 BTC.** This counts tokens moved. It is not a profit or a loss: it puts no price on the BTC, and testnet tokens have no market value. In words, the writer collected 0.255889 USDC of premium, paid 24.72 USDC for 0.0004 BTC on the two assigned puts, got the BTC of call #5 back, and sold the 0.0002 BTC of call #6 for 12.18 USDC.

### The contract's books

At block 42118542, 19:54:18 UTC, 51 seconds after the settlement, the contract held 2,132.964924 USDC and 0.9998 BTC. That is exactly what it owed: the makers' free and reserved balances plus the writers' collateral, nothing short and nothing extra. This is one block; run later, the script reads the latest block instead.

## October run, fixing 2026-11-06

Two cash-secured puts on a regular 08:00 UTC fixing, written from another wallet, [`0xeb27c2E248E17fb4E7F0d9dD7b056FB77c154227`](https://sepolia-explorer.giwa.io/address/0xeb27c2E248E17fb4E7F0d9dD7b056FB77c154227), and settled by the desk's keeper on its daily run.

| # | Leg | Strike | Size | Opened | Premium to the writer | Collateral locked |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | put | $74,000 | 0.005 BTC | [0xb8383720…0e5d53](https://sepolia-explorer.giwa.io/tx/0xb8383720a9b38df95d7dec4b0cb71f562c595a978913016f168f8170ae0e5d53), 2026-10-31 | 2.914323 USDC | 370 USDC |
| 2 | put | $74,000 | 0.005 BTC | [0x6571c6e0…76583d](https://sepolia-explorer.giwa.io/tx/0x6571c6e0dddf336886e26440308f277d443850faa58aa1dd8e64862e9b76583d), 2026-10-31 | 2.878822 USDC | 370 USDC |

Both settled in one `settleMany`: [0xca792394…e64168](https://sepolia-explorer.giwa.io/tx/0xca7923948ec90d01ea2eecac60945a9d1ade893c37189fc2eeaf366749e64168), block 40607192, 2026-11-06 08:05:08 UTC, the time of the keeper's daily 08:05 UTC run. The sender, [`0xFCCFf4324BE8cB6c42eC1a382942E715EdbeA788`](https://sepolia-explorer.giwa.io/address/0xFCCFf4324BE8cB6c42eC1a382942E715EdbeA788), is the maker's quote signer on the contract, the key the keeper uses when it has none of its own.

Pyth BTC/USD was $75,518.21221425, published at 08:00:00 UTC, with the previous publish at 07:59:59 UTC. Both strikes were below it, so both puts were kept and the writer got the 740 USDC of collateral back.

## What these runs do not show

- That a wallet other than the writer or the keeper can settle. The code says it can, as linked above; these runs did not try it.
- How the market behaves under stress: an oracle outage, a maker out of funds, many positions on one fixing.
- The owner's manual fallback, `settleFallback`. Both runs settled through the oracle.
- Anything beyond six positions, two writers and one maker, at small sizes in test tokens.

## Reproduce

The script needs no key and nothing from the app. It reads the public GIWA Sepolia RPC, which keeps past state; `RPC_URL` points it elsewhere. From the repository root, after `pnpm install`:

```bash
node web/scripts/verify-run.mjs \
  0x1356775cf83bdeca0894c0fc594c9be879a2bcb86f83d40264d766495a815bf2 \
  0x1ab62ffe95f3d0c485177a3fdd5492a2d8a67f796dda7f30f16fb6854acd7407 \
  0x8bd3465a1b07a501c177ce0a39ba7d2c651f3440ef347c2e8b37945e319e88bf \
  0x1c4456cadfe1704be2559fb3a839211a92c8bf06d26304a5e0028e36e5682bb3 \
  0xc8d4cf17131478d294ea642a01984ecc86040f7a4044f1d575aa7265933a34e2
```

```bash
node web/scripts/verify-run.mjs \
  0xb8383720a9b38df95d7dec4b0cb71f562c595a978913016f168f8170ae0e5d53 \
  0x6571c6e0dddf336886e26440308f277d443850faa58aa1dd8e64862e9b76583d \
  0xca7923948ec90d01ea2eecac60945a9d1ade893c37189fc2eeaf366749e64168
```

It exits with 0 only if every check passes. Openings and settlements are read at their own blocks, so they come out the same on every run. The solvency table is read at the latest block, so its block and figures change from run to run.

## Appendix A: script output, live test run

Printed by the script on 2026-11-23, unedited.

### Opened #3: cash-secured put, 0.0002 BTC at $61400

[0x1356775cf83bdeca0894c0fc594c9be879a2bcb86f83d40264d766495a815bf2](https://sepolia-explorer.giwa.io/tx/0x1356775cf83bdeca0894c0fc594c9be879a2bcb86f83d40264d766495a815bf2), block 42116077, by `0x9264B212Db4ba4378AC0FbB6a3dA32d047770B6B`

| | Value |
| --- | --- |
| Expiry | 2026-11-23 19:48:00 UTC |
| Collateral locked | 12.28 USDC |
| Premium paid to the writer | 0.009101 USDC |

| Writer, this transaction | Expected | Actual | Match |
| --- | --- | --- | --- |
| USDC | −12.270899 USDC | −12.270899 USDC | yes |
| BTC | +0 BTC | +0 BTC | yes |

### Opened #4: cash-secured put, 0.0002 BTC at $62200

[0x1ab62ffe95f3d0c485177a3fdd5492a2d8a67f796dda7f30f16fb6854acd7407](https://sepolia-explorer.giwa.io/tx/0x1ab62ffe95f3d0c485177a3fdd5492a2d8a67f796dda7f30f16fb6854acd7407), block 42116170, by `0x9264B212Db4ba4378AC0FbB6a3dA32d047770B6B`

| | Value |
| --- | --- |
| Expiry | 2026-11-23 19:48:00 UTC |
| Collateral locked | 12.44 USDC |
| Premium paid to the writer | 0.120221 USDC |

| Writer, this transaction | Expected | Actual | Match |
| --- | --- | --- | --- |
| USDC | −12.319779 USDC | −12.319779 USDC | yes |
| BTC | +0 BTC | +0 BTC | yes |

### Opened #5: covered call, 0.0002 BTC at $61700

[0x8bd3465a1b07a501c177ce0a39ba7d2c651f3440ef347c2e8b37945e319e88bf](https://sepolia-explorer.giwa.io/tx/0x8bd3465a1b07a501c177ce0a39ba7d2c651f3440ef347c2e8b37945e319e88bf), block 42116270, by `0x9264B212Db4ba4378AC0FbB6a3dA32d047770B6B`

| | Value |
| --- | --- |
| Expiry | 2026-11-23 19:48:00 UTC |
| Collateral locked | 0.0002 BTC |
| Premium paid to the writer | 0.006284 USDC |

| Writer, this transaction | Expected | Actual | Match |
| --- | --- | --- | --- |
| USDC | +0.006284 USDC | +0.006284 USDC | yes |
| BTC | −0.0002 BTC | −0.0002 BTC | yes |

### Opened #6: covered call, 0.0002 BTC at $60900

[0x1c4456cadfe1704be2559fb3a839211a92c8bf06d26304a5e0028e36e5682bb3](https://sepolia-explorer.giwa.io/tx/0x1c4456cadfe1704be2559fb3a839211a92c8bf06d26304a5e0028e36e5682bb3), block 42116337, by `0x9264B212Db4ba4378AC0FbB6a3dA32d047770B6B`

| | Value |
| --- | --- |
| Expiry | 2026-11-23 19:48:00 UTC |
| Collateral locked | 0.0002 BTC |
| Premium paid to the writer | 0.120283 USDC |

| Writer, this transaction | Expected | Actual | Match |
| --- | --- | --- | --- |
| USDC | +0.120283 USDC | +0.120283 USDC | yes |
| BTC | −0.0002 BTC | −0.0002 BTC | yes |

### Settled #3, #4, #5, #6 at the 2026-11-23 19:48:00 UTC fixing

[0xc8d4cf17131478d294ea642a01984ecc86040f7a4044f1d575aa7265933a34e2](https://sepolia-explorer.giwa.io/tx/0xc8d4cf17131478d294ea642a01984ecc86040f7a4044f1d575aa7265933a34e2), block 42118491, sent by `0x9264b212db4ba4378ac0fbb6a3da32d047770b6b`, oracle `0x3B47e405e8195F5528958f568a48c6C723a9E5BD` as of that block

| Pyth BTC/USD in the settlement's own oracle data | |
| --- | --- |
| Price | $61039.03160095 |
| Published | 2026-11-23 19:48:00 UTC (0 s after the expiry) |
| Previous publish | 2026-11-23 19:47:59 UTC |
| First tick at or after the expiry, inside the 3600 s window | yes |

| # | Leg | Strike | Price on chain | Same as Pyth | Assigned | As the strike says |
| --- | --- | --- | --- | --- | --- | --- |
| 3 | put | $61400 | $61039.03160095 | yes | yes | yes |
| 4 | put | $62200 | $61039.03160095 | yes | yes | yes |
| 5 | call | $61700 | $61039.03160095 | yes | no | yes |
| 6 | call | $60900 | $61039.03160095 | yes | yes | yes |

| Writer, this transaction | Asset | Expected | Actual | Match |
| --- | --- | --- | --- | --- |
| `0x9264B212Db4ba4378AC0FbB6a3dA32d047770B6B` | USDC | +12.18 USDC | +12.18 USDC | yes |
| | BTC | +0.0006 BTC | +0.0006 BTC | yes |

### Solvency at block 42118542

| Asset | Held by the contract | Owed: maker free + reserved + writer collateral | Holds what it owes | Books |
| --- | --- | --- | --- | --- |
| USDC | 2132.964924 USDC | 2132.964924 USDC | yes | exact |
| BTC | 0.9998 BTC | 0.9998 BTC | yes | exact |

**All 33 checks passed.**

## Appendix B: script output, October run

Printed by the script on 2026-11-23, unedited.

### Opened #1: cash-secured put, 0.005 BTC at $74000

[0xb8383720a9b38df95d7dec4b0cb71f562c595a978913016f168f8170ae0e5d53](https://sepolia-explorer.giwa.io/tx/0xb8383720a9b38df95d7dec4b0cb71f562c595a978913016f168f8170ae0e5d53), block 40085434, by `0xeb27c2E248E17fb4E7F0d9dD7b056FB77c154227`

| | Value |
| --- | --- |
| Expiry | 2026-11-06 08:00:00 UTC |
| Collateral locked | 370 USDC |
| Premium paid to the writer | 2.914323 USDC |

| Writer, this transaction | Expected | Actual | Match |
| --- | --- | --- | --- |
| USDC | −367.085677 USDC | −367.085677 USDC | yes |
| BTC | +0 BTC | +0 BTC | yes |

### Opened #2: cash-secured put, 0.005 BTC at $74000

[0x6571c6e0dddf336886e26440308f277d443850faa58aa1dd8e64862e9b76583d](https://sepolia-explorer.giwa.io/tx/0x6571c6e0dddf336886e26440308f277d443850faa58aa1dd8e64862e9b76583d), block 40085744, by `0xeb27c2E248E17fb4E7F0d9dD7b056FB77c154227`

| | Value |
| --- | --- |
| Expiry | 2026-11-06 08:00:00 UTC |
| Collateral locked | 370 USDC |
| Premium paid to the writer | 2.878822 USDC |

| Writer, this transaction | Expected | Actual | Match |
| --- | --- | --- | --- |
| USDC | −367.121178 USDC | −367.121178 USDC | yes |
| BTC | +0 BTC | +0 BTC | yes |

### Settled #1, #2 at the 2026-11-06 08:00:00 UTC fixing

[0xca7923948ec90d01ea2eecac60945a9d1ade893c37189fc2eeaf366749e64168](https://sepolia-explorer.giwa.io/tx/0xca7923948ec90d01ea2eecac60945a9d1ade893c37189fc2eeaf366749e64168), block 40607192, sent by `0xfccff4324be8cb6c42ec1a382942e715edbea788`, oracle `0x3B47e405e8195F5528958f568a48c6C723a9E5BD` as of that block

| Pyth BTC/USD in the settlement's own oracle data | |
| --- | --- |
| Price | $75518.21221425 |
| Published | 2026-11-06 08:00:00 UTC (0 s after the expiry) |
| Previous publish | 2026-11-06 07:59:59 UTC |
| First tick at or after the expiry, inside the 3600 s window | yes |

| # | Leg | Strike | Price on chain | Same as Pyth | Assigned | As the strike says |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | put | $74000 | $75518.21221425 | yes | no | yes |
| 2 | put | $74000 | $75518.21221425 | yes | no | yes |

| Writer, this transaction | Asset | Expected | Actual | Match |
| --- | --- | --- | --- | --- |
| `0xeb27c2E248E17fb4E7F0d9dD7b056FB77c154227` | USDC | +740 USDC | +740 USDC | yes |
| | BTC | +0 BTC | +0 BTC | yes |

### Solvency at block 42108027

| Asset | Held by the contract | Owed: maker free + reserved + writer collateral | Holds what it owes | Books |
| --- | --- | --- | --- | --- |
| USDC | 2120.680813 USDC | 2120.680813 USDC | yes | exact |
| BTC | 1 BTC | 1 BTC | yes | exact |

**All 19 checks passed.**
