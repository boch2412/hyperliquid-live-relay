import test from 'node:test';
import assert from 'node:assert/strict';
import { collectSetupHistory } from '../scripts/collect-setup-history.mjs';

const END = Date.UTC(2026, 11, 15);
test('early timer wakeups cannot shorten collector handoff spacing', async () => {
  let clock = END, early = true;
  const starts = [], waits = [];
  const d = await collectSetupHistory({ coins: ['BTC'], startTime: END - 86400000, endTime: END }, {
    now: () => clock,
    sleep: async ms => { waits.push(ms); clock += early ? ms - 1 : ms; early = false; },
    request: async () => { starts.push(clock); return { data: [], requestedAtMs: clock, receivedAtMs: clock }; },
  });
  assert.deepEqual(starts.map(t => t - END), [0, 6500, 13000, 19500]);
  assert.deepEqual(waits, [6500, 1, 6500, 6500]);
  assert.equal(d.coins.BTC.coverage['1h'].snapshotStartedAtMs, END + 6500);
});

test('collector handoff and transport timestamps stay separate even on failure', async () => {
  let clock = END;
  const d = await collectSetupHistory({ coins: ['BTC'], startTime: END - 86400000, endTime: END }, {
    now: () => clock, sleep: async ms => { clock += ms; },
    request: async (_url, init) => {
      const interval = JSON.parse(init.body).req.interval;
      if (interval === '1h') throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
      return { data: [], requestedAtMs: clock + 23, receivedAtMs: clock + 50 };
    },
  });
  assert.equal(d.coins.BTC.coverage['4h'].snapshotStartedAtMs, END);
  assert.equal(d.coins.BTC.coverage['4h'].requestedAtMs, END + 23);
  assert.equal(d.coins.BTC.coverage['1h'].snapshotStartedAtMs, END + 6500);
  assert.equal(d.coins.BTC.coverage['1h'].status, 'UNKNOWN');
});
