import test from "node:test";
import assert from "node:assert/strict";
import {
  MINUTE_MS, HOUR_MS, SPOT_EXCHANGES, normalizeSpotTrade,
  collectSpotVenue, summarizeRestVenue, compareSpotVenues,
} from "../lib/spot-flow.js";

const AS_OF = Date.UTC(2026, 11, 5, 12);
const RECEIVED = AS_OF + 10_000;

function rawTrade(exchange, id, ts = AS_OF - MINUTE_MS) {
  if (exchange === "binance") return { a: id, T: ts, p: "100", q: "1", m: false };
  if (exchange === "coinbase") return { trade_id: id, time: new Date(ts).toISOString(), price: "100", size: "1", side: "sell" };
  if (exchange === "okx") return { instId: "BTC-USDT", tradeId: id, ts: String(ts), px: "100", sz: "1", side: "buy" };
  if (exchange === "kraken") return ["100", "1", ts / 1000, "b", "m", "", id];
  return { symbol: "BTCUSDT", execId: id, time: String(ts), price: "100", size: "1", side: "Buy" };
}

test("non-numeric exchange trade IDs cannot produce complete flow from terminal pages", async () => {
  for (const exchange of ["binance", "coinbase", "okx", "kraken"]) {
    for (const id of ["not-an-id", " ", "-1", "1.2", "1e3", "+1"]) {
      assert.equal(normalizeSpotTrade(exchange, rawTrade(exchange, id), RECEIVED), null,
        `${exchange} must reject the malformed numeric ID ${JSON.stringify(id)}`);
    }
  }
  const result = await collectSpotVenue("binance", {
    asOfMs: AS_OF, deadlineMs: RECEIVED + 20_000, now: () => RECEIVED,
    request: async () => ({ data: [rawTrade("binance", "not-an-id")], receivedAtMs: RECEIVED }),
  });
  assert.equal(result.invalidRows, 1);
  assert.equal(result.error.code, "INVALID_TRADES");
  const summary = summarizeRestVenue(result, AS_OF, RECEIVED);
  assert.equal(summary.windows.h1.complete, false);
  assert.equal(summary.windows.h1.deltaBase, null);
  assert.equal(summary.windows.h1.cvd, null);
  assert.equal(summary.windows.h1.direction, "UNKNOWN");
});

test("decimal IDs beyond Number precision remain exact strings; Bybit UUIDs remain supported", () => {
  const id = "9007199254740993123456789";
  for (const exchange of ["binance", "coinbase", "okx", "kraken"]) {
    assert.equal(normalizeSpotTrade(exchange, rawTrade(exchange, id), RECEIVED).id, id);
    assert.equal(normalizeSpotTrade(exchange, rawTrade(exchange, Number.MAX_SAFE_INTEGER + 1), RECEIVED), null);
  }
  const uuid = "7a2b7077-e765-411e-92ad-51bd051cc8ca";
  assert.equal(normalizeSpotTrade("bybit", rawTrade("bybit", uuid), RECEIVED).id, uuid);
  assert.equal(normalizeSpotTrade("bybit", rawTrade("bybit", "   "), RECEIVED), null);
});

test("finite venue totals that overflow when combined are never published as complete aggregate metrics", () => {
  const summaries = Object.keys(SPOT_EXCHANGES).map(exchange => summarizeRestVenue({
    exchange, source: "rest", pages: 1, duplicates: 0, invalidRows: 0,
    coverageStartMs: AS_OF - HOUR_MS, coverageEndMs: AS_OF, receivedAtMs: RECEIVED,
    reasonCodes: [], error: null,
    trades: [{ id: "1", ts: AS_OF - MINUTE_MS, price: 1, size: Number.MAX_VALUE / 2, side: "buy" }],
  }, AS_OF, RECEIVED));
  assert.ok(summaries.every(exchange => exchange.windows.h1.complete));
  assert.ok(summaries.every(exchange => Number.isFinite(exchange.windows.h1.volumeBase)));
  const comparison = compareSpotVenues(summaries, "h1");
  assert.notEqual(comparison.status, "COMPLETE");
  assert.notEqual(comparison.allFiveAligned, true);
  assert.equal(comparison.baseTotals, null);
  assert.equal(comparison.quoteTotals, null);
  assert.equal(comparison.aggregateCvdBase, null);
  assert.ok(comparison.reasonCodes.includes("NUMERIC_OVERFLOW"));
  assert.ok(!JSON.stringify(comparison).includes("Infinity"));
});

