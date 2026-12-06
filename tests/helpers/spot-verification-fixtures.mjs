// Independent, synthetic API fixtures. Do not import the production collector,
// summarizer, comparison function or verifier to manufacture expected values.
export const VERIFY_NOW = Date.UTC(2026, 11, 6, 5, 0, 20);
export const MINUTE = 60_000;
export const END = Date.UTC(2026, 11, 6, 5, 0, 0);
export const METRICS = ['buyBase', 'sellBase', 'buyQuote', 'sellQuote',
  'tradeCount', 'volumeBase', 'volumeQuote', 'deltaBase', 'deltaQuote'];
const PAIRS = [
  ['binance', 'BTCUSDT', 'USDT'],
  ['coinbase', 'BTC-USD', 'USD'],
  ['okx', 'BTC-USDT', 'USDT'],
  ['bybit', 'BTCUSDT', 'USDT'],
  ['kraken', 'XBTUSD', 'USD'],
];

function windowFixture(minutes, scale, zero = false) {
  const n = zero ? 0 : scale;
  const startMs = END - minutes * MINUTE;
  const totals = {
    buyBase: 2 * n * minutes, sellBase: n * minutes,
    buyQuote: 200 * n * minutes, sellQuote: 100 * n * minutes,
    volumeBase: 3 * n * minutes, volumeQuote: 300 * n * minutes,
    deltaBase: n * minutes, deltaQuote: 100 * n * minutes,
    tradeCount: zero ? 0 : 2 * minutes,
  };
  return {
    startMs, endMs: END, status: 'COMPLETE', complete: true, coverageRatio: 1,
    ...totals, direction: zero ? 'FLAT' : 'BUY',
    cvd: {
      originMs: startMs, base: n * minutes, quote: 100 * n * minutes,
      series: Array.from({ length: minutes }, (_, i) => ({
        endMs: startMs + (i + 1) * MINUTE,
        deltaBase: n, deltaQuote: 100 * n,
        cvdBase: (i + 1) * n, cvdQuote: (i + 1) * 100 * n,
        volumeBase: 3 * n, volumeQuote: 300 * n, tradeCount: zero ? 0 : 2,
      })),
    },
    observed: { ...totals }, reasonCodes: [],
  };
}

// Rebuild comparison after a deliberate availability mutation. This helper is
// test-owned arithmetic, and imports no producer or verifier implementation.
export function refreshComparison(report) {
  for (const name of ['m15', 'h1']) {
    const included = report.exchanges.filter(row => row.windows?.[name]?.complete === true);
    const excluded = PAIRS.map(([exchange]) => exchange).filter(exchange => !included.some(row => row.exchange === exchange));
    const counts = { BUY: 0, SELL: 0, FLAT: 0, UNKNOWN: 5 - included.length };
    const baseTotals = { buy: 0, sell: 0, volume: 0, delta: 0 };
    const quoteTotals = {};
    for (const row of included) {
      const window = row.windows[name];
      counts[window.direction] += 1;
      baseTotals.buy += window.buyBase;
      baseTotals.sell += window.sellBase;
      baseTotals.volume += window.volumeBase;
      baseTotals.delta += window.deltaBase;
      const quote = quoteTotals[row.quoteCurrency] ??= { buy: 0, sell: 0, volume: 0, delta: 0, exchanges: [] };
      quote.buy += window.buyQuote;
      quote.sell += window.sellQuote;
      quote.volume += window.volumeQuote;
      quote.delta += window.deltaQuote;
      quote.exchanges.push(row.exchange);
    }
    const largest = Math.max(counts.BUY, counts.SELL, counts.FLAT);
    const leaders = ['BUY', 'SELL', 'FLAT'].filter(side => counts[side] === largest);
    report.comparison[name] = {
      status: included.length === 5 ? 'COMPLETE' : included.length ? 'PARTIAL' : 'UNKNOWN',
      totalExchanges: 5, availableExchanges: included.length,
      includedExchanges: included.map(row => row.exchange), excludedExchanges: excluded,
      counts, dominantDirection: !included.length ? 'UNKNOWN' : leaders.length === 1 ? leaders[0] : 'MIXED',
      agreementRatio: included.length ? largest / included.length : null,
      unanimousAvailable: included.length ? largest === included.length : null,
      allFiveAligned: included.length === 5 ? counts.BUY === 5 || counts.SELL === 5 : null,
      baseTotals: included.length ? baseTotals : null,
      quoteTotals: included.length ? quoteTotals : null,
      aggregateCvdBase: included.length ? baseTotals.delta : null,
      reasonCodes: [], aggregateScope: 'complete_exchanges_only',
      quoteConversion: 'none_USD_and_USDT_kept_separate',
    };
  }
  report.status = report.comparison.h1.status === 'COMPLETE' ? 'COMPLETE'
    : report.exchanges.some(row => Object.values(row.windows ?? {}).some(window => window.observed !== null))
      ? 'PARTIAL' : 'UNAVAILABLE';
  report.external_market_filter.status = report.comparison.m15.availableExchanges || report.comparison.h1.availableExchanges
    ? 'OBSERVED' : 'UNKNOWN';
  return report;
}

