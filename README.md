# Hyperliquid Live Relay (HIP-3 enabled)

Endpoints:
- `/api/health`
- `/api/quote?coin=SOL`
- `/api/quote?coin=MU`
- `/api/quote?coin=SNDK`
- `/api/quote?coin=SKHX`

The quote endpoint:
1. checks native perps,
2. if not found, enumerates HIP-3 perp DEXes via `perpDexs`,
3. resolves the correct DEX/prefix,
4. fetches `allMids`, `l2Book`, and asset context,
5. returns `live:true` only when the book is sane and fresh (<=10s).

Native closed-candle EMA20/50 analytics for 4h/1h/15m/5m are exposed by
`/api/signal`, forwarded by `/api/intel`, and validated by `/api/rank`.
See [EMA analysis specification](docs/ema-analysis.md) for calculation rules,
UNKNOWN handling, strategy compatibility, rate limits, and regression tests.

## BTC spot flow (observation only)

- `GET /api/rank?mode=spot`: five-exchange spot delta, CVD, 15m/1h volume and agreement.
- `npm run spot:check`: read-only collection check; add `-- --probe` for single-record connectivity probes.
- `npm run spot:bybit`: persistent Bybit public-trades collector (uses the existing Redis REST settings).
- [Japanese usage and data-quality reference](docs/btc-spot-flow.md)
- [Development verification results](docs/btc-spot-verification.md)
- [EMA integration and release verification](docs/btc-spot-release-2026-12-05.md)

Existing EMA analytics, ranking criteria and trading gates are preserved.

## Offline EMA confirmation research

Replay the saved completed candles with:

```bash
npm run setup:sequential -- --input data/setup-history-2026-12-06.json.gz --output result.json --markdown report.md
```

This compares simultaneous confirmation with price-first and volume-first waits
of 15, 30, and 60 minutes across the nine existing research threshold settings.
It makes no exchange requests and is not imported by the trading API.

- [Japanese findings and full comparison](docs/setup-sequential-research-2026-12-09.md)
- [Reproducible results and evidence counts](docs/validation/setup-sequential-research-2026-12-09.json)
- [Implementation and regression verification](docs/validation/setup-sequential-verification-2026-12-09.md)

Insufficient samples and the previously inspected holdout remain `UNKNOWN`;
an exit code of 2 means research execution completed with insufficient evidence.
