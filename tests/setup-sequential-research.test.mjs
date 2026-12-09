import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { observeSetupAt, runSequentialResearch } from '../lib/setup-sequential-research.js';
import { SETUP_POLICY, buildSetupAnalysis } from '../lib/setup-analysis.js';
import { VALIDATION_CANDIDATES } from '../lib/setup-validation.js';
import { SEQUENTIAL_METHODS } from '../lib/setup-sequential-state.js';
import { pullbackCandles, SETUP_PERIODS } from './helpers/setup-fixtures.mjs';

const NOW = Date.UTC(2026, 11, 6, 6);
const STEP = SETUP_PERIODS['5m'];
const HOUR = SETUP_PERIODS['1h'];

function appendThrough(frames, endTime, coin = 'BTC') {
  for (const [interval, duration] of Object.entries(SETUP_PERIODS)) {
    const previous = frames[interval].at(-1);
    let index = 0;
    for (let t = previous.T + 1; t + duration <= endTime; t += duration) {
      const open = Number(previous.c) + index * 0.02;
      const close = open + 0.02;
      frames[interval].push({ t, T: t + duration - 1, s: coin, i: interval,
        o: String(open), h: String(close + 0.1), l: String(open - 0.1),
        c: String(close), v: '10' });
      index += 1;
    }
  }
  return frames;
}

function dataset() {
  const endTime = NOW + 10 * HOUR;
  return { schemaVersion: 1, source: 'hyperliquid', collectedAt: endTime + 6 * HOUR,
    requested: { startTime: NOW, endTime },
    coins: { BTC: { candlesByInterval: appendThrough(pullbackCandles({ asOf: NOW }), endTime), errors: [] } } };
}

const run = (input, options = {}) => runSequentialResearch(input, { coins: ['BTC'], ...options });
const observe = (frames, context = { coin: 'BTC', asOf: NOW }) => observeSetupAt(frames, context);
function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
function observableResearch(report) {
  return { split: report.split, training: report.training, holdout: report.holdout,
    lagDiagnostics: report.lagDiagnostics, selection: report.selection };
}

test('bounded observations reuse the unchanged detector for the same completed history', () => {
  const frames = pullbackCandles({ asOf: NOW });
  const result = observe(frames);
  assert.deepEqual(result.report, buildSetupAnalysis(frames, { coin: 'BTC', asOf: NOW }));
  assert.equal(result.report.byDirection.LONG.pullbackOrRetest.status, 'PASS');
  assert.equal(result.report.byDirection.LONG.volumeExpansion.status, 'PASS');
  assert.equal(result.last5m.closeTime, NOW - 1);
});

test('appending and changing future completed candles leaves earlier observations unchanged for all nine policies', () => {
  const frames = pullbackCandles({ asOf: NOW });
  const appended = appendThrough(structuredClone(frames), NOW + 8 * HOUR);
  for (const [interval, rows] of Object.entries(appended)) {
    const future = rows.filter(row => row.T >= NOW);
    for (const row of future) Object.assign(row, { o: '9', h: '9000', l: '0.1', c: '8000', v: '999999' });
    assert.ok(future.length > 0, interval);
  }
  for (const candidate of VALIDATION_CANDIDATES) {
    assert.deepEqual(
      observeSetupAt(appended, { coin: 'BTC', asOf: NOW }, candidate.overrides),
      observeSetupAt(frames, { coin: 'BTC', asOf: NOW }, candidate.overrides),
      candidate.id,
    );
  }
});

test('currently open 15m and 4h candles are excluded even if their future values would reverse the signal', () => {
  const asOf = NOW + STEP;
  const frames = pullbackCandles({ asOf });
  const expected = observe(frames, { coin: 'BTC', asOf });
  const altered = structuredClone(frames);
  for (const interval of ['15m', '4h']) {
    const duration = SETUP_PERIODS[interval];
    const t = Math.floor(asOf / duration) * duration;
    assert.ok(t < asOf && t + duration > asOf);
    altered[interval].push({ t, T: t + duration - 1, s: 'BTC', i: interval,
      o: '100', h: '999999', l: '0.001', c: '0.002', v: '1000000000' });
  }
  assert.deepEqual(observe(altered, { coin: 'BTC', asOf }), expected);
});

