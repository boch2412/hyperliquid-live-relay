import { SETUP_POLICY } from './setup-analysis.js';

// Research only. This module is not imported by a trading endpoint. Every
// observation represents evidence available at one completed 5-minute boundary.
const MINUTE = 60_000;
const STEP = 5 * MINUTE;
const EVENT_STEP = 15 * MINUTE;
const INTERVALS = ['4h', '1h', '15m', '5m'];
const STATUSES = new Set(['PASS', 'FAIL', 'UNKNOWN']);

export const SEQUENTIAL_METHODS = Object.freeze([
  Object.freeze({ id: 'simultaneous', order: 'simultaneous', windowMs: 0 }),
  ...['price_then_volume', 'volume_then_price'].flatMap(order => [15, 30, 60].map(minutes =>
    Object.freeze({ id: `${order}_${minutes}m`, order, windowMs: minutes * MINUTE }))),
]);

const finite = value => typeof value === 'number' && Number.isFinite(value);
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const copyEvent = event => Object.freeze({ ...event });

function eventKey(event) {
  return `${event.direction}:${event.touchOpenTime}:${event.referenceCloseTime}:${event.emaPeriod}`;
}

function validCandle(row, asOf) {
  if (!row || !timestamp(row.openTime) || row.openTime % STEP !== 0 ||
      row.closeTime !== row.openTime + STEP - 1 || row.closeTime >= asOf) return false;
  if (![row.open, row.high, row.low, row.close].every(value => finite(value) && value > 0)) return false;
  return row.high >= Math.max(row.open, row.low, row.close) &&
    row.low <= Math.min(row.open, row.high, row.close);
}

function validObservationCandles({ asOf, last5m, closed5m }, previousAsOf) {
  if (!validCandle(last5m, asOf) || last5m.openTime !== asOf - STEP ||
      !Array.isArray(closed5m) || !closed5m.length) return false;
  if (previousAsOf != null && closed5m.length !== 1) return false;
  for (let index = 0; index < closed5m.length; index += 1) {
    if (!validCandle(closed5m[index], asOf)) return false;
    if (index && closed5m[index].openTime !== closed5m[index - 1].openTime + STEP) return false;
  }
  const last = closed5m.at(-1);
  return ['openTime', 'closeTime', 'open', 'high', 'low', 'close'].every(key => last[key] === last5m[key]);
}

function validEvent(event, asOf, direction, policy) {
  if (!event || event.direction !== direction || ![20, 50].includes(event.emaPeriod) ||
      ![event.level, event.atr, event.band].every(finite) || event.level <= 0 || event.atr <= 0 || event.band <= 0 ||
      !timestamp(event.touchOpenTime) || event.touchOpenTime % EVENT_STEP !== 0 ||
      event.touchCloseTime !== event.touchOpenTime + EVENT_STEP - 1 ||
      !timestamp(event.referenceCloseTime) || event.referenceCloseTime >= event.touchOpenTime ||
      !timestamp(event.confirmationOpenTime) || event.confirmationOpenTime % EVENT_STEP !== 0 ||
      event.confirmationOpenTime <= event.touchOpenTime ||
      event.confirmationCloseTime !== event.confirmationOpenTime + EVENT_STEP - 1 ||
      event.confirmationCloseTime >= asOf) return false;
  return Math.abs(event.band / event.atr - policy.touchBandAtr) <= 1e-10;
}

// buildSetupAnalysis already validates these timestamps. Check them again when
// supplied so a fabricated future/stale PASS cannot cross the replay boundary.
function noncausalVolume(volume, asOf) {
  for (const [key, duration] of [['m15', EVENT_STEP], ['m5', STEP]]) {
    const value = volume.metrics?.[key];
    if (value && value.lastCloseTime !== Math.floor(asOf / duration) * duration - 1) return true;
  }
  return false;
}

