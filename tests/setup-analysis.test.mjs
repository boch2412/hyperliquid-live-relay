import test from "node:test";
import assert from "node:assert/strict";
import { buildSetupAnalysis, unknownSetupAnalysis, SETUP_POLICY } from "../lib/setup-analysis.js";
import {
  SETUP_NOW, SETUP_PERIODS, setupCandles, pullbackCandles, breakoutCandles,
  mirrorCandles, addVolumeExpansion, setBar,
} from "./helpers/setup-fixtures.mjs";

const context = { coin: "BTC", asOf: SETUP_NOW };
const analyze = (rows, overrides = {}) => buildSetupAnalysis(rows, { ...context, ...overrides });
const price = (report, direction = "LONG") => report.byDirection[direction].pullbackOrRetest;
const volume = (report, direction = "LONG") => report.byDirection[direction].volumeExpansion;
function almost(actual, expected, tolerance = 1e-9) {
  assert.ok(Number.isFinite(actual), `non-finite actual ${actual}`);
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
}
function assertShadow(report) {
  assert.equal(report.analysisOnly, true);
  assert.equal(report.thresholdsApproved, false);
  assert.equal(report.appliedToTrading, false);
  assert.equal(report.closedCandlesOnly, true);
}
function assertDeepFrozen(value) {
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") assertDeepFrozen(child);
  }
}

test("every successful and unavailable report keeps proposed thresholds out of trading", () => {
  assertDeepFrozen(SETUP_POLICY);
  for (const report of [analyze(pullbackCandles()), analyze(null), unknownSetupAnalysis(context, "request_failed")]) {
    assertShadow(report);
    assert.equal(report.policyVersion, "setup-shadow-v1");
    assert.equal(report.schemaVersion, 1);
  }
  const rows = pullbackCandles();
  const before = structuredClone(rows);
  analyze(rows, { approved: true, appliedToTrading: true });
  assert.deepEqual(rows, before, "analysis must not sort, rewrite, or annotate the input arrays");
});

test("independent arithmetic H4 fixtures identify both EMA pullback and EMA rally", () => {
  for (const direction of [1, -1]) {
    const name = direction > 0 ? "LONG" : "SHORT";
    const report = analyze(pullbackCandles({ direction }));
    const result = price(report, name);
    assert.equal(result.status, "PASS", JSON.stringify(result));
    assert.equal(result.kind, direction > 0 ? "EMA_PULLBACK" : "EMA_RALLY");
    almost(result.event.level, direction > 0 ? 123.95 : 126.05);
    assert.equal(result.event.emaPeriod, 20);
    assert.ok(result.event.referenceCloseTime < result.event.touchOpenTime);
    assert.ok(result.event.touchCloseTime < result.event.confirmationOpenTime);
    assert.equal(result.event.confirmationCloseTime, report.source.timeframes["15m"].lastCloseTime);
    assert.equal(price(report, direction > 0 ? "SHORT" : "LONG").status, "FAIL");
    assertShadow(report);
  }
});

test("breakout-retest requires ordered distinct bars and freezes the prior twenty-bar level", () => {
  for (const direction of [1, -1]) {
    const report = analyze(breakoutCandles({ direction }));
    const result = price(report, direction > 0 ? "LONG" : "SHORT");
    assert.equal(result.status, "PASS", JSON.stringify(result));
    assert.equal(result.kind, "BREAKOUT_RETEST");
    almost(result.event.level, direction > 0 ? 123.95 : 126.05);
    almost(result.event.atr, 0.5);
    assert.ok(result.event.rangeEndTime < result.event.breakoutOpenTime);
    assert.ok(result.event.breakoutCloseTime < result.event.touchOpenTime);
    assert.ok(result.event.touchCloseTime < result.event.confirmationOpenTime);
  }
});

