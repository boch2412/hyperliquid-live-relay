import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BYBIT_SNAPSHOT_KEY,
  createBybitBuffer,
  getBybitStorageConfig,
  readBybitSnapshot,
  validateBybitSnapshot,
  writeBybitSnapshot,
} from '../lib/bybit-spot.js';
import { startBybitCollector } from '../scripts/collect-bybit-spot.mjs';

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 5, 0, 0, 0);
const env = { UPSTASH_REDIS_REST_URL: 'https://example.upstash.io', UPSTASH_REDIS_REST_TOKEN: 'test-token' };
const frame = (...data) => ({ topic: 'publicTrade.BTCUSDT', type: 'snapshot', data });
const trade = (id, timestamp, side = 'Buy', size = '0.25', price = '100000') => ({
  i: id, T: timestamp, s: 'BTCUSDT', S: side, v: size, p: price, seq: 99,
});

function harness(options = {}) {
  let time = START;
  const buffer = createBybitBuffer({ now: () => time, ...options });
  return {
    buffer,
    get time() { return time; },
    setTime(value) { time = value; },
    start(value = time) {
      time = value;
      buffer.connected();
      buffer.ingest({ op: 'subscribe', success: true });
    },
    advance(to) {
      while (time + 20_000 < to) {
        time += 20_000;
        buffer.heartbeat();
      }
      time = to;
      buffer.heartbeat();
    },
    snapshot(end) {
      time = Math.max(time, end + 5_000);
      // A new-minute trade supplies event-time evidence without adding volume
      // to the preceding half-open [start, end) reporting window.
      buffer.ingest(frame(trade(`watermark-${end}`, end)));
      return buffer.snapshot(end);
    },
  };
}

function fullSnapshot() {
  const h = harness();
  h.start();
  h.advance(START + 60 * MINUTE);
  return h.snapshot(START + 60 * MINUTE);
}

test('Bybit taker buy/sell normalization uses every trade ID, including repeated seq', () => {
  const h = harness();
  h.start();
  h.setTime(START + 1_000);
  assert.deepEqual(h.buffer.ingest(frame(trade('a', h.time))), { accepted: 1, duplicates: 0, invalid: 0 });
  assert.deepEqual(h.buffer.ingest(frame(trade('b', h.time, 'Sell', '0.1'))), { accepted: 1, duplicates: 0, invalid: 0 });
  assert.deepEqual(h.buffer.ingest(frame(trade('a', h.time), trade('b', h.time, 'Sell', '0.1'))), { accepted: 0, duplicates: 2, invalid: 0 });
  h.advance(START + MINUTE);
  const bucket = h.snapshot(START + MINUTE).buckets.at(-1);
  assert.deepEqual(bucket, { startMs: START, buyBase: 0.25, sellBase: 0.1, buyQuote: 25000, sellQuote: 10000,
    tradeCount: 2, complete: true, coverageStartMs: START, coverageEndMs: START + MINUTE + 5_000, reasonCodes: [] });
});

test('a trade snapshot without acknowledged coverage cannot make complete 15m or 1h totals', () => {
  const h = harness();
  h.buffer.connected();
  h.setTime(START + 1_000);
  h.buffer.ingest(frame(trade('before-ack', h.time)));
  h.advance(START + 15 * MINUTE);
  const snapshot = h.snapshot(START + 15 * MINUTE);
  assert.equal(snapshot.connected, false);
  assert.equal(snapshot.buckets.some((bucket) => bucket.complete), false);
  assert.ok(snapshot.reasonCodes.includes('UNSUBSCRIBED'));
  assert.equal(snapshot.buckets.reduce((count, bucket) => count + bucket.tradeCount, 0), 1);
});

test('warmup completes 15m before 1h, and never completes the initial partial minute', () => {
  const h = harness();
  h.start(START + 30_000);
  h.advance(START + 15 * MINUTE);
  let snapshot = h.snapshot(START + 15 * MINUTE);
  assert.equal(snapshot.buckets.slice(-15).every((bucket) => bucket.complete), false);
  h.advance(START + 16 * MINUTE);
  snapshot = h.snapshot(START + 16 * MINUTE);
  assert.equal(snapshot.buckets.slice(-15).every((bucket) => bucket.complete), true);
  assert.equal(snapshot.buckets.every((bucket) => bucket.complete), false);
  assert.equal(snapshot.buckets.find((bucket) => bucket.startMs === START).complete, false);
});