function resolvePolicy(input) {
  const policy = { ...SETUP_POLICY, ...input };
  for (const key of ['touchBandAtr', 'maxConfirmationDistanceAtr', 'maxAdverseExcursionAtr', 'pullbackLookbackBars']) {
    if (!finite(policy[key]) || policy[key] <= 0) throw new TypeError('invalid_sequential_policy');
  }
  if (policy.touchBandAtr >= policy.maxConfirmationDistanceAtr ||
      !Number.isInteger(policy.pullbackLookbackBars) || policy.approved !== false) {
    throw new TypeError('invalid_sequential_policy');
  }
  return Object.freeze(policy);
}

/**
 * Causal state machine shared by all offline comparisons. No future-return
 * labels, successful-opportunity lists, or later bars are accepted as inputs.
 * delayMinutes is signed: positive means volume followed the price confirmation.
 */
export function createConfirmationTracker({ coin, direction, policy = SETUP_POLICY, method } = {}) {
  if (typeof coin !== 'string' || !coin || coin.trim() !== coin || !['LONG', 'SHORT'].includes(direction)) {
    throw new TypeError('invalid_sequential_context');
  }
  const selected = SEQUENTIAL_METHODS.find(value => value.id === (typeof method === 'string' ? method : method?.id));
  if (!selected || (typeof method === 'object' &&
      (method.order !== selected.order || method.windowMs !== selected.windowMs))) {
    throw new TypeError('invalid_sequential_method');
  }
  const limits = resolvePolicy(policy);
  const sign = direction === 'LONG' ? 1 : -1;
  const emitted = new Set();
  const blocked = new Set();
  const seenPrice = new Set();
  let previousAsOf = null;
  let armedPrice = null;
  let armedVolume = null;

  const result = (status, reason, signal = null) => ({ status, reason, signal });
  const clear = () => {
    if (armedPrice) blocked.add(armedPrice.key);
    armedPrice = null;
    armedVolume = null;
  };
  const expiry = event => event.touchCloseTime + 1 + limits.pullbackLookbackBars * EVENT_STEP;
  const structuralFailure = (rows, event) => {
    for (const row of rows) {
      const adverse = sign > 0 ? event.level - row.low : row.high - event.level;
      if (adverse > event.atr * limits.maxAdverseExcursionAtr ||
          sign * (row.close - event.level) < -event.band) return 'frozen_setup_invalidated';
      if (sign * (row.close - event.level) / event.atr > limits.maxConfirmationDistanceAtr) {
        return 'frozen_confirmation_extended';
      }
    }
    return null;
  };
  const presentFailure = (last, event) => {
    const structural = structuralFailure([last], event);
    if (structural) return structural;
    return sign * (last.close - event.level) / event.atr <= limits.touchBandAtr
      ? 'frozen_confirmation_reentered_touch_band' : null;
  };
  const emit = (asOf, priceAsOf, volumeAsOf, price) => {
    const key = eventKey(price.event);
    emitted.add(key);
    armedPrice = null;
    armedVolume = null;
    return result('PASS', null, {
      coin, direction, asOf, priceAsOf, volumeAsOf,
      delayMinutes: (volumeAsOf - priceAsOf) / MINUTE,
      event: copyEvent(price.event), kind: price.kind,
    });
  };

  return Object.freeze({
    observe(observation = {}) {
      const { asOf, price, volume, directions, last5m, closed5m } = observation;
      if (!timestamp(asOf) || asOf % STEP !== 0 || asOf < STEP) throw new TypeError('invalid_sequential_time');
      if (previousAsOf != null && asOf <= previousAsOf) throw new TypeError('sequential_time_must_increase');
      const prior = previousAsOf;
      previousAsOf = asOf;
      if (prior != null && asOf !== prior + STEP) {
        clear();
        return result('UNKNOWN', 'missing_decision_step');
      }
      if (!validObservationCandles(observation, prior)) {
        clear();
        return result('UNKNOWN', 'invalid_or_noncausal_candles');
      }
      if (!STATUSES.has(price?.status) || !STATUSES.has(volume?.status) ||
          price.status === 'UNKNOWN' || volume.status === 'UNKNOWN') {
        clear();
        return result('UNKNOWN', 'confirmation_data_unknown');
      }
      if (INTERVALS.some(interval => !['LONG', 'SHORT', 'NEUTRAL'].includes(directions?.[interval]))) {
        clear();
        return result('UNKNOWN', 'timeframe_direction_unknown');
      }
      if (INTERVALS.some(interval => directions[interval] !== direction)) {
        clear();
        return result('FAIL', 'timeframe_direction_mismatch');
      }
      if (volume.status === 'PASS' && noncausalVolume(volume, asOf)) {
        clear();
        return result('UNKNOWN', 'invalid_or_noncausal_volume');
      }
      if (price.status === 'PASS' && !validEvent(price.event, asOf, direction, limits)) {
        clear();
        return result('UNKNOWN', 'invalid_or_noncausal_price_event');
      }
      const currentKey = price.status === 'PASS' ? eventKey(price.event) : null;

      if (selected.order === 'simultaneous') {
        if (price.status !== 'PASS') return result('FAIL', 'price_not_confirmed');
        if (emitted.has(currentKey)) return result('FAIL', 'event_already_emitted');
        if (volume.status !== 'PASS') return result('FAIL', 'volume_not_confirmed');
        return emit(asOf, asOf, asOf, price);
      }

      if (selected.order === 'price_then_volume') {
        let cancelled = null;
        if (armedPrice) {
          if (timestamp(price.event?.touchOpenTime) && price.event.touchOpenTime > armedPrice.event.touchOpenTime) {
            cancelled = 'newer_touch_superseded';
          } else if (asOf > armedPrice.asOf + selected.windowMs || asOf > expiry(armedPrice.event)) {
            cancelled = 'price_confirmation_expired';
          } else {
            cancelled = structuralFailure(closed5m, armedPrice.event) ?? presentFailure(last5m, armedPrice.event);
          }
          if (cancelled) clear();
        }
        if (!armedPrice && price.status === 'PASS' && !emitted.has(currentKey) && !blocked.has(currentKey)) {
          armedPrice = { key: currentKey, asOf, event: copyEvent(price.event), kind: price.kind };
          const failure = asOf > expiry(armedPrice.event) ? 'price_confirmation_expired'
            : presentFailure(last5m, armedPrice.event);
          if (failure) {
            clear();
            return result('FAIL', failure);
          }
        }
        if (!armedPrice) return result('FAIL', cancelled ?? (emitted.has(currentKey)
          ? 'event_already_emitted' : blocked.has(currentKey) ? 'event_invalidated' : 'price_not_confirmed'));
        if (volume.status === 'PASS') return emit(asOf, armedPrice.asOf, asOf, armedPrice);
        return result('FAIL', 'awaiting_volume_confirmation');
      }

      // Volume may lead a rebound, but cannot predate the original touch. An
      // earlier price PASS is never relabelled as a fresh volume-first event.
      let expired = false;
      if (armedVolume) {
        if (asOf > armedVolume.asOf + selected.windowMs) {
          armedVolume = null;
          expired = true;
        } else {
          armedVolume.path.push(...closed5m.map(row => ({ ...row })));
        }
      }
      if (volume.status === 'PASS') armedVolume = { asOf, path: [{ ...last5m }] };
      if (price.status !== 'PASS') return result('FAIL', expired ? 'volume_confirmation_expired' : 'awaiting_price_confirmation');
      if (emitted.has(currentKey)) return result('FAIL', 'event_already_emitted');
      if (seenPrice.has(currentKey)) return result('FAIL', 'price_event_already_seen');
      seenPrice.add(currentKey);
      if (!armedVolume) return result('FAIL', expired ? 'volume_confirmation_expired' : 'no_prior_volume_confirmation');
      if (armedVolume.asOf < price.event.touchCloseTime + 1) return result('FAIL', 'volume_precedes_setup_touch');
      if (asOf > expiry(price.event)) return result('FAIL', 'price_confirmation_expired');
      const failure = structuralFailure(armedVolume.path, price.event) ?? presentFailure(last5m, price.event);
      if (failure) {
        blocked.add(currentKey);
        return result('FAIL', failure);
      }
      return emit(asOf, asOf, armedVolume.asOf, price);
    },
  });
}