test("a later H4 close cannot be applied backwards to a touch earlier in that H4 bar", () => {
  // At 12:02 the touch was at 11:30. The H4 bar ending at 11:59:59.999
  // was still forming then. Its predecessor's EMA20 is independently 123.85.
  const asOf = Date.UTC(2026, 11, 5, 12, 2);
  const rows = pullbackCandles({ asOf });
  setBar(rows["4h"], -1, { o: 999, h: 1001, l: 998, c: 1000 });
  const result = price(analyze(rows, { asOf }));
  assert.equal(result.status, "PASS", JSON.stringify(result));
  almost(result.event.level, 123.85);
  assert.equal(result.event.referenceCloseTime, Date.UTC(2026, 11, 5, 8) - 1);
  assert.ok(result.event.referenceCloseTime < result.event.touchOpenTime);
});

test("ATR is fixed before a touch and rejects an excursion instead of enlarging its own allowance", () => {
  const rows = pullbackCandles();
  setBar(rows["15m"], 248, { l: 120 });
  const result = price(analyze(rows));
  assert.equal(result.status, "FAIL", JSON.stringify(result));
});

test("wick-only breakout may be a separate EMA pullback but never a confirmed breakout-retest", () => {
  const rows = breakoutCandles();
  setBar(rows["15m"], 246, { c: 123.9 });
  const result = price(analyze(rows));
  assert.notEqual(result.kind, "BREAKOUT_RETEST", JSON.stringify(result));
});

test("a touch on the current confirmation candle cannot supply the required earlier touch", () => {
  const rows = setupCandles();
  setBar(rows["15m"], -1, { o: 124.7, h: 124.95, l: 123.9, c: 124.9 });
  const result = price(analyze(rows));
  assert.equal(result.status, "FAIL", JSON.stringify(result));
});

test("the breakout candle's own wick cannot be reused as its later retest", () => {
  const rows = breakoutCandles();
  setBar(rows["15m"], 247, { o: 124.15, h: 124.28, l: 124.15, c: 124.2 });
  setBar(rows["15m"], 248, { o: 124.2, h: 124.28, l: 124.15, c: 124.22 });
  setBar(rows["15m"], 249, { o: 124.2, h: 124.3, l: 124.15, c: 124.25 });
  const result = price(analyze(rows));
  assert.notEqual(result.kind, "BREAKOUT_RETEST", JSON.stringify(result));
});

test("a touch older than four bars expires even when the latest close could confirm it", () => {
  const rows = setupCandles();
  setBar(rows["15m"], 244, { o: 124.15, h: 124.2, l: 123.9, c: 124.05 });
  setBar(rows["15m"], 245, { o: 124.05, h: 124.35, l: 124.0, c: 124.3 });
  setBar(rows["15m"], 246, { o: 124.3, h: 124.4, l: 124.15, c: 124.32 });
  setBar(rows["15m"], 247, { o: 124.32, h: 124.4, l: 124.15, c: 124.3 });
  setBar(rows["15m"], 248, { o: 124.3, h: 124.35, l: 124.15, c: 124.28 });
  setBar(rows["15m"], 249, { o: 124.28, h: 124.35, l: 124.2, c: 124.31 });
  assert.equal(price(analyze(rows)).status, "FAIL");
});

test("recovery does not erase an intervening loss of the retest level", () => {
  const rows = breakoutCandles();
  // First retest 247, support lost at 248, recovered at 249. A new-looking
  // last close must not retroactively validate that broken sequence.
  setBar(rows["15m"], 247, { o: 124.1, h: 124.15, l: 123.9, c: 124.05 });
  setBar(rows["15m"], 248, { o: 124.05, h: 124.1, l: 123.5, c: 123.6 });
  const result = price(analyze(rows));
  assert.equal(result.status, "FAIL", JSON.stringify(result));
  assert.equal(result.reason, "setup_invalidated");
});

test("lingering inside the breakout zone is not a departure followed by a retest", () => {
  const rows = breakoutCandles();
  setBar(rows["15m"], 246, { o: 123.75, h: 124.05, l: 123.7, c: 124.03 });
  setBar(rows["15m"], 247, { o: 124.03, h: 124.07, l: 123.9, c: 124.05 });
  setBar(rows["15m"], 248, { o: 124.02, h: 124.07, l: 123.9, c: 124.05 });
  setBar(rows["15m"], 249, { o: 124.05, h: 124.3, l: 124.05, c: 124.25 });
  const result = price(analyze(rows));
  assert.equal(result.status, "FAIL", JSON.stringify(result));
  assert.notEqual(result.kind, "BREAKOUT_RETEST");
});

