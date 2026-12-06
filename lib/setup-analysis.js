import { TIMEFRAMES, EMA_CANDLE_COUNT, analyzeTimeframe } from "./ema-analysis.js";

// Proposed observational policy only. There is deliberately no option, query
// parameter or environment switch that applies these thresholds to trading.
function freeze(value) {
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") freeze(child);
  }
  return Object.freeze(value);
}

export const SETUP_POLICY = freeze({
  version: "setup-shadow-v1",
  approved: false,
  eventInterval: "15m",
  confirmationInterval: "5m",
  emaPeriods: [20, 50],
  h4MinimumWarmupBars: 200,
  requireAllTimeframesAligned: true,
  atrPeriod: 14,
  touchBandAtr: 0.25,
  maxAdverseExcursionAtr: 1,
  maxConfirmationDistanceAtr: 1,
  pullbackLookbackBars: 4,
  breakoutLookbackBars: 8,
  rangeLookbackBars: 20,
  breakoutBufferAtr: 0.1,
  minimumDirectionalCloseLocation: 0.65,
  volume: {
    baselineBars: 20,
    minimumPositiveBaselineBars: 16,
    m15MinimumRatio: 1.5,
    m5MinimumRatio: 1.2,
  },
});

// Research callers may compare only these four observational thresholds.
// Production callers omit this argument. Never mutate the shared policy, and
// never accept approval flags or trading settings through this research API.
function researchPolicy(overrides) {
  const object = value => value !== null && typeof value === "object" &&
    !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
  if (!object(overrides)) throw new TypeError("invalid_setup_policy_overrides");
  const allowed = new Set(["touchBandAtr", "maxConfirmationDistanceAtr", "volume"]);
  if (Reflect.ownKeys(overrides).some(key => !allowed.has(key))) {
    throw new TypeError("unsupported_setup_policy_override");
  }
  const volume = overrides.volume === undefined && !Object.hasOwn(overrides, "volume") ? {} : overrides.volume;
  const allowedVolume = new Set(["m15MinimumRatio", "m5MinimumRatio"]);
  if (!object(volume) || Reflect.ownKeys(volume).some(key => !allowedVolume.has(key))) {
    throw new TypeError("invalid_setup_volume_override");
  }
  for (const [key, upper] of [["touchBandAtr", 1], ["maxConfirmationDistanceAtr", 3]]) {
    if (Object.hasOwn(overrides, key) &&
        (typeof overrides[key] !== "number" || !Number.isFinite(overrides[key]) || overrides[key] <= 0 || overrides[key] > upper)) {
      throw new TypeError(`invalid_setup_${key}`);
    }
  }
  for (const key of allowedVolume) {
    if (Object.hasOwn(volume, key) &&
        (typeof volume[key] !== "number" || !Number.isFinite(volume[key]) || volume[key] <= 0 || volume[key] > 5)) {
      throw new TypeError(`invalid_setup_${key}`);
    }
  }
  const policy = { ...SETUP_POLICY, ...overrides, volume: { ...SETUP_POLICY.volume, ...volume } };
  if (policy.touchBandAtr >= policy.maxConfirmationDistanceAtr) {
    throw new TypeError("setup_touch_band_must_be_below_confirmation_distance");
  }
  const changed = policy.touchBandAtr !== SETUP_POLICY.touchBandAtr ||
    policy.maxConfirmationDistanceAtr !== SETUP_POLICY.maxConfirmationDistanceAtr ||
    [...allowedVolume].some(key => policy.volume[key] !== SETUP_POLICY.volume[key]);
  return changed ? freeze({ ...policy, version: "setup-shadow-research-v1" }) : SETUP_POLICY;
}

