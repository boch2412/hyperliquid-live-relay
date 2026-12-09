import test from "node:test";
import assert from "node:assert/strict";
import { summarizeMethod } from "../lib/setup-sequential-metrics.js";
import { evaluateForwardOutcome } from "../lib/setup-validation.js";

const M5 = 300_000;
const NOW = Date.UTC(2026, 11, 6, 6);
const methodId = "simultaneous";
const horizon = "1h";
const outcome = (label = "TARGET_FIRST", extra = {}) => ({
  status: "READY", label, firstBarrierTime: label === "TIMEOUT" ? null : NOW + 2 * M5,
  mfeAtr: 1.2, maeAtr: 0.4, mfePct: 0.6, maePct: 0.2, ...extra,
});
function opportunity(index = 0, extra = {}) {
  return { id: `BTC:${index}`, coin: "BTC", direction: "LONG", asOf: NOW,
    detectionEndTime: NOW + 12 * M5,
    referenceOutcomes: { "1h": outcome(), "4h": outcome() },
    methods: { [methodId]: { signal: { asOf: NOW,
      outcomes: { "1h": outcome(), "4h": outcome() } }, firstUnknownTime: null } }, ...extra };
}
const run = (opportunities = [], extra = {}) => summarizeMethod({ opportunities, methodId, horizon, ...extra });
const method = (signal, firstUnknownTime = null) => ({ [methodId]: { signal, firstUnknownTime } });
const signal = (asOf = NOW, measured = outcome()) => ({ asOf, outcomes: { "1h": measured, "4h": measured } });
function freeze(value) {
  if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}

test("zero signals and zero opportunities remain UNKNOWN, never a zero rate", () => {
  const result = run();
  assert.equal(result.signalCount, 0);
  assert.equal(result.evidenceStatus, "UNKNOWN");
  for (const metric of [result.falseSignalRate, result.missedOpportunityRate]) {
    assert.equal(metric.status, "UNKNOWN");
    assert.equal(metric.value, null);
    assert.equal(metric.descriptiveValue, null);
    assert.equal(metric.denominator, 0);
  }
  assert.deepEqual(result.byCoin, {});
  assert.equal(result.mfeAtr.median, null);
});

test("one observed winner is descriptive 0/1 and excursions, not evidence of 0% false signals", () => {
  const result = run([opportunity()]);
  assert.equal(result.targetFirst, 1);
  assert.equal(result.falseSignalRate.descriptiveValue, 0);
  assert.equal(result.falseSignalRate.numerator, 0);
  assert.equal(result.falseSignalRate.denominator, 1);
  assert.equal(result.falseSignalRate.value, null);
  assert.equal(result.mfeAtr.mean, 1.2);
  assert.equal(result.maePct.median, 0.2);
  assert.equal(result.mfeAtr.evidenceStatus, "UNKNOWN");
  assert.equal(result.evidenceStatus, "UNKNOWN");
});

test("thirty complete resolved signals satisfy descriptive minima and preserve exact fractions", () => {
  const opportunities = Array.from({ length: 30 }, (_, i) => opportunity(i, {
    coin: i < 15 ? "BTC" : "SUI",
    methods: method(signal(NOW, outcome(i < 12 ? "STOP_FIRST" : "TARGET_FIRST"))),
  }));
  const result = run(opportunities, { holdoutDays: 14 });
  assert.equal(result.evidenceStatus, "EVALUABLE");
  assert.equal(result.falseSignalRate.value, 12 / 30);
  assert.equal(result.missedOpportunityRate.value, 0);
  assert.equal(result.byCoin.BTC.signalCount, 15);
  assert.equal(result.byCoin.SUI.signalCount, 15);
  assert.equal(result.byCoin.BTC.evidenceStatus, "UNKNOWN");
});

test("short holdout overrides adequate sample size for rates and excursion evidence", () => {
  const result = run(Array.from({ length: 40 }, (_, i) => opportunity(i)), { holdoutDays: 4.896 });
  assert.equal(result.falseSignalRate.value, null);
  assert.equal(result.missedOpportunityRate.value, null);
  assert.ok(result.falseSignalRate.reasons.includes("holdout_shorter_than_minimum_days"));
  assert.equal(result.mfeAtr.count, 40);
  assert.equal(result.mfeAtr.mean, 1.2);
  assert.equal(result.mfeAtr.evidenceStatus, "UNKNOWN");
});

test("missing forward history stays unknown even when a label or numeric placeholders are supplied", () => {
  const missing = outcome("STOP_FIRST", { status: "UNKNOWN", reason: "incomplete_forward_horizon" });
  const result = run([opportunity(0, { methods: method(signal(NOW, missing)) })], { minimumSamples: 1 });
  assert.equal(result.signalCount, 1);
  assert.equal(result.unknown, 1);
  assert.equal(result.stopFirst, 0);
  assert.equal(result.resolvedSignals, 0);
  assert.equal(result.mfeAtr.count, 0);
  assert.equal(result.falseSignalRate.value, null);
});

