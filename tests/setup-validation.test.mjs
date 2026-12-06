import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateForwardOutcome, runSetupValidation, VALIDATION_CANDIDATES,
} from "../lib/setup-validation.js";
import { pullbackCandles, SETUP_PERIODS } from "./helpers/setup-fixtures.mjs";

const M5 = 300_000;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 6, 6);
const context = { coin: "BTC", asOf: NOW, direction: "LONG", atr: 1, horizonMs: HOUR };

function bar(t, extra = {}) {
  return { t, T: t + M5 - 1, s: "BTC", i: "5m",
    o: "100", h: "100.4", l: "99.6", c: "100.2", v: "10", ...extra };
}

function future(extra = {}) {
  return Array.from({ length: 12 }, (_, index) => bar(NOW + index * M5, extra));
}

function mirrored(rows) {
  return rows.map(row => ({ ...row,
    o: String(200 - Number(row.o)), h: String(200 - Number(row.l)),
    l: String(200 - Number(row.h)), c: String(200 - Number(row.c)),
  }));
}

function almost(actual, expected) {
  assert.ok(Number.isFinite(actual), String(actual));
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
}

// Synthetic replay fixture only. The initial independent arithmetic pattern
// is known to pass; subsequent rows supply causal history and forward outcomes.
function replayDataset({ hours = 12, coin = "BTC" } = {}) {
  const endTime = NOW + hours * HOUR;
  const frames = pullbackCandles({ coin, asOf: NOW });
  for (const [interval, duration] of Object.entries(SETUP_PERIODS)) {
    const previous = frames[interval].at(-1);
    let index = 0;
    for (let t = previous.T + 1; t + duration <= endTime; t += duration) {
      const open = Number(previous.c) + index * 0.02;
      const close = open + 0.02;
      frames[interval].push({ t, T: t + duration - 1, s: coin, i: interval,
        o: String(open), h: String(close + 0.1), l: String(open - 0.1),
        c: String(close), v: "10" });
      index += 1;
    }
  }
  return { schemaVersion: 1, source: "hyperliquid", collectedAt: endTime + HOUR,
    requested: { startTime: NOW, endTime },
    coins: { [coin]: { candlesByInterval: frames, errors: [] } } };
}

const run = (dataset, extra = {}) => runSetupValidation(dataset, { coins: ["BTC"], ...extra });
const metric = (period, id = "baseline", channel = "joint", horizon = "4h") =>
  period.candidates[id][channel].byHorizon[horizon];

test("forward measurement starts at the next 5m open and ignores past and beyond-horizon extremes", () => {
  const rows = future();
  const result = evaluateForwardOutcome([
    bar(NOW - M5, { o: "500", h: "999", l: "1", c: "700" }),
    ...rows,
    bar(NOW + HOUR, { o: "100", h: "999", l: "1", c: "700" }),
  ], context);
  assert.equal(result.status, "READY");
  assert.equal(result.label, "TIMEOUT");
  almost(result.mfeAtr, 0.4);
  almost(result.maeAtr, 0.4);
  almost(result.mfePct, 0.4);
  almost(result.maePct, 0.4);
  almost(result.terminalReturnPct, 0.2);
});

test("first-barrier outcomes preserve LONG/SHORT symmetry and report full-horizon excursions", () => {
  const rows = future();
  rows[1] = bar(NOW + M5, { o: "100.2", h: "101.2", l: "100.1", c: "101" });
  rows[5] = bar(NOW + 5 * M5, { o: "100", h: "103", l: "98", c: "100" });
  for (const [candles, direction] of [[rows, "LONG"], [mirrored(rows), "SHORT"]]) {
    const result = evaluateForwardOutcome(candles, { ...context, direction });
    assert.equal(result.status, "READY");
    assert.equal(result.label, "TARGET_FIRST");
    almost(result.mfeAtr, 3);
    almost(result.maeAtr, 2);
    almost(result.mfePct, 3);
    almost(result.maePct, 2);
    almost(result.terminalReturnPct, 0.2);
  }
});

test("an adverse barrier reached before a later recovery remains a false signal", () => {
  const rows = future();
  rows[1] = bar(NOW + M5, { o: "100.2", h: "100.3", l: "98.8", c: "99" });
  rows[2] = bar(NOW + 2 * M5, { o: "99", h: "102", l: "99", c: "101.5" });
  assert.equal(evaluateForwardOutcome(rows, context).label, "STOP_FIRST");
  assert.equal(evaluateForwardOutcome(mirrored(rows), { ...context, direction: "SHORT" }).label, "STOP_FIRST");
});

