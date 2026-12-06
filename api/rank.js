const BASE = "https://hyperliquid-live-relay.vercel.app";
const HL_INFO =
  "https://api.hyperliquid.xyz/info";

const UNIVERSE_DEX_CONCURRENCY = 2;
const DEFAULT_DEEP_LIMIT = 18;
const MAX_DEEP_LIMIT = 24;
const DEEP_CONCURRENCY = 3;
const COINS = [
  "BTC",
  "SUI",
  "xyz:MU",
  "xyz:SNDK",
  "xyz:SKHX",
];

const API_CONCURRENCY = 2;
const API_START_INTERVAL_MS = 200;
const MAX_429_RETRIES = 4;
const RETRY_BASE_MS = 500;
const CACHE_TTL_MS = 8_000;
const API_TIMEOUT_MS = Math.max(
  1,
  Number(
    process.env.RANK_API_TIMEOUT_MS
  ) || 15_000
);

let apiActive = 0;
let apiNextStartAt = 0;
let apiDrainTimer = null;

const apiQueue = [];
const responseCache = new Map();
const responseInFlight = new Map();

function sleep(ms) {
  return new Promise(
    (resolve) =>
      setTimeout(resolve, ms)
  );
}

function apiClockMs() {
  if (
    typeof performance !==
      "undefined" &&
    typeof performance.now ===
      "function"
  ) {
    return performance.now();
  }

  return Date.now();
}

function drainApiQueue() {
  while (
    apiActive < API_CONCURRENCY &&
    apiQueue.length
  ) {
    const waitMs = Math.max(
      0,
      apiNextStartAt -
        apiClockMs()
    );

    if (waitMs > 0) {
      if (apiDrainTimer == null) {
        apiDrainTimer = setTimeout(
          () => {
            apiDrainTimer = null;
            drainApiQueue();
          },
          waitMs
        );
      }

      return;
    }

    const job = apiQueue.shift();

    apiActive += 1;
    let taskPromise;

    try {
      taskPromise =
        Promise.resolve(
          job.task()
        );
    } catch (error) {
      taskPromise =
        Promise.reject(error);
    }

    apiNextStartAt =
      apiClockMs() +
      API_START_INTERVAL_MS;

    taskPromise
      .then(
        job.resolve,
        job.reject
      )
      .finally(() => {
        apiActive -= 1;
        drainApiQueue();
      });
  }
}

function scheduleApiRequest(task) {
  return new Promise(
    (resolve, reject) => {
      apiQueue.push({
        task,
        resolve,
        reject,
      });

      drainApiQueue();
    }
  );
}

function parseRetryAfterMs(value) {
  if (!value) {
    return 0;
  }

  const seconds = Number(value);

  if (
    Number.isFinite(seconds) &&
    seconds >= 0
  ) {
    return seconds * 1000;
  }

  const retryAt = Date.parse(value);

  if (!Number.isFinite(retryAt)) {
    return 0;
  }

  return Math.max(
    0,
    retryAt - Date.now()
  );
}

async function fetchTextWithRateLimit(
  url,
  options
) {
  for (
    let retry = 0;
    retry <= MAX_429_RETRIES;
    retry += 1
  ) {
    const result =
      await scheduleApiRequest(
        async () => {
          const controller =
            new AbortController();
          const timeout =
            setTimeout(
              () =>
                controller.abort(),
              API_TIMEOUT_MS
            );

          try {
            const r = await fetch(
              url,
              {
                ...options,
                signal:
                  controller.signal,
              }
            );

            const text =
              await r.text();

            return {
              ok: r.ok,
              status: r.status,
              text,
              retryAfter:
                r.headers.get(
                  "retry-after"
                ),
            };
          } catch (error) {
            if (
              controller.signal.aborted
            ) {
              throw new Error(
                `rank API timeout after ${API_TIMEOUT_MS}ms`
              );
            }

            throw error;
          } finally {
            clearTimeout(timeout);
          }
        }
      );

    if (
      result.status !== 429 ||
      retry >= MAX_429_RETRIES
    ) {
      return result;
    }

    const backoffMs =
      RETRY_BASE_MS *
      2 ** retry;

    const retryAfterMs =
      parseRetryAfterMs(
        result.retryAfter
      );

    await sleep(
      Math.max(
        backoffMs,
        retryAfterMs
      )
    );
  }

  throw new Error(
    "Unreachable API retry state"
  );
}

function getCachedValue(
  key,
  loader
) {
  const now = Date.now();
  const cached =
    responseCache.get(key);

  if (
    cached &&
    now < cached.expiresAt
  ) {
    return Promise.resolve(
      cached.value
    );
  }

  if (cached) {
    responseCache.delete(key);
  }

  const inFlight =
    responseInFlight.get(key);

  if (inFlight) {
    return inFlight;
  }

  const promise = (async () => {
    try {
      const value =
        await loader();

      responseCache.set(
        key,
        {
          value,
          expiresAt:
            Date.now() +
            CACHE_TTL_MS,
        }
      );

      return value;
    } finally {
      responseInFlight.delete(key);
    }
  })();

  responseInFlight.set(
    key,
    promise
  );

  return promise;
}

async function getPersistenceScoreMap(
  coins
) {
  const requestedCoins = [
    ...new Set(
      coins
        .map(String)
        .filter(Boolean)
    ),
  ];

  const query =
    requestedCoins.join(",");

  try {
    return await getCachedValue(
      `persistence-score:${query}`,
      async () => {
        const result =
          await fetchTextWithRateLimit(
            `${BASE}/api/persistence?mode=watchrank&coins=${encodeURIComponent(
              query
            )}`,
            {
              cache: "no-store",
            }
          );

        if (!result.ok) {
          throw new Error(
            `persistence-score ${result.status}: ${result.text.slice(
              0,
              150
            )}`
          );
        }

        const data =
          JSON.parse(
            result.text
          );

        const ranking =
          Array.isArray(
            data?.ranking
          )
            ? data.ranking
            : [];

        const scores = new Map();

        for (const row of ranking) {
          const coin = String(
            row?.coin ?? ""
          );
          const score =
            Number(row?.score);

          if (
            !coin ||
            !Number.isFinite(score)
          ) {
            continue;
          }

          scores.set(
            coin,
            score
          );
          scores.set(
            baseName(coin)
              .toUpperCase(),
            score
          );
        }

        return scores;
      }
    );
  } catch {
    return new Map();
  }
}

async function postHlInfo(payload) {
  const cacheKey =
    `hl:${JSON.stringify(
      payload
    )}`;

  return getCachedValue(
    cacheKey,
    async () => {
      const result =
        await fetchTextWithRateLimit(
          HL_INFO,
          {
            method: "POST",

            headers: {
              "content-type":
                "application/json",
            },

            body:
              JSON.stringify(
                payload
              ),

            cache:
              "no-store",
          }
        );

      if (!result.ok) {
        throw new Error(
          `HL ${result.status}: ${result.text.slice(
            0,
            200
          )}`
        );
      }

      return JSON.parse(
        result.text
      );
    }
  );
}

function baseName(s) {
  const x =
    String(s || "");

  return x.includes(":")
    ? x.split(":").pop()
    : x;
}

function parseMetaCtx(resp) {
  if (
    !Array.isArray(resp) ||
    resp.length < 2
  ) {
    return {
      universe: [],
      ctxs: [],
    };
  }

  return {
    universe:
      Array.isArray(
        resp?.[0]?.universe
      )
        ? resp[0].universe
        : [],

    ctxs:
      Array.isArray(
        resp?.[1]
      )
        ? resp[1]
        : [],
  };
}

