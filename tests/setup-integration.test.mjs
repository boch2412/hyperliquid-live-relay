import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { analyzeTimeframe, buildEmaAnalysis } from "../lib/ema-analysis.js";
import { buildSetupAnalysis } from "../lib/setup-analysis.js";
import { pullbackCandles, breakoutCandles, SETUP_NOW } from "./helpers/setup-fixtures.mjs";

const NOW = Date.UTC(2026, 11, 5, 12, 2);
const PERIODS = { "4h": 14_400_000, "1h": 3_600_000, "15m": 900_000, "5m": 300_000 };
const root = new URL("../", import.meta.url);
let serial = 0;
const response = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" },
});
const sink = () => ({
  statusCode: 200, body: null,
  setHeader() {},
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

function candles(interval, { coin = "SUI", asOf = NOW, direction = 1, volume = true } = {}) {
  const duration = PERIODS[interval];
  const boundary = Math.floor(asOf / duration) * duration;
  return Array.from({ length: 250 }, (_, index) => {
    const t = boundary - (250 - index) * duration;
    const close = 100 + direction * index / 10;
    const open = close - direction * 0.08;
    return {
      s: coin, i: interval, t, T: t + duration - 1,
      o: open, c: close, h: Math.max(open, close) + 0.01, l: Math.min(open, close) - 0.01,
      ...(volume ? { v: index === 249 ? (interval === "5m" ? 140 : 200) : 100 } : {}),
    };
  });
}

function fixture(direction = 1) {
  const all = Object.fromEntries(Object.keys(PERIODS).map(interval => [interval, candles(interval, { direction })]));
  const frames = Object.fromEntries(Object.entries(all).map(([interval, rows]) => [interval,
    analyzeTimeframe(rows, { coin: "SUI", interval, asOf: NOW })]));
  return {
    coin: "SUI",
    live: {
      valid: true, market: { bookCoin: "SUI" },
      price: { mid: 125, bid: 124.99, ask: 125.01, spreadBps: 2 },
      momentum: { m5: { returnPct: direction }, m15: { returnPct: direction }, m60: { returnPct: direction } },
      context: { funding: 0, openInterest: 2_000_000, dayNtlVlm: 50_000_000 },
      orderBook: { top5: { imbalance: direction * 0.8 },
        top20: { imbalance: direction * 0.6, bidSize: 20_000, askSize: 20_000 } },
      technicalAnalysis: buildEmaAnalysis(frames, { coin: "SUI", asOf: NOW }),
      setupAnalysis: buildSetupAnalysis(all, { coin: "SUI", asOf: NOW }),
    },
    history: { windows: { m60: { ready: true, pricePct: direction, oiPct: 1 } } },
    quality: { liveFresh: true, historyAvailable: true, full60mReady: true, historyAgeMs: 0 },
  };
}

const rankSource = await readFile(new URL("api/rank.js", root), "utf8");
const legacySource = rankSource.replace(
  /^[ \t]*\/\/ BEGIN SETUP SHADOW ANALYTICS[\s\S]*?^[ \t]*\/\/ END SETUP SHADOW ANALYTICS\r?\n?/gm, ""
);
function rankFunctions(source) {
  return new Function("Date", `${source.replace("export default async function handler(", "async function handler(")}
    return { evaluate, shortTermAssessment, isDaytradeTrade };`)(Date);
}
const rank = rankFunctions(rankSource);
const previousRank = rankFunctions(legacySource);
function legacyResult(result) {
  const copy = structuredClone(result);
  delete copy.shortTerm.setupEvidence;
  delete copy.marketSnapshot.setupAnalysis;
  return copy;
}

test("removing only the marked display additions reproduces the exact current-main rank source", () => {
  // The optional independent spot-verification view was added after this pinned
  // setup baseline. Strip only its one marked block; keep the original digest.
  assert.equal((legacySource.match(/\/\/ BEGIN BTC SPOT STRICT VERIFICATION/g) ?? []).length, 1);
  const beforeStrictView = legacySource.replace(
    /^\/\/ BEGIN BTC SPOT STRICT VERIFICATION[\s\S]*?^\/\/ END BTC SPOT STRICT VERIFICATION\r?\n?/gm, ""
  );
  const normalized = beforeStrictView.split("\n").filter(line => line.trim()).map(line => line.trimEnd()).join("\n");
  assert.equal(createHash("sha256").update(normalized).digest("hex"), "ee9df2f05f585b561f00de65a0553ec13ad08fcbdd20e62bedaba64556eab741");
});

test("proposed setup results never alter any legacy rank scores, checks, grades or candidate gates", () => {
  const previousNow = Date.now;
  Date.now = () => NOW;
  try {
    for (const direction of [1, -1]) {
      for (const status of ["PASS", "FAIL", "UNKNOWN"]) {
        for (const quality of [true, false]) {
          for (const funding of [0, 0.00015, -0.00015, null]) {
            const intel = fixture(direction);
            intel.quality.liveFresh = quality;
            intel.live.context.funding = funding;
            for (const candidate of Object.values(intel.live.setupAnalysis.byDirection)) {
              candidate.pullbackOrRetest.status = status;
              candidate.volumeExpansion.status = status;
            }
            const current = rank.evaluate(intel);
            const old = previousRank.evaluate(intel);
            assert.deepEqual(legacyResult(current), old);
            assert.equal(rank.isDaytradeTrade(current), previousRank.isDaytradeTrade(old));
            assert.equal(current.shortTerm.setupEvidence.appliedToTrading, false);
            for (const name of ["pullback_or_breakout_retest", "volume_expansion"]) {
              assert.deepEqual(current.shortTerm.checks.find(check => check.name === name),
                { name, passed: null, status: "UNKNOWN" });
            }
          }
        }
      }
    }
  } finally { Date.now = previousNow; }
});

test("rank rejects stale, wrong-coin, future, or claimed-approved observational reports", () => {
  const previousNow = Date.now;
  let now = NOW;
  Date.now = () => now;
  try {
    const fresh = rank.evaluate(fixture()).shortTerm.setupEvidence;
    assert.equal(fresh.volumeExpansion.status, "PASS");
    for (const change of [
      report => { report.asOf += 1; },
      report => { report.coin = "xyz:SUI"; },
      report => { report.policyVersion = "unreviewed-policy"; },
      report => { report.thresholdsApproved = true; },
      report => { report.appliedToTrading = true; },
      report => { report.analysisOnly = false; },
      report => { report.closedCandlesOnly = false; },
      report => { report.source.timeframes["5m"].lastCloseTime -= 300_000; },
      report => { report.source.timeframes["5m"].barCount = 249; },
    ]) {
      const intel = fixture();
      change(intel.live.setupAnalysis);
      const evidence = rank.evaluate(intel).shortTerm.setupEvidence;
      assert.equal(evidence.volumeExpansion.status, "UNKNOWN");
      assert.equal(evidence.appliedToTrading, false);
    }
    const intel = fixture();
    now = Date.UTC(2026, 11, 5, 12, 5);
    const stale = rank.evaluate(intel).shortTerm.setupEvidence;
    assert.equal(stale.volumeExpansion.status, "UNKNOWN");
    assert.equal(stale.pullbackOrRetest.status, "UNKNOWN");
    assert.equal(stale.frameStatus["5m"], "UNKNOWN");
    now = NOW;
    delete intel.live.setupAnalysis;
    assert.equal(rank.evaluate(intel).shortTerm.setupEvidence.volumeExpansion.status, "UNKNOWN");
  } finally { Date.now = previousNow; }
});

test("rank accepts complete causal price observations and rejects contradictory PASS labels", () => {
  const previousNow = Date.now;
  Date.now = () => SETUP_NOW;
  const ready = (makeCandles = pullbackCandles, direction = 1) => {
    const input = fixture(direction);
    const all = makeCandles({ coin: "SUI", direction, asOf: SETUP_NOW });
    const frames = Object.fromEntries(Object.entries(all).map(([interval, rows]) => [interval,
      analyzeTimeframe(rows, { coin: "SUI", interval, asOf: SETUP_NOW })]));
    input.live.technicalAnalysis = buildEmaAnalysis(frames, { coin: "SUI", asOf: SETUP_NOW });
    input.live.setupAnalysis = buildSetupAnalysis(all, { coin: "SUI", asOf: SETUP_NOW });
    return input;
  };
  try {
    for (const makeCandles of [pullbackCandles, breakoutCandles]) {
      for (const direction of [1, -1]) {
        const input = ready(makeCandles, direction);
        const evidence = rank.evaluate(input).shortTerm.setupEvidence;
        assert.equal(evidence.pullbackOrRetest.status, "PASS", JSON.stringify(evidence.pullbackOrRetest));
        assert.equal(evidence.appliedToTrading, false);
      }
    }
    for (const mutate of [
      value => { value.event = null; },
      value => { value.event.referenceCloseTime += 1; },
      value => { value.event.touchOpenTime = value.event.confirmationOpenTime; },
      value => { value.event.referenceWarmupBars = 199; },
      value => { value.event.band *= 2; },
      value => { value.kind = "UNREVIEWED_PATTERN"; },
      value => { value.metrics.confirmationShape.confirmed = false; },
      value => { value.metrics.m5LastCloseTime += PERIODS["5m"]; },
      value => {
        value.metrics.confirmationClose = value.event.level + 2 * value.event.atr;
        value.metrics.confirmationDistanceAtr = (value.metrics.confirmationClose - value.event.level) / value.event.atr;
      },
      value => {
        value.metrics.confirmationClose = value.event.level;
        value.metrics.confirmationDistanceAtr = 0;
      },
    ]) {
      const input = ready();
      mutate(input.live.setupAnalysis.byDirection.LONG.pullbackOrRetest);
      assert.equal(rank.evaluate(input).shortTerm.setupEvidence.pullbackOrRetest.status, "UNKNOWN");
    }
    for (const mutate of [
      value => { value.metrics.m15.lastVolume = 0; value.metrics.m15.meanRatio = 0; value.metrics.m15.medianRatio = 0; },
      value => { value.metrics.m5.medianRatio = 0; },
      value => { value.metrics.m15.baselineMean = null; },
      value => { value.metrics.m15.positiveBaselineBars = 21; },
      value => { value.metrics.m15Shape.confirmed = false; },
    ]) {
      const input = ready();
      mutate(input.live.setupAnalysis.byDirection.LONG.volumeExpansion);
      assert.equal(rank.evaluate(input).shortTerm.setupEvidence.volumeExpansion.status, "UNKNOWN");
    }
  } finally { Date.now = previousNow; }
});

test("signal and intel reuse existing candle requests and preserve independent EMA quality", async t => {
  const previousFetch = globalThis.fetch;
  const previousNow = Date.now;
  let now = NOW;
  Date.now = () => now;
  const calls = [];
  let omitVolume = false;
  let failH4 = false;
  const market = { markPx: "125", oraclePx: "125", funding: "0", openInterest: "2000000", dayNtlVlm: "50000000" };
  const fetchMarket = async (_url, options) => {
    const payload = JSON.parse(options.body);
    calls.push(payload);
    if (payload.type === "metaAndAssetCtxs") return response([{ universe: [{ name: "SUI" }] }, [market]]);
    if (payload.type === "l2Book") return response({ time: now,
      levels: [[{ px: "124.99", sz: "5000" }], [{ px: "125.01", sz: "4000" }]] });
    if (payload.type === "candleSnapshot") {
      const { req } = payload;
      if (req.interval === "1m") return response([{ t: now - 60_000, o: "124", c: "125", h: "125", l: "124", v: "10" }]);
      if (failH4 && req.interval === "4h") return response({ error: "unavailable" }, 503);
      return response(candles(req.interval, { asOf: now, volume: !omitVolume }));
    }
    throw new Error(`unexpected request ${payload.type}`);
  };
  const nativeCalls = () => calls.filter(call => call.type === "candleSnapshot" && call.req.interval !== "1m");
  async function handler() {
    const url = new URL("api/signal.js", root);
    url.searchParams.set("setup-test", ++serial);
    return (await import(url.href)).default;
  }
  async function signal(run) {
    const res = sink();
    await run({ url: "/api/signal?coin=SUI" }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    return res.body;
  }
  try {
    globalThis.fetch = fetchMarket;
    await t.test("one native request per timeframe; repeated analysis uses same eight-second cache", async () => {
      const run = await handler();
      const body = await signal(run);
      assert.equal(calls.length, 7);
      assert.equal(nativeCalls().length, 4);
      assert.equal(body.setupAnalysis.byDirection.LONG.volumeExpansion.status, "PASS");
      assert.equal(body.setupAnalysis.appliedToTrading, false);
      assert.equal(body.setupAnalysis.thresholdsApproved, false);
      assert.equal(body.technicalAnalysis.confirmedTimeframes, true);
      assert.equal(body.momentum.m15.volume, 10);
      assert.equal(JSON.stringify(body).includes('"candlesByInterval"'), false);
      now += 1_000;
      const repeated = await signal(run);
      assert.equal(calls.length, 9);
      assert.equal(nativeCalls().length, 4);
      assert.equal(repeated.setupAnalysis.asOf, now);
    });
    await t.test("missing volume keeps EMA ready and is reported unknown, including on cache hits", async () => {
      now = NOW;
      calls.length = 0;
      omitVolume = true;
      const run = await handler();
      const body = await signal(run);
      assert.equal(body.technicalAnalysis.confirmedTimeframes, true);
      assert.equal(body.setupAnalysis.byDirection.LONG.volumeExpansion.status, "UNKNOWN");
      assert.notEqual(body.setupAnalysis.byDirection.LONG.pullbackOrRetest.status, "UNKNOWN");
      omitVolume = false;
      now += 1_000;
      assert.equal((await signal(run)).setupAnalysis.byDirection.LONG.volumeExpansion.status, "UNKNOWN");
      assert.equal(nativeCalls().length, 4);
      now += 8_001;
      const recovered = await signal(run);
      assert.equal(recovered.setupAnalysis.byDirection.LONG.volumeExpansion.status, "PASS");
      assert.equal(nativeCalls().length, 8);
    });
    await t.test("failed H4 leaves lower-timeframe volume observable and legacy response usable", async () => {
      now = NOW;
      calls.length = 0;
      failH4 = true;
      const body = await signal(await handler());
      assert.equal(body.live, true);
      assert.equal(body.technicalAnalysis.timeframes["4h"].status, "UNKNOWN");
      assert.equal(body.setupAnalysis.byDirection.LONG.pullbackOrRetest.status, "UNKNOWN");
      assert.equal(body.setupAnalysis.byDirection.LONG.volumeExpansion.status, "PASS");
      assert.equal(nativeCalls().length, 4);
      failH4 = false;
    });
    await t.test("intel carries shadow evidence and defaults absent evidence to null", async () => {
      const report = fixture().live.setupAnalysis;
      let supplied = true;
      globalThis.fetch = async url => String(url).includes("/api/signal?")
        ? response({ ok: true, live: true, ...(supplied ? { setupAnalysis: report } : {}) })
        : response({ ready: false, windows: {} });
      const url = new URL("api/intel.js", root);
      url.searchParams.set("setup-test", ++serial);
      const run = (await import(url.href)).default;
      const first = sink();
      await run({ query: { coin: "SUI" } }, first);
      assert.deepEqual(first.body.live.setupAnalysis, report);
      supplied = false;
      const second = sink();
      await run({ query: { coin: "SUI" } }, second);
      assert.equal(second.body.live.setupAnalysis, null);
    });
  } finally { globalThis.fetch = previousFetch; Date.now = previousNow; }
});
