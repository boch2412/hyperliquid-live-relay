// Independent verification of the public report contract. Do not import the
// producer's calculations: a producer and its verifier must not share a bug.
// These limits concern data quality only; they are not trading thresholds.
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_AGE_MS = 45_000;
const MAX_AS_OF_AGE_MS = 120_000;
const CLOCK_SKEW_MS = 1_000;
const EXPECTED = Object.freeze({
  binance: { market: 'BTCUSDT', quoteCurrency: 'USDT', label: 'Binance' },
  coinbase: { market: 'BTC-USD', quoteCurrency: 'USD', label: 'Coinbase' },
  okx: { market: 'BTC-USDT', quoteCurrency: 'USDT', label: 'OKX' },
  bybit: { market: 'BTCUSDT', quoteCurrency: 'USDT', label: 'Bybit' },
  kraken: { market: 'XBTUSD', quoteCurrency: 'USD', label: 'Kraken' },
});
const WINDOWS = { m15: 15, h1: 60 };
const METRICS = ['buyBase', 'sellBase', 'buyQuote', 'sellQuote', 'volumeBase', 'volumeQuote', 'deltaBase', 'deltaQuote', 'tradeCount'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const number = value => typeof value === 'number' && Number.isFinite(value);
const time = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
const count = value => Number.isSafeInteger(value) && value >= 0;
const reason = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value);
const codes = values => Array.isArray(values) ? [...new Set(values.filter(reason))] : [];
const worst = statuses => statuses.includes('FAIL') ? 'FAIL' : statuses.includes('UNKNOWN') ? 'UNKNOWN' : 'PASS';
const near = (a, b, scale = 0) => number(a) && number(b)
  && Math.abs(a - b) <= Math.max(1, Math.abs(a), Math.abs(b), Math.abs(scale)) * 1e-10;
const sameSet = (actual, expected) => Array.isArray(actual) && actual.length === expected.length
  && new Set(actual).size === actual.length && expected.every(value => actual.includes(value));
const direction = (delta, volume) => Math.abs(delta) <= Math.max(1, volume) * 1e-12 ? 'FLAT' : delta > 0 ? 'BUY' : 'SELL';

/** Return PASS only when all five venues, both windows, CVD arithmetic,
 * independent freshness and collector continuity evidence are verified.
 * Missing operational evidence stays UNKNOWN; contradictory evidence is FAIL.
 */
