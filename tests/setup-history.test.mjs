import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { historyRequest, inspectHistoryRows, collectSetupHistory, parseHistoryArgs,
  runHistoryCli, HISTORY_ENDPOINT } from '../scripts/collect-setup-history.mjs';

const END = Date.UTC(2026, 11, 6, 6);
const M5 = 300_000;
function bar(t, interval = '5m', duration = M5, extra = {}) {
  return { t, T: t + duration - 1, s: 'BTC', i: interval,
    o: '100', h: '102', l: '99', c: '101', v: '2', ...extra };
}

test('history requests add fixed 250-bar warmup and respect last-5000 documented cap', () => {
  const full = historyRequest('BTC', '4h', { startTime: END - 90 * 86400000, endTime: END });
  assert.equal(full.desiredBars, 790);
  assert.equal(full.body.req.endTime, Date.UTC(2026, 11, 6, 4) - 1);
  assert.equal(full.clippedByDocumentedLimit, false);
  const limited = historyRequest('BTC', '5m', { startTime: END - 90 * 86400000, endTime: END });
  assert.equal(limited.requestedBars, 5000);
  assert.equal(limited.clippedByDocumentedLimit, true);
  assert.equal(limited.body.req.startTime, END - 5000 * M5);
});

test('collection never fills missing candles and excludes open or out-of-range bars', () => {
  const result = inspectHistoryRows([bar(END - 4 * M5), bar(END - 3 * M5), bar(END - M5),
    bar(END), bar(END + M5), { ...bar(END - 2 * M5), t: null }], {
    coin: 'BTC', interval: '5m', startTime: END - 3 * M5, endTime: END,
  });
  assert.equal(result.rows.length, 2);
  assert.equal(result.coverage.missingBars, 1);
  assert.equal(result.coverage.malformedTimestamps, 1);
  assert.equal(result.coverage.excludedOutsideRange, 3);
  assert.deepEqual(result.coverage.missingRanges, [{ startTime: END - 2 * M5,
    endTime: END - M5, bars: 1 }]);
});

test('bad identities, OHLCV and conflicting duplicates are retained for strict replay', () => {
  const rows = [bar(END - M5), bar(END - M5, '5m', M5, { v: null }),
    bar(END - 2 * M5, '5m', M5, { s: 'SUI', h: 'not-a-number' })];
  const result = inspectHistoryRows(rows, { coin: 'BTC', interval: '5m',
    startTime: END - 2 * M5, endTime: END });
  assert.equal(result.rows.length, 3);
  assert.equal(result.coverage.identityErrors, 1);
  assert.equal(result.coverage.duplicateRows, 1);
  assert.equal(result.coverage.conflictingDuplicates, 1);
  assert.equal(result.coverage.invalidVolume, 1);
  assert.equal(result.coverage.invalidOhlc, 1);
  assert.equal(result.coverage.missingBars, 1);
  assert.equal(result.rows[0].h, 'not-a-number');
});

test('empty source response remains missing, never zero-volume synthetic data', () => {
  const result = inspectHistoryRows([], { coin: 'BTC', interval: '5m',
    startTime: END - 2 * M5, endTime: END });
  assert.equal(result.rows.length, 0);
  assert.equal(result.coverage.missingBars, 2);
  assert.equal(result.coverage.firstOpenTime, null);
});

test('in-window bad close timestamps survive even beside an otherwise valid duplicate', () => {
  const rows = [bar(END - M5), bar(END - M5, '5m', M5, { T: END + M5 }),
    bar(END - M5, '5m', M5, { T: null })];
  const result = inspectHistoryRows(rows, { coin: 'BTC', interval: '5m',
    startTime: END - M5, endTime: END });
  assert.equal(result.rows.length, 3);
  assert.equal(result.coverage.excludedOutsideRange, 0);
  assert.equal(result.coverage.invalidCloseTimes, 2);
  assert.equal(result.coverage.malformedTimestamps, 1);
  assert.equal(result.coverage.conflictingDuplicates, 2);
});