function makeUniverseRows(
  parsed,
  dex
) {
  const rows = [];

  for (
    let i = 0;
    i < parsed.universe.length;
    i++
  ) {
    const meta =
      parsed.universe[i];

    const ctx =
      parsed.ctxs[i] ?? null;

    const rawName =
      meta?.name;

    if (!rawName) {
      continue;
    }

    const coin =
      dex
        ? (
            String(rawName)
              .includes(":")
              ? String(rawName)
              : `${dex}:${baseName(
                  rawName
                )}`
          )
        : String(rawName);

    const markPx =
      n(ctx?.markPx);

    const oi =
      n(
        ctx?.openInterest
      );

    const volume =
      n(
        ctx?.dayNtlVlm
      );

    const oiNotional =
      markPx != null &&
      oi != null
        ? markPx * oi
        : null;

    const isDelisted =
      meta?.isDelisted === true ||
      meta?.delisted === true;

    const liquidityScore =
      Math.log10(
        1 +
        Math.max(
          0,
          volume ?? 0
        )
      ) *
        0.7 +
      Math.log10(
        1 +
        Math.max(
          0,
          oiNotional ?? 0
        )
      ) *
        0.3;

    rows.push({
      coin,

      base:
        baseName(rawName),

      dex:
        dex || null,

      native:
        !dex,

      tradable:
        !isDelisted,

      markPx,

      funding:
        n(ctx?.funding),

      openInterest:
        oi,

      oiNotional,

      dayNtlVlm:
        volume,

      maxLeverage:
        n(
          meta?.maxLeverage
        ),

      liquidityScore,
    });
  }

  return rows;
}

async function fetchDexRows(
  dex
) {
  try {
    const raw =
      await postHlInfo({
        type:
          "metaAndAssetCtxs",

        dex,
      });

    return {
      ok: true,
      dex,

      rows:
        makeUniverseRows(
          parseMetaCtx(raw),
          dex
        ),
    };
  } catch (e) {
    return {
      ok: false,
      dex,
      rows: [],
      error:
        String(e),
    };
  }
}

async function mapLimit(
  items,
  limit,
  fn
) {
  const out =
    new Array(
      items.length
    );

  let cursor = 0;

  async function worker() {
    while (true) {
      const i =
        cursor++;

      if (
        i >=
        items.length
      ) {
        return;
      }

      out[i] =
        await fn(
          items[i]
        );
    }
  }

  await Promise.all(
    Array.from(
      {
        length:
          Math.min(
            limit,
            items.length
          ),
      },
      worker
    )
  );

  return out;
}

async function getUniverseRanking() {
  const nativeRaw =
    await postHlInfo({
      type:
        "metaAndAssetCtxs",
    });

  const nativeRows =
    makeUniverseRows(
      parseMetaCtx(
        nativeRaw
      ),
      ""
    );

  let dexRaw = [];

  try {
    dexRaw =
      await postHlInfo({
        type:
          "perpDexs",
      });
  } catch {}

  const discoveredDexes =
    Array.isArray(dexRaw)
      ? dexRaw
          .map(
            (x) =>
              typeof x ===
              "string"
                ? x
                : (
                    x?.name ||
                    x?.dex ||
                    x?.symbol ||
                    x?.id ||
                    null
                  )
          )
          .filter(Boolean)
          .map(String)
      : [];

  const dexes = [
    ...new Set([
      "xyz",
      ...discoveredDexes,
    ]),
  ].filter(Boolean);

  const dexResults =
    await mapLimit(
      dexes,
      UNIVERSE_DEX_CONCURRENCY,
      fetchDexRows
    );

  const allRows = [
    ...nativeRows,

    ...dexResults.flatMap(
      (x) =>
        x?.rows ?? []
    ),
  ];

  const deduped =
    new Map();

  for (
    const row of allRows
  ) {
    if (!row?.coin) {
      continue;
    }

    const old =
      deduped.get(
        row.coin
      );

    if (
      !old ||
      (
        row.dayNtlVlm ?? 0
      ) >
        (
          old.dayNtlVlm ?? 0
        )
    ) {
      deduped.set(
        row.coin,
        row
      );
    }
  }

  const ranking = [
    ...deduped.values(),
  ]
    .filter(
      (x) =>
        x.tradable
    )
    .sort(
      (a, b) =>
        (
          b.liquidityScore ??
          0
        ) -
        (
          a.liquidityScore ??
          0
        )
    );

  return {
    ok: true,

    generatedAt:
      Date.now(),

    counts: {
      total:
        ranking.length,

      native:
        nativeRows.length,

      dexesChecked:
        dexes.length,

      dexesFailed:
        dexResults.filter(
          (x) =>
            !x?.ok
        ).length,
    },

    dexes,

    failedDexes:
      dexResults
        .filter(
          (x) =>
            !x?.ok
        )
        .map(
          (x) => ({
            dex:
              x.dex,

            error:
              x.error,
          })
        ),

    ranking,
  };
}
function screenerStage1Score(row) {
  const liquidity =
    Number(
      row?.liquidityScore
    ) || 0;

  const volume =
    Math.max(
      0,
      Number(
        row?.dayNtlVlm
      ) || 0
    );

  const oiNotional =
    Math.max(
      0,
      Number(
        row?.oiNotional
      ) || 0
    );

  const funding =
    Math.abs(
      Number(
        row?.funding
      ) || 0
    );

  const volumeScore =
    Math.min(
      1,
      Math.log10(
        1 + volume
      ) / 9
    );

  const oiScore =
    Math.min(
      1,
      Math.log10(
        1 + oiNotional
      ) / 10
    );

  const liquidityScore =
    Math.min(
      1,
      liquidity / 10
    );

  const turnover =
    oiNotional > 0
      ? volume /
        oiNotional
      : 0;

  const activityScore =
    Math.min(
      1,
      Math.log10(
        1 +
        turnover * 10
      ) / 1.5
    );

  const fundingScore =
    Math.min(
      1,
      funding /
        0.00015
    );

  return (
    liquidityScore *
      0.42 +
    volumeScore *
      0.22 +
    oiScore *
      0.16 +
    activityScore *
      0.15 +
    fundingScore *
      0.05
  );
}

function screenerFinalScore(
  evaluated,
  stage1Score
) {
  const opportunity =
    Number(
      evaluated
        ?.opportunity
    ) || 0;

  const confidence =
    (
      Number(
        evaluated
          ?.confidence
      ) || 0
    ) / 100;

  const execution =
    Number(
      evaluated
        ?.executionQuality
        ?.score
    ) || 0;

  const magnitude =
    Math.min(
      1,
      Math.abs(
        Number(
          evaluated
            ?.compositeScore
        ) || 0
      ) / 1.25
    );

  return (
    opportunity *
      0.38 +
    confidence *
      0.24 +
    execution *
      0.16 +
    magnitude *
      0.14 +
    stage1Score *
      0.08
  );
}

function normalizeDeepLimit(
  requestedLimit
) {
  if (
    requestedLimit == null ||
    String(requestedLimit).trim() === ""
  ) {
    return DEFAULT_DEEP_LIMIT;
  }

  const parsed = Number(
    requestedLimit
  );

  if (!Number.isFinite(parsed)) {
    return DEFAULT_DEEP_LIMIT;
  }

  return Math.max(
    5,
    Math.min(
      MAX_DEEP_LIMIT,
      Math.floor(parsed)
    )
  );
}