export function verifySpotReport(report, { nowMs = Date.now() } = {}) {
  const checks = [];
  const add = (code, status, path) => { checks.push({ code, status, path }); return status === 'PASS'; };
  const expect = (value, expected, code, path) => add(code,
    value === undefined || value === null ? 'UNKNOWN' : value === expected ? 'PASS' : 'FAIL', path);
  const condition = (value, code, path) => add(code, value ? 'PASS' : 'FAIL', path);
  const requireObject = (value, code, path) => add(code, value == null ? 'UNKNOWN' : object(value) ? 'PASS' : 'FAIL', path);
  const checkTime = (value, code, path) => add(code, value == null ? 'UNKNOWN' : time(value) ? 'PASS' : 'FAIL', path);
  const checkReasons = (value, path, required = false) => {
    if (value == null) { add('REASON_CODES_MISSING', 'UNKNOWN', path); return []; }
    if (!Array.isArray(value) || value.length > 128 || value.some(code => !reason(code))) {
      add('REASON_CODES_INVALID', 'FAIL', path); return codes(value);
    }
    add(required && value.length === 0 ? 'INCOMPLETE_REASON_MISSING' : 'REASON_CODES_VALID',
      required && value.length === 0 ? 'UNKNOWN' : 'PASS', path);
    return codes(value);
  };
  const fresh = (value, path, reference = nowMs, skew = CLOCK_SKEW_MS) => {
    if (!checkTime(value, 'TIMESTAMP_VALID', path) || !time(reference)) return;
    if (value > reference + skew) add('FUTURE_TIMESTAMP', 'FAIL', path);
    else add(reference - value > MAX_AGE_MS ? 'STALE_DATA' : 'FRESH_DATA', reference - value > MAX_AGE_MS ? 'UNKNOWN' : 'PASS', path);
  };
  const r = object(report) ? report : {};
  requireObject(report, 'REPORT_PRESENT', '$');
  condition(time(nowMs), 'VERIFICATION_CLOCK_VALID', 'verifiedAtMs');
  for (const [field, value] of Object.entries({ ok: true, schemaVersion: 1, asset: 'BTC', marketType: 'SPOT', analysisOnly: true, appliedToTrading: false })) {
    // An explicit server error is an observation failure, not fabricated data.
    if (field === 'ok' && r.ok === false) add('REPORT_UNAVAILABLE', 'UNKNOWN', 'ok');
    else expect(r[field], value, 'REPORT_CONTRACT_VALID', field);
  }
  const methodology = object(r.methodology) ? r.methodology : {};
  requireObject(r.methodology, 'METHODOLOGY_PRESENT', 'methodology');
  for (const [field, value] of Object.entries({ side: 'taker', windowBasis: 'completed_UTC_minutes', interval: '[startMs,endMs)',
    settlementDelayMs: 5000, cvdOrigin: 'zero_at_each_window_start', cvdUnit: 'BTC_and_native_quote',
    quoteConversion: 'none', volumeSource: 'executed_spot_trades' })) {
    expect(methodology[field], value, 'METHODOLOGY_VALID', `methodology.${field}`);
  }
  const gate = object(r.external_market_filter) ? r.external_market_filter : {};
  requireObject(r.external_market_filter, 'OBSERVATION_GATE_PRESENT', 'external_market_filter');
  expect(gate.appliedToTrading, false, 'TRADING_APPLICATION_DISABLED', 'external_market_filter.appliedToTrading');
  expect(gate.legacyGateStatus, 'UNKNOWN', 'LEGACY_GATE_UNCHANGED', 'external_market_filter.legacyGateStatus');
  fresh(r.generatedAtMs, 'generatedAtMs');
  checkTime(r.asOfMs, 'AS_OF_VALID', 'asOfMs');
  if (time(r.asOfMs)) {
    condition(r.asOfMs >= HOUR_MS && r.asOfMs % MINUTE_MS === 0, 'AS_OF_MINUTE_ALIGNED', 'asOfMs');
    if (time(nowMs)) {
      if (r.asOfMs > nowMs) add('FUTURE_AS_OF', 'FAIL', 'asOfMs');
      else add(nowMs - r.asOfMs > MAX_AS_OF_AGE_MS ? 'STALE_AS_OF' : 'AS_OF_FRESH', nowMs - r.asOfMs > MAX_AS_OF_AGE_MS ? 'UNKNOWN' : 'PASS', 'asOfMs');
    }
  }
  if (r.collectionDurationMs == null) add('COLLECTION_DURATION_MISSING', 'UNKNOWN', 'collectionDurationMs');
  else if (condition(count(r.collectionDurationMs), 'COLLECTION_DURATION_VALID', 'collectionDurationMs') && time(r.generatedAtMs) && time(r.asOfMs)) {
    const start = r.generatedAtMs - r.collectionDurationMs;
    condition(start >= 5000 && r.asOfMs === Math.floor((start - 5000) / MINUTE_MS) * MINUTE_MS,
      'COMMON_WINDOW_END_VALID', 'asOfMs');
  }
  if (r.servedAtMs !== undefined) {
    fresh(r.servedAtMs, 'servedAtMs');
    if (time(r.servedAtMs) && time(r.generatedAtMs)) condition(r.servedAtMs + CLOCK_SKEW_MS >= r.generatedAtMs, 'SERVING_TIME_ORDER_VALID', 'servedAtMs');
  }
  if (r.cacheAgeMs !== undefined) {
    condition(number(r.cacheAgeMs) && r.cacheAgeMs >= 0, 'CACHE_AGE_VALID', 'cacheAgeMs');
    if (number(r.cacheAgeMs) && time(r.servedAtMs) && time(r.generatedAtMs)) {
      condition(Math.abs(r.cacheAgeMs - Math.max(0, r.servedAtMs - r.generatedAtMs)) <= CLOCK_SKEW_MS,
        'CACHE_AGE_CONSISTENT', 'cacheAgeMs');
    }
  }
  const reportChecks = [...checks];
  const rows = Array.isArray(r.exchanges) ? r.exchanges : [];
  if (!Array.isArray(r.exchanges)) add('EXCHANGES_MISSING', r.exchanges == null ? 'UNKNOWN' : 'FAIL', 'exchanges');
  if (rows.length > 5) add('EXCHANGE_COUNT_INVALID', 'FAIL', 'exchanges');
  const unique = new Map();
  const duplicates = new Set();
  for (const row of rows.slice(0, 100)) {
    if (!object(row) || !Object.hasOwn(EXPECTED, row.exchange)) { add('UNEXPECTED_EXCHANGE', 'FAIL', 'exchanges'); continue; }
    if (unique.has(row.exchange)) { duplicates.add(row.exchange); add('DUPLICATE_EXCHANGE', 'FAIL', `exchanges.${row.exchange}`); }
    else unique.set(row.exchange, row);
  }

  function verifyMetrics(value, path) {
    if (!object(value)) { add('METRICS_MISSING', value == null ? 'UNKNOWN' : 'FAIL', path); return false; }
    const valid = METRICS.every(key => number(value[key])) && count(value.tradeCount)
      && ['buyBase', 'sellBase', 'buyQuote', 'sellQuote', 'volumeBase', 'volumeQuote'].every(key => value[key] >= 0);
    if (!condition(valid, 'METRICS_NUMERIC_VALID', path)) return false;
    const identities = near(value.buyBase + value.sellBase, value.volumeBase)
      && near(value.buyQuote + value.sellQuote, value.volumeQuote)
      && near(value.buyBase - value.sellBase, value.deltaBase, value.volumeBase)
      && near(value.buyQuote - value.sellQuote, value.deltaQuote, value.volumeQuote)
      && (value.buyBase === 0) === (value.buyQuote === 0)
      && (value.sellBase === 0) === (value.sellQuote === 0)
      && (value.tradeCount === 0) === (value.volumeBase === 0)
      && value.tradeCount >= Number(value.buyBase > 0) + Number(value.sellBase > 0);
    return condition(identities, 'METRICS_IDENTITIES_VALID', path);
  }

  function verifyCvd(w, path, minutes) {
    if (!requireObject(w.cvd, 'CVD_PRESENT', `${path}.cvd`)) return false;
    const cvd = w.cvd;
    condition(cvd.originMs === w.startMs, 'CVD_ORIGIN_VALID', `${path}.cvd.originMs`);
    condition(near(cvd.base, w.deltaBase, w.volumeBase) && near(cvd.quote, w.deltaQuote, w.volumeQuote), 'CVD_ENDPOINT_VALID', `${path}.cvd`);
    if (!condition(Array.isArray(cvd.series) && cvd.series.length === minutes, 'CVD_POINT_COUNT_VALID', `${path}.cvd.series`)) return false;
    let base = 0, quote = 0, volumeBase = 0, volumeQuote = 0, tradeCount = 0;
    let aligned = true, numeric = true, cumulative = true, quantities = true;
    for (let i = 0; i < minutes; i += 1) {
      const p = cvd.series[i];
      aligned &&= object(p) && p.endMs === w.startMs + (i + 1) * MINUTE_MS;
      if (!object(p) || !['deltaBase', 'deltaQuote', 'cvdBase', 'cvdQuote', 'volumeBase', 'volumeQuote'].every(key => number(p[key]))
        || p.volumeBase < 0 || p.volumeQuote < 0 || !count(p.tradeCount)) { numeric = false; continue; }
      base += p.deltaBase; quote += p.deltaQuote; volumeBase += p.volumeBase; volumeQuote += p.volumeQuote; tradeCount += p.tradeCount;
      quantities &&= Math.abs(p.deltaBase) <= p.volumeBase + Math.max(1, p.volumeBase) * 1e-10
        && Math.abs(p.deltaQuote) <= p.volumeQuote + Math.max(1, p.volumeQuote) * 1e-10
        && (p.volumeBase === 0) === (p.volumeQuote === 0)
        && (p.tradeCount === 0) === (p.volumeBase === 0)
        && (p.tradeCount !== 1 || (near(Math.abs(p.deltaBase), p.volumeBase)
          && near(Math.abs(p.deltaQuote), p.volumeQuote) && p.deltaBase !== 0 && p.deltaQuote !== 0
          && Math.sign(p.deltaBase) === Math.sign(p.deltaQuote)));
      cumulative &&= near(p.cvdBase, base, volumeBase) && near(p.cvdQuote, quote, volumeQuote);
    }
    condition(aligned, 'CVD_MINUTES_CONTIGUOUS', `${path}.cvd.series`);
    condition(numeric, 'CVD_NUMERIC_VALID', `${path}.cvd.series`);
    condition(quantities, 'CVD_VOLUMES_VALID', `${path}.cvd.series`);
    condition(cumulative, 'CVD_CUMULATIVE_VALID', `${path}.cvd.series`);
    const totals = near(base, w.deltaBase, volumeBase) && near(quote, w.deltaQuote, volumeQuote)
      && near(volumeBase, w.volumeBase) && near(volumeQuote, w.volumeQuote) && tradeCount === w.tradeCount
      && count(tradeCount);
    condition(totals, 'CVD_TOTALS_VALID', `${path}.cvd.series`);
    return aligned && numeric && quantities && cumulative && totals;
  }

  let bybitCollector = { status: 'UNKNOWN', reasonCodes: ['COLLECTOR_EVIDENCE_MISSING'], connected: null };
  const results = [];
  const claimed = { m15: [], h1: [] };
  for (const [exchange, expected] of Object.entries(EXPECTED)) {
    const path = `exchanges.${exchange}`;
    const venueStart = checks.length;
    const row = duplicates.has(exchange) ? null : unique.get(exchange);
    if (!requireObject(row, 'EXCHANGE_PRESENT', path)) {
      results.push({ exchange, market: expected.market, quoteCurrency: expected.quoteCurrency, source: null,
        receivedAtMs: null, httpStatus: null, reasonCodes: [duplicates.has(exchange) ? 'DUPLICATE_EXCHANGE' : 'EXCHANGE_MISSING'],
        windows: Object.fromEntries(Object.keys(WINDOWS).map(key => [key, { status: 'UNKNOWN', cvdStatus: 'UNKNOWN', reasonCodes: ['EXCHANGE_MISSING'] }])) });
      continue;
    }
    expect(row.market, expected.market, 'MARKET_VALID', `${path}.market`);
    expect(row.quoteCurrency, expected.quoteCurrency, 'QUOTE_CURRENCY_VALID', `${path}.quoteCurrency`);
    if (exchange !== 'bybit') expect(row.source, 'rest', 'SOURCE_VALID', `${path}.source`);
    else if (!['rest', 'websocket_collector'].includes(row.source)) add('SOURCE_INVALID', row.source == null ? 'UNKNOWN' : 'FAIL', `${path}.source`);
    fresh(row.receivedAtMs, `${path}.receivedAtMs`);
    if (time(row.receivedAtMs) && time(r.generatedAtMs)) condition(row.receivedAtMs <= r.generatedAtMs + CLOCK_SKEW_MS, 'SOURCE_TIME_ORDER_VALID', `${path}.receivedAtMs`);
    const venueReasons = checkReasons(row.reasonCodes, `${path}.reasonCodes`);
    if (row.error != null && (!object(row.error) || !reason(row.error.code)
      || (row.error.status !== undefined && (!Number.isInteger(row.error.status) || row.error.status < 100 || row.error.status > 599)))) {
      add('SOURCE_ERROR_INVALID', 'FAIL', `${path}.error`);
    }
    if (exchange !== 'bybit') {
      for (const field of ['firstTradeAtMs', 'lastTradeAtMs']) if (row[field] != null) {
        if (checkTime(row[field], 'TRADE_TIMESTAMP_VALID', `${path}.${field}`) && time(r.asOfMs)) {
          condition(row[field] >= r.asOfMs - HOUR_MS && row[field] < r.asOfMs,
            'TRADE_TIMESTAMP_IN_WINDOW', `${path}.${field}`);
        }
      }
      if (time(row.firstTradeAtMs) && time(row.lastTradeAtMs)) condition(row.firstTradeAtMs <= row.lastTradeAtMs,
        'TRADE_TIMESTAMP_ORDER_VALID', path);
      if (object(row.coverage) && row.coverage.startMs != null && row.coverage.endMs != null) {
        condition(time(row.coverage.startMs) && time(row.coverage.endMs) && time(r.asOfMs)
          && row.coverage.startMs >= r.asOfMs - HOUR_MS && row.coverage.startMs <= row.coverage.endMs
          && row.coverage.endMs <= r.asOfMs, 'REST_COVERAGE_BOUNDS_VALID', `${path}.coverage`);
      }
    }
    let collectorReadError = null;
    if (exchange === 'bybit' && row.collectorReadError != null) {
      const allowed = ['TIMEOUT', 'DEADLINE_EXCEEDED', 'HTTP_ERROR', 'RATE_LIMITED', 'FETCH_FAILED', 'NETWORK_ERROR',
        'INVALID_JSON', 'BYBIT_STORAGE_RESPONSE_INVALID', 'BYBIT_SNAPSHOT_SCHEMA_INVALID', 'STORAGE_READ_FAILED'];
      const d = row.collectorReadError;
      const valid = object(d) && allowed.includes(d.code)
        && (d.status === undefined || (Number.isInteger(d.status) && d.status >= 100 && d.status <= 599));
      condition(valid, 'COLLECTOR_STORAGE_DIAGNOSTIC_VALID', `${path}.collectorReadError`);
      collectorReadError = { code: allowed.includes(d?.code) ? d.code : 'STORAGE_READ_FAILED',
        ...(Number.isInteger(d?.status) && d.status >= 100 && d.status <= 599 ? { status: d.status } : {}) };
    }
    let collector = null;
    let collectorBuckets = new Map();
    let collectorChecks = [];
    if (exchange === 'bybit') {
      const collectorStart = checks.length;
      if (row.source !== 'websocket_collector') add('CONTINUOUS_COLLECTOR_REQUIRED', 'UNKNOWN', `${path}.source`);
      if (row.source === 'websocket_collector' && requireObject(row.collector, 'COLLECTOR_EVIDENCE_PRESENT', `${path}.collector`)) {
        collector = row.collector;
        condition(row.error === null || row.error === undefined, 'COLLECTOR_SOURCE_WITHOUT_ERROR', `${path}.error`);
        expect(collector.schemaVersion, 1, 'COLLECTOR_SCHEMA_VALID', `${path}.collector.schemaVersion`);
        if (collector.connected === false) add('COLLECTOR_DISCONNECTED', 'UNKNOWN', `${path}.collector.connected`);
        else expect(collector.connected, true, 'COLLECTOR_CONNECTED', `${path}.collector.connected`);
        fresh(collector.snapshotGeneratedAtMs, `${path}.collector.snapshotGeneratedAtMs`);
        fresh(collector.lastReceiptAtMs, `${path}.collector.lastReceiptAtMs`);
        checkTime(collector.snapshotAsOfMs, 'COLLECTOR_AS_OF_VALID', `${path}.collector.snapshotAsOfMs`);
        checkTime(collector.lastEventAtMs, 'COLLECTOR_EVENT_TIME_VALID', `${path}.collector.lastEventAtMs`);
        if (checkTime(row.lastTradeAtMs, 'COLLECTOR_SOURCE_WATERMARK_PRESENT', `${path}.lastTradeAtMs`)
          && time(collector.lastEventAtMs)) condition(row.lastTradeAtMs === collector.lastEventAtMs,
          'COLLECTOR_SOURCE_WATERMARK_MATCHES', `${path}.lastTradeAtMs`);
        if (time(collector.lastEventAtMs) && time(collector.lastReceiptAtMs)) {
          condition(collector.lastEventAtMs <= collector.lastReceiptAtMs + 5000,
            'COLLECTOR_EVENT_RECEIPT_ORDER_VALID', `${path}.collector.lastEventAtMs`);
        }
        if (time(collector.snapshotGeneratedAtMs)) {
          condition(collector.snapshotGeneratedAtMs === row.receivedAtMs, 'COLLECTOR_TIMESTAMP_MATCHES_SOURCE', `${path}.collector.snapshotGeneratedAtMs`);
          if (time(collector.lastReceiptAtMs)) condition(collector.lastReceiptAtMs <= collector.snapshotGeneratedAtMs + CLOCK_SKEW_MS,
            'COLLECTOR_RECEIPT_TIME_ORDER_VALID', `${path}.collector.lastReceiptAtMs`);
          if (time(collector.lastEventAtMs)) condition(collector.lastEventAtMs <= collector.snapshotGeneratedAtMs + 5000,
            'COLLECTOR_EVENT_TIME_ORDER_VALID', `${path}.collector.lastEventAtMs`);
          if (time(collector.snapshotAsOfMs)) condition(collector.snapshotAsOfMs % MINUTE_MS === 0 && collector.snapshotAsOfMs <= collector.snapshotGeneratedAtMs,
            'COLLECTOR_AS_OF_ORDER_VALID', `${path}.collector.snapshotAsOfMs`);
        }
        if (time(collector.snapshotAsOfMs) && time(r.asOfMs)) add(collector.snapshotAsOfMs >= r.asOfMs ? 'COLLECTOR_WINDOW_CURRENT' : 'COLLECTOR_WINDOW_BEHIND',
          collector.snapshotAsOfMs >= r.asOfMs ? 'PASS' : 'UNKNOWN', `${path}.collector.snapshotAsOfMs`);
        if (time(collector.lastEventAtMs) && time(r.asOfMs)) add(collector.lastEventAtMs >= r.asOfMs ? 'COLLECTOR_WATERMARK_CURRENT' : 'EVENT_WATERMARK_BEHIND',
          collector.lastEventAtMs >= r.asOfMs ? 'PASS' : 'UNKNOWN', `${path}.collector.lastEventAtMs`);
        if (time(collector.lastReceiptAtMs) && time(r.asOfMs)) add(collector.lastReceiptAtMs >= r.asOfMs ? 'COLLECTOR_RECEIPT_CURRENT' : 'COLLECTOR_RECEIPT_BEHIND',
          collector.lastReceiptAtMs >= r.asOfMs ? 'PASS' : 'UNKNOWN', `${path}.collector.lastReceiptAtMs`);
        checkReasons(collector.reasonCodes, `${path}.collector.reasonCodes`);
        if (collector.buckets == null) add('COLLECTOR_BUCKETS_MISSING', 'UNKNOWN', `${path}.collector.buckets`);
        else if (condition(Array.isArray(collector.buckets) && collector.buckets.length === 60, 'COLLECTOR_BUCKET_COUNT_VALID', `${path}.collector.buckets`)) {
          let aligned = true, valid = true;
          for (let i = 0; i < 60; i += 1) {
            const b = collector.buckets[i];
            aligned &&= object(b) && time(collector.snapshotAsOfMs) && b.startMs === collector.snapshotAsOfMs - HOUR_MS + i * MINUTE_MS;
            valid &&= object(b) && typeof b.complete === 'boolean';
            if (object(b) && time(b.startMs)) collectorBuckets.set(b.startMs, b);
          }
          condition(aligned, 'COLLECTOR_BUCKETS_CONTIGUOUS', `${path}.collector.buckets`);
          condition(valid, 'COLLECTOR_BUCKET_SCHEMA_VALID', `${path}.collector.buckets`);
        }
      }
      collectorChecks = checks.slice(collectorStart);
      bybitCollector = { status: worst(collectorChecks.map(c => c.status)), connected: typeof collector?.connected === 'boolean' ? collector.connected : null,
        ...(collectorReadError ? { collectorReadError } : {}),
        snapshotGeneratedAtMs: time(collector?.snapshotGeneratedAtMs) ? collector.snapshotGeneratedAtMs : null,
        snapshotAsOfMs: time(collector?.snapshotAsOfMs) ? collector.snapshotAsOfMs : null,
        lastReceiptAtMs: time(collector?.lastReceiptAtMs) ? collector.lastReceiptAtMs : null,
        lastEventAtMs: time(collector?.lastEventAtMs) ? collector.lastEventAtMs : null,
        reasonCodes: [...new Set(collectorChecks.filter(c => c.status !== 'PASS').map(c => c.code))] };
    }
    const venueChecks = checks.slice(venueStart);
    const windows = {};
    const cvdValid = {};
    const cvdStatuses = {};
    for (const [key, minutes] of Object.entries(WINDOWS)) {
      const windowStart = checks.length;
      const wp = `${path}.windows.${key}`;
      const w = row.windows?.[key];
      const originalReasons = object(w) ? codes(w.reasonCodes) : [];
      if (!requireObject(w, 'WINDOW_PRESENT', wp)) {
        windows[key] = { status: 'UNKNOWN', cvdStatus: 'UNKNOWN', reasonCodes: ['WINDOW_MISSING'] };
        continue;
      }
      const bounds = time(r.asOfMs) && w.startMs === r.asOfMs - minutes * MINUTE_MS && w.endMs === r.asOfMs;
      condition(bounds, 'WINDOW_BOUNDS_VALID', wp);
      condition(typeof w.complete === 'boolean', 'WINDOW_COMPLETE_FLAG_VALID', `${wp}.complete`);
      condition(['COMPLETE', 'PARTIAL', 'UNAVAILABLE'].includes(w.status), 'WINDOW_STATUS_VALID', `${wp}.status`);
      condition(number(w.coverageRatio) && w.coverageRatio >= 0 && w.coverageRatio <= 1, 'COVERAGE_RATIO_VALID', `${wp}.coverageRatio`);
      const wr = checkReasons(w.reasonCodes, `${wp}.reasonCodes`, w.complete !== true);
      if (w.complete === true) {
        condition(w.status === 'COMPLETE' && w.coverageRatio === 1 && wr.length === 0, 'COMPLETE_CLAIM_CONSISTENT', wp);
        const validMetrics = verifyMetrics(w, wp);
        if (validMetrics) condition(w.direction === direction(w.deltaBase, w.volumeBase), 'DIRECTION_VALID', `${wp}.direction`);
        const cvdStart = checks.length;
        cvdValid[key] = verifyCvd(w, wp, minutes);
        cvdStatuses[key] = worst(checks.slice(cvdStart).map(c => c.status));
        if (w.observed !== null && w.observed !== undefined) {
          if (verifyMetrics(w.observed, `${wp}.observed`)) condition(METRICS.every(field => field === 'tradeCount'
            ? w.observed[field] === w[field] : near(w.observed[field], w[field], w[field.includes('Quote') ? 'volumeQuote' : 'volumeBase'])),
          'OBSERVED_COMPLETE_TOTALS_MATCH', `${wp}.observed`);
        }
        if (validMetrics && ['BUY', 'SELL', 'FLAT'].includes(w.direction)) claimed[key].push({ row, w });
      } else {
        add('WINDOW_INCOMPLETE', 'UNKNOWN', wp);
        condition(w.status !== 'COMPLETE', 'INCOMPLETE_CLAIM_CONSISTENT', wp);
        condition(METRICS.every(field => w[field] === null) && w.cvd === null && w.direction === 'UNKNOWN',
          'INCOMPLETE_METRICS_UNKNOWN', wp);
        if (w.observed !== null && w.observed !== undefined) verifyMetrics(w.observed, `${wp}.observed`);
      }
      if (exchange === 'bybit') {
        const target = [];
        if (collector && bounds) for (let start = w.startMs; start < w.endMs; start += MINUTE_MS) target.push(collectorBuckets.get(start));
        if (w.complete === true) {
          if (!collector || target.length !== minutes || target.some(b => !b)) add('COLLECTOR_TARGET_COVERAGE_MISSING', 'UNKNOWN', wp);
          else {
            condition(target.every(b => b.complete === true), 'COLLECTOR_WINDOW_COMPLETE', wp);
            for (let i = 0; i < target.length; i += 1) {
              const b = target[i];
              const bp = `${wp}.collectorMinutes.${i}`;
              const br = checkReasons(b.reasonCodes, `${bp}.reasonCodes`);
              condition(br.length === 0, 'COMPLETE_MINUTE_REASONS_EMPTY', bp);
              if (checkTime(b.coverageStartMs, 'SESSION_START_VALID', `${bp}.coverageStartMs`)
                && checkTime(b.coverageEndMs, 'SESSION_END_VALID', `${bp}.coverageEndMs`)) {
                condition(b.coverageStartMs <= b.startMs && b.coverageEndMs >= b.startMs + MINUTE_MS,
                  'COLLECTOR_SESSION_COVERS_MINUTE', bp);
                if (time(collector.lastReceiptAtMs)) condition(b.coverageEndMs <= collector.lastReceiptAtMs,
                  'COLLECTOR_SESSION_RECEIPT_ORDER_VALID', bp);
              }
            }
          }
        } else if (target.length) {
          // Missing reasons for an explicitly missing minute are not repaired
          // by a generic PARTIAL label on the enclosing hour.
          for (let i = 0; i < target.length; i += 1) if (target[i]?.complete === false) {
            checkReasons(target[i].reasonCodes, `${wp}.collectorMinutes.${i}.reasonCodes`, true);
          }
        }
      } else {
        if (w.complete === true) {
          if (requireObject(row.coverage, 'REST_COVERAGE_EVIDENCE_PRESENT', `${path}.coverage`)) {
            expect(row.coverage.proof, 'rest_cursor_traversal', 'REST_COVERAGE_PROOF_VALID', `${path}.coverage.proof`);
            if (checkTime(row.coverage.startMs, 'REST_COVERAGE_START_VALID', `${path}.coverage.startMs`)
              && checkTime(row.coverage.endMs, 'REST_COVERAGE_END_VALID', `${path}.coverage.endMs`)) {
              condition(row.coverage.startMs <= w.startMs && row.coverage.endMs >= w.endMs, 'REST_COVERAGE_COVERS_WINDOW', wp);
            }
          }
          expect(row.invalidRows, 0, 'NO_INVALID_TRADES', `${path}.invalidRows`);
          if (row.pages == null) add('REST_PAGE_COUNT_MISSING', 'UNKNOWN', `${path}.pages`);
          else condition(count(row.pages) && row.pages >= 1 && row.pages <= 300, 'REST_PAGE_COUNT_VALID', `${path}.pages`);
          if (key === 'h1') {
            condition(row.error === null || row.error === undefined, 'FULL_REST_WINDOW_WITHOUT_SOURCE_ERROR', `${path}.error`);
            if (w.tradeCount === 0) condition(row.firstTradeAtMs === null && row.lastTradeAtMs === null,
              'ZERO_TRADES_HAVE_NO_TIMESTAMPS', path);
            else if (count(w.tradeCount) && w.tradeCount > 0) {
              checkTime(row.firstTradeAtMs, 'FIRST_TRADE_TIMESTAMP_PRESENT', `${path}.firstTradeAtMs`);
              checkTime(row.lastTradeAtMs, 'LAST_TRADE_TIMESTAMP_PRESENT', `${path}.lastTradeAtMs`);
            }
          }
        }
      }
      const applicable = [...reportChecks, ...venueChecks, ...checks.slice(windowStart)];
      const status = worst(applicable.map(c => c.status));
      windows[key] = { status, cvdStatus: w.complete === true ? worst([cvdStatuses[key] ?? 'UNKNOWN', status]) : 'UNKNOWN',
        coverageRatio: number(w.coverageRatio) ? w.coverageRatio : null,
        reasonCodes: [...new Set([...originalReasons, ...applicable.filter(c => c.status !== 'PASS').map(c => c.code),
          ...(w.complete === true ? [] : venueReasons)])] };
    }
    if (cvdValid.m15 && cvdValid.h1) {
      const short = row.windows.m15, long = row.windows.h1;
      const tail = long.cvd.series.slice(-15);
      const matching = tail.every((point, i) => ['endMs', 'tradeCount'].every(field => point[field] === short.cvd.series[i][field])
        && ['deltaBase', 'deltaQuote', 'volumeBase', 'volumeQuote'].every(field => near(point[field], short.cvd.series[i][field])));
      if (!condition(matching, 'NESTED_WINDOWS_MATCH', `${path}.windows`)) {
        for (const key of Object.keys(WINDOWS)) {
          windows[key].status = 'FAIL'; windows[key].cvdStatus = 'FAIL'; windows[key].reasonCodes.push('NESTED_WINDOWS_MATCH');
        }
      }
    }
    if (exchange === 'bybit') {
      bybitCollector.status = worst([bybitCollector.status, ...Object.values(windows).map(w => w.status)]);
      bybitCollector.reasonCodes = [...new Set([...bybitCollector.reasonCodes, ...Object.values(windows).flatMap(w => w.reasonCodes)])];
    }
    results.push({ exchange, market: expected.market, quoteCurrency: expected.quoteCurrency, source: typeof row.source === 'string' ? row.source : null,
      receivedAtMs: time(row.receivedAtMs) ? row.receivedAtMs : null,
      httpStatus: Number.isInteger(row.error?.status) && row.error.status >= 100 && row.error.status <= 599 ? row.error.status : null,
      ...(collectorReadError ? { collectorReadError } : {}),
      reasonCodes: venueReasons, windows });
  }

  for (const key of Object.keys(WINDOWS)) {
    const cp = `comparison.${key}`;
    const c = r.comparison?.[key];
    if (!requireObject(c, 'COMPARISON_PRESENT', cp)) continue;
    const comparisonReasons = checkReasons(c.reasonCodes, `${cp}.reasonCodes`);
    const available = claimed[key];
    const included = available.map(({ row }) => row.exchange);
    const excluded = Object.keys(EXPECTED).filter(exchange => !included.includes(exchange));
    const counts = { BUY: 0, SELL: 0, FLAT: 0, UNKNOWN: 5 - included.length };
    const base = { buy: 0, sell: 0, volume: 0, delta: 0 }, quotes = {};
    for (const { row, w } of available) {
      counts[direction(w.deltaBase, w.volumeBase)] += 1;
      base.buy += w.buyBase; base.sell += w.sellBase; base.volume += w.volumeBase; base.delta += w.deltaBase;
      const currency = EXPECTED[row.exchange].quoteCurrency;
      const q = quotes[currency] ?? { buy: 0, sell: 0, volume: 0, delta: 0, exchanges: [] };
      q.buy += w.buyQuote; q.sell += w.sellQuote; q.volume += w.volumeQuote; q.delta += w.deltaQuote;
      q.exchanges.push(row.exchange); quotes[currency] = q;
    }
    condition(c.totalExchanges === 5 && c.availableExchanges === included.length, 'COMPARISON_COUNTS_VALID', cp);
    condition(sameSet(c.includedExchanges, included) && sameSet(c.excludedExchanges, excluded), 'COMPARISON_MEMBERSHIP_VALID', cp);
    condition(object(c.counts) && Object.keys(counts).every(k => c.counts[k] === counts[k]), 'COMPARISON_DIRECTIONS_VALID', `${cp}.counts`);
    expect(c.aggregateScope, 'complete_exchanges_only', 'AGGREGATE_SCOPE_VALID', `${cp}.aggregateScope`);
    expect(c.quoteConversion, 'none_USD_and_USDT_kept_separate', 'QUOTE_CONVERSION_DISABLED', `${cp}.quoteConversion`);
    const overflow = Object.values(base).some(v => !number(v)) || Object.values(quotes).some(q => ['buy', 'sell', 'volume', 'delta'].some(k => !number(q[k])));
    if (overflow) {
      add('AGGREGATE_NUMERIC_OVERFLOW', 'UNKNOWN', cp);
      condition(c.status === 'UNKNOWN' && c.baseTotals === null && c.quoteTotals === null && c.aggregateCvdBase === null,
        'OVERFLOW_METRICS_UNKNOWN', cp);
      condition(comparisonReasons.includes('NUMERIC_OVERFLOW'), 'OVERFLOW_REASON_PRESENT', cp);
      continue;
    }
    condition(comparisonReasons.length === 0, 'COMPARISON_REASONS_CONSISTENT', cp);
    const max = Math.max(counts.BUY, counts.SELL, counts.FLAT);
    const leaders = ['BUY', 'SELL', 'FLAT'].filter(k => counts[k] === max);
    condition(c.status === (included.length === 5 ? 'COMPLETE' : included.length ? 'PARTIAL' : 'UNKNOWN'), 'COMPARISON_STATUS_VALID', cp);
    condition(c.dominantDirection === (!included.length ? 'UNKNOWN' : leaders.length === 1 ? leaders[0] : 'MIXED'), 'COMPARISON_DOMINANCE_VALID', cp);
    condition(included.length ? near(c.agreementRatio, max / included.length) : c.agreementRatio === null, 'COMPARISON_AGREEMENT_VALID', cp);
    condition(c.unanimousAvailable === (included.length ? max === included.length : null)
      && c.allFiveAligned === (included.length === 5 ? counts.BUY === 5 || counts.SELL === 5 : null), 'FIVE_EXCHANGE_CLAIM_VALID', cp);
    if (included.length === 0) condition(c.baseTotals === null && c.quoteTotals === null && c.aggregateCvdBase === null, 'EMPTY_AGGREGATE_UNKNOWN', cp);
    else {
      condition(object(c.baseTotals) && Object.keys(base).every(k => near(c.baseTotals[k], base[k], base.volume))
        && near(c.aggregateCvdBase, base.delta, base.volume), 'AGGREGATE_BASE_TOTALS_VALID', cp);
      const quoteValid = object(c.quoteTotals) && sameSet(Object.keys(c.quoteTotals), Object.keys(quotes))
        && Object.entries(quotes).every(([currency, q]) => object(c.quoteTotals[currency])
          && ['buy', 'sell', 'volume', 'delta'].every(k => near(c.quoteTotals[currency][k], q[k], q.volume))
          && sameSet(c.quoteTotals[currency].exchanges, q.exchanges));
      condition(quoteValid, 'AGGREGATE_NATIVE_QUOTE_TOTALS_VALID', cp);
    }
  }
  expect(gate.status, claimed.m15.length || claimed.h1.length ? 'OBSERVED' : 'UNKNOWN',
    'OBSERVATION_GATE_STATUS_VALID', 'external_market_filter.status');
  if (r.status == null) add('REPORT_STATUS_MISSING', 'UNKNOWN', 'status');
  else {
    condition(['COMPLETE', 'PARTIAL', 'UNAVAILABLE'].includes(r.status), 'REPORT_STATUS_VALID', 'status');
    const anyObserved = [...unique.values()].some(row => Object.values(row.windows ?? {}).some(w => object(w?.observed)));
    const expected = claimed.h1.length === 5 ? 'COMPLETE' : anyObserved ? 'PARTIAL' : 'UNAVAILABLE';
    condition(r.status === expected, 'REPORT_COMPLETENESS_CONSISTENT', 'status');
  }
  const status = worst(checks.map(check => check.status));
  const completeWindows = results.reduce((total, row) => total + Object.values(row.windows).filter(w => w.status === 'PASS').length, 0);
  return {
    schemaVersion: 1, kind: 'btc_spot_strict_verification', status, exitCode: status === 'PASS' ? 0 : status === 'UNKNOWN' ? 2 : 1,
    verifiedAtMs: time(nowMs) ? nowMs : null, reportGeneratedAtMs: time(r.generatedAtMs) ? r.generatedAtMs : null,
    asOfMs: time(r.asOfMs) ? r.asOfMs : null,
    summary: { completeWindows, totalWindows: 10, completeExchanges: results.filter(row => Object.values(row.windows).every(w => w.status === 'PASS')).length, totalExchanges: 5 },
    checks, exchanges: results, bybitCollector,
    qualityLimits: { sourceMaxAgeMs: MAX_AGE_MS, reportMaxAgeMs: MAX_AGE_MS, asOfMaxAgeMs: MAX_AS_OF_AGE_MS, clockSkewMs: CLOCK_SKEW_MS },
    limitations: [
      'APIが提示する取得範囲・時刻・集計値・収集継続の証拠を検証します。全生約定を別経路で再取得した監査ではありません。',
      'Bybitの検証は今回の15分・1時間の履歴に対する確認であり、将来の常駐稼働を保証しません。',
      'データ品質の検証のみです。既存の売買条件や先物休止方針は変更しません。',
    ],
  };
}

