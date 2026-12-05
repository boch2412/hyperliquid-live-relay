import test from "node:test";
import assert from "node:assert/strict";
import { createSpotService, collectSpotVenue, normalizeSpotTrade, summarizeRestVenue,
  summarizeBybitSnapshot, compareSpotVenues, SPOT_EXCHANGES, MINUTE_MS, HOUR_MS } from "../lib/spot-flow.js";

const NOW = Date.UTC(2026, 11, 5, 0, 2, 10);
const END = Math.floor((NOW - 5000) / MINUTE_MS) * MINUTE_MS;
const START = END - HOUR_MS;
const at = END - 1000;
const normalized = (id, ts = at, side = "buy", price = 100, size = 2) => ({ id: String(id), ts, side, price, size });
const raw = (exchange, id, ts = at, side = "buy", price = 100, size = 2) => ({
  binance: { a: id, T: ts, m: side === "sell", p: String(price), q: String(size) },
  coinbase: { trade_id: id, time: new Date(ts).toISOString(), side: side === "buy" ? "sell" : "buy", price: String(price), size: String(size) },
  okx: { tradeId: String(id), instId: "BTC-USDT", ts: String(ts), side, px: String(price), sz: String(size) },
  bybit: { execId: String(id), symbol: "BTCUSDT", time: String(ts), side: side === "buy" ? "Buy" : "Sell", price: String(price), size: String(size) },
  kraken: [String(price), String(size), ts / 1000, side === "buy" ? "b" : "s", "m", "", id],
})[exchange];
const envelope = (exchange, rows, more = {}) => ({ data: {
  binance: rows, coinbase: rows, okx: { code: "0", data: rows },
  bybit: { retCode: 0, result: { category: "spot", list: rows } },
  kraken: { error: [], result: { XXBTZUSD: rows, last: more.cursor ?? "1796448120000000001" } },
}[exchange], headers: more.headers ?? {}, receivedAtMs: NOW });
const opts = request => ({ request, now: () => NOW, asOfMs: END, deadlineMs: NOW + 20_000 });
const rest = (exchange, trades = [], extra = {}) => ({ exchange, source: "rest", trades, pages: 1, duplicates: 0,
  invalidRows: 0, coverageStartMs: START, coverageEndMs: END, receivedAtMs: NOW, reasonCodes: [], error: null, ...extra });
function snapshot(extra = {}) {
  return { schemaVersion: 1, exchange: "bybit", market: "BTCUSDT", quoteCurrency: "USDT",
    generatedAtMs: NOW, asOfMs: END, lastEventAtMs: at, connected: true, reasonCodes: [],
    buckets: Array.from({ length: 60 }, (_, i) => ({ startMs: START + i * MINUTE_MS,
      buyBase: 1, sellBase: 0, buyQuote: 100, sellQuote: 0, tradeCount: 1, complete: true })), ...extra };
}

test("all five exchange schemas normalize to taker buy/sell, including Coinbase inversion", () => {
  for (const exchange of Object.keys(SPOT_EXCHANGES)) {
    for (const side of ["buy", "sell"]) {
      assert.deepEqual(normalizeSpotTrade(exchange, raw(exchange, 7, at, side), NOW), normalized(7, at, side));
    }
  }
});

test("malformed fields, prices, side, future timestamps, wrong markets and unsafe IDs are rejected", () => {
  const row = raw("binance", 1);
  for (const mutation of [{ p: null }, { q: "" }, { p: "NaN" }, { p: "Infinity" }, { p: "0" }, { q: "-1" },
    { m: null }, { m: "false" }, { T: NOW + 1001 }, { T: null }, { T: "" }, { a: Number.MAX_SAFE_INTEGER + 1 }, { a: " " }]) {
    assert.equal(normalizeSpotTrade("binance", { ...row, ...mutation }, NOW), null);
  }
  assert.equal(normalizeSpotTrade("coinbase", { ...raw("coinbase", 1), side: "unknown" }, NOW), null);
  assert.equal(normalizeSpotTrade("okx", { ...raw("okx", 1), instId: "BTC-USDT-SWAP" }, NOW), null);
  assert.equal(normalizeSpotTrade("bybit", { ...raw("bybit", 1), symbol: "ETHUSDT" }, NOW), null);
  assert.equal(normalizeSpotTrade("kraken", ["100", "1", at / 1000, "unknown", "m", "", 1], NOW), null);
});