async function runUniverseScreener(
  requestedLimit
) {
  const limit =
    normalizeDeepLimit(
      requestedLimit
    );

  const universe =
    await getUniverseRanking();

  const stage1 =
    (
      universe
        ?.ranking ??
      []
    )
      .map(
        (row) => ({
          ...row,

          stage1Score:
            screenerStage1Score(
              row
            ),
        })
      )
      .sort(
        (a, b) =>
          b.stage1Score -
          a.stage1Score
      );

  const bestByAsset =
  new Map();

for (const row of stage1) {
  const rawCoin =
    String(
      row?.coin ?? ""
    );

  const asset =
    rawCoin.includes(":")
      ? rawCoin.split(":").pop()
      : rawCoin;

  const key =
    asset.toUpperCase();

  const current =
    bestByAsset.get(key);

  if (
    !current ||
    row.stage1Score >
      current.stage1Score
  ) {
    bestByAsset.set(
      key,
      row
    );
  }
}

const dedupedStage1 =
  Array.from(
    bestByAsset.values()
  ).sort(
    (a, b) =>
      b.stage1Score -
      a.stage1Score
  );

const shortlist =
  dedupedStage1.slice(
    0,
    limit
  );

  const persistenceScoresPromise =
    getPersistenceScoreMap(
      shortlist.map(
        (row) => row.coin
      )
    );

  const deepRaw =
    await mapLimit(
      shortlist,
      DEEP_CONCURRENCY,
      async (row) => {
        try {
          const intel =
            await getIntel(
              row.coin
            );

          const evaluated =
  evaluate(
    intel
  );

const persistenceScores =
  await persistenceScoresPromise;

const persistenceScore =
  persistenceScores.get(
    row.coin
  ) ??
  persistenceScores.get(
    baseName(row.coin)
      .toUpperCase()
  ) ??
  0.5;

return {
            ok: true,

            result: {
              ...evaluated,

              stage1Score:
                row
                  .stage1Score,

              screenerScore:
  screenerFinalScore(
    evaluated,
    row.stage1Score
  ) *
    0.90 +
  persistenceScore *
    0.10,

persistenceScore,

              universeData: {
                dex:
                  row.dex,

                native:
                  row.native,

                dayNtlVlm:
                  row
                    .dayNtlVlm,

                oiNotional:
                  row
                    .oiNotional,

                funding:
                  row
                    .funding,

                maxLeverage:
                  row
                    .maxLeverage,
              },
            },
          };
        } catch (e) {
          return {
            ok: false,

            coin:
              row.coin,

            error:
              String(e),
          };
        }
      }
    );

  const deep =
    deepRaw
      .filter(
        (x) =>
          x?.ok &&
          x?.result
      )
      .map(
        (x) =>
          x.result
      )
      .sort(
        (a, b) =>
          b.screenerScore -
          a.screenerScore
      );

  const actionable =
    deep.filter(
      (x) =>
        (
          x.bias ===
            "LONG" ||
          x.bias ===
            "SHORT"
        ) &&
        x.confidence >=
          60 &&
        (
          x
            ?.executionQuality
            ?.score ??
          0
        ) >= 0.7
    );

  const candidates =
    (
      actionable.length
        ? actionable
        : deep.filter(
            (x) =>
              x.bias !==
              "NEUTRAL"
          )
    ).slice(
      0,
      3
    );

  // Keep the legacy `candidates` array as the strict swing-compatible
  // selection. Day-trade consumers must use this separately gated list so
  // a strong swing score cannot bypass the 5/7 short-term evidence gate.
  const daytradeCandidates =
    deep
      .filter(
        isDaytradeTrade
      )
      .slice(
        0,
        3
      );

  // Keep the strict actionable gate unchanged, but expose near-miss
  // setups so downstream day-trade guidance can say what is missing
  // instead of collapsing every non-actionable scan into NO_EDGE.
  const candidateCoins =
    new Set(
      candidates.map(
        (x) => x.coin
      )
    );
  const daytradeCandidateCoins =
    new Set(
      daytradeCandidates.map(
        (x) => x.coin
      )
    );

  const conditionalCandidates =
    deep
      .filter(
        (x) => {
          if (
            !x?.coin ||
            candidateCoins.has(
              x.coin
            ) ||
            daytradeCandidateCoins.has(
              x.coin
            )
          ) {
            return false;
          }

          const execution =
            Number(
              x
                ?.executionQuality
                ?.score
            ) || 0;

          const confidence =
            Number(
              x?.confidence
            ) || 0;

          const magnitude =
            Math.abs(
              Number(
                x?.compositeScore
              ) || 0
            );

          return (
            execution >= 0.7 &&
            confidence >= 45 &&
            magnitude >= 0.4
          );
        }
      )
      .slice(
        0,
        3
      )
      .map(
        (x) => {
          const upgradeConditions = [];

          if (
            Number(
              x?.confidence
            ) < 60
          ) {
            upgradeConditions.push(
              "confidence>=60"
            );
          }

          if (
            (
              x
                ?.executionQuality
                ?.score ?? 0
            ) < 0.7
          ) {
            upgradeConditions.push(
              "executionQuality>=0.70"
            );
          }

          if (
            x?.bias ===
            "NEUTRAL"
          ) {
            upgradeConditions.push(
              "directional_bias_confirmed"
            );
          }

          if (
            x?.components?.quality != null &&
            Number(
              x.components.quality
            ) < 0.7
          ) {
            upgradeConditions.push(
              "dataQuality>=0.70"
            );
          }

          const shortTerm =
            x?.shortTerm ?? null;

          return {
            ...x,
            grade:
              shortTerm?.daytradeGrade ===
              "A"
                ? "A"
                : "WATCH",
            timeHorizon:
              "DAYTRADE",
            daytradeGrade:
              shortTerm?.daytradeGrade ??
              "WATCH",
            daytradeChecksPassed:
              shortTerm
                ?.daytradeChecksPassed ??
              null,
            daytradeChecksTotal:
              shortTerm
                ?.daytradeChecksTotal ??
              null,
            missingChecks:
              shortTerm
                ?.missingChecks ??
              [],
            upgradeConditions:
              [
                ...new Set([
                  ...upgradeConditions,
                  ...(
                    shortTerm
                      ?.upgradeConditions ??
                    []
                  ),
                ]),
              ],
          };
        }
      );

  return {
    ok: true,

    generatedAt:
      Date.now(),
    watchlist:
      shortlist.map(
        (x) => x.coin
      ),
    watchlistDetails:
  shortlist.map(
    (x, index) => ({
      coin:
        x.coin,

      rank:
        index + 1,

      stage1Score:
        x.stage1Score,

      dex:
        x.dex ?? null,

      dayNtlVlm:
        x.dayNtlVlm ?? null,

      oiNotional:
        x.oiNotional ?? null,
    })
  ),
    methodology: {
      universeCompared:
        stage1.length,

      uniqueAssets:
  dedupedStage1.length,
      
      deepChecked:
        shortlist.length,

      deepConcurrency:
        DEEP_CONCURRENCY,

      maxCandidates:
        3,
    },

    universe: {
      total:
        universe
          ?.counts
          ?.total ??
        stage1.length,

      native:
        universe
          ?.counts
          ?.native ??
        null,

      dexesChecked:
        universe
          ?.counts
          ?.dexesChecked ??
        null,

      dexesFailed:
        universe
          ?.counts
          ?.dexesFailed ??
        null,
    },

    candidates,

    daytradeCandidates,

    conditionalCandidates,

    nearCandidates:
      conditionalCandidates,

    top10:
      deep.slice(
        0,
        10
      ),

    stage1Top10:
      stage1
        .slice(
          0,
          10
        )
        .map(
          (x) => ({
            coin:
              x.coin,

            stage1Score:
              x.stage1Score,

            liquidityScore:
              x
                .liquidityScore,

            dayNtlVlm:
              x.dayNtlVlm,

            oiNotional:
              x.oiNotional,

            funding:
              x.funding,
          })
        ),

    errors:
      deepRaw
        .filter(
          (x) =>
            !x?.ok
        )
        .map(
          (x) => ({
            coin:
              x.coin,

            error:
              x.error,
          })
        ),
  };
}
function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function abs(v) {
  const x = n(v);
  return x == null ? null : Math.abs(x);
}

