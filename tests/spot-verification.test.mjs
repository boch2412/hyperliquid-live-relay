import test from 'node:test';
import assert from 'node:assert/strict';
import { verifySpotReport, formatSpotVerificationJapanese } from '../lib/spot-verification.js';
import { completeSpotFixture, markVenueUnknown, markWindowUnknown, refreshComparison,
  VERIFY_NOW, MINUTE, END, METRICS } from './helpers/spot-verification-fixtures.mjs';

const verify = report => verifySpotReport(report, { nowMs: VERIFY_NOW });
const venue = (report, exchange = 'binance') => report.exchanges.find(row => row.exchange === exchange);
const window = (report, name = 'h1') => venue(report).windows[name];
function mustNotPass(result) {
  assert.notEqual(result.status, 'PASS');
  assert.notEqual(result.exitCode, 0);
}

test('strict verification accepts exactly five complete venues and all ten independently valid windows', () => {
  const input = completeSpotFixture();
  const before = structuredClone(input);
  const result = verify(input);
  assert.equal(result.status, 'PASS', JSON.stringify(result.checks.filter(check => check.status !== 'PASS')));
  assert.equal(result.exitCode, 0);
  assert.equal(result.summary.completeWindows, 10);
  assert.equal(result.summary.totalWindows, 10);
  assert.equal(result.summary.completeExchanges, 5);
  assert.equal(result.summary.totalExchanges, 5);
  assert.equal(result.bybitCollector.status, 'PASS');
  assert.deepEqual(input, before, 'verification must not repair or mutate source evidence');
  assert.ok(result.limitations.length > 0, 'a checked API report must not be represented as an independent raw-trade audit');
});

test('verified zero trades are distinct from missing metrics, including FLAT and zero CVD', () => {
  const report = completeSpotFixture({ zero: true });
  assert.equal(verify(report).status, 'PASS');
  report.exchanges[0].windows.h1.volumeBase = null;
  mustNotPass(verify(report));
});

test('complete data with mixed BUY and SELL directions still passes data verification', () => {
  const report = completeSpotFixture();
  for (const row of Object.values(venue(report).windows)) {
    for (const totals of [row, row.observed]) {
      [totals.buyBase, totals.sellBase] = [totals.sellBase, totals.buyBase];
      [totals.buyQuote, totals.sellQuote] = [totals.sellQuote, totals.buyQuote];
      totals.deltaBase *= -1; totals.deltaQuote *= -1;
    }
    row.direction = 'SELL';
    row.cvd.base *= -1; row.cvd.quote *= -1;
    for (const point of row.cvd.series) {
      for (const key of ['deltaBase', 'deltaQuote', 'cvdBase', 'cvdQuote']) point[key] *= -1;
    }
  }
  refreshComparison(report);
  assert.equal(report.comparison.h1.allFiveAligned, false);
  assert.equal(report.comparison.h1.agreementRatio, 0.8);
  assert.equal(verify(report).status, 'PASS', 'complete data does not require a directional trading signal');
});

test('balanced nonzero buying and selling yields valid FLAT data', () => {
  const report = completeSpotFixture();
  for (const exchange of report.exchanges) for (const row of Object.values(exchange.windows)) {
    for (const totals of [row, row.observed]) {
      totals.sellBase = totals.buyBase; totals.sellQuote = totals.buyQuote;
      totals.volumeBase = 2 * totals.buyBase; totals.volumeQuote = 2 * totals.buyQuote;
      totals.deltaBase = 0; totals.deltaQuote = 0;
    }
    row.direction = 'FLAT'; row.cvd.base = 0; row.cvd.quote = 0;
    for (const point of row.cvd.series) {
      point.volumeBase = point.volumeBase / 3 * 4;
      point.volumeQuote = point.volumeQuote / 3 * 4;
      point.deltaBase = 0; point.deltaQuote = 0; point.cvdBase = 0; point.cvdQuote = 0;
    }
  }
  refreshComparison(report);
  assert.equal(report.comparison.h1.allFiveAligned, false);
  assert.equal(verify(report).status, 'PASS');
});

