import assert from 'node:assert/strict';
import { test } from 'node:test';
import { walletPageUrl, WALLET_APPS } from '../lib/walletLinks.ts';

const ticket='https://writ.fi/earn?side=call&expiry=1797580800&strike=55000&qty=0.0041&utm_source=invite#test-positions';
test('wallet handoff preserves the whole selected non-default ticket and fragment',()=>{
 assert.equal(walletPageUrl(ticket),ticket);
 const u=new URL(walletPageUrl(ticket));
 assert.equal(u.pathname,'/earn');assert.equal(u.searchParams.get('side'),'call');assert.equal(u.searchParams.get('qty'),'0.0041');assert.equal(u.hash,'#test-positions');
});
test('adding the kept invite leaves ticket parameters and page target intact',()=>{
 const u=new URL(walletPageUrl(ticket,'ABCD23'));
 assert.equal(u.searchParams.get('ref'),'ABCD23');assert.equal(u.searchParams.get('strike'),'55000');assert.equal(u.searchParams.get('expiry'),'1797580800');assert.equal(u.searchParams.get('utm_source'),'invite');assert.equal(u.hash,'#test-positions');
});
test('the kept first invite takes precedence over a later URL invite',()=>{
 const u=new URL(walletPageUrl(ticket.replace('#','&ref=EFGH45#'),'ABCD23'));
 assert.deepEqual(u.searchParams.getAll('ref'),['ABCD23']);
});
test('an invite already in the URL is not dropped when storage is unavailable',()=>{
 const input='https://writ.fi/?ref=ABCD23&side=call&qty=0.005#how';
 assert.equal(walletPageUrl(input),input);
});
test('all existing wallet app wrappers carry the same complete destination',()=>{
 const destination=walletPageUrl(ticket,'ABCD23');
 for(const wallet of WALLET_APPS){
  const link=new URL(wallet.open(destination));let recovered;
  if(wallet.name==='MetaMask') recovered='https://'+link.pathname.slice('/dapp/'.length)+link.search+link.hash;
  else if(wallet.name==='OKX Wallet') recovered=new URL(link.searchParams.get('deeplink')).searchParams.get('dappUrl');
  else recovered=link.searchParams.get(wallet.name==='Coinbase Wallet'?'cb_url':'url');
  assert.equal(recovered,destination,wallet.name);
 }
});
test('a fresh selection produces a fresh destination rather than a cached base URL',()=>{
 const first=walletPageUrl(ticket,'ABCD23');
 const updated=walletPageUrl(ticket.replace('0.0041','0.0037').replace('#test-positions','#how'),'ABCD23');
 assert.notEqual(first,updated);assert.equal(new URL(updated).searchParams.get('qty'),'0.0037');assert.equal(new URL(updated).hash,'#how');
});
