import { Api } from "./api.ts";
import { Chain, safeError } from "./chain.ts";
import type { Config } from "./config.ts";
import { Db } from "./db.ts";
import { Engine } from "./engine.ts";
import { Feeds } from "./feeds.ts";
import { Indexer } from "./indexer.ts";
import { Keeper } from "./keeper.ts";
import { Relayer } from "./relayer.ts";
import { Submitter } from "./submitter.ts";

export interface Matcher {
  cfg: Config;
  db: Db;
  chain: Chain;
  feeds: Feeds;
  engine: Engine;
  submitter: Submitter;
  indexer: Indexer;
  keeper: Keeper | null;
  relayer: Relayer;
  api: Api;
  stop(): Promise<void>;
}

/** Wire the single-process service: sequencer, submitter, indexer, feeds and API. */
export async function startMatcher(cfg: Config, opts: { nowFn?: () => number; listen?: boolean } = {}): Promise<Matcher> {
  const db = await Db.open(cfg.dataDir);
  const chain = new Chain(cfg);
  const feeds = new Feeds(cfg, opts.nowFn);
  feeds.start();
  if (cfg.indexSource !== "manual") await feeds.refreshIndex().catch(() => undefined);
  const engine = new Engine(db, chain, feeds, cfg.clearing, cfg.teamMaker);
  engine.fault = cfg.local ? (process.env.MATCHER_FAULT ?? "") : "";
  await engine.loadSeries();
  await engine.rebuild();
  // Fault injection for crash tests exists only on a local chain.
  const submitter = new Submitter(engine, chain, db, { fault: cfg.local ? (process.env.MATCHER_FAULT ?? "") : "" });
  engine.on((topic) => {
    if (topic === "fill") submitter.kick();
  });
  const indexer = new Indexer(engine, chain, db, cfg.deployBlock, cfg.indexerPace);
  await indexer.init();
  await indexer.tick();
  // Resolve what was in flight before the restart in the background; the API and
  // the indexer run meanwhile, and nothing new is sent until it is done.
  void submitter.recover().catch((err) => console.error("[recover]", err));
  await Keeper.ensureSchema(db);
  const keeper = cfg.keeperKey && cfg.proofSource !== "none" ? new Keeper(cfg, engine, chain, db, cfg.keeperKey, indexer) : null;
  // Sponsored grants and revokes. Unfinished requests are queued again before the
  // API listens, so they keep their place ahead of anything new on their sender.
  const relayer = new Relayer(cfg, engine, chain, db, { fault: cfg.local ? (process.env.MATCHER_FAULT ?? "") : "" });
  await relayer.init();
  const api = new Api(cfg, engine, submitter, indexer, keeper, relayer);
  if (opts.listen !== false) await api.listen(cfg.port);
  indexer.start();
  keeper?.start();
  relayer.start();
  // A restart forgets every session; the ends of those behind open orders are read
  // again here (after a refused read, not before 15 s), so sweepExpired sees them.
  let sessionsAt = 0;
  let loadingSessions = false;
  const loadSessions = async () => {
    if (loadingSessions || Date.now() < sessionsAt) return;
    loadingSessions = true;
    await engine.loadOpenSessions().catch((err) => {
      sessionsAt = Date.now() + 15_000;
      console.error("[sweep] sessions:", safeError(err));
    });
    loadingSessions = false;
  };
  const idle = setInterval(() => api.dropIdle(), 60_000);
  const sweep = setInterval(() => {
    void loadSessions();
    void engine
      .sweepExpired()
      .then(() => engine.uncross())
      .then(() => engine.retryDeferredReserve())
      .catch((err) => console.error("[sweep]", (err as Error).message));
  }, 1_000);

  return {
    cfg,
    db,
    chain,
    feeds,
    engine,
    submitter,
    indexer,
    keeper,
    relayer,
    api,
    async stop() {
      clearInterval(sweep);
      clearInterval(idle);
      relayer.stop();
      keeper?.stop();
      indexer.stop();
      submitter.stop();
      feeds.stop();
      if (opts.listen !== false) await api.close();
      await db.close();
    },
  };
}
