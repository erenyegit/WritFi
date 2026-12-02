/**
 * One JSON-RPC call to the matcher over HTTP, with a bound on how long it
 * waits for the answer. No app imports, so `node --test` runs it against a
 * real server (jsonrpc.test.ts).
 */

export class ApiError extends Error {
  code: number;
  /** The JSON-RPC error's `data`, when the matcher sends one (e.g. offchain_cancelled on a refused revoke). */
  data?: any;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/**
 * A read (positions, balance, orders, the instrument list, a relay status, a
 * login): without an answer by then it fails like any other failed read and is
 * tried again on the next poll. The live matcher answers in well under 1 s.
 */
export const READ_TIMEOUT_MS = 5_000;

/**
 * An order, a cancel or a relay submit. The matcher may have processed it
 * without the answer reaching this page, so running out of time leaves its
 * outcome unknown (OutcomeUnknownError), never a plain failure.
 */
export const WRITE_TIMEOUT_MS = 20_000;

/**
 * No JSON-RPC answer from the matcher: nothing came back in time
 * ("timeout"), the request failed in transit ("network"), or what came back
 * was not the matcher's answer, e.g. a proxy's 502 page ("unreadable"). The
 * matcher may or may not have received the call.
 */
export class NoAnswerError extends Error {
  method: string;
  reason: "timeout" | "network" | "unreadable";
  constructor(method: string, reason: NoAnswerError["reason"], detail: string) {
    super(detail);
    this.name = "NoAnswerError";
    this.method = method;
    this.reason = reason;
  }
}

/**
 * A call that changes state (an order, a cancel) got no answer: it may have
 * gone through. The message says so, for a toast after the action's label.
 */
export class OutcomeUnknownError extends Error {
  noAnswer: NoAnswerError;
  constructor(e: NoAnswerError) {
    super(
      `${e.message}, so whether it went through is not known: it may have. Open orders, Positions and Trade history show it once the matcher answers; check them before sending it again`,
    );
    this.name = "OutcomeUnknownError";
    this.noAnswer = e;
  }
}

/**
 * The error a state-changing `method` reports: its own missing answer becomes
 * an unknown outcome. A missing answer to another call made before it (the
 * login after a refused token) means `method` itself was never sent, and says
 * so. A JSON-RPC error answer stays as it is.
 */
export const writeOutcome = (e: unknown, method: string): unknown => {
  if (!(e instanceof NoAnswerError)) return e;
  if (e.method === method) return new OutcomeUnknownError(e);
  return new Error(`not sent: ${e.method === "private/login" ? "logging in again" : e.method} failed (${e.message})`);
};

export type CallOpts = { token?: string; timeoutMs: number; id: number; fetchImpl?: typeof fetch };

/**
 * POST one call and wait at most `timeoutMs` for the whole answer (headers and
 * body). Past that the request is aborted, which also closes a connection the
 * server holds open without answering.
 */
export async function callRpc<T = any>(url: string, method: string, params: unknown, opts: CallOpts): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs);
  const late = () => new NoAnswerError(method, "timeout", `no answer from the matcher within ${opts.timeoutMs / 1000} s`);
  try {
    let res: Response;
    try {
      res = await (opts.fetchImpl ?? fetch)(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: opts.id, method, params }),
        signal: ctl.signal,
      });
    } catch (e) {
      if (ctl.signal.aborted) throw late();
      throw new NoAnswerError(method, "network", `the connection to the matcher failed (${(e as Error)?.message ?? e})`);
    }
    let body: any;
    try {
      body = await res.json();
    } catch {
      if (ctl.signal.aborted) throw late();
      throw new NoAnswerError(method, "unreadable", `the matcher's answer could not be read (HTTP ${res.status})`);
    }
    if (!body || typeof body !== "object" || body.jsonrpc !== "2.0")
      throw new NoAnswerError(method, "unreadable", `the matcher's answer could not be read (HTTP ${res.status})`);
    if (body.error) throw new ApiError(body.error.code, body.error.message, body.error.data);
    return body.result as T;
  } finally {
    clearTimeout(timer);
  }
}