async function getIntel(coin) {
  return getCachedValue(
    `intel:${coin}`,
    async () => {
      const result =
        await fetchTextWithRateLimit(
          `${BASE}/api/intel?coin=${encodeURIComponent(
            coin
          )}`,
          {
            cache: "no-store",
          }
        );

      if (!result.ok) {
        throw new Error(
          `${coin} ${result.status}: ${result.text.slice(
            0,
            150
          )}`
        );
      }

      return JSON.parse(
        result.text
      );
    }
  );
}
async function getPersistence() {
  return getCachedValue(
    "persistence:all",
    async () => {
      const result =
        await fetchTextWithRateLimit(
          `${BASE}/api/persistence`,
          {
            cache: "no-store",
          }
        );

      if (!result.ok) {
        throw new Error(
          `persistence ${result.status}: ${result.text.slice(
            0,
            150
          )}`
        );
      }

      return JSON.parse(
        result.text
      );
    }
  );
}
function estimateVolatility(intel) {
  const vals = [
    abs(intel?.live?.momentum?.m5?.returnPct),
    abs(intel?.live?.momentum?.m15?.returnPct),
    abs(intel?.live?.momentum?.m60?.returnPct),

    abs(intel?.history?.windows?.m5?.pricePct),
    abs(intel?.history?.windows?.m15?.pricePct),
    abs(intel?.history?.windows?.m60?.pricePct),
  ].filter((x) => x != null);

  if (!vals.length) {
    return {
      observedPct: 0.3,
      baselinePct: 0.3,
      sourceCount: 0,
    };
  }

  vals.sort((a, b) => a - b);

  const mid = Math.floor(vals.length / 2);

  const median =
    vals.length % 2
      ? vals[mid]
      : (vals[mid - 1] + vals[mid]) / 2;

  return {
    observedPct: median,
    baselinePct: clamp(
      median * 1.5,
      0.08,
      1.5
    ),
    sourceCount: vals.length,
  };
}

function momentumScore(momentum, baseline) {
  const weights = {
    m5: 1,
    m15: 2,
    m60: 3,
  };

  let score = 0;
  let weight = 0;

  for (const k of ["m5", "m15", "m60"]) {
    const r = n(momentum?.[k]?.returnPct);

    if (r == null) continue;

    score +=
      clamp(
        r / baseline,
        -1.75,
        1.75
      ) * weights[k];

    weight += weights[k];
  }

  return weight
    ? score / weight
    : 0;
}

function historyScore(history, baseline) {
  const weights = {
    m5: 1,
    m15: 2,
    m60: 3,
  };

  let total = 0;
  let weight = 0;

  for (const k of ["m5", "m15", "m60"]) {
    const w = history?.windows?.[k];

    if (!w?.ready) continue;

    const price = n(w.pricePct);
    const oi = n(w.oiPct);
    const funding = n(w.fundingDelta);

    if (price == null) continue;

    let s = clamp(
      price / baseline,
      -1.5,
      1.5
    );

    if (oi != null && Math.abs(oi) >= 0.05) {
      if (price > 0 && oi > 0) {
        s += 0.5;
      }

      if (price < 0 && oi > 0) {
        s -= 0.5;
      }

      if (price > 0 && oi < 0) {
        s += 0.2;
      }

      if (price < 0 && oi < 0) {
        s -= 0.2;
      }
    }

    if (funding != null) {
      if (funding > 0.00002) {
        s -= 0.15;
      }

      if (funding < -0.00002) {
        s += 0.15;
      }
    }

    total +=
      clamp(s, -2, 2) *
      weights[k];

    weight += weights[k];
  }

  return weight
    ? total / weight
    : 0;
}

function bookScore(book) {
  const top5 =
    n(book?.top5?.imbalance) ?? 0;

  const top20 =
    n(book?.top20?.imbalance) ?? 0;

  return clamp(
    top5 * 1.25 +
      top20 * 0.75,
    -1,
    1
  );
}

function fundingScore(funding) {
  const f = n(funding);

  if (f == null) return 0;

  if (f >= 0.00015) return -0.75;
  if (f >= 0.00008) return -0.35;

  if (f <= -0.00015) return 0.75;
  if (f <= -0.00008) return 0.35;

  return 0;
}

function executionQuality(intel) {
  const mid =
    n(intel?.live?.price?.mid);

  const spreadBps =
    n(intel?.live?.price?.spreadBps) ?? 999;

  const oi =
    n(intel?.live?.context?.openInterest);

  const vol24 =
    n(intel?.live?.context?.dayNtlVlm);

  const top20Bid =
    n(intel?.live?.orderBook?.top20?.bidSize);

  const top20Ask =
    n(intel?.live?.orderBook?.top20?.askSize);

  const top20Total =
    (top20Bid ?? 0) +
    (top20Ask ?? 0);

  const oiNotional =
    mid != null && oi != null
      ? mid * oi
      : null;

  const bookNotional =
    mid != null
      ? mid * top20Total
      : null;

  let score = 1;
  const reasons = [];

  if (spreadBps > 3) {
    score -= 0.15;
    reasons.push("spread_elevated");
  }

  if (spreadBps > 6) {
    score -= 0.2;
    reasons.push("spread_wide");
  }

  if (vol24 != null) {
    if (vol24 < 5_000_000) {
      score -= 0.3;
      reasons.push("low_24h_volume");
    } else if (vol24 < 20_000_000) {
      score -= 0.15;
      reasons.push("moderate_24h_volume");
    }
  } else {
    score -= 0.15;
    reasons.push("volume_unknown");
  }

  if (oiNotional != null) {
    if (oiNotional < 3_000_000) {
      score -= 0.25;
      reasons.push("low_oi_notional");
    } else if (oiNotional < 10_000_000) {
      score -= 0.1;
      reasons.push("moderate_oi_notional");
    }
  } else {
    score -= 0.1;
    reasons.push("oi_unknown");
  }

  if (bookNotional != null) {
    if (bookNotional < 100_000) {
      score -= 0.25;
      reasons.push("thin_orderbook");
    } else if (bookNotional < 300_000) {
      score -= 0.1;
      reasons.push("moderate_orderbook");
    }
  } else {
    score -= 0.1;
    reasons.push("book_depth_unknown");
  }

  return {
    score: clamp(score, 0, 1),

    metrics: {
      spreadBps,
      vol24,
      oiNotional,
      bookNotional,
    },

    reasons,
  };
}

function dataQuality(intel) {
  let q = 1;

  const age =
    n(intel?.quality?.historyAgeMs);

  if (
    intel?.quality?.liveFresh !== true
  ) {
    q -= 0.4;
  }

  if (
    intel?.quality?.historyAvailable !== true
  ) {
    q -= 0.3;
  }

  if (
    intel?.quality?.full60mReady !== true
  ) {
    q -= 0.25;
  }

  if (
    age != null &&
    age > 7 * 60 * 1000
  ) {
    q -= 0.2;
  }

  return clamp(q, 0, 1);
}

