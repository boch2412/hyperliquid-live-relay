import test from "node:test";
import assert from "node:assert/strict";

function response(body) { return new Response(JSON.stringify(body), { status: 200, headers: { "cb-after": "1" } }); }
function makeRes() {
  return { code: null, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; } };
}
const aliases = ["STORAGE_REDIS_REST", "UPSTASH_REDIS_REST", "KV_REST_API", "STORAGE_KV_REST_API", "REDIS_REST",
  "STORAGE", "STORAGE_REST_API", "STORAGE_UPSTASH_REDIS_REST"];
function isolateStorage() {
  const original = {};
  for (const prefix of aliases) for (const suffix of ["URL", "TOKEN"]) {
    const name = `${prefix}_${suffix}`; original[name] = process.env[name]; delete process.env[name];
  }
  return () => { for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  } };
}

test("real mode=spot integration uses five official spot sources, shared in-flight work and eight-second cache", async () => {
  const original = globalThis.fetch;
  const restoreStorage = isolateStorage();
  const seen = [];
  const now = Date.now();
  const at = now - 120_000;
  const old = now - 2 * 3_600_000;
  globalThis.fetch = async url => {
    const parsed = new URL(url); seen.push(parsed);
    if (parsed.hostname === "api.binance.com") return response([{ a: 1, p: "100", q: "2", T: at, m: false }]);
    if (parsed.hostname === "api.exchange.coinbase.com") return response([
      { trade_id: 2, time: new Date(at).toISOString(), price: "100", size: "2", side: "sell" },
      { trade_id: 1, time: new Date(old).toISOString(), price: "100", size: "1", side: "buy" },
    ]);
    if (parsed.hostname === "www.okx.com") return response({ code: "0", data: [at, old].map((ts, i) => ({
      instId: "BTC-USDT", tradeId: String(2 - i), ts: String(ts), px: "100", sz: "2", side: "buy" })) });
    if (parsed.hostname === "api.bybit.com") return response({ retCode: 0, result: { category: "spot", list: [
      { symbol: "BTCUSDT", execId: "one", time: String(at), price: "100", size: "2", side: "Buy" },
    ] } });
    if (parsed.hostname === "api.kraken.com") return response({ error: [], result: {
      XXBTZUSD: [["100", "2", at / 1000, "b", "m", "", 1]], last: String(BigInt(at) * 1_000_000n),
    } });
    throw new Error("Unexpected non-spot request");
  };
  try {
    const { default: handler } = await import(`../api/rank.js?spot-endpoint=${now}`);
    const a = makeRes(), b = makeRes(), cached = makeRes();
    await Promise.all([handler({ url: "/api/rank?mode=spot" }, a), handler({ url: "/api/rank?mode=spot" }, b)]);
    await handler({ url: "/api/rank?mode=spot" }, cached);
    assert.equal(a.code, 200); assert.equal(a.headers["Cache-Control"], "no-store");
    assert.equal(a.body.exchanges.length, 5); assert.equal(seen.length, 5);
    assert.equal(a.body.generatedAtMs, b.body.generatedAtMs); assert.equal(a.body.generatedAtMs, cached.body.generatedAtMs);
    assert.equal(a.body.appliedToTrading, false); assert.equal(a.body.external_market_filter.status, "OBSERVED");
    assert.equal(a.body.external_market_filter.legacyGateStatus, "UNKNOWN");
    assert.equal(a.body.comparison.h1.availableExchanges, 4); assert.equal(a.body.comparison.h1.allFiveAligned, null);
    assert.ok(cached.body.cacheAgeMs >= 0); assert.ok(!Object.hasOwn(a.body, "tradeAllowed"));
    assert.equal(seen.find(u => u.hostname.includes("bybit")).searchParams.get("category"), "spot");
    assert.equal(seen.find(u => u.hostname.includes("okx")).searchParams.get("instId"), "BTC-USDT");
  } finally { globalThis.fetch = original; restoreStorage(); }
});

test("mode=spot survives simultaneous upstream failures and exposes UNKNOWN without changing normal rank", async () => {
  const original = globalThis.fetch;
  const restoreStorage = isolateStorage();
  globalThis.fetch = async () => { throw new Error("private diagnostic must not be echoed"); };
  try {
    const { default: handler } = await import(`../api/rank.js?spot-all-failure=${Date.now()}`);
    const res = makeRes();
    await handler({ url: "/api/rank?mode=spot" }, res);
    assert.equal(res.code, 200); assert.equal(res.body.status, "UNAVAILABLE");
    assert.equal(res.body.comparison.h1.agreementRatio, null); assert.equal(res.body.comparison.h1.baseTotals, null);
    assert.equal(res.body.external_market_filter.status, "UNKNOWN");
    assert.ok(res.body.exchanges.every(e => e.windows.h1.cvd === null));
    assert.ok(!JSON.stringify(res.body).includes("private diagnostic"));
  } finally { globalThis.fetch = original; restoreStorage(); }
});

test("strict JSON and Japanese endpoints reuse the same eight-second observation without extra API work", async () => {
  const original = globalThis.fetch;
  const restoreStorage = isolateStorage();
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("sensitive upstream detail"); };
  try {
    const { default: handler } = await import(`../api/rank.js?strict-spot=${Date.now()}`);
    const raw = makeRes(), strict = makeRes(), japanese = makeRes();
    await handler({ url: "/api/rank?mode=spot" }, raw);
    await handler({ url: "/api/rank?mode=spot&verify=strict" }, strict);
    await handler({ url: "/api/rank?mode=spot&verify=strict&format=ja" }, japanese);
    assert.equal(raw.code, 200); assert.equal(raw.body.status, "UNAVAILABLE");
    assert.equal(strict.code, 200); assert.equal(strict.body.status, "UNKNOWN");
    assert.equal(strict.body.exitCode, 2); assert.equal(strict.body.summary.completeWindows, 0);
    assert.equal(strict.body.reportGeneratedAtMs, raw.body.generatedAtMs);
    assert.equal(japanese.code, 200); assert.match(japanese.headers["Content-Type"], /text\/plain; charset=utf-8/);
    assert.match(japanese.body, /UNKNOWN/); assert.match(japanese.body, /Bybit/);
    assert.equal(japanese.headers["Cache-Control"], "no-store");
    assert.equal(calls, 5); assert.ok(!japanese.body.includes("sensitive upstream"));
  } finally { globalThis.fetch = original; restoreStorage(); }
});
