import test from "node:test";
import assert from "node:assert/strict";
import { createSpotTransport, SpotTransportError } from "../lib/spot-transport.js";

const EPOCH = Date.UTC(2026, 11, 5);
const BINANCE = "https://api.binance.com/api/v3/aggTrades?symbol=BTCUSDT";
const COINBASE = "https://api.exchange.coinbase.com/products/BTC-USD/trades";
const OKX = "https://www.okx.com/api/v5/market/history-trades?instId=BTC-USDT";
const BYBIT = "https://api.bybit.com/v5/market/recent-trade?category=spot&symbol=BTCUSDT";
const KRAKEN = "https://api.kraken.com/0/public/Trades?pair=XBTUSD";

class Clock {
  time = EPOCH;
  sequence = 0;
  timers = new Map();
  now = () => this.time;
  setTimer = (callback, delay) => {
    const id = ++this.sequence;
    this.timers.set(id, { callback, at: this.time + delay });
    return id;
  };
  clearTimer = id => this.timers.delete(id);
  sleep = delay => new Promise(resolve => this.setTimer(resolve, delay));
  async flush() {
    // Drain the nested transport/scheduler/body-read promise chains.
    for (let i = 0; i < 60; i += 1) await Promise.resolve();
  }
  async advance(delay) {
    const target = this.time + delay;
    await this.flush();
    for (;;) {
      const next = [...this.timers].filter(([, value]) => value.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      const [id, value] = next;
      this.time = value.at;
      this.timers.delete(id);
      value.callback();
      await this.flush();
    }
    this.time = target;
    await this.flush();
  }
  async settle(promise) {
    let done = false;
    const watched = promise.finally(() => { done = true; });
    // Attach a rejection observer while advancing timers, then rethrow below.
    watched.catch(() => {});
    for (let step = 0; step < 1_000; step += 1) {
      await this.flush();
      if (done) return watched;
      const next = Math.min(...[...this.timers.values()].map(value => value.at));
      assert.ok(Number.isFinite(next), "a pending operation must have a wake-up timer");
      await this.advance(Math.max(0, next - this.time));
    }
    assert.fail("transport failed to settle within 1,000 timer steps");
  }
}

function response(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers });
}

function transport(clock, fetchImpl, overrides = {}) {
  return createSpotTransport({
    now: clock.now, sleep: clock.sleep,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    fetchImpl, ...overrides,
  });
}

test("success forwards request options and normalizes Coinbase cursor headers", async () => {
  const clock = new Clock();
  let observed;
  const request = transport(clock, async (url, options) => {
    observed = { url, options };
    return response([{ trade_id: 123 }], 200, { "CB-AFTER": "123", "CB-BEFORE": "130" });
  });
  const result = await request(COINBASE, { method: "GET", headers: { Accept: "application/json" } });
  assert.deepEqual(result.data, [{ trade_id: 123 }]);
  assert.equal(result.headers["cb-after"], "123");
  assert.equal(result.headers["cb-before"], "130");
  assert.equal(result.requestedAtMs, EPOCH);
  assert.equal(result.receivedAtMs, EPOCH);
  assert.equal(observed.options.method, "GET");
  assert.deepEqual(observed.options.headers, { Accept: "application/json" });
  assert.ok(observed.options.signal instanceof AbortSignal);
});

test("generic Redis REST forwards POST headers/body without exchange error interpretation", async () => {
  const clock = new Clock();
  let observed;
  const request = transport(clock, async (url, options) => {
    observed = options;
    return response({ result: "OK", code: "50011", error: [] });
  });
  const data = await request("https://example-redis.upstash.io", {
    method: "POST", headers: { Authorization: "Bearer test-only" }, body: '["PING"]',
  });
  assert.equal(data.data.result, "OK");
  assert.equal(observed.method, "POST");
  assert.equal(observed.body, '["PING"]');
  assert.equal(observed.headers.Authorization, "Bearer test-only");
});

test("429 exponential backoff uses four retries, five total attempts", async () => {
  const clock = new Clock();
  const starts = [];
  const request = transport(clock, async () => {
    starts.push(clock.now() - EPOCH);
    return starts.length < 5 ? response({}, 429) : response([]);
  });
  await clock.settle(request(BINANCE));
  assert.deepEqual(starts, [0, 500, 1_500, 3_500, 7_500]);
});