test("a candle crossing both barriers without known order is AMBIGUOUS", () => {
  const rows = future();
  rows[1] = bar(NOW + M5, { o: "100.2", h: "101.1", l: "98.9", c: "101" });
  assert.equal(evaluateForwardOutcome(rows, context).label, "AMBIGUOUS");
  assert.equal(evaluateForwardOutcome(mirrored(rows), { ...context, direction: "SHORT" }).label, "AMBIGUOUS");
});

test("a barrier already crossed by the candle open takes precedence over its later high and low", () => {
  const rows = future();
  rows[1] = bar(NOW + M5, { o: "102", h: "102.1", l: "98", c: "99" });
  assert.equal(evaluateForwardOutcome(rows, context).label, "TARGET_FIRST");
  rows[1] = bar(NOW + M5, { o: "98", h: "102", l: "97.9", c: "101" });
  assert.equal(evaluateForwardOutcome(rows, context).label, "STOP_FIRST");
});

test("missing entry or later prices stay UNKNOWN even if a target was already touched", () => {
  const rows = future();
  rows[1] = bar(NOW + M5, { o: "100.2", h: "101.2", l: "100.1", c: "101" });
  for (const candles of [rows.slice(1), rows.slice(0, -1), rows.filter((_, index) => index !== 6)]) {
    const result = evaluateForwardOutcome(candles, context);
    assert.equal(result.status, "UNKNOWN");
    assert.equal(result.mfeAtr, null);
    assert.equal(result.maeAtr, null);
  }
});

test("duplicate observations are harmless only when all OHLC identity values agree", () => {
  const rows = future();
  assert.equal(evaluateForwardOutcome([...rows, { ...rows[3] }], context).status, "READY");
  assert.equal(evaluateForwardOutcome([...rows, { ...rows[3], h: "150" }], context).status, "UNKNOWN");
});

test("forward prices reject wrong market, timeframe, boundaries and invalid OHLC", () => {
  for (const extra of [
    { s: "SUI" }, { i: "15m" }, { T: NOW + M5 },
    { o: null }, { h: "99" }, { l: "101" }, { c: "NaN" },
  ]) {
    const rows = future();
    rows[0] = { ...rows[0], ...extra };
    assert.equal(evaluateForwardOutcome(rows, context).status, "UNKNOWN", JSON.stringify(extra));
  }
});

test("forward results do not modify supplied candles or rely on their source order", () => {
  const rows = future().reverse();
  const before = structuredClone(rows);
  assert.equal(evaluateForwardOutcome(rows, context).status, "READY");
  assert.deepEqual(rows, before);
});

test("invalid outcome context remains UNKNOWN with null measurements", () => {
  for (const extra of [
    { asOf: NOW + 1 }, { direction: "NEUTRAL" }, { atr: null },
    { atr: 0 }, { atr: Infinity }, { horizonMs: M5 - 1 }, { horizonMs: NaN },
  ]) {
    const result = evaluateForwardOutcome(future(), { ...context, ...extra });
    assert.equal(result.status, "UNKNOWN");
    assert.equal(result.label, null);
    assert.equal(result.mfeAtr, null);
    assert.equal(result.maeAtr, null);
  }
});

test("the replay uses one common union of price opportunities for all nine policy comparisons", () => {
  const report = run(replayDataset({ hours: 13 }));
  assert.equal(VALIDATION_CANDIDATES.length, 9);
  assert.equal(report.training.opportunities.count, 1);
  for (const candidate of VALIDATION_CANDIDATES) {
    for (const channel of ["priceOnly", "joint"]) {
      assert.equal(metric(report.training, candidate.id, channel).successfulOpportunities, 1);
    }
  }
  assert.equal(metric(report.training).signalCount, 1);
  assert.equal(metric(report.training, "volume_15m_1_75", "joint").signalCount, 0);
  assert.equal(metric(report.training, "volume_15m_1_75", "joint").missedOpportunityRate, 1);
  assert.equal(metric(report.training, "volume_15m_1_75", "priceOnly").signalCount, 1);
  assert.equal(metric(report.training, "volume_15m_1_75", "priceOnly").missedOpportunityRate, 0);
  assert.ok(report.training.candidates.baseline.rawDecisionCounts.priceOnly.PASS > 1);
  assert.equal(metric(report.training, "baseline", "priceOnly").signalCount, 1,
    "repeated five-minute PASS observations must not become independent samples");
});