function number(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" ||
      !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function result(status, reason, extra = {}) {
  return { status, reason, reasons: reason ? [reason] : [], kind: null,
    event: null, metrics: {}, ...extra };
}

function unknownVolume(reason, extra = {}, policy = SETUP_POLICY) {
  return { status: "UNKNOWN", reason, reasons: [reason], lastVolume: null,
    baselineMean: null, baselineMedian: null, meanRatio: null, medianRatio: null,
    positiveBaselineBars: null, baselineBars: policy.volume.baselineBars,
    lastCloseTime: null, ...extra };
}

function header({ coin, asOf } = {}, policy = SETUP_POLICY) {
  const time = number(asOf);
  return { schemaVersion: 1, coin: typeof coin === "string" ? coin : null,
    asOf: Number.isSafeInteger(time) && time >= 0 ? time : null,
    closedCandlesOnly: true, analysisOnly: true, thresholdsApproved: false,
    appliedToTrading: false, policyVersion: policy.version, policy };
}

export function unknownSetupAnalysis(context = {}, reason = "unavailable") {
  return unknownReport(context, reason, SETUP_POLICY);
}

function unknownReport(context, reason, policy) {
  return {
    ...header(context, policy),
    source: { timeframes: Object.fromEntries(Object.keys(TIMEFRAMES).map(interval =>
      [interval, { status: "UNKNOWN", reason, lastCloseTime: null, barCount: 0 }])) },
    timeframes: Object.fromEntries(Object.keys(TIMEFRAMES).map(interval =>
      [interval, { direction: "UNKNOWN", volume: unknownVolume(reason, {}, policy) } ])),
    byDirection: Object.fromEntries(["LONG", "SHORT"].map(direction => [direction, {
      pullbackOrRetest: result("UNKNOWN", reason),
      volumeExpansion: result("UNKNOWN", reason),
    }])),
  };
}

// Reuse the existing strict price validator. Volume quality is independent:
// missing v or conflicting v duplicates cannot invalidate a valid EMA series.
function normalizedFrame(candles, context) {
  const frame = analyzeTimeframe(candles, context);
  if (frame.status !== "READY") return { frame, rows: [] };
  const start = frame.lastCloseTime + 1 - EMA_CANDLE_COUNT * TIMEFRAMES[context.interval];
  const byTime = new Map();
  for (const candle of candles) {
    const t = number(candle.t);
    if (t < start || t > frame.lastOpenTime) continue;
    const volume = number(candle.v);
    const validVolume = volume != null && volume >= 0;
    const previous = byTime.get(t);
    if (previous) {
      if (!validVolume) previous.volumeReasons.add("invalid_volume");
      if (previous.volume !== volume) previous.volumeReasons.add("conflicting_volume_duplicate");
    } else {
      byTime.set(t, {
        openTime: t, closeTime: number(candle.T), open: number(candle.o),
        high: number(candle.h), low: number(candle.l), close: number(candle.c),
        volume, volumeReasons: new Set(validVolume ? [] : ["invalid_volume"]),
      });
    }
  }
  return { frame, rows: [...byTime.values()].sort((a, b) => a.openTime - b.openTime) };
}

function mean(values) {
  return values.reduce((value, item, index) => value + (item - value) / (index + 1), 0);
}

function volumeSummary({ frame, rows }, policy) {
  if (frame.status !== "READY") return unknownVolume("price_data_unavailable", {}, policy);
  const count = policy.volume.baselineBars;
  const sample = rows.slice(-count - 1);
  const last = sample.at(-1);
  const reasons = [...new Set(sample.flatMap(row => [...row.volumeReasons]))];
  if (sample.length !== count + 1) reasons.push("insufficient_volume_history");
  if (reasons.length) return unknownVolume(reasons[0], { reasons, lastCloseTime: last?.closeTime ?? null }, policy);
  const baseline = sample.slice(0, -1).map(row => row.volume);
  const sorted = [...baseline].sort((a, b) => a - b);
  const baselineMean = mean(baseline);
  // Both inputs are non-negative; this avoids overflowing their sum.
  const baselineMedian = sorted[count / 2 - 1] / 2 + sorted[count / 2] / 2;
  const positiveBaselineBars = baseline.filter(value => value > 0).length;
  const metrics = { lastVolume: last.volume, baselineMean, baselineMedian,
    positiveBaselineBars, baselineBars: count, lastCloseTime: last.closeTime };
  if (!(baselineMean > 0) || !(baselineMedian > 0)) {
    return unknownVolume("zero_volume_baseline", metrics, policy);
  }
  if (positiveBaselineBars < policy.volume.minimumPositiveBaselineBars) {
    return unknownVolume("sparse_volume_baseline", metrics, policy);
  }
  const meanRatio = last.volume / baselineMean;
  const medianRatio = last.volume / baselineMedian;
  if (![meanRatio, medianRatio].every(Number.isFinite)) {
    return unknownVolume("non_finite_volume_ratio", metrics, policy);
  }
  return { status: "READY", reason: null, reasons: [], ...metrics, meanRatio, medianRatio };
}

// Identical SMA-seeded recurrence to ema-analysis.js, retaining historical
// values only internally. A past H4 reference uses the shared 250-bar seed,
// with >=200 bars at that event; it never uses a later H4 closing price.
function emaSeries(rows, period) {
  const values = new Array(rows.length).fill(null);
  let current = rows[0].close;
  for (let i = 1; i < period; i += 1) current += (rows[i].close - current) / (i + 1);
  values[period - 1] = current;
  for (let i = period; i < rows.length; i += 1) {
    current += 2 / (period + 1) * (rows[i].close - current);
    values[i] = current;
  }
  return values;
}

function referenceHistory(rows) {
  const e20 = emaSeries(rows, 20);
  const e50 = emaSeries(rows, 50);
  return rows.map((row, index) => ({ ...row, ema20: e20[index], ema50: e50[index],
    warmupBars: index + 1,
    direction: index < 50 ? "UNKNOWN"
      : e20[index] > e50[index] && e20[index] > e20[index - 1] && e50[index] > e50[index - 1]
        ? "LONG"
        : e20[index] < e50[index] && e20[index] < e20[index - 1] && e50[index] < e50[index - 1]
          ? "SHORT" : "NEUTRAL",
  }));
}

function causalReference(history, openTime, policy) {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i].closeTime < openTime) {
      return history[i].warmupBars >= policy.h4MinimumWarmupBars ? history[i] : null;
    }
  }
  return null;
}

