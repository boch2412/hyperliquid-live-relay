import test from "node:test";
import assert from "node:assert/strict";
import {
  TIMEFRAMES,
  EMA_CANDLE_COUNT,
  candleRequest,
  analyzeTimeframe,
  unknownTimeframe,
  buildEmaAnalysis,
} from "../lib/ema-analysis.js";

const NOW = Date.UTC(2026, 11, 5, 13, 27, 12, 345);
const COIN = "BTC";
const metricFields = [
  "lastOpen", "lastClose", "returnPct", "ema20", "ema50",
  "previousEma20", "previousEma50", "slope20", "slope50",
  "slope20Pct", "slope50Pct", "deviation20Pct", "deviation50Pct",
];

function fixture({
  coin = COIN,
  interval = "4h",
  asOf = NOW,
  count = 250,
  close = (index) => 100 + index,
  open = (value) => value - 0.1,
} = {}) {
  const duration = TIMEFRAMES[interval];
  const boundary = Math.floor(asOf / duration) * duration;
  return Array.from({ length: count }, (_, index) => {
    const t = boundary - (count - index) * duration;
    const c = close(index);
    const o = open(c, index);
    return {
      s: coin, i: interval, t, T: t + duration - 1,
      o: String(o), c: String(c),
      h: String(Math.max(o, c) * 1.01),
      l: String(Math.min(o, c) * 0.99),
      v: "10", n: 3,
    };
  });
}

function analyze(candles, context = {}) {
  return analyzeTimeframe(candles, { coin: COIN, interval: "4h", asOf: NOW, ...context });
}

