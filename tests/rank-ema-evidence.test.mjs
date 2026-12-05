import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { analyzeTimeframe, buildEmaAnalysis } from "../lib/ema-analysis.js";

const source = await readFile(new URL("../api/rank.js", import.meta.url), "utf8");
const { shortTermAssessment, evaluate, isDaytradeTrade } = await import(
  `data:text/javascript;base64,${Buffer.from(`${source}\nexport { shortTermAssessment, evaluate, isDaytradeTrade };`).toString("base64")}`
);
const NOW = Date.UTC(2026, 11, 5, 12, 2);
const PERIODS = { "4h": 14_400_000, "1h": 3_600_000, "15m": 900_000, "5m": 300_000 };

function fixture(direction = 1) {
  return {
    coin: "SUI",
    live: {
      valid: true,
      market: { bookCoin: "SUI" },
      price: { mid: 10, bid: 9.999, ask: 10.001, spreadBps: 2 },
      momentum: { m5: { returnPct: direction }, m15: { returnPct: direction }, m60: { returnPct: direction } },
      context: { funding: 0, openInterest: 2_000_000, dayNtlVlm: 50_000_000 },
      orderBook: {
        top5: { imbalance: direction * 0.8 },
        top20: { imbalance: direction * 0.6, bidSize: 20_000, askSize: 20_000 },
      },
    },
    history: { windows: { m60: { ready: true, pricePct: direction, oiPct: 1 } } },
    quality: { liveFresh: true, historyAvailable: true, full60mReady: true, historyAgeMs: 0 },
  };
}

function nativeAnalysis(direction = 1, overrides = {}) {
  const frames = Object.fromEntries(Object.entries(PERIODS).map(([interval, period]) => {
    const trend = overrides[interval] ?? direction;
    const boundary = Math.floor(NOW / period) * period;
    const candles = Array.from({ length: 250 }, (_, index) => {
      const t = boundary - (250 - index) * period;
      const close = 100 + trend * index / 10;
      const open = close / (1 + trend * 0.001);
      return { s: "SUI", i: interval, t, T: t + period - 1,
        o: open, c: close, h: Math.max(open, close) + 1, l: Math.min(open, close) - 1 };
    });
    return [interval, analyzeTimeframe(candles, { coin: "SUI", interval, asOf: NOW })];
  }));
  return buildEmaAnalysis(frames, { coin: "SUI", asOf: NOW, referencePrice: 10, referenceTime: NOW });
}

function readyFixture(direction = 1, overrides = {}) {
  const intel = fixture(direction);
  intel.live.technicalAnalysis = nativeAnalysis(direction, overrides);
  return intel;
}

function check(result, name) {
  return result.checks.find(item => item.name === name);
}