test('future bad OHLC and wrong-identity rows cannot poison a past observation when their times are known', () => {
  const frames = pullbackCandles({ asOf: NOW });
  const expected = observe(frames);
  for (const [interval, duration] of Object.entries(SETUP_PERIODS)) {
    const t = Math.ceil(NOW / duration) * duration;
    frames[interval].push({ t, T: t + duration - 1, s: 'WRONG', i: 'bad',
      o: 'NaN', h: '-1', l: '999', c: '0', v: 'bad' });
  }
  assert.deepEqual(observe(frames), expected);
});

test('identical duplicates are harmless but conflicting duplicates remain UNKNOWN', () => {
  const frames = pullbackCandles({ asOf: NOW });
  const expected = observe(frames);
  frames['5m'].push({ ...frames['5m'].at(-1) });
  assert.deepEqual(observe(frames), expected);
  frames['5m'].at(-1).c = '124.31';
  const result = observe(frames);
  assert.equal(result.report.source.timeframes['5m'].status, 'UNKNOWN');
  assert.equal(result.report.byDirection.LONG.pullbackOrRetest.status, 'UNKNOWN');
  assert.equal(result.last5m, null);
});

test('missing, malformed and absent completed history remains UNKNOWN rather than a negative setup', () => {
  const mutations = [
    frames => { frames['15m'].splice(200, 1); },
    frames => { frames['5m'][220].h = '0.1'; },
    frames => { frames['4h'].push({ ...frames['4h'].at(-1), t: 'unknown' }); },
    frames => { delete frames['1h']; },
  ];
  for (const mutate of mutations) {
    const frames = pullbackCandles({ asOf: NOW });
    mutate(frames);
    const result = observe(frames);
    assert.equal(result.report.byDirection.LONG.pullbackOrRetest.status, 'UNKNOWN');
    assert.ok(Object.values(result.report.source.timeframes).some(frame => frame.status === 'UNKNOWN'));
  }
});

test('bad volume is independent of valid price evidence and stays UNKNOWN', () => {
  const frames = pullbackCandles({ asOf: NOW });
  delete frames['5m'].at(-1).v;
  const result = observe(frames);
  assert.equal(result.report.byDirection.LONG.pullbackOrRetest.status, 'PASS');
  assert.equal(result.report.byDirection.LONG.volumeExpansion.status, 'UNKNOWN');
});

test('non-Hyperliquid sources and incomplete metadata do not run an evaluable replay', () => {
  const invalidInputs = [
    { source: 'unknown-provider' }, { schemaVersion: 2 }, { collectedAt: null },
    { requested: {} }, { requested: { startTime: NOW, endTime: NOW } },
  ];
  for (const overrides of invalidInputs) {
    const result = run({ ...dataset(), ...overrides });
    assert.equal(result.status, 'UNKNOWN');
    assert.equal(result.coverage.commonPeriod, null);
    assert.equal(result.training.decisionPoints, 0);
    assert.equal(result.holdout.decisionPoints, 0);
    assert.equal(result.lagDiagnostics.length, 0);
    assert.equal(result.selection.selectedMethod, null);
    assert.equal(result.training.opportunities.length, 0);
    assert.equal(result.holdout.opportunities.length, 0);
  }
});

