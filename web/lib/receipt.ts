import type { Hash, TransactionReceipt } from "viem";

/**
 * The receipt of a transaction as the wallet finally sent it.
 *
 * A wallet can replace a pending transaction: "speed up" sends the same call
 * again, "cancel" sends an empty one in its place. viem follows both and hands
 * back the replacement's receipt, which for a cancelled one is a success with
 * nothing in it. Taken as it is, that reads as "Position opened".
 */

type ReplacedBy = { reason: "cancelled" | "replaced" | "repriced" };

interface ReceiptClient {
  waitForTransactionReceipt: (args: {
    hash: Hash;
    onReplaced: (replacement: ReplacedBy) => void;
  }) => Promise<TransactionReceipt>;
}

export async function finalReceipt(client: ReceiptClient, hash: Hash): Promise<TransactionReceipt> {
  const seen: { reason?: ReplacedBy["reason"] } = {};
  const receipt = await client.waitForTransactionReceipt({
    hash,
    onReplaced: (r) => {
      seen.reason = r.reason;
    },
  });
  if (seen.reason === "cancelled") throw new Error("You cancelled this transaction in your wallet.");
  if (seen.reason === "replaced") throw new Error("Your wallet sent a different transaction in place of this one.");
  return receipt;
}
