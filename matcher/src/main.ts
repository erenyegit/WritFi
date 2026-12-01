import { loadConfig } from "./config.ts";
import { startMatcher } from "./server.ts";

const cfg = loadConfig();
const m = await startMatcher(cfg);
console.log(
  `[matcher] listening on http://${cfg.host}:${cfg.port} (ws /ws) · clearing ${cfg.clearing} · index ${cfg.indexSource}` +
    ` · team maker ${cfg.teamMaker ?? "not set"}` +
    ` · relayer ${m.relayer.enabled ? `on (join ${m.relayer.status().join_sender}, revoke ${m.relayer.status().revoke_sender})` : "off"}` +
    (cfg.local ? " · local chain" : ""),
);

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    await m.stop();
    process.exit(0);
  });
}