test("exhausted 429 retries throw sanitized error and retain a host cooldown", async () => {
  const clock = new Clock();
  let count = 0;
  const request = transport(clock, async () => {
    count += 1;
    return response({ secret: "do-not-return-this" }, 429);
  });
  await assert.rejects(clock.settle(request(BINANCE)), error => {
    assert.ok(error instanceof SpotTransportError);
    assert.equal(error.code, "RATE_LIMITED");
    assert.equal(error.status, 429);
    assert.equal(error.retryAtMs, EPOCH + 15_500);
    assert.doesNotMatch(error.message, /secret|do-not-return-this/);
    return true;
  });
  assert.equal(count, 5);
  await assert.rejects(request(BINANCE, { deadlineMs: clock.now() + 100 }), { code: "DEADLINE_EXCEEDED" });
  assert.equal(count, 5);
});

for (const [name, value, expectedDelay] of [
  ["seconds", "3", 3_000],
  ["HTTP-date", new Date(EPOCH + 4_000).toUTCString(), 4_000],
]) {
  test(`Retry-After ${name} overrides the shorter exponential delay`, async () => {
    const clock = new Clock();
    const starts = [];
    const request = transport(clock, async () => {
      starts.push(clock.now() - EPOCH);
      return starts.length === 1 ? response({}, 429, { "Retry-After": value }) : response([]);
    });
    await clock.settle(request(BINANCE));
    assert.deepEqual(starts, [0, expectedDelay]);
  });
}