test("a failed latest candle cannot revive an older successful-looking event", () => {
  const rows = pullbackCandles();
  setBar(rows["15m"], 249, { o: 124.4, h: 124.5, l: 123.95, c: 124.0 });
  assert.equal(price(analyze(rows)).status, "FAIL");
});

test("late confirmation after price has run beyond the chase cap is not a new entry candidate", () => {
  const rows = pullbackCandles();
  setBar(rows["15m"], 249, { o: 124.1, h: 126.1, l: 124.0, c: 126.0 });
  assert.equal(price(analyze(rows)).status, "FAIL");
});

test("later completed M5 continuation preserves the M15 event and its original anchor", () => {
  for (const asOf of [Date.UTC(2026, 11, 5, 13, 7), Date.UTC(2026, 11, 5, 13, 12)]) {
    const result = price(analyze(pullbackCandles({ asOf }), { asOf }));
    assert.equal(result.status, "PASS", JSON.stringify(result));
    assert.equal(result.event.confirmationCloseTime, Date.UTC(2026, 11, 5, 13) - 1);
    assert.ok(result.metrics.m5LastCloseTime > result.event.confirmationCloseTime);
    almost(result.event.level, 123.95);
    almost(result.metrics.m5LastClose, 124.3);
  }
});

test("a subsequent completed M5 wick invalidates an M15 setup even after recovery", () => {
  for (const [asOf, index] of [
    [Date.UTC(2026, 11, 5, 13, 7), 249],
    [Date.UTC(2026, 11, 5, 13, 12), 248],
  ]) {
    for (const direction of [1, -1]) {
      let rows = pullbackCandles({ asOf });
      setBar(rows["5m"], index, { l: 123.3 });
      if (direction < 0) rows = mirrorCandles(rows);
      const report = analyze(rows, { asOf });
      const name = direction > 0 ? "LONG" : "SHORT";
      assert.equal(report.timeframes["5m"].direction, name, "this tests price failure while EMA remains aligned");
      const result = price(report, name);
      assert.equal(result.status, "FAIL", JSON.stringify(result));
      assert.equal(result.reason, "post_confirmation_invalidated");
    }
  }
});

test("the latest completed M5 close beyond one frozen ATR prevents chasing an earlier M15 signal", () => {
  const asOf = Date.UTC(2026, 11, 5, 13, 7);
  for (const direction of [1, -1]) {
    let rows = pullbackCandles({ asOf });
    setBar(rows["5m"], -1, { o: 124.3, h: 125.0, l: 124.2, c: 124.9 });
    if (direction < 0) rows = mirrorCandles(rows);
    const report = analyze(rows, { asOf });
    const name = direction > 0 ? "LONG" : "SHORT";
    assert.equal(report.timeframes["5m"].direction, name);
    const result = price(report, name);
    assert.equal(result.status, "FAIL", JSON.stringify(result));
    assert.equal(result.reason, "post_confirmation_extended");
  }
});

test("opposing or flat supporting timeframes block otherwise valid price patterns", () => {
  for (const interval of Object.keys(SETUP_PERIODS)) {
    const rows = pullbackCandles();
    const opposite = setupCandles({ direction: -1 });
    rows[interval] = opposite[interval];
    assert.notEqual(price(analyze(rows)).status, "PASS", interval);
  }
  const rows = pullbackCandles();
  for (let index = 0; index < 250; index += 1) {
    setBar(rows["1h"], index, { o: 100, h: 100.2, l: 99.8, c: 100 });
  }
  assert.notEqual(price(analyze(rows)).status, "PASS");
});

