import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createSpotService, summarizeBybitSnapshot, summarizeRestVenue } from '../lib/spot-flow.js';
import { createBybitBuffer, readBybitSnapshot, validateBybitSnapshot } from '../lib/bybit-spot.js';
import { verifySpotReport } from '../lib/spot-verification.js';

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 6, 4);
const END = START + 60 * MINUTE;
const NOW = END + 10_000;
const env = { KV_REST_API_URL: 'https://storage.example.invalid', KV_REST_API_TOKEN: 'secret-test-token' };

test('only the optional strict-view block changes rank from the inspected main commit', async () => {
  const source = await readFile(new URL('../api/rank.js', import.meta.url), 'utf8');
  assert.equal((source.match(/\/\/ BEGIN BTC SPOT STRICT VERIFICATION/g) ?? []).length, 1);
  const original = source.replace(
    /^\/\/ BEGIN BTC SPOT STRICT VERIFICATION[\s\S]*?^\/\/ END BTC SPOT STRICT VERIFICATION\r?\n?/gm, ''
  );
  // Byte-identical api/rank.js from eb12053a568127991a559a4ec03754c1ed7ad44a.
  assert.equal(createHash('sha256').update(original).digest('hex'),
    '760f968aadc6ba17387dc4362fb2b1b09af59d37564257654d02ca4f636deb11');
});

function workerSnapshot({ gap = false } = {}) {
  let time = START;
  const buffer = createBybitBuffer({ now: () => time });
  buffer.connected(); buffer.subscribed();
  for (let i = 0; i <= 120; i += 1) {
    time = START + i * 30_000;
    if (gap && i === 40) { buffer.disconnected(); buffer.connected(); buffer.subscribed(); }
    buffer.ingest({ topic: 'publicTrade.BTCUSDT', data: [
      { i: `trade-${i}`, T: time, s: 'BTCUSDT', S: i % 3 ? 'Buy' : 'Sell', v: '0.25', p: '100000' },
    ] });
  }
  time = NOW;
  buffer.heartbeat();
  return buffer.snapshot(END);
}

function restRequest(url) {
  const host = new URL(url).hostname;
  const at = END - 10_000;
  const old = START - 1;
  let data;
  if (host === 'api.binance.com') data = [{ a: 1, T: at, m: false, p: '100000', q: '0.25' }];
  else if (host === 'api.exchange.coinbase.com') data = [at, old].map((ts, i) => ({
    trade_id: 2 - i, time: new Date(ts).toISOString(), side: 'sell', price: '100000', size: '0.25',
  }));
  else if (host === 'www.okx.com') data = { code: '0', data: [at, old].map((ts, i) => ({
    instId: 'BTC-USDT', tradeId: String(2 - i), ts: String(ts), px: '100000', sz: '0.25', side: 'buy',
  })) };
  else if (host === 'api.kraken.com') data = { error: [], result: {
    XXBTZUSD: [['100000', '0.25', at / 1000, 'b', 'm', '', 1]], last: String(BigInt(at) * 1_000_000n),
  } };
  else throw new Error('Unexpected exchange request');
  return { data, headers: { 'cb-after': '1' }, receivedAtMs: NOW };
}

test('real collector and aggregator expose enough evidence for independent full verification', async () => {
  const snapshot = workerSnapshot();
  validateBybitSnapshot(snapshot);
  const report = await createSpotService({ request: restRequest, now: () => NOW,
    readBybitHistory: async () => snapshot }).report();
  const result = verifySpotReport(report, { nowMs: NOW });
  assert.equal(result.status, 'PASS', JSON.stringify(result.checks.filter(x => x.status !== 'PASS')));
  assert.equal(result.summary.completeWindows, 10);
  assert.equal(result.bybitCollector.status, 'PASS');
  assert.equal(result.exitCode, 0);
});

test('real reconnect emits minute-specific gap evidence, not invented continuous coverage', () => {
  const snapshot = workerSnapshot({ gap: true });
  const gap = snapshot.buckets[19];
  assert.equal(gap.complete, false);
  assert.ok(gap.reasonCodes.includes('DISCONNECTED'));
  const row = summarizeBybitSnapshot(snapshot, END, NOW);
  assert.equal(row.windows.h1.complete, false);
  assert.equal(row.windows.m15.complete, true);
  assert.deepEqual(row.collector.buckets[19].reasonCodes, gap.reasonCodes);
  assert.equal(row.collector.lastReceiptAtMs, NOW);
});