test('a continuous quiet hour needs an event-time watermark before zero-volume minutes are complete', () => {
  const h = harness();
  h.start();
  h.advance(START + 60 * MINUTE);
  h.setTime(START + 60 * MINUTE + 5_000);
  const heartbeatOnly = h.buffer.snapshot(START + 60 * MINUTE);
  assert.equal(heartbeatOnly.connected, true);
  assert.equal(heartbeatOnly.buckets.some((bucket) => bucket.complete), false);
  assert.ok(heartbeatOnly.reasonCodes.includes('EVENT_WATERMARK_BEHIND'));
  const snapshot = fullSnapshot();
  assert.equal(snapshot.connected, true);
  assert.equal(snapshot.buckets.length, 60);
  assert.equal(snapshot.buckets.every((bucket) => bucket.complete && bucket.tradeCount === 0), true);
  assert.equal(snapshot.lastEventAtMs, START + 60 * MINUTE);
  assert.deepEqual(snapshot.reasonCodes, []);
  assert.equal(validateBybitSnapshot(snapshot), snapshot);
});

test('coverage stops at last received heartbeat, not at wall clock or an outgoing ping', () => {
  const h = harness();
  h.start();
  h.advance(START + 50_000);
  h.setTime(START + MINUTE + 5_000);
  const snapshot = h.buffer.snapshot(START + MINUTE);
  assert.equal(snapshot.connected, true);
  assert.equal(snapshot.buckets.at(-1).complete, false);
});

test('disconnect and reconnect leave affected minute incomplete while preserving sound history', () => {
  const h = harness();
  h.start();
  h.advance(START + 20 * MINUTE);
  h.setTime(START + 20 * MINUTE + 5_000);
  h.buffer.disconnected();
  h.start(START + 20 * MINUTE + 10_000);
  h.advance(START + 60 * MINUTE);
  const snapshot = h.snapshot(START + 60 * MINUTE);
  assert.equal(snapshot.connected, true);
  assert.equal(snapshot.buckets[19].complete, true);
  assert.equal(snapshot.buckets[20].complete, false);
  assert.equal(snapshot.buckets[21].complete, true);
  assert.ok(snapshot.reasonCodes.includes('DISCONNECTED'));
});

test('stale stream goes disconnected and cannot manufacture later zero-volume buckets', () => {
  const h = harness();
  h.start();
  h.advance(START + 15 * MINUTE);
  h.setTime(START + 17 * MINUTE + 5_000);
  const snapshot = h.buffer.snapshot(START + 17 * MINUTE);
  assert.equal(snapshot.connected, false);
  assert.ok(snapshot.reasonCodes.includes('STALE_STREAM'));
  assert.equal(snapshot.buckets.at(-1).complete, false);
  assert.equal(snapshot.buckets.at(-2).complete, false);
  assert.equal(h.buffer.heartbeat(), false, 'a pong after loss cannot restore coverage without a new acknowledged session');
});

test('invalid trade invalidates its minute but retains valid observations and adjacent minutes', () => {
  const h = harness();
  h.start();
  h.advance(START + 10 * MINUTE + 1_000);
  const result = h.buffer.ingest(frame(trade('good', h.time), trade('bad', h.time, 'Buy', 'not-a-number')));
  assert.deepEqual(result, { accepted: 1, duplicates: 0, invalid: 1 });
  h.advance(START + 60 * MINUTE);
  const snapshot = h.snapshot(START + 60 * MINUTE);
  assert.equal(snapshot.buckets[9].complete, true);
  assert.equal(snapshot.buckets[10].complete, false);
  assert.equal(snapshot.buckets[10].buyQuote, 25000);
  assert.equal(snapshot.buckets[11].complete, true);
  assert.ok(snapshot.reasonCodes.includes('INVALID_TRADE'));
});

test('a delayed new trade retains observed volume but invalidates its previously covered minute', () => {
  const h = harness();
  h.start();
  h.advance(START + 60 * MINUTE);
  assert.equal(h.snapshot(START + 60 * MINUTE).buckets[10].complete, true);
  h.setTime(h.time + 1_000);
  h.buffer.ingest(frame(trade('late-event', START + 10 * MINUTE + 1_000)));
  const snapshot = h.buffer.snapshot(START + 60 * MINUTE);
  assert.equal(snapshot.buckets[10].complete, false);
  assert.equal(snapshot.buckets[10].buyQuote, 25000);
  assert.ok(snapshot.reasonCodes.includes('LATE_TRADE'));
});

