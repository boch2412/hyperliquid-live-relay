import test from "node:test";
import assert from "node:assert/strict";

// These fixtures deliberately do not import the indicator implementation.
const PERIODS = {
  "4h": 14_400_000,
  "1h": 3_600_000,
  "15m": 900_000,
  "5m": 300_000,
};
const CANDLE_COUNT = 250;
const NOW = Date.UTC(2026, 11, 5, 12, 2, 0);
let importSerial = 0;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function responseSink() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

async function freshHandler(file = "signal") {
  const url = new URL(`../api/${file}.js`, import.meta.url);
  url.searchParams.set("ema-test", String(++importSerial));
  return (await import(url.href)).default;
}

async function callSignal(handler, coin = "SUI") {
  const res = responseSink();
  await handler({ url: `/api/signal?coin=${encodeURIComponent(coin)}` }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  return res.body;
}

function nativeCandles(req, { unfinished = false } = {}) {
  const period = PERIODS[req.interval];
  assert.ok(period, `unexpected native interval ${req.interval}`);
  assert.equal(req.startTime % period, 0);
  assert.equal(req.endTime % period, period - 1);
  assert.equal(req.endTime - req.startTime + 1, CANDLE_COUNT * period);
  const rows = Array.from({ length: CANDLE_COUNT }, (_, index) => {
    const t = req.startTime + index * period;
    const close = 100 + index / 10;
    return {
      s: req.coin, i: req.interval, t, T: t + period - 1,
      o: String(close - 0.1), c: String(close),
      h: String(close + 0.2), l: String(close - 0.2), v: "10",
    };
  });
  if (unfinished) {
    const t = req.endTime + 1;
    rows.push({
      s: req.coin, i: req.interval, t, T: t + period - 1,
      o: "1000000000", c: "1000000000",
      h: "1000000000", l: "1000000000", v: "10",
    });
  }
  return rows;
}

function marketContext() {
  return {
    markPx: "125", oraclePx: "125", funding: "0",
    openInterest: "2000000", dayNtlVlm: "50000000", premium: "0",
  };
}

function makeFetch({ coin = "SUI", native, delayMs = 0 } = {}) {
  const calls = [];
  const starts = [];
  let active = 0;
  let maxActive = 0;
  const fetch = async (url, options = {}) => {
    assert.equal(String(url), "https://api.hyperliquid.xyz/info");
    const payload = JSON.parse(options.body);
    calls.push(payload);
    starts.push(performance.now());
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      if (payload.type === "metaAndAssetCtxs") {
        if (coin.includes(":") && !payload.dex) return json([{ universe: [] }, []]);
        if (payload.dex) assert.equal(payload.dex, coin.split(":")[0]);
        return json([{ universe: [{ name: coin }] }, [marketContext()]]);
      }
      if (payload.type === "perpDexs") return json([coin.split(":")[0]]);
      if (payload.type === "l2Book") {
        assert.equal(payload.coin, coin);
        return json({
          time: Date.now(),
          levels: [[{ px: "124.99", sz: "5000" }], [{ px: "125.01", sz: "4000" }]],
        });
      }
      if (payload.type === "candleSnapshot") {
        const req = payload.req;
        assert.equal(req.coin, coin);
        if (req.interval === "1m") {
          assert.equal(req.endTime - req.startTime, 62 * 60_000);
          return json([
            { t: req.endTime - 50 * 60_000, o: "100", c: "110", h: "110", l: "100", v: "1" },
            { t: req.endTime - 10 * 60_000, o: "110", c: "120", h: "120", l: "110", v: "2" },
            { t: req.endTime - 2 * 60_000, o: "120", c: "125", h: "125", l: "120", v: "3" },
          ]);
        }
        return native ? await native(req, options) : json(nativeCandles(req));
      }
      throw new Error(`unexpected payload ${JSON.stringify(payload)}`);
    } finally {
      active -= 1;
    }
  };
  return { fetch, calls, starts, maxActive: () => maxActive };
}

function nativeCalls(mock, interval) {
  return mock.calls.filter(x => x.type === "candleSnapshot" && x.req.interval !== "1m" &&
    (!interval || x.req.interval === interval));
}

