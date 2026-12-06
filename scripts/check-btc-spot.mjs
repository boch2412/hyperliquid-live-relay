#!/usr/bin/env node
// Read-only public API smoke test / report. Never sends orders or messages.
import { createSpotTransport } from "../lib/spot-transport.js";
import { createSpotService, normalizeSpotTrade } from "../lib/spot-flow.js";
import { readBybitSnapshot } from "../lib/bybit-spot.js";
import { verifySpotReport } from "../lib/spot-verification.js";

const probe = process.argv.includes("--probe");
const request = createSpotTransport({ timeoutMs: 8000, ...(probe ? { maxRetries: 0 } : {}) });
const urls = {
  binance: "https://api.binance.com/api/v3/aggTrades?symbol=BTCUSDT&limit=1",
  coinbase: "https://api.exchange.coinbase.com/products/BTC-USD/trades?limit=1",
  okx: "https://www.okx.com/api/v5/market/history-trades?instId=BTC-USDT&type=1&limit=1",
  bybit: "https://api.bybit.com/v5/market/recent-trade?category=spot&symbol=BTCUSDT&limit=1",
  kraken: "https://api.kraken.com/0/public/Trades?pair=XBTUSD&count=1",
};

try {
  if (probe) {
    const observations = await Promise.all(Object.entries(urls).map(async ([exchange, url]) => {
      try {
        const response = await request(url, { deadlineMs: Date.now() + 25_000 });
        const rows = exchange === "okx" ? response.data.data : exchange === "bybit" ? response.data.result?.list :
          exchange === "kraken" ? (response.data.result?.XXBTZUSD ?? response.data.result?.["BTC/USD"]) : response.data;
        const trade = normalizeSpotTrade(exchange, rows?.[0], response.receivedAtMs);
        return { exchange, ok: trade != null, code: trade ? "OK" : "SCHEMA_OR_DATA_INVALID",
          receivedAtMs: response.receivedAtMs, tradeAtMs: trade?.ts ?? null,
          tradeAgeMs: trade ? response.receivedAtMs - trade.ts : null,
          cursorAvailable: exchange === "coinbase" ? Boolean(response.headers["cb-after"]) : null };
      } catch (error) {
        return { exchange, ok: false, code: error.code ?? "FETCH_FAILED", status: error.status ?? null };
      }
    }));
    console.log(JSON.stringify({ kind: "live_connectivity_probe", generatedAtMs: Date.now(), observations,
      fullWindowValidated: false }, null, 2));
    if (observations.some(row => !row.ok)) process.exitCode = 2;
  } else {
    const service = createSpotService({ request, readBybitHistory: readBybitSnapshot,
      budgetMs: process.env.BTC_SPOT_BUDGET_MS, maxPages: process.env.BTC_SPOT_MAX_PAGES });
    const report = await service.report();
    const verification = verifySpotReport(report, { nowMs: Date.now() });
    console.log(JSON.stringify({ ...report, verification }, null, 2));
    process.exitCode = verification.exitCode;
  }
} catch (error) {
  console.log(JSON.stringify({ ok: false, code: error.code ?? "SPOT_CHECK_FAILED" }));
  process.exitCode = 1;
}
