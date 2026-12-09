import test from 'node:test';
import assert from 'node:assert/strict';
import { createConfirmationTracker, SEQUENTIAL_METHODS } from '../lib/setup-sequential-state.js';
import { SETUP_POLICY } from '../lib/setup-analysis.js';

const MINUTE = 60_000;
const STEP = 5 * MINUTE;
const T0 = Date.UTC(2026, 11, 1);
const directions = direction => Object.fromEntries(['4h', '1h', '15m', '5m'].map(interval => [interval, direction]));

function event(asOf = T0, direction = 'LONG', touchOpenTime = T0 - 30 * MINUTE) {
  const confirmationOpenTime = Math.floor(asOf / (15 * MINUTE)) * 15 * MINUTE - 15 * MINUTE;
  return {
    interval: '15m', direction, level: 100, atr: 1, band: 0.25, emaPeriod: 20,
    referenceCloseTime: T0 - 4 * 60 * MINUTE - 1,
    touchOpenTime, touchCloseTime: touchOpenTime + 15 * MINUTE - 1,
    confirmationOpenTime, confirmationCloseTime: confirmationOpenTime + 15 * MINUTE - 1,
  };
}

function observation(asOf = T0, options = {}) {
  const direction = options.direction ?? 'LONG';
  const row = {
    openTime: asOf - STEP, closeTime: asOf - 1,
    open: 100.5, high: 100.7, low: 100.4, close: 100.6,
    ...options.candle,
  };
  if (direction === 'SHORT' && !options.candle) {
    Object.assign(row, { open: 99.5, high: 99.6, low: 99.3, close: 99.4 });
  }
  const priceStatus = options.price ?? 'PASS';
  return {
    asOf,
    price: {
      status: priceStatus, kind: direction === 'LONG' ? 'EMA_PULLBACK' : 'EMA_RALLY',
      event: priceStatus === 'PASS' ? event(asOf, direction, options.touchOpenTime) : null,
      ...options.priceDetail,
    },
    volume: { status: options.volume ?? 'FAIL', ...options.volumeDetail },
    directions: options.directions ?? directions(direction),
    last5m: row,
    closed5m: [row],
  };
}

const tracker = (method, options = {}) => createConfirmationTracker({ coin: 'BTC', direction: 'LONG', method, ...options });
function advance(state, minutes, options = {}) {
  let output;
  for (let minute = 5; minute <= minutes; minute += 5) {
    output = state.observe(observation(T0 + minute * MINUTE, minute === minutes ? options : { price: 'FAIL' }));
  }
  return output;
}

test('seven fixed research methods cannot be altered or supplied with different windows', () => {
  assert.equal(SEQUENTIAL_METHODS.length, 7);
  assert.ok(SEQUENTIAL_METHODS.every(Object.isFrozen));
  assert.throws(() => tracker({ id: 'price_then_volume_15m', order: 'price_then_volume', windowMs: 1 }), /invalid_sequential_method/);
  assert.throws(() => tracker('unknown'), /invalid_sequential_method/);
  assert.throws(() => tracker('simultaneous', { direction: 'BUY' }), /invalid_sequential_context/);
  assert.throws(() => tracker('simultaneous', { policy: { ...SETUP_POLICY, approved: true } }), /invalid_sequential_policy/);
});

test('simultaneous confirmation uses only the current price and volume PASS and emits once per touch', () => {
  const state = tracker('simultaneous');
  assert.equal(state.observe(observation()).signal, null);
  assert.equal(state.observe(observation(T0 + STEP, { price: 'FAIL', volume: 'PASS' })).signal, null);
  const output = state.observe(observation(T0 + 2 * STEP, { volume: 'PASS' }));
  assert.equal(output.status, 'PASS');
  assert.equal(output.signal.delayMinutes, 0);
  assert.equal(output.signal.asOf, T0 + 2 * STEP);
  assert.equal(state.observe(observation(T0 + 3 * STEP, { volume: 'PASS' })).reason, 'event_already_emitted');
});

test('price then volume retains the earlier price event without requiring a repeated current price PASS', () => {
  const state = tracker('price_then_volume_15m');
  assert.equal(state.observe(observation()).reason, 'awaiting_volume_confirmation');
  const output = state.observe(observation(T0 + STEP, { price: 'FAIL', volume: 'PASS' }));
  assert.equal(output.status, 'PASS');
  assert.equal(output.signal.priceAsOf, T0);
  assert.equal(output.signal.volumeAsOf, T0 + STEP);
  assert.equal(output.signal.delayMinutes, 5);
  assert.equal(output.signal.event.confirmationCloseTime, T0 - 1);
  assert.equal(output.signal.asOf, T0 + STEP, 'execution starts after the later confirmation');
});

