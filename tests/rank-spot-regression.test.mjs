import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const source = await readFile(new URL("../api/rank.js", import.meta.url), "utf8");
const BASE_COMMIT = "6e8dfec6b78a24e5ebcfb64f805a04b3b811835c";
// The original rank.js, with only blank lines/trailing whitespace normalized.
// This pin covers the whole legacy handler, all scores/gates, and its limiter.
const BASE_SOURCE_SHA256 = "9bac5cea17c4dfd98a83688dcb4669e798872255517e61648eb87cc41cb5492d";

class Clock {
  now = 0;
  epoch = Date.UTC(2026, 11, 5);
  nextId = 0;
  timers = new Map();

  setTimeout = (callback, delay = 0) => {
    const id = ++this.nextId;
    this.timers.set(id, { at: this.now + Math.max(0, Number(delay) || 0), callback });
    return id;
  };

  clearTimeout = (id) => this.timers.delete(id);
  wait = (ms) => new Promise(resolve => this.setTimeout(resolve, ms));

  async flush() {
    // Each mocked HTTP request crosses fetch, text, scheduler, and cache awaits.
    for (let i = 0; i < 24; i++) await Promise.resolve();
  }

  nextTimer() {
    return [...this.timers].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
  }

  async advance(ms) {
    const target = this.now + ms;
    await this.flush();
    for (let i = 0; i < 10_000; i++) {
      const next = this.nextTimer();
      if (!next || next[1].at > target) {
        this.now = target;
        await this.flush();
        return;
      }
      this.now = next[1].at;
      this.timers.delete(next[0]);
      next[1].callback();
      await this.flush();
    }
    throw new Error("fake clock exceeded timer budget");
  }

  async finish(promise) {
    let done = false;
    let value;
    let failure;
    promise.then(result => { done = true; value = result; }, error => { done = true; failure = error; });
    for (let i = 0; i < 10_000; i++) {
      await this.flush();
      if (done) {
        if (failure) throw failure;
        return value;
      }
      const next = this.nextTimer();
      assert.ok(next, "promise stalled without a scheduled timer");
      await this.advance(next[1].at - this.now);
    }
    throw new Error("fake clock exceeded promise budget");
  }
}

function loadRank(clock = new Clock(), fetcher = async () => { throw new Error("unexpected network access"); }) {
  // Execute the exact source with injected clock/network dependencies. Only the
  // ESM default-export token is removed; decision functions are not rewritten.
  // The opt-in dynamic import is deliberately not invoked in this harness.
  const factory = new Function("fetch", "Date", "performance", "setTimeout", "clearTimeout", "process", `
    ${source.replace("export default async function handler(", "async function handler(")}
    return { handler, evaluate, shortTermAssessment, isDaytradeTrade,
      scheduleApiRequest, fetchTextWithRateLimit, getCachedValue, parseRetryAfterMs };
  `);
  return factory(fetcher, { now: () => clock.epoch + clock.now, parse: Date.parse },
    { now: () => clock.now }, clock.setTimeout, clock.clearTimeout, { env: {} });
}

function response(status, value = [], retryAfter = null) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(value),
    headers: { get: name => name.toLowerCase() === "retry-after" ? retryAfter : null },
  };
}