test("a full page ending at the final millisecond cannot certify that millisecond after the next request fails", async () => {
  let requests = 0;
  const result = await collectSpotVenue("binance", {
    asOfMs: AS_OF, deadlineMs: RECEIVED + 20_000, now: () => RECEIVED,
    request: async url => {
      requests++;
      if (requests === 1) return {
        receivedAtMs: RECEIVED,
        data: Array.from({ length: 1000 }, (_, i) => rawTrade("binance", i, AS_OF - 1)),
      };
      assert.equal(new URL(url).searchParams.get("fromId"), "1000");
      assert.equal(new URL(url).searchParams.has("startTime"), false,
        "pagination must use IDs so trades sharing a millisecond are not lost");
      throw Object.assign(new Error("upstream unavailable"), { code: "FETCH_FAILED", status: 503 });
    },
  });
  const summary = summarizeRestVenue(result, AS_OF, RECEIVED);
  assert.equal(requests, 2);
  assert.equal(summary.windows.h1.complete, false);
  assert.equal(summary.windows.m15.complete, false);
  assert.equal(summary.windows.h1.deltaQuote, null);
  assert.equal(summary.windows.h1.direction, "UNKNOWN");
  assert.equal(summary.windows.h1.observed.tradeCount, 1000);
  assert.equal(summary.error.status, 503);
});

test("Kraken requires its numeric string last cursor even on empty and short terminal pages", async () => {
  for (const rows of [[], [rawTrade("kraken", "1")]]) {
    for (const last of [undefined, null, "", " ", "invalid", "1.2", "1e9", 1796472000000000000]) {
      const payload = { error: [], result: { XXBTZUSD: rows } };
      if (last !== undefined) payload.result.last = last;
      const result = await collectSpotVenue("kraken", {
        asOfMs: AS_OF, deadlineMs: RECEIVED + 20_000, now: () => RECEIVED,
        request: async () => ({ data: payload, receivedAtMs: RECEIVED }),
      });
      assert.ok(result.error, `malformed last=${JSON.stringify(last)} must remain an explicit error`);
      const summary = summarizeRestVenue(result, AS_OF, RECEIVED);
      assert.equal(summary.windows.h1.complete, false);
      assert.equal(summary.windows.h1.volumeBase, null);
      assert.equal(summary.windows.h1.deltaQuote, null);
      assert.equal(summary.windows.h1.direction, "UNKNOWN");
    }
  }
  // A valid, complete empty response is still an observed zero. The nanosecond
  // cursor is deliberately well above Number.MAX_SAFE_INTEGER.
  const last = String(BigInt(RECEIVED) * 1_000_000n + 123n);
  const empty = await collectSpotVenue("kraken", {
    asOfMs: AS_OF, deadlineMs: RECEIVED + 20_000, now: () => RECEIVED,
    request: async () => ({ data: { error: [], result: { XXBTZUSD: [], last } }, receivedAtMs: RECEIVED }),
  });
  assert.equal(empty.error, null);
  assert.equal(summarizeRestVenue(empty, AS_OF, RECEIVED).windows.h1.volumeBase, 0);
});

test("a repeated nonempty short forward page cannot falsely certify the unobserved remainder", async () => {
  for (const exchange of ["binance", "kraken"]) {
    let calls = 0;
    const cursor = String(BigInt(AS_OF - HOUR_MS + 1_000) * 1_000_000n + 123n);
    const result = await collectSpotVenue(exchange, {
      asOfMs: AS_OF, deadlineMs: RECEIVED + 20_000, now: () => RECEIVED,
      request: async () => {
        calls++;
        const rows = calls === 1
          ? Array.from({ length: 1000 }, (_, i) => rawTrade(exchange, i, AS_OF - HOUR_MS + 1_000))
          : [rawTrade(exchange, 999, AS_OF - HOUR_MS + 1_000)];
        return {
          data: exchange === "kraken" ? { error: [], result: { XXBTZUSD: rows, last: cursor } } : rows,
          receivedAtMs: RECEIVED,
        };
      },
    });
    assert.equal(calls, 2);
    assert.equal(result.error?.code, "CURSOR_STALLED");
    assert.equal(result.duplicates, 1);
    const summary = summarizeRestVenue(result, AS_OF, RECEIVED);
    assert.equal(summary.windows.h1.complete, false);
    assert.equal(summary.windows.h1.deltaBase, null);
    assert.equal(summary.windows.h1.direction, "UNKNOWN");
  }
});

test("a forward response containing only pre-window trades cannot prove an empty requested window", async () => {
  for (const exchange of ["binance", "kraken"]) {
    const rows = [rawTrade(exchange, 1, AS_OF - HOUR_MS - 1000)];
    const result = await collectSpotVenue(exchange, {
      asOfMs: AS_OF, deadlineMs: RECEIVED + 20_000, now: () => RECEIVED,
      request: async () => ({
        data: exchange === "kraken"
          ? { error: [], result: { XXBTZUSD: rows, last: String(BigInt(AS_OF - HOUR_MS - 1000) * 1_000_000n) } }
          : rows,
        receivedAtMs: RECEIVED,
      }),
    });
    assert.equal(result.error?.code, "INVALID_RANGE");
    const summary = summarizeRestVenue(result, AS_OF, RECEIVED);
    for (const window of [summary.windows.m15, summary.windows.h1]) {
      assert.equal(window.complete, false);
      assert.equal(window.volumeBase, null);
      assert.equal(window.deltaQuote, null);
      assert.equal(window.direction, "UNKNOWN");
      assert.equal(window.cvd, null);
    }
  }
});