test('same-time joint confirmation is included in both sequential orders', () => {
  for (const method of SEQUENTIAL_METHODS) {
    const output = tracker(method).observe(observation(T0, { volume: 'PASS' }));
    assert.equal(output.status, 'PASS', method.id);
    assert.equal(output.signal.delayMinutes, 0);
  }
});

test('price-first wait boundaries are inclusive and never restart on repeated price PASS', () => {
  for (const minutes of [15, 30]) {
    const atLimit = tracker(`price_then_volume_${minutes}m`);
    atLimit.observe(observation());
    assert.equal(advance(atLimit, minutes, { price: 'FAIL', volume: 'PASS' }).status, 'PASS');
    const expired = tracker(`price_then_volume_${minutes}m`);
    expired.observe(observation());
    for (let minute = 5; minute <= minutes; minute += 5) {
      assert.equal(expired.observe(observation(T0 + minute * MINUTE)).signal, null);
    }
    const output = expired.observe(observation(T0 + (minutes + 5) * MINUTE, { volume: 'PASS' }));
    assert.equal(output.reason, 'price_confirmation_expired');
    assert.equal(output.signal, null);
  }
});

test('sixty-minute price-first wait is also capped by the original touch expiry', () => {
  const boundary = tracker('price_then_volume_60m');
  boundary.observe(observation());
  assert.equal(advance(boundary, 45, { price: 'FAIL', volume: 'PASS' }).status, 'PASS');
  const expired = tracker('price_then_volume_60m');
  expired.observe(observation());
  assert.equal(advance(expired, 50, { price: 'FAIL', volume: 'PASS' }).reason, 'price_confirmation_expired');
});

test('a wick through frozen adverse allowance cancels before volume confirmation and recovery cannot resurrect it', () => {
  for (const direction of ['LONG', 'SHORT']) {
    const state = tracker('price_then_volume_30m', { direction });
    state.observe(observation(T0, { direction }));
    const candle = direction === 'LONG'
      ? { open: 100.5, high: 100.7, low: 98.9, close: 100.6 }
      : { open: 99.5, high: 101.1, low: 99.3, close: 99.4 };
    const broken = state.observe(observation(T0 + STEP, { direction, price: 'FAIL', volume: 'PASS', candle }));
    assert.equal(broken.reason, 'frozen_setup_invalidated');
    const recovered = state.observe(observation(T0 + 2 * STEP, { direction, volume: 'PASS' }));
    assert.equal(recovered.reason, 'event_invalidated');
    assert.equal(recovered.signal, null);
  }
});

test('frozen extension followed by recovery cannot be accepted as delayed volume confirmation', () => {
  const state = tracker('price_then_volume_30m');
  state.observe(observation());
  assert.equal(state.observe(observation(T0 + STEP, {
    price: 'FAIL', candle: { open: 100.8, high: 101.3, low: 100.7, close: 101.2 },
  })).reason, 'frozen_confirmation_extended');
  assert.equal(state.observe(observation(T0 + 2 * STEP, { volume: 'PASS' })).reason, 'event_invalidated');
});

test('return to the original contact band cancels a latched rebound', () => {
  const state = tracker('price_then_volume_15m');
  state.observe(observation());
  const output = state.observe(observation(T0 + STEP, {
    price: 'FAIL', volume: 'PASS', candle: { open: 100.4, high: 100.5, low: 100.1, close: 100.25 },
  }));
  assert.equal(output.reason, 'frozen_confirmation_reentered_touch_band');
  assert.equal(output.signal, null);
});

test('a close through the opposite contact band invalidates even without a one-ATR adverse wick', () => {
  const state = tracker('price_then_volume_15m');
  state.observe(observation());
  assert.equal(state.observe(observation(T0 + STEP, {
    price: 'FAIL', candle: { open: 100.4, high: 100.5, low: 99.6, close: 99.7 },
  })).reason, 'frozen_setup_invalidated');
});

test('a newer touch cancels the old event and only a separately confirmed new event can arm', () => {
  const state = tracker('price_then_volume_30m');
  state.observe(observation());
  const newerTouch = T0 - 15 * MINUTE;
  const replaced = state.observe(observation(T0 + STEP, {
    price: 'FAIL', volume: 'PASS', priceDetail: { event: { touchOpenTime: newerTouch } },
  }));
  assert.equal(replaced.reason, 'newer_touch_superseded');
  assert.equal(state.observe(observation(T0 + 2 * STEP, { volume: 'PASS' })).reason, 'event_invalidated');
  const output = state.observe(observation(T0 + 3 * STEP, { touchOpenTime: newerTouch, volume: 'PASS' }));
  assert.equal(output.status, 'PASS');
  assert.equal(output.signal.event.touchOpenTime, newerTouch);
});

