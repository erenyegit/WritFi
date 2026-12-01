/** Hand-written ABI subset for WritClearing and WritTestUSDC (leaf module). */

const orderTuple =
  "(address account,address signer,uint256 seriesId,bool isBuy,uint64 lots,uint64 limitPrice,uint8 tif,bool reduceOnly,uint256 nonce,uint64 epoch,uint64 expiry)";

export const clearingAbi = [
  { type: "function", name: "fill", stateMutability: "nonpayable", inputs: [
    { name: "taker", type: "tuple", components: orderComponents() },
    { name: "takerSig", type: "bytes" },
    { name: "legs", type: "tuple[]", components: [
      { name: "maker", type: "tuple", components: orderComponents() },
      { name: "sig", type: "bytes" },
      { name: "lots", type: "uint64" },
    ] },
  ], outputs: [] },
  { type: "function", name: "orderDigest", stateMutability: "view", inputs: [{ name: "o", type: "tuple", components: orderComponents() }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "listSeries", stateMutability: "nonpayable", inputs: [{ name: "expiry", type: "uint64" }, { name: "strike", type: "uint64" }, { name: "isCall", type: "bool" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "seriesCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "getSeries", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }], outputs: [{ type: "tuple", components: [
    { name: "expiry", type: "uint64" },
    { name: "strike", type: "uint64" },
    { name: "isCall", type: "bool" },
    { name: "state", type: "uint8" },
    { name: "hasFallback", type: "bool" },
    { name: "price1e8", type: "uint64" },
    { name: "fallbackPrice1e8", type: "uint64" },
    { name: "adapter", type: "address" },
    { name: "collateralPerLot", type: "uint128" },
    { name: "payoffPerLot", type: "uint128" },
    { name: "openInterest", type: "uint128" },
    { name: "deficit", type: "uint128" },
    { name: "vaultDraw", type: "uint128" },
    { name: "minted", type: "uint128" },
  ] }] },
  { type: "function", name: "balance", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "locked", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "epoch", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint64" }] },
  { type: "function", name: "position", stateMutability: "view", inputs: [{ type: "uint256" }, { type: "address" }], outputs: [{ type: "int256" }] },
  { type: "function", name: "accountSettled", stateMutability: "view", inputs: [{ type: "uint256" }, { type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "sessions", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ name: "expiry", type: "uint64" }, { name: "revoked", type: "bool" }] },
  { type: "function", name: "orderState", stateMutability: "view", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ name: "hash", type: "bytes32" }, { name: "filled", type: "uint64" }, { name: "closed", type: "bool" }] },
  { type: "function", name: "deposit", stateMutability: "nonpayable", inputs: [{ name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "depositWithPermit", stateMutability: "nonpayable", inputs: [
    { name: "amount", type: "uint256" }, { name: "permitDeadline", type: "uint256" }, { name: "v", type: "uint8" },
    { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" }, { name: "sessionKey", type: "address" }, { name: "sessionExpiry", type: "uint64" },
  ], outputs: [] },
  { type: "function", name: "withdraw", stateMutability: "nonpayable", inputs: [{ name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "authorizeSession", stateMutability: "nonpayable", inputs: [{ name: "key", type: "address" }, { name: "expiry", type: "uint64" }], outputs: [] },
  { type: "function", name: "revokeSession", stateMutability: "nonpayable", inputs: [{ name: "key", type: "address" }], outputs: [] },
  { type: "function", name: "bumpEpoch", stateMutability: "nonpayable", inputs: [], outputs: [] },
  { type: "function", name: "authorizeSessionBySig", stateMutability: "nonpayable", inputs: [
    { name: "g", type: "tuple", components: [
      { name: "account", type: "address" }, { name: "sessionKey", type: "address" }, { name: "sessionExpiry", type: "uint64" },
      { name: "claimFaucet", type: "bool" }, { name: "deadline", type: "uint64" }, { name: "nonce", type: "uint256" },
    ] },
    { name: "sig", type: "bytes" },
  ], outputs: [] },
  { type: "function", name: "revokeBySig", stateMutability: "nonpayable", inputs: [
    { name: "r", type: "tuple", components: [
      { name: "account", type: "address" }, { name: "sessionKey", type: "address" }, { name: "bumpEpoch", type: "bool" },
      { name: "deadline", type: "uint64" }, { name: "nonce", type: "uint256" },
    ] },
    { name: "sig", type: "bytes" },
  ], outputs: [] },
  { type: "function", name: "actionNonceUsed", stateMutability: "view", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "cancelOrders", stateMutability: "nonpayable", inputs: [{ name: "nonces", type: "uint256[]" }], outputs: [] },
  { type: "function", name: "fundVault", stateMutability: "nonpayable", inputs: [{ name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "recordNormal", stateMutability: "nonpayable", inputs: [{ name: "id", type: "uint256" }, { name: "data", type: "bytes" }], outputs: [] },
  { type: "function", name: "recordFallback", stateMutability: "nonpayable", inputs: [{ name: "id", type: "uint256" }, { name: "data", type: "bytes" }], outputs: [] },
  { type: "function", name: "finalizeAfterDeadline", stateMutability: "nonpayable", inputs: [{ name: "id", type: "uint256" }], outputs: [] },
  { type: "function", name: "settleAccounts", stateMutability: "nonpayable", inputs: [{ name: "id", type: "uint256" }, { name: "accounts", type: "address[]" }], outputs: [] },
  { type: "function", name: "vaultBalance", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "event", name: "SeriesListed", inputs: [
    { name: "seriesId", type: "uint256", indexed: true }, { name: "expiry", type: "uint64" }, { name: "strike", type: "uint64" },
    { name: "isCall", type: "bool" }, { name: "collateralPerLot", type: "uint128" },
  ] },
  { type: "event", name: "Deposited", inputs: [{ name: "account", type: "address", indexed: true }, { name: "amount", type: "uint256" }] },
  { type: "event", name: "Withdrawn", inputs: [{ name: "account", type: "address", indexed: true }, { name: "amount", type: "uint256" }] },
  { type: "event", name: "FaucetCredited", inputs: [{ name: "account", type: "address", indexed: true }, { name: "amount", type: "uint256" }] },
  { type: "event", name: "SessionAuthorized", inputs: [{ name: "account", type: "address", indexed: true }, { name: "key", type: "address", indexed: true }, { name: "expiry", type: "uint64" }] },
  { type: "event", name: "SessionRevoked", inputs: [{ name: "account", type: "address", indexed: true }, { name: "key", type: "address", indexed: true }] },
  { type: "event", name: "EpochBumped", inputs: [{ name: "account", type: "address", indexed: true }, { name: "epoch", type: "uint64" }] },
  { type: "event", name: "OrderClosed", inputs: [{ name: "account", type: "address", indexed: true }, { name: "nonce", type: "uint256", indexed: true }] },
  { type: "event", name: "Trade", inputs: [
    { name: "seriesId", type: "uint256", indexed: true }, { name: "maker", type: "address", indexed: true }, { name: "taker", type: "address", indexed: true },
    { name: "makerNonce", type: "uint256" }, { name: "takerNonce", type: "uint256" }, { name: "takerIsBuy", type: "bool" },
    { name: "lots", type: "uint64" }, { name: "price", type: "uint64" },
  ] },
  { type: "event", name: "SeriesFinalized", inputs: [
    { name: "seriesId", type: "uint256", indexed: true }, { name: "kind", type: "uint8" }, { name: "price1e8", type: "uint64" },
    { name: "deficit", type: "uint128" }, { name: "vaultDraw", type: "uint128" }, { name: "minted", type: "uint128" },
  ] },
  { type: "event", name: "AccountSettled", inputs: [{ name: "seriesId", type: "uint256", indexed: true }, { name: "account", type: "address", indexed: true }, { name: "delta", type: "int256" }] },
  ...errors([
    "WrongChain()", "NotOwner()", "NotFiller()", "ZeroAmount()", "BadSeries()", "SeriesNotOpen()", "TradingClosed()", "BadLegs()",
    "BadSignature()", "SignerNotAuthorized()", "StaleEpoch()", "OrderExpired()", "RoleViolation()", "PriceMismatch()", "SelfMatch()",
    "NonceBoundToOtherOrder()", "OrderClosedErr()", "Overfill()", "ReduceOnlyExceeded()", "FokIncomplete()",
    "InsufficientBalance(address)", "InsufficientFree(address)", "BadSession()", "SessionLimit()", "KeyRevokedForever()",
    "BadDeadline()", "ActionNonceUsed()", "OutsideWindow()", "AlreadyRecorded()", "NotSettleable()",
    // Token errors that bubble up through the clearing (the sponsored faucet path).
    "FaucetCooldown(uint256)", "OnlyClearing()",
  ]),
] as const;

export const tokenAbi = [
  { type: "function", name: "faucet", stateMutability: "nonpayable", inputs: [], outputs: [] },
  { type: "function", name: "faucetCooldown", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "FAUCET_AMOUNT", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "nonces", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

function orderComponents() {
  return [
    { name: "account", type: "address" },
    { name: "signer", type: "address" },
    { name: "seriesId", type: "uint256" },
    { name: "isBuy", type: "bool" },
    { name: "lots", type: "uint64" },
    { name: "limitPrice", type: "uint64" },
    { name: "tif", type: "uint8" },
    { name: "reduceOnly", type: "bool" },
    { name: "nonce", type: "uint256" },
    { name: "epoch", type: "uint64" },
    { name: "expiry", type: "uint64" },
  ] as const;
}

function errors(sigs: string[]) {
  return sigs.map((s) => {
    const name = s.slice(0, s.indexOf("("));
    const args = s.slice(s.indexOf("(") + 1, -1);
    return {
      type: "error" as const,
      name,
      inputs: args ? args.split(",").map((t) => ({ name: "", type: t })) : [],
    };
  });
}

export const ORDER_TUPLE = orderTuple;
