// Public BTC spot trades only. Bybit REST exposes at most 60 recent spot trades;
// it cannot backfill a complete hour. A separate long-lived process maintains
// these minute buckets. A Vercel request must never start this WebSocket.
// Docs: https://bybit-exchange.github.io/docs/v5/websocket/public/trade
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const BYBIT_SNAPSHOT_KEY = 'hl:btc-spot:bybit:v1';
export const BYBIT_SNAPSHOT_TTL_SECONDS = 90;

const isTime = (value) => Number.isSafeInteger(value) && value >= 0;
const minute = (value) => Math.floor(value / MINUTE_MS) * MINUTE_MS;
const blankBucket = (startMs) => ({ startMs, buyBase: 0, sellBase: 0, buyQuote: 0, sellQuote: 0, tradeCount: 0 });

/** Coverage is observed socket continuity, not the age of the oldest trade.
 * A quiet minute can be complete only after an acknowledged healthy session
 * and an observed trade's event time reaches its end. Pongs establish network
 * continuity, but cannot prove that the trade feed itself is not delayed.
 */
export function createBybitBuffer({
  now = Date.now,
  retentionMs = 70 * MINUTE_MS,
  staleAfterMs = 45_000,
  maxTradeIds = 500_000,
  maxFutureSkewMs = 5_000,
} = {}) {
  if (typeof now !== 'function' || !Number.isFinite(retentionMs) || retentionMs < 65 * MINUTE_MS
      || !Number.isFinite(staleAfterMs) || staleAfterMs <= 0
      || !Number.isSafeInteger(maxTradeIds) || maxTradeIds < 1
      || !Number.isFinite(maxFutureSkewMs) || maxFutureSkewMs < 0) {
    throw new Error('BYBIT_BUFFER_CONFIG_INVALID');
  }
  const buckets = new Map();
  const ids = new Map();
  const invalidMinutes = new Map();
  const finishedSessions = [];
  const events = [];
  let socketConnected = false;
  let acknowledged = false;
  let sessionStartMs = null;
  let lastReceiptAtMs = null;
  let lastEventAtMs = null;
  let lastPruneCutoff = null;

  function at(value = now()) {
    if (!isTime(value)) throw new Error('BYBIT_CLOCK_INVALID');
    return value;
  }
  function note(reason, atMs) {
    // Bound metadata during repeated failures as well as trade storage.
    if (!events.length || events.at(-1).reason !== reason || minute(events.at(-1).atMs) !== minute(atMs)) {
      events.push({ reason, atMs });
    }
  }
  function invalidateAt(timestampMs, reason) {
    if (timestampMs < minute(now() - retentionMs)) return;
    const key = minute(timestampMs);
    const reasons = invalidMinutes.get(key) || new Set();
    reasons.add(reason);
    invalidMinutes.set(key, reasons);
  }
  function invalidateUnknown(atMs, reason) {
    // A row with no usable event time cannot safely be assigned to a minute.
    // Invalidate retained history rather than guessing which total lost a trade.
    for (let start = minute(atMs - retentionMs); start <= minute(atMs); start += MINUTE_MS) {
      if (start >= 0) invalidateAt(start, reason);
    }
    note(reason, atMs);
  }
  function prune(atMs) {
    const cutoff = minute(atMs - retentionMs);
    // A busy public feed can carry hundreds of frames per second. Scanning the
    // entire deduplication map for each frame would turn ingestion quadratic.
    if (lastPruneCutoff === cutoff) return;
    lastPruneCutoff = cutoff;
    for (const key of buckets.keys()) if (key < cutoff) buckets.delete(key);
    for (const key of invalidMinutes.keys()) if (key < cutoff) invalidMinutes.delete(key);
    for (const [id, entry] of ids) if (entry.timestampMs < cutoff) ids.delete(id);
    while (finishedSessions.length && finishedSessions[0].endMs < cutoff) finishedSessions.shift();
    while (events.length && events[0].atMs < cutoff) events.shift();
  }
  function finishSession() {
    if (sessionStartMs !== null && lastReceiptAtMs !== null && lastReceiptAtMs >= sessionStartMs) {
      finishedSessions.push({ startMs: sessionStartMs, endMs: lastReceiptAtMs });
    }
    sessionStartMs = null;
  }
  function disconnected(reason = 'DISCONNECTED', time = now()) {
    const atMs = at(time);
    const safeReason = /^[A-Z_]{1,64}$/.test(reason) ? reason : 'DISCONNECTED';
    // Include the minute after the last observed message: loss may precede the
    // operating system's disconnect notification.
    if (lastReceiptAtMs !== null) {
      for (let start = Math.max(minute(lastReceiptAtMs), minute(atMs - retentionMs)); start <= minute(atMs); start += MINUTE_MS) {
        invalidateAt(start, safeReason);
      }
    } else {
      invalidateAt(atMs, safeReason);
    }
    finishSession();
    socketConnected = false;
    acknowledged = false;
    note(safeReason, atMs);
    prune(atMs);
  }
  function refreshHealth(atMs) {
    if (socketConnected && lastReceiptAtMs !== null && atMs - lastReceiptAtMs > staleAfterMs) {
      disconnected('STALE_STREAM', atMs);
    }
  }
  function connected(time = now()) {
    const atMs = at(time);
    if (socketConnected) disconnected('RECONNECTED', atMs);
    socketConnected = true;
    acknowledged = false;
    sessionStartMs = null;
    lastReceiptAtMs = atMs;
    prune(atMs);
  }
  function heartbeat(time = now()) {
    const atMs = at(time);
    refreshHealth(atMs);
    if (!socketConnected) return false;
    if (lastReceiptAtMs !== null && atMs < lastReceiptAtMs) {
      invalidateUnknown(atMs, 'CLOCK_REGRESSION');
      disconnected('CLOCK_REGRESSION', atMs);
      return false;
    }
    lastReceiptAtMs = atMs;
    return true;
  }
  function subscribed(time = now()) {
    const atMs = at(time);
    if (!heartbeat(atMs)) return false;
    if (!acknowledged) sessionStartMs = atMs;
    acknowledged = true;
    return true;
  }

  function ingest(message, time = now()) {
    const receivedAtMs = at(time);
    prune(receivedAtMs);
    let payload;
    try {
      payload = typeof message === 'string' ? JSON.parse(message) : message;
    } catch {
      invalidateUnknown(receivedAtMs, 'MALFORMED_MESSAGE');
      return { accepted: 0, duplicates: 0, invalid: 1 };
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      invalidateUnknown(receivedAtMs, 'MALFORMED_MESSAGE');
      return { accepted: 0, duplicates: 0, invalid: 1 };
    }
    if (payload.op === 'subscribe') {
      if (payload.success === true) subscribed(receivedAtMs);
      else disconnected('SUBSCRIBE_REJECTED', receivedAtMs);
      return { accepted: 0, duplicates: 0, invalid: payload.success === true ? 0 : 1 };
    }
    if (payload.op === 'pong' || (payload.op === 'ping' && payload.ret_msg === 'pong')) {
      heartbeat(receivedAtMs);
      return { accepted: 0, duplicates: 0, invalid: 0 };
    }
    if (payload.topic !== 'publicTrade.BTCUSDT') {
      if (typeof payload.topic !== 'string') {
        invalidateUnknown(receivedAtMs, 'MALFORMED_MESSAGE');
        return { accepted: 0, duplicates: 0, invalid: 1 };
      }
      // An unrelated channel is neither BTC data nor evidence of this feed's health.
      return { accepted: 0, duplicates: 0, invalid: 0 };
    }
    if (!Array.isArray(payload.data) || !payload.data.length || payload.data.length > 1024) {
      invalidateUnknown(receivedAtMs, 'MALFORMED_MESSAGE');
      return { accepted: 0, duplicates: 0, invalid: 1 };
    }
    heartbeat(receivedAtMs);
    let accepted = 0;
    let duplicates = 0;
    let invalid = 0;
    for (const row of payload.data) {
      const timestampMs = row && typeof row === 'object' ? row.T : null;
      const price = row && typeof row.p === 'string' && row.p.trim() ? Number(row.p) : NaN;
      const size = row && typeof row.v === 'string' && row.v.trim() ? Number(row.v) : NaN;
      const quote = price * size;
      const valid = row && typeof row === 'object' && !Array.isArray(row)
        && row.s === 'BTCUSDT' && typeof row.i === 'string' && row.i.trim().length > 0 && row.i.length <= 128
        && (row.S === 'Buy' || row.S === 'Sell') && isTime(timestampMs)
        && timestampMs <= receivedAtMs + maxFutureSkewMs
        && Number.isFinite(price) && price > 0 && Number.isFinite(size) && size > 0
        && Number.isFinite(quote) && quote > 0;
      if (!valid) {
        invalid += 1;
        if (isTime(timestampMs) && timestampMs <= receivedAtMs + maxFutureSkewMs) {
          invalidateAt(timestampMs, 'INVALID_TRADE');
          note('INVALID_TRADE', receivedAtMs);
        } else {
          invalidateUnknown(receivedAtMs, 'INVALID_TRADE');
        }
        continue;
      }
      if (timestampMs < minute(receivedAtMs - retentionMs)) continue;
      const signature = `${timestampMs}|${row.S}|${price}|${size}`;
      const previous = ids.get(row.i);
      if (previous) {
        duplicates += 1;
        if (previous.signature !== signature) {
          invalidateAt(previous.timestampMs, 'CONFLICTING_DUPLICATE');
          invalidateAt(timestampMs, 'CONFLICTING_DUPLICATE');
          note('CONFLICTING_DUPLICATE', receivedAtMs);
          invalid += 1;
        }
        continue;
      }
      if (receivedAtMs - timestampMs > 5_000) {
        // The requesting service leaves five seconds for publication. A newly
        // observed older trade can revise a previously returned bucket; retain
        // its amounts but keep that minute incomplete until it ages out.
        invalidateAt(timestampMs, 'LATE_TRADE');
        note('LATE_TRADE', receivedAtMs);
      }
      if (ids.size >= maxTradeIds) {
        // Do not discard IDs and count retransmissions again. Reject new rows
        // and invalidate their minutes until retention pruning frees capacity.
        invalidateAt(timestampMs, 'BUFFER_OVERFLOW');
        note('BUFFER_OVERFLOW', receivedAtMs);
        invalid += 1;
        continue;
      }
      const startMs = minute(timestampMs);
      const bucket = buckets.get(startMs) || blankBucket(startMs);
      const baseField = row.S === 'Buy' ? 'buyBase' : 'sellBase';
      const quoteField = row.S === 'Buy' ? 'buyQuote' : 'sellQuote';
      if (!Number.isFinite(bucket[baseField] + size) || !Number.isFinite(bucket[quoteField] + quote)) {
        invalidateAt(timestampMs, 'NUMERIC_OVERFLOW');
        note('NUMERIC_OVERFLOW', receivedAtMs);
        invalid += 1;
        continue;
      }
      ids.set(row.i, { timestampMs, signature });
      bucket[baseField] += size;
      bucket[quoteField] += quote;
      bucket.tradeCount += 1;
      buckets.set(startMs, bucket);
      lastEventAtMs = lastEventAtMs === null ? timestampMs : Math.max(lastEventAtMs, timestampMs);
      accepted += 1;
    }
    return { accepted, duplicates, invalid };
  }

  function snapshot(asOfMs) {
    const generatedAtMs = at();
    if (!isTime(asOfMs) || asOfMs % MINUTE_MS !== 0 || asOfMs > generatedAtMs || asOfMs < HOUR_MS) {
      throw new Error('BYBIT_SNAPSHOT_TIME_INVALID');
    }
    refreshHealth(generatedAtMs);
    prune(generatedAtMs);
    const fromMs = asOfMs - HOUR_MS;
    const sessions = [...finishedSessions];
    if (acknowledged && sessionStartMs !== null && lastReceiptAtMs !== null) {
      sessions.push({ startMs: sessionStartMs, endMs: lastReceiptAtMs });
    }
    const reasons = new Set();
    const output = [];
    for (let startMs = fromMs; startMs < asOfMs; startMs += MINUTE_MS) {
      const bad = invalidMinutes.get(startMs);
      const coveringSession = sessions.find((session) => session.startMs <= startMs && session.endMs >= startMs + MINUTE_MS);
      const covered = coveringSession !== undefined;
      const watermarked = lastEventAtMs !== null && lastEventAtMs >= startMs + MINUTE_MS;
      const complete = covered && watermarked && !bad && startMs >= minute(generatedAtMs - retentionMs);
      const minuteReasons = new Set();
      if (!covered) minuteReasons.add('MISSING_COVERAGE');
      if (!watermarked) minuteReasons.add('EVENT_WATERMARK_BEHIND');
      if (bad) for (const reason of bad) minuteReasons.add(reason);
      if (startMs < minute(generatedAtMs - retentionMs)) minuteReasons.add('OUTSIDE_RETENTION');
      for (const reason of minuteReasons) reasons.add(reason);
      // Add evidence for independent validation; the completeness rule above is unchanged.
      output.push({ ...(buckets.get(startMs) || blankBucket(startMs)), complete,
        coverageStartMs: coveringSession?.startMs ?? null,
        coverageEndMs: coveringSession?.endMs ?? null,
        reasonCodes: [...minuteReasons].sort() });
    }
    for (const event of events) if (event.atMs >= fromMs) reasons.add(event.reason);
    if (!socketConnected) reasons.add('DISCONNECTED');
    else if (!acknowledged) reasons.add('UNSUBSCRIBED');
    return {
      schemaVersion: 1,
      exchange: 'bybit',
      market: 'BTCUSDT',
      quoteCurrency: 'USDT',
      generatedAtMs,
      asOfMs,
      lastEventAtMs,
      lastReceiptAtMs,
      connected: socketConnected && acknowledged,
      buckets: output,
      reasonCodes: [...reasons].sort(),
    };
  }

  return { connected, subscribed, heartbeat, disconnected, ingest, snapshot };
}