test('PARTIAL with four of five venues never returns success or asserts all-five agreement', () => {
  const report = markVenueUnknown(completeSpotFixture(), 'okx');
  assert.equal(report.comparison.h1.unanimousAvailable, true);
  assert.equal(report.comparison.h1.allFiveAligned, null);
  const result = verify(report);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.exitCode, 2);
  assert.equal(result.summary.completeWindows, 8);
  assert.equal(result.summary.completeExchanges, 4);
});

test('one of five venues complete still reports UNKNOWN', () => {
  const report = completeSpotFixture();
  for (const name of ['binance', 'okx', 'bybit', 'kraken']) markVenueUnknown(report, name);
  const result = verify(report);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.exitCode, 2);
  assert.equal(result.summary.completeWindows, 2);
});

test('15m completeness is retained separately when the same venue cannot finish 1h', () => {
  const report = markWindowUnknown(completeSpotFixture(), 'coinbase', 'h1', 'DEADLINE_EXCEEDED');
  const result = verify(report);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.summary.completeWindows, 9);
  assert.equal(result.exchanges.find(row => row.exchange === 'coinbase').windows.m15.status, 'PASS');
  assert.equal(result.exchanges.find(row => row.exchange === 'coinbase').windows.h1.status, 'UNKNOWN');
});

test('all missing windows retain UNKNOWN and null CVD rather than a successful zero result', () => {
  const report = completeSpotFixture();
  for (const row of report.exchanges) markVenueUnknown(report, row.exchange, 'FETCH_FAILED', { unavailable: true });
  const result = verify(report);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.exitCode, 2);
  assert.equal(result.summary.completeWindows, 0);
});

test('missing venue and empty venue list cannot inherit a complete top-level summary', () => {
  for (const exchanges of [completeSpotFixture().exchanges.slice(0, 4), []]) {
    const report = completeSpotFixture();
    report.exchanges = exchanges;
    mustNotPass(verify(report));
  }
});

test('duplicate and unexpected exchanges cannot substitute for the required five unique venues', () => {
  for (const name of ['binance', 'unexpected']) {
    const report = completeSpotFixture();
    report.exchanges[4].exchange = name;
    assert.equal(verify(report).status, 'FAIL');
  }
});

test('unsupported market, quote, schema and trading flags invalidate provenance', () => {
  const cases = [
    report => { report.asset = 'ETH'; },
    report => { report.marketType = 'PERPETUAL'; },
    report => { report.schemaVersion = 2; },
    report => { report.analysisOnly = false; },
    report => { report.appliedToTrading = true; },
    report => { report.external_market_filter.appliedToTrading = true; },
    report => { report.external_market_filter.legacyGateStatus = 'PASS'; },
    report => { venue(report).market = 'BTCUSDT-PERP'; },
    report => { venue(report, 'coinbase').quoteCurrency = 'USDT'; },
    report => { report.methodology.side = 'maker'; },
    report => { report.methodology.quoteConversion = 'USD_equals_USDT'; },
  ];
  for (const mutate of cases) {
    const report = completeSpotFixture(); mutate(report);
    assert.equal(verify(report).status, 'FAIL', String(mutate));
  }
});

test('missing methodology or REST coverage proof remains unverified', () => {
  for (const mutate of [report => { delete report.methodology; }, report => { delete venue(report).coverage; }]) {
    const report = completeSpotFixture(); mutate(report);
    assert.equal(verify(report).status, 'UNKNOWN');
  }
});

for (const field of METRICS) {
  test(`null is never coerced into a valid complete-window ${field}`, () => {
    const report = completeSpotFixture({ zero: true });
    window(report)[field] = null;
    mustNotPass(verify(report));
  });
}

test('numeric strings, NaN, infinity, negative volume and fractional trade counts are rejected', () => {
  const cases = [
    ['buyBase', '120'], ['buyBase', NaN], ['buyBase', Infinity], ['volumeBase', -1], ['tradeCount', 0.5],
    ['tradeCount', Number.MAX_SAFE_INTEGER + 1], ['deltaBase', '60'],
  ];
  for (const [field, value] of cases) {
    const report = completeSpotFixture(); window(report)[field] = value;
    assert.equal(verify(report).status, 'FAIL', `${field}=${String(value)}`);
  }
});

