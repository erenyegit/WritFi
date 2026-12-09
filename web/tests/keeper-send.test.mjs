// node --test web/tests  (needs anvil from Foundry; skipped without it)
//
// The keeper's send path (sendSigned, sendNext and rpcTransport in
// lib/desk/rpcFallback.ts) against a real node: anvil behind two local proxies,
// the first of which takes the transaction and then loses the answer (drops the
// connection, or answers after the timeout), the second of which passes
// everything through. Either can also answer a frozen transaction count (in
// eth_getTransactionCount, and in the nonce eth_fillTransaction fills in), as a
// node that has not seen the keeper's last send yet.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";

import { createPublicClient, createWalletClient, encodeFunctionData, keccak256, parseEther } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";

import { coreAbi } from "../lib/abi.generated.ts";
import { Nonces, rpcTransport, sendNext, sendSigned } from "../lib/desk/rpcFallback.ts";

const hasAnvil = spawnSync("anvil", ["--version"]).status === 0;

// anvil's well-known dev accounts #1 and #2, from its public test mnemonic; local only.
const ANVIL_MNEMONIC = "test test test test test test test test test test test junk";
const FUNDED = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 1 });
const SECOND = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 2 });
const THIRD = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 3 });
const FOURTH = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 4 });
const FIFTH = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 5 });
const EMPTY = privateKeyToAccount("0x" + "11".repeat(32));
const SINK = "0x000000000000000000000000000000000000dEaD";
const REVERTER = "0x00000000000000000000000000000000000c0de0";

let anvil;
let node = "";
const chain = { id: 91342, name: "anvil", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [] } } };

/** A proxy in front of anvil that records what it was asked; `lose` decides what happens to a send's answer. */
function proxy() {
  const p = { lose: null, count: null, calls: [], sent: [], url: "" };
  p.server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const msg = JSON.parse(body);
      p.calls.push(msg.method);
      if (msg.method === "eth_sendRawTransaction") p.sent.push(msg.params[0]);
      if (msg.method === "eth_getTransactionCount" && p.count !== null) {
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: `0x${p.count.toString(16)}` }));
      }
      const r = await fetch(node, { method: "POST", headers: { "content-type": "application/json" }, body });
      let text = await r.text();
      // viem fills a transaction through the node (eth_fillTransaction): a lagging node fills in its own count.
      if (msg.method === "eth_fillTransaction" && p.count !== null && msg.params[0]?.nonce === undefined) {
        const filled = JSON.parse(text);
        if (filled.result?.tx) filled.result.tx.nonce = `0x${p.count.toString(16)}`;
        text = JSON.stringify(filled);
      }
      if (msg.method === "eth_sendRawTransaction" && p.lose === "drop") return void res.destroy();
      if (msg.method === "eth_sendRawTransaction" && p.lose === "late") return void setTimeout(() => res.writeHead(200).end(text), 3_000);
      res.writeHead(r.status, { "content-type": "application/json" }).end(text);
    });
  });
  return p;
}
const first = proxy();
const second = proxy();

const rpc = (method, params = []) =>
  fetch(node, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json());

function clients(account) {
  const transport = rpcTransport([first.url, second.url], { timeout: 1_000 });
  return {
    wallet: createWalletClient({ account, chain, transport }),
    reader: createPublicClient({ chain, transport }),
    direct: createPublicClient({ chain, transport: rpcTransport([node], { timeout: 5_000 }) }),
  };
}

function reset(lose, count = null) {
  first.lose = lose;
  for (const p of [first, second]) {
    p.count = count;
    p.calls.length = 0;
    p.sent.length = 0;
  }
}

