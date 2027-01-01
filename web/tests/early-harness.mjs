// Runs Early access's own store, routes and components under node --test:
// "@/" paths, TypeScript and JSX, a throwaway database (PGlite), and X answered
// by `X` below instead of the network. Nothing here reaches a live service.
//
// `mount` renders components with a small stand-in for React's hooks: enough to
// run effects, state and handlers and to read the text that comes out, with no
// browser.
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(import.meta.url)("typescript");

const file = (base) =>
  [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((f) => existsSync(f) && /\.[a-z]+$/.test(f));
const js = (source) => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });

const STUBS = {
  react: `const r = () => globalThis.__hooks;
    export const useState = (v) => r().useState(v), useRef = (v) => r().useRef(v), useMemo = (f, d) => r().useMemo(f, d),
      useCallback = (f, d) => r().useMemo(() => f, d), useEffect = (f, d) => r().useEffect(f, d),
      useLayoutEffect = useEffect, useId = () => "id";`,
  wagmi: `export const useAccount = () => ({}), usePublicClient = () => undefined, useSignMessage = () => ({});`,
  // No transaction is ever sent from a test; any other hook of that file is an error here.
  "@/lib/hooks": `export const useTx = () => ({ busy: false, state: { status: "idle" }, send: async () => null });`,
  "@/components/WalletButton": `export const WalletButton = () => null;`,
  "next/link": `export default "a";`,
};

registerHooks({
  resolve(specifier, context, next) {
    const from = context.parentURL?.startsWith("file:") ? path.dirname(fileURLToPath(context.parentURL)) : WEB;
    const ours = !from.includes("node_modules");
    if (ours && Object.hasOwn(STUBS, specifier)) return js(STUBS[specifier]);
    if (specifier === "next/server") return next("next/server.js", context);
    const base = specifier.startsWith("@/") ? path.join(WEB, specifier.slice(2)) : specifier.startsWith(".") ? path.resolve(from, specifier) : null;
    const hit = base && ours && file(base);
    return hit ? { url: pathToFileURL(hit).href, shortCircuit: true } : next(specifier, context);
  },
  load(url, context, next) {
    if (!/\.tsx?$/.test(url)) return url.endsWith(".json") ? next(url, { ...context, importAttributes: { type: "json" } }) : next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
      fileName: fileURLToPath(url),
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

// PGlite's data goes under the working directory (db.ts).
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
process.chdir(mkdtempSync(path.join(tmpdir(), "writ-early-")));
for (const k of Object.keys(process.env)) if (/^(X_|EARLY_)/.test(k)) delete process.env[k];
Object.assign(process.env, {
  X_API_URL: "http://x.test",
  X_CLIENT_ID: "fake",
  X_CLIENT_SECRET: "fake",
  X_API_KEY: "fake",
  X_API_SECRET: "fake",
  X_ACCESS_TOKEN: "fake",
  X_ACCESS_TOKEN_SECRET: "fake",
  EARLY_FINAL_WAVE_POST: "2100000000000000001",
  EARLY_FRIDAY_SETTLEMENT_POST: "2100000000000000002",
  EARLY_DECEMBER_SETTLEMENTS_POST: "2100000000000000003",
});

/**
 * X as the tests set it. `me` is the account signing in, who has done all that
 * is asked. `during` runs once, while X is being asked: whatever happens in the
 * meantime. `post` is what a looked-up post shows.
 */
export const X = { me: null, during: null, post: null, followers: [], refuseCodes: false, calls: [] };

globalThis.fetch = async (input) => {
  const url = new URL(input);
  if (url.origin !== "http://x.test") throw new Error(`a test reached for ${url.origin}`);
  X.calls.push(url.pathname);
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.pathname === "/2/oauth2/token") return X.refuseCodes ? json({}, 400) : json({ access_token: "t" });
  if (url.pathname === "/2/oauth2/revoke") return json({});
  if (url.pathname === "/2/users/me") return json({ data: X.me ?? { id: "1", username: "Writ_Fi" } });
  if (url.pathname.endsWith("/followers")) return json({ data: X.followers });
  const during = X.during;
  X.during = null;
  await during?.();
  if (url.pathname.endsWith("/liked_tweets")) return json({ data: X.liked.map((id) => ({ id })) });
  if (url.pathname === "/2/tweets/search/recent") {
    const query = url.searchParams.get("query");
    const post = /(?:retweets_of_tweet_id|conversation_id):(\d+)/.exec(query)[1];
    const type = query.includes("is:reply") ? "replied_to" : "retweeted";
    return json({ data: [{ author_id: X.author, conversation_id: post, referenced_tweets: [{ type, id: post }] }] });
  }
  if (url.pathname.startsWith("/2/tweets/")) return json({ data: X.post });
  throw new Error(`no answer for ${url.pathname}`);
};

/** Lets everything already under way (fetches, their handlers) finish. */
export const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

/**
 * Renders an element made with `h`, keeps it rendered as state changes, and
 * reads it back: `find` the props of what a component or tag was given, `text`
 * all the text. Components are told apart by their place in the tree.
 */
export function mount(element) {
  const cells = new Map();
  let nodes = [];
  let effects = [];
  let at = null;
  let dirty = false;
  const cell = (make) => {
    const list = cells.get(at.path) ?? cells.set(at.path, []).get(at.path);
    const i = at.i++;
    return (list[i] ??= make());
  };
  const changed = (a, b) => !a || !b || a.some((x, i) => !Object.is(x, b[i]));
  const hooks = {
    useState(first) {
      const c = cell(() => {
        const made = { value: typeof first === "function" ? first() : first };
        made.set = (v) => {
          made.value = typeof v === "function" ? v(made.value) : v;
          dirty = true;
          queueMicrotask(() => dirty && draw());
        };
        return made;
      });
      return [c.value, c.set];
    },
    useRef: (v) => cell(() => ({ current: v })),
    useMemo(fn, deps) {
      const c = cell(() => ({}));
      if (changed(c.deps, deps)) Object.assign(c, { value: fn(), deps });
      return c.value;
    },
    useEffect(fn, deps) {
      const c = cell(() => ({}));
      if (!changed(c.deps, deps)) return;
      c.deps = deps;
      effects.push(() => {
        c.end?.();
        c.end = fn();
      });
    },
  };
  const walk = (node, path) => {
    if (node === null || node === undefined || typeof node === "boolean") return;
    if (Array.isArray(node)) return node.forEach((n, i) => walk(n, `${path}.${n?.key ?? i}`));
    if (typeof node !== "object") return void nodes.push({ text: String(node) });
    const { type, props } = node;
    nodes.push({ type, props });
    if (typeof type !== "function") return walk(props.children, `${path}/${String(type)}`);
    const own = `${path}/${type.name}`;
    at = { path: own, i: 0 };
    walk(type(props), own);
  };
  const draw = () => {
    dirty = false;
    nodes = [];
    effects = [];
    globalThis.__hooks = hooks;
    walk(element, "");
    for (const run of effects) run();
  };
  draw();
  return {
    find: (match) => nodes.filter((n) => n.type && (n.type === match || n.type.name === match)).map((n) => n.props),
    text: () => nodes.flatMap((n) => (n.text === undefined ? [] : [n.text])).join(""),
    unmount: () => cells.forEach((list) => list.forEach((c) => c.end?.())),
  };
}
/** An element, as JSX would make it. */
export const h = (type, props = {}) => ({ type, props });
