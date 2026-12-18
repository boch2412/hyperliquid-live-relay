// Offline data preflight only; not a strategy runner or trading gate.
import { TIMEFRAMES } from './ema-analysis.js';
import { HISTORY_COINS, HISTORY_ENDPOINT, historyRequest, inspectHistoryRows } from '../scripts/collect-setup-history.mjs';

export const PROSPECTIVE_PERIOD = Object.freeze({
  startTime: Date.parse('2026-12-13T00:00:00+09:00'),
  endTime: Date.parse('2026-12-27T00:00:00+09:00'),
  outcomeEndTime: Date.parse('2026-12-27T04:00:00+09:00'),
});
const safeTime = t => Number.isSafeInteger(t) && t >= 0;
const invalidCounts = ['malformedTimestamps', 'identityErrors', 'invalidCloseTimes',
  'invalidOhlc', 'invalidVolume', 'conflictingDuplicates', 'duplicateRows'];

/** READY means data coverage only, never sample sufficiency or performance.
 * Uses the registered period, not the observed data's endpoints or 70/30 split.
 * No signal/outcome evaluator, I/O, network, mutation, or threshold override. */
export function inspectProspectiveReadiness(dataset, { now = Date.now() } = {}) {
  const reasons = [], frames = {};
  const requiredEnd = PROSPECTIVE_PERIOD.outcomeEndTime;
  if (!safeTime(now)) reasons.push('INVALID_CLOCK');
  else if (now < requiredEnd) reasons.push('PERIOD_NOT_MATURE');
  const metadataValid = dataset?.schemaVersion === 1 && dataset.source === 'hyperliquid' &&
    dataset.marketType === 'PERPETUAL' && dataset.endpoint === HISTORY_ENDPOINT &&
    safeTime(dataset.collectedAt) && safeTime(now) && dataset.collectedAt <= now &&
    safeTime(dataset.requested?.startTime) && safeTime(dataset.requested?.endTime) &&
    dataset.requested.startTime < dataset.requested.endTime &&
    dataset.requested.endTime <= dataset.collectedAt;
  if (!metadataValid) reasons.push('INVALID_SOURCE_OR_METADATA');
  else {
    if (dataset.requested.startTime > PROSPECTIVE_PERIOD.startTime ||
        dataset.requested.endTime < requiredEnd) reasons.push('REQUESTED_PERIOD_INCOMPLETE');
    for (const coin of HISTORY_COINS) {
      frames[coin] = {};
      for (const interval of Object.keys(TIMEFRAMES)) {
        const raw = dataset.coins?.[coin]?.candlesByInterval?.[interval];
        const plan = historyRequest(coin, interval, {
          startTime: PROSPECTIVE_PERIOD.startTime, endTime: requiredEnd,
        });
        if (!Array.isArray(raw)) {
          frames[coin][interval] = { status: 'UNKNOWN', reasons: ['FRAME_ABSENT'] };
          continue;
        }
        const { rows, coverage } = inspectHistoryRows(raw, {
          coin, interval, startTime: plan.desiredStartTime, endTime: plan.body.req.endTime + 1,
        });
        const errors = [];
        if (coverage.missingBars) errors.push('MISSING_CANDLES');
        if (invalidCounts.some(key => coverage[key])) errors.push('INVALID_OR_DUPLICATE_CANDLES');
        if (rows.some(row => row.T >= dataset.collectedAt || row.T >= dataset.requested.endTime)) {
          errors.push('UNOBSERVED_CANDLES');
        }
        frames[coin][interval] = { status: errors.length ? 'UNKNOWN' : 'READY', reasons: errors, coverage };
      }
    }
    if (Object.values(frames).some(coin => Object.values(coin).some(frame => frame.status !== 'READY'))) {
      reasons.push('FRAMES_INCOMPLETE_OR_INVALID');
    }
  }
  return { kind: 'prospective_data_readiness', status: reasons.length ? 'UNKNOWN' : 'READY',
    reasons, period: { ...PROSPECTIVE_PERIOD }, frames,
    analysisOnly: true, appliedToTrading: false, performanceStatus: 'UNKNOWN',
    strategyEvaluationPerformed: false };
}