test('malformed JSON and missing event times invalidate retained history without throwing', () => {
  const h = harness();
  h.start();
  h.advance(START + 60 * MINUTE);
  assert.equal(h.buffer.ingest('{').invalid, 1);
  const row = trade('bad-time', h.time);
  delete row.T;
  assert.equal(h.buffer.ingest(frame(row)).invalid, 1);
  const snapshot = h.snapshot(START + 60 * MINUTE);
  assert.equal(snapshot.buckets.some((bucket) => bucket.complete), false);
  assert.ok(snapshot.reasonCodes.includes('MALFORMED_MESSAGE'));
  assert.ok(snapshot.reasonCodes.includes('INVALID_TRADE'));
});

test('conflicting duplicate IDs invalidate both affected minutes and never double count', () => {
  const h = harness();
  h.start();
  h.setTime(START + 1_000);
  h.buffer.ingest(frame(trade('same-id', h.time)));
  h.advance(START + MINUTE + 1_000);
  const result = h.buffer.ingest(frame(trade('same-id', h.time, 'Sell')));
  assert.deepEqual(result, { accepted: 0, duplicates: 1, invalid: 1 });
  h.advance(START + 2 * MINUTE);
  const snapshot = h.snapshot(START + 2 * MINUTE);
  assert.equal(snapshot.buckets.at(-1).complete, false);
  assert.equal(snapshot.buckets.at(-2).complete, false);
  assert.equal(snapshot.buckets.reduce((sum, bucket) => sum + bucket.tradeCount, 0), 1);
});

test('bounded ID storage fails incomplete on overflow instead of recounting duplicates', () => {
  const h = harness({ maxTradeIds: 1 });
  h.start();
  h.setTime(START + 1_000);
  h.buffer.ingest(frame(trade('a', h.time)));
  assert.equal(h.buffer.ingest(frame(trade('b', h.time))).invalid, 1);
  assert.equal(h.buffer.ingest(frame(trade('a', h.time))).duplicates, 1);
  h.advance(START + MINUTE);
  const snapshot = h.snapshot(START + MINUTE);
  assert.equal(snapshot.buckets.at(-1).tradeCount, 1);
  assert.equal(snapshot.buckets.at(-1).complete, false);
  assert.ok(snapshot.reasonCodes.includes('BUFFER_OVERFLOW'));
});

test('invalid sides, future timestamps and wrong symbols never become signed volume', () => {
  const h = harness();
  h.start();
  h.setTime(START + 1_000);
  const rows = [trade('side', h.time, 'Unknown'), trade('future', h.time + 10_000), { ...trade('market', h.time), s: 'ETHUSDT' }, trade('   ', h.time)];
  assert.deepEqual(h.buffer.ingest(frame(...rows)), { accepted: 0, duplicates: 0, invalid: 4 });
  h.advance(START + MINUTE);
  assert.equal(h.snapshot(START + MINUTE).buckets.at(-1).tradeCount, 0);
});

test('storage is optional and accepts existing matching URL/token aliases', async () => {
  assert.equal(await readBybitSnapshot({ env: {}, request: () => assert.fail('unconfigured storage must not be called') }), null);
  for (const [urlName, tokenName] of [
    ['STORAGE_REDIS_REST_URL', 'STORAGE_REDIS_REST_TOKEN'],
    ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
    ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
    ['STORAGE_URL', 'STORAGE_TOKEN'],
    ['STORAGE_REST_API_URL', 'STORAGE_REST_API_TOKEN'],
    ['STORAGE_UPSTASH_REDIS_REST_URL', 'STORAGE_UPSTASH_REDIS_REST_TOKEN'],
  ]) {
    assert.deepEqual(getBybitStorageConfig({ [urlName]: 'https://example.upstash.io/', [tokenName]: 'token' }), {
      url: 'https://example.upstash.io', token: 'token', key: BYBIT_SNAPSHOT_KEY,
    });
  }
  assert.throws(() => getBybitStorageConfig({ UPSTASH_REDIS_REST_URL: 'https://example.upstash.io' }), /CONFIG_INVALID/);
  assert.throws(() => getBybitStorageConfig({ ...env, UPSTASH_REDIS_REST_URL: 'http://example.upstash.io' }), /CONFIG_INVALID/);
});

test('snapshot read carries deadline, validates schema and permits root to inspect stale data', async () => {
  const expected = fullSnapshot();
  const snapshot = await readBybitSnapshot({
    env,
    deadlineMs: 123456,
    request: async (url, options) => {
      assert.equal(url, 'https://example.upstash.io');
      assert.equal(options.deadlineMs, 123456);
      assert.equal(options.headers.Authorization, 'Bearer test-token');
      assert.deepEqual(JSON.parse(options.body), ['GET', BYBIT_SNAPSHOT_KEY]);
      return { data: { result: JSON.stringify(expected) } };
    },
  });
  assert.deepEqual(snapshot, expected);
  assert.equal(await readBybitSnapshot({ env, request: async () => ({ data: { result: null } }) }), null);
});

