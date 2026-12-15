import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { gzipSync } from 'node:zlib';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TIMEFRAMES } from '../lib/ema-analysis.js';
import { HISTORY_ENDPOINT, historyRequest, collectSetupHistory, historyReusePrefix,
  parseHistoryArgs, runHistoryCli } from '../scripts/collect-setup-history.mjs';

const END = Date.UTC(2026, 11, 13);
const START = END - 86400000;
const options = { coins: ['BTC'], startTime: START, endTime: END };
const row = (t, interval) => ({ t, T: t + TIMEFRAMES[interval] - 1, s: 'BTC', i: interval,
  o: '100', h: '102', l: '99', c: '101', v: '2' });
function fixture(end = END) {
  const frames = {};
  for (const [interval, duration] of Object.entries(TIMEFRAMES)) {
    const req = historyRequest('BTC', interval, { startTime: START, endTime: END }).body.req;
    frames[interval] = [];
    for (let t = req.startTime; t + duration <= end; t += duration) frames[interval].push(row(t, interval));
  }
  return { schemaVersion: 1, source: 'hyperliquid', marketType: 'PERPETUAL', endpoint: HISTORY_ENDPOINT,
    collectedAt: end, requested: { startTime: START, endTime: end },
    coins: { BTC: { candlesByInterval: frames } } };
}
function deps(request, onResponse) {
  let clock = END;
  return { now: () => clock, sleep: async ms => { clock += ms; }, request, onResponse };
}

test('complete verified cache makes zero requests and preserves the parent', async () => {
  const base = fixture(), original = JSON.stringify(base), raw = [];
  let calls = 0;
  const result = await collectSetupHistory({ ...options, reuseDataset: base }, deps(async () => {
    calls++; throw new Error('must not request');
  }, value => raw.push(value)));
  assert.equal(calls, 0);
  assert.equal(result.status, 'COMPLETE');
  assert.equal(JSON.stringify(base), original);
  assert.equal(result.provenance.reuse.sourceCollectedAt, END);
  assert.match(result.provenance.reuse.datasetSha256, /^[a-f0-9]{64}$/);
  assert.equal(raw.length, 4);
  for (const interval of Object.keys(TIMEFRAMES)) {
    const c = result.coins.BTC.coverage[interval];
    assert.equal(c.fetchRequired, false);
    assert.equal(c.snapshotStartedAtMs, null);
    assert.equal(c.responseSha256, null);
    assert.equal(c.requestedAtMs, null);
    assert.equal(c.reusedBars, base.coins.BTC.candlesByInterval[interval].length);
  }
  assert.ok(raw.every(value => value.request === null && value.rawData.length === 0));
});

test('only suffixes are fetched with unchanged serial spacing and bounded deadlines', async () => {
  const base = fixture(END - 4 * 3600000), starts = [], bodies = [];
  const d = deps(async (_url, init) => {
    const { req } = JSON.parse(init.body);
    starts.push(init.deadlineMs - 90000); bodies.push(req);
    assert.equal(req.startTime, END - 4 * 3600000);
    const data = [];
    for (let t = req.startTime; t <= req.endTime; t += TIMEFRAMES[req.interval]) data.push(row(t, req.interval));
    return { data, requestedAtMs: init.deadlineMs - 90000, receivedAtMs: init.deadlineMs - 90000 };
  });
  const result = await collectSetupHistory({ ...options, reuseDataset: base }, d);
  assert.equal(result.status, 'COMPLETE');
  assert.equal(bodies.length, 4);
  assert.deepEqual(starts.map(t => t - END), [0, 6500, 13000, 19500]);
  assert.equal(result.coins.BTC.coverage['5m'].missingBars, 0);
  assert.equal(result.coins.BTC.coverage['5m'].reusedBars, 490);
});

test('gap ends reuse and later cached candles do not conceal missing response data', async () => {
  const base = fixture(), frames = base.coins.BTC.candlesByInterval;
  frames['5m'].splice(3, 1);
  let requested;
  const result = await collectSetupHistory({ ...options, reuseDataset: base }, deps(async (_url, init) => {
    requested = JSON.parse(init.body).req;
    return { data: [], requestedAtMs: END, receivedAtMs: END };
  }));
  assert.equal(requested.interval, '5m');
  assert.equal(requested.startTime, frames['5m'][0].t + 3 * TIMEFRAMES['5m']);
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.coins.BTC.coverage['5m'].reusedBars, 3);
  assert.ok(result.coins.BTC.errors.some(e => e.code === 'MISSING_CANDLES'));
});