function agreementScore(intel) {
  const signs = [];

  const add = (v) => {
    const x = n(v);

    if (
      x == null ||
      Math.abs(x) < 0.03
    ) {
      return;
    }

    signs.push(Math.sign(x));
  };

  add(
    intel?.live?.momentum?.m5?.returnPct
  );

  add(
    intel?.live?.momentum?.m15?.returnPct
  );

  add(
    intel?.live?.momentum?.m60?.returnPct
  );

  add(
    intel?.history?.windows?.m5?.pricePct
  );

  add(
    intel?.history?.windows?.m15?.pricePct
  );

  add(
    intel?.history?.windows?.m60?.pricePct
  );

  if (signs.length < 2) {
    return 0.5;
  }

  return (
    Math.abs(
      signs.reduce(
        (a, b) => a + b,
        0
      )
    ) / signs.length
  );
}

function structureConflict(
  history,
  momentum,
  book
) {
  const h = Math.sign(history);
  const m = Math.sign(momentum);
  const b = Math.sign(book);

  let conflicts = 0;

  if (
    Math.abs(history) > 0.25 &&
    Math.abs(momentum) > 0.25 &&
    h !== m
  ) {
    conflicts++;
  }

  if (
    Math.abs(momentum) > 0.35 &&
    Math.abs(book) > 0.6 &&
    m !== b
  ) {
    conflicts++;
  }

  if (
    Math.abs(history) > 0.35 &&
    Math.abs(book) > 0.7 &&
    h !== b
  ) {
    conflicts++;
  }

  return conflicts;
}

// Validate the analytical evidence again at consumption time: an 8s relay
// cache can straddle a candle boundary. READY alone must never certify it.
function confirmedEmaEvidence(intel, direction, now = Date.now()) {
  const analysis = intel?.live?.technicalAnalysis;
  const coin = intel?.live?.market?.bookCoin ?? intel?.coin;
  const intervals = { "4h": 14_400_000, "1h": 3_600_000, "15m": 900_000, "5m": 300_000 };
  const validHeader =
    analysis?.schemaVersion === 1 &&
    analysis?.closedCandlesOnly === true &&
    analysis?.warmupBars === 250 &&
    typeof coin === "string" && coin.length > 0 &&
    analysis?.coin === coin &&
    Number.isSafeInteger(analysis?.asOf) &&
    analysis.asOf >= 0 && analysis.asOf <= now;
  const frames = {};
  const directions = {};
  const positive = (value) => Number.isFinite(value) && value > 0;
  const percent = (value, reference) => ((value - reference) / reference) * 100;

  for (const [interval, duration] of Object.entries(intervals)) {
    const frame = analysis?.timeframes?.[interval];
    const expectedEnd = Math.floor(now / duration) * duration - 1;
    const valid = validHeader &&
      frame?.status === "READY" && frame?.confirmed === true &&
      frame?.reason === null && Array.isArray(frame?.reasons) && frame.reasons.length === 0 &&
      frame?.coin === coin && frame?.interval === interval &&
      frame?.asOf === analysis.asOf &&
      frame?.barCount === 250 && frame?.requiredBars === 250 &&
      frame?.lastCloseTime === expectedEnd &&
      frame?.expectedLastCloseTime === expectedEnd &&
      frame?.lastOpenTime === expectedEnd + 1 - duration &&
      Math.floor(analysis.asOf / duration) * duration - 1 === expectedEnd &&
      [frame?.lastOpen, frame?.lastClose, frame?.ema20, frame?.ema50,
        frame?.previousEma20, frame?.previousEma50].every(positive) &&
      [frame?.returnPct, frame?.slope20, frame?.slope50,
        frame?.slope20Pct, frame?.slope50Pct,
        frame?.deviation20Pct, frame?.deviation50Pct].every(Number.isFinite) &&
      frame.returnPct === percent(frame.lastClose, frame.lastOpen) &&
      frame.slope20 === frame.ema20 - frame.previousEma20 &&
      frame.slope50 === frame.ema50 - frame.previousEma50 &&
      frame.slope20Pct === percent(frame.ema20, frame.previousEma20) &&
      frame.slope50Pct === percent(frame.ema50, frame.previousEma50) &&
      frame.deviation20Pct === percent(frame.lastClose, frame.ema20) &&
      frame.deviation50Pct === percent(frame.lastClose, frame.ema50);

    frames[interval] = valid ? frame : null;
    // Derive direction from numeric evidence, never trust a ready/aligned label.
    directions[interval] = !valid ? null
      : frame.ema20 > frame.ema50 && frame.slope20 > 0 && frame.slope50 > 0 ? 1
        : frame.ema20 < frame.ema50 && frame.slope20 < 0 && frame.slope50 < 0 ? -1 : 0;
  }

  const confirmedM15M60 = frames["15m"] != null && frames["1h"] != null;
  const m15 = frames["15m"]?.returnPct;
  const m60 = frames["1h"]?.returnPct;
  // Keep the existing 0.03% threshold and observed direction; add native-bar
  // confirmation without replacing the legacy rolling-momentum strategy.
  const m15M60Direction = !confirmedM15M60 ? "UNKNOWN"
    : direction !== 0 && Math.abs(m15) >= 0.03 && Math.abs(m60) >= 0.03 &&
      Math.sign(m15) === direction && Math.sign(m60) === direction ? "PASS" : "FAIL";
  const h4 = directions["4h"];
  const h4NonAdverse = h4 == null || h4 === 0 || direction === 0 ? "UNKNOWN"
    : h4 === direction ? "PASS" : "FAIL";
  const confirmedTimeframes = analysis?.confirmedTimeframes === true &&
    Object.values(frames).every((frame) => frame != null);
  const allDirections = Object.values(directions);
  const emaAlignment = !confirmedTimeframes ? "UNKNOWN"
    : allDirections.every((value) => value !== 0 && value === allDirections[0]) ? "ALIGNED"
      : allDirections.some((value) => value === 1) && allDirections.some((value) => value === -1)
        ? "CONFLICT" : "NEUTRAL";

  return {
    confirmedTimeframes,
    confirmedM15M60,
    m15M60Direction,
    h4NonAdverse,
    emaAlignment,
    frameStatus: Object.fromEntries(Object.entries(frames).map(([key, value]) => [key, value ? "READY" : "UNKNOWN"])),
    checkedAt: now,
  };
}

