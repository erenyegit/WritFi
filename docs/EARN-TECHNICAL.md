# Earn technical notes

This document covers Earn (`WritOptions` and `web/`), not the separate
[Trader design](https://github.com/erenyegit/WritFi/blob/orderbook-v1/docs/orderbook/DESIGN.md).
See the [README](../README.md) for products and active deployments, and
[operations](EARN-OPERATIONS.md) for deployment and keeper configuration.

## Quoting and pricing

Makers hold their own balances in the contract and sign their own
quotes. Public and beta quotes come from this desk's own maker, held against its
free balances (`web/lib/desk/admission.ts`). For the team's wallets `/api/rfq`
also asks the makers in `MAKER_ENDPOINTS` for the same trade, waits two seconds,
drops any bid whose signature, fields or backing do not check out on-chain, and
returns the best premium. The in-house maker prices with Black-Scholes on Deribit's mark
implied volatility (interpolated in total variance for expiries Deribit does not
list), falling back to a parametric surface when Deribit is unreachable, and bids
a spread below fair value. Before signing it checks everything the contract
would: the expiry grid, tenor bounds, strike eligibility, size limits, the
maker's per-BTC premium cap, and that the maker's free balance can back the
position and pay the premium.

The above describes the house maker's pricing model, not a guaranteed executable
price. Runtime market data, size and maker backing determine whether a quote is
available. Friday quotes and short test quotes have distinct lifetime settings;
see `QUOTE_TTL_SEC` / `TEST_QUOTE_TTL_SEC` and the
[beta runbook](BETA-RUNBOOK.md). The public app supports short tests as well as
Friday 08:00 UTC fixings. Regular public strikes are out of the money;
allowlisted team short tests can also use in-the-money strikes within the
configured test band.

## Settlement rule

`settle` and `settleMany` are permissionless. The adapter verifies the unique
first Pyth BTC/USD tick at or after expiry: publish time inside the configured
window, previous publish time before expiry. Calling later cannot choose a
different valid tick under that rule. Oracle replacement and the owner's manual
fallback are separate trust assumptions described in the
[README](../README.md#security--trust-assumptions).

## GIWA integration scope

The app supports GIWA Sepolia (91342), including its Flashblocks RPC endpoint
listed in `web/lib/desk/config.ts`. Quotes are signed and expire according to
server settings; fast block inclusion is not a promise that a quote will execute.
There is no blanket guarantee against information leakage, ordering advantages
or front-running. Contract signature, nonce, deadline and collateral checks are
the protections to inspect in [`WritOptions.sol`](../contracts/src/WritOptions.sol).

## Oracle and deployment history

The following is the original migration account, retained as historical context
rather than a statement about today's Pyth deployments on every chain:

Since late August 2026 Pyth signs updates with a new
guardian set and data source. Pyth upgraded its own contracts on Ethereum, Base,
Arbitrum and Optimism (version 1.4.6) but not the one on GIWA Sepolia, which
rejects every current update. `PythAccumulatorAdapter` verifies updates itself:
the accumulator format, at least `n/2 + 1` of the five guardian signatures Pyth's
current receiver accepts (read from its Wormhole receiver on Ethereum and Base),
the Pythnet emitter, and the Merkle proof of each price. Its parameters are fixed
at deployment, with no owner. It returned the same price as Pyth's own upgraded
contract on all 14 real updates it was compared on (an Ethereum Sepolia fork).

The adapter comparison above (14 captured real updates) describes the historical
migration test, not the current size or coverage of the test suite. Relevant
sources are [`PythAccumulatorAdapter.sol`](../contracts/src/adapters/PythAccumulatorAdapter.sol)
and the [`PythAccumulatorAdapter` tests](../contracts/test/PythAccumulatorAdapter.t.sol).
Run the current test commands in the README for current results.

The original WritOptions deployment,
[`0xd2f64c2fd06AA6B8c295d7C37CE6459D89B4f7B0`](https://sepolia-explorer.giwa.io/address/0xd2f64c2fd06AA6B8c295d7C37CE6459D89B4f7B0),
is retired. Its oracle could not verify updates signed by the newer guardian set.
The replacement deployment is configured in
[`web/lib/deployments.ts`](../web/lib/deployments.ts).
[TESTNET-EVIDENCE.md](TESTNET-EVIDENCE.md) records dated transactions, parameter
reads and fixed check counts; those are evidence from those runs, not a live
count of all contract activity.
