import { errorMessage } from "./errors";

/** EIP-1193 -32002: the wallet still has an earlier request open. */
const REQUEST_PENDING = -32002;

/** Why connecting or switching the network failed, for the person at the button. */
export function connectError(err: unknown): string {
  for (let e = err; e; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === REQUEST_PENDING) {
      return "Your wallet already has a request open. Open the wallet to answer it.";
    }
  }
  return errorMessage(err);
}