test('all source corruption is rejected in preflight before any network request', async () => {
  for (const mutate of [
    d => { d.source = 'other'; }, d => { d.marketType = 'SPOT'; },
    d => { d.collectedAt = END + 1; }, d => { d.requested.endTime = END + 1; },
    d => { d.coins.BTC.candlesByInterval['5m'][0].s = 'SUI'; },
    d => { d.coins.BTC.candlesByInterval['5m'][0].T++; },
    d => { d.coins.BTC.candlesByInterval['5m'][0].v = null; },
    d => { d.coins.BTC.candlesByInterval['5m'][0].h = '90'; },
    d => { d.coins.BTC.candlesByInterval['5m'].push({ ...d.coins.BTC.candlesByInterval['5m'][0], c: '100' }); },
  ]) {
    const base = fixture(); mutate(base);
    let calls = 0;
    await assert.rejects(collectSetupHistory({ ...options, reuseDataset: base }, deps(async () => { calls++; })), /INVALID_REUSE/);
    assert.equal(calls, 0);
  }
});

test('failed suffix keeps only observed prefix and reports UNKNOWN, not COMPLETE', async () => {
  const base = fixture(END - 4 * 3600000);
  const result = await collectSetupHistory({ ...options, reuseDataset: base }, deps(async () => {
    throw Object.assign(new Error('deadline'), { code: 'TIMEOUT' });
  }));
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.coins.BTC.coverage['5m'].status, 'UNKNOWN');
  assert.deepEqual(result.coins.BTC.candlesByInterval['5m'], base.coins.BTC.candlesByInterval['5m']);
});

test('unexpected overlapping response conflicts remain visible rather than overwriting cache', async () => {
  const base = fixture(END - 4 * 3600000);
  const result = await collectSetupHistory({ ...options, reuseDataset: base }, deps(async (_url, init) => {
    const { interval } = JSON.parse(init.body).req;
    return { data: [{ ...base.coins.BTC.candlesByInterval[interval][0], c: '100' }], requestedAtMs: END, receivedAtMs: END };
  }));
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.coins.BTC.coverage['5m'].conflictingDuplicates, 1);
});

test('actual saved snapshot can be reused without interpreting unavailable future candles', () => {
  const base = JSON.parse(gunzipSync(readFileSync(new URL('../data/setup-history-2026-12-06.json.gz', import.meta.url))));
  const plan = historyRequest('BTC', '4h', { startTime: Date.UTC(2026, 11, 12, 15), endTime: END });
  const prefix = historyReusePrefix(base, 'BTC', '4h', plan, END);
  assert.ok(prefix.length > 0);
  assert.ok(prefix.at(-1).T < base.collectedAt);
  assert.ok(prefix.at(-1).T < END - 4 * 3600000);
  assert.equal(parseHistoryArgs(['--reuse', 'base.json.gz']).reusePath.endsWith('/base.json.gz'), true);
});

test('gzip reuse CLI persists provenance with zero fetches and leaves input bytes unchanged', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'history-reuse-cli-'));
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected fetch'); });
  try {
    const input = join(dir, 'parent.json.gz'), out = join(dir, 'new');
    const bytes = gzipSync(JSON.stringify(fixture()));
    await writeFile(input, bytes);
    const code = await runHistoryCli(['--start', new Date(START).toISOString(), '--end', new Date(END).toISOString(),
      '--coins', 'BTC', '--reuse', input, '--out', out]);
    assert.equal(code, 0);
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(await readFile(input), bytes);
    const saved = JSON.parse(await readFile(join(out, 'dataset.json'), 'utf8'));
    assert.equal(saved.status, 'COMPLETE');
    const raw = JSON.parse(await readFile(join(out, 'raw', 'BTC-5m.json'), 'utf8'));
    assert.equal(raw.request, null);
    assert.deepEqual(raw.rawData, []);
    assert.equal(saved.coins.BTC.coverage['5m'].returnedBars, 0);
    assert.equal(saved.coins.BTC.coverage['5m'].retainedBars, 538);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