test('buy/sell totals, volume and delta identities are each independently checked', () => {
  for (const field of ['buyBase', 'sellBase', 'buyQuote', 'sellQuote', 'volumeBase', 'volumeQuote', 'deltaBase', 'deltaQuote']) {
    const report = completeSpotFixture(); window(report)[field] += 1;
    assert.equal(verify(report).status, 'FAIL', field);
  }
});

test('buy direction cannot survive a contradictory numeric delta', () => {
  const report = completeSpotFixture();
  window(report).direction = 'SELL';
  assert.equal(verify(report).status, 'FAIL');
});

test('zero volume must have zero trade count, zero native quote and FLAT direction', () => {
  for (const [field, value] of [['tradeCount', 1], ['buyQuote', 1], ['direction', 'BUY']]) {
    const report = completeSpotFixture({ zero: true });
    window(report)[field] = value;
    assert.equal(verify(report).status, 'FAIL');
  }
});

test('COMPLETE with false complete flag, partial coverage or nonempty gap reasons is rejected', () => {
  const cases = [
    row => { row.complete = false; }, row => { row.coverageRatio = 0.999; },
    row => { row.reasonCodes = ['PAGE_LIMIT']; },
  ];
  for (const mutate of cases) {
    const report = completeSpotFixture(); mutate(window(report));
    assert.equal(verify(report).status, 'FAIL');
  }
});

test('an incomplete window cannot publish final values or CVD as if they were verified', () => {
  for (const mutate of [row => { row.deltaBase = 0; }, row => { row.direction = 'BUY'; },
    row => { row.cvd = { originMs: END - 60 * MINUTE, base: 0, quote: 0, series: [] }; }]) {
    const report = markVenueUnknown(completeSpotFixture(), 'binance');
    mutate(window(report));
    assert.equal(verify(report).status, 'FAIL');
  }
});

test('incomplete observations without a usable reason stay UNKNOWN', () => {
  const report = markVenueUnknown(completeSpotFixture(), 'binance');
  venue(report).reasonCodes = [];
  window(report).reasonCodes = [];
  const result = verify(report);
  assert.equal(result.status, 'UNKNOWN');
  assert.ok(result.checks.some(check => check.status === 'UNKNOWN'));
});

test('CVD origin, endpoint and the first, middle and last cumulative points are checked', () => {
  const cases = [
    cvd => { cvd.originMs += MINUTE; }, cvd => { cvd.base += 1; }, cvd => { cvd.quote += 1; },
    cvd => { cvd.series[0].cvdBase += 1; }, cvd => { cvd.series[29].cvdQuote += 1; },
    cvd => { cvd.series[59].cvdBase += 1; },
  ];
  for (const mutate of cases) {
    const report = completeSpotFixture(); mutate(window(report).cvd);
    assert.equal(verify(report).status, 'FAIL', String(mutate));
  }
});

test('missing, extra, duplicate and reordered CVD minutes cannot count as full coverage', () => {
  const cases = [
    series => { series.pop(); }, series => { series.push(structuredClone(series.at(-1))); },
    series => { series[8] = structuredClone(series[7]); }, series => { [series[7], series[8]] = [series[8], series[7]]; },
    series => { series[10].endMs += 1; },
  ];
  for (const mutate of cases) {
    const report = completeSpotFixture(); mutate(window(report).cvd.series);
    assert.equal(verify(report).status, 'FAIL', String(mutate));
  }
});

test('CVD minute delta cannot exceed volume and minute counts must agree with totals', () => {
  for (const mutate of [row => { row.deltaBase = row.volumeBase + 1; }, row => { row.deltaQuote = row.volumeQuote + 1; },
    row => { row.tradeCount += 1; }, row => { row.volumeBase = null; }]) {
    const report = completeSpotFixture(); mutate(window(report).cvd.series[20]);
    mustNotPass(verify(report));
  }
});

test('one API record per minute cannot represent both a buy and a sell even with consistent count totals', () => {
  const report = completeSpotFixture();
  for (const [name, row] of Object.entries(venue(report).windows)) {
    row.tradeCount = name === 'm15' ? 15 : 60;
    row.observed.tradeCount = row.tradeCount;
    for (const point of row.cvd.series) point.tradeCount = 1;
  }
  assert.equal(verify(report).status, 'FAIL');
});