test("window delta, money amounts, volume and minute CVD use explicit window origins", () => {
  const result = summarizeRestVenue(rest("binance", [normalized(1, START, "buy", 100, 2),
    normalized(2, END - 5 * MINUTE_MS, "sell", 110, 1)]), END, NOW);
  const h = result.windows.h1;
  assert.equal(h.status, "COMPLETE");
  assert.equal(h.buyQuote, 200); assert.equal(h.sellQuote, 110);
  assert.equal(h.volumeBase, 3); assert.equal(h.volumeQuote, 310);
  assert.equal(h.deltaBase, 1); assert.equal(h.deltaQuote, 90);
  assert.equal(h.cvd.originMs, START); assert.equal(h.cvd.series.length, 60);
  assert.equal(h.cvd.series[0].cvdBase, 2);
  assert.equal(h.cvd.series.at(-1).cvdBase, h.deltaBase);
  assert.equal(result.windows.m15.deltaBase, -1);
  assert.equal(result.windows.m15.cvd.originMs, END - 15 * MINUTE_MS);
  assert.equal(result.windows.m15.direction, "SELL");
});

test("fixed half-open boundaries include start and exclude end and older trades", async () => {
  const rows = [raw("binance", 1, START - 1), raw("binance", 2, START),
    raw("binance", 3, END - 15 * MINUTE_MS), raw("binance", 4, END), raw("binance", 5, END + 1)];
  const collected = await collectSpotVenue("binance", opts(async () => envelope("binance", rows)));
  assert.deepEqual(collected.trades.map(x => x.id), ["2", "3"]);
  const summary = summarizeRestVenue(collected, END, NOW);
  assert.equal(summary.windows.h1.tradeCount, 2);
  assert.equal(summary.windows.m15.tradeCount, 1);
});

test("Binance advances by aggregate ID across 1000 trades in the same millisecond", async () => {
  const urls = [];
  const first = Array.from({ length: 1000 }, (_, i) => raw("binance", i, START + 1000));
  const collected = await collectSpotVenue("binance", opts(async url => {
    urls.push(new URL(url));
    return envelope("binance", urls.length === 1 ? first : [raw("binance", 1000, START + 1000)]);
  }));
  assert.equal(urls.length, 2);
  assert.equal(urls[0].searchParams.get("startTime"), String(START));
  assert.equal(urls[0].searchParams.get("endTime"), String(END - 1));
  assert.equal(urls[1].searchParams.get("fromId"), "1000");
  assert.equal(urls[1].searchParams.has("startTime"), false);
  assert.equal(collected.trades.length, 1001);
  assert.equal(summarizeRestVenue(collected, END, NOW).windows.h1.volumeBase, 2002);
});

test("page overlaps deduplicate trade IDs without collapsing same-time trades", async () => {
  let calls = 0;
  const result = await collectSpotVenue("coinbase", opts(async () => {
    calls += 1;
    return envelope("coinbase", calls === 1 ? [raw("coinbase", 3), raw("coinbase", 2)]
      : [raw("coinbase", 2), raw("coinbase", 1, START - 1)], { headers: { "cb-after": calls === 1 ? "2" : "1" } });
  }));
  assert.equal(result.duplicates, 1);
  assert.equal(result.trades.length, 2);
  assert.equal(summarizeRestVenue(result, END, NOW).windows.h1.tradeCount, 2);
});