test('storage outages, HTTP 200 errors and malformed snapshots fail with sanitized errors', async () => {
  const malformed = fullSnapshot();
  malformed.buckets[0].complete = 'true';
  for (const request of [
    async () => { throw new Error('Bearer secret-token https://private.invalid'); },
    async () => ({ data: { error: 'denied secret-token' } }),
    async () => ({ data: { result: '{broken' } }),
    async () => ({ data: { result: JSON.stringify(malformed) } }),
    async () => ({ data: { result: {} } }),
  ]) {
    await assert.rejects(() => readBybitSnapshot({ env, request }), (error) => {
      assert.equal(error.message, 'BYBIT_STORAGE_READ_FAILED');
      assert.equal(error.code, 'BYBIT_STORAGE_READ_FAILED');
      assert.equal(error.message.includes('secret-token'), false);
      return true;
    });
  }
});

test('snapshot schema rejects missing minutes, negative amounts and inconsistent zero volume', () => {
  const missing = fullSnapshot();
  missing.buckets.splice(5, 1);
  assert.throws(() => validateBybitSnapshot(missing), /SCHEMA_INVALID/);
  const wrongStart = fullSnapshot();
  wrongStart.buckets[1].startMs += MINUTE;
  assert.throws(() => validateBybitSnapshot(wrongStart), /SCHEMA_INVALID/);
  const negative = fullSnapshot();
  negative.buckets[0].buyBase = -1;
  assert.throws(() => validateBybitSnapshot(negative), /SCHEMA_INVALID/);
  const inconsistent = fullSnapshot();
  inconsistent.buckets[0].buyQuote = 1;
  assert.throws(() => validateBybitSnapshot(inconsistent), /SCHEMA_INVALID/);
});

test('worker snapshot SET uses expiring key and rejects storage failure', async () => {
  const snapshot = fullSnapshot();
  let command;
  await writeBybitSnapshot({ snapshot, env, deadlineMs: 42, request: async (_url, options) => {
    command = JSON.parse(options.body);
    assert.equal(options.deadlineMs, 42);
    return { data: { result: 'OK' } };
  } });
  assert.deepEqual(command.slice(0, 2), ['SET', BYBIT_SNAPSHOT_KEY]);
  assert.deepEqual(JSON.parse(command[2]), snapshot);
  assert.deepEqual(command.slice(3), ['EX', '90']);
  await assert.rejects(() => writeBybitSnapshot({ snapshot, env, request: async () => ({ data: { error: 'write denied' } }) }), /BYBIT_STORAGE_WRITE_FAILED/);
});

test('persistent worker subscribes only to BTC spot and publishes disconnected state on graceful stop', async () => {
  let time = START;
  let socket;
  const writes = [];
  class FakeWebSocket extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    sent = [];
    constructor(url) {
      super();
      assert.equal(url, 'wss://stream.bybit.com/v5/public/spot');
      socket = this;
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
        this.receive({ op: 'subscribe', success: true });
      });
    }
    send(message) { this.sent.push(JSON.parse(message)); }
    receive(message) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  const collector = await startBybitCollector({
    env,
    now: () => time,
    WebSocketClass: FakeWebSocket,
    request: async (_url, options) => {
      const command = JSON.parse(options.body);
      writes.push(JSON.parse(command[2]));
      return { data: { result: 'OK' } };
    },
    log: () => assert.fail('successful worker must not log a failure'),
  });
  try {
    assert.deepEqual(socket.sent, [{ op: 'subscribe', args: ['publicTrade.BTCUSDT'] }]);
    assert.equal(writes[0].buckets.some((bucket) => bucket.complete), false, 'startup cannot provide historical coverage');
    for (let offset = 20_000; offset <= 2 * MINUTE; offset += 20_000) {
      time = START + offset;
      socket.receive({ op: 'pong' });
    }
    socket.receive(frame(trade('worker-watermark', time)));
    time += 5_000;
  } finally {
    await collector.stop();
  }
  assert.equal(socket.readyState, 3);
  const final = writes.at(-1);
  assert.equal(final.connected, false);
  assert.ok(final.reasonCodes.includes('SHUTDOWN'));
  assert.equal(final.buckets.at(-1).complete, true, 'completed healthy history remains observable after shutdown');
});
