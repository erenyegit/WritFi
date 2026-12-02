import { cfg, wsUrl } from "./config";
import { callRpc, READ_TIMEOUT_MS } from "./jsonrpc.ts";

export { ApiError, NoAnswerError, OutcomeUnknownError, READ_TIMEOUT_MS, WRITE_TIMEOUT_MS, writeOutcome } from "./jsonrpc.ts";

let rpcId = 0;
/**
 * A matcher call. It waits at most `timeoutMs` for the answer: a read by
 * default; an order, a cancel or a relay submit passes WRITE_TIMEOUT_MS.
 */
export const rpc = <T = any>(method: string, params: unknown = {}, token?: string, timeoutMs = READ_TIMEOUT_MS): Promise<T> =>
  callRpc<T>(cfg.matcherUrl, method, params, { token, timeoutMs, id: ++rpcId });

type Handler = (data: any) => void;

/** One WebSocket with channel subscriptions and automatic resubscribe. */
export class Channels {
  private ws: WebSocket | null = null;
  private handlers = new Map<string, Set<Handler>>();
  private closed = false;
  private loginParams: (() => Promise<unknown>) | null = null;
  onStatus: (up: boolean) => void = () => {};

  /**
   * Private channels need a logged-in socket; re-signed on every reconnect.
   * A new login (another account, a new key) or none: private subscriptions
   * wait for this login's answer, not an earlier one's.
   */
  setLogin(fn: (() => Promise<unknown>) | null) {
    this.loginParams = fn;
    this.authed = false;
    if (fn && this.ws?.readyState === WebSocket.OPEN) void this.sendLogin();
  }

  private authed = false;

  private async sendLogin() {
    const fn = this.loginParams;
    if (!fn || this.ws?.readyState !== WebSocket.OPEN) return;
    const params = await fn();
    // Replaced while it was being signed (another account): the newer login is sent instead.
    if (this.loginParams !== fn || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ jsonrpc: "2.0", id: -1, method: "private/login", params }));
  }

  private subscribePrivate() {
    const priv = [...this.handlers.keys()].filter((c) => c.startsWith("0x"));
    if (priv.length && this.ws?.readyState === WebSocket.OPEN)
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "public/subscribe", params: { channels: priv } }));
  }

  connect() {
    this.closed = false;
    const ws = new WebSocket(wsUrl());
    this.ws = ws;
    ws.onopen = () => {
      this.onStatus(true);
      const chans = [...this.handlers.keys()].filter((c) => !c.startsWith("0x"));
      if (chans.length) ws.send(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "public/subscribe", params: { channels: chans } }));
      void this.sendLogin();
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id === -1 && msg.result?.token) {
        this.authed = true;
        this.subscribePrivate();
        return;
      }
      if (msg.method !== "subscription") return;
      const set = this.handlers.get(msg.params.channel);
      set?.forEach((h) => h(msg.params.data));
    };
    ws.onclose = () => {
      this.authed = false;
      this.onStatus(false);
      if (!this.closed) setTimeout(() => this.connect(), 1_000);
    };
  }

  close() {
    this.closed = true;
    this.ws?.close();
  }

  subscribe(channel: string, h: Handler): () => void {
    const key = channel.startsWith("0x") ? channel.toLowerCase() : channel;
    let set = this.handlers.get(key);
    if (!set) {
      set = new Set();
      this.handlers.set(key, set);
      const isPrivate = key.startsWith("0x");
      if (this.ws?.readyState === WebSocket.OPEN && (!isPrivate || this.authed))
        this.ws.send(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "public/subscribe", params: { channels: [key] } }));
    }
    set.add(h);
    return () => {
      set!.delete(h);
      if (set!.size || this.handlers.get(key) !== set) return;
      // The last listener of an account channel is gone (another account, a
      // closed session): the socket stops receiving it.
      this.handlers.delete(key);
      if (key.startsWith("0x") && this.ws?.readyState === WebSocket.OPEN)
        this.ws.send(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "public/unsubscribe", params: { channels: [key] } }));
    };
  }
}
