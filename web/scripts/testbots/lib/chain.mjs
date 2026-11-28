// GIWA Sepolia and the Writ contracts, as the test bots see them: the reads
// that tell a wallet where it stands, and the writes it signs itself.
import { createPublicClient, createWalletClient, decodeEventLog, defineChain, getAddress, http, parseAbi } from "viem";

/** The live deployment (web/lib/deployments.ts). A local fork keeps the same addresses. */
export const ADDR = {
  core: getAddress("0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2"),
  usdc: getAddress("0x0b76264Bb1eD80e5FB219828464d0C809567e309"),
  btc: getAddress("0xD23c5fA0f4029874be6338fdaDC66e81709DAbFf"),
  maker: getAddress("0xD8654bB768b3D37bCf0f4211743a8149481E1eEa"),
};

export const CHAIN_ID = 91342;
export const EXPLORER = "https://sepolia-explorer.giwa.io";
export const txUrl = (hash) => `${EXPLORER}/tx/${hash}`;
export const addressUrl = (a) => `${EXPLORER}/address/${a}`;

export const OPEN = 1;
export const SETTLED = 2;

const POSITION =
  "(address writer, address maker, bool isPut, uint64 strike, uint64 qty, uint64 expiry, uint128 collateral, uint128 premium, uint64 settlementPrice, bool assigned, uint8 state)";

export const coreAbi = parseAbi([
  "function writeOption((address writer, address maker, bool isPut, uint64 strike, uint64 qty, uint64 expiry, uint128 premium, uint64 quoteDeadline, uint256 nonce) q, bytes signature) returns (uint256 id)",
  "function getWriterPositionIds(address writer) view returns (uint256[])",
  `function getPosition(uint256 id) view returns (${POSITION})`,
  "function minTenor() view returns (uint64)",
  "function makers(address maker) view returns (address signer, uint128 usdcFree, uint128 usdcReserved, uint128 btcFree, uint128 btcReserved, bool active, uint128 maxPremiumPerBtc)",
  "function minPositionNotional() view returns (uint128)",
  "function paused() view returns (bool)",
  "event OptionWritten(uint256 indexed id, address indexed writer, address indexed maker, bool isPut, uint64 strike, uint64 qty, uint64 expiry, uint128 collateral, uint128 premium)",
  "event OptionSettled(uint256 indexed id, address indexed writer, uint64 settlementPrice, bool assigned, uint128 intrinsicUsdc, bool viaFallback)",
  // So a revert reads as its name, not as bytes.
  "error ExpiryOutOfRange()",
  "error InsufficientMakerInventory()",
  "error InsufficientMakerLiquidity()",
  "error InvalidOptionParams()",
  "error InvalidPremium()",
  "error InvalidQuoteSignature()",
  "error MakerNotActive()",
  "error NonceAlreadyUsed()",
  "error NotQuoteWriter()",
  "error PositionTooLarge()",
  "error PositionTooSmall()",
  "error PremiumAboveMakerCap()",
  "error ProtocolCapReached()",
  "error QuoteExpired()",
  "error EnforcedPause()",
  "error ReentrancyGuardReentrantCall()",
  "error SafeERC20FailedOperation(address token)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
]);

export const tokenAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function faucet()",
  "function faucetCooldown(address who) view returns (uint256)",
  "error FaucetCooldown(uint256 availableAt)",
]);

export function giwa(rpcUrl) {
  return defineChain({
    id: CHAIN_ID,
    name: "GIWA Sepolia",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    blockExplorers: { default: { name: "GIWA Explorer", url: EXPLORER } },
    contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
    testnet: true,
  });
}

export function createChain(rpcUrl) {
  const chain = giwa(rpcUrl);
  const transport = http(rpcUrl, { timeout: 20_000, retryCount: 2 });
  const pub = createPublicClient({ chain, transport, pollingInterval: 800 });
  const walletFor = (account) => createWalletClient({ account, chain, transport });
  return { chain, pub, walletFor };
}

/** USDC (6 decimals) a put of `qty` sats at `strike` (1e8) locks: OptionMath.notionalUsdc, rounded up. */
export const notionalUsdc = (strike, qty) => (strike * qty + 10n ** 10n - 1n) / 10n ** 10n;

/** The OptionWritten or OptionSettled event in a receipt's logs, decoded, or null. */
export function eventIn(logs, eventName) {
  for (const log of logs) {
    if (log.address.toLowerCase() !== ADDR.core.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: coreAbi, data: log.data, topics: log.topics });
      if (ev.eventName === eventName) return { ...ev.args, txHash: log.transactionHash, blockNumber: log.blockNumber };
    } catch {
      // another event of the core
    }
  }
  return null;
}

/** A revert or RPC failure in a few words: the contract error's name when there is one. */
export function reasonOf(err) {
  const walk = (e) => {
    for (let x = e; x; x = x.cause) {
      if (x.data?.errorName) return `${x.data.errorName}${x.data.args?.length ? `(${x.data.args.join(", ")})` : ""}`;
    }
    return null;
  };
  return walk(err) ?? err?.shortMessage ?? (err instanceof Error ? err.message.split("\n")[0] : String(err));
}