// BEGIN SETUP SHADOW ANALYTICS
// Display-only observations. No report field, query parameter, or environment
// variable can promote these proposed thresholds into the seven trading gates.
function confirmedSetupEvidence(intel, direction, emaEvidence, now = Date.now()) {
  const report = intel?.live?.setupAnalysis;
  const analysis = intel?.live?.technicalAnalysis;
  const coin = intel?.live?.market?.bookCoin ?? intel?.coin;
  const intervals = { "4h": 14_400_000, "1h": 3_600_000, "15m": 900_000, "5m": 300_000 };
  const headerValid =
    report?.schemaVersion === 1 && report?.policyVersion === "setup-shadow-v1" &&
    report?.analysisOnly === true && report?.thresholdsApproved === false &&
    report?.appliedToTrading === false && report?.closedCandlesOnly === true &&
    report?.policy?.version === report.policyVersion && report?.policy?.approved === false &&
    typeof coin === "string" && coin.length > 0 && report?.coin === coin &&
    Number.isSafeInteger(report?.asOf) && report.asOf >= 0 && report.asOf <= now &&
    report.asOf === analysis?.asOf;
  const frameStatus = Object.fromEntries(Object.entries(intervals).map(([interval, duration]) => {
    const frame = report?.source?.timeframes?.[interval];
    const expectedEnd = Math.floor(now / duration) * duration - 1;
    const valid = headerValid && emaEvidence?.frameStatus?.[interval] === "READY" &&
      frame?.status === "READY" && frame?.barCount === 250 &&
      frame?.lastCloseTime === expectedEnd &&
      Math.floor(report.asOf / duration) * duration - 1 === expectedEnd;
    return [interval, valid ? "READY" : "UNKNOWN"];
  }));
  const directionName = direction === 1 ? "LONG" : direction === -1 ? "SHORT" : "NEUTRAL";
  const proposed = report?.byDirection?.[directionName];
  const unknown = (reason) => ({ status: "UNKNOWN", reason, reasons: [reason], metrics: null, event: null });
  const positive = value => Number.isFinite(value) && value > 0;
  const time = value => Number.isSafeInteger(value) && value >= 0;
  const expectedEnd = interval => Math.floor(now / intervals[interval]) * intervals[interval] - 1;
  const validShape = shape => shape?.confirmed === true && shape?.directionalBody === true &&
    Number.isFinite(shape.closeLocation) && shape.closeLocation >= 0.65 && shape.closeLocation <= 1;
  const validPricePass = value => {
    const event = value.event;
    const metrics = value.metrics;
    if (!event || event.interval !== "15m" || event.direction !== directionName ||
        ![event.level, event.atr, event.band, event.referenceEma].every(positive) ||
        ![20, 50].includes(event.emaPeriod) ||
        ![event.referenceCloseTime, event.touchOpenTime, event.touchCloseTime,
          event.confirmationOpenTime, event.confirmationCloseTime].every(time) ||
        event.touchOpenTime % intervals["15m"] !== 0 ||
        event.touchCloseTime !== event.touchOpenTime + intervals["15m"] - 1 ||
        event.touchCloseTime >= event.confirmationOpenTime ||
        event.confirmationCloseTime !== expectedEnd("15m") ||
        event.confirmationOpenTime !== event.confirmationCloseTime + 1 - intervals["15m"] ||
        event.referenceCloseTime !== Math.floor(event.touchOpenTime / intervals["4h"]) * intervals["4h"] - 1 ||
        event.referenceWarmupBars !== 250 - (expectedEnd("4h") - event.referenceCloseTime) / intervals["4h"] ||
        event.referenceWarmupBars < 200 || event.referenceWarmupBars > 250 ||
        event.band !== event.atr * 0.25 ||
        event.confirmationOpenTime - event.touchOpenTime > 4 * intervals["15m"] ||
        !positive(metrics?.confirmationClose) || !validShape(metrics?.confirmationShape) ||
        !Number.isFinite(metrics?.confirmationDistanceAtr) ||
        metrics.confirmationDistanceAtr <= 0.25 || metrics.confirmationDistanceAtr > 1 ||
        metrics.confirmationDistanceAtr !== direction * (metrics.confirmationClose - event.level) / event.atr) return false;
    if (!positive(metrics.m5LastClose) || metrics.m5LastCloseTime !== expectedEnd("5m") ||
        !Number.isFinite(metrics.m5ConfirmationDistanceAtr) ||
        metrics.m5ConfirmationDistanceAtr !== direction * (metrics.m5LastClose - event.level) / event.atr ||
        (metrics.m5LastCloseTime > event.confirmationCloseTime &&
          (metrics.m5ConfirmationDistanceAtr < -0.25 || metrics.m5ConfirmationDistanceAtr > 1))) return false;
    const aligned = Object.keys(intervals).every(interval => {
      const frame = analysis.timeframes[interval];
      return Math.sign(frame.ema20 - frame.ema50) === direction &&
        Math.sign(frame.slope20) === direction && Math.sign(frame.slope50) === direction;
    });
    if (!aligned) return false;
    if (value.kind === "BREAKOUT_RETEST") {
      return [event.breakoutOpenTime, event.breakoutCloseTime, event.rangeStartTime, event.rangeEndTime].every(time) &&
        event.breakoutOpenTime % intervals["15m"] === 0 &&
        event.breakoutCloseTime === event.breakoutOpenTime + intervals["15m"] - 1 &&
        event.breakoutCloseTime < event.touchOpenTime &&
        event.confirmationOpenTime - event.breakoutOpenTime <= 8 * intervals["15m"] &&
        Math.abs(event.referenceEma - event.level) <= event.band &&
        event.rangeStartTime === event.breakoutOpenTime - 20 * intervals["15m"] &&
        event.rangeEndTime === event.breakoutOpenTime - 1;
    }
    return value.kind === (direction === 1 ? "EMA_PULLBACK" : "EMA_RALLY") && event.level === event.referenceEma;
  };
  const validVolumePass = value => ["15m", "5m"].every(interval => {
    const key = interval === "15m" ? "m15" : "m5";
    const summary = value.metrics?.[key];
    return summary?.status === "READY" && summary?.lastCloseTime === expectedEnd(interval) &&
      [summary.baselineMean, summary.baselineMedian].every(positive) &&
      Number.isFinite(summary.lastVolume) && summary.lastVolume >= 0 &&
      summary.baselineBars === 20 && Number.isInteger(summary.positiveBaselineBars) &&
      summary.positiveBaselineBars >= 16 && summary.positiveBaselineBars <= 20 &&
      [summary.meanRatio, summary.medianRatio].every(Number.isFinite) &&
      summary.meanRatio === summary.lastVolume / summary.baselineMean &&
      summary.medianRatio === summary.lastVolume / summary.baselineMedian &&
      summary.meanRatio >= (interval === "15m" ? 1.5 : 1.2) &&
      summary.medianRatio >= (interval === "15m" ? 1.5 : 1.2) &&
      validShape(value.metrics?.[`${key}Shape`]);
  });
  const observe = (name, requiredFrames) => {
    if (!headerValid) return unknown(report == null ? "setup_analysis_unavailable" : "invalid_setup_analysis");
    if (directionName === "NEUTRAL") return unknown("observed_direction_unavailable");
    if (requiredFrames.some(interval => frameStatus[interval] !== "READY")) {
      return unknown("source_candles_stale_or_unavailable");
    }
    const value = proposed?.[name];
    if (!value || !["PASS", "FAIL", "UNKNOWN"].includes(value.status) ||
        !Array.isArray(value.reasons) || !value.reasons.every(reason => typeof reason === "string")) {
      return unknown("invalid_setup_result");
    }
    if (value.status === "PASS" && !(name === "pullbackOrRetest" ? validPricePass(value) : validVolumePass(value))) {
      return unknown("invalid_setup_result");
    }
    // Copy descriptive fields only; never propagate an upstream approval flag.
    return {
      status: value.status,
      reason: typeof value.reason === "string" ? value.reason : null,
      reasons: value.reasons,
      kind: value.kind ?? null,
      event: value.event ?? null,
      metrics: value.metrics ?? null,
    };
  };
  return {
    schemaVersion: 1,
    policyVersion: "setup-shadow-v1",
    analysisOnly: true,
    thresholdsApproved: false,
    appliedToTrading: false,
    tradingGateStatus: "UNKNOWN",
    approvalReason: "thresholds_not_approved",
    direction: directionName,
    sourceAsOf: headerValid ? report.asOf : null,
    checkedAt: now,
    frameStatus,
    pullbackOrRetest: observe("pullbackOrRetest", Object.keys(intervals)),
    volumeExpansion: observe("volumeExpansion", ["15m", "5m"]),
  };
}
// END SETUP SHADOW ANALYTICS
function shortTermAssessment(intel, execution, quality) {
  const checks = [];
  const missingChecks = [];
  // Do not let Number(null/"") turn absent short-term evidence into zero.
  // Keep the legacy swing numeric conversion and scoring untouched.
  const number = (value) =>
    typeof value === "number" ? (Number.isFinite(value) ? value : null)
      : typeof value === "string" && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())
        ? n(value) : null;

  const m15 =
    number(intel?.live?.momentum?.m15?.returnPct);
  const m60 =
    number(intel?.live?.momentum?.m60?.returnPct);

  const direction =
    m15 != null &&
    m60 != null &&
    Math.abs(m15) >= 0.03 &&
    Math.abs(m60) >= 0.03 &&
    Math.sign(m15) === Math.sign(m60)
      ? Math.sign(m60)
      : 0;

  const emaEvidence = confirmedEmaEvidence(intel, direction);
  if (emaEvidence.m15M60Direction === "UNKNOWN") {
    missingChecks.push("m15_m60_direction");
  } else {
    checks.push({
      name: "m15_m60_direction",
      passed: emaEvidence.m15M60Direction === "PASS",
    });
  }

  const history60 =
    intel?.history?.windows?.m60;
  const history15 =
    intel?.history?.windows?.m15;
  const historyWindow =
    history60?.ready
      ? history60
      : (
          history15?.ready
            ? history15
            : null
        );

  if (
    !historyWindow ||
    number(historyWindow?.pricePct) == null ||
    number(historyWindow?.oiPct) == null ||
    direction === 0
  ) {
    missingChecks.push("price_oi_alignment");
  } else {
    const priceMove =
      number(historyWindow.pricePct);
    const oiMove =
      number(historyWindow.oiPct);

    checks.push({
      name: "price_oi_alignment",
      passed:
        direction !== 0 &&
        Math.sign(priceMove) === direction &&
        oiMove >= 0,
    });
  }

  const funding =
    number(intel?.live?.context?.funding);

  if (funding == null || direction === 0) {
    missingChecks.push("funding_not_overheated");
  } else {
    const overheatedLong =
      direction > 0 &&
      funding >= 0.00015;
    const overheatedShort =
      direction < 0 &&
      funding <= -0.00015;

    checks.push({
      name: "funding_not_overheated",
      passed:
        !overheatedLong &&
        !overheatedShort,
    });
  }

  const top5 =
    number(
      intel?.live?.orderBook
        ?.top5?.imbalance
    );
  const top20 =
    number(
      intel?.live?.orderBook
        ?.top20?.imbalance
    );

  if (
    top5 == null ||
    top20 == null ||
    direction === 0
  ) {
    missingChecks.push("orderbook_alignment");
  } else {
    checks.push({
      name: "orderbook_alignment",
      passed:
        direction !== 0 &&
        Math.sign(top5) === direction &&
        Math.sign(top20) === direction,
    });
  }

  // These need richer candle/volume and cross-market inputs than rank.js
  // currently owns. Keep them UNKNOWN instead of counting missing data
  // as a failed signal.
  missingChecks.push(
    "pullback_or_breakout_retest",
    "volume_expansion",
    "external_market_filter"
  );

  for (const check of checks) {
    check.status = check.passed ? "PASS" : "FAIL";
  }
  for (const name of missingChecks) {
    checks.push({ name, passed: null, status: "UNKNOWN" });
  }

  const passed =
    checks.filter(
      (x) => x.passed
    ).length;
  const total =
    checks.length;

  // Execution/data quality are separate gates, never extra signal groups.
  const evidenceComplete = missingChecks.length === 0;
  const confirmedTimeframes = emaEvidence.confirmedTimeframes;
  let grade = missingChecks.length ? "UNKNOWN" : "NO_EDGE";

  if (
    passed >= 5 &&
    execution?.score >= 0.7 &&
    quality >= 0.7 &&
    evidenceComplete &&
    confirmedTimeframes &&
    emaEvidence.h4NonAdverse === "PASS" &&
    direction !== 0
  ) {
    grade = "A";
  } else if (
    passed >= 3 &&
    direction !== 0
  ) {
    grade = "WATCH";
  }

  const upgradeConditions =
    checks
      .filter(
        (x) => !x.passed
      )
      .map(
        (x) => x.name
      );

  upgradeConditions.push(...missingChecks);
  if (!emaEvidence.confirmedM15M60) upgradeConditions.push("confirmed_m15_m60_required");
  if (!confirmedTimeframes) upgradeConditions.push("confirmed_h4_h1_m15_m5_required");
  if (emaEvidence.h4NonAdverse !== "PASS") upgradeConditions.push("h4_non_adverse_required");
  if (!(execution?.score >= 0.7)) upgradeConditions.push("execution_quality");
  if (!(quality >= 0.7)) upgradeConditions.push("data_quality");

  return {
    timeHorizon: "DAYTRADE",
    daytradeGrade: grade,
    direction:
      direction > 0
        ? "LONG"
        : (
            direction < 0
              ? "SHORT"
              : "NEUTRAL"
          ),
    daytradeChecksPassed: passed,
    daytradeChecksTotal: total,
    checks,
    emaEvidence,
    // BEGIN SETUP SHADOW ANALYTICS
    setupEvidence: confirmedSetupEvidence(intel, direction, emaEvidence),
    // END SETUP SHADOW ANALYTICS
    dataQuality: {
      status: quality < 0.7 ? "DEGRADED"
        : evidenceComplete && confirmedTimeframes && emaEvidence.h4NonAdverse !== "UNKNOWN"
          ? "NORMAL" : "INCOMPLETE",
      score: quality,
      confirmedTimeframes: confirmedTimeframes ? "PASS" : "UNKNOWN",
      h4NonAdverse: emaEvidence.h4NonAdverse,
    },
    missingChecks:
      [...new Set(missingChecks)],
    upgradeConditions:
      [...new Set(upgradeConditions)],
  };
}

