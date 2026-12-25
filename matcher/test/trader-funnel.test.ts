import assert from 'node:assert/strict';
import {test} from 'node:test';
import {privateKeyToAccount,generatePrivateKey} from 'viem/accounts';
import {loginMessage} from '../shared/orders.ts';
import { RateLimiter } from '../src/ratelimit.ts';
import {Api} from '../src/api.ts';
import {Db} from '../src/db.ts';
import {buildTraderFunnel,classifyFunnel,funnelCsv,localReportAllowed,readTraderFunnel,type LogRow} from '../src/trader-funnel.ts';

const A='0x'+'a'.repeat(40), B='0x'+'b'.repeat(40), C='0x'+'c'.repeat(40), D='0x'+'d'.repeat(40);
const since='2026-12-02T12:00:00.000Z', now='2026-12-03T15:00:00.000Z';
const mk=()=>{
 const rows:LogRow[]=[];
 const put=(kind:string,data:any,at='2026-12-02T12:01:00Z')=>rows.push({seq:rows.length+1,kind,data,at});
 const order=(a:string,n=1)=>{put('order_accepted',{order:{account:a,nonce:String(n)}});return `${a}:${n}`;};
 const fill=(id:string,taker:string,maker:string,at='2026-12-02T12:02:00Z',lots='1')=>{put('fill_matched',{id,takerId:taker,legs:[{makerId:maker,lots}]});put('fill_confirmed',{id,actual:[{makerId:maker,lots}]},at);};
 return {rows,put,order,fill};
};

test('funnel separates login, accepted order, fill and return; unclassified is not external',()=>{
 const f=mk(); const a=f.order(A), b=f.order(B);f.order(C);
 f.fill('one',a,b);f.fill('two',a,b,'2026-12-03T00:01:00Z');
 const r=classifyFunnel(buildTraderFunnel(f.rows,[{account:A,first_login:since},{account:D,first_login:since}],since,now),{external:[A,C,D],bot:[B]});
 assert.deepEqual(r.summary.find(x=>x.category==='external'),{category:'external',wallets:3,logged_in_observed:2,first_order:2,first_fill:1,traded_on_another_utc_day:1});
 assert.equal(r.summary.find(x=>x.category==='bot')?.first_fill,1);
 const csv=funnelCsv(r);assert.match(csv,/first_login_observed_utc/); assert.match(csv,/2026-12-02;2026-12-03/);
});

test('unobserved historical login stays null; no inferred login from a trade',()=>{
 const f=mk();f.order(A);
 const r=classifyFunnel(buildTraderFunnel(f.rows,[],since,now),{});
 assert.equal(r.rows[0].first_login,null); assert.equal(r.rows[0].category,'unclassified');
 assert.equal(r.summary.find(x=>x.category==='external')?.wallets,0);
});

test('matched/reverted, zero clipped legs, and duplicate confirmation never add false trades',()=>{
 const f=mk();const a=f.order(A),b=f.order(B);
 f.put('fill_matched',{id:'revert',takerId:a,legs:[{makerId:b,lots:'1'}]});f.put('fill_reverted',{id:'revert'});
 f.fill('zero',a,b,now,'0');
 let r=buildTraderFunnel(f.rows,[],since,now);assert.equal(r.rows.filter(x=>x.first_fill).length,0);
 f.fill('ok',a,b);f.put('fill_confirmed',{id:'ok',actual:[{makerId:b,lots:'1'}]},'2026-12-03T00:01:00Z');
 r=buildTraderFunnel(f.rows,[],since,now); assert.deepEqual(r.rows[0].trade_days,['2026-12-02']);
});

test('amended maker legs are excluded; confirmed maker and taker count equally',()=>{
 const f=mk();const a=f.order(A),b=f.order(B),c=f.order(C);
 f.put('fill_matched',{id:'f',takerId:a,legs:[{makerId:b,lots:'1'},{makerId:c,lots:'1'}]});
 f.put('fill_amended',{id:'f',keep:[c]});f.put('fill_confirmed',{id:'f',actual:[{makerId:c,lots:'1'}]});
 const r=buildTraderFunnel(f.rows,[],since,now);
 assert.equal(r.rows.find(x=>x.account===B)?.first_fill,null);
 assert.ok(r.rows.find(x=>x.account===C)?.first_fill);
});

test('retention uses confirmed UTC day, not matched day or number of fills',()=>{
 const f=mk();const a=f.order(A),b=f.order(B);
 f.fill('one',a,b,'2026-12-02T23:59:59Z');f.fill('two',a,b,'2026-12-03T00:00:01Z');
 assert.equal(buildTraderFunnel(f.rows,[],since,now).rows[0].trade_days.length,2);
});

test('strict class lists reject malformed/conflicting data and always isolate team maker',()=>{
 const r=buildTraderFunnel([],[],since,now);
 for(const lists of [null,[],{oops:[]},{external:['0x123']},{external:[A],bot:[A]}]) assert.throws(()=>classifyFunnel(r,lists));
 assert.throws(()=>classifyFunnel(r,{external:[B]},B));
 assert.doesNotThrow(()=>classifyFunnel(r,{external:[A,A.toUpperCase().replace('0X','0x')]},B));
});