test("Coinbase uses CB-AFTER and OKX uses after with spot trade ID paging", async () => {
  for (const exchange of ["coinbase", "okx"]) {
    const urls = [];
    const result = await collectSpotVenue(exchange, opts(async url => {
      urls.push(new URL(url));
      return envelope(exchange, [raw(exchange, urls.length === 1 ? 10 : 1, urls.length === 1 ? at : START - 1)],
        { headers: { "cb-after": "cursor-opaque" } });
    }));
    assert.equal(urls[1].searchParams.get("after"), exchange === "coinbase" ? "cursor-opaque" : "10");
    assert.equal(result.coverageStartMs, START);
    assert.equal(summarizeRestVenue(result, END, NOW).windows.h1.complete, true);
  }
});

test("Kraken preserves nanosecond cursor as a string without Number precision loss", async () => {
  const cursor = "1796448120000123456";
  const urls = [];
  const result = await collectSpotVenue("kraken", opts(async url => {
    urls.push(new URL(url));
    return envelope("kraken", urls.length === 1 ? Array.from({ length: 1000 }, (_, i) => raw("kraken", i, START + 1000))
      : [raw("kraken", 1000)], { cursor });
  }));
  assert.equal(urls[0].searchParams.get("since"), String(BigInt(START) * 1_000_000n));
  assert.equal(urls[1].searchParams.get("since"), cursor);
  assert.equal(result.trades.length, 1001);
});

test("latest Bybit 60 trades are only a sample, never a complete 15m or 1h window", async () => {
  const result = await collectSpotVenue("bybit", opts(async () => envelope("bybit",
    Array.from({ length: 60 }, (_, i) => raw("bybit", i, at - i)))));
  const summary = summarizeRestVenue(result, END, NOW);
  for (const w of Object.values(summary.windows)) {
    assert.equal(w.status, "PARTIAL"); assert.equal(w.volumeBase, null);
    assert.equal(w.deltaQuote, null); assert.equal(w.cvd, null); assert.equal(w.direction, "UNKNOWN");
    assert.equal(w.observed.tradeCount, 60);
  }
  assert.ok(summary.reasonCodes.includes("CONTINUOUS_COLLECTOR_REQUIRED"));
});

test("page budget truncation retains observed values and marks coverage incomplete", async () => {
  const result = await collectSpotVenue("binance", { ...opts(async () => envelope("binance",
    Array.from({ length: 1000 }, (_, i) => raw("binance", i, START + 1000)))), maxPages: 1 });
  assert.ok(result.reasonCodes.includes("PAGE_LIMIT"));
  const w = summarizeRestVenue(result, END, NOW).windows.h1;
  assert.equal(w.complete, false); assert.equal(w.deltaBase, null); assert.equal(w.observed.deltaBase, 2000);
  assert.ok(w.coverageRatio < 1);
});

test("partial history can prove 15m while 1h remains unknown after a later fetch failure", async () => {
  let calls = 0;
  const result = await collectSpotVenue("coinbase", opts(async () => {
    if (++calls === 2) throw Object.assign(new Error("private upstream body"), { code: "TIMEOUT" });
    return envelope("coinbase", [raw("coinbase", 2), raw("coinbase", 1, END - 20 * MINUTE_MS)], { headers: { "cb-after": "1" } });
  }));
  const summary = summarizeRestVenue(result, END, NOW);
  assert.equal(summary.windows.m15.complete, true);
  assert.equal(summary.windows.h1.complete, false);
  assert.equal(summary.error.code, "TIMEOUT");
  assert.ok(!JSON.stringify(summary).includes("private upstream"));
});

test("missing/stalled pagination terminates without producing full-window evidence", async () => {
  for (const header of [undefined, "same-cursor"]) {
    let calls = 0;
    const result = await collectSpotVenue("coinbase", opts(async () => {
      calls += 1;
      return envelope("coinbase", [raw("coinbase", 1)], { headers: header ? { "cb-after": header } : {} });
    }));
    assert.ok(calls <= 2);
    assert.equal(result.error.code, header ? "CURSOR_STALLED" : "MISSING_CURSOR");
    assert.equal(summarizeRestVenue(result, END, NOW).windows.m15.complete, false);
  }
});