export function getBybitStorageConfig(env = process.env) {
  const aliases = [
    ['STORAGE_REDIS_REST_URL', 'STORAGE_REDIS_REST_TOKEN'],
    ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
    ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
    ['STORAGE_KV_REST_API_URL', 'STORAGE_KV_REST_API_TOKEN'],
    ['REDIS_REST_URL', 'REDIS_REST_TOKEN'],
    ['STORAGE_URL', 'STORAGE_TOKEN'],
    ['STORAGE_REST_API_URL', 'STORAGE_REST_API_TOKEN'],
    ['STORAGE_UPSTASH_REDIS_REST_URL', 'STORAGE_UPSTASH_REDIS_REST_TOKEN'],
  ];
  for (const [urlName, tokenName] of aliases) {
    const value = env[urlName];
    const token = env[tokenName];
    if (!value && !token) continue;
    if (typeof value !== 'string' || !value || typeof token !== 'string' || !token) {
      throw new Error('BYBIT_STORAGE_CONFIG_INVALID');
    }
    let url;
    try { url = new URL(value); } catch { throw new Error('BYBIT_STORAGE_CONFIG_INVALID'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error('BYBIT_STORAGE_CONFIG_INVALID');
    }
    return { url: url.toString().replace(/\/$/, ''), token, key: BYBIT_SNAPSHOT_KEY };
  }
  return null;
}

/** Structural validation only; the requesting service checks freshness and the
 * exact common as-of window. An expired/partial snapshot must stay observable.
 */
export function validateBybitSnapshot(value) {
  const fail = () => { throw new Error('BYBIT_SNAPSHOT_SCHEMA_INVALID'); };
  if (!value || typeof value !== 'object' || value.schemaVersion !== 1
      || value.exchange !== 'bybit' || value.market !== 'BTCUSDT' || value.quoteCurrency !== 'USDT'
      || !isTime(value.generatedAtMs) || !isTime(value.asOfMs) || value.asOfMs % MINUTE_MS !== 0
      || value.asOfMs > value.generatedAtMs || value.asOfMs < HOUR_MS
      || !(value.lastEventAtMs === null || isTime(value.lastEventAtMs))
      || (value.lastEventAtMs !== null && value.lastEventAtMs > value.generatedAtMs + 5_000)
      || typeof value.connected !== 'boolean' || !Array.isArray(value.buckets) || value.buckets.length !== 60
      || !Array.isArray(value.reasonCodes) || value.reasonCodes.length > 64
      || value.reasonCodes.some((reason) => typeof reason !== 'string' || !/^[A-Z_]{1,64}$/.test(reason))) fail();
  // Optional for rolling compatibility with snapshots from the previous worker.
  // A strict verifier treats their absence as UNKNOWN, never as successful proof.
  if (Object.hasOwn(value, 'lastReceiptAtMs') && value.lastReceiptAtMs !== null &&
      (!isTime(value.lastReceiptAtMs) || value.lastReceiptAtMs > value.generatedAtMs)) fail();
  for (let index = 0; index < value.buckets.length; index += 1) {
    const bucket = value.buckets[index];
    if (!bucket || bucket.startMs !== value.asOfMs - HOUR_MS + index * MINUTE_MS
        || typeof bucket.complete !== 'boolean' || !Number.isSafeInteger(bucket.tradeCount) || bucket.tradeCount < 0
        || ['buyBase', 'sellBase', 'buyQuote', 'sellQuote'].some((key) => !Number.isFinite(bucket[key]) || bucket[key] < 0)
        || (bucket.buyBase === 0) !== (bucket.buyQuote === 0)
        || (bucket.sellBase === 0) !== (bucket.sellQuote === 0)
        || (bucket.tradeCount === 0) !== (bucket.buyBase + bucket.sellBase === 0)) fail();
    if (Object.hasOwn(bucket, 'reasonCodes') && (!Array.isArray(bucket.reasonCodes)
        || bucket.reasonCodes.length > 64
        || bucket.reasonCodes.some((reason) => typeof reason !== 'string' || !/^[A-Z_]{1,64}$/.test(reason))
        || (bucket.complete && bucket.reasonCodes.length))) fail();
    if (Object.hasOwn(bucket, 'coverageStartMs') || Object.hasOwn(bucket, 'coverageEndMs')) {
      const missing = bucket.coverageStartMs === null && bucket.coverageEndMs === null;
      if (!missing && (!isTime(bucket.coverageStartMs) || !isTime(bucket.coverageEndMs)
          || bucket.coverageStartMs > bucket.coverageEndMs || bucket.coverageEndMs > value.generatedAtMs)) fail();
      if (bucket.complete && (missing || bucket.coverageStartMs > bucket.startMs
          || bucket.coverageEndMs < bucket.startMs + MINUTE_MS)) fail();
    }
  }
  return value;
}

export async function readBybitSnapshot({ request, deadlineMs, env = process.env } = {}) {
  const config = getBybitStorageConfig(env);
  if (!config) return null;
  try {
    const { data } = await request(config.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['GET', config.key]),
      deadlineMs,
    });
    if (!data || typeof data !== 'object' || data.error || !Object.hasOwn(data, 'result')) {
      throw new Error('BYBIT_STORAGE_RESPONSE_INVALID');
    }
    if (data.result === null) return null;
    if (typeof data.result !== 'string') throw new Error('BYBIT_SNAPSHOT_SCHEMA_INVALID');
    return validateBybitSnapshot(JSON.parse(data.result));
  } catch (cause) {
    // Never propagate a bearer token, response body, or configured storage URL.
    const error = new Error('BYBIT_STORAGE_READ_FAILED');
    error.code = 'BYBIT_STORAGE_READ_FAILED';
    const allowed = new Set(['TIMEOUT', 'DEADLINE_EXCEEDED', 'HTTP_ERROR', 'RATE_LIMITED',
      'FETCH_FAILED', 'NETWORK_ERROR', 'INVALID_JSON', 'BYBIT_STORAGE_RESPONSE_INVALID', 'BYBIT_SNAPSHOT_SCHEMA_INVALID']);
    const code = typeof cause?.code === 'string' ? cause.code : cause?.message;
    error.diagnostic = { code: allowed.has(code) ? code : 'STORAGE_READ_FAILED',
      ...(Number.isInteger(cause?.status) && cause.status >= 100 && cause.status <= 599 ? { status: cause.status } : {}) };
    throw error;
  }
}

export async function writeBybitSnapshot({ snapshot, request, deadlineMs, env = process.env } = {}) {
  const config = getBybitStorageConfig(env);
  if (!config) throw new Error('BYBIT_STORAGE_UNCONFIGURED');
  validateBybitSnapshot(snapshot);
  try {
    const { data } = await request(config.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['SET', config.key, JSON.stringify(snapshot), 'EX', String(BYBIT_SNAPSHOT_TTL_SECONDS)]),
      deadlineMs,
    });
    if (!data || data.error || data.result !== 'OK') throw new Error('BYBIT_STORAGE_RESPONSE_INVALID');
  } catch {
    const error = new Error('BYBIT_STORAGE_WRITE_FAILED');
    error.code = 'BYBIT_STORAGE_WRITE_FAILED';
    throw error;
  }
}