test("unknown signal outcome does not bias adequate known results into a validated rate", () => {
  const opportunities = Array.from({ length: 30 }, (_, i) => opportunity(i));
  opportunities.push(opportunity(30, { methods: method(signal(NOW, { status: "UNKNOWN" })) }));
  const result = run(opportunities);
  assert.equal(result.falseSignalRate.descriptiveValue, 0);
  assert.equal(result.falseSignalRate.value, null);
  assert.ok(result.falseSignalRate.reasons.includes("unknown_signal_outcomes"));
  assert.equal(result.mfeAtr.count, 30);
  assert.equal(result.mfeAtr.evidenceStatus, "UNKNOWN");
});

test("timeouts and ambiguous first barriers are separate and never losses", () => {
  const result = run([
    opportunity(0, { methods: method(signal(NOW, outcome("TIMEOUT"))) }),
    opportunity(1, { methods: method(signal(NOW, outcome("AMBIGUOUS"))) }),
    opportunity(2),
  ], { minimumSamples: 1 });
  assert.equal(result.targetFirst, 1);
  assert.equal(result.stopFirst, 0);
  assert.equal(result.resolvedSignals, 1);
  assert.equal(result.timeout, 1);
  assert.equal(result.ambiguous, 1);
  assert.equal(result.measuredSignals, 3);
  assert.equal(result.falseSignalRate.value, null);
  assert.equal(result.falseSignalRate.descriptiveValue, 0);
  assert.ok(result.falseSignalRate.reasons.includes("ambiguous_first_barrier_outcomes"));
  assert.equal(result.mfeAtr.count, 3);
});

test("actual dual-barrier candle from the shared evaluator remains AMBIGUOUS in the summary", () => {
  const candles = Array.from({ length: 12 }, (_, i) => {
    const t = NOW + i * M5;
    return { t, T: t + M5 - 1, s: "BTC", i: "5m", o: "100", h: "100.4", l: "99.6", c: "100" };
  });
  candles[1].h = "101.2";
  candles[1].l = "98.8";
  const actual = evaluateForwardOutcome(candles, { coin: "BTC", asOf: NOW, direction: "LONG", atr: 1, horizonMs: 12 * M5 });
  const result = run([opportunity(0, { methods: method(signal(NOW, actual)) })]);
  assert.equal(result.ambiguous, 1);
  assert.equal(result.resolvedSignals, 0);
  assert.equal(result.falseSignalRate.value, null);
  assert.equal(result.mfeAtr.mean, actual.mfeAtr);
});

test("two missed winners remain descriptive 2/2; the published rate is UNKNOWN", () => {
  const result = run([opportunity(0, { methods: method(null) }), opportunity(1, { methods: method(null) })]);
  assert.equal(result.missedOpportunities, 2);
  assert.equal(result.missedOpportunityRate.descriptiveValue, 1);
  assert.equal(result.missedOpportunityRate.value, null);
  assert.equal(result.missedOpportunityRate.denominator, 2);
});

test("unknown before a missed target is excluded rather than counted as a miss", () => {
  const result = run([
    opportunity(0, { methods: method(null, NOW + M5) }),
    opportunity(1, { methods: method(null) }),
  ], { minimumSamples: 1 });
  assert.equal(result.successfulOpportunities, 2);
  assert.equal(result.unknownSuccessfulOpportunities, 1);
  assert.equal(result.unknownBeforeTargetOpportunities, 1);
  assert.equal(result.evaluatedSuccessfulOpportunities, 1);
  assert.equal(result.missedOpportunities, 1);
  assert.equal(result.missedOpportunityRate.descriptiveValue, 1);
  assert.equal(result.missedOpportunityRate.value, null);
});

test("unknown at the target boundary is uncertain; unknown later cannot erase an observed miss", () => {
  const result = run([
    opportunity(0, { methods: method(null, NOW + 2 * M5) }),
    opportunity(1, { methods: method(null, NOW + 3 * M5) }),
  ]);
  assert.equal(result.unknownSuccessfulOpportunities, 1);
  assert.equal(result.missedOpportunities, 1);
});

test("target at or after the exclusive observation end is censored; before it is observable", () => {
  const result = run([
    opportunity(0, { detectionEndTime: NOW + 2 * M5, methods: method(null) }),
    opportunity(1, { detectionEndTime: NOW + 2 * M5 + 1, methods: method(null) }),
  ]);
  assert.equal(result.censoredSuccessfulOpportunities, 1);
  assert.equal(result.unknownSuccessfulOpportunities, 1);
  assert.equal(result.missedOpportunities, 1);
});