test('serial snapshots retain errors and bounded collection continues across timeframes', async () => {
  let now = END;
  const starts = [];
  const bodies = [];
  const result = await collectSetupHistory({ coins: ['BTC'], startTime: END - 86400000, endTime: END }, {
    now: () => now, sleep: async ms => { now += ms; },
    request: async (url, options) => {
      assert.equal(url, HISTORY_ENDPOINT);
      assert.equal(options.method, 'POST');
      assert.equal(options.deadlineMs, now + 90000);
      starts.push(now);
      const body = JSON.parse(options.body);
      bodies.push(body);
      if (body.req.interval === '1h') throw Object.assign(new Error('secret-untrusted-body'), { code: 'HTTP_ERROR', status: 503 });
      return { data: [], requestedAtMs: now, receivedAtMs: now };
    },
  });
  assert.equal(bodies.length, 4);
  assert.deepEqual(starts.map(value => value - END), [0, 6500, 13000, 19500]);
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.coins.BTC.coverage['1h'].status, 'UNKNOWN');
  assert.deepEqual(result.coins.BTC.errors.find(value => value.interval === '1h'),
    { interval: '1h', code: 'HTTP_ERROR', httpStatus: 503 });
  assert.ok(!JSON.stringify(result).includes('secret-untrusted-body'));
  assert.deepEqual(result.coins.BTC.candlesByInterval['1h'], []);
});

test('CLI requires timezone-qualified dates and rejects unsupported arguments', () => {
  assert.equal(parseHistoryArgs(['--end', '2026-12-06T15:00:00+09:00']).endTime, END);
  assert.throws(() => parseHistoryArgs(['--end', '2026-12-06T15:00:00']), /INVALID_ISO/);
  assert.throws(() => parseHistoryArgs(['--endpoint', 'https://other.invalid']), /INVALID_ARGUMENT/);
});

test('collector rejects future data windows and unsupported symbols before network access', async () => {
  await assert.rejects(collectSetupHistory({ endTime: END + 1 }, { now: () => END }), /INVALID_RANGE/);
  await assert.rejects(collectSetupHistory({ coins: ['OTHER'] }, { now: () => END }), /INVALID_COINS/);
});

test('CLI rejects normalized calendar dates instead of silently collecting another period', () => {
  for (const key of ['--start', '--end']) {
    for (const value of ['2026-02-30T00:00:00Z', '2026-02-29T12:34+09:00',
      '2026-04-31T23:59:59.123-05:30', '2026-12-11T24:00:00+09:00']) {
      assert.throws(() => parseHistoryArgs([key, value]), /INVALID_ISO_TIMESTAMP/, `${key} ${value}`);
    }
  }
});

test('CLI preserves valid leap days, timezone boundaries and optional precision', () => {
  for (const value of ['2024-02-29T00:00Z', '2000-02-29T23:59:59.123+09:00',
    '2026-12-11T00:00:00-05:30', '2026-12-11T23:59+00:00']) {
    assert.equal(parseHistoryArgs(['--start', value]).startTime, Date.parse(value));
    assert.equal(parseHistoryArgs(['--end', value]).endTime, Date.parse(value));
  }
  assert.throws(() => parseHistoryArgs(['--end', '1900-02-29T00:00Z']), /INVALID_ISO_TIMESTAMP/);
});

test('invalid calendar input stops CLI before storage or network side effects', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'history-calendar-'));
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected request'); });
  try {
    const output = join(directory, 'must-not-exist');
    for (const key of ['--start', '--end']) {
      await assert.rejects(runHistoryCli([key, '2026-02-30T00:00Z', '--out', output]), /INVALID_ISO_TIMESTAMP/);
    }
    assert.equal(fetchMock.mock.callCount(), 0);
    await assert.rejects(access(output), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('raw persistence failures stop collection rather than silently returning a reproducible claim', async () => {
  await assert.rejects(collectSetupHistory({ coins: ['BTC'], startTime: END - 86400000, endTime: END }, {
    now: () => END,
    request: async () => ({ data: [], requestedAtMs: END, receivedAtMs: END }),
    onResponse: async () => { throw new Error('disk full'); },
  }), /RAW_PERSISTENCE_FAILED/);
});