function isDaytradeTrade(result) {
  const shortTerm =
    result?.shortTerm;

  return (
    shortTerm?.daytradeGrade === "A" &&
    shortTerm?.daytradeChecksPassed >= 5 &&
    shortTerm?.daytradeChecksTotal === 7 &&
    (
      result
        ?.executionQuality
        ?.score ?? 0
    ) >= 0.7 &&
    shortTerm?.dataQuality?.status === "NORMAL"
  );
}

function evaluate(intel) {
  const vol =
    estimateVolatility(intel);

  const momentum =
    momentumScore(
      intel?.live?.momentum,
      vol.baselinePct
    );

  const history =
    historyScore(
      intel?.history,
      vol.baselinePct
    );

  const book =
    bookScore(
      intel?.live?.orderBook
    );

  const funding =
    fundingScore(
      intel?.live?.context?.funding
    );

  const quality =
    dataQuality(intel);

  const execution =
    executionQuality(intel);

  const shortTerm =
    shortTermAssessment(
      intel,
      execution,
      quality
    );

  const agreement =
    agreementScore(intel);

  const conflicts =
    structureConflict(
      history,
      momentum,
      book
    );

  let composite =
    history * 0.40 +
    momentum * 0.35 +
    book * 0.15 +
    funding * 0.10;

  if (conflicts === 1) {
    composite *= 0.8;
  }

  if (conflicts >= 2) {
    composite *= 0.55;
  }

  composite *=
    0.75 +
    execution.score * 0.25;

  const moveStrength =
    clamp(
      Math.abs(composite) / 1.25,
      0,
      1
    );

  let confidence =
    quality *
    execution.score *
    (0.60 + agreement * 0.25) *
    (0.70 + moveStrength * 0.30) *
    100;

  if (conflicts === 1) {
    confidence *= 0.9;
  }

  if (conflicts >= 2) {
    confidence *= 0.7;
  }

  confidence =
    clamp(
      confidence,
      0,
      100
    );

  const threshold =
    clamp(
      0.68 +
        (1 - quality) * 0.30 +
        (1 - execution.score) * 0.25 +
        conflicts * 0.10,
      0.68,
      1.25
    );

  const full60mReady =
    intel?.quality?.full60mReady === true;

  let bias = "NEUTRAL";

  if (
    full60mReady &&
    composite >= threshold &&
    confidence >= 60
  ) {
    bias = "LONG";
  } else if (
    full60mReady &&
    composite <= -threshold &&
    confidence >= 60
  ) {
    bias = "SHORT";
  }

  const reasons = [];

  if (!full60mReady) {
    reasons.push("60m_history_not_ready");
  }

  if (quality < 0.7) {
    reasons.push("data_quality_low");
  }

  if (execution.score < 0.7) {
    reasons.push("execution_quality_low");
  }

  reasons.push(
    ...execution.reasons
  );

  if (agreement < 0.5) {
    reasons.push("timeframes_conflict");
  }

  if (conflicts >= 1) {
    reasons.push(
      "signal_structure_conflict"
    );
  }

  if (
    bias === "NEUTRAL" &&
    Math.abs(composite) < threshold
  ) {
    reasons.push("edge_too_small");
  }

  if (confidence < 60) {
    reasons.push("confidence_too_low");
  }

  const opportunity =
    Math.abs(composite) *
    (confidence / 100) *
    quality *
    execution.score;

  return {
    coin: intel.coin,
    bias,

    compositeScore:
      composite,

    confidence,
    opportunity,
    threshold,

    volatility: vol,

    executionQuality: execution,
    shortTerm,
    timeHorizon:
      shortTerm.timeHorizon,
    daytradeGrade:
      shortTerm.daytradeGrade,
    daytradeChecksPassed:
      shortTerm.daytradeChecksPassed,
    daytradeChecksTotal:
      shortTerm.daytradeChecksTotal,
    missingChecks:
      shortTerm.missingChecks,
    upgradeConditions:
      shortTerm.upgradeConditions,
marketSnapshot: {
  // BEGIN SETUP SHADOW ANALYTICS
  setupAnalysis: intel?.live?.setupAnalysis ?? null,
  // END SETUP SHADOW ANALYTICS
  technicalAnalysis: intel?.live?.technicalAnalysis ?? null,
  price: {
    bid:
      intel?.live?.price?.bid ?? null,

    ask:
      intel?.live?.price?.ask ?? null,

    mid:
      intel?.live?.price?.mid ?? null,

    spreadBps:
      intel?.live?.price?.spreadBps ?? null,
  },

  momentum: {
    m5:
      intel?.live?.momentum?.m5 ?? null,

    m15:
      intel?.live?.momentum?.m15 ?? null,

    m60:
      intel?.live?.momentum?.m60 ?? null,
  },
},
    components: {
      history,
      momentum,
      book,
      funding,
      agreement,
      quality,
      execution:
        execution.score,
      conflicts,
    },

    reasons:
      [...new Set(reasons)],
  };
}