test("rank consumes confirmed native EMA evidence without changing the strategy gates", async t => {
  const originalNow = Date.now;
  let now = NOW;
  Date.now = () => now;
  try {
    await t.test("LONG and SHORT native confirmation pass only the supplied evidence, keeping 7 groups and UNKNOWN external inputs", () => {
      for (const direction of [1, -1]) {
        const intel = readyFixture(direction);
        const result = evaluate(intel);
        const short = result.shortTerm;
        assert.equal(short.direction, direction > 0 ? "LONG" : "SHORT");
        assert.equal(check(short, "m15_m60_direction").status, "PASS");
        assert.equal(short.dataQuality.confirmedTimeframes, "PASS");
        assert.equal(short.dataQuality.h4NonAdverse, "PASS");
        assert.equal(short.emaEvidence.emaAlignment, "ALIGNED");
        assert.equal(short.daytradeChecksTotal, 7);
        assert.equal(short.daytradeChecksPassed, 4);
        assert.equal(short.daytradeGrade, "WATCH");
        assert.equal(short.dataQuality.status, "INCOMPLETE");
        assert.equal(isDaytradeTrade(result), false);
        for (const name of ["pullback_or_breakout_retest", "volume_expansion", "external_market_filter"]) {
          assert.deepEqual(check(short, name), { name, passed: null, status: "UNKNOWN" });
          assert.ok(short.missingChecks.includes(name));
          assert.ok(short.upgradeConditions.includes(name));
        }
        assert.ok(!short.upgradeConditions.includes("confirmed_m15_m60_required"));
        assert.ok(!short.upgradeConditions.includes("h4_non_adverse_required"));
        assert.deepEqual(result.marketSnapshot.technicalAnalysis, intel.live.technicalAnalysis);
      }
    });

    await t.test("fully available but opposing or flat native returns fail the direction check", () => {
      for (const overrides of [{ "15m": -1 }, { "1h": -1 }, { "15m": 0 }]) {
        const result = shortTermAssessment(readyFixture(1, overrides), { score: 1 }, 1);
        assert.equal(result.dataQuality.confirmedTimeframes, "PASS");
        assert.equal(check(result, "m15_m60_direction").status, "FAIL");
        assert.ok(!result.missingChecks.includes("m15_m60_direction"));
        assert.equal(result.direction, "LONG", "legacy observed direction remains unchanged");
      }
    });

    await t.test("H4 opposition fails while neutral H4 stays unknown; readiness is separate from agreement", () => {
      const opposing = shortTermAssessment(readyFixture(1, { "4h": -1 }), { score: 1 }, 1);
      assert.equal(opposing.dataQuality.confirmedTimeframes, "PASS");
      assert.equal(opposing.dataQuality.h4NonAdverse, "FAIL");
      assert.equal(opposing.emaEvidence.emaAlignment, "CONFLICT");
      assert.ok(opposing.upgradeConditions.includes("h4_non_adverse_required"));
      const flat = shortTermAssessment(readyFixture(1, { "4h": 0 }), { score: 1 }, 1);
      assert.equal(flat.dataQuality.confirmedTimeframes, "PASS");
      assert.equal(flat.dataQuality.h4NonAdverse, "UNKNOWN");
      assert.equal(flat.emaEvidence.emaAlignment, "NEUTRAL");
    });

    await t.test("missing any native interval cannot confirm all timeframes", () => {
      for (const interval of Object.keys(PERIODS)) {
        const intel = readyFixture();
        delete intel.live.technicalAnalysis.timeframes[interval];
        // Intentionally retain the upstream true flag to exercise revalidation.
        const result = shortTermAssessment(intel, { score: 1 }, 1);
        assert.equal(result.dataQuality.confirmedTimeframes, "UNKNOWN");
        assert.equal(result.emaEvidence.frameStatus[interval], "UNKNOWN");
        assert.equal(result.emaEvidence.emaAlignment, "UNKNOWN");
        assert.notEqual(result.daytradeGrade, "A");
        if (["15m", "1h"].includes(interval)) {
          assert.equal(check(result, "m15_m60_direction").status, "UNKNOWN");
        }
      }
    });

    await t.test("READY labels cannot override missing, malformed, or contradictory native measurements", () => {
      const fields = ["lastOpen", "lastClose", "ema20", "ema50", "previousEma20", "previousEma50",
        "returnPct", "slope20", "slope50", "slope20Pct", "slope50Pct", "deviation20Pct", "deviation50Pct"];
      for (const field of fields) {
        for (const absent of [undefined, null, "", " ", false, [], {}, NaN, Infinity]) {
          const intel = readyFixture();
          intel.live.technicalAnalysis.timeframes["15m"][field] = absent;
          const result = shortTermAssessment(intel, { score: 1 }, 1);
          assert.equal(check(result, "m15_m60_direction").status, "UNKNOWN", `${field}=${String(absent)}`);
          assert.equal(result.dataQuality.confirmedTimeframes, "UNKNOWN");
        }
      }
      for (const mutation of [
        frame => { frame.coin = "xyz:SUI"; },
        frame => { frame.interval = "5m"; },
        frame => { frame.barCount = 249; },
        frame => { frame.requiredBars = 50; },
        frame => { frame.lastCloseTime += 1; },
        frame => { frame.confirmed = false; },
        frame => { frame.slope20 += 1; },
        frame => { frame.returnPct += 1; },
        frame => { frame.reasons = ["request_failed"]; },
      ]) {
        const intel = readyFixture();
        mutation(intel.live.technicalAnalysis.timeframes["15m"]);
        assert.equal(check(shortTermAssessment(intel, { score: 1 }, 1), "m15_m60_direction").status, "UNKNOWN");
      }
    });

    await t.test("stale cached analysis is rechecked at 5m,15m and H4 boundaries and future cutoffs are unknown", () => {
      const intel = readyFixture();
      for (const [at, missing] of [
        [Date.UTC(2026, 11, 5, 12, 5), "5m"],
        [Date.UTC(2026, 11, 5, 12, 15), "15m"],
        [Date.UTC(2026, 11, 5, 16, 0), "4h"],
      ]) {
        now = at;
        const result = shortTermAssessment(intel, { score: 1 }, 1);
        assert.equal(result.dataQuality.confirmedTimeframes, "UNKNOWN");
        assert.equal(result.emaEvidence.frameStatus[missing], "UNKNOWN");
      }
      now = NOW - 1;
      assert.equal(shortTermAssessment(intel, { score: 1 }, 1).dataQuality.confirmedTimeframes, "UNKNOWN");
      now = NOW;
    });

    await t.test("invalid legacy evidence is never coerced into a passing zero", () => {
      for (const absent of [undefined, null, "", " ", false, true, [], {}, NaN, Infinity]) {
        const intel = readyFixture();
        intel.live.context.funding = absent;
        intel.history.windows.m60.oiPct = absent;
        intel.live.orderBook.top5.imbalance = absent;
        const result = shortTermAssessment(intel, { score: 1 }, 1);
        for (const name of ["funding_not_overheated", "price_oi_alignment", "orderbook_alignment"]) {
          assert.equal(check(result, name).status, "UNKNOWN", `${name}=${String(absent)}`);
        }
        assert.equal(result.daytradeChecksPassed, 1);
        assert.notEqual(result.daytradeGrade, "A");
      }
    });

    await t.test("legacy momentum and funding thresholds retain their boundaries", () => {
      for (const direction of [1, -1]) {
        const intel = readyFixture(direction);
        for (const magnitude of [0.029, 0.03, 0.031]) {
          intel.live.momentum.m15.returnPct = direction * magnitude;
          intel.live.momentum.m60.returnPct = direction * magnitude;
          const result = shortTermAssessment(intel, { score: 1 }, 1);
          assert.equal(result.direction, magnitude < 0.03 ? "NEUTRAL" : direction > 0 ? "LONG" : "SHORT");
        }
        for (const magnitude of [0.000149, 0.00015, 0.000151]) {
          intel.live.context.funding = direction * magnitude;
          const result = shortTermAssessment(intel, { score: 1 }, 1);
          assert.equal(check(result, "funding_not_overheated").status, magnitude >= 0.00015 ? "FAIL" : "PASS");
        }
      }
    });

    await t.test("EMA proximity and supplied PASS-looking flags cannot bypass unimplemented evidence", () => {
      const intel = readyFixture();
      intel.live.technicalAnalysis.h4Reference.distance20Pct = 0;
      intel.live.technicalAnalysis.h4Reference.proximityStatus = "PASS";
      intel.live.technicalAnalysis.external_market_filter = { status: "PASS", passed: true };
      intel.live.externalMarket = { status: "PASS" };
      const result = evaluate(intel);
      assert.equal(check(result.shortTerm, "external_market_filter").status, "UNKNOWN");
      assert.equal(check(result.shortTerm, "pullback_or_breakout_retest").status, "UNKNOWN");
      assert.equal(check(result.shortTerm, "volume_expansion").status, "UNKNOWN");
      assert.equal(isDaytradeTrade(result), false);
    });

    await t.test("native EMA diagnostics do not change legacy swing scores or candidate inputs", () => {
      const strip = value => {
        const copy = structuredClone(value);
        for (const key of ["shortTerm", "timeHorizon", "daytradeGrade", "daytradeChecksPassed", "daytradeChecksTotal", "missingChecks", "upgradeConditions"]) delete copy[key];
        delete copy.marketSnapshot.technicalAnalysis;
        return copy;
      };
      for (const direction of [1, -1]) {
        for (const overrides of [{}, { "4h": -direction }, { "5m": 0 }]) {
          assert.deepEqual(strip(evaluate(readyFixture(direction, overrides))), strip(evaluate(fixture(direction))));
        }
      }
    });
  } finally {
    Date.now = originalNow;
  }
});