test("an on-time captured opportunity stays captured despite later censoring, unknowns, or its own losing result", () => {
  const result = run([opportunity(0, {
    detectionEndTime: NOW + M5,
    methods: method(signal(NOW, outcome("STOP_FIRST")), NOW),
  })], { minimumSamples: 1 });
  assert.equal(result.capturedSuccessfulOpportunities, 1);
  assert.equal(result.missedOpportunities, 0);
  assert.equal(result.unknownSuccessfulOpportunities, 0);
  assert.equal(result.stopFirst, 1);
  assert.equal(result.falseSignalRate.value, 1);
  assert.equal(result.missedOpportunityRate.value, 0);
});

test("signal at the reference target bar open counts captured; one step later is missed and evaluated at its own entry", () => {
  const result = run([
    opportunity(0, { methods: method(signal(NOW + 2 * M5)) }),
    opportunity(1, { methods: method(signal(NOW + 3 * M5, outcome("TARGET_FIRST", { firstBarrierTime: NOW + 4 * M5 }))) }),
  ], { minimumSamples: 1 });
  assert.equal(result.capturedSuccessfulOpportunities, 1);
  assert.equal(result.lateDetectedSuccessfulOpportunities, 1);
  assert.equal(result.missedOpportunities, 1);
  assert.equal(result.targetFirst, 2);
  assert.equal(result.missedOpportunityRate.value, 0.5);
});

test("unknown or ambiguous reference outcomes do not become successful opportunities or zero misses", () => {
  const result = run([
    opportunity(0, { referenceOutcomes: { "1h": { status: "UNKNOWN", label: "TARGET_FIRST" } } }),
    opportunity(1, { referenceOutcomes: { "1h": outcome("AMBIGUOUS") } }),
    opportunity(2),
  ], { minimumSamples: 1 });
  assert.equal(result.successfulOpportunities, 1);
  assert.equal(result.unknownReferenceOutcomes, 1);
  assert.equal(result.ambiguousReferenceOutcomes, 1);
  assert.equal(result.missedOpportunityRate.descriptiveValue, 0);
  assert.equal(result.missedOpportunityRate.value, null);
});

test("missing method records and impossible signal times fail closed", () => {
  const result = run([
    opportunity(0, { methods: {} }),
    opportunity(1, { methods: method(signal(NOW - M5)) }),
    opportunity(2, { methods: method(signal(NOW + 12 * M5)) }),
  ], { minimumSamples: 1 });
  assert.equal(result.invalidMethodObservations, 1);
  assert.equal(result.invalidSignals, 2);
  assert.equal(result.unknown, 2);
  assert.equal(result.unknownSuccessfulOpportunities, 3);
  assert.equal(result.missedOpportunities, 0);
});

test("malformed READY data cannot contribute to outcomes or excursions", () => {
  const result = run([
    opportunity(0, { methods: method(signal(NOW, outcome("TARGET_FIRST", { mfeAtr: null }))) }),
    opportunity(1, { methods: method(signal(NOW, outcome("TARGET_FIRST", { firstBarrierTime: NOW - M5 }))) }),
    opportunity(2, { methods: method(signal(NOW, outcome("UNRECOGNIZED"))) }),
  ]);
  assert.equal(result.unknown, 3);
  assert.equal(result.targetFirst, 0);
  assert.equal(result.mfeAtr.count, 0);
});

test("excursion quantiles use full-horizon measured values and never insert zero for missing history", () => {
  const opportunities = [1, 2, 4, 8].map((x, i) => opportunity(i, {
    methods: method(signal(NOW, outcome("TARGET_FIRST", { mfeAtr: x, maeAtr: x / 2 }))),
  }));
  opportunities.push(opportunity(4, { methods: method(signal(NOW, { status: "UNKNOWN" })) }));
  const result = run(opportunities);
  assert.equal(result.mfeAtr.count, 4);
  assert.equal(result.mfeAtr.mean, 3.75);
  assert.equal(result.mfeAtr.median, 3);
  assert.ok(Math.abs(result.mfeAtr.p90 - 6.8) < 1e-12);
  assert.equal(result.maeAtr.mean, 1.875);
});

test("summaries are deterministic and do not mutate deeply frozen inputs", () => {
  const input = freeze([opportunity(0), opportunity(1, { coin: "SUI", direction: "SHORT" })]);
  const before = JSON.stringify(input);
  const first = run(input);
  assert.deepEqual(run(input), first);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(first.byDirection, { LONG: 1, SHORT: 1 });
});

test("invalid options are rejected rather than silently returning zero-like evidence", () => {
  for (const extra of [
    { opportunities: null }, { methodId: "" }, { horizon: "unsupported" },
    { minimumSamples: 0 }, { minimumSamples: 1.5 }, { holdoutDays: NaN },
    { holdoutDays: -1 }, { minHoldoutDays: -1 },
  ]) assert.throws(() => run([], extra), /invalid_sequential_summary_options/);
});