test("Retry-After beyond deadline fails without an early retry", async () => {
  const clock = new Clock();
  let calls = 0;
  const request = transport(clock, async () => {
    calls += 1;
    return response({}, 429, { "retry-after": "120" });
  });
  await assert.rejects(request(BINANCE, { deadlineMs: EPOCH + 5_000 }), error => {
    assert.equal(error.code, "DEADLINE_EXCEEDED");
    assert.equal(error.retryAtMs, EPOCH + 120_000);
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(clock.now(), EPOCH);
});

test("host cooldown gates other requests queued before the 429 arrived", async () => {
  const clock = new Clock();
  const starts = [];
  const request = transport(clock, async () => {
    starts.push(clock.now() - EPOCH);
    return starts.length === 1 ? response({}, 429, { "retry-after": "1" }) : response([]);
  });
  const both = Promise.all([request(BINANCE), request(BINANCE)]);
  await clock.advance(999);
  assert.deepEqual(starts, [0]);
  await clock.settle(both);
  assert.deepEqual(starts, [0, 1_000, 1_200]);
});

for (const provider of [
  { name: "OKX 50011", url: OKX, error: { code: "50011", msg: "rate limit" }, ok: { code: "0", data: [] }, wait: 500 },
  { name: "OKX 50040", url: OKX, error: { code: "50040", msg: "too frequent" }, ok: { code: "0", data: [] }, wait: 500 },
  { name: "Bybit 10006", url: BYBIT, error: { retCode: 10006, retMsg: "Too many visits" }, ok: { retCode: 0, result: { list: [] } }, headers: { "X-Bapi-Limit-Reset-Timestamp": String(EPOCH + 2_000) }, wait: 2_000 },
  { name: "Kraken rate limit", url: KRAKEN, error: { error: ["EAPI:Rate limit exceeded"] }, ok: { error: [], result: {} }, wait: 1_000 },
  { name: "Kraken throttle timestamp", url: KRAKEN, error: { error: [`EService:Throttled: ${EPOCH / 1_000 + 3}`] }, ok: { error: [], result: {} }, wait: 3_000 },
]) {
  test(`HTTP 200 ${provider.name} is retried with the provider cooldown`, async () => {
    const clock = new Clock();
    const starts = [];
    const request = transport(clock, async () => {
      starts.push(clock.now() - EPOCH);
      return starts.length === 1 ? response(provider.error, 200, provider.headers) : response(provider.ok);
    });
    const result = await clock.settle(request(provider.url));
    assert.deepEqual(result.data, provider.ok);
    assert.deepEqual(starts, [0, provider.wait]);
  });
}

test("standalone scheduler enforces at most two active and at least 200ms between starts", async () => {
  const clock = new Clock();
  const starts = [];
  let active = 0;
  let peak = 0;
  const request = transport(clock, async () => {
    starts.push(clock.now() - EPOCH);
    active += 1;
    peak = Math.max(peak, active);
    await clock.sleep(700);
    active -= 1;
    return response([]);
  });
  await clock.settle(Promise.all(Array.from({ length: 5 }, () => request(BINANCE))));
  assert.equal(peak, 2);
  assert.deepEqual(starts, [0, 200, 700, 900, 1_400]);
});

test("Kraken start interval is at least 1000ms even with rank's injected scheduler", async () => {
  const clock = new Clock();
  const starts = [];
  let scheduled = 0;
  const request = transport(clock, async () => {
    starts.push(clock.now() - EPOCH);
    return response({ error: [], result: {} });
  }, { schedule: task => { scheduled += 1; return task(); } });
  await clock.settle(Promise.all([request(KRAKEN), request(KRAKEN), request(KRAKEN)]));
  assert.deepEqual(starts, [0, 1_000, 2_000]);
  assert.ok(scheduled >= 3);
});

test("expired queue deadline rejects promptly and the later queue release makes no fetch", async () => {
  const clock = new Clock();
  let release;
  let calls = 0;
  const request = transport(clock, async () => { calls += 1; return response([]); }, {
    schedule: task => new Promise((resolve, reject) => {
      release = () => { Promise.resolve().then(task).then(resolve, reject); };
    }),
  });
  const rejected = assert.rejects(request(BINANCE, { deadlineMs: EPOCH + 30 }), { code: "DEADLINE_EXCEEDED" });
  await clock.advance(30);
  await rejected;
  release();
  await clock.flush();
  assert.equal(calls, 0);
});

test("deadline already reached prevents scheduling and fetching", async () => {
  const clock = new Clock();
  let scheduled = 0;
  let fetched = 0;
  const request = transport(clock, async () => { fetched += 1; return response([]); }, {
    schedule: task => { scheduled += 1; return task(); },
  });
  await assert.rejects(request(BINANCE, { deadlineMs: EPOCH }), { code: "DEADLINE_EXCEEDED" });
  assert.equal(scheduled, 0);
  assert.equal(fetched, 0);
});

for (const mode of ["fetch", "body"]) {
  test(`${mode} timeout aborts an uncooperative operation without hanging`, async () => {
    const clock = new Clock();
    let signal;
    const request = transport(clock, async (url, options) => {
      signal = options.signal;
      if (mode === "fetch") return new Promise(() => {});
      return { status: 200, headers: new Headers(), text: () => new Promise(() => {}) };
    }, { timeoutMs: 40 });
    const rejected = assert.rejects(request(BINANCE), { code: "TIMEOUT" });
    await clock.advance(40);
    await rejected;
    assert.equal(signal.aborted, true);
  });
}

test("absolute deadline bounds a stalled body before the longer request timeout", async () => {
  const clock = new Clock();
  let signal;
  const request = transport(clock, async (url, options) => {
    signal = options.signal;
    return { status: 200, headers: new Headers(), text: () => new Promise(() => {}) };
  }, { timeoutMs: 8_000 });
  const rejected = assert.rejects(request(BINANCE, { deadlineMs: EPOCH + 25 }), { code: "DEADLINE_EXCEEDED" });
  await clock.advance(25);
  await rejected;
  assert.equal(signal.aborted, true);
});

test("429 error bodies are not read and cannot delay recovery", async () => {
  const clock = new Clock();
  let calls = 0;
  const request = transport(clock, async () => {
    calls += 1;
    if (calls === 1) return {
      status: 429, headers: new Headers(), text: () => { assert.fail("must not read error body"); },
    };
    return response([]);
  });
  await clock.settle(request(BINANCE));
  assert.equal(calls, 2);
});

for (const [status, url] of [[418, BINANCE], [403, COINBASE], [500, OKX]]) {
  test(`HTTP ${status} is not automatically retried`, async () => {
    const clock = new Clock();
    let calls = 0;
    const request = transport(clock, async () => { calls += 1; return response({}, status); });
    await assert.rejects(request(url), { code: "HTTP_ERROR", status });
    assert.equal(calls, 1);
  });
}

test("Bybit 403 is not retried and blocks its host for at least ten minutes", async () => {
  const clock = new Clock();
  let calls = 0;
  const request = transport(clock, async () => {
    calls += 1;
    return calls === 1 ? response({}, 403) : response({ retCode: 0, result: { list: [] } });
  });
  await assert.rejects(request(BYBIT), error => {
    assert.equal(error.code, "HTTP_ERROR");
    assert.equal(error.status, 403);
    assert.equal(error.retryAtMs, EPOCH + 600_000);
    return true;
  });
  await assert.rejects(request(BYBIT, { deadlineMs: EPOCH + 60_000 }), { code: "DEADLINE_EXCEEDED" });
  assert.equal(calls, 1);
  await clock.advance(600_000);
  await request(BYBIT);
  assert.equal(calls, 2);
});

for (const item of [
  { name: "Binance negative error", url: BINANCE, data: { code: -1121, msg: "bad symbol secret" } },
  { name: "Coinbase message", url: COINBASE, data: { message: "secret" } },
  { name: "OKX nonzero code", url: OKX, data: { code: "51000", msg: "secret" } },
  { name: "Bybit nonzero retCode", url: BYBIT, data: { retCode: 10001, retMsg: "secret" } },
  { name: "Kraken error list", url: KRAKEN, data: { error: ["EGeneral:Invalid arguments secret"] } },
]) {
  test(`${item.name} produces a sanitized API_ERROR`, async () => {
    const clock = new Clock();
    const request = transport(clock, async () => response(item.data));
    await assert.rejects(request(item.url), error => {
      assert.equal(error.code, "API_ERROR");
      assert.doesNotMatch(error.message, /secret/);
      assert.equal(Object.hasOwn(error, "cause"), false);
      return true;
    });
  });
}

test("invalid JSON, scalar JSON and network failures are distinct and sanitized", async () => {
  for (const item of [
    { fetch: async () => new Response("<html>secret</html>"), code: "INVALID_JSON" },
    { fetch: async () => response(null), code: "INVALID_RESPONSE" },
    { fetch: async () => response("secret"), code: "INVALID_RESPONSE" },
    { fetch: async () => { throw new Error("Bearer secret-token https://secret.example"); }, code: "NETWORK_ERROR" },
  ]) {
    const clock = new Clock();
    const request = transport(clock, item.fetch);
    await assert.rejects(request(BINANCE), error => {
      assert.equal(error.code, item.code);
      assert.doesNotMatch(error.message, /secret|Bearer|https:/);
      return true;
    });
  }
});

test("maxRetries may reduce but cannot exceed the four-retry cap", async () => {
  for (const [maxRetries, expected] of [[0, 1], [1, 2], [100, 5]]) {
    const clock = new Clock();
    let calls = 0;
    const request = transport(clock, async () => { calls += 1; return response({}, 429); }, { maxRetries });
    await assert.rejects(clock.settle(request(BINANCE)), { code: "RATE_LIMITED" });
    assert.equal(calls, expected);
  }
});

test("large finite queue deadlines are not shortened by the native timer limit", async () => {
  const clock = new Clock();
  let expired = false;
  const delay = 2_147_483_647 + 50;
  const request = transport(clock, async () => response([]), {
    schedule: () => new Promise(() => {}),
  });
  const result = request(BINANCE, { deadlineMs: EPOCH + delay }).catch(error => {
    expired = true;
    throw error;
  });
  const rejected = assert.rejects(result, { code: "DEADLINE_EXCEEDED" });
  await clock.advance(delay - 1);
  assert.equal(expired, false);
  await clock.advance(1);
  await rejected;
});

for (const mode of ["scheduler", "headers"]) {
  test(`unexpected ${mode} errors do not expose raw messages`, async () => {
    const clock = new Clock();
    const secretError = () => { throw new Error("Bearer secret-token https://private.example"); };
    const request = transport(clock, async () => ({
      status: 200, headers: { forEach: secretError }, text: async () => "[]",
    }), mode === "scheduler" ? { schedule: secretError } : {});
    await assert.rejects(request(BINANCE), error => {
      assert.equal(error.code, "NETWORK_ERROR");
      assert.doesNotMatch(error.message, /Bearer|secret|https:/);
      return true;
    });
  });
}