test("warmup, last complete forward horizon and four-hour split purge are enforced", () => {
  const dataset = replayDataset();
  const report = run(dataset);
  assert.equal(report.coverage.commonPeriod.startTime, NOW);
  assert.equal(report.split.boundary % M5, 0);
  assert.equal(report.split.training.endTime, report.split.boundary - 4 * HOUR);
  assert.equal(report.split.holdout.startTime, report.split.boundary);
  assert.equal(report.coverage.commonPeriod.endTime - M5 + 4 * HOUR, dataset.requested.endTime);
  assert.equal(report.split.sameBoundariesForAllCoins, true);
  for (const [name, period] of [["training", report.training], ["holdout", report.holdout]]) {
    for (const event of period.events) {
      for (const candidate of Object.values(event.candidates)) {
        for (const channel of ["priceOnly", "joint"]) {
          const signal = candidate[channel];
          if (!signal) continue;
          assert.ok(signal.asOf >= period.period.startTime && signal.asOf < period.period.endTime);
          for (const outcome of Object.values(signal.outcomes)) {
            assert.ok(outcome.completionTime < dataset.requested.endTime);
            if (name === "training") assert.ok(outcome.completionTime < report.split.boundary);
          }
        }
      }
    }
  }
});

test("retained history, rather than an unavailable requested lookback, determines the chronological split", () => {
  const dataset = replayDataset();
  dataset.requested.startTime -= 90 * 24 * HOUR;
  const report = run(dataset);
  assert.equal(report.coverage.commonPeriod.startTime, NOW);
  assert.equal(report.coverage.missingRequestedHistoryMs, 90 * 24 * HOUR);
  assert.ok(report.split.boundary > NOW);
  assert.ok(report.training.dataQuality.decisionPoints > 0);
});

test("changing only holdout candles cannot change training observations, scores or candidate selection", () => {
  const dataset = replayDataset();
  const baseline = run(dataset);
  const changed = structuredClone(dataset);
  for (const rows of Object.values(changed.coins.BTC.candlesByInterval)) {
    for (const row of rows) {
      if (row.t < baseline.split.boundary) continue;
      Object.assign(row, { o: "1000", h: "1002", l: "998", c: "999", v: "1000000" });
    }
  }
  const candidate = run(changed);
  assert.deepEqual(candidate.split, baseline.split);
  assert.deepEqual(candidate.training, baseline.training);
  assert.deepEqual(candidate.selection.candidateScores, baseline.selection.candidateScores);
  assert.equal(candidate.selection.selectedCandidateId, baseline.selection.selectedCandidateId);
  assert.equal(candidate.selection.selectionPeriod, "training_only");
});

test("future OHLCV changes do not enter an earlier decision or its fixed ATR", () => {
  const dataset = replayDataset();
  const before = run(dataset).training.events[0];
  for (const rows of Object.values(dataset.coins.BTC.candlesByInterval)) {
    for (const row of rows) {
      if (row.t < NOW + M5) continue;
      Object.assign(row, { o: "124.3", h: "160", l: "90", c: "124.3", v: "10000000" });
    }
  }
  const after = run(dataset).training.events[0];
  assert.equal(after.asOf, NOW);
  assert.equal(after.atr, before.atr);
  for (const id of VALIDATION_CANDIDATES.map(candidate => candidate.id)) {
    for (const channel of ["priceOnly", "joint"]) {
      const a = after.candidates[id][channel];
      const b = before.candidates[id][channel];
      if (b?.asOf !== NOW) continue;
      assert.equal(a?.asOf, NOW, id);
      assert.equal(a?.kind, b.kind, id);
      assert.equal(a?.eventTouchTime, b.eventTouchTime, id);
      assert.equal(a?.atr, b.atr, id);
    }
  }
});

test("missing volume preserves price outcomes and cannot be counted as a known missed opportunity", () => {
  const dataset = replayDataset();
  for (const interval of ["15m", "5m"]) {
    for (const row of dataset.coins.BTC.candlesByInterval[interval]) row.v = null;
  }
  const report = run(dataset);
  assert.equal(metric(report.training, "baseline", "priceOnly").signalCount, 1);
  const joint = metric(report.training);
  assert.equal(joint.signalCount, 0);
  assert.equal(joint.falseSignalRate, null);
  assert.equal(joint.missedOpportunities, 0);
  assert.equal(joint.unknownSuccessfulOpportunities, 1);
  assert.equal(joint.evaluatedSuccessfulOpportunities, 0);
  assert.equal(joint.missedOpportunityRate, null);
  assert.equal(report.training.dataQuality.priceUnknownPoints, 0);
  assert.ok(report.training.dataQuality.volumeUnknownPoints > 0);
  assert.ok(report.insufficientData.includes("unknown_decision_windows_present"));
  assert.ok(report.insufficientData.includes("unknown_joint_decision_windows_present"));
});

