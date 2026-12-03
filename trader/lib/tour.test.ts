import {test} from 'node:test';
import assert from 'node:assert/strict';
import {tourContent,placeTourCard,overlapArea,readTourPreference,saveTourPreference,TOUR_STORAGE_KEY} from './tour.ts';
const c={type:'call' as const,strike:59000,expiry:1796371200,side:'buy' as 'buy'|'sell',lots:1,premium:'5.87',collateral:'590.00',offsets:false,bid:570,ask:587};
test('contract copy follows call/put, strike and UTC expiry',()=>{
 assert.match(tourContent(0,c).paragraphs.join(' '),/call.*above \$59,000/);
 assert.match(tourContent(0,{...c,type:'put',strike:61000}).paragraphs.join(' '),/put.*below \$61,000/);
 assert.match(tourContent(0,c).paragraphs.join(' '),/08:00 UTC/);
});
test('no quote is invented for a missing side',()=>{
 const text=tourContent(1,{...c,bid:null,ask:null}).paragraphs.join(' ');
 assert.match(text,/No ask.*No bid/);assert.doesNotMatch(text,/587|570/);
 assert.match(tourContent(1,c).paragraphs.join(' '),/Best ask: 587.*Best bid: 570/);
});
test('buy and sell explain current ticket without changing it',()=>{
 const before=JSON.stringify(c);const buy=tourContent(2,c).paragraphs.join(' ');
 assert.match(buy,/1 lot = 0.01 BTC/);assert.match(buy,/pay up to 5.87/);assert.match(buy,/most you can lose is the premium/);
 const sell=tourContent(2,{...c,side:'sell'}).paragraphs.join(' ');
 assert.match(sell,/receive at least 5.87/);assert.match(sell,/collateral to lock: 590.00/);assert.match(sell,/lose more/);
 assert.match(tourContent(2,{...c,side:'sell',offsets:true}).paragraphs.join(' '),/offsets your existing long/);
 assert.equal(JSON.stringify(c),before);
 assert.match(tourContent(2,{...c,premium:null,lots:0}).paragraphs.join(' '),/Enter a valid amount/);
});
test('order explanation is available without wallet and does not promise a fill',()=>{
 const t=tourContent(3,c).paragraphs.join(' ');assert.match(t,/unfilled.*Open orders.*Filled.*Positions/);assert.match(t,/matching counter-order/);assert.match(t,/No wallet/);
});
test('completion and skip share browser preference, storage failure disables invite',()=>{
 const data=new Map<string,string>();const s={getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>{data.set(k,v);}};
 assert.deepEqual(readTourPreference(s),{dismissed:false,canInvite:true});
 for(const outcome of ['finished','skipped'] as const){saveTourPreference(s,outcome);assert.equal(data.get(TOUR_STORAGE_KEY),outcome);assert.deepEqual(readTourPreference(s),{dismissed:true,canInvite:true});}
 assert.deepEqual(readTourPreference({getItem:()=>{throw Error('denied');}}),{dismissed:false,canInvite:false});
 assert.doesNotThrow(()=>saveTourPreference({setItem:()=>{throw Error('denied');}},'skipped'));
});
test('desktop callouts avoid highlighted figures and remain inside viewport',()=>{
 for(const viewport of [{width:1366,height:768},{width:1440,height:900}]){
  const groups=[{targets:[{x:190,y:260,width:380,height:38}],side:'right'},{targets:[{x:750,y:200,width:290,height:30},{x:750,y:290,width:290,height:30}],side:'left'},{targets:[{x:1050,y:330,width:300,height:90},{x:1050,y:445,width:300,height:34}],side:'left'},{targets:[{x:25,y:560,width:100,height:35},{x:125,y:560,width:110,height:35}],side:'top'}] as const;
  for(const g of groups){const r=placeTourCard([...g.targets],{width:328,height:360},viewport,g.side);assert.ok(r.x>=16&&r.y>=16);assert.ok(r.x+r.width<=viewport.width-16&&r.y+r.height<=viewport.height-16);for(const t of g.targets)assert.equal(overlapArea(r,t),0);}
 }
});

// The final-step tabs sit at the left edge: keep the card above them even
// though its horizontal position must be clamped into the viewport.
test('final-step card stays above left-edge tabs without covering them',()=>{
  const tabs={x:21,y:558,width:191,height:59};
  const card=placeTourCard([tabs],{width:292,height:280},{width:1366,height:768},'top');
  assert.equal(card.edge,'bottom');
  assert.equal(overlapArea(card,tabs),0);
  assert.ok(card.y+card.height<tabs.y);
  assert.ok(card.x>=16);
});