test('a single buy or sell record per minute remains valid when all volume belongs to that side', () => {
  for (const side of ['BUY', 'SELL']) {
    const report = completeSpotFixture();
    const sign = side === 'BUY' ? 1 : -1;
    for (const [name, row] of Object.entries(venue(report).windows)) {
      const minutes = name === 'm15' ? 15 : 60;
      for (const totals of [row, row.observed]) {
        totals.buyBase = side === 'BUY' ? 2 * minutes : 0;
        totals.sellBase = side === 'SELL' ? 2 * minutes : 0;
        totals.buyQuote = side === 'BUY' ? 200 * minutes : 0;
        totals.sellQuote = side === 'SELL' ? 200 * minutes : 0;
        totals.volumeBase = 2 * minutes; totals.volumeQuote = 200 * minutes;
        totals.deltaBase = sign * 2 * minutes; totals.deltaQuote = sign * 200 * minutes;
        totals.tradeCount = minutes;
      }
      row.direction = side; row.cvd.base = row.deltaBase; row.cvd.quote = row.deltaQuote;
      for (const [i, point] of row.cvd.series.entries()) {
        point.tradeCount = 1; point.volumeBase = 2; point.volumeQuote = 200;
        point.deltaBase = sign * 2; point.deltaQuote = sign * 200;
        point.cvdBase = sign * 2 * (i + 1); point.cvdQuote = sign * 200 * (i + 1);
      }
    }
    refreshComparison(report);
    assert.equal(verify(report).status, 'PASS', side);
  }
});

test('15m must equal the trailing 15 minutes of 1h even when its own arithmetic is self-consistent', () => {
  const report = completeSpotFixture();
  const shorter = window(report, 'm15');
  for (const key of METRICS) shorter[key] *= 2;
  for (const key of METRICS) shorter.observed[key] *= 2;
  shorter.cvd.base *= 2; shorter.cvd.quote *= 2;
  for (const point of shorter.cvd.series) {
    for (const key of ['deltaBase', 'deltaQuote', 'cvdBase', 'cvdQuote', 'volumeBase', 'volumeQuote', 'tradeCount']) point[key] *= 2;
  }
  refreshComparison(report);
  assert.equal(verify(report).status, 'FAIL');
});

test('window bounds must match 15m and 1h at a shared exact completed UTC minute', () => {
  for (const mutate of [row => { row.startMs -= MINUTE; }, row => { row.endMs += MINUTE; }, row => { row.startMs += 1; }]) {
    const report = completeSpotFixture(); mutate(window(report));
    assert.equal(verify(report).status, 'FAIL');
  }
});

test('stale generated timestamps cannot be refreshed by servedAt or cacheAge', () => {
  const report = completeSpotFixture();
  report.servedAtMs = VERIFY_NOW + 60_000;
  report.cacheAgeMs = 0;
  const result = verifySpotReport(report, { nowMs: VERIFY_NOW + 60_000 });
  mustNotPass(result);
});

test('old acquisition window is detected even when all response timestamps are fresh', () => {
  const report = completeSpotFixture();
  // A long collection is legitimate metadata, but not evidence of recent data.
  report.generatedAtMs += 3 * MINUTE;
  report.servedAtMs += 3 * MINUTE;
  report.collectionDurationMs += 3 * MINUTE;
  report.cacheAgeMs = 500;
  for (const row of report.exchanges) row.receivedAtMs = report.generatedAtMs;
  const bybit = venue(report, 'bybit').collector;
  bybit.snapshotGeneratedAtMs = report.generatedAtMs;
  const result = verifySpotReport(report, { nowMs: VERIFY_NOW + 3 * MINUTE });
  mustNotPass(result);
});

test('stale source receipt blocks completion even if the report itself is fresh', () => {
  const report = completeSpotFixture();
  venue(report).receivedAtMs = VERIFY_NOW - 45_001;
  assert.equal(verify(report).status, 'UNKNOWN');
});

test('future report and source timestamps are rejected instead of yielding negative data age', () => {
  for (const mutate of [report => { report.generatedAtMs = VERIFY_NOW + 1_001; },
    report => { venue(report).receivedAtMs = VERIFY_NOW + 1_001; }]) {
    const report = completeSpotFixture(); mutate(report);
    assert.equal(verify(report).status, 'FAIL');
  }
});