test('report endpoint refuses proxy peers, browser origins, preflight and missing header',()=>{
 const h={'x-writ-local-report':'1',host:'127.0.0.1:8790'};
 assert.equal(localReportAllowed('GET','127.0.0.1',h),true);
 assert.equal(localReportAllowed('GET','::1',h),true);
 assert.equal(localReportAllowed('GET','172.18.0.2',{...h,'x-forwarded-for':'127.0.0.1'}),false);
 assert.equal(localReportAllowed('GET','127.0.0.1',{...h,origin:'https://evil.example'}),false);
 assert.equal(localReportAllowed('GET','127.0.0.1',{}),false);
 assert.equal(localReportAllowed('GET','127.0.0.1',{...h,host:'demo-api.writ.fi'}),false);
 assert.equal(localReportAllowed('GET','127.0.0.1',{...h,'x-forwarded-for':'1.2.3.4'}),false);
 assert.equal(localReportAllowed('OPTIONS','127.0.0.1',h),false);
});

test('real PGlite report: durable daily logins, redacted log input, snapshot stays read only',async()=>{
 const db=await Db.open(null);
 try{
  await db.recordTraderLogin(A);await db.recordTraderLogin(A.toUpperCase());
  const f=mk();const a=f.order(A),b=f.order(B);f.fill('x',a,b);
  for(const r of f.rows) await db.append(r.kind,{...r.data,sig:'NEVER_EXPORT_THIS'});
  const r=await readTraderFunnel(db);
  assert.equal(r.rows.find(x=>x.account===A)?.trade_days.length,1);
  assert.ok(r.rows.find(x=>x.account===A)?.first_login);
  assert.equal((await db.pg.query('select * from trader_login_days')).rows.length,1);
  assert.doesNotMatch(JSON.stringify(r),/NEVER_EXPORT_THIS|sig|nonce|token/);
  const again=await readTraderFunnel(db);assert.equal(again.login_tracking_since,r.login_tracking_since);
 } finally{await db.close();}
});

test('only valid API logins are recorded; repeated login does not multiply a wallet',async()=>{
 const db=await Db.open(null);
 try{
  const api=Object.create(Api.prototype) as any;
  api.cfg={loginTtlMs:60000};api.tokens=new Map();api.loginRate=new RateLimiter(0,60000);
  api.engine={db,refreshAccount:async()=>{}};
  const a=privateKeyToAccount(generatePrivateKey()),timestamp=Date.now();
  const params={account:a.address,signer:a.address,timestamp,signature:await a.signMessage({message:loginMessage(a.address,a.address,timestamp)})};
  await assert.rejects(api.login({...params,timestamp:0}));
  assert.equal((await db.pg.query('select * from trader_login_days')).rows.length,0);
  await api.login(params);await api.login(params);
  assert.equal((await db.pg.query('select * from trader_login_days')).rows.length,1);
 } finally{await db.close();}
});

test('actual HTTP export has no CORS, refuses browser/preflight, and returns aggregates without secrets',async()=>{
 const db=await Db.open(null);
 const api=new Api({host:'127.0.0.1',teamMaker:null} as any,{db,on:()=>{},series:new Map()} as any,{} as any,{} as any);
 try{
  await api.listen(0);
  const port=(api.server.address() as any).port;
  const url=`http://127.0.0.1:${port}/ops/trader-funnel`;
  const h={'x-writ-local-report':'1'};
  const good=await fetch(url,{headers:h});assert.equal(good.status,200);
  assert.equal(good.headers.get('access-control-allow-origin'),null);
  assert.equal(good.headers.get('cache-control'),'no-store');
  assert.deepEqual((await good.json() as any).rows,[]);
  const browser=await fetch(url,{headers:{...h,origin:'https://example.com'}});assert.equal(browser.status,403);
  assert.equal(browser.headers.get('access-control-allow-origin'),null);
  assert.equal((await fetch(url,{method:'OPTIONS',headers:{origin:'https://example.com'}})).status,403);
  assert.equal((await fetch(url)).status,403);
 }finally{await api.close();await db.close();}
});

test('operator CLI exports CSV from an offline snapshot and fails closed on bad arguments/classes',async()=>{
 const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join,resolve}=await import('node:path');
 const {spawnSync}=await import('node:child_process');
 const dir=mkdtempSync(join(tmpdir(),'writ-funnel-'));
 try{
  const input=join(dir,'input.json'),classes=join(dir,'classes.json');
  const f=mk();f.order(A);
  writeFileSync(input,JSON.stringify(buildTraderFunnel(f.rows,[],since,now)));
  writeFileSync(classes,JSON.stringify({external:[A]}));
  const cli=resolve(import.meta.dirname,'../scripts/trader-funnel.ts');
  const run=(args:string[])=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8'});
  const args=['--classes',classes,'--input',input];
  const good=run([...args,'--csv']);assert.equal(good.status,0,good.stderr);assert.match(good.stdout,/first_login_observed_utc/);assert.match(good.stdout,/external/);
  const extra=run([...args,'--typo']);assert.equal(extra.status,2);assert.equal(extra.stdout,'');
  writeFileSync(classes,JSON.stringify({external:['0x123']}));
  const bad=run([...args,'--csv']);assert.equal(bad.status,1);assert.equal(bad.stdout,'');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