export function completeSpotFixture({ zero = false } = {}) {
  const report = {
    ok: true, schemaVersion: 1, asset: 'BTC', marketType: 'SPOT',
    analysisOnly: true, appliedToTrading: false,
    generatedAtMs: VERIFY_NOW - 1_000, servedAtMs: VERIFY_NOW - 500,
    cacheAgeMs: 500, asOfMs: END, collectionDurationMs: 2_000,
    status: 'COMPLETE',
    methodology: {
      side: 'taker', windowBasis: 'completed_UTC_minutes', interval: '[startMs,endMs)',
      settlementDelayMs: 5_000, cvdOrigin: 'zero_at_each_window_start',
      cvdUnit: 'BTC_and_native_quote', quoteConversion: 'none',
      binanceRecordType: 'aggregate_trade', tradeCountMeaning: 'API_records_after_deduplication',
      volumeSource: 'executed_spot_trades', scope: 'selected_BTC_pair_at_each_of_five_exchanges',
      numericPrecision: 'IEEE754_double_analytics_not_accounting', maxPagesPerExchange: 100, budgetMs: 20_000,
    },
    external_market_filter: {
      status: 'OBSERVED', appliedToTrading: false, legacyGateStatus: 'UNKNOWN',
      reason: 'observation_only_existing_trading_criteria_unchanged',
    },
    exchanges: PAIRS.map(([exchange, market, quoteCurrency], index) => {
      const row = {
        exchange, market, quoteCurrency,
        source: exchange === 'bybit' ? 'websocket_collector' : 'rest',
        pages: exchange === 'bybit' ? 0 : 1, receivedAtMs: VERIFY_NOW - 2_000,
        firstTradeAtMs: zero ? null : END - 60 * MINUTE + 1_000,
        lastTradeAtMs: exchange === 'bybit' ? END + 5_000 : zero ? null : END - 1_000,
        duplicateRows: 0, invalidRows: 0, reasonCodes: [], error: null,
        windows: { m15: windowFixture(15, index + 1, zero), h1: windowFixture(60, index + 1, zero) },
      };
      if (exchange !== 'bybit') row.coverage = { startMs: END - 60 * MINUTE, endMs: END, proof: 'rest_cursor_traversal' };
      else row.collector = {
        schemaVersion: 1, connected: true, snapshotGeneratedAtMs: VERIFY_NOW - 2_000,
        snapshotAsOfMs: END, lastEventAtMs: END + 5_000, lastReceiptAtMs: VERIFY_NOW - 3_000, reasonCodes: [],
        buckets: Array.from({ length: 60 }, (_, i) => ({
          startMs: END - 60 * MINUTE + i * MINUTE, complete: true, reasonCodes: [],
          coverageStartMs: END - 60 * MINUTE, coverageEndMs: VERIFY_NOW - 3_000,
        })),
      };
      return row;
    }),
    comparison: {},
  };
  return refreshComparison(report);
}

export function markWindowUnknown(report, exchange, name, reason = 'PAGE_LIMIT', { unavailable = false } = {}) {
  const venue = report.exchanges.find(row => row.exchange === exchange);
  const window = venue.windows[name];
  window.status = unavailable ? 'UNAVAILABLE' : 'PARTIAL';
  window.complete = false;
  window.coverageRatio = unavailable ? 0 : 0.25;
  for (const metric of METRICS) window[metric] = null;
  window.direction = 'UNKNOWN';
  window.cvd = null;
  window.reasonCodes = [reason];
  if (unavailable) window.observed = null;
  venue.reasonCodes = [reason];
  return refreshComparison(report);
}

export function markVenueUnknown(report, exchange, reason = 'PAGE_LIMIT', options) {
  for (const name of ['m15', 'h1']) markWindowUnknown(report, exchange, name, reason, options);
  return report;
}