const JAPANESE_REASONS = {
  WINDOW_INCOMPLETE: '対象期間の取得が未完了', REST_COVERAGE_EVIDENCE_PRESENT: 'RESTの取得範囲の証拠が不足',
  COLLECTOR_EVIDENCE_PRESENT: '常駐収集の証拠が不足', COLLECTOR_EVIDENCE_MISSING: '常駐収集を確認できず',
  CONTINUOUS_COLLECTOR_REQUIRED: 'Bybitは常駐収集の確認が必要', RECENT_TRADES_ONLY: '直近約定のみで期間全体は未確認',
  DEADLINE_EXCEEDED: '取得時間の上限に到達', PAGE_LIMIT: 'ページ数の上限に到達',
  STALE_DATA: 'データ更新から45秒超', STALE_AS_OF: '集計終了時刻が2分超前',
  STALE_OR_MISSING_RESPONSE: '応答が古い、または未取得', STALE_OR_DISCONNECTED_COLLECTOR: '収集更新が古い、または切断中',
  COLLECTOR_DISCONNECTED: '収集接続を確認できず', COLLECTOR_WINDOW_BEHIND: '常駐収集の集計時刻が遅延',
  EVENT_WATERMARK_BEHIND: '約定イベント時刻が期間末まで未到達', COLLECTOR_RECEIPT_BEHIND: '最終受信が期間末より前',
  COLLECTOR_STORAGE_UNAVAILABLE: '常駐収集の保存先を読めず', COLLECTOR_STORAGE_UNCONFIGURED: '常駐収集の保存先が未設定',
  COLLECTOR_SNAPSHOT_MISSING: '保存済み収集データなし', FETCH_FAILED: '取得に失敗', TIMEOUT: '通信が時間切れ',
  HTTP_ERROR: 'APIがエラーを返却', HTTP_FORBIDDEN: 'APIがアクセスを拒否', RATE_LIMITED: 'APIの利用回数制限',
  MISSING_COVERAGE: '連続取得を確認できない分あり', INCOMPLETE_WINDOW: '対象期間の取得が未完了',
  INVALID_STORED_SNAPSHOT: '保存データの形式に不整合', EXCHANGE_MISSING: '取引所の応答なし',
  WINDOW_MISSING: '対象期間のデータなし', FUTURE_TIMESTAMP: '未来時刻の不整合', FUTURE_AS_OF: '集計終了時刻が未来',
  REASON_CODES_MISSING: '欠損理由が未提示', INCOMPLETE_REASON_MISSING: '欠損理由が未提示',
  CVD_CUMULATIVE_VALID: 'CVDの積み上げに不整合', CVD_TOTALS_VALID: 'CVDと出来高合計が不一致',
  CVD_POINT_COUNT_VALID: 'CVDの分数が不足または過剰', CVD_MINUTES_CONTIGUOUS: 'CVDの分時刻が不連続',
  CVD_ORIGIN_VALID: 'CVDの開始時刻が不一致', NESTED_WINDOWS_MATCH: '15分と1時間末尾の集計が不一致',
  REST_COVERAGE_COVERS_WINDOW: '取得範囲が対象期間を覆っていない', COLLECTOR_WINDOW_COMPLETE: '常駐収集の対象分に欠損',
  SESSION_START_VALID: '連続受信開始の証拠が不足', SESSION_END_VALID: '連続受信終了の証拠が不足',
  COLLECTOR_SESSION_COVERS_MINUTE: '連続受信が対象分を覆っていない',
  TIMESTAMP_VALID: '時刻情報が未取得または不正', TRADE_TIMESTAMP_IN_WINDOW: '約定時刻が対象期間外',
  REST_COVERAGE_BOUNDS_VALID: '取得範囲の時刻に不整合', OBSERVATION_GATE_STATUS_VALID: '観測専用状態に不整合',
  FULL_REST_WINDOW_WITHOUT_SOURCE_ERROR: '全量取得の表示と取得エラーが矛盾',
  CVD_PRESENT: 'CVDが未提示', STORAGE_READ_FAILED: '保存先の読み取りに失敗', NETWORK_ERROR: '通信に失敗',
  BYBIT_STORAGE_RESPONSE_INVALID: '保存先の応答形式に不整合', BYBIT_SNAPSHOT_SCHEMA_INVALID: '保存データの形式に不整合',
  INVALID_JSON: 'JSON応答を解釈できず', VERIFICATION_CLOCK_VALID: '検証時刻が不正',
  COLLECTOR_SOURCE_WITHOUT_ERROR: '常駐収集の表示と取得エラーが矛盾',
  COLLECTOR_SOURCE_WATERMARK_PRESENT: '取引所の最終約定時刻が未提示',
  COLLECTOR_SOURCE_WATERMARK_MATCHES: '取引所と常駐収集の最終約定時刻が不一致',
  COLLECTOR_EVENT_RECEIPT_ORDER_VALID: '約定時刻が受信時刻より不自然に未来',
};
const japaneseTime = value => time(value) ? new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(value) + ' JST' : 'UNKNOWN';
const labelStatus = status => status === 'PASS' ? '確認済み' : status === 'FAIL' ? '不整合' : 'UNKNOWN';

