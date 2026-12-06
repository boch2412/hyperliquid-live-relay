// Public BTC spot observations only. Nothing in this module decides a trade.
// All windows use the same completed UTC minute and [startMs, endMs) bounds.
export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const SPOT_EXCHANGES = Object.freeze({
  binance: { market: "BTCUSDT", quoteCurrency: "USDT", limit: 1000 },
  coinbase: { market: "BTC-USD", quoteCurrency: "USD", limit: 1000 },
  okx: { market: "BTC-USDT", quoteCurrency: "USDT", limit: 100 },
  bybit: { market: "BTCUSDT", quoteCurrency: "USDT", limit: 60 },
  kraken: { market: "XBTUSD", quoteCurrency: "USD", limit: 1000 },
});
const WINDOWS = { m15: 15 * MINUTE_MS, h1: HOUR_MS };
const FIELDS = ["buyBase", "sellBase", "buyQuote", "sellQuote", "tradeCount"];

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function finite(value) {
  if ((typeof value !== "number" && typeof value !== "string") || String(value).trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function tradeId(value) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  return typeof value === "string" && value.trim().length > 0 && value.length < 160 ? value : null;
}

export function normalizeSpotTrade(exchange, row, receivedAtMs = Date.now()) {
  let id, ts, price, size, side;
  if (exchange === "binance") {
    id = row?.a; ts = row?.T; price = row?.p; size = row?.q;
    side = row?.m === false ? "buy" : row?.m === true ? "sell" : null;
  } else if (exchange === "coinbase") {
    id = row?.trade_id; ts = typeof row?.time === "string" ? Date.parse(row.time) : null;
    price = row?.price; size = row?.size;
    // Coinbase reports the resting MAKER order: invert to aggressor/taker side.
    side = row?.side === "sell" ? "buy" : row?.side === "buy" ? "sell" : null;
  } else if (exchange === "okx") {
    if (row?.instId !== "BTC-USDT") return null;
    id = row?.tradeId; ts = row?.ts; price = row?.px; size = row?.sz; side = row?.side;
  } else if (exchange === "bybit") {
    if (row?.symbol !== "BTCUSDT") return null;
    id = row?.execId; ts = row?.time; price = row?.price; size = row?.size;
    side = row?.side === "Buy" ? "buy" : row?.side === "Sell" ? "sell" : null;
  } else if (exchange === "kraken" && Array.isArray(row)) {
    id = row[6]; const seconds = finite(row[2]); ts = seconds == null ? null : Math.floor(seconds * 1000);
    price = row[0]; size = row[1]; side = row[3] === "b" ? "buy" : row[3] === "s" ? "sell" : null;
  } else {
    return null;
  }
  id = tradeId(id); ts = finite(ts); price = finite(price); size = finite(size);
  if (id != null && exchange !== "bybit" && !/^\d+$/.test(id)) return null;
  if (id == null || ts == null || !Number.isSafeInteger(ts) || ts < 0 || ts > receivedAtMs + 1000 ||
      price == null || size == null || price <= 0 || size <= 0 || !Number.isFinite(price * size) ||
      (side !== "buy" && side !== "sell")) return null;
  return { id, ts, price, size, side };
}

function pageUrl(exchange, startMs, asOfMs, cursor) {
  if (exchange === "binance") {
    const query = new URLSearchParams({ symbol: "BTCUSDT", limit: "1000" });
    if (cursor == null) { query.set("startTime", String(startMs)); query.set("endTime", String(asOfMs - 1)); }
    else query.set("fromId", cursor);
    return `https://api.binance.com/api/v3/aggTrades?${query}`;
  }
  if (exchange === "coinbase") {
    const query = new URLSearchParams({ limit: "1000" });
    if (cursor != null) query.set("after", cursor);
    return `https://api.exchange.coinbase.com/products/BTC-USD/trades?${query}`;
  }
  if (exchange === "okx") {
    const query = new URLSearchParams({ instId: "BTC-USDT", type: "1", limit: "100" });
    if (cursor != null) query.set("after", cursor);
    return `https://www.okx.com/api/v5/market/history-trades?${query}`;
  }
  if (exchange === "bybit") return "https://api.bybit.com/v5/market/recent-trade?category=spot&symbol=BTCUSDT&limit=60";
  return `https://api.kraken.com/0/public/Trades?${new URLSearchParams({ pair: "XBTUSD", count: "1000", since: cursor ?? String(BigInt(startMs) * 1_000_000n) })}`;
}

function pageRows(exchange, data) {
  let rows;
  if (exchange === "binance" || exchange === "coinbase") rows = data;
  else if (exchange === "okx") {
    if (data?.code !== "0") throw failure("API_ERROR");
    rows = data.data;
  } else if (exchange === "bybit") {
    if (data?.retCode !== 0 || data?.result?.category !== "spot") throw failure("API_ERROR");
    rows = data.result.list;
  } else {
    if (!Array.isArray(data?.error) || data.error.length) throw failure("API_ERROR");
    if (typeof data?.result?.last !== "string" || !/^\d+$/.test(data.result.last)) throw failure("INVALID_CURSOR");
    const keys = Object.keys(data?.result ?? {}).filter(key => key !== "last");
    if (keys.length !== 1 || !["XXBTZUSD", "XBTUSD", "BTC/USD"].includes(keys[0])) throw failure("INVALID_SCHEMA");
    rows = data.result[keys[0]];
  }
  if (!Array.isArray(rows) || rows.length > SPOT_EXCHANGES[exchange].limit) throw failure("INVALID_SCHEMA");
  return rows;
}

function decimalId(value) {
  return typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : null;
}

// Coverage is proven by cursor traversal, never by stretching a fixed trade count.
export async function collectSpotVenue(exchange, { request, asOfMs, deadlineMs, maxPages = 100, now = Date.now }) {
  if (!SPOT_EXCHANGES[exchange]) throw failure("UNKNOWN_EXCHANGE");
  const startMs = asOfMs - HOUR_MS;
  const result = { exchange, source: "rest", trades: [], pages: 0, duplicates: 0, invalidRows: 0,
    coverageStartMs: null, coverageEndMs: null, receivedAtMs: null, reasonCodes: [], error: null };
  const seen = new Map();
  const cursors = new Set();
  let cursor = null;
  let done = false;
  const forward = exchange === "binance" || exchange === "kraken";
  try {
    for (let page = 0; page < maxPages; page += 1) {
      if (now() >= deadlineMs) throw failure("DEADLINE_EXCEEDED");
      const response = await request(pageUrl(exchange, startMs, asOfMs, cursor), { deadlineMs });
      result.pages += 1;
      result.receivedAtMs = response.receivedAtMs ?? now();
      const rows = pageRows(exchange, response.data);
      const trades = [];
      let newIds = 0;
      for (const row of rows) {
        const trade = normalizeSpotTrade(exchange, row, result.receivedAtMs);
        if (!trade) { result.invalidRows += 1; continue; }
        trades.push(trade);
        const previous = seen.get(trade.id);
        if (previous) {
          result.duplicates += 1;
          if (previous.ts !== trade.ts || previous.price !== trade.price || previous.size !== trade.size || previous.side !== trade.side) result.invalidRows += 1;
        } else {
          seen.set(trade.id, trade);
          newIds += 1;
          if (trade.ts >= startMs && trade.ts < asOfMs) result.trades.push(trade);
        }
      }
      if (result.invalidRows) throw failure("INVALID_TRADES");
      const earliest = trades.length ? Math.min(...trades.map(t => t.ts)) : null;
      const latest = trades.length ? Math.max(...trades.map(t => t.ts)) : null;
      // A short page is not evidence of exhaustion if the server ignored its
      // cursor and merely repeated earlier rows, or returned the wrong range.
      if (forward && latest != null && latest < startMs) throw failure("INVALID_RANGE");
      if (forward && cursor != null && rows.length > 0 && newIds === 0) throw failure("CURSOR_STALLED");
      if (exchange === "kraken" && cursor != null && rows.length > 0 &&
          BigInt(response.data.result.last) <= BigInt(cursor)) throw failure("CURSOR_STALLED");
      if (exchange === "bybit") {
        result.reasonCodes.push("RECENT_TRADES_ONLY", "CONTINUOUS_COLLECTOR_REQUIRED");
        done = true;
        break;
      }
      if (forward) {
        result.coverageStartMs = startMs;
        // The last millisecond of a full page may continue on the next page.
        result.coverageEndMs = Math.min(asOfMs, Math.max(result.coverageEndMs ?? startMs, latest ?? startMs));
        if (rows.length < SPOT_EXCHANGES[exchange].limit || (latest != null && latest >= asOfMs)) {
          result.coverageEndMs = asOfMs;
          done = true;
          break;
        }
      } else {
        if (!trades.length) throw failure("EMPTY_PAGE_UNPROVEN");
        result.coverageEndMs = asOfMs;
        result.coverageStartMs = Math.max(startMs, Math.min(result.coverageStartMs ?? asOfMs, earliest + 1));
        if (earliest < startMs) { result.coverageStartMs = startMs; done = true; break; }
      }
      let next;
      if (exchange === "binance") {
        const ids = trades.map(t => decimalId(t.id));
        if (ids.some(id => id == null)) throw failure("INVALID_CURSOR");
        next = String(ids.reduce((a, b) => a > b ? a : b) + 1n);
        if (cursor != null && BigInt(next) <= BigInt(cursor)) throw failure("CURSOR_STALLED");
      } else if (exchange === "coinbase") {
        next = response.headers?.["cb-after"];
      } else if (exchange === "okx") {
        const ids = trades.map(t => decimalId(t.id));
        if (ids.some(id => id == null)) throw failure("INVALID_CURSOR");
        next = String(ids.reduce((a, b) => a < b ? a : b));
        if (cursor != null && BigInt(next) >= BigInt(cursor)) throw failure("CURSOR_STALLED");
      } else {
        next = response.data.result.last;
        if (typeof next !== "string" || decimalId(next) == null) throw failure("INVALID_CURSOR");
        if (cursor != null && BigInt(next) <= BigInt(cursor)) throw failure("CURSOR_STALLED");
      }
      if (typeof next !== "string" || !next || next.length > 160) throw failure("MISSING_CURSOR");
      if (cursors.has(next) || next === cursor) throw failure("CURSOR_STALLED");
      cursors.add(next);
      cursor = next;
    }
    if (!done) result.reasonCodes.push("PAGE_LIMIT");
  } catch (error) {
    const code = typeof error?.code === "string" && /^[A-Z_]+$/.test(error.code) ? error.code : "FETCH_FAILED";
    result.error = { code, ...(Number.isInteger(error?.status) ? { status: error.status } : {}) };
    result.reasonCodes.push(code);
  }
  result.trades.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
  return result;
}

function zeroTotals() { return { buyBase: 0, sellBase: 0, buyQuote: 0, sellQuote: 0, tradeCount: 0 }; }
function addTotals(target, source) { for (const key of FIELDS) target[key] += source[key]; }
function withDelta(totals) {
  return { ...totals, volumeBase: totals.buyBase + totals.sellBase, volumeQuote: totals.buyQuote + totals.sellQuote,
    deltaBase: totals.buyBase - totals.sellBase, deltaQuote: totals.buyQuote - totals.sellQuote };
}
function direction(delta, volume) {
  // Floating arithmetic tolerance only, not a signal threshold.
  if (Math.abs(delta) <= Math.max(1, volume) * 1e-12) return "FLAT";
  return delta > 0 ? "BUY" : "SELL";
}

function makeWindow({ startMs, asOfMs, buckets, coveredMs, complete, reasonCodes, hasObservation }) {
  const totals = zeroTotals();
  const series = [];
  for (let start = startMs; start < asOfMs; start += MINUTE_MS) {
    const bin = buckets.get(start) ?? zeroTotals();
    addTotals(totals, bin);
    const delta = withDelta(bin);
    series.push({ endMs: start + MINUTE_MS, deltaBase: delta.deltaBase, deltaQuote: delta.deltaQuote,
      cvdBase: totals.buyBase - totals.sellBase, cvdQuote: totals.buyQuote - totals.sellQuote,
      volumeBase: delta.volumeBase, volumeQuote: delta.volumeQuote, tradeCount: bin.tradeCount });
  }
  const observed = withDelta(totals);
  if (Object.values(observed).some(value => !Number.isFinite(value))) {
    complete = false; coveredMs = 0; hasObservation = false; reasonCodes = [...reasonCodes, "NUMERIC_OVERFLOW"];
  }
  const nullMetrics = Object.fromEntries(Object.keys(observed).map(key => [key, null]));
  return { startMs, endMs: asOfMs, status: complete ? "COMPLETE" : hasObservation ? "PARTIAL" : "UNAVAILABLE",
    complete, coverageRatio: Math.min(1, Math.max(0, coveredMs / (asOfMs - startMs))),
    ...(complete ? observed : nullMetrics),
    direction: complete ? direction(observed.deltaBase, observed.volumeBase) : "UNKNOWN",
    cvd: complete ? { originMs: startMs, base: observed.deltaBase, quote: observed.deltaQuote, series } : null,
    observed: hasObservation ? observed : null,
    reasonCodes: complete ? [] : [...new Set(reasonCodes.length ? reasonCodes : ["INCOMPLETE_WINDOW"])] };
}

export function summarizeRestVenue(result, asOfMs, generatedAtMs) {
  const buckets = new Map();
  for (const trade of result.trades) {
    const minute = Math.floor(trade.ts / MINUTE_MS) * MINUTE_MS;
    const bucket = buckets.get(minute) ?? zeroTotals();
    bucket[trade.side === "buy" ? "buyBase" : "sellBase"] += trade.size;
    bucket[trade.side === "buy" ? "buyQuote" : "sellQuote"] += trade.price * trade.size;
    bucket.tradeCount += 1;
    buckets.set(minute, bucket);
  }
  const stale = result.receivedAtMs == null || generatedAtMs - result.receivedAtMs > 45_000;
  const windows = {};
  for (const [key, duration] of Object.entries(WINDOWS)) {
    const startMs = asOfMs - duration;
    const coveredMs = result.invalidRows || stale ? 0 : Math.max(0,
      Math.min(asOfMs, result.coverageEndMs ?? startMs) - Math.max(startMs, result.coverageStartMs ?? asOfMs));
    windows[key] = makeWindow({ startMs, asOfMs, buckets, coveredMs,
      complete: coveredMs >= duration && result.invalidRows === 0 && !stale,
      reasonCodes: [...result.reasonCodes, ...(stale ? ["STALE_OR_MISSING_RESPONSE"] : [])],
      hasObservation: result.receivedAtMs != null && (result.trades.length > 0 || result.coverageEndMs === asOfMs) });
  }
  return { exchange: result.exchange, market: SPOT_EXCHANGES[result.exchange].market,
    quoteCurrency: SPOT_EXCHANGES[result.exchange].quoteCurrency, source: result.source,
    pages: result.pages, receivedAtMs: result.receivedAtMs,
    firstTradeAtMs: result.trades[0]?.ts ?? null, lastTradeAtMs: result.trades.at(-1)?.ts ?? null,
    duplicateRows: result.duplicates, invalidRows: result.invalidRows,
    coverage: { startMs: result.coverageStartMs, endMs: result.coverageEndMs,
      proof: result.exchange === "bybit" ? "recent_trades_only" : "rest_cursor_traversal" },
    ...(result.collectorReadError ? { collectorReadError: result.collectorReadError } : {}),
    reasonCodes: [...new Set(result.reasonCodes)], error: result.error, windows };
}

export function summarizeBybitSnapshot(snapshot, asOfMs, generatedAtMs) {
  if (snapshot?.schemaVersion !== 1 || snapshot.exchange !== "bybit" || snapshot.market !== "BTCUSDT" ||
      snapshot.quoteCurrency !== "USDT" || !Array.isArray(snapshot.buckets) || snapshot.buckets.length > 100 ||
      !Number.isSafeInteger(snapshot.generatedAtMs) || !Number.isSafeInteger(snapshot.asOfMs) ||
      snapshot.generatedAtMs > generatedAtMs + 1000 || snapshot.asOfMs > snapshot.generatedAtMs ||
      snapshot.asOfMs % MINUTE_MS !== 0 || typeof snapshot.connected !== "boolean") throw failure("INVALID_STORED_SNAPSHOT");
  const buckets = new Map();
  for (const bin of snapshot.buckets) {
    if (!Number.isSafeInteger(bin?.startMs) || bin.startMs % MINUTE_MS !== 0 || buckets.has(bin.startMs) ||
        FIELDS.some(key => typeof bin[key] !== "number" || !Number.isFinite(bin[key]) || bin[key] < 0) ||
        !Number.isSafeInteger(bin.tradeCount) || typeof bin.complete !== "boolean") throw failure("INVALID_STORED_SNAPSHOT");
    buckets.set(bin.startMs, bin);
  }
  const stale = generatedAtMs - snapshot.generatedAtMs > 45_000 || !snapshot.connected;
  const reasons = [...(Array.isArray(snapshot.reasonCodes) ? snapshot.reasonCodes.filter(x => typeof x === "string" && /^[A-Z_]+$/.test(x)) : []),
    ...(stale ? ["STALE_OR_DISCONNECTED_COLLECTOR"] : []), ...(snapshot.asOfMs < asOfMs ? ["COLLECTOR_WINDOW_BEHIND"] : [])];
  const windows = {};
  for (const [key, duration] of Object.entries(WINDOWS)) {
    let coveredMs = 0;
    for (let start = asOfMs - duration; start < asOfMs; start += MINUTE_MS) {
      if (!stale && start + MINUTE_MS <= snapshot.asOfMs && buckets.get(start)?.complete === true) coveredMs += MINUTE_MS;
    }
    windows[key] = makeWindow({ startMs: asOfMs - duration, asOfMs, buckets, coveredMs,
      complete: coveredMs === duration, reasonCodes: reasons, hasObservation: buckets.size > 0 });
  }
  return { exchange: "bybit", market: "BTCUSDT", quoteCurrency: "USDT", source: "websocket_collector",
    pages: 0, receivedAtMs: snapshot.generatedAtMs, lastTradeAtMs: snapshot.lastEventAtMs ?? null,
    collector: { schemaVersion: 1, connected: snapshot.connected,
      snapshotGeneratedAtMs: snapshot.generatedAtMs, snapshotAsOfMs: snapshot.asOfMs,
      lastEventAtMs: snapshot.lastEventAtMs ?? null, lastReceiptAtMs: snapshot.lastReceiptAtMs ?? null,
      buckets: snapshot.buckets.map(bin => ({ startMs: bin.startMs, complete: bin.complete,
        coverageStartMs: bin.coverageStartMs ?? null, coverageEndMs: bin.coverageEndMs ?? null,
        reasonCodes: Array.isArray(bin.reasonCodes)
          ? bin.reasonCodes.filter(reason => typeof reason === "string" && /^[A-Z_]{1,64}$/.test(reason)) : null })),
      reasonCodes: reasons },
    reasonCodes: reasons, error: null, windows };
}

export function compareSpotVenues(exchanges, window) {
  const available = exchanges.filter(exchange => exchange.windows[window].complete);
  const counts = { BUY: 0, SELL: 0, FLAT: 0, UNKNOWN: 5 - available.length };
  const base = { buy: 0, sell: 0, volume: 0, delta: 0 };
  const quoteTotals = {};
  for (const exchange of available) {
    const row = exchange.windows[window];
    counts[row.direction] += 1;
    base.buy += row.buyBase; base.sell += row.sellBase; base.volume += row.volumeBase; base.delta += row.deltaBase;
    const quote = quoteTotals[exchange.quoteCurrency] ?? { buy: 0, sell: 0, volume: 0, delta: 0, exchanges: [] };
    quote.buy += row.buyQuote; quote.sell += row.sellQuote; quote.volume += row.volumeQuote; quote.delta += row.deltaQuote;
    quote.exchanges.push(exchange.exchange); quoteTotals[exchange.quoteCurrency] = quote;
  }
  const maxCount = Math.max(counts.BUY, counts.SELL, counts.FLAT);
  const leaders = ["BUY", "SELL", "FLAT"].filter(key => counts[key] === maxCount);
  const numericOverflow = Object.values(base).some(value => !Number.isFinite(value)) ||
    Object.values(quoteTotals).some(quote => [quote.buy, quote.sell, quote.volume, quote.delta].some(value => !Number.isFinite(value)));
  if (numericOverflow) return {
    status: "UNKNOWN", totalExchanges: 5, availableExchanges: available.length,
    includedExchanges: available.map(x => x.exchange),
    excludedExchanges: exchanges.filter(x => !x.windows[window].complete).map(x => x.exchange), counts,
    dominantDirection: "UNKNOWN", agreementRatio: null, unanimousAvailable: null, allFiveAligned: null,
    baseTotals: null, quoteTotals: null, aggregateCvdBase: null, reasonCodes: ["NUMERIC_OVERFLOW"],
    aggregateScope: "complete_exchanges_only", quoteConversion: "none_USD_and_USDT_kept_separate",
  };
  return { status: available.length === 5 ? "COMPLETE" : available.length ? "PARTIAL" : "UNKNOWN",
    totalExchanges: 5, availableExchanges: available.length, includedExchanges: available.map(x => x.exchange),
    excludedExchanges: exchanges.filter(x => !x.windows[window].complete).map(x => x.exchange), counts,
    dominantDirection: !available.length ? "UNKNOWN" : leaders.length === 1 ? leaders[0] : "MIXED",
    agreementRatio: available.length ? maxCount / available.length : null,
    unanimousAvailable: available.length ? maxCount === available.length : null,
    allFiveAligned: available.length === 5 ? counts.BUY === 5 || counts.SELL === 5 : null,
    baseTotals: available.length ? base : null, quoteTotals: available.length ? quoteTotals : null,
    aggregateCvdBase: available.length ? base.delta : null, reasonCodes: [],
    aggregateScope: "complete_exchanges_only", quoteConversion: "none_USD_and_USDT_kept_separate" };
}

function boundedInt(value, fallback, min, max) {
  const number = finite(value);
  return number == null ? fallback : Math.max(min, Math.min(max, Math.floor(number)));
}

export function createSpotService({ request, now = Date.now, readBybitHistory = async () => null,
  budgetMs = 20_000, maxPages = 100 } = {}) {
  if (typeof request !== "function") throw new TypeError("request is required");
  budgetMs = boundedInt(budgetMs, 20_000, 100, 120_000);
  maxPages = boundedInt(maxPages, 100, 1, 300);
  return {
    async report() {
      const startedAtMs = now();
      const asOfMs = Math.floor((startedAtMs - 5000) / MINUTE_MS) * MINUTE_MS;
      const deadlineMs = startedAtMs + budgetMs;
      const bybitTask = (async () => {
        let storedError = null;
        let collectorReadError = null;
        try {
          const snapshot = await readBybitHistory({ request, deadlineMs: Math.min(deadlineMs, startedAtMs + 2000) });
          if (snapshot) return { stored: snapshot };
        } catch (error) {
          storedError = "COLLECTOR_STORAGE_UNAVAILABLE";
          const diagnostic = error?.diagnostic;
          // Only the storage reader's allowlisted code/status may cross this boundary.
          const allowed = new Set(["TIMEOUT", "DEADLINE_EXCEEDED", "HTTP_ERROR", "RATE_LIMITED",
            "FETCH_FAILED", "NETWORK_ERROR", "INVALID_JSON", "BYBIT_STORAGE_RESPONSE_INVALID",
            "BYBIT_SNAPSHOT_SCHEMA_INVALID", "STORAGE_READ_FAILED"]);
          collectorReadError = { code: allowed.has(diagnostic?.code) ? diagnostic.code : "STORAGE_READ_FAILED",
            ...(Number.isInteger(diagnostic?.status) && diagnostic.status >= 100 && diagnostic.status <= 599
              ? { status: diagnostic.status } : {}) };
        }
        const rest = await collectSpotVenue("bybit", { request, asOfMs, deadlineMs, maxPages, now });
        if (storedError) rest.reasonCodes.push(storedError);
        if (collectorReadError) rest.collectorReadError = collectorReadError;
        return { rest };
      })();
      const tasks = Object.keys(SPOT_EXCHANGES).map(async exchange => {
        if (exchange === "bybit") return { exchange, ...await bybitTask };
        return { exchange, rest: await collectSpotVenue(exchange, { request, asOfMs, deadlineMs, maxPages, now }) };
      });
      const collected = await Promise.allSettled(tasks);
      const generatedAtMs = now();
      const exchanges = collected.map((result, index) => {
        const exchange = Object.keys(SPOT_EXCHANGES)[index];
        try {
          if (result.status !== "fulfilled") throw failure("FETCH_FAILED");
          return result.value.stored ? summarizeBybitSnapshot(result.value.stored, asOfMs, generatedAtMs)
            : summarizeRestVenue(result.value.rest, asOfMs, generatedAtMs);
        } catch {
          return summarizeRestVenue({ exchange, source: exchange === "bybit" ? "websocket_collector" : "rest",
            trades: [], pages: 0, duplicates: 0, invalidRows: 0, receivedAtMs: null, coverageStartMs: null, coverageEndMs: null,
            reasonCodes: [exchange === "bybit" ? "INVALID_STORED_SNAPSHOT" : "FETCH_FAILED"],
            error: { code: exchange === "bybit" ? "INVALID_STORED_SNAPSHOT" : "FETCH_FAILED" } }, asOfMs, generatedAtMs);
        }
      });
      const comparison = Object.fromEntries(Object.keys(WINDOWS).map(key => [key, compareSpotVenues(exchanges, key)]));
      const observed = exchanges.some(x => Object.values(x.windows).some(w => w.observed != null));
      return { ok: true, schemaVersion: 1, asset: "BTC", marketType: "SPOT", analysisOnly: true, appliedToTrading: false,
        generatedAtMs, asOfMs, collectionDurationMs: generatedAtMs - startedAtMs,
        status: comparison.h1.status === "COMPLETE" ? "COMPLETE" : observed ? "PARTIAL" : "UNAVAILABLE",
        methodology: { side: "taker", windowBasis: "completed_UTC_minutes", interval: "[startMs,endMs)",
          settlementDelayMs: 5000, cvdOrigin: "zero_at_each_window_start", cvdUnit: "BTC_and_native_quote",
          quoteConversion: "none", binanceRecordType: "aggregate_trade", tradeCountMeaning: "API_records_after_deduplication",
          volumeSource: "executed_spot_trades", scope: "selected_BTC_pair_at_each_of_five_exchanges",
          numericPrecision: "IEEE754_double_analytics_not_accounting", maxPagesPerExchange: maxPages, budgetMs },
        external_market_filter: { status: comparison.m15.availableExchanges || comparison.h1.availableExchanges ? "OBSERVED" : "UNKNOWN",
          appliedToTrading: false, legacyGateStatus: "UNKNOWN", reason: "observation_only_existing_trading_criteria_unchanged" },
        exchanges, comparison };
    },
  };
}