// BEGIN BTC SPOT ANALYTICS
let btcSpotServicePromise;

async function getBtcSpotMarket() {
  if (!btcSpotServicePromise) {
    btcSpotServicePromise = Promise.all([
      import("../lib/spot-flow.js"),
      import("../lib/spot-transport.js"),
      import("../lib/bybit-spot.js"),
    ]).then(([flow, transport, bybit]) => flow.createSpotService({
      request: transport.createSpotTransport({
        schedule: scheduleApiRequest,
        timeoutMs: API_TIMEOUT_MS,
        maxRetries: MAX_429_RETRIES,
        retryBaseMs: RETRY_BASE_MS,
      }),
      readBybitHistory: bybit.readBybitSnapshot,
      budgetMs: process.env.BTC_SPOT_BUDGET_MS,
      maxPages: process.env.BTC_SPOT_MAX_PAGES,
    })).catch(error => {
      btcSpotServicePromise = null;
      throw error;
    });
  }
  return getCachedValue("btc-spot-v1", async () => {
    const service = await btcSpotServicePromise;
    return service.report();
  });
}
// END BTC SPOT ANALYTICS
export default async function handler(
  req,
  res
) {
  res.setHeader(
    "Cache-Control",
    "no-store"
  );
  const url = new URL(
    req.url,
    BASE
  );

  const mode =
    url.searchParams.get("mode");

// BEGIN BTC SPOT ANALYTICS
  if (mode === "spot") {
    try {
      const report = await getBtcSpotMarket();
// BEGIN BTC SPOT STRICT VERIFICATION
      if (url.searchParams.get("verify") === "strict") {
        // Independent checks reuse this exact cached observation. No new upstream requests.
        const { verifySpotReport, formatSpotVerificationJapanese } = await import("../lib/spot-verification.js");
        const verification = verifySpotReport(report, { nowMs: Date.now() });
        if (url.searchParams.get("format") === "ja") {
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          return res.status(200).send(formatSpotVerificationJapanese(verification));
        }
        return res.status(200).json(verification);
      }
// END BTC SPOT STRICT VERIFICATION
      return res.status(200).json({
        ...report,
        servedAtMs: Date.now(),
        cacheAgeMs: Math.max(0, Date.now() - report.generatedAtMs),
      });
    } catch {
      return res.status(500).json({
        ok: false,
        error: "SPOT_ANALYTICS_UNAVAILABLE",
        analysisOnly: true,
        appliedToTrading: false,
        generatedAtMs: Date.now(),
      });
    }
  }
// END BTC SPOT ANALYTICS
  if (mode === "universe") {
    try {
      const universe =
        await getUniverseRanking();

      return res
        .status(200)
        .json(universe);
    } catch (e) {
      return res
        .status(500)
        .json({
          ok: false,
          error:
            String(e),
          generatedAt:
            Date.now(),
        });
    }
  }
    if (mode === "screener") {
    try {
      const limit =
        url.searchParams.get(
          "limit"
        );

      const screener =
        await runUniverseScreener(
          limit
        );

      return res
        .status(200)
        .json(
          screener
        );
    } catch (e) {
      return res
        .status(500)
        .json({
          ok: false,

          error:
            String(e),

          generatedAt:
            Date.now(),
        });
    }
  }
  try {
    const results =
      await Promise.allSettled(
        COINS.map(
          getIntel
        )
      );

    const evaluated = [];
    const errors = [];

    results.forEach(
      (result, i) => {
        if (
          result.status ===
          "fulfilled"
        ) {
          evaluated.push(
            evaluate(
              result.value
            )
          );
        } else {
          errors.push({
            coin: COINS[i],
            error: String(
              result.reason
            ),
          });
        }
      }
    );

    evaluated.sort(
      (a, b) =>
        b.opportunity -
        a.opportunity
    );

    const persistence =
  await getPersistence();

const persistentMap =
  new Map(
    (
      persistence
        ?.persistentSignals ?? []
    ).map(
      (x) => [
        x.coin,
        x.bias,
      ]
    )
  );

const actionable =
  evaluated.filter(
    (x) =>
      (
        x.bias === "LONG" ||
        x.bias === "SHORT"
      ) &&
      persistentMap.get(
        x.coin
      ) === x.bias
  );

    return res
      .status(200)
      .json({
        ok: true,
        generatedAt:
          Date.now(),

        best:
          evaluated[0] ?? null,

        bestActionable:
          actionable[0] ?? null,

        tradeAllowed:
          actionable.length > 0,persistenceReady:
  persistence
    ?.persistenceReady === true,

persistence,

        ranking:
          evaluated.map(
            (x, index) => ({
              rank:
                index + 1,
              ...x,
            })
          ),

        errors,
      });
  } catch (e) {
    return res
      .status(500)
      .json({
        ok: false,
        error: String(e),
      });
  }
}