test("a late volume confirmation cannot claim a common opportunity after its target already printed", () => {
  const dataset = replayDataset();
  const rows = dataset.coins.BTC.candlesByInterval["5m"];
  rows.find(row => row.t === NOW - M5).v = "10";
  // This opening gap lowers the common entry. The target prints in this bar,
  // while its completed volume can first be known at NOW + M5.
  Object.assign(rows.find(row => row.t === NOW), {
    o: "124.05", h: "124.6", l: "123.9", c: "124.4", v: "30",
  });
  const report = run(dataset);
  const event = report.training.events[0];
  assert.equal(event.outcomes["4h"].firstBarrierTime, NOW);
  assert.equal(event.candidates.baseline.joint.asOf, NOW + M5);
  const joint = metric(report.training);
  assert.equal(joint.signalCount, 1, "the delayed signal retains its own separate forward result");
  assert.equal(joint.capturedSuccessfulOpportunities, 0);
  assert.equal(joint.lateDetectedSuccessfulOpportunities, 1);
  assert.equal(joint.missedOpportunities, 1);
  assert.equal(joint.missedOpportunityRate, 1);
});

test("data becoming unknown only after the common target cannot erase a known missed opportunity", () => {
  const dataset = replayDataset();
  const rows = dataset.coins.BTC.candlesByInterval["5m"];
  rows.find(row => row.t === NOW - M5).v = "10";
  Object.assign(rows.find(row => row.t === NOW), {
    o: "124.05", h: "124.6", l: "123.9", c: "124.4", v: null,
  });
  const report = run(dataset);
  const event = report.training.events[0];
  assert.equal(event.outcomes["4h"].firstBarrierTime, NOW);
  assert.equal(event.candidates.baseline.firstUnknownTime.joint, NOW + M5);
  const joint = metric(report.training);
  assert.equal(joint.signalCount, 0);
  assert.equal(joint.unknownSuccessfulOpportunities, 0);
  assert.equal(joint.missedOpportunities, 1);
  assert.equal(joint.missedOpportunityRate, 1);
});

test("a missing historical candle remains UNKNOWN instead of becoming a losing or missed trade", () => {
  const dataset = replayDataset();
  const rows = dataset.coins.BTC.candlesByInterval["5m"];
  dataset.coins.BTC.candlesByInterval["5m"] = rows.filter(row => row.t !== NOW - 10 * M5);
  const report = run(dataset);
  assert.ok(report.training.dataQuality.unknownPoints > 0);
  assert.equal(metric(report.training).signalCount, 0);
  assert.equal(metric(report.training).falseSignalRate, null);
  assert.equal(metric(report.training).missedOpportunityRate, null);

  // A later missing row lies after every training decision but inside its
  // first signal's forward horizon: the decision remains known, its outcome
  // does not. This needs its own evidence gate, independent of source windows.
  const missingFuture = replayDataset();
  missingFuture.coins.BTC.candlesByInterval["5m"] =
    missingFuture.coins.BTC.candlesByInterval["5m"].filter(row => row.t !== NOW + 3 * HOUR);
  const futureReport = run(missingFuture);
  assert.equal(futureReport.training.dataQuality.unknownPoints, 0);
  assert.equal(metric(futureReport.training).signalCount, 1);
  assert.equal(metric(futureReport.training).unknown, 1);
  assert.equal(metric(futureReport.training).falseSignalRate, null);
  assert.equal(metric(futureReport.training).missedOpportunityRate, null);
  assert.equal(futureReport.training.opportunities.unknownOutcomesByHorizon["4h"], 1);
  assert.ok(futureReport.insufficientData.includes("unknown_forward_outcomes_present"));
});

test("unavailable requested coins and insufficient warmup remain explicit and prevent promotion", () => {
  const dataset = replayDataset();
  const partial = runSetupValidation(dataset);
  assert.equal(partial.status, "UNKNOWN");
  assert.deepEqual(partial.coverage.unavailableCoins, ["SUI", "SOL", "HYPE", "NEAR"]);
  assert.equal(partial.coverage.commonPeriodScope, "available_coins_only_provisional");
  assert.ok(partial.insufficientData.includes("one_or_more_requested_coins_unavailable"));
  dataset.coins.BTC.candlesByInterval["4h"] = dataset.coins.BTC.candlesByInterval["4h"].slice(0, 249);
  const insufficient = run(dataset);
  assert.equal(insufficient.coverage.commonPeriod, null);
  assert.equal(insufficient.training.dataQuality.decisionPoints, 0);
  assert.equal(insufficient.status, "UNKNOWN");
  assert.equal(insufficient.selection.decision, "RETAIN_BASELINE_INSUFFICIENT_EVIDENCE");
  assert.equal(insufficient.appliedToTrading, false);
});

