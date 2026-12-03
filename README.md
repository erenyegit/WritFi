# Writ

Writ is an options protocol being developed on GIWA. Today you can test BTC
options through Earn and a separate Trader preview.

**[Earn app](https://writ.fi/earn) · [Trader preview](https://demo.writ.fi) · [Testnet evidence](docs/TESTNET-EVIDENCE.md)**

> **GIWA Sepolia · Test tokens only · Unaudited**

## Products

| Product | Status & experience | Try it | Source |
| --- | --- | --- | --- |
| **Earn** | Public beta. Write a covered call or cash-secured put at your chosen strike and expiry, receive premium upfront, and exchange test assets at expiry if assigned. | [Earn app](https://writ.fi/earn) | [`web/`](web/) · [`WritOptions`](contracts/src/WritOptions.sol) on `main` |
| **Trader** | Separate testnet preview. Place limit orders in an order book, submit an exit order before expiry, and receive expiry payouts in test USDC. Orders need matching liquidity to fill. | [Trader preview](https://demo.writ.fi) | [`orderbook-v1`](https://github.com/erenyegit/WritFi/tree/orderbook-v1) — `trader/`, `matcher/`, `maker/` and orderbook contracts |

**You are reading the Earn repository on `main`.** Trader development lives on
[`orderbook-v1`](https://github.com/erenyegit/WritFi/tree/orderbook-v1).
The products use separate contracts, test tokens and balances; depositing in
one does not fund the other.

## How it works

### Earn

1. **Get a quote.** Choose a call or put, strike, size and expiry. The desk asks
   makers for signed quotes and presents the best eligible premium.
2. **Lock collateral, receive premium.** Opening the option locks your collateral
   and pays the premium in the same on-chain transaction.
3. **Settle with Pyth.** At expiry, settlement uses the first verifiable BTC/USD
   tick at or after the fixing, within the adapter's settlement window. The keeper
   can submit it; anyone can also settle from [Portfolio](https://writ.fi/positions).

| You write | You lock | BTC fixes below strike | BTC fixes above strike |
| --- | --- | --- | --- |
| Cash-secured put | `strike × quantity` test USDC | Buy test BTC at the strike | Get test USDC collateral back |
| Covered call | `quantity` test BTC | Get test BTC collateral back | Sell test BTC at the strike |

At exactly the strike, neither option is assigned. This is physical settlement
in test assets, not a cash payment of the price difference. Regular fixings are
Friday 08:00 UTC; the app also offers short test expiries. See the
[Earn technical guide](docs/EARN-TECHNICAL.md) for pricing and oracle details.

### Trader

Orders are sequenced and matched off-chain. A designated filler submits matches
on-chain, where WritClearing validates signed orders, collateral and positions.
Expiry settlement and account credits also happen on-chain in test USDC.
Closing before expiry submits an opposite order; execution depends on available
liquidity. See the [Trader guide](https://github.com/erenyegit/WritFi/blob/orderbook-v1/docs/orderbook/README.md).

## Deployments & verification

**Network: GIWA Sepolia · chain ID `91342`.** These active addresses were checked
against the deployed apps and on-chain oracle getters on 2026-12-03.

| Product | Contract | Explorer |
| --- | --- | --- |
| Earn | WritOptions | [`0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2`](https://sepolia-explorer.giwa.io/address/0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2) |
| Earn | PythAccumulatorAdapter | [`0x3B47e405e8195F5528958f568a48c6C723a9E5BD`](https://sepolia-explorer.giwa.io/address/0x3B47e405e8195F5528958f568a48c6C723a9E5BD) |
| Earn | TestUSDC | [`0x0b76264Bb1eD80e5FB219828464d0C809567e309`](https://sepolia-explorer.giwa.io/address/0x0b76264Bb1eD80e5FB219828464d0C809567e309) |
| Earn | TestBTC | [`0xD23c5fA0f4029874be6338fdaDC66e81709DAbFf`](https://sepolia-explorer.giwa.io/address/0xD23c5fA0f4029874be6338fdaDC66e81709DAbFf) |
| Trader | WritClearing | [`0x0E3B4065dA400e7f37f5A809b269f26f4A1a5779`](https://sepolia-explorer.giwa.io/address/0x0E3B4065dA400e7f37f5A809b269f26f4A1a5779) |
| Trader | PythAccumulatorAdapter (separate instance) | [`0x228F8c0570870108144A0c7Bd4773C55E542958E`](https://sepolia-explorer.giwa.io/address/0x228F8c0570870108144A0c7Bd4773C55E542958E) |
| Trader | WritTestUSDC | [`0xBbae9a703Dd40BC397B0D957a196e56BA7Fc08Ef`](https://sepolia-explorer.giwa.io/address/0xBbae9a703Dd40BC397B0D957a196e56BA7Fc08Ef) |

- **Earn:** [transaction evidence and reproduction commands](docs/TESTNET-EVIDENCE.md),
  [deployment configuration](web/lib/deployments.ts), [live health](https://writ.fi/api/health).
- **Trader:** [preview evidence](https://demo.writ.fi/evidence),
  [live health](https://demo-api.writ.fi/health).
- Retired Earn addresses and the oracle migration are documented in the
  [technical guide](docs/EARN-TECHNICAL.md#oracle-and-deployment-history).

Evidence documents transaction behaviour; it is not a security audit.

## Development

| Location | Contents |
| --- | --- |
| [`contracts/`](contracts/) on `main` | Earn contracts, oracle adapters, test tokens and Foundry tests. |
| [`web/`](web/) on `main` | Earn UI, quote/settlement API and Early access points app in Next.js. |
| [`orderbook-v1`](https://github.com/erenyegit/WritFi/tree/orderbook-v1) | Separate Trader terminal, matcher, reference maker and clearing contracts. |

Prerequisites: Git, **Node.js 22.18+**, **pnpm 11.0.9**, npm and
[Foundry](https://getfoundry.sh/) (`forge`, `cast`, `anvil`). Install the pinned
pnpm version with `npm install --global pnpm@11.0.9` if needed.

From a clean clone, for **Earn**:

```bash
git clone --branch main --recurse-submodules https://github.com/erenyegit/WritFi.git
cd WritFi
pnpm install --frozen-lockfile
npm ci --prefix contracts
cp web/.env.example web/.env.local
pnpm dev
# Open http://localhost:3000/earn
```

The UI uses the configured GIWA Sepolia deployment. Executable quotes need an
appropriately registered, funded test maker and its signer; Pyth-backed prices
and settlement also need `PYTH_API_KEY`. Copying the example environment starts
local development, not a fully funded trading service. See
[environment and deployment setup](docs/EARN-OPERATIONS.md); never reuse production keys locally.

From the repository root:

```bash
pnpm test                 # web unit tests
pnpm typecheck            # web TypeScript check
pnpm test:contracts       # Foundry contracts (no live signing key needed)
pnpm build               # production web build; configure required env first
pnpm abi                 # regenerate the web ABI after contract changes
```

Some database integration checks require a disposable PostgreSQL instance;
follow the test's setup instructions rather than using production data.
For Trader, start with its [setup and tests](https://github.com/erenyegit/WritFi/blob/orderbook-v1/docs/orderbook/README.md),
[deployment guide](https://github.com/erenyegit/WritFi/blob/orderbook-v1/docs/orderbook/DEPLOY.md)
and [maker API guide](https://github.com/erenyegit/WritFi/blob/orderbook-v1/docs/orderbook/MAKERS.md).

[Early access & WP campaign rules](docs/EARLY-ACCESS-CAMPAIGNS.md) ·
[Earn operations](docs/EARN-OPERATIONS.md) · [Controlled beta runbook](docs/BETA-RUNBOOK.md)

## Security & trust assumptions

Both products are **unaudited testnet software**. Test balances and subsidized
payouts are not evidence of mainnet safety or economic solvency.

**Earn** ([contract](contracts/src/WritOptions.sol)):

- The owner registers and activates/deactivates makers, and sets risk limits.
  Each maker controls its own quote signer and per-BTC premium cap.
- An oracle change requires `proposeOracle` followed by `acceptOracle` after
  **one day** on-chain. The new oracle can be used for existing open positions.
- `settleFallback` lets the owner choose a non-zero manual settlement price
  for an open position after `expiry + fallbackDelay` (currently **three days**;
  configurable, minimum one day). It is intended for unavailable verifiable
  prices, but the contract **does not require proof of an oracle outage**.
- Owner `pause()` blocks new positions. Settlement and maker withdrawals remain
  available; collateral already committed to an open position stays locked
  until settlement.

**Trader** ([contract](https://github.com/erenyegit/WritFi/blob/orderbook-v1/contracts/src/orderbook/WritClearing.sol),
[design and trust model](https://github.com/erenyegit/WritFi/blob/orderbook-v1/docs/orderbook/DESIGN.md)):

- The matcher controls off-chain sequencing and availability; only the designated
  filler can submit fills. On-chain checks validate signed orders, not queue fairness.
  Off-chain cancels do not invalidate a signature on-chain; on-chain cancellation
  or epoch changes do.
- The owner lists series and funds the test-deficit vault. Owner, filler and
  adapter are immutable in this deployment. Session keys may trade but cannot
  withdraw; sponsored actions depend on relayer availability and budget.
- Settlement is permissionless, using a normal oracle price or the specified
  delayed fallback/cancellation path. There is no owner-selected manual price.
  Shortfalls can be covered by the test vault and clearing-only deficit minting;
  these test subsidies do not establish mainnet backing.

## License

[MIT](LICENSE).
