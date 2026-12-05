// Test data is independent of the production indicator/detector. In particular,
// the arithmetic H4 series has exact SMA-seeded EMA20 = 123.95 at its last bar.
export const SETUP_NOW = Date.UTC(2026, 11, 5, 13, 2);
export const SETUP_PERIODS = Object.freeze({
  "4h": 14_400_000, "1h": 3_600_000, "15m": 900_000, "5m": 300_000,
});

export function setBar(rows, index, values) {
  Object.assign(rows.at(index), Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, String(value)])
  ));
}

export function setupCandles({ coin = "BTC", asOf = SETUP_NOW, direction = 1 } = {}) {
  const frames = Object.fromEntries(Object.entries(SETUP_PERIODS).map(([interval, period]) => {
    const boundary = Math.floor(asOf / period) * period;
    return [interval, Array.from({ length: 250 }, (_, index) => {
      const t = boundary - (250 - index) * period;
      const close = 100 + index / 10;
      return {
        s: coin, i: interval, t, T: t + period - 1,
        o: String(close - 0.1), h: String(close + 0.2),
        l: String(close - 0.3), c: String(close), v: "10", n: 10,
      };
    })];
  }));
  return direction < 0 ? mirrorCandles(frames) : frames;
}

export function mirrorCandles(frames, center = 250) {
  return Object.fromEntries(Object.entries(frames).map(([interval, rows]) => [interval,
    rows.map(row => ({
      ...row, o: String(center - Number(row.o)), c: String(center - Number(row.c)),
      h: String(center - Number(row.l)), l: String(center - Number(row.h)),
    })),
  ]));
}

export function addVolumeExpansion(frames) {
  for (const interval of ["15m", "5m"]) {
    const row = frames[interval].at(-1);
    const close = Number(row.c);
    setBar(frames[interval], -1, {
      o: close - 0.2, h: close + 0.05, l: close - 0.3,
      v: interval === "15m" ? 15 : 12,
    });
  }
  return frames;
}

export function pullbackCandles({ coin = "BTC", asOf = SETUP_NOW, direction = 1 } = {}) {
  const frames = setupCandles({ coin, asOf });
  const rows = frames["15m"];
  setBar(rows, 247, { o: 124.3, h: 124.5, l: 124.0, c: 124.4 });
  setBar(rows, 248, { o: 124.15, h: 124.2, l: 123.9, c: 124.05 });
  setBar(rows, 249, { o: 124.05, h: 124.35, l: 124.0, c: 124.3, v: 15 });
  for (let index = 247; index < 250; index += 1) {
    const close = 124.1 + (index - 247) / 10;
    setBar(frames["5m"], index, {
      o: close - 0.1, h: close + 0.05, l: close - 0.2, c: close,
      v: index === 249 ? 12 : 10,
    });
  }
  return direction < 0 ? mirrorCandles(frames) : frames;
}

export function breakoutCandles({ coin = "BTC", asOf = SETUP_NOW, direction = 1 } = {}) {
  const frames = setupCandles({ coin, asOf });
  // The last pre-breakout high is 123.95. The breakout itself is excluded
  // from the preceding twenty-bar range and from the ATR baseline.
  for (let index = 0; index < 246; index += 1) {
    const close = 99.25 + index / 10;
    setBar(frames["15m"], index, {
      o: close - 0.1, h: close + 0.2, l: close - 0.3, c: close,
    });
  }
  setBar(frames["15m"], 246, { o: 123.75, h: 124.2, l: 123.7, c: 124.13 });
  setBar(frames["15m"], 247, { o: 124.13, h: 124.25, l: 124.1, c: 124.2 });
  setBar(frames["15m"], 248, { o: 124.1, h: 124.15, l: 123.9, c: 124.05 });
  setBar(frames["15m"], 249, { o: 124.05, h: 124.3, l: 124.0, c: 124.25, v: 15 });
  for (let index = 247; index < 250; index += 1) {
    const close = 124.05 + (index - 247) / 10;
    setBar(frames["5m"], index, {
      o: close - 0.1, h: close + 0.05, l: close - 0.2, c: close,
      v: index === 249 ? 12 : 10,
    });
  }
  return direction < 0 ? mirrorCandles(frames) : frames;
}