test("a successful bounded empty history is true zero, while failed/malformed data are null", async () => {
  const zero = summarizeRestVenue(await collectSpotVenue("binance", opts(async () => envelope("binance", []))), END, NOW);
  assert.equal(zero.windows.h1.complete, true); assert.equal(zero.windows.h1.volumeBase, 0);
  assert.equal(zero.windows.h1.direction, "FLAT");
  for (const response of [{ data: {} }, { data: null }, envelope("binance", [{ ...raw("binance", 1), m: null }])]) {
    const failed = summarizeRestVenue(await collectSpotVenue("binance", opts(async () => response)), END, NOW);
    assert.equal(failed.windows.h1.deltaBase, null); assert.equal(failed.windows.h1.direction, "UNKNOWN");
  }
});

test("conflicting duplicate trade IDs invalidate completeness", async () => {
  const result = await collectSpotVenue("binance", opts(async () => envelope("binance", [raw("binance", 1), raw("binance", 1, at, "sell")])));
  assert.equal(result.invalidRows, 1);
  assert.equal(summarizeRestVenue(result, END, NOW).windows.m15.complete, false);
});

test("Bybit collector 15m/1h warmup, gaps and stale snapshots are independently qualified", () => {
  const full = summarizeBybitSnapshot(snapshot(), END, NOW);
  assert.equal(full.windows.h1.complete, true); assert.equal(full.windows.h1.cvd.base, 60);
  const warming = snapshot(); warming.buckets[0].complete = false;
  const partial = summarizeBybitSnapshot(warming, END, NOW);
  assert.equal(partial.windows.m15.complete, true); assert.equal(partial.windows.h1.complete, false);
  for (const [extra, generatedAtMs] of [[{ connected: false }, NOW], [{}, NOW + 46_000]]) {
    const stale = summarizeBybitSnapshot(snapshot(extra), END, generatedAtMs);
    assert.equal(stale.windows.m15.direction, "UNKNOWN");
  }
});

test("invalid Bybit stored schema is rejected, and a gap never becomes a synthetic zero", () => {
  for (const value of [null, {}, snapshot({ market: "BTCUSDT-PERP" }), snapshot({ generatedAtMs: NOW + 2000 })]) {
    assert.throws(() => summarizeBybitSnapshot(value, END, NOW), /INVALID_STORED_SNAPSHOT/);
  }
  const missing = snapshot({ buckets: [] });
  const report = summarizeBybitSnapshot(missing, END, NOW);
  assert.equal(report.windows.m15.volumeBase, null);
  assert.equal(report.windows.m15.direction, "UNKNOWN");
});

test("cross-exchange comparison keeps USD/USDT separate and excludes missing/partial venues", () => {
  const rows = Object.keys(SPOT_EXCHANGES).map(exchange => summarizeRestVenue(rest(exchange, [normalized(1)]), END, NOW));
  const all = compareSpotVenues(rows, "h1");
  assert.equal(all.allFiveAligned, true); assert.equal(all.agreementRatio, 1); assert.equal(all.baseTotals.delta, 10);
  assert.equal(all.quoteTotals.USD.delta, 400); assert.equal(all.quoteTotals.USDT.delta, 600);
  rows[3] = summarizeRestVenue(rest("bybit", [], { receivedAtMs: null, coverageStartMs: null, coverageEndMs: null }), END, NOW);
  const four = compareSpotVenues(rows, "h1");
  assert.equal(four.availableExchanges, 4); assert.equal(four.counts.UNKNOWN, 1);
  assert.equal(four.agreementRatio, 1); assert.equal(four.allFiveAligned, null);
  assert.equal(four.status, "PARTIAL"); assert.deepEqual(four.excludedExchanges, ["bybit"]);
});