test('old snapshots retain analytics compatibility but have no invented verification evidence', async () => {
  const snapshot = workerSnapshot();
  delete snapshot.lastReceiptAtMs;
  for (const bucket of snapshot.buckets) {
    delete bucket.coverageStartMs; delete bucket.coverageEndMs; delete bucket.reasonCodes;
  }
  validateBybitSnapshot(snapshot);
  const report = await createSpotService({ request: restRequest, now: () => NOW,
    readBybitHistory: async () => snapshot }).report();
  assert.equal(report.status, 'COMPLETE');
  const result = verifySpotReport(report, { nowMs: NOW });
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.exitCode, 2);
  assert.equal(result.bybitCollector.status, 'UNKNOWN');
});

test('invalid added collector evidence is rejected while optional legacy fields remain supported', () => {
  const bad = workerSnapshot(); bad.buckets[0].coverageStartMs = START + 1;
  assert.throws(() => validateBybitSnapshot(bad), /SCHEMA_INVALID/);
  const reasons = workerSnapshot(); reasons.buckets[1].reasonCodes = ['https://private.example/token'];
  assert.throws(() => validateBybitSnapshot(reasons), /SCHEMA_INVALID/);
  const future = workerSnapshot(); future.lastReceiptAtMs = NOW + 1;
  assert.throws(() => validateBybitSnapshot(future), /SCHEMA_INVALID/);
});

test('REST traversal bounds survive summarization without claiming Bybit recent trades prove history', () => {
  const input = { exchange: 'coinbase', source: 'rest', trades: [], pages: 2, duplicates: 0, invalidRows: 0,
    coverageStartMs: END - 17 * MINUTE, coverageEndMs: END, receivedAtMs: NOW,
    reasonCodes: ['DEADLINE_EXCEEDED'], error: { code: 'DEADLINE_EXCEEDED' } };
  const row = summarizeRestVenue(input, END, NOW);
  assert.deepEqual(row.coverage, { startMs: END - 17 * MINUTE, endMs: END, proof: 'rest_cursor_traversal' });
  assert.equal(row.windows.m15.complete, true);
  assert.equal(row.windows.h1.complete, false);
  const bybit = summarizeRestVenue({ ...input, exchange: 'bybit', coverageStartMs: null, coverageEndMs: null }, END, NOW);
  assert.equal(bybit.coverage.proof, 'recent_trades_only');
  assert.equal(bybit.windows.m15.cvd, null);
});

test('storage diagnostics distinguish known failure codes without exposing messages, URLs or tokens', async () => {
  for (const code of ['DEADLINE_EXCEEDED', 'TIMEOUT', 'HTTP_ERROR', 'private-token']) {
    const request = async () => { throw Object.assign(new Error('secret-test-token https://private.example'), { code, status: 403 }); };
    await assert.rejects(readBybitSnapshot({ request, env, deadlineMs: NOW }), error => {
      assert.equal(error.code, 'BYBIT_STORAGE_READ_FAILED');
      assert.equal(error.diagnostic.code, code === 'private-token' ? 'STORAGE_READ_FAILED' : code);
      assert.equal(error.diagnostic.status, 403);
      assert.ok(!JSON.stringify(error).includes('secret-test-token'));
      assert.ok(!JSON.stringify(error).includes('private.example'));
      return true;
    });
  }
});

test('storage read diagnosis survives REST fallback and still leaves unknown final CVD', async () => {
  const report = await createSpotService({ now: () => NOW, request: async url => {
    if (new URL(url).hostname === 'api.bybit.com') throw Object.assign(new Error('secret'), { code: 'HTTP_ERROR', status: 403 });
    return restRequest(url);
  }, readBybitHistory: async () => { throw Object.assign(new Error('secret'), {
    diagnostic: { code: 'DEADLINE_EXCEEDED', status: 599, token: 'secret' },
  }); } }).report();
  const row = report.exchanges.find(x => x.exchange === 'bybit');
  assert.deepEqual(row.collectorReadError, { code: 'DEADLINE_EXCEEDED', status: 599 });
  assert.equal(row.windows.m15.cvd, null);
  assert.ok(!JSON.stringify(report).includes('secret'));
});
