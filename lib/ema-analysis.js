// Native, completed candles only. These descriptive metrics do not set entry,
// stop, EMA-proximity, retest, volume, or external-market trading thresholds.
export const TIMEFRAMES = Object.freeze({
  "4h": 4 * 60 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "15m": 15 * 60 * 1000,
  "5m": 5 * 60 * 1000,
});
export const EMA_CANDLE_COUNT = 250;

function number(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (
    typeof value !== "string" ||
    !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())
  ) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function timestamp(value) {
  const parsed = number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function contextError({ coin, interval, asOf } = {}) {
  if (typeof coin !== "string" || !coin.trim() || coin !== coin.trim()) {
    return "invalid_coin";
  }
  if (!Object.hasOwn(TIMEFRAMES, interval)) return "unsupported_interval";
  if (timestamp(asOf) == null) return "invalid_as_of";
  return null;
}

export function candleRequest(coin, interval, asOf) {
  const error = contextError({ coin, interval, asOf });
  if (error) throw new TypeError(error);
  const duration = TIMEFRAMES[interval];
  const boundary = Math.floor(number(asOf) / duration) * duration;
  return {
    coin,
    interval,
    startTime: boundary - EMA_CANDLE_COUNT * duration,
    endTime: boundary - 1,
  };
}

export function unknownTimeframe(context = {}, reason = "unavailable") {
  const { coin, interval, asOf } = context;
  const duration = Object.hasOwn(TIMEFRAMES, interval)
    ? TIMEFRAMES[interval]
    : null;
  const time = timestamp(asOf);
  const boundary = duration != null && time != null
    ? Math.floor(time / duration) * duration
    : null;
  const reasons = [...new Set((Array.isArray(reason) ? reason : [reason])
    .filter((value) => typeof value === "string" && value.length > 0))];
  return {
    coin: coin ?? null,
    interval: interval ?? null,
    status: "UNKNOWN",
    confirmed: false,
    reason: reasons[0] ?? "unavailable",
    reasons: reasons.length ? reasons : ["unavailable"],
    asOf: time,
    barCount: 0,
    requiredBars: EMA_CANDLE_COUNT,
    expectedLastCloseTime: boundary == null ? null : boundary - 1,
    lastOpenTime: null,
    lastCloseTime: null,
    lastOpen: null,
    lastClose: null,
    returnPct: null,
    ema20: null,
    ema50: null,
    previousEma20: null,
    previousEma50: null,
    slope20: null,
    slope50: null,
    slope20Pct: null,
    slope50Pct: null,
    deviation20Pct: null,
    deviation50Pct: null,
    direction: "UNKNOWN",
  };
}

function percentDifference(value, reference) {
  return ((value - reference) / reference) * 100;
}

function emaPair(closes, period) {
  // An incremental arithmetic mean avoids overflowing the seed's sum for
  // otherwise finite positive prices. Every subsequent EMA is a convex update.
  let current = closes[0];
  for (let index = 1; index < period; index += 1) {
    current += (closes[index] - current) / (index + 1);
  }
  let previous = null;
  const alpha = 2 / (period + 1);
  for (let index = period; index < closes.length; index += 1) {
    previous = current;
    current += alpha * (closes[index] - current);
  }
  return { current, previous };
}

function emaDirection(ema20, ema50, slope20, slope50) {
  if (ema20 > ema50 && slope20 > 0 && slope50 > 0) return "LONG";
  if (ema20 < ema50 && slope20 < 0 && slope50 < 0) return "SHORT";
  return "NEUTRAL";
}

export function analyzeTimeframe(candles, context = {}) {
  const error = contextError(context);
  if (error) return unknownTimeframe(context, error);
  if (!Array.isArray(candles)) return unknownTimeframe(context, "invalid_candles");

  const { coin, interval } = context;
  const asOf = number(context.asOf);
  const duration = TIMEFRAMES[interval];
  const request = candleRequest(coin, interval, asOf);
  const boundary = request.endTime + 1;
  const byOpenTime = new Map();
  const reasons = new Set();

  for (const candle of candles) {
    const openTime = timestamp(candle?.t);
    if (openTime == null) {
      reasons.add("invalid_timestamp");
      continue;
    }
    // Current/future candles and candles older than this fixed warm-up window
    // must not change the EMA, even if their OHLC values are extreme.
    if (openTime < request.startTime || openTime >= boundary) continue;
    if (openTime % duration !== 0) {
      reasons.add("misaligned_timestamp");
      continue;
    }
    const closeTime = timestamp(candle?.T);
    if (closeTime !== openTime + duration - 1) {
      reasons.add("invalid_close_time");
      continue;
    }
    if (candle?.s !== coin) {
      reasons.add("coin_mismatch");
      continue;
    }
    if (candle?.i !== interval) {
      reasons.add("interval_mismatch");
      continue;
    }
    const open = number(candle?.o);
    const high = number(candle?.h);
    const low = number(candle?.l);
    const close = number(candle?.c);
    if (
      ![open, high, low, close].every((value) => value != null && value > 0) ||
      high < Math.max(open, close, low) ||
      low > Math.min(open, close, high)
    ) {
      reasons.add("invalid_ohlc");
      continue;
    }
    const normalized = { openTime, closeTime, open, high, low, close };
    const existing = byOpenTime.get(openTime);
    if (existing) {
      // Duplicate observations of the same analyzed candle are harmless only
      // when every identity/time/OHLC field agrees after numeric normalization.
      if (Object.keys(normalized).some((key) => normalized[key] !== existing[key])) {
        reasons.add("conflicting_duplicate");
      }
    } else {
      byOpenTime.set(openTime, normalized);
    }
  }

  if (byOpenTime.size < EMA_CANDLE_COUNT) reasons.add("insufficient_history");
  if (!byOpenTime.has(boundary - duration)) reasons.add("stale_candles");
  const ordered = [];
  for (let openTime = request.startTime; openTime < boundary; openTime += duration) {
    const candle = byOpenTime.get(openTime);
    if (!candle) reasons.add("missing_candle");
    else ordered.push(candle);
  }
  if (reasons.size) {
    return {
      ...unknownTimeframe(context, [...reasons]),
      barCount: byOpenTime.size,
    };
  }

  const closes = ordered.map((candle) => candle.close);
  const ema20 = emaPair(closes, 20);
  const ema50 = emaPair(closes, 50);
  const last = ordered.at(-1);
  const slope20 = ema20.current - ema20.previous;
  const slope50 = ema50.current - ema50.previous;
  const metrics = {
    lastOpen: last.open,
    lastClose: last.close,
    returnPct: percentDifference(last.close, last.open),
    ema20: ema20.current,
    ema50: ema50.current,
    previousEma20: ema20.previous,
    previousEma50: ema50.previous,
    slope20,
    slope50,
    slope20Pct: percentDifference(ema20.current, ema20.previous),
    slope50Pct: percentDifference(ema50.current, ema50.previous),
    deviation20Pct: percentDifference(last.close, ema20.current),
    deviation50Pct: percentDifference(last.close, ema50.current),
  };
  if (!Object.values(metrics).every(Number.isFinite)) {
    return { ...unknownTimeframe(context, "non_finite_indicator"), barCount: ordered.length };
  }
  return {
    ...unknownTimeframe(context),
    status: "READY",
    confirmed: true,
    reason: null,
    reasons: [],
    barCount: ordered.length,
    lastOpenTime: last.openTime,
    lastCloseTime: last.closeTime,
    ...metrics,
    direction: emaDirection(ema20.current, ema50.current, slope20, slope50),
  };
}

function readyFrame(frame, { coin, interval, asOf }) {
  if (contextError({ coin, interval, asOf })) return false;
  const request = candleRequest(coin, interval, asOf);
  const fields = [
    "lastOpen", "lastClose", "returnPct", "ema20", "ema50",
    "previousEma20", "previousEma50", "slope20", "slope50",
    "slope20Pct", "slope50Pct", "deviation20Pct", "deviation50Pct",
  ];
  return frame?.status === "READY" &&
    frame.confirmed === true &&
    frame.reason == null && Array.isArray(frame.reasons) && frame.reasons.length === 0 &&
    frame.coin === coin && frame.interval === interval && frame.asOf === number(asOf) &&
    frame.barCount === EMA_CANDLE_COUNT && frame.requiredBars === EMA_CANDLE_COUNT &&
    frame.lastOpenTime === request.endTime + 1 - TIMEFRAMES[interval] &&
    frame.lastCloseTime === request.endTime && frame.expectedLastCloseTime === request.endTime &&
    fields.every((field) => typeof frame[field] === "number" && Number.isFinite(frame[field])) &&
    [frame.lastOpen, frame.lastClose, frame.ema20, frame.ema50,
      frame.previousEma20, frame.previousEma50].every((value) => value > 0) &&
    frame.direction === emaDirection(frame.ema20, frame.ema50, frame.slope20, frame.slope50);
}

export function buildEmaAnalysis(frames, { coin, asOf, referencePrice, referenceTime = null } = {}) {
  const timeframes = {};
  for (const interval of Object.keys(TIMEFRAMES)) {
    const context = { coin, interval, asOf };
    const frame = frames?.[interval];
    timeframes[interval] = readyFrame(frame, context)
      ? frame
      : frame?.status === "UNKNOWN" && frame.coin === coin &&
          frame.interval === interval && frame.asOf === number(asOf)
        ? { ...unknownTimeframe(context, frame.reasons ?? frame.reason),
            barCount: Number.isSafeInteger(frame.barCount) && frame.barCount >= 0 ? frame.barCount : 0,
            ...(typeof frame.error === "string" ? { error: frame.error.slice(0, 200) } : {}) }
        : unknownTimeframe(context, frame == null ? "missing_timeframe" : "invalid_timeframe");
  }
  const confirmedTimeframes = Object.values(timeframes).every((frame) => frame.confirmed);
  const directions = Object.fromEntries(
    Object.entries(timeframes).map(([interval, frame]) => [interval, frame.direction])
  );
  const h4Direction = directions["4h"];
  const matches4h = Object.fromEntries(
    Object.entries(directions).map(([interval, direction]) => [
      interval,
      !["LONG", "SHORT"].includes(h4Direction) || !["LONG", "SHORT"].includes(direction)
        ? null
        : direction === h4Direction,
    ])
  );
  const knownDirections = new Set(Object.values(directions));
  let alignmentStatus = "UNKNOWN";
  let alignmentDirection = "UNKNOWN";
  if (confirmedTimeframes) {
    alignmentDirection = "NEUTRAL";
    if (knownDirections.has("LONG") && knownDirections.has("SHORT")) {
      alignmentStatus = "CONFLICT";
    } else if (knownDirections.has("NEUTRAL")) {
      alignmentStatus = "NEUTRAL";
    } else {
      alignmentStatus = "ALIGNED";
      alignmentDirection = h4Direction;
    }
  }

  const h4 = timeframes["4h"];
  const parsedPrice = number(referencePrice);
  const price = parsedPrice != null && parsedPrice > 0 ? parsedPrice : null;
  const h4Ready = h4.confirmed === true;
  const distance = (ema) => {
    if (!h4Ready || price == null) return null;
    const value = percentDifference(price, ema);
    return Number.isFinite(value) ? value : null;
  };
  const distance20Pct = distance(h4.ema20);
  const distance50Pct = distance(h4.ema50);
  const nearestPeriod = distance20Pct == null || distance50Pct == null
    ? null
    : Math.abs(distance20Pct) <= Math.abs(distance50Pct) ? 20 : 50;
  const nearestDistancePct = nearestPeriod === 20
    ? distance20Pct : nearestPeriod === 50 ? distance50Pct : null;

  return {
    schemaVersion: 1,
    coin: coin ?? null,
    asOf: timestamp(asOf),
    closedCandlesOnly: true,
    warmupBars: EMA_CANDLE_COUNT,
    timeframes,
    confirmedTimeframes,
    alignment: {
      status: alignmentStatus,
      direction: alignmentDirection,
      directions,
      matches4h,
      perTimeframe: Object.fromEntries(Object.entries(timeframes).map(([interval, frame]) => [
        interval,
        { status: frame.status, direction: frame.direction, matches4h: matches4h[interval] },
      ])),
    },
    h4Reference: {
      ema20: h4Ready ? h4.ema20 : null,
      ema50: h4Ready ? h4.ema50 : null,
      lastCloseTime: h4Ready ? h4.lastCloseTime : null,
      referencePrice: price,
      referenceTime: price == null ? null : timestamp(referenceTime),
      distance20Pct,
      distance50Pct,
      nearestPeriod,
      nearestDistancePct,
      proximityStatus: "UNKNOWN",
      proximityReason: "threshold_not_configured",
    },
  };
}