test("collection time caps the evaluation and short samples retain the existing baseline", () => {
  const dataset = replayDataset();
  dataset.collectedAt = NOW + 10 * HOUR;
  const report = run(dataset);
  assert.equal(report.coverage.commonPeriod.endTime - M5 + 4 * HOUR, dataset.collectedAt);
  assert.equal(report.status, "UNKNOWN");
  assert.ok(report.insufficientData.includes("holdout_shorter_than_14_days"));
  assert.ok(report.insufficientData.includes("insufficient_training_evidence"));
  assert.equal(report.selection.decision, "RETAIN_BASELINE_INSUFFICIENT_EVIDENCE");
  assert.equal(report.analysisOnly, true);
  assert.equal(report.thresholdsApproved, false);
  assert.equal(report.appliedToTrading, false);
});

test("all five coins share the same clock boundaries even when retained histories start differently", () => {
  const dataset = replayDataset();
  for (const coin of ["SUI", "SOL", "HYPE", "NEAR"]) {
    dataset.coins[coin] = replayDataset({ coin }).coins[coin];
  }
  dataset.coins.SUI.candlesByInterval["5m"].splice(0, 2);
  const report = runSetupValidation(dataset);
  assert.equal(report.coverage.allRequestedCoinsAvailable, true);
  assert.equal(report.coverage.commonPeriodScope, "all_requested_coins");
  assert.equal(report.coverage.commonPeriod.startTime, NOW + 2 * M5);
  for (const period of [report.training, report.holdout]) {
    const lengths = Object.values(period.dataQuality.byCoin).map(row => row.decisionPoints);
    assert.equal(lengths.length, 5);
    assert.equal(new Set(lengths).size, 1);
  }
});

test("research options reject undeclared tuning knobs and malformed coin/event selections", () => {
  for (const options of [
    null, [], "BTC", { minTrainingSignals: 0 }, { candidate: "distance_1_25" },
    { coins: [] }, { coins: ["BTC", "BTC"] }, { coins: ["DOGE"] },
    { coins: "BTC" }, { coins: [" BTC"] }, { coins: [null] },
    { includeEvents: 0 }, { includeEvents: "false" },
  ]) assert.throws(() => runSetupValidation(null, options), TypeError);
  const report = runSetupValidation(null, { coins: ["BTC"], includeEvents: false });
  assert.equal(report.status, "UNKNOWN");
  assert.equal(Object.hasOwn(report.training, "events"), false);
  assert.equal(Object.hasOwn(report.holdout, "events"), false);
});

test("invalid dataset metadata produces an empty UNKNOWN report before any candle replay", () => {
  const dataset = replayDataset();
  for (const broken of [
    null,
    { ...dataset, schemaVersion: 2 },
    { ...dataset, requested: { startTime: null, endTime: dataset.requested.endTime } },
    { ...dataset, requested: { startTime: NOW, endTime: NOW } },
    { ...dataset, requested: { startTime: NOW, endTime: -1 } },
    { ...dataset, requested: { startTime: NOW, endTime: Infinity } },
  ]) {
    const report = run(broken);
    assert.equal(report.status, "UNKNOWN");
    assert.equal(report.coverage.commonPeriod, null);
    assert.equal(report.training.dataQuality.decisionPoints, 0);
    assert.equal(report.holdout.dataQuality.decisionPoints, 0);
    assert.equal(report.selection.appliedToTrading, false);
    assert.ok(report.insufficientData.some(reason =>
      ["unsupported_dataset_schema", "invalid_requested_period"].includes(reason)));
  }
});

test("a common target after the observation window ends is censored rather than a known miss", () => {
  const report = run(replayDataset());
  const event = report.training.events[0];
  assert.ok(event.outcomes["4h"].firstBarrierTime >= event.detectionEndTime);
  const restricted = metric(report.training, "volume_15m_1_75");
  assert.equal(restricted.signalCount, 0);
  assert.equal(restricted.censoredSuccessfulOpportunities, 1);
  assert.equal(restricted.unknownSuccessfulOpportunities, 1);
  assert.equal(restricted.missedOpportunities, 0);
  assert.equal(restricted.missedOpportunityRate, null);
  assert.equal(metric(report.training).capturedSuccessfulOpportunities, 1,
    "a signal already observed in time remains captured");
});