function fixture(direction = 1, coin = "BTC") {
  return {
    coin,
    live: {
      price: { mid: 100, bid: 99.99, ask: 100.01, spreadBps: 2 },
      momentum: {
        m5: { returnPct: direction },
        m15: { returnPct: direction },
        m60: { returnPct: direction },
      },
      context: { funding: 0, openInterest: 2_000_000, dayNtlVlm: 50_000_000 },
      orderBook: {
        top5: { imbalance: direction * 0.8 },
        top20: { imbalance: direction * 0.6, bidSize: 20_000, askSize: 20_000 },
      },
    },
    history: { windows: {
      m15: { ready: true, pricePct: direction, oiPct: 1 },
      m60: { ready: true, pricePct: direction, oiPct: 1 },
    } },
    quality: { liveFresh: true, historyAvailable: true, full60mReady: true, historyAgeMs: 0 },
  };
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test("spot additions preserve all legacy rank source, including trading gates and 429 limits", () => {
  const legacy = source
    .replace(/^[ \t]*\/\/ BEGIN SETUP SHADOW ANALYTICS[\s\S]*?^[ \t]*\/\/ END SETUP SHADOW ANALYTICS\r?\n?/gm, "")
    .replace(/^[ \t]*\/\/ BEGIN BTC SPOT ANALYTICS[\s\S]*?^[ \t]*\/\/ END BTC SPOT ANALYTICS\r?\n?/gm, "");
  const normalized = legacy.split("\n").filter(line => line.trim()).map(line => line.trimEnd()).join("\n");
  assert.equal(createHash("sha256").update(normalized).digest("hex"), BASE_SOURCE_SHA256,
    `non-spot rank code must remain identical to ${BASE_COMMIT}`);
});

test("rank scheduler retains max two active requests and 200ms start spacing", async () => {
  const clock = new Clock();
  const rank = loadRank(clock);
  const starts = [];
  let active = 0;
  let maxActive = 0;
  const jobs = Array.from({ length: 8 }, (_, i) => rank.scheduleApiRequest(async () => {
    starts.push(clock.now);
    maxActive = Math.max(maxActive, ++active);
    await clock.wait(1_000);
    active--;
    return i;
  }));
  assert.deepEqual(await clock.finish(Promise.all(jobs)), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(maxActive, 2);
  assert.equal(active, 0);
  assert.deepEqual(starts, [0, 200, 1_000, 1_200, 2_000, 2_200, 3_000, 3_200]);
  assert.ok(starts.slice(1).every((at, i) => at - starts[i] >= 200));
});

test("rank 429 retries stop after four retries and can recover on the fifth attempt", async () => {
  for (const finalStatus of [200, 429]) {
    const clock = new Clock();
    const starts = [];
    const rank = loadRank(clock, async (_url, options) => {
      assert.ok(options.signal instanceof AbortSignal);
      starts.push(clock.now);
      return response(starts.length < 5 ? 429 : finalStatus);
    });
    const result = await clock.finish(rank.fetchTextWithRateLimit("https://example.test/market", {}));
    assert.equal(result.status, finalStatus);
    assert.equal(result.ok, finalStatus === 200);
    assert.deepEqual(starts, [0, 500, 1_500, 3_500, 7_500]);
    assert.equal(clock.timers.size, 0);
  }
});

test("rank 429 respects Retry-After seconds and HTTP dates above exponential backoff", async () => {
  for (const dateHeader of [false, true]) {
    const clock = new Clock();
    const starts = [];
    const retryAfter = dateHeader ? new Date(clock.epoch + 6_000).toUTCString() : "3";
    const rank = loadRank(clock, async () => {
      starts.push(clock.now);
      return response(starts.length === 1 ? 429 : 200, [], retryAfter);
    });
    assert.equal((await clock.finish(rank.fetchTextWithRateLimit("https://example.test/market", {}))).status, 200);
    assert.deepEqual(starts, [0, dateHeader ? 6_000 : 3_000]);
    assert.equal(rank.parseRetryAfterMs("invalid"), 0);
  }
});

test("rank cache remains single-flight for eight seconds and reloads at expiration", async () => {
  const clock = new Clock();
  const rank = loadRank(clock);
  let calls = 0;
  let resolveFirst;
  const firstValue = { source: "observed", generatedAt: clock.epoch };
  const loader = () => {
    calls++;
    return calls === 1 ? new Promise(resolve => { resolveFirst = resolve; }) : Promise.resolve({ generation: calls });
  };
  const a = rank.getCachedValue("btc-spot-v1", loader);
  const b = rank.getCachedValue("btc-spot-v1", loader);
  assert.equal(a, b);
  assert.equal(calls, 1);
  resolveFirst(firstValue);
  assert.equal(await a, firstValue);
  await clock.advance(7_999);
  assert.equal(await rank.getCachedValue("btc-spot-v1", loader), firstValue);
  assert.equal(calls, 1);
  assert.equal(firstValue.generatedAt, clock.epoch, "a cache hit must not fabricate a newer source timestamp");
  await clock.advance(1);
  assert.deepEqual(await rank.getCachedValue("btc-spot-v1", loader), { generation: 2 });
  assert.equal(calls, 2);
});

test("a rejected async loader is not cached as zero or retained as an in-flight result", async () => {
  const rank = loadRank();
  let calls = 0;
  const failure = new Error("all sources unavailable");
  const failed = rank.getCachedValue("failure", async () => { calls++; throw failure; });
  await assert.rejects(failed, error => error === failure);
  const recovered = await rank.getCachedValue("failure", async () => { calls++; return { recovered: true }; });
  assert.deepEqual(recovered, { recovered: true });
  assert.equal(calls, 2);
});

test("rank transport aborts stalled responses and preserves non-429 upstream failures", async () => {
  const clock = new Clock();
  let aborted = false;
  const rank = loadRank(clock, async (_url, options) => new Promise((_, reject) => {
    options.signal.addEventListener("abort", () => { aborted = true; reject(new Error("abort")); });
  }));
  await assert.rejects(clock.finish(rank.fetchTextWithRateLimit("https://example.test/stalled", {})), /timeout after 15000ms/);
  assert.equal(aborted, true);
  const failedRank = loadRank(new Clock(), async () => response(503, { error: "unavailable" }));
  const failed = await failedRank.fetchTextWithRateLimit("https://example.test/503", {});
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 503);
  assert.deepEqual(JSON.parse(failed.text), { error: "unavailable" });
});

test("spot direction, missing venues, and stale observations cannot change legacy decisions", () => {
  const rank = loadRank();
  const observations = [
    { direction: "BUY", status: "COMPLETE", agreeingExchanges: 5 },
    { direction: "SELL", status: "COMPLETE", agreeingExchanges: 5 },
    { direction: "UNKNOWN", status: "UNAVAILABLE", exchanges: Array.from({ length: 5 }, () => ({ status: "ERROR", delta: null })) },
    { direction: "BUY", status: "STALE", generatedAt: 0 },
    { direction: "MIXED", status: "PARTIAL", delta: 0 },
  ];
  for (const direction of [1, -1, 0]) {
    const input = fixture(direction);
    const baseline = rank.evaluate(input);
    for (const observation of observations) {
      const enriched = { ...input, externalMarket: observation, external_market_filter: observation };
      const actual = rank.evaluate(enriched);
      assert.deepEqual(actual, baseline);
      assert.equal(rank.isDaytradeTrade(actual), false);
      assert.deepEqual(actual.shortTerm.checks.find(check => check.name === "external_market_filter"),
        { name: "external_market_filter", passed: null, status: "UNKNOWN" });
    }
  }
});

test("default rank path uses only existing sources and retains its response contract", async () => {
  const clock = new Clock();
  const seen = [];
  const rank = loadRank(clock, async url => {
    const parsed = new URL(url);
    seen.push(parsed);
    assert.equal(parsed.origin, "https://hyperliquid-live-relay.vercel.app",
      "ordinary ranking must not depend on external spot API availability");
    if (parsed.pathname === "/api/intel") return response(200, fixture(1, parsed.searchParams.get("coin")));
    if (parsed.pathname === "/api/persistence") return response(200, { persistenceReady: true, persistentSignals: [] });
    throw new Error(`unexpected path ${parsed.pathname}`);
  });
  const res = makeRes();
  await clock.finish(rank.handler({ url: "/api/rank" }, res));
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(res.body.ok, true);
  assert.equal(res.body.tradeAllowed, false);
  assert.equal(res.body.bestActionable, null);
  assert.equal(res.body.persistenceReady, true);
  assert.equal(res.body.ranking.length, 5);
  assert.deepEqual(res.body.errors, []);
  assert.deepEqual(Object.keys(res.body).sort(), ["best", "bestActionable", "errors", "generatedAt", "ok", "persistence", "persistenceReady", "ranking", "tradeAllowed"]);
  assert.equal(seen.filter(url => url.pathname === "/api/intel").length, 5);
  assert.equal(seen.filter(url => url.pathname === "/api/persistence").length, 1);
  const repeated = makeRes();
  await clock.finish(rank.handler({ url: "/api/rank" }, repeated));
  assert.equal(seen.length, 6, "ordinary rank still shares its original cache");
  // EMA and observational setup evidence are revalidated at consumption time.
  // The first evaluation precedes the persistence request by 200ms; a cached
  // second request therefore advances checkedAt without changing any decision.
  const expected = structuredClone(res.body);
  const evidence = new Set([expected.best, expected.bestActionable, ...expected.ranking]
    .filter(Boolean).flatMap(row => [row.shortTerm.emaEvidence, row.shortTerm.setupEvidence]));
  for (const row of evidence) {
    assert.equal(row.checkedAt, clock.epoch + 800);
    row.checkedAt = clock.epoch + 1000;
  }
  assert.equal(clock.now, 1000);
  assert.deepEqual(repeated.body, expected);
});