test('the nine fixed policies and seven methods remain research-only with insufficient sample evidence UNKNOWN', () => {
  const result = run(dataset());
  assert.equal(result.executionStatus, 'COMPLETED');
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.analysisOnly, true);
  assert.equal(result.appliedToTrading, false);
  assert.equal(result.thresholdsApproved, false);
  assert.equal(result.candidatePolicies.length, 9);
  assert.equal(result.methods.length, 7);
  assert.deepEqual(result.methods.map(item => item.id), SEQUENTIAL_METHODS.map(item => item.id));
  assert.equal(result.training.opportunities.length, 1, 'fixture must exercise real detection, not only zero rows');
  assert.equal(Object.keys(result.training.methodMetrics).length, 63);
  assert.equal(Object.keys(result.holdout.methodMetrics).length, 63);
  assert.ok(result.split.holdoutDays < 14);
  assert.ok(result.insufficientData.includes('holdout_shorter_than_14_days'));
  for (const phase of [result.training, result.holdout]) {
    for (const metrics of Object.values(phase.methodMetrics)) {
      for (const metric of Object.values(metrics)) {
        assert.equal(metric.evidenceStatus, 'UNKNOWN');
        assert.equal(metric.falseSignalRate.value, null);
        assert.equal(metric.missedOpportunityRate.value, null);
        assert.equal(metric.mfeAtr.evidenceStatus, 'UNKNOWN');
        assert.equal(metric.maeAtr.evidenceStatus, 'UNKNOWN');
      }
    }
  }
  assert.equal(result.selection.selectedMethod, null);
  assert.equal(result.selection.selectedCandidate, null);
  assert.equal(result.split.holdoutPreviouslyInspected, true);
});

test('chronological training and holdout keep the four-hour purge and complete forward horizon', () => {
  const result = run(dataset());
  assert.equal(result.split.purgeMs, 4 * HOUR);
  assert.equal(result.split.holdout.startTime - result.split.training.endTime, 4 * HOUR);
  assert.equal(result.split.sameBoundariesForAllCoins, true);
  for (const phase of [result.training, result.holdout]) {
    for (const opportunity of phase.opportunities) {
      assert.ok(opportunity.asOf >= phase.period.startTime && opportunity.asOf < phase.period.endTime);
      for (const target of Object.values(opportunity.methods)) {
        if (!target.signal) continue;
        assert.ok(target.signal.asOf >= opportunity.asOf && target.signal.asOf < opportunity.detectionEndTime);
        assert.ok(target.signal.outcomes['4h'].completionTime < result.coverage.requested.endTime);
      }
    }
  }
});

test('completed future rows beyond requested end do not change replay decisions, outcomes or lag diagnostics', () => {
  const input = dataset();
  const expected = run(input);
  const appended = structuredClone(input);
  appendThrough(appended.coins.BTC.candlesByInterval, input.collectedAt);
  for (const rows of Object.values(appended.coins.BTC.candlesByInterval)) {
    for (const row of rows) {
      if (row.t < input.requested.endTime) continue;
      Object.assign(row, { o: '50', h: '900', l: '0.1', c: '800', v: '99999' });
    }
  }
  const actual = run(appended);
  assert.deepEqual(observableResearch(actual), observableResearch(expected));
  for (const event of actual.lagDiagnostics) {
    assert.ok(event.timeline.every(row => row.asOf <= input.requested.endTime));
    assert.equal(event.usedForSignalDecisions, false);
    assert.equal(event.descriptiveOnly, true);
  }
});

test('collection clock independently truncates a later requested end', () => {
  const input = dataset();
  const expected = run({ ...input, collectedAt: input.requested.endTime });
  const appended = structuredClone(input);
  appendThrough(appended.coins.BTC.candlesByInterval, input.collectedAt);
  appended.collectedAt = input.requested.endTime;
  appended.requested.endTime = input.collectedAt;
  const actual = run(appended);
  assert.deepEqual(observableResearch(actual), observableResearch(expected));
});

test('changing future prices can change later measured outcomes but cannot alter the already-fixed first decision', () => {
  const input = dataset();
  const expected = run(input);
  const changed = structuredClone(input);
  const row = changed.coins.BTC.candlesByInterval['5m'].find(item => item.t === NOW + STEP);
  Object.assign(row, { h: '200', l: '50' });
  const actual = run(changed);
  const early = report => Object.fromEntries(Object.entries(report.training.opportunities[0].methods)
    .filter(([, entry]) => entry.signal?.asOf === NOW).map(([key, entry]) => {
      const { outcomes, ...decision } = entry.signal;
      return [key, decision];
    }));
  assert.ok(Object.keys(early(expected)).length > 0);
  assert.deepEqual(early(actual), early(expected));
  assert.notDeepEqual(actual.training.opportunities[0].referenceOutcomes, expected.training.opportunities[0].referenceOutcomes);
  assert.equal(actual.training.opportunities[0].referenceOutcomes['1h'].label, 'AMBIGUOUS');
});

