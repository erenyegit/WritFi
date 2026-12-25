/**
 * Where the market lives on chain.
 *
 * Contract addresses are public facts about a deployment, so they live in code
 * next to the ABI that talks to them instead of in dashboard env vars. A new
 * deployment is one commit, and the browser and the server can never disagree
 * about which contract they are using.
 */

import { previewMisbuilt } from "./previewGuard";

type Address = `0x${string}`;

export interface Deployment {
  chainId: number;
  core: Address;
  /** Settlement price source (PythAccumulatorAdapter). */
  oracle: Address;
  usdc: Address;
  btc: Address;
  /** The maker this app quotes for; its signer is QUOTER_PRIVATE_KEY. */
  maker: Address;
  /** First block of the core contract, for event scans. */
  deployBlock: bigint;
  eip712: { name: string; version: string };
  /** WritOptions v3: a writer may buy a position back before expiry. */
  earlyClose: boolean;
  /**
   * Writ Points and Early access run on this deployment. Off for the preview:
   * its positions are not counted anywhere, Points included.
   */
  points: boolean;
}

/** GIWA Sepolia, second deployment (2026-09-24). */
export const giwaSepoliaDeployment: Deployment = {
  chainId: 91342,
  core: "0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2",
  oracle: "0x3B47e405e8195F5528958f568a48c6C723a9E5BD",
  usdc: "0x0b76264Bb1eD80e5FB219828464d0C809567e309",
  btc: "0xD23c5fA0f4029874be6338fdaDC66e81709DAbFf",
  maker: "0xD8654bB768b3D37bCf0f4211743a8149481E1eEa",
  deployBlock: 36895802n,
  eip712: { name: "WritOptions", version: "2" },
  earlyClose: false,
  points: true,
};

const ZERO = "0x0000000000000000000000000000000000000000" as Address;

/**
 * The early-close preview (earn-preview.writ.fi): its own WritOptions v3, maker
 * and signer on GIWA Sepolia, with the faucet tokens and Pyth adapter of the
 * deployment above. Deployed 2026-12-22; testnet limits of 1,000 USDC a position
 * and 50,000 USDC in total.
 */
export const earnPreviewDeployment: Deployment = {
  chainId: 91342,
  core: "0x015F9759b9c6B9b18452e118a5B6754364FD64D3",
  oracle: giwaSepoliaDeployment.oracle,
  usdc: giwaSepoliaDeployment.usdc,
  btc: giwaSepoliaDeployment.btc,
  maker: "0xFc412415322727166B649D90E45d02ba3AAb9dfC",
  deployBlock: 44610895n,
  eip712: { name: "WritOptions", version: "3" },
  earlyClose: true,
  points: false,
};

/**
 * A local chain for end-to-end tests (an anvil fork of GIWA Sepolia): its
 * addresses come from NEXT_PUBLIC_LOCAL_DEPLOYMENT, JSON written by the local
 * deploy, since they change with every fresh chain.
 */
function localDeployment(): Deployment {
  const raw = process.env.NEXT_PUBLIC_LOCAL_DEPLOYMENT;
  if (!raw) throw new Error("NEXT_PUBLIC_LOCAL_DEPLOYMENT is not set");
  const j = JSON.parse(raw) as Record<string, string>;
  return {
    chainId: 91342,
    core: j.core as Address,
    oracle: j.oracle as Address,
    usdc: j.usdc as Address,
    btc: j.btc as Address,
    maker: j.maker as Address,
    deployBlock: BigInt(j.deployBlock ?? 0),
    eip712: { name: "WritOptions", version: "3" },
    earlyClose: true,
    points: false,
  };
}

/**
 * Which deployment this build talks to, fixed at build time so the browser and
 * the server agree: unset is the live one.
 */
function select(name: string | undefined): Deployment {
  // Never live by accident on the preview: see previewGuard.ts.
  if (previewMisbuilt(name ?? "", [process.env.COOLIFY_FQDN, process.env.COOLIFY_URL])) {
    throw new Error(
      "This app runs at an earn-preview address but was built for another deployment. " +
        "Set NEXT_PUBLIC_WRIT_DEPLOYMENT=earn-preview and rebuild.",
    );
  }
  switch (name ?? "") {
    case "":
    case "giwa-sepolia":
      return giwaSepoliaDeployment;
    case "earn-preview":
      if (earnPreviewDeployment.core === ZERO) throw new Error("The earn-preview deployment has no addresses yet.");
      return earnPreviewDeployment;
    case "local":
      return localDeployment();
    default:
      throw new Error(`Unknown NEXT_PUBLIC_WRIT_DEPLOYMENT: ${name}`);
  }
}

/**
 * The first deployment. Retired: its Pyth adapter cannot verify updates signed
 * by Pyth's current guardian set. Kept for links to its history.
 */
export const giwaSepoliaV1 = {
  core: "0xd2f64c2fd06AA6B8c295d7C37CE6459D89B4f7B0" as Address,
};

/** The name this build was made for: "" is the live deployment. */
export const deploymentName = process.env.NEXT_PUBLIC_WRIT_DEPLOYMENT ?? "";
export const deployment = select(deploymentName);

/** Pyth's BTC/USD price feed. */
export const BTC_USD_FEED_ID =
  "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43" as const;