describe("the keeper's send path", { skip: hasAnvil ? false : "anvil is not installed" }, () => {
  before(async () => {
    anvil = spawn("anvil", ["--port", "0", "--chain-id", "91342"], { stdio: ["ignore", "pipe", "ignore"] });
    node = await new Promise((resolve, reject) => {
      let out = "";
      anvil.stdout.on("data", (c) => {
        out += c;
        const m = out.match(/Listening on (\S+)/);
        if (m) resolve(`http://${m[1]}`);
      });
      anvil.on("exit", () => reject(new Error("anvil exited")));
    });
    for (const p of [first, second]) {
      await new Promise((r) => p.server.listen(0, "127.0.0.1", r));
      p.url = `http://127.0.0.1:${p.server.address().port}`;
    }
    // A contract whose every call reverts with PositionNotOpen(), the way settleMany refuses a settled position.
    const selector = "0x" + encodeFunctionData({ abi: [{ type: "function", name: "PositionNotOpen", inputs: [] }] }).slice(2, 10);
    await rpc("anvil_setCode", [REVERTER, `0x63${selector.slice(2)}60e01b60005260046000fd`]);
  });
  after(() => {
    anvil?.kill();
    first.server.close();
    second.server.close();
  });

  for (const lose of ["drop", "late"]) {
    test(`the first endpoint takes the transaction and the answer is lost (${lose}): one transaction, one hash`, async () => {
      reset(lose);
      const { wallet, reader, direct } = clients(FUNDED);
      const nonce = await direct.getTransactionCount({ address: FUNDED.address });
      const hash = await sendSigned(wallet, reader, { to: SINK, data: "0x" }, { lookForMs: 5_000 });

      // The first endpoint got it once; the fallback sent the very same signed bytes, nothing re-signed.
      assert.equal(first.sent.length, 1);
      assert.ok(second.sent.length >= 1, "the fallback should have sent it again");
      assert.ok([...first.sent, ...second.sent].every((raw) => raw === first.sent[0]));
      assert.equal(hash, keccak256(first.sent[0]));

      const receipt = await direct.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success");
      assert.equal(await direct.getTransactionCount({ address: FUNDED.address }), nonce + 1);
    });
  }

  test("without sendSigned, the same lost answer reads as a failure although the transaction went through", async () => {
    reset("drop");
    const { wallet, direct } = clients(SECOND);
    const nonce = await direct.getTransactionCount({ address: SECOND.address });
    let err;
    await wallet.sendTransaction({ to: SINK, value: parseEther("0.01") }).catch((e) => (err = e));
    assert.ok(err, "the plain send should throw");
    assert.match(err.details ?? err.message, /nonce too low|already known/i);
    assert.equal(await direct.getTransactionCount({ address: SECOND.address }), nonce + 1);
  });

  test("a send no endpoint took still fails, with the node's reason", async () => {
    reset(null);
    const { wallet, reader } = clients(EMPTY);
    let err;
    await sendSigned(wallet, reader, { to: SINK, data: "0x" }, { lookForMs: 300 }).catch((e) => (err = e));
    // A key with no ETH: viem stops at the gas estimate or the send; either way nothing went out.
    assert.ok(err);
    assert.match(err.message, /insufficient funds|exceeds the balance/i);
    assert.equal(first.sent.length + second.sent.length <= 1, true);
  });

  test("a node that has not counted the last send gives its nonce again: plain sendSigned is refused", async () => {
    const { wallet, reader, direct } = clients(THIRD);
    const start = await direct.getTransactionCount({ address: THIRD.address });
    reset(null, start); // every count answer stays at the start, as the lagging node did
    await sendSigned(wallet, reader, { to: SINK, data: "0x" }, { lookForMs: 300 });
    let err;
    await sendSigned(wallet, reader, { to: SINK, data: "0x01" }, { lookForMs: 300 }).catch((e) => (err = e));
    assert.ok(err, "the second send reuses the nonce");
    assert.match(err.details ?? err.message, /nonce too low|already known/i);
    reset(null);
    assert.equal(await direct.getTransactionCount({ address: THIRD.address }), start + 1);
  });

  test("sendNext sends batch after batch through that node: each follows the last, all land", async () => {
    const { wallet, reader, direct } = clients(FOURTH);
    const start = await direct.getTransactionCount({ address: FOURTH.address });
    reset(null, start);
    const nonces = new Nonces();
    const hashes = [];
    for (let i = 0; i < 4; i++) hashes.push(await sendNext(wallet, reader, nonces, { to: SINK, data: `0x0${i}` }, { lookForMs: 300 }));
    reset(null);
    const receipts = await Promise.all(hashes.map((hash) => direct.waitForTransactionReceipt({ hash })));
    assert.ok(receipts.every((r) => r.status === "success"));
    const txs = await Promise.all(hashes.map((hash) => direct.getTransaction({ hash })));
    assert.deepEqual(txs.map((t) => t.nonce), [start, start + 1, start + 2, start + 3]);
  });

  test("sendNext skips a nonce another sender used, and goes on", async () => {
    const { wallet, reader, direct } = clients(FIFTH);
    const start = await direct.getTransactionCount({ address: FIFTH.address });
    // Another process with the same key sends first, outside these nonces.
    const other = createWalletClient({ account: FIFTH, chain, transport: rpcTransport([node], { timeout: 5_000 }) });
    await direct.waitForTransactionReceipt({ hash: await other.sendTransaction({ to: SINK, value: 1n }) });
    reset(null, start); // and the node this process asks has not seen it
    const hash = await sendNext(wallet, reader, new Nonces(), { to: SINK, data: "0x" }, { lookForMs: 300 });
    reset(null);
    const tx = await direct.getTransaction({ hash });
    assert.equal(tx.nonce, start + 1);
    assert.equal((await direct.waitForTransactionReceipt({ hash })).status, "success");
  });

  test("a real revert is not retried and not sent to the fallback", async () => {
    reset(null);
    const { reader } = clients(FUNDED);
    let err;
    await reader
      .simulateContract({ account: FUNDED, abi: coreAbi, address: REVERTER, functionName: "settleMany", args: [[1n], "0x"] })
      .catch((e) => (err = e));
    assert.ok(err);
    assert.equal(err.cause?.data?.errorName, "PositionNotOpen");
    assert.deepEqual(first.calls, ["eth_call"]);
    assert.deepEqual(second.calls, []);
  });
});
