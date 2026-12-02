import assert from 'node:assert/strict';
import {test} from 'node:test';
import {closeExecution,orderStatus,tradeStatus} from './order-status.ts';

test('an accepted order with no fill is explicitly waiting, not filled',()=>{
 assert.equal(orderStatus({order_status:'open',filled_lots:0,pending_lots:0}).label,'Open · awaiting a match');
});
test('matched lots awaiting chain confirmation never read as filled',()=>{
 assert.equal(orderStatus({order_status:'open',filled_lots:0,pending_lots:1}).label,'Awaiting confirmation');
 assert.equal(orderStatus({order_status:'open',filled_lots:1,pending_lots:1}).label,'Partially filled · confirming');
 assert.equal(tradeStatus('matched').label,'Awaiting confirmation');
});
test('partial fills keep their executed amount explicit when the rest is cancelled',()=>{
 assert.equal(orderStatus({order_status:'open',filled_lots:1,pending_lots:0}).label,'Partially filled');
 assert.equal(orderStatus({order_status:'cancelled',filled_lots:1,pending_lots:0}).label,'Partially filled · rest cancelled');
 assert.equal(orderStatus({order_status:'expired',filled_lots:1}).label,'Partially filled · rest expired');
});
test('confirmed fills and reverts remain textually distinct',()=>{
 assert.equal(orderStatus({order_status:'filled',filled_lots:1}).label,'Filled');
 assert.equal(orderStatus({order_status:'rejected'}).label,'Rejected');
 assert.equal(tradeStatus('confirmed').label,'Filled');
 assert.equal(tradeStatus('reverted').label,'Reverted');
});

const ord=(filled:number,pending=0,status='filled')=>[{order_id:'o',order_status:status,filled_lots:filled,pending_lots:pending}];
const tr=(status:string,lots=1,price=200)=>[{fill_id:'f',status,lots,price}];
test('Close never calls matched or absent confirmation data an executed amount',()=>{
 assert.equal(closeExecution('o',['f'],ord(0,1,'cancelled'),tr('matched')).state,'pending');
 assert.equal(closeExecution('o',['f'],[],tr('confirmed')).state,'pending');
 assert.equal(closeExecution('o',['f'],ord(1),[]).state,'pending');
});
test('Close uses actual confirmed size and price after a reduce-only clip',()=>{
 assert.deepEqual(closeExecution('o',['f'],ord(1),tr('confirmed',1,226)),{state:'confirmed',filled:1,amount:2.26});
});
test('Close resolves a confirmed zero-lot leg without waiting for a trade row that is intentionally omitted',()=>{
 assert.deepEqual(closeExecution('o',['f'],ord(0,0,'cancelled'),[]),{state:'none',filled:0,amount:0});
});
test('Close shows no completed amount on a revert or a non-matching response',()=>{
 assert.equal(closeExecution('o',['f'],ord(0,0,'cancelled'),tr('reverted')).state,'reverted');
 assert.equal(closeExecution('o',[],ord(0,0,'rejected'),[]).state,'none');
});
test('Close remains pending while account and trade polls disagree; mixed final outcomes use confirmed legs only',()=>{
 assert.equal(closeExecution('o',['f'],ord(2),tr('confirmed',1)).state,'pending');
 const rows=[...tr('confirmed',1,300),{fill_id:'f2',status:'reverted',lots:1,price:300}];
 assert.deepEqual(closeExecution('o',['f','f2'],ord(1,0,'cancelled'),rows),{state:'confirmed',filled:1,amount:3});
});