test('inconsistent collection duration cannot authenticate an old asOf time', () => {
  const report = completeSpotFixture(); report.collectionDurationMs = -1;
  assert.equal(verify(report).status, 'FAIL');
});

test('REST page traversal coverage must actually enclose the entire claimed window', () => {
  for (const mutate of [coverage => { coverage.startMs += 1; }, coverage => { coverage.endMs -= 1; }]) {
    const report = completeSpotFixture(); mutate(venue(report).coverage);
    assert.equal(verify(report).status, 'FAIL');
  }
});

test('invalid REST rows and zero fetched pages cannot prove COMPLETE windows', () => {
  for (const mutate of [row => { row.invalidRows = 1; }, row => { row.pages = 0; }]) {
    const report = completeSpotFixture(); mutate(venue(report));
    assert.equal(verify(report).status, 'FAIL');
  }
});

test('REST first and last trades cannot be future, outside the retained hour or reversed', () => {
  const cases = [
    row => { row.lastTradeAtMs = VERIFY_NOW + 86_400_000; },
    row => { row.firstTradeAtMs = END - 60 * MINUTE - 1; },
    row => { row.lastTradeAtMs = END; },
    row => { row.firstTradeAtMs = END - 1; row.lastTradeAtMs = END - 2; },
  ];
  for (const mutate of cases) {
    const report = completeSpotFixture(); mutate(venue(report));
    assert.equal(verify(report).status, 'FAIL', String(mutate));
  }
});

test('REST coverage cannot claim an unobserved future end', () => {
  const report = completeSpotFixture();
  venue(report).coverage.endMs = VERIFY_NOW + 86_400_000;
  assert.equal(verify(report).status, 'FAIL');
});

test('complete nonzero REST history requires first and last trade-time evidence', () => {
  for (const field of ['firstTradeAtMs', 'lastTradeAtMs']) {
    const report = completeSpotFixture(); delete venue(report)[field];
    assert.equal(verify(report).status, 'UNKNOWN');
  }
});

test('a complete empty REST hour cannot also contain a trade timestamp', () => {
  const report = completeSpotFixture({ zero: true });
  venue(report).lastTradeAtMs = END - 1;
  assert.equal(verify(report).status, 'FAIL');
});

test('an error cannot coexist with a fully completed REST hour, but may coexist with completed 15m', () => {
  const invalid = completeSpotFixture();
  venue(invalid).error = { code: 'FETCH_FAILED' };
  assert.equal(verify(invalid).status, 'FAIL');
  const partial = markWindowUnknown(completeSpotFixture(), 'binance', 'h1', 'DEADLINE_EXCEEDED');
  venue(partial).error = { code: 'DEADLINE_EXCEEDED' };
  const result = verify(partial);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.exchanges.find(row => row.exchange === 'binance').windows.m15.status, 'PASS');
});

test('observation gate status cannot claim a trading PASS', () => {
  const report = completeSpotFixture(); report.external_market_filter.status = 'PASS';
  assert.equal(verify(report).status, 'FAIL');
});

test('missing CVD is explicitly UNKNOWN in its local diagnostic', () => {
  const report = completeSpotFixture(); delete window(report).cvd;
  const result = verify(report);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.exchanges.find(row => row.exchange === 'binance').windows.h1.cvdStatus, 'UNKNOWN');
});

test('timestamps outside JavaScript Date range fail safely and never break Japanese output', () => {
  const report = completeSpotFixture();
  const result = verifySpotReport(report, { nowMs: 8.64e15 + 1 });
  assert.equal(result.status, 'FAIL');
  assert.doesNotThrow(() => formatSpotVerificationJapanese(result));
});

test('Bybit recent REST trades cannot replace a healthy continuous collector', () => {
  const report = completeSpotFixture();
  const bybit = venue(report, 'bybit');
  bybit.source = 'rest'; bybit.pages = 1; delete bybit.collector;
  bybit.coverage = { startMs: END - 60 * MINUTE, endMs: END, proof: 'rest_cursor_traversal' };
  mustNotPass(verify(report));
});

test('Bybit source label alone is insufficient evidence of an operating collector', () => {
  const report = completeSpotFixture(); delete venue(report, 'bybit').collector;
  const result = verify(report);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.bybitCollector.status, 'UNKNOWN');
});

