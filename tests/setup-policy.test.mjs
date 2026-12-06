import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { buildSetupAnalysis, SETUP_POLICY } from "../lib/setup-analysis.js";
import {
  SETUP_NOW, setupCandles, pullbackCandles, breakoutCandles, setBar,
} from "./helpers/setup-fixtures.mjs";

const context = { coin: "BTC", asOf: SETUP_NOW };
const analyze = (candles, overrides) => buildSetupAnalysis(candles, context, overrides);
const price = (report, direction = "LONG") => report.byDirection[direction].pullbackOrRetest;
const volume = (report, direction = "LONG") => report.byDirection[direction].volumeExpansion;
const digest = report => createHash("sha256").update(JSON.stringify(report)).digest("hex");

// Full output goldens captured before this change from f8e49ab. setup-analysis.js
// is identical there and in eb12053. The fixtures contain independent arithmetic
// OHLCV examples; these hashes protect the original API values and metadata.
const legacyGoldens = [
  ["plain long", setupCandles, 1, "8f15c8c15920cbdddf15e70595f05309a02dfed62207dd0998b5a3c94aa80ab9"],
  ["plain short", setupCandles, -1, "2860ce45ee6681848623721d2d1df30ea502deba782f3d4bbcbd0d788dbea416"],
  ["pullback", pullbackCandles, 1, "fbeeed1da80536ba00092226f8833d08c9b35a89bf2a094d17533ec60bf6e35a"],
  ["rally", pullbackCandles, -1, "e8c3a6f194f711e2e455142ef58460cf453b2cf84678b273aa2e22ed3de2525e"],
  ["long retest", breakoutCandles, 1, "224828b82dca4da3067f9365d590597d05743e594ce81b65378192dabef73471"],
  ["short retest", breakoutCandles, -1, "8deec5e0bea1476eac08e3bdd72a9ea88f8a08f1129c8d0876ca1fa884ed446c"],
  ["unavailable", () => null, 1, "3c6bb65dbae2c03a0187ad0c3854d75c04d725e782e9aef99a6af24e6c7549bc"],
];

test("omitted, empty and unchanged research policy preserve every legacy output field", () => {
  const identical = {
    touchBandAtr: 0.25,
    maxConfirmationDistanceAtr: 1,
    volume: { m15MinimumRatio: 1.5, m5MinimumRatio: 1.2 },
  };
  for (const [name, factory, direction, expected] of legacyGoldens) {
    for (const overrides of [undefined, {}, { volume: {} }, identical]) {
      const report = analyze(factory({ direction }), overrides);
      assert.equal(digest(report), expected, name);
      assert.equal(report.policy, SETUP_POLICY, name);
    }
  }
});

test("confirmation distance candidates run through the same directional price detector", () => {
  for (const direction of [1, -1]) {
    const name = direction === 1 ? "LONG" : "SHORT";
    const candles = pullbackCandles({ direction });
    assert.equal(price(analyze(candles), name).status, "PASS");
    const restricted = price(analyze(candles, { maxConfirmationDistanceAtr: 0.5 }), name);
    assert.equal(restricted.status, "FAIL");
    assert.equal(restricted.reason, "confirmation_extended");
    assert.equal(price(analyze(candles, { maxConfirmationDistanceAtr: 0.75 }), name).status, "PASS");
  }
});

test("the research touch band changes actual event eligibility and reports its frozen width", () => {
  const candles = pullbackCandles();
  setBar(candles["15m"], 248, { l: 124.05 });
  const baseline = price(analyze(candles));
  assert.equal(baseline.status, "PASS");
  assert.equal(baseline.event.band, baseline.event.atr * 0.25);
  const narrow = price(analyze(candles, { touchBandAtr: 0.1 }));
  assert.equal(narrow.status, "FAIL");
  if (narrow.event) assert.equal(narrow.event.band, narrow.event.atr * 0.1);
});

test("each volume threshold independently changes expansion without changing price analysis", () => {
  const candles = pullbackCandles();
  const baseline = analyze(candles);
  assert.equal(volume(baseline).status, "PASS");
  for (const overrides of [
    { volume: { m15MinimumRatio: 1.6 } },
    { volume: { m5MinimumRatio: 1.3 } },
  ]) {
    const candidate = analyze(candles, overrides);
    assert.equal(volume(candidate).status, "FAIL");
    assert.equal(volume(candidate).reason, "volume_not_expanded");
    assert.deepEqual(price(candidate), price(baseline));
    assert.equal(candidate.policy.volume.baselineBars, 20);
    assert.equal(candidate.policy.volume.minimumPositiveBaselineBars, 16);
  }
  assert.equal(volume(analyze(candles, {
    volume: { m15MinimumRatio: 1.4, m5MinimumRatio: 1.1 },
  })).status, "PASS");
});