test("volume ratios exclude the evaluated candle and use independent 15m and 5m baselines", () => {
  for (const direction of [1, -1]) {
    let rows = addVolumeExpansion(setupCandles());
    if (direction < 0) rows = mirrorCandles(rows);
    const report = analyze(rows);
    assert.equal(volume(report, direction > 0 ? "LONG" : "SHORT").status, "PASS");
    for (const [interval, ratio] of [["15m", 1.5], ["5m", 1.2]]) {
      const item = report.timeframes[interval].volume;
      almost(item.baselineMean, 10);
      almost(item.baselineMedian, 10);
      almost(item.meanRatio, ratio);
      almost(item.medianRatio, ratio);
      assert.equal(item.baselineBars, 20);
      assert.equal(item.positiveBaselineBars, 20);
    }
    assert.equal(volume(report, direction > 0 ? "SHORT" : "LONG").status, "FAIL");
  }
});

test("exact proposed volume boundaries pass and just-below values fail", () => {
  for (const [interval, threshold] of [["15m", 15], ["5m", 12]]) {
    const rows = addVolumeExpansion(setupCandles());
    setBar(rows[interval], -1, { v: threshold - 0.000001 });
    assert.equal(volume(analyze(rows)).status, "FAIL", interval);
  }
});

test("both mean and median ratios are required to resist a distorted baseline", () => {
  const rows = addVolumeExpansion(setupCandles());
  setBar(rows["15m"], 240, { v: 100 });
  setBar(rows["15m"], 249, { v: 16 });
  const report = analyze(rows);
  almost(report.timeframes["15m"].volume.baselineMean, 14.5);
  almost(report.timeframes["15m"].volume.baselineMedian, 10);
  assert.equal(volume(report).status, "FAIL");
});

test("an opposite-direction volume spike or doji is not directional buying evidence", () => {
  for (const kind of ["opposite", "doji", "weak-close"]) {
    const rows = addVolumeExpansion(setupCandles());
    setBar(rows["15m"], -1, kind === "opposite"
      ? { o: 125.0, h: 125.1, l: 124.0, c: 124.1, v: 100 }
      : kind === "doji"
        ? { o: 124.9, h: 125.1, l: 124.7, c: 124.9, v: 100 }
        : { o: 124.8, h: 125.5, l: 124.7, c: 124.9, v: 100 });
    assert.equal(volume(analyze(rows)).status, "FAIL", kind);
  }
});

test("bad recent volume remains UNKNOWN while independently valid price structure survives", () => {
  for (const bad of [undefined, null, "", " ", [], {}, true, false, -1, NaN, Infinity, "Infinity", "0x10"]) {
    for (const index of [240, 249]) {
      const rows = pullbackCandles();
      rows["15m"][index].v = bad;
      const report = analyze(rows);
      assert.equal(volume(report).status, "UNKNOWN", `${index}: ${String(bad)}`);
      assert.equal(price(report).status, "PASS", `price affected by v=${String(bad)}`);
      assert.equal(report.source.timeframes["15m"].status, "READY");
    }
  }
});

test("zero latest volume fails but zero/sparse baselines are unmeasurable", () => {
  const latestZero = addVolumeExpansion(setupCandles());
  setBar(latestZero["15m"], -1, { v: 0 });
  assert.equal(volume(analyze(latestZero)).status, "FAIL");
  for (const zeros of [5, 20]) {
    const rows = addVolumeExpansion(setupCandles());
    for (let index = 229; index < 229 + zeros; index += 1) setBar(rows["15m"], index, { v: 0 });
    assert.equal(volume(analyze(rows)).status, "UNKNOWN", `${zeros} zero baseline bars`);
  }
});

test("finite inputs whose volume ratio overflows remain UNKNOWN with null ratios", () => {
  const rows = addVolumeExpansion(setupCandles());
  for (let index = 229; index < 249; index += 1) setBar(rows["15m"], index, { v: 1e-308 });
  setBar(rows["15m"], 249, { v: 1e308 });
  const report = analyze(rows);
  assert.equal(volume(report).status, "UNKNOWN");
  assert.equal(report.timeframes["15m"].volume.reason, "non_finite_volume_ratio");
  assert.equal(report.timeframes["15m"].volume.meanRatio, null);
  assert.equal(report.timeframes["15m"].volume.medianRatio, null);
});