function stalledUntilAbort(signal) {
  return new Promise((_, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

test("closed EMA endpoint integration", async t => {
  const previousFetch = globalThis.fetch;
  const previousNow = Date.now;
  const previousTimeout = process.env.SIGNAL_API_TIMEOUT_MS;
  const previousRetry = process.env.SIGNAL_RETRY_BASE_MS;
  let now = NOW;
  Date.now = () => now;
  process.env.SIGNAL_API_TIMEOUT_MS = "1000";
  process.env.SIGNAL_RETRY_BASE_MS = "1";
  try {
    await t.test("four native closed windows share cutoff, exclude unfinished bars, and keep legacy momentum", async () => {
      now = NOW;
      const mock = makeFetch({
        delayMs: 240,
        native: req => json(nativeCandles(req, { unfinished: true })),
      });
      globalThis.fetch = mock.fetch;
      const body = await callSignal(await freshHandler());
      assert.equal(body.live, true);
      assert.equal(body.momentum.m5.count, 1);
      assert.equal(body.momentum.m15.count, 2);
      assert.equal(body.momentum.m60.count, 3);
      assert.equal(body.momentum.m60.volume, 6);
      const analysis = body.technicalAnalysis;
      assert.equal(analysis.schemaVersion, 1);
      assert.equal(analysis.asOf, NOW);
      assert.equal(analysis.closedCandlesOnly, true);
      assert.equal(analysis.confirmedTimeframes, true);
      assert.equal(analysis.alignment.status, "ALIGNED");
      assert.equal(analysis.alignment.direction, "LONG");
      assert.equal(analysis.h4Reference.proximityStatus, "UNKNOWN");
      assert.equal(analysis.h4Reference.referencePrice, 125);
      assert.equal(analysis.h4Reference.referenceTime, NOW);
      assert.deepEqual(nativeCalls(mock).map(x => x.req.interval).sort(), Object.keys(PERIODS).sort());
      for (const [interval, period] of Object.entries(PERIODS)) {
        const frame = analysis.timeframes[interval];
        assert.equal(frame.status, "READY");
        assert.equal(frame.confirmed, true);
        assert.equal(frame.barCount, CANDLE_COUNT);
        assert.equal(frame.lastCloseTime, Math.floor(NOW / period) * period - 1);
        assert.equal(frame.lastClose, 124.9);
        assert.ok(frame.ema20 < 125 && frame.ema50 < 125, "unfinished spike must not affect either EMA");
      }
      assert.equal(mock.maxActive(), 2, "native requests must share the existing two-request limiter");
      const gaps = mock.starts.slice(1).map((start, index) => start - mock.starts[index]);
      assert.ok(Math.min(...gaps) >= 199.5, `minimum request start spacing was ${Math.min(...gaps)}ms`);
    });

    await t.test("a book that ages beyond ten seconds while native candles load cannot supply EMA distance", async () => {
      now = NOW;
      const mock = makeFetch({ native: req => {
        // Advance wall time only: the bar request still uses the shared cutoff.
        now = NOW + 10_001;
        return json(nativeCandles(req));
      } });
      globalThis.fetch = mock.fetch;
      const body = await callSignal(await freshHandler());
      assert.equal(body.live, true, "preserve the legacy received-at book semantics");
      assert.equal(body.technicalAnalysis.confirmedTimeframes, true);
      assert.equal(body.technicalAnalysis.timeframes["4h"].status, "READY");
      const reference = body.technicalAnalysis.h4Reference;
      assert.equal(reference.referencePrice, null);
      assert.equal(reference.referenceTime, null);
      assert.equal(reference.distance20Pct, null);
      assert.equal(reference.distance50Pct, null);
      assert.equal(reference.nearestPeriod, null);
      assert.equal(reference.nearestDistancePct, null);
      assert.equal(reference.proximityStatus, "UNKNOWN");
    });

    await t.test("partial upstream failures stay UNKNOWN and failed frames are retried, never cached as success", async () => {
      now = NOW;
      let fail = true;
      const mock = makeFetch({ native: req => req.interval === "15m" && fail
        ? json({ error: "unavailable" }, 503) : json(nativeCandles(req)) });
      globalThis.fetch = mock.fetch;
      const handler = await freshHandler();
      const first = await callSignal(handler);
      assert.equal(first.live, true);
      assert.equal(first.technicalAnalysis.confirmedTimeframes, false);
      const missing = first.technicalAnalysis.timeframes["15m"];
      assert.equal(missing.status, "UNKNOWN");
      assert.equal(missing.confirmed, false);
      assert.equal(missing.ema20, null);
      assert.equal(missing.ema50, null);
      assert.equal(first.technicalAnalysis.alignment.status, "UNKNOWN");
      for (const interval of ["4h", "1h", "5m"]) {
        assert.equal(first.technicalAnalysis.timeframes[interval].status, "READY");
      }
      fail = false;
      const recovered = await callSignal(handler);
      assert.equal(recovered.technicalAnalysis.confirmedTimeframes, true);
      assert.equal(nativeCalls(mock, "15m").length, 2);
      for (const interval of ["4h", "1h", "5m"]) assert.equal(nativeCalls(mock, interval).length, 1);
    });

    for (const failure of ["invalid-json", "body-error", "header-timeout", "body-timeout", "missing-bar"]) {
      await t.test(`${failure} cannot confirm a native timeframe or suppress other frames`, async () => {
        now = NOW;
        process.env.SIGNAL_API_TIMEOUT_MS = "25";
        const mock = makeFetch({ native: (req, options) => {
          if (req.interval !== "5m") return json(nativeCandles(req));
          if (failure === "invalid-json") return new Response("{invalid", { status: 200 });
          if (failure === "header-timeout") return stalledUntilAbort(options.signal);
          if (failure === "body-error") return {
            ok: true, status: 200, headers: new Headers(),
            text: async () => { throw new Error("body stream interrupted"); },
          };
          if (failure === "body-timeout") return {
            ok: true, status: 200, headers: new Headers(),
            text: () => stalledUntilAbort(options.signal),
          };
          return json(nativeCandles(req).slice(0, -1));
        } });
        globalThis.fetch = mock.fetch;
        const body = await callSignal(await freshHandler());
        assert.equal(body.technicalAnalysis.confirmedTimeframes, false);
        assert.equal(body.technicalAnalysis.timeframes["5m"].status, "UNKNOWN");
        assert.equal(body.technicalAnalysis.timeframes["5m"].ema20, null);
        assert.equal(body.technicalAnalysis.timeframes["4h"].status, "READY");
        assert.equal(body.technicalAnalysis.alignment.status, "UNKNOWN");
        process.env.SIGNAL_API_TIMEOUT_MS = "1000";
      });
    }

    await t.test("native 429 requests use the existing four-retry maximum and recover through the same scheduler", async () => {
      now = NOW;
      let attempts = 0;
      let exhaust = true;
      const mock = makeFetch({ native: req => {
        if (req.interval === "4h") {
          attempts += 1;
          if (exhaust || attempts <= 2) return json({ error: "rate limited" }, 429, { "retry-after": "0" });
        }
        return json(nativeCandles(req));
      } });
      globalThis.fetch = mock.fetch;
      const handler = await freshHandler();
      const unavailable = await callSignal(handler);
      assert.equal(attempts, 5, "initial attempt plus exactly four retries");
      assert.equal(unavailable.technicalAnalysis.timeframes["4h"].status, "UNKNOWN");
      assert.equal(unavailable.technicalAnalysis.confirmedTimeframes, false);
      attempts = 0;
      exhaust = false;
      const recovered = await callSignal(handler);
      assert.equal(attempts, 3);
      assert.equal(recovered.technicalAnalysis.timeframes["4h"].status, "READY");
      const gaps = mock.starts.slice(1).map((start, index) => start - mock.starts[index]);
      assert.ok(Math.min(...gaps) >= 199.5, `retry bypassed start spacing: ${Math.min(...gaps)}ms`);
    });

    await t.test("native retries respect a nonzero Retry-After beyond the scheduler's 200ms gap", async () => {
      now = NOW;
      let firstAttempts = 0;
      let retryInterval = null;
      const retryStarts = [];
      const mock = makeFetch({ native: req => {
        if (req.interval === retryInterval) {
          retryStarts.push(performance.now());
          return json(nativeCandles(req));
        }
        firstAttempts += 1;
        if (firstAttempts === 4) {
          // The last native request has no other work ahead of its retry.
          // A missing Retry-After wait would retry after only about 200ms.
          retryInterval = req.interval;
          retryStarts.push(performance.now());
          return json({ error: "retry later" }, 429, { "retry-after": "0.3" });
        }
        return json(nativeCandles(req));
      } });
      globalThis.fetch = mock.fetch;
      const body = await callSignal(await freshHandler());
      assert.equal(body.technicalAnalysis.confirmedTimeframes, true);
      assert.equal(retryStarts.length, 2);
      const elapsed = retryStarts[1] - retryStarts[0];
      assert.ok(elapsed >= 299.5, `Retry-After 300ms was shortened to ${elapsed}ms`);
    });

    await t.test("concurrent callers deduplicate native frames, retain eight-second TTL, and keep rolling windows live", async () => {
      now = NOW;
      const mock = makeFetch();
      globalThis.fetch = mock.fetch;
      const handler = await freshHandler();
      const both = await Promise.all([callSignal(handler), callSignal(handler)]);
      assert.ok(both.every(body => body.technicalAnalysis.confirmedTimeframes));
      assert.equal(nativeCalls(mock).length, 4);
      assert.equal(mock.calls.filter(x => x.type === "metaAndAssetCtxs").length, 1);
      assert.equal(mock.calls.filter(x => x.type === "candleSnapshot" && x.req.interval === "1m").length, 2);
      now = NOW + 7_999;
      const cached = await callSignal(handler);
      assert.equal(cached.technicalAnalysis.asOf, now);
      assert.equal(nativeCalls(mock).length, 4);
      now = NOW + 8_000;
      await callSignal(handler);
      assert.equal(nativeCalls(mock).length, 8);
      assert.equal(mock.calls.filter(x => x.type === "candleSnapshot" && x.req.interval === "1m").length, 4);
    });

    await t.test("a new closed five-minute boundary invalidates only that frame before TTL expiry", async () => {
      now = Date.UTC(2026, 11, 5, 12, 4, 59, 999);
      const mock = makeFetch();
      globalThis.fetch = mock.fetch;
      const handler = await freshHandler();
      const before = await callSignal(handler);
      now += 1;
      const after = await callSignal(handler);
      assert.equal(nativeCalls(mock).length, 5);
      assert.equal(nativeCalls(mock, "5m").length, 2);
      assert.equal(after.technicalAnalysis.timeframes["5m"].lastCloseTime,
        before.technicalAnalysis.timeframes["5m"].lastCloseTime + PERIODS["5m"]);
      for (const interval of ["4h", "1h", "15m"]) assert.equal(nativeCalls(mock, interval).length, 1);
    });

    await t.test("HIP-3 native candle and order-book requests retain the resolved exact DEX prefix", async () => {
      now = NOW;
      const mock = makeFetch({ coin: "xyz:MU" });
      globalThis.fetch = mock.fetch;
      const body = await callSignal(await freshHandler(), "xyz:MU");
      assert.equal(body.market.bookCoin, "xyz:MU");
      assert.equal(body.technicalAnalysis.coin, "xyz:MU");
      assert.equal(body.technicalAnalysis.confirmedTimeframes, true);
      assert.ok(nativeCalls(mock).every(x => x.req.coin === "xyz:MU"));
    });

    await t.test("intel preserves native analysis for rank and missing upstream analysis remains null", async () => {
      now = NOW;
      const technicalAnalysis = {
        schemaVersion: 1, coin: "SUI", asOf: now, confirmedTimeframes: false,
        timeframes: { "4h": { status: "UNKNOWN", confirmed: false, ema20: null } },
      };
      let supplyAnalysis = true;
      globalThis.fetch = async url => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/signal") return json({
          ok: true, live: true, momentum: { m15: { returnPct: 1 } },
          ...(supplyAnalysis ? { technicalAnalysis } : {}),
        });
        if (path === "/api/history") return json({ ready: false, windows: {} });
        throw new Error(`unexpected intel fetch ${url}`);
      };
      const handler = await freshHandler("intel");
      const first = responseSink();
      await handler({ query: { coin: "SUI" } }, first);
      assert.equal(first.statusCode, 200);
      assert.deepEqual(first.body.live.technicalAnalysis, technicalAnalysis);
      supplyAnalysis = false;
      const second = responseSink();
      await handler({ query: { coin: "SUI" } }, second);
      assert.equal(second.body.live.technicalAnalysis, null);
    });
  } finally {
    globalThis.fetch = previousFetch;
    Date.now = previousNow;
    if (previousTimeout == null) delete process.env.SIGNAL_API_TIMEOUT_MS;
    else process.env.SIGNAL_API_TIMEOUT_MS = previousTimeout;
    if (previousRetry == null) delete process.env.SIGNAL_RETRY_BASE_MS;
    else process.env.SIGNAL_RETRY_BASE_MS = previousRetry;
  }
});