function almost(actual, expected, tolerance = 1e-10) {
  assert.ok(Number.isFinite(actual), `expected finite number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= tolerance,
    `expected ${expected}, got ${actual}`);
}

function assertUnknown(frame, reason) {
  assert.equal(frame.status, "UNKNOWN");
  assert.equal(frame.confirmed, false);
  assert.equal(frame.direction, "UNKNOWN");
  if (reason) assert.ok(frame.reasons.includes(reason), JSON.stringify(frame.reasons));
  for (const field of metricFields) assert.equal(frame[field], null, field);
}

function framesFor(directionByInterval = {}, asOf = NOW) {
  return Object.fromEntries(Object.keys(TIMEFRAMES).map((interval) => {
    const direction = directionByInterval[interval] ?? "LONG";
    const candles = fixture({
      interval, asOf,
      close: direction === "SHORT" ? (index) => 1000 - index
        : direction === "NEUTRAL" ? () => 100 : (index) => 100 + index,
      open: direction === "SHORT" ? (value) => value + 0.1
        : direction === "NEUTRAL" ? (value) => value : (value) => value - 0.1,
    });
    return [interval, analyze(candles, { interval, asOf })];
  }));
}

test("native requests cover exactly 250 fully completed candles for all four intervals", () => {
  assert.equal(EMA_CANDLE_COUNT, 250);
  assert.deepEqual(Object.keys(TIMEFRAMES), ["4h", "1h", "15m", "5m"]);
  for (const [interval, duration] of Object.entries(TIMEFRAMES)) {
    const request = candleRequest(COIN, interval, NOW);
    const boundary = Math.floor(NOW / duration) * duration;
    assert.deepEqual(request, {
      coin: COIN, interval,
      startTime: boundary - 250 * duration, endTime: boundary - 1,
    });
    assert.equal((request.endTime + 1 - request.startTime) / duration, 250);
    assert.ok(request.endTime < NOW);
  }
});

test("the exact closing boundary changes eligibility, while boundary minus one millisecond does not", () => {
  for (const [interval, duration] of Object.entries(TIMEFRAMES)) {
    const boundary = Math.floor(NOW / duration) * duration;
    const candles = fixture({ interval, asOf: boundary, count: 251 });
    const before = analyze(candles, { interval, asOf: boundary - 1 });
    const at = analyze(candles, { interval, asOf: boundary });
    const after = analyze(candles, { interval, asOf: boundary + 1 });
    assert.equal(before.status, "READY");
    assert.equal(at.status, "READY");
    assert.equal(after.status, "READY");
    assert.equal(before.lastCloseTime, boundary - duration - 1);
    assert.equal(at.lastCloseTime, boundary - 1);
    assert.equal(after.lastCloseTime, boundary - 1);
    assert.equal(before.lastClose, 349);
    assert.equal(at.lastClose, 350);
    assert.equal(after.ema20, at.ema20);
  }
});

test("arithmetic rising and falling vectors have independently known EMA and slope values", () => {
  for (const direction of [1, -1]) {
    const initial = direction === 1 ? 100 : 1000;
    const frame = analyze(fixture({
      close: (index) => initial + direction * index,
      open: (value) => value - direction * 0.1,
    }));
    const last = initial + direction * 249;
    // For an arithmetic series seeded by an N-point SMA, EMA lags the last
    // value by exactly (N-1)/2 increments; no production recurrence is used.
    almost(frame.ema20, last - direction * 9.5);
    almost(frame.ema50, last - direction * 24.5);
    almost(frame.previousEma20, frame.ema20 - direction);
    almost(frame.previousEma50, frame.ema50 - direction);
    almost(frame.slope20, direction);
    almost(frame.slope50, direction);
    almost(frame.slope20Pct, direction / frame.previousEma20 * 100);
    almost(frame.slope50Pct, direction / frame.previousEma50 * 100);
    almost(frame.deviation20Pct, direction * 9.5 / frame.ema20 * 100);
    almost(frame.deviation50Pct, direction * 24.5 / frame.ema50 * 100);
    almost(frame.returnPct, direction * 0.1 / (last - direction * 0.1) * 100);
    assert.equal(frame.direction, direction === 1 ? "LONG" : "SHORT");
  }
});

test("SMA seed and recursive weighting match an independent closed-form sum on a nonlinear vector", () => {
  const values = Array.from({ length: 250 }, (_, index) =>
    90 + (index % 11) * 2 + (index % 3) * 0.1);
  const closedForm = (period, length) => {
    const alpha = 2 / (period + 1);
    const beta = 1 - alpha;
    const seed = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
    let weighted = seed * beta ** (length - period);
    for (let index = period; index < length; index += 1) {
      weighted += alpha * values[index] * beta ** (length - index - 1);
    }
    return weighted;
  };
  const frame = analyze(fixture({ close: (index) => values[index] }));
  almost(frame.ema20, closedForm(20, 250));
  almost(frame.ema50, closedForm(50, 250));
  almost(frame.previousEma20, closedForm(20, 249));
  almost(frame.previousEma50, closedForm(50, 249));
});

test("a final price jump contributes exactly alpha and the previous EMA remains unchanged", () => {
  const frame = analyze(fixture({ close: (index) => index === 249 ? 200 : 100 }));
  almost(frame.previousEma20, 100);
  almost(frame.previousEma50, 100);
  almost(frame.ema20, 100 + 100 * 2 / 21);
  almost(frame.ema50, 100 + 100 * 2 / 51);
  almost(frame.slope20, 100 * 2 / 21);
  almost(frame.slope50, 100 * 2 / 51);
});

test("flat and mixed EMA ordering/slopes are NEUTRAL without missing-data status", () => {
  const flat = analyze(fixture({ close: () => 100, open: (value) => value }));
  assert.equal(flat.status, "READY");
  assert.equal(flat.direction, "NEUTRAL");
  assert.equal(flat.ema20, 100);
  assert.equal(flat.ema50, 100);
  assert.equal(flat.slope20, 0);
  assert.equal(flat.slope50, 0);
  const mixed = analyze(fixture({ close: (index) => index === 249 ? 300 : 100 + index }));
  assert.ok(mixed.ema20 > mixed.ema50);
  assert.ok(mixed.slope20 < 0 && mixed.slope50 < 0);
  assert.equal(mixed.status, "READY");
  assert.equal(mixed.direction, "NEUTRAL");
});

test("in-progress, future, and older-than-window candles cannot affect any metric", () => {
  const candles = fixture();
  const expected = analyze(candles);
  const duration = TIMEFRAMES["4h"];
  const boundary = expected.lastCloseTime + 1;
  const extraneous = [
    { ...candles[0], t: candles[0].t - duration, T: candles[0].T - duration, c: "1e300" },
    { ...candles.at(-1), t: boundary, T: boundary + duration - 1, c: "1e300" },
    { ...candles.at(-1), t: boundary + duration, T: boundary + 2 * duration - 1, c: "1e300" },
  ];
  assert.deepEqual(analyze([...extraneous, ...candles]), expected);
});

test("sorting and equivalent duplicate candles do not change EMA weighting", () => {
  const candles = fixture();
  const duplicate = { ...candles[90], c: Number(candles[90].c), o: Number(candles[90].o) };
  assert.deepEqual(analyze([...candles.toReversed(), duplicate]), analyze(candles));
});

test("conflicting duplicates are UNKNOWN instead of using whichever candle arrived last", () => {
  const candles = fixture();
  const duplicate = { ...candles[90], c: String(Number(candles[90].c) + 0.01) };
  assertUnknown(analyze([...candles, duplicate]), "conflicting_duplicate");
  assertUnknown(analyze([duplicate, ...candles]), "conflicting_duplicate");
});

test("missing, short, gapped, and stale histories never publish numeric indicators", () => {
  assertUnknown(analyze(null), "invalid_candles");
  assertUnknown(analyze({ candles: fixture() }), "invalid_candles");
  assertUnknown(analyze([]), "insufficient_history");
  for (const count of [1, 20, 49, 50, 51, 249]) {
    assertUnknown(analyze(fixture({ count })), "insufficient_history");
  }
  const candles = fixture();
  assertUnknown(analyze(candles.filter((_, index) => index !== 100)), "missing_candle");
  assertUnknown(analyze(candles.slice(0, -1)), "stale_candles");
  const duration = TIMEFRAMES["4h"];
  assertUnknown(analyze(candles.map((candle) => ({
    ...candle, t: candle.t - duration, T: candle.T - duration,
  }))), "stale_candles");
});

test("malformed OHLC values cannot be converted into zero or valid evidence", () => {
  for (const value of [null, undefined, "", " ", true, false, [], {}, "NaN", "Infinity", Infinity, NaN, "0x10", 0, -1]) {
    for (const field of ["o", "h", "l", "c"]) {
      const candles = fixture();
      candles[200][field] = value;
      assertUnknown(analyze(candles), "invalid_ohlc");
    }
  }
  for (const mutation of [
    { h: "1" }, { l: "100000" }, { h: "2", l: "3" },
  ]) {
    const candles = fixture();
    Object.assign(candles[200], mutation);
    assertUnknown(analyze(candles), "invalid_ohlc");
  }
});

test("coin, interval, timestamp grid and inclusive close-time identity must all match", () => {
  for (const [mutation, reason] of [
    [{ s: "ETH" }, "coin_mismatch"],
    [{ s: "btc" }, "coin_mismatch"],
    [{ i: "1h" }, "interval_mismatch"],
    [{ i: undefined }, "interval_mismatch"],
    [{ t: null }, "invalid_timestamp"],
    [{ t: [] }, "invalid_timestamp"],
    [{ t: 1.5 }, "invalid_timestamp"],
    [{ t: Number.MAX_SAFE_INTEGER + 1 }, "invalid_timestamp"],
    [{ T: null }, "invalid_close_time"],
    [{ T: NOW }, "invalid_close_time"],
  ]) {
    const candles = fixture();
    Object.assign(candles[200], mutation);
    assertUnknown(analyze(candles), reason);
  }
  const candles = fixture();
  candles[200].t += 1;
  candles[200].T += 1;
  assertUnknown(analyze(candles), "misaligned_timestamp");
  const exclusiveEnd = fixture();
  exclusiveEnd[200].T += 1;
  assertUnknown(analyze(exclusiveEnd), "invalid_close_time");
});

test("HIP-3 identity remains fully qualified throughout requests and analysis", () => {
  const coin = "xyz:XYZ100";
  assert.equal(candleRequest(coin, "4h", NOW).coin, coin);
  const candles = fixture({ coin });
  assert.equal(analyze(candles, { coin }).status, "READY");
  candles[100].s = "XYZ100";
  assertUnknown(analyze(candles, { coin }), "coin_mismatch");
});

test("invalid analysis contexts and numeric overflow fail closed", () => {
  for (const context of [
    { asOf: null }, { asOf: "" }, { asOf: true }, { asOf: Infinity },
    { asOf: 1.5 }, { asOf: -1 }, { coin: "" }, { coin: " BTC " },
    { interval: "1m" }, { interval: "toString" },
  ]) {
    assertUnknown(analyze(fixture(), context));
    assert.throws(() => candleRequest(
      context.coin ?? COIN, context.interval ?? "4h",
      Object.hasOwn(context, "asOf") ? context.asOf : NOW,
    ), TypeError);
  }
  const candles = fixture({ close: () => 1e300, open: () => 1e-300 });
  assertUnknown(analyze(candles), "non_finite_indicator");
});

test("four fully confirmed EMA trends report LONG and SHORT direction agreement", () => {
  for (const direction of ["LONG", "SHORT"]) {
    const frames = framesFor(Object.fromEntries(Object.keys(TIMEFRAMES).map((interval) => [interval, direction])));
    const result = buildEmaAnalysis(frames, { coin: COIN, asOf: NOW, referencePrice: 340 });
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.closedCandlesOnly, true);
    assert.equal(result.confirmedTimeframes, true);
    assert.equal(result.alignment.status, "ALIGNED");
    assert.equal(result.alignment.direction, direction);
    assert.ok(Object.values(result.alignment.matches4h).every((value) => value === true));
  }
});

test("conflicting and neutral complete timeframes are distinct from UNKNOWN data", () => {
  const conflict = buildEmaAnalysis(framesFor({ "15m": "SHORT" }), { coin: COIN, asOf: NOW });
  assert.equal(conflict.confirmedTimeframes, true);
  assert.equal(conflict.alignment.status, "CONFLICT");
  assert.equal(conflict.alignment.direction, "NEUTRAL");
  assert.equal(conflict.alignment.matches4h["15m"], false);
  const neutral = buildEmaAnalysis(framesFor({ "5m": "NEUTRAL" }), { coin: COIN, asOf: NOW });
  assert.equal(neutral.confirmedTimeframes, true);
  assert.equal(neutral.alignment.status, "NEUTRAL");
  assert.equal(neutral.alignment.matches4h["5m"], null);
  const missing = framesFor();
  delete missing["5m"];
  const unknown = buildEmaAnalysis(missing, { coin: COIN, asOf: NOW });
  assert.equal(unknown.confirmedTimeframes, false);
  assert.equal(unknown.alignment.status, "UNKNOWN");
  assert.equal(unknown.alignment.direction, "UNKNOWN");
  assertUnknown(unknown.timeframes["5m"], "missing_timeframe");
});

test("failed timeframe reasons survive aggregation without invalidating healthy intervals", () => {
  const frames = framesFor();
  frames["1h"] = unknownTimeframe({ coin: COIN, interval: "1h", asOf: NOW }, "request_failed");
  frames["1h"].error = "Request failed: ".padEnd(250, "x");
  const result = buildEmaAnalysis(frames, { coin: COIN, asOf: NOW });
  assert.equal(result.confirmedTimeframes, false);
  assertUnknown(result.timeframes["1h"], "request_failed");
  assert.equal(result.timeframes["1h"].error, frames["1h"].error.slice(0, 200));
  assert.equal(result.timeframes["4h"].status, "READY");
  assert.equal(result.timeframes["15m"].status, "READY");
  assert.equal(result.timeframes["5m"].status, "READY");
});

test("aggregation rejects wrong-time, malformed, partial, or contradictory READY flags", () => {
  for (const mutation of [
    { asOf: NOW - 1 }, { lastCloseTime: NOW }, { confirmed: false },
    { ema20: null }, { ema50: Infinity }, { previousEma20: 0 },
    { barCount: 249 }, { requiredBars: 50 }, { direction: "SHORT" },
    { coin: "ETH" }, { interval: "1h" }, { reasons: ["missing_candle"] },
  ]) {
    const frames = framesFor();
    Object.assign(frames["4h"], mutation);
    const result = buildEmaAnalysis(frames, { coin: COIN, asOf: NOW, referencePrice: 100 });
    assert.equal(result.confirmedTimeframes, false);
    assert.equal(result.alignment.status, "UNKNOWN");
    assertUnknown(result.timeframes["4h"], "invalid_timeframe");
    assert.equal(result.h4Reference.ema20, null);
    assert.equal(result.h4Reference.distance20Pct, null);
  }
});

test("4h EMA distances are descriptive and never automatically approve proximity", () => {
  const frames = framesFor();
  const ema = frames["4h"].ema20;
  const result = buildEmaAnalysis(frames, {
    coin: COIN, asOf: NOW, referencePrice: ema, referenceTime: NOW - 100,
  });
  assert.equal(result.h4Reference.distance20Pct, 0);
  almost(result.h4Reference.distance50Pct, (ema - frames["4h"].ema50) / frames["4h"].ema50 * 100);
  assert.equal(result.h4Reference.nearestPeriod, 20);
  assert.equal(result.h4Reference.nearestDistancePct, 0);
  assert.equal(result.h4Reference.lastCloseTime, frames["4h"].lastCloseTime);
  assert.equal(result.h4Reference.referenceTime, NOW - 100);
  assert.equal(result.h4Reference.proximityStatus, "UNKNOWN");
  assert.equal(result.h4Reference.proximityReason, "threshold_not_configured");
  for (const price of [null, undefined, "", " ", false, [], {}, 0, -1, Infinity]) {
    const unknownPrice = buildEmaAnalysis(frames, { coin: COIN, asOf: NOW, referencePrice: price });
    assert.equal(unknownPrice.confirmedTimeframes, true);
    assert.equal(unknownPrice.h4Reference.referencePrice, null);
    assert.equal(unknownPrice.h4Reference.referenceTime, null);
    assert.equal(unknownPrice.h4Reference.distance20Pct, null);
    assert.equal(unknownPrice.h4Reference.distance50Pct, null);
    assert.equal(unknownPrice.h4Reference.nearestPeriod, null);
    assert.equal(unknownPrice.h4Reference.proximityStatus, "UNKNOWN");
  }
  const unknownTime = buildEmaAnalysis(frames, { coin: COIN, asOf: NOW, referencePrice: ema });
  assert.equal(unknownTime.h4Reference.referenceTime, null);
});
