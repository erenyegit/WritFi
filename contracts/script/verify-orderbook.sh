#!/bin/sh
# Verify the orderbook preview contracts on the GIWA Sepolia explorer (Blockscout).
# Read-only for the chain: no key, no gas, no transaction. It publishes the source
# of these three contracts on the explorer. Run from anywhere; forge uses contracts/.
# Constructor arguments were taken from each contract's creation transaction and
# match the deploy record; the creation code equals contracts/out byte for byte.
set -e
cd "$(dirname "$0")/.."

echo '== WritTestUSDC 0xBbae9a703Dd40BC397B0D957a196e56BA7Fc08Ef'
forge verify-contract 0xBbae9a703Dd40BC397B0D957a196e56BA7Fc08Ef src/orderbook/WritTestUSDC.sol:WritTestUSDC \
  --chain 91342 --verifier blockscout --verifier-url https://sepolia-explorer.giwa.io/api/ \
  --compiler-version v0.8.26+commit.8a97fa7a --num-of-optimizations 200 --evm-version cancun \
  --constructor-args 0x0000000000000000000000006eb122c423127c238865aa035acee0d83685d558 \
  --watch

echo '== PythAccumulatorAdapter 0x228F8c0570870108144A0c7Bd4773C55E542958E'
forge verify-contract 0x228F8c0570870108144A0c7Bd4773C55E542958E src/adapters/PythAccumulatorAdapter.sol:PythAccumulatorAdapter \
  --chain 91342 --verifier blockscout --verifier-url https://sepolia-explorer.giwa.io/api/ \
  --compiler-version v0.8.26+commit.8a97fa7a --num-of-optimizations 200 --evm-version cancun \
  --constructor-args 0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b4300000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000001a507974686e6574507974686e6574507974686e6574507974686e657450797468000000000000000000000000000000000000000000000000000000000000003c00000000000000000000000000000000000000000000000000000000000000640000000000000000000000006eb122c423127c238865aa035acee0d83685d558000000000000000000000000000000000000000000000000000000000000000500000000000000000000000041534bb176e461a3fb30479400f210549ecce6380000000000000000000000006502987b62f21cab7eb5ccd8f0173084b60d5b4100000000000000000000000044a3e8f6a382412cf6bb90a3f8106e68977476c900000000000000000000000013edc776d3063549fdb0702af182edc905a539d40000000000000000000000003af088854bb768065f4929e5bbdfa4cbb04c9af9 \
  --watch

echo '== WritClearing 0x0E3B4065dA400e7f37f5A809b269f26f4A1a5779'
forge verify-contract 0x0E3B4065dA400e7f37f5A809b269f26f4A1a5779 src/orderbook/WritClearing.sol:WritClearing \
  --chain 91342 --verifier blockscout --verifier-url https://sepolia-explorer.giwa.io/api/ \
  --compiler-version v0.8.26+commit.8a97fa7a --num-of-optimizations 200 --evm-version cancun \
  --constructor-args 0x000000000000000000000000bbae9a703dd40bc397b0d957a196e56ba7fc08ef000000000000000000000000228f8c0570870108144a0c7bd4773c55e542958e0000000000000000000000006eb122c423127c238865aa035acee0d83685d5580000000000000000000000006edbd6cbfd002ab6de98f75f5841d384a30c9e2a \
  --watch