test('direction changes invalidate pending state and prevent its later recovery', () => {
  const state = tracker('price_then_volume_30m');
  state.observe(observation());
  const mixed = { ...directions('LONG'), '5m': 'SHORT' };
  assert.equal(state.observe(observation(T0 + STEP, { directions: mixed })).reason, 'timeframe_direction_mismatch');
  assert.equal(state.observe(observation(T0 + 2 * STEP, { volume: 'PASS' })).reason, 'event_invalidated');
});

test('unknown observations reset pending evidence instead of silently treating missing data as FAIL', () => {
  for (const field of ['price', 'volume']) {
    const state = tracker('price_then_volume_30m');
    state.observe(observation());
    const output = state.observe(observation(T0 + STEP, { [field]: 'UNKNOWN' }));
    assert.equal(output.status, 'UNKNOWN');
    assert.equal(output.reason, 'confirmation_data_unknown');
    assert.equal(state.observe(observation(T0 + 2 * STEP, { volume: 'PASS' })).reason, 'event_invalidated');
  }
});

test('a missing decision step breaks continuity and cannot count as a volume confirmation', () => {
  const state = tracker('price_then_volume_30m');
  state.observe(observation());
  const output = state.observe(observation(T0 + 2 * STEP, { volume: 'PASS' }));
  assert.equal(output.status, 'UNKNOWN');
  assert.equal(output.reason, 'missing_decision_step');
  assert.equal(state.observe(observation(T0 + 3 * STEP, { volume: 'PASS' })).reason, 'event_invalidated');
});

test('repeated and reversed observation times are rejected rather than rewriting earlier decisions', () => {
  const state = tracker('simultaneous');
  state.observe(observation());
  assert.throws(() => state.observe(observation()), /sequential_time_must_increase/);
  assert.throws(() => state.observe(observation(T0 - STEP)), /sequential_time_must_increase/);
  assert.throws(() => state.observe(observation(T0 + 1)), /invalid_sequential_time/);
});

test('future, missing, duplicated and corrupt completed candles are UNKNOWN', () => {
  const alterations = [
    input => { input.closed5m = [{ ...input.last5m, openTime: T0, closeTime: T0 + STEP - 1 }]; },
    input => { input.closed5m = []; },
    input => { input.closed5m = [input.last5m, input.last5m]; },
    input => { input.last5m.close = NaN; },
    input => { input.last5m.high = 50; },
  ];
  for (const change of alterations) {
    const input = observation(T0, { volume: 'PASS' });
    change(input);
    const output = tracker('simultaneous').observe(input);
    assert.equal(output.status, 'UNKNOWN');
    assert.equal(output.reason, 'invalid_or_noncausal_candles');
    assert.equal(output.signal, null);
  }
});

test('future price-event references and future or stale volume timestamps are UNKNOWN', () => {
  const priceInput = observation(T0, { volume: 'PASS' });
  priceInput.price.event.confirmationCloseTime = T0 + 15 * MINUTE - 1;
  assert.equal(tracker('simultaneous').observe(priceInput).reason, 'invalid_or_noncausal_price_event');
  for (const lastCloseTime of [T0 + STEP - 1, T0 - STEP - 1]) {
    const input = observation(T0, { volume: 'PASS', volumeDetail: { metrics: { m5: { lastCloseTime } } } });
    assert.equal(tracker('simultaneous').observe(input).reason, 'invalid_or_noncausal_volume');
  }
});

test('volume then price retains only past confirmation and reports a negative signed delay', () => {
  const state = tracker('volume_then_price_15m');
  state.observe(observation(T0, { price: 'FAIL', volume: 'PASS' }));
  const output = state.observe(observation(T0 + STEP));
  assert.equal(output.status, 'PASS');
  assert.equal(output.signal.delayMinutes, -5);
  assert.equal(output.signal.priceAsOf, T0 + STEP);
  assert.equal(output.signal.volumeAsOf, T0);
  assert.equal(output.signal.asOf, T0 + STEP);
});

test('leading volume before the setup touch cannot be borrowed for a later setup', () => {
  const state = tracker('volume_then_price_30m');
  state.observe(observation(T0, { price: 'FAIL', volume: 'PASS' }));
  state.observe(observation(T0 + STEP, { price: 'FAIL' }));
  state.observe(observation(T0 + 2 * STEP, { price: 'FAIL' }));
  const output = state.observe(observation(T0 + 3 * STEP, { touchOpenTime: T0 }));
  // The touch at 00:00 closes at 00:15. Its distinct confirmation is available
  // at 00:30, so 00:15 cannot be passed in as valid price evidence either.
  assert.equal(output.status, 'UNKNOWN');
  const state2 = tracker('volume_then_price_60m');
  state2.observe(observation(T0, { price: 'FAIL', volume: 'PASS' }));
  const later = advance(state2, 30, { touchOpenTime: T0 });
  assert.equal(later.reason, 'volume_precedes_setup_touch');
});