test('missing saved data stays visible in replay diagnostics and cannot produce a successful zero-loss claim', () => {
  const input = dataset();
  input.coins.BTC.candlesByInterval['5m'].splice(220, 1);
  const result = run(input);
  assert.equal(result.status, 'UNKNOWN');
  assert.ok(result.holdout.diagnostics.baseline.raw.price.UNKNOWN > 0);
  assert.ok(result.insufficientData.includes('unknown_decision_windows_present'));
  for (const metrics of Object.values(result.holdout.methodMetrics)) {
    assert.equal(metrics['4h'].falseSignalRate.value, null);
  }
});

test('entirely unavailable volume yields UNKNOWN condition pass rates instead of an observed zero', () => {
  const input = dataset();
  for (const row of input.coins.BTC.candlesByInterval['5m']) delete row.v;
  const result = run(input);
  for (const phase of [result.training, result.holdout]) {
    const diagnostic = phase.diagnostics.baseline;
    assert.ok(diagnostic.decisionPoints > 0);
    assert.equal(diagnostic.raw.volume.UNKNOWN, diagnostic.decisionPoints);
    assert.deepEqual(diagnostic.conditionCounts.volume5Ratio,
      { PASS: 0, FAIL: 0, UNKNOWN: diagnostic.decisionPoints });
    assert.equal(diagnostic.passRates.volume5Ratio.status, 'UNKNOWN');
    assert.equal(diagnostic.passRates.volume5Ratio.value, null);
    assert.equal(diagnostic.passRates.volume5Ratio.descriptiveValue, null);
    assert.equal(diagnostic.passRates.volume5Ratio.denominator, 0);
  }
  const conditional = result.training.diagnostics.baseline.conditionalRates.jointGivenPricePass;
  assert.ok(result.training.diagnostics.baseline.conditions.pricePass > 0);
  assert.equal(conditional.status, 'UNKNOWN');
  assert.equal(conditional.value, null);
});

test('unobserved leading-volume history at a period boundary cannot be classified as a known miss', () => {
  const result = run(dataset());
  const key = 'touch_0_15/volume_then_price_15m';
  const opportunity = result.training.opportunities[0];
  assert.equal(opportunity.methods[key].firstUnknownTime, result.training.period.startTime);
  assert.ok(result.training.rawMethods[key].reasons.pre_period_volume_history_not_observed > 0);
  const metrics = result.training.methodMetrics[key]['4h'];
  assert.equal(metrics.missedOpportunities, 0);
  assert.equal(metrics.missedOpportunityRate.value, null);
});

test('replay is deterministic and leaves the saved candles and production policy unchanged', () => {
  const input = freeze(dataset());
  const before = JSON.stringify(input);
  const policyBefore = JSON.stringify(SETUP_POLICY);
  const expected = run(input);
  assert.deepEqual(run(input), expected);
  assert.equal(JSON.stringify(input), before);
  assert.equal(JSON.stringify(SETUP_POLICY), policyBefore);
  assert.equal(SETUP_POLICY.approved, false);
});

test('production API entrypoints do not import research confirmation modules', async () => {
  const paths = ['lib/setup-analysis.js', 'lib/ema-analysis.js',
    ...(await readdir(new URL('../api/', import.meta.url))).filter(name => name.endsWith('.js')).map(name => `api/${name}`)];
  for (const path of paths) {
    const source = await readFile(new URL(`../${path}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /(?:from\s*|import\s*\()["'][^"']*setup-sequential-/, path);
  }
});

test('unsupported research options and non-grid observation clocks fail explicitly', () => {
  for (const options of [{ coins: [] }, { coins: ['BTC', 'BTC'] }, { coins: ['DOGE'] }, { approved: true }]) {
    assert.throws(() => run(dataset(), options));
  }
  assert.throws(() => observe(pullbackCandles({ asOf: NOW }), { coin: 'BTC', asOf: NOW + 1 }), /invalid_research_observation_time/);
  assert.throws(() => observe(pullbackCandles({ asOf: NOW }), { coin: 'BTC', asOf: null }), /invalid_research_observation_time/);
});
