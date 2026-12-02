/** Run INSIDE the matcher container, after deployment. Reads the live process
 * via loopback, never opens its PGlite directory, never signs or sends a tx.
 * node /app/matcher/scripts/trader-funnel.ts --classes /data/trader-wallet-classes.json [--csv]
 * --input <report.json> instead of HTTP supports an operator's offline export. */
import { readFileSync } from "node:fs";
import { classifyFunnel, funnelCsv, type Funnel } from "../src/trader-funnel.ts";
const args = process.argv.slice(2);
const options = new Map<string, string>();
let invalid = false, csv = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--csv' && !csv) csv = true;
  else if (['--classes', '--input'].includes(arg) && !options.has(arg) && args[i + 1] && !args[i + 1].startsWith('--')) options.set(arg, args[++i]);
  else invalid = true;
}
const value = (name: string) => options.get(name);
if (invalid || !value('--classes')) {
  console.error('usage: node matcher/scripts/trader-funnel.ts --classes <wallet-classes.json> [--input <snapshot.json>] [--csv]');
  process.exit(2);
}
try {
  let raw: Funnel & {team_maker?:string|null};
  if(value('--input')) raw=JSON.parse(readFileSync(value('--input')!,'utf8'));
  else {
    const port=Number(process.env.PORT??8790);
    if(!Number.isInteger(port)||port<1||port>65535) throw new Error('Invalid PORT');
    const response=await fetch(`http://127.0.0.1:${port}/ops/trader-funnel`,{headers:{'x-writ-local-report':'1'},signal:AbortSignal.timeout(15000)});
    if(!response.ok) throw new Error(`Local report unavailable (HTTP ${response.status}); deploy matcher first`);
    raw=await response.json() as typeof raw;
  }
  const report=classifyFunnel(raw,JSON.parse(readFileSync(value('--classes')!,'utf8')),raw.team_maker);
  if(csv) process.stdout.write(funnelCsv(report));
  else console.log(JSON.stringify({as_of:report.as_of,login_tracking_since:report.login_tracking_since,log_seq:report.log_seq,summary:report.summary},null,2));
} catch(e) {
  console.error(`Trader funnel not produced: ${(e as Error).message}`);
  process.exitCode=1;
}