test('volume-first wait includes its boundary and rejects an older remembered volume', () => {
  const boundary = tracker('volume_then_price_15m');
  boundary.observe(observation(T0, { price: 'FAIL', volume: 'PASS' }));
  assert.equal(advance(boundary, 15).status, 'PASS');
  const expired = tracker('volume_then_price_15m');
  expired.observe(observation(T0, { price: 'FAIL', volume: 'PASS' }));
  assert.equal(advance(expired, 20).reason, 'volume_confirmation_expired');
});

test('volume-first may wait inside the contact band before a valid first rebound', () => {
  const state = tracker('volume_then_price_15m');
  state.observe(observation(T0, {
    price: 'FAIL', volume: 'PASS', candle: { open: 100, high: 100.3, low: 99.9, close: 100.2 },
  }));
  const output = state.observe(observation(T0 + STEP));
  assert.equal(output.status, 'PASS');
});

test('a path invalidation between leading volume and price cannot be erased by the current good close', () => {
  const state = tracker('volume_then_price_30m');
  state.observe(observation(T0, { price: 'FAIL', volume: 'PASS' }));
  state.observe(observation(T0 + STEP, {
    price: 'FAIL', candle: { open: 100.5, high: 100.7, low: 98.9, close: 100.6 },
  }));
  const output = state.observe(observation(T0 + 2 * STEP));
  assert.equal(output.reason, 'frozen_setup_invalidated');
  assert.equal(output.signal, null);
});

test('volume-first never relabels a price event already observed before the volume', () => {
  const state = tracker('volume_then_price_30m');
  assert.equal(state.observe(observation()).reason, 'no_prior_volume_confirmation');
  state.observe(observation(T0 + STEP, { price: 'FAIL', volume: 'PASS' }));
  assert.equal(state.observe(observation(T0 + 2 * STEP)).reason, 'price_event_already_seen');
});

test('volume-first uses the most recent eligible volume evidence', () => {
  const state = tracker('volume_then_price_30m');
  state.observe(observation(T0, { price: 'FAIL', volume: 'PASS' }));
  state.observe(observation(T0 + STEP, { price: 'FAIL', volume: 'PASS' }));
  const output = state.observe(observation(T0 + 2 * STEP));
  assert.equal(output.signal.volumeAsOf, T0 + STEP);
  assert.equal(output.signal.delayMinutes, -5);
});

test('volume-first direction and unknown resets erase the earlier volume evidence', () => {
  for (const breakOptions of [{ price: 'UNKNOWN' }, { price: 'FAIL', directions: directions('SHORT') }]) {
    const state = tracker('volume_then_price_30m');
    state.observe(observation(T0, { price: 'FAIL', volume: 'PASS' }));
    state.observe(observation(T0 + STEP, breakOptions));
    assert.equal(state.observe(observation(T0 + 2 * STEP)).reason, 'no_prior_volume_confirmation');
  }
});

test('frozen price event and retained leading-volume path are copied rather than referencing mutable caller data', () => {
  const priceState = tracker('price_then_volume_15m');
  const input = observation();
  priceState.observe(input);
  input.price.event.level = 500;
  const priceOutput = priceState.observe(observation(T0 + STEP, { price: 'FAIL', volume: 'PASS' }));
  assert.equal(priceOutput.status, 'PASS');
  assert.equal(priceOutput.signal.event.level, 100);
  assert.ok(Object.isFrozen(priceOutput.signal.event));

  const volumeState = tracker('volume_then_price_15m');
  const volumeInput = observation(T0, { price: 'FAIL', volume: 'PASS' });
  volumeState.observe(volumeInput);
  volumeInput.last5m.low = 1;
  assert.equal(volumeState.observe(observation(T0 + STEP)).status, 'PASS');
});

test('research thresholds passed by the caller are used without mutating shared production policy', () => {
  const before = structuredClone(SETUP_POLICY);
  const state = tracker('price_then_volume_15m', { policy: { ...SETUP_POLICY, maxConfirmationDistanceAtr: 1.25 } });
  const input = observation(T0, { candle: { open: 100.8, high: 101.3, low: 100.7, close: 101.2 } });
  state.observe(input);
  const output = state.observe(observation(T0 + STEP, {
    price: 'FAIL', volume: 'PASS', candle: { open: 100.8, high: 101.3, low: 100.7, close: 101.2 },
  }));
  assert.equal(output.status, 'PASS');
  assert.deepEqual(SETUP_POLICY, before);
});
