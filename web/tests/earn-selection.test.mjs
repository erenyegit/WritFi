import assert from 'node:assert/strict';
import { test } from 'node:test';
import { earnAmounts, estimatedPremium, quoteMatchesSelection, validEarnSize, floorEarnLot, makerEarnCapacity, roomWithQuote } from '../lib/earnSelection.ts';

test('0.01 BTC at 51,000 locks exactly 510 USDC and delivers 0.01 BTC',()=>{
 const a=earnAmounts(51_000,'0.01');assert.equal(a.sats,1_000_000n);assert.equal(a.notional,510_000_000n);
});
test('amounts and estimated premium follow the same entered quantity',()=>{
 for(const [size,cash,sats,premium] of [['0.05',2550_000_000n,5_000_000n,12_500_000n],['0.0041',209_100_000n,410_000n,1_025_000n],['0.01',510_000_000n,1_000_000n,2_500_000n]]){
  assert.deepEqual(earnAmounts(51_000,size),{sats,notional:cash});assert.equal(estimatedPremium(250,size),premium);
 }
});
test('invalid, non-lot and unsafe quantities never produce trade amounts',()=>{
 for(const s of ['', '0', '-1', 'abc', '0.00001', 'Infinity', '1e100']){assert.equal(validEarnSize(s),false);assert.equal(earnAmounts(51_000,s),null);assert.equal(estimatedPremium(250,s),null);}
 assert.equal(earnAmounts(51_000.5,'0.01'),null);assert.equal(estimatedPremium(NaN,'0.01'),null);
});
test('a capacity suggestion rounds down to a whole lot without rounding up',()=>{
 assert.ok(Math.abs(floorEarnLot(0.004199999)-0.0041)<1e-12);assert.equal(floorEarnLot(0.000099),0);
});
test('maker capacity covers both physical delivery and the upfront premium',()=>{
 const maker={active:true,putCapacityBtc:0.05,callCapacityUsdc:250,maxPremiumPerBtc:10000};
 assert.equal(makerEarnCapacity(true,51000,1000,maker),0.05);
 assert.equal(makerEarnCapacity(true,51000,1000,{...maker,callCapacityUsdc:10}),0.01);
 assert.equal(makerEarnCapacity(false,51000,9000,maker),250/60000);
 assert.equal(floorEarnLot(makerEarnCapacity(false,51000,9000,maker)),0.0041);
 assert.equal(makerEarnCapacity(true,51000,1000,{...maker,active:false}),0);
});
const p={writer:'0xabc',isPut:true,strike:51_000,size:'0.01',expiry:1796976000};
const q={writer:'0xABC',isPut:true,strike:'5100000000000',qty:'1000000',expiry:'1796976000'};
test('the signed quote must match wallet, side, strike, amount and expiry',()=>{
 assert.equal(quoteMatchesSelection(q,p),true);
 for(const change of [{writer:'0xdef'},{isPut:false},{strike:52_000},{size:'0.05'},{expiry:1797580800},{size:''}]) assert.equal(quoteMatchesSelection(q,{...p,...change}),false);
 assert.equal(quoteMatchesSelection({...q,qty:'bad'},p),false);
});

test('put premiums are bounded by their own room, not by what calls may use',()=>{
 // Calls are at the reserve (0 left for them); puts still have 1,200 USDC for premiums.
 const maker={active:true,putCapacityBtc:0.5,callCapacityUsdc:0,putPremiumUsdc:1200,maxPremiumPerBtc:0};
 assert.equal(makerEarnCapacity(true,51000,1000,maker),0.5);
 assert.equal(makerEarnCapacity(false,51000,1000,maker),0);
 assert.equal(makerEarnCapacity(true,51000,1000,{...maker,putPremiumUsdc:100}),0.1);
});
test('the quote on screen is not refused for the room it holds itself',()=>{
 // The desk had 0.012 left, this ticket holds 0.01 of it, so the market now says 0.002.
 assert.equal(roomWithQuote(0.002,0.01),0.01);
 assert.equal(roomWithQuote(0.5,0.01),0.5);
 assert.equal(roomWithQuote(0.002,0),0.002);
});