test('Bybit disconnected, stale or missing heartbeat evidence stays UNKNOWN', () => {
  for (const mutate of [collector => { collector.connected = false; },
    collector => { delete collector.connected; },
    collector => { delete collector.lastReceiptAtMs; }]) {
    const report = completeSpotFixture(); mutate(venue(report, 'bybit').collector);
    assert.equal(verify(report).status, 'UNKNOWN', String(mutate));
  }
});

test('an old Bybit snapshot stays UNKNOWN during a fresh but slow report collection', () => {
  const report = completeSpotFixture();
  report.generatedAtMs += MINUTE;
  report.servedAtMs += MINUTE;
  report.collectionDurationMs += MINUTE;
  for (const row of report.exchanges) if (row.exchange !== 'bybit') row.receivedAtMs += MINUTE;
  const result = verifySpotReport(report, { nowMs: VERIFY_NOW + MINUTE });
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.bybitCollector.status, 'UNKNOWN');
});

test('Bybit complete flags require actual acknowledged-session bounds for every minute', () => {
  for (const mutate of [bucket => { delete bucket.coverageStartMs; },
    bucket => { delete bucket.coverageEndMs; }]) {
    const report = completeSpotFixture(); mutate(venue(report, 'bybit').collector.buckets[10]);
    assert.equal(verify(report).status, 'UNKNOWN');
  }
  for (const mutate of [bucket => { bucket.coverageStartMs = bucket.startMs + 1; },
    bucket => { bucket.coverageEndMs = bucket.startMs + MINUTE - 1; },
    bucket => { bucket.coverageEndMs = VERIFY_NOW + MINUTE; }]) {
    const report = completeSpotFixture(); mutate(venue(report, 'bybit').collector.buckets[10]);
    assert.equal(verify(report).status, 'FAIL');
  }
});

test('Bybit pongs or connected status cannot replace an advancing trade-event watermark', () => {
  for (const watermark of [null, END - 1]) {
    const report = completeSpotFixture();
    venue(report, 'bybit').collector.lastEventAtMs = watermark;
    venue(report, 'bybit').lastTradeAtMs = watermark;
    assert.equal(verify(report).status, 'UNKNOWN');
  }
});

test('Bybit event time cannot run ahead of its last received message despite a fresh saved snapshot', () => {
  const report = completeSpotFixture();
  const bybit = venue(report, 'bybit');
  bybit.collector.lastReceiptAtMs = END;
  bybit.collector.lastEventAtMs = END + 19_000;
  bybit.lastTradeAtMs = END + 19_000;
  for (const bucket of bybit.collector.buckets) bucket.coverageEndMs = END;
  assert.ok(bybit.collector.lastEventAtMs <= bybit.collector.snapshotGeneratedAtMs + 5_000,
    'saved-snapshot freshness alone would incorrectly allow this event');
  assert.equal(verify(report).status, 'FAIL');
});

test('Bybit venue trade time must agree with the collector watermark and cannot be omitted', () => {
  const mismatched = completeSpotFixture();
  venue(mismatched, 'bybit').lastTradeAtMs += 1;
  assert.equal(verify(mismatched).status, 'FAIL');
  const missing = completeSpotFixture();
  delete venue(missing, 'bybit').lastTradeAtMs;
  assert.equal(verify(missing).status, 'UNKNOWN');
});

test('Bybit healthy stored-snapshot evidence cannot coexist with a reported source HTTP failure', () => {
  const report = completeSpotFixture();
  venue(report, 'bybit').error = { code: 'HTTP_ERROR', status: 403 };
  assert.equal(verify(report).status, 'FAIL');
});

test('Bybit historical reason codes alone do not invalidate covered minutes after the reported end', () => {
  const report = completeSpotFixture();
  // A diagnostic event outside the completed target minutes does not undo the
  // explicit current connection and full per-minute session evidence.
  venue(report, 'bybit').collector.reasonCodes = ['DISCONNECTED'];
  assert.equal(verify(report).status, 'PASS');
});

test('Bybit collector behind the common end cannot validate the current minute', () => {
  const report = completeSpotFixture();
  const collector = venue(report, 'bybit').collector;
  collector.snapshotAsOfMs -= MINUTE;
  for (const bucket of collector.buckets) bucket.startMs -= MINUTE;
  mustNotPass(verify(report));
});

