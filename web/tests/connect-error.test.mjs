// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ResourceUnavailableRpcError, SwitchChainError, UserRejectedRequestError } from "viem";

// connectError.ts imports ./errors the way Next resolves it, without the extension.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const url = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(url))) return next(url.href, context);
    }
    return next(specifier, context);
  },
});
const { connectError } = await import("../lib/connectError.ts");

test("a request already open in the wallet says where to answer it, also when wrapped", () => {
  const pending = new ResourceUnavailableRpcError(new Error("Request of type 'wallet_requestPermissions' already pending"));
  assert.match(connectError(pending), /already has a request open/);
  assert.match(connectError(new SwitchChainError(pending)), /already has a request open/);
  assert.match(connectError({ code: -32002, message: "already pending" }), /already has a request open/);
});

test("any other refusal keeps its own message", () => {
  const text = connectError(new UserRejectedRequestError(new Error("User rejected the request.")));
  assert.doesNotMatch(text, /already has a request open/);
  assert.ok(text.length > 0 && !text.includes("\n"), text);
});
