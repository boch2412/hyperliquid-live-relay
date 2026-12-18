import test from 'node:test';
import assert from 'node:assert/strict';
import { TIMEFRAMES } from '../lib/ema-analysis.js';
import { HISTORY_COINS, HISTORY_ENDPOINT, historyRequest } from '../scripts/collect-setup-history.mjs';
import { PROSPECTIVE_PERIOD as P, inspectProspectiveReadiness as inspect } from '../lib/setup-prospective-readiness.js';
const now = P.outcomeEndTime;
function fixture() {
  const coins = {};
  for (const coin of HISTORY_COINS) {
    const candlesByInterval = {};
    for (const [interval, duration] of Object.entries(TIMEFRAMES)) {
      const req = historyRequest(coin, interval, {startTime:P.startTime,endTime:now}).body.req;
      const rows = [];
      for (let t=req.startTime;t<=req.endTime;t+=duration) rows.push({t,T:t+duration-1,s:coin,i:interval,o:'100',h:'102',l:'99',c:'101',v:'2'});
      candlesByInterval[interval] = rows;
    }
    coins[coin] = { candlesByInterval };
  }
  return {schemaVersion:1,source:'hyperliquid',marketType:'PERPETUAL',endpoint:HISTORY_ENDPOINT,
    collectedAt:now,requested:{startTime:P.startTime,endTime:now},coins};
}
test('registered period and outcome horizon are fixed, independent of input bounds', () => {
  assert.equal(P.endTime-P.startTime,14*86400000);
  assert.equal(P.outcomeEndTime-P.endTime,4*3600000);
  assert.ok(Object.isFrozen(P));
});
test('complete synthetic data is READY only for data, without mutation or performance claims', () => {
  const d=fixture(), before=JSON.stringify(d), r=inspect(d,{now});
  assert.equal(r.status,'READY');assert.deepEqual(r.reasons,[]);
  assert.equal(r.performanceStatus,'UNKNOWN');assert.equal(r.strategyEvaluationPerformed,false);
  assert.equal(r.appliedToTrading,false);assert.equal(JSON.stringify(d),before);
});
test('unfinished period cannot become READY even with future claimed data', () => {
  assert.equal(inspect(fixture(),{now:P.endTime}).status,'UNKNOWN');
});
test('missing final outcome window is not replaced by a shorter observed period', () => {
  const d=fixture();d.requested.endTime=P.endTime;
  assert.ok(inspect(d,{now}).reasons.includes('REQUESTED_PERIOD_INCOMPLETE'));
});
for (const [name, alter] of [
  ['warmup gap',d=>d.coins.BTC.candlesByInterval['4h'].shift()],
  ['interior gap',d=>d.coins.SUI.candlesByInterval['5m'].splice(300,1)],
  ['missing frame',d=>delete d.coins.SOL.candlesByInterval['1h']],
  ['duplicate row',d=>d.coins.HYPE.candlesByInterval['15m'].push({...d.coins.HYPE.candlesByInterval['15m'][0]})],
  ['wrong identity',d=>{d.coins.NEAR.candlesByInterval['5m'][0].s='BTC';}],
  ['invalid OHLC',d=>{d.coins.BTC.candlesByInterval['1h'][0].h='1';}],
  ['invalid time',d=>{d.coins.BTC.candlesByInterval['1h'][0].T++;}],
  ['future snapshot',d=>{d.collectedAt=now+1;}],
  ['wrong market',d=>{d.marketType='SPOT';}],
]) test(`${name} stays UNKNOWN`,()=>{const d=fixture();alter(d);assert.equal(inspect(d,{now}).status,'UNKNOWN');});
test('invalid and absent metadata fail closed',()=>{
  for(const d of [null,{},fixture()]) assert.equal(inspect(d,{now:NaN}).status,'UNKNOWN');
});