test('Bybit missing, duplicated or unordered minute evidence cannot prove continuous collection', () => {
  const cases = [
    buckets => { buckets.splice(25, 1); }, buckets => { buckets[25] = structuredClone(buckets[24]); },
    buckets => { [buckets[25], buckets[26]] = [buckets[26], buckets[25]]; },
  ];
  for (const mutate of cases) {
    const report = completeSpotFixture(); mutate(venue(report, 'bybit').collector.buckets);
    mustNotPass(verify(report));
  }
});

test('Bybit warmup and interrupted minute cannot be hidden behind COMPLETE windows', () => {
  const report = completeSpotFixture();
  const bucket = venue(report, 'bybit').collector.buckets[30];
  bucket.complete = false; bucket.reasonCodes = ['MISSING_COVERAGE'];
  assert.equal(verify(report).status, 'FAIL');
});

test('Bybit full minute with a recorded gap is a contradictory claim', () => {
  const report = completeSpotFixture();
  venue(report, 'bybit').collector.buckets[30].reasonCodes = ['DISCONNECTED'];
  assert.equal(verify(report).status, 'FAIL');
});

test('a naturally incomplete Bybit collector after warmup remains UNKNOWN', () => {
  const report = markVenueUnknown(completeSpotFixture(), 'bybit', 'MISSING_COVERAGE');
  const collector = venue(report, 'bybit').collector;
  for (const bucket of collector.buckets) {
    bucket.complete = false; bucket.reasonCodes = ['MISSING_COVERAGE'];
  }
  collector.reasonCodes = ['MISSING_COVERAGE'];
  const result = verify(report);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.exitCode, 2);
});

test('aggregate available counts, direction counts, membership and CVD are independently recomputed', () => {
  const cases = [
    comparison => { comparison.availableExchanges = 4; },
    comparison => { comparison.counts.BUY = 4; comparison.counts.SELL = 1; },
    comparison => { comparison.includedExchanges[4] = 'binance'; },
    comparison => { comparison.excludedExchanges = ['kraken']; },
    comparison => { comparison.aggregateCvdBase += 1; },
    comparison => { comparison.baseTotals.volume += 1; },
    comparison => { comparison.agreementRatio = 0.8; },
    comparison => { comparison.dominantDirection = 'SELL'; },
    comparison => { comparison.allFiveAligned = false; },
  ];
  for (const mutate of cases) {
    const report = completeSpotFixture(); mutate(report.comparison.h1);
    assert.equal(verify(report).status, 'FAIL', String(mutate));
  }
});

test('USD and USDT quote totals must remain separate and keep their correct constituent venues', () => {
  const cases = [
    totals => { totals.USD.delta += totals.USDT.delta; },
    totals => { totals.USDT.exchanges.push('coinbase'); },
    totals => { delete totals.USD; },
  ];
  for (const mutate of cases) {
    const report = completeSpotFixture(); mutate(report.comparison.h1.quoteTotals);
    mustNotPass(verify(report));
  }
});

test('a four-venue unanimous result cannot claim all-five agreement', () => {
  const report = markVenueUnknown(completeSpotFixture(), 'okx');
  report.comparison.h1.allFiveAligned = true;
  assert.equal(verify(report).status, 'FAIL');
});

test('non-object payloads and missing top-level evidence fail closed without throwing', () => {
  for (const payload of [null, undefined, 'PARTIAL', [], {}, { ok: false }]) {
    assert.doesNotThrow(() => mustNotPass(verify(payload)));
  }
});

test('Japanese text exposes UNKNOWN, the two windows and five exchange names for phone review', () => {
  const report = markVenueUnknown(completeSpotFixture(), 'okx');
  const text = formatSpotVerificationJapanese(verify(report));
  assert.equal(typeof text, 'string');
  assert.match(text, /UNKNOWN/);
  assert.match(text, /15分/);
  assert.match(text, /1時間/);
  for (const name of ['Binance', 'Coinbase', 'OKX', 'Bybit', 'Kraken']) assert.ok(text.includes(name));
  assert.ok(text.length < 12_000, 'phone report should not print the entire CVD series');
});