function previousAtr(rows, eventIndex, policy) {
  const values = [];
  for (let i = eventIndex - policy.atrPeriod; i < eventIndex; i += 1) {
    if (i < 1) return null;
    values.push(Math.max(rows[i].high - rows[i].low,
      Math.abs(rows[i].high - rows[i - 1].close), Math.abs(rows[i].low - rows[i - 1].close)));
  }
  const value = mean(values);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function shape(row, sign, policy) {
  const range = row.high - row.low;
  const location = range > 0 ? (sign > 0 ? row.close - row.low : row.high - row.close) / range : null;
  return { directionalBody: sign * (row.close - row.open) > 0,
    closeLocation: location,
    confirmed: sign * (row.close - row.open) > 0 &&
      location != null && location >= policy.minimumDirectionalCloseLocation };
}

function intersects(row, level, band) {
  return row.low <= level + band && row.high >= level - band;
}

function candidates(rows, history, direction, policy) {
  const sign = direction === "LONG" ? 1 : -1;
  const last = rows.length - 1;
  const events = [];
  for (let touchIndex = last; touchIndex >= last - policy.pullbackLookbackBars; touchIndex -= 1) {
    const touch = rows[touchIndex];
    const reference = causalReference(history, touch.openTime, policy);
    const atr = previousAtr(rows, touchIndex, policy);
    if (!reference || atr == null) continue;
    for (const period of policy.emaPeriods) {
      const level = reference[`ema${period}`];
      const band = atr * policy.touchBandAtr;
      if (sign * (rows[touchIndex - 1].close - level) > band && intersects(touch, level, band)) {
        events.push({ kind: direction === "LONG" ? "EMA_PULLBACK" : "EMA_RALLY",
          touchIndex, level, atr, band, period, reference });
      }
    }
  }
  for (let breakoutIndex = last - 1; breakoutIndex >= last - policy.breakoutLookbackBars; breakoutIndex -= 1) {
    const prior = rows.slice(breakoutIndex - policy.rangeLookbackBars, breakoutIndex);
    const level = sign > 0 ? Math.max(...prior.map(row => row.high)) : Math.min(...prior.map(row => row.low));
    const atr = previousAtr(rows, breakoutIndex, policy);
    if (atr == null) continue;
    const breakout = rows[breakoutIndex];
    const band = atr * policy.touchBandAtr;
    if (sign * (breakout.close - level) < atr * policy.breakoutBufferAtr ||
        !shape(breakout, sign, policy).confirmed) continue;
    for (let touchIndex = breakoutIndex + 1; touchIndex <= last; touchIndex += 1) {
      const touch = rows[touchIndex];
      // A close just over the breakout buffer can still be inside the wider
      // touch band. Require a real departure before calling the next visit a
      // return; remaining in the band for several candles is not a retest.
      if (sign * (rows[touchIndex - 1].close - level) <= band ||
          !intersects(touch, level, band)) continue;
      // The first return is the retest. Later touches cannot erase a failed one.
      const reference = causalReference(history, touch.openTime, policy);
      if (!reference) break;
      const period = [...policy.emaPeriods].sort((a, b) =>
        Math.abs(reference[`ema${a}`] - level) - Math.abs(reference[`ema${b}`] - level))[0];
      if (Math.abs(reference[`ema${period}`] - level) <= band) {
        events.push({ kind: "BREAKOUT_RETEST", touchIndex, breakoutIndex,
          rangeStartTime: prior[0].openTime, rangeEndTime: prior.at(-1).closeTime,
          level, atr, band, period, reference });
      }
      break;
    }
  }
  // Newer touches supersede old ones, including pending/failed touches. When a
  // single touch qualifies for both kinds, retain the more specific retest.
  return events.sort((a, b) => b.touchIndex - a.touchIndex ||
    Number(b.kind === "BREAKOUT_RETEST") - Number(a.kind === "BREAKOUT_RETEST") ||
    (b.breakoutIndex ?? -1) - (a.breakoutIndex ?? -1) || a.period - b.period);
}

function priceAssessment(frames, history, direction, policy) {
  const directions = Object.fromEntries(Object.entries(frames).map(([key, value]) => [key, value.frame.direction]));
  if (Object.values(frames).some(value => value.frame.status !== "READY")) {
    return result("UNKNOWN", "price_timeframe_unavailable", { metrics: { directions } });
  }
  if (Object.values(directions).some(value => value !== direction)) {
    return result("FAIL", "timeframe_direction_mismatch", { metrics: { directions } });
  }
  const rows = frames["15m"].rows;
  const candidate = candidates(rows, history, direction, policy)[0];
  if (!candidate) {
    const atr = previousAtr(rows, rows.length - 1, policy);
    return result(atr == null ? "UNKNOWN" : "FAIL", atr == null ? "atr_unavailable" : "no_recent_confirmable_setup",
      { metrics: { directions } });
  }
  const sign = direction === "LONG" ? 1 : -1;
  const { level, atr, band, touchIndex, reference } = candidate;
  const touch = rows[touchIndex];
  const confirmation = rows.at(-1);
  const breakout = candidate.breakoutIndex == null ? null : rows[candidate.breakoutIndex];
  const distinct = touchIndex < rows.length - 1;
  const event = { interval: "15m", direction, level, atr, band, emaPeriod: candidate.period,
    referenceCloseTime: reference.closeTime, referenceEma: reference[`ema${candidate.period}`],
    referenceWarmupBars: reference.warmupBars,
    touchOpenTime: touch.openTime, touchCloseTime: touch.closeTime,
    confirmationOpenTime: distinct ? confirmation.openTime : null,
    confirmationCloseTime: distinct ? confirmation.closeTime : null,
    breakoutOpenTime: breakout?.openTime ?? null, breakoutCloseTime: breakout?.closeTime ?? null,
    rangeStartTime: candidate.rangeStartTime ?? null, rangeEndTime: candidate.rangeEndTime ?? null };
  const candleShape = shape(confirmation, sign, policy);
  const distanceAtr = sign * (confirmation.close - level) / atr;
  const m5Rows = frames["5m"].rows;
  const latestM5 = m5Rows.at(-1);
  const m5DistanceAtr = sign * (latestM5.close - level) / atr;
  const metrics = { directions, confirmationDistanceAtr: distanceAtr,
    confirmationClose: confirmation.close, confirmationShape: candleShape,
    m5LastCloseTime: latestM5.closeTime, m5LastClose: latestM5.close,
    m5ConfirmationDistanceAtr: m5DistanceAtr };
  const finish = (status, reason) => result(status, reason, { kind: candidate.kind, event, metrics });
  if (![level, atr, band, distanceAtr, m5DistanceAtr, level + band, level - band].every(Number.isFinite)) {
    return finish("UNKNOWN", "non_finite_setup_metric");
  }
  if (reference.direction !== direction) return finish("FAIL", "historical_h4_direction_mismatch");
  // Check the complete sequence, including any interval between breakout and
  // retest. A temporary loss of support/resistance cannot be erased by recovery.
  const sequenceStart = candidate.breakoutIndex == null ? touchIndex : candidate.breakoutIndex + 1;
  for (const row of rows.slice(sequenceStart)) {
    const adverse = sign > 0 ? level - row.low : row.high - level;
    if (adverse > atr * policy.maxAdverseExcursionAtr || sign * (row.close - level) < -band) {
      return finish("FAIL", "setup_invalidated");
    }
  }
  if (!distinct) return finish("FAIL", "awaiting_distinct_confirmation");
  if (rows.length - 1 - touchIndex > policy.pullbackLookbackBars) {
    return finish("FAIL", "setup_expired");
  }
  const touchExtreme = sign > 0 ? touch.high : touch.low;
  if (!candleShape.confirmed || sign * (confirmation.close - touchExtreme) <= 0 || distanceAtr <= policy.touchBandAtr) {
    return finish("FAIL", "rejection_not_confirmed");
  }
  if (distanceAtr > policy.maxConfirmationDistanceAtr) return finish("FAIL", "confirmation_extended");
  // A completed 5m candle may arrive after the latest completed 15m signal.
  // Use that already-known evidence to cancel invalidated/extended setups,
  // retaining the original event's frozen reference and ATR throughout.
  for (const row of m5Rows.filter(item => item.closeTime > confirmation.closeTime)) {
    const adverse = sign > 0 ? level - row.low : row.high - level;
    if (adverse > atr * policy.maxAdverseExcursionAtr || sign * (row.close - level) < -band) {
      return finish("FAIL", "post_confirmation_invalidated");
    }
  }
  if (latestM5.closeTime > confirmation.closeTime && m5DistanceAtr > policy.maxConfirmationDistanceAtr) {
    return finish("FAIL", "post_confirmation_extended");
  }
  return finish("PASS", null);
}

function volumeAssessment(frames, summaries, direction, policy) {
  const sign = direction === "LONG" ? 1 : -1;
  const metrics = { m15: summaries["15m"], m5: summaries["5m"] };
  if (["15m", "5m"].some(key => summaries[key].status !== "READY")) {
    return result("UNKNOWN", "volume_data_unavailable", { metrics });
  }
  const m15Shape = shape(frames["15m"].rows.at(-1), sign, policy);
  const m5Shape = shape(frames["5m"].rows.at(-1), sign, policy);
  metrics.m15Shape = m15Shape;
  metrics.m5Shape = m5Shape;
  if (!m15Shape.confirmed || !m5Shape.confirmed) {
    return result("FAIL", "volume_candle_direction_unconfirmed", { metrics });
  }
  const limits = { "15m": policy.volume.m15MinimumRatio, "5m": policy.volume.m5MinimumRatio };
  const expanded = Object.entries(limits).every(([key, limit]) =>
    summaries[key].meanRatio >= limit && summaries[key].medianRatio >= limit);
  return result(expanded ? "PASS" : "FAIL", expanded ? null : "volume_not_expanded", { metrics });
}

export function buildSetupAnalysis(candlesByInterval, context = {}, policyOverrides = {}) {
  const policy = researchPolicy(policyOverrides);
  const report = unknownReport(context, "unavailable", policy);
  if (report.asOf == null || typeof context.coin !== "string" || !context.coin.trim() || context.coin !== context.coin.trim()) {
    return unknownReport(context, "invalid_analysis_context", policy);
  }
  const frames = Object.fromEntries(Object.keys(TIMEFRAMES).map(interval => [interval,
    normalizedFrame(candlesByInterval?.[interval], { coin: context.coin, asOf: report.asOf, interval })]));
  const summaries = Object.fromEntries(Object.entries(frames).map(([key, frame]) => [key, volumeSummary(frame, policy)]));
  for (const [interval, { frame }] of Object.entries(frames)) {
    report.source.timeframes[interval] = { status: frame.status, reason: frame.reason,
      lastCloseTime: frame.lastCloseTime, barCount: frame.barCount };
    report.timeframes[interval] = { direction: frame.direction, volume: summaries[interval] };
  }
  const history = frames["4h"].frame.status === "READY" ? referenceHistory(frames["4h"].rows) : [];
  for (const direction of ["LONG", "SHORT"]) {
    report.byDirection[direction] = {
      pullbackOrRetest: priceAssessment(frames, history, direction, policy),
      volumeExpansion: volumeAssessment(frames, summaries, direction, policy),
    };
  }
  return report;
}