test("direction conflict and quiet complete windows remain distinct from missing evidence", () => {
  const rows = Object.keys(SPOT_EXCHANGES).map((exchange, i) => summarizeRestVenue(rest(exchange,
    i === 4 ? [] : [normalized(1, at, i < 2 ? "buy" : "sell")]), END, NOW));
  const out = compareSpotVenues(rows, "h1");
  assert.equal(out.dominantDirection, "MIXED"); assert.equal(out.allFiveAligned, false);
  assert.deepEqual(out.counts, { BUY: 2, SELL: 2, FLAT: 1, UNKNOWN: 0 });
});

test("all five network failures return a usable unavailable report with no false zero or signal", async () => {
  const service = createSpotService({ now: () => NOW, request: async () => { throw Object.assign(new Error("failed"), { code: "NETWORK_ERROR" }); } });
  const report = await service.report();
  assert.equal(report.ok, true); assert.equal(report.status, "UNAVAILABLE"); assert.equal(report.exchanges.length, 5);
  assert.equal(report.appliedToTrading, false); assert.equal(report.external_market_filter.status, "UNKNOWN");
  assert.equal(report.comparison.h1.baseTotals, null); assert.equal(report.comparison.h1.agreementRatio, null);
  assert.equal(report.comparison.h1.allFiveAligned, null);
  assert.ok(report.exchanges.every(e => e.windows.h1.volumeBase === null));
});

test("healthy venues survive one failed venue and service uses one common cutoff", async () => {
  const request = async url => {
    const host = new URL(url).hostname;
    const exchange = Object.keys(SPOT_EXCHANGES).find(x => host.includes(x));
    if (exchange === "okx") throw Object.assign(new Error("unavailable"), { code: "HTTP_ERROR", status: 503 });
    return envelope(exchange, [raw(exchange, 2), raw(exchange, 1, START - 1)]);
  };
  const report = await createSpotService({ now: () => NOW, request, readBybitHistory: async () => snapshot() }).report();
  assert.equal(report.comparison.m15.availableExchanges, 4);
  assert.equal(report.comparison.h1.allFiveAligned, null);
  assert.ok(report.exchanges.every(e => Object.values(e.windows).every(w => w.endMs === END)));
  assert.equal(report.exchanges.find(x => x.exchange === "okx").error.status, 503);
});

test("collector storage failure falls back to explicit recent-trade sample without destroying other venues", async () => {
  const request = async url => {
    const exchange = Object.keys(SPOT_EXCHANGES).find(x => new URL(url).hostname.includes(x));
    return envelope(exchange, [raw(exchange, 2), raw(exchange, 1, START - 1)]);
  };
  const report = await createSpotService({ now: () => NOW, request,
    readBybitHistory: async () => { throw new Error("secret store URL"); } }).report();
  const bybit = report.exchanges.find(x => x.exchange === "bybit");
  assert.ok(bybit.reasonCodes.includes("COLLECTOR_STORAGE_UNAVAILABLE"));
  assert.equal(bybit.windows.h1.volumeBase, null);
  assert.equal(report.comparison.h1.availableExchanges, 4);
  assert.ok(!JSON.stringify(report).includes("secret"));
});

test("service caps environment budgets and stale REST responses cannot enter comparisons", async () => {
  const report = await createSpotService({ now: () => NOW, request: async () => { throw new Error(); },
    maxPages: "999999", budgetMs: "999999999" }).report();
  assert.equal(report.methodology.maxPagesPerExchange, 300); assert.equal(report.methodology.budgetMs, 120_000);
  const stale = summarizeRestVenue(rest("binance", [normalized(1)], { receivedAtMs: NOW - 45_001 }), END, NOW);
  assert.equal(stale.windows.h1.complete, false); assert.equal(stale.windows.h1.direction, "UNKNOWN");
});