test("research policy is copied, deeply immutable and isolated across interleaved calls", async () => {
  const candles = pullbackCandles();
  const beforeCandles = structuredClone(candles);
  const beforePolicy = structuredClone(SETUP_POLICY);
  const overrides = { touchBandAtr: 0.2, volume: { m15MinimumRatio: 1.6 } };
  const beforeOverrides = structuredClone(overrides);
  const first = analyze(candles, overrides);
  assert.deepEqual(overrides, beforeOverrides);
  assert.notEqual(first.policy, overrides);
  assert.notEqual(first.policy.volume, overrides.volume);
  for (const value of [first.policy, first.policy.volume, first.policy.emaPeriods]) {
    assert.equal(Object.isFrozen(value), true);
  }
  assert.throws(() => { first.policy.volume.m15MinimumRatio = 1; }, TypeError);
  overrides.volume.m15MinimumRatio = 0.5;
  assert.equal(first.policy.volume.m15MinimumRatio, 1.6);
  const reports = await Promise.all([
    Promise.resolve().then(() => analyze(candles, { maxConfirmationDistanceAtr: 0.5 })),
    Promise.resolve().then(() => analyze(candles)),
    Promise.resolve().then(() => analyze(candles, { volume: { m5MinimumRatio: 2 } })),
  ]);
  assert.equal(price(reports[0]).status, "FAIL");
  assert.equal(price(reports[1]).status, "PASS");
  assert.equal(volume(reports[1]).status, "PASS");
  assert.equal(volume(reports[2]).status, "FAIL");
  assert.deepEqual(SETUP_POLICY, beforePolicy);
  assert.deepEqual(candles, beforeCandles);
  assert.equal(digest(analyze(candles)), legacyGoldens[2][3]);
});

test("research overrides cannot approve thresholds or enable trading even for missing data", () => {
  for (const candles of [pullbackCandles(), null]) {
    const report = buildSetupAnalysis(candles, {
      ...context, approved: true, thresholdsApproved: true, appliedToTrading: true,
    }, { touchBandAtr: 0.2 });
    assert.equal(report.closedCandlesOnly, true);
    assert.equal(report.analysisOnly, true);
    assert.equal(report.thresholdsApproved, false);
    assert.equal(report.appliedToTrading, false);
    assert.equal(report.policy.approved, false);
    assert.equal(report.policy.touchBandAtr, 0.2);
    assert.equal(report.policyVersion, "setup-shadow-research-v1");
  }
  const invalidContext = buildSetupAnalysis(null, { coin: "BTC", asOf: null }, { touchBandAtr: 0.2 });
  assert.equal(invalidContext.byDirection.LONG.pullbackOrRetest.status, "UNKNOWN");
  assert.equal(invalidContext.policy.touchBandAtr, 0.2);
  assert.equal(invalidContext.appliedToTrading, false);
});

test("policy inputs reject coercion, non-finite numbers, forbidden keys and malformed objects", () => {
  const invalid = [
    null, false, true, [], "", "0.25", 0.25, new Date(),
    { approved: true }, { thresholdsApproved: true }, { appliedToTrading: true },
    { version: "approved" }, { atrPeriod: 10 }, { emaPeriods: [10, 20] },
    { maxAdverseExcursionAtr: 2 }, { requireAllTimeframesAligned: false },
    { volume: null }, { volume: [] }, { volume: "1.5" },
    { volume: { baselineBars: 10 } }, { volume: { approved: true } },
    JSON.parse('{"__proto__":{"approved":true}}'),
  ];
  for (const value of [null, undefined, false, true, "0.2", "", [], {}, NaN, Infinity, -Infinity, 0, -0, -0.1]) {
    invalid.push({ touchBandAtr: value }, { maxConfirmationDistanceAtr: value },
      { volume: { m15MinimumRatio: value } }, { volume: { m5MinimumRatio: value } });
  }
  for (const overrides of invalid) assert.throws(() => analyze(null, overrides), TypeError);
});

test("policy numeric bounds are inclusive above zero and enforce touch below confirmation distance", () => {
  for (const overrides of [
    { touchBandAtr: 1.0001, maxConfirmationDistanceAtr: 2 },
    { maxConfirmationDistanceAtr: 3.0001 },
    { volume: { m15MinimumRatio: 5.0001 } },
    { volume: { m5MinimumRatio: 5.0001 } },
    { touchBandAtr: 0.5, maxConfirmationDistanceAtr: 0.5 },
    { touchBandAtr: 0.6, maxConfirmationDistanceAtr: 0.5 },
    { maxConfirmationDistanceAtr: 0.2 },
  ]) assert.throws(() => analyze(null, overrides), TypeError);
  const report = analyze(null, {
    touchBandAtr: 1, maxConfirmationDistanceAtr: 3,
    volume: { m15MinimumRatio: 5, m5MinimumRatio: 5 },
  });
  assert.equal(report.policy.touchBandAtr, 1);
  assert.equal(report.policy.maxConfirmationDistanceAtr, 3);
  assert.equal(report.policy.volume.m15MinimumRatio, 5);
  assert.equal(report.policy.volume.m5MinimumRatio, 5);
  assert.doesNotThrow(() => analyze(null, { touchBandAtr: Number.MIN_VALUE }));
});

test("the production signal path continues calling the detector with the fixed default policy", () => {
  const source = readFileSync(new URL("../api/signal.js", import.meta.url), "utf8");
  // The endpoint has one call and passes only candles and context. Research
  // parameters are accepted by the offline evaluator, never by this API path.
  const calls = source.match(/buildSetupAnalysis\s*\([^;]+/g);
  assert.equal(calls?.length, 1);
  assert.match(calls[0], /^buildSetupAnalysis\(nativeCandles\.candlesByInterval, setupContext\)$/);
});