test("numeric volume strings normalize and equal duplicates do not double weight", () => {
  const rows = pullbackCandles();
  const expected = analyze(rows);
  rows["15m"].push({ ...rows["15m"][240], v: 10 });
  rows["15m"].reverse();
  assert.deepEqual(analyze(rows), expected);
});

test("conflicting duplicate volume is UNKNOWN in either order without poisoning price", () => {
  for (const first of [false, true]) {
    const rows = pullbackCandles();
    const duplicate = { ...rows["15m"][240], v: "11" };
    rows["15m"] = first ? [duplicate, ...rows["15m"]] : [...rows["15m"], duplicate];
    const report = analyze(rows);
    assert.equal(volume(report).status, "UNKNOWN");
    assert.equal(price(report).status, "PASS");
  }
});

test("conflicting duplicate OHLC, malformed identity, or a gap cannot certify a setup", () => {
  const mutations = [
    rows => rows["15m"].push({ ...rows["15m"][240], c: "124.01" }),
    rows => { rows["15m"][240].s = "ETH"; },
    rows => { rows["15m"][240].i = "5m"; },
    rows => { rows["15m"][240].T += 1; },
    rows => { rows["15m"][240].t += 1; rows["15m"][240].T += 1; },
    rows => { rows["15m"].splice(240, 1); },
    rows => { rows["15m"].pop(); },
    rows => { rows["15m"][240].l = null; },
  ];
  for (const mutate of mutations) {
    const rows = pullbackCandles();
    mutate(rows);
    assert.equal(price(analyze(rows)).status, "UNKNOWN");
  }
});

test("a missing native timeframe is UNKNOWN rather than a complete negative price signal", () => {
  for (const interval of Object.keys(SETUP_PERIODS)) {
    const rows = pullbackCandles();
    rows[interval] = null;
    assert.equal(price(analyze(rows)).status, "UNKNOWN", interval);
    if (["15m", "5m"].includes(interval)) assert.equal(volume(analyze(rows)).status, "UNKNOWN");
  }
});

test("unfinished, future, and old candles do not alter reported events or volume", () => {
  const rows = pullbackCandles();
  const expected = analyze(rows);
  for (const [interval, duration] of Object.entries(SETUP_PERIODS)) {
    const first = rows[interval][0];
    const last = rows[interval].at(-1);
    rows[interval].push(
      { ...first, t: first.t - duration, T: first.T - duration, v: "1e300", c: "1e300" },
      { ...last, t: last.t + duration, T: last.T + duration, v: "1e300", c: "1e300" },
      { ...last, t: last.t + 2 * duration, T: last.T + 2 * duration, v: "1e300", c: "1e300" },
    );
  }
  assert.deepEqual(analyze(rows), expected);
});

test("a new close boundary requires the newly confirmed candle and cannot reuse stale evidence", () => {
  const rows = pullbackCandles();
  const nextBoundary = Math.floor(SETUP_NOW / SETUP_PERIODS["5m"]) * SETUP_PERIODS["5m"] + SETUP_PERIODS["5m"];
  assert.equal(price(analyze(rows, { asOf: nextBoundary - 1 })).status, "PASS");
  assert.equal(price(analyze(rows, { asOf: nextBoundary })).status, "UNKNOWN");
  assert.equal(volume(analyze(rows, { asOf: nextBoundary })).status, "UNKNOWN");
});

test("HIP-3 coin prefixes remain part of candle identity", () => {
  const rows = pullbackCandles({ coin: "xyz:MU" });
  assert.equal(price(analyze(rows, { coin: "xyz:MU" })).status, "PASS");
  assert.equal(price(analyze(rows, { coin: "MU" })).status, "UNKNOWN");
});

test("missing or invalid request context fails closed without throwing or emitting approval", () => {
  for (const overrides of [{ coin: "" }, { coin: " BTC " }, { asOf: -1 }, { asOf: null }, { asOf: NaN }]) {
    const report = analyze(pullbackCandles(), overrides);
    assert.equal(price(report).status, "UNKNOWN");
    assertShadow(report);
  }
});