/** Plain text deliberately fits a phone screen; JSON retains every check. */
export function formatSpotVerificationJapanese(result) {
  if (!object(result)) return 'BTC現物 厳密検証：UNKNOWN（検証結果なし）';
  const status = ['PASS', 'UNKNOWN', 'FAIL'].includes(result.status) ? result.status : 'UNKNOWN';
  const lines = [`BTC現物 厳密検証：${status}${status === 'PASS' ? '（全項目確認済み）' : status === 'FAIL' ? '（不整合あり）' : '（未確認あり）'}`,
    `検証日時：${japaneseTime(result.verifiedAtMs)}`, `集計終了：${japaneseTime(result.asOfMs)}`,
    `完全確認：${result.summary?.completeWindows ?? 0}/10期間、両期間確認済み ${result.summary?.completeExchanges ?? 0}/5社`, ''];
  if (Number.isInteger(result.source?.httpStatus)) lines.splice(3, 0, `取得結果：HTTP ${result.source.httpStatus}`);
  for (const [exchange, expected] of Object.entries(EXPECTED)) {
    const row = Array.isArray(result.exchanges) ? result.exchanges.find(e => object(e) && e.exchange === exchange) : null;
    const m15 = row?.windows?.m15, h1 = row?.windows?.h1;
    lines.push(`${expected.label}：15分 ${labelStatus(m15?.status)}／1時間 ${labelStatus(h1?.status)}`);
    const reasons = [...new Set([...codes(m15?.reasonCodes), ...codes(h1?.reasonCodes)])];
    if (reasons.length || row?.httpStatus) {
      const ordered = [...reasons.filter(code => JAPANESE_REASONS[code] && code !== 'WINDOW_INCOMPLETE'), ...reasons];
      const text = [...new Set(ordered.map(code => JAPANESE_REASONS[code] ?? code))].slice(0, 3).join('、');
      lines.push(`  理由：${text || '取得に失敗'}${row?.httpStatus ? `（HTTP ${row.httpStatus}）` : ''}`);
    }
    if (row?.collectorReadError) lines.push(`  保存先：${JAPANESE_REASONS[row.collectorReadError.code] ?? '読み取りに失敗'}${row.collectorReadError.status ? `（HTTP ${row.collectorReadError.status}）` : ''}`);
  }
  lines.push('', `Bybit常駐収集：${labelStatus(result.bybitCollector?.status)}`);
  if (time(result.bybitCollector?.snapshotGeneratedAtMs)) lines.push(`最終保存：${japaneseTime(result.bybitCollector.snapshotGeneratedAtMs)}`);
  const general = Array.isArray(result.checks) ? result.checks.filter(c => object(c) && c.status !== 'PASS'
    && !(typeof c.path === 'string' && c.path.startsWith('exchanges.'))) : [];
  if (general.length) lines.push(`共通確認：${[...new Set(general.map(c => JAPANESE_REASONS[c.code] ?? c.code))].slice(0, 3).join('、')}`);
  lines.push('未確認の出来高・CVD・方向はUNKNOWNです。部分取得を0や完全取得として扱いません。',
    '今回のAPI証拠に対する検証です。売買条件・先物休止方針は維持します。');
  return lines.join('\n');
}
