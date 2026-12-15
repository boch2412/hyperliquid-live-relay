#!/usr/bin/env node
// Standalone, read-only acquisition. Production request/caching paths are untouched.
import { mkdir, writeFile, readFile, stat } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { TIMEFRAMES, EMA_CANDLE_COUNT } from '../lib/ema-analysis.js';
import { createSpotTransport } from '../lib/spot-transport.js';

export const HISTORY_COINS = Object.freeze(['BTC', 'SUI', 'SOL', 'HYPE', 'NEAR']);
export const HISTORY_ENDPOINT = 'https://api.hyperliquid.xyz/info';
export const HISTORY_LIMIT = 5000;
const DAY = 86_400_000;
const INFO_DOC = 'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint#candle-snapshot';
const LIMIT_DOC = 'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits';
const sleep = ms => new Promise(done => setTimeout(done, ms));
const safeTime = value => Number.isSafeInteger(value) && value >= 0;
const numeric = value => typeof value === 'number' && Number.isFinite(value) ? value
  : typeof value === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()) &&
    Number.isFinite(Number(value)) ? Number(value) : null;

/** All boundaries are epoch ms; endTime is exclusive. No candle is synthesized. */
export function historyRequest(coin, interval, { startTime, endTime }) {
  if (!HISTORY_COINS.includes(coin) || !Object.hasOwn(TIMEFRAMES, interval)) throw new TypeError('INVALID_MARKET');
  if (!safeTime(startTime) || !safeTime(endTime) || startTime >= endTime) throw new TypeError('INVALID_RANGE');
  const duration = TIMEFRAMES[interval];
  const boundary = Math.floor(endTime / duration) * duration;
  const desiredStartTime = Math.floor(startTime / duration) * duration - EMA_CANDLE_COUNT * duration;
  if (desiredStartTime < 0) throw new TypeError('INSUFFICIENT_EPOCH_WARMUP');
  const requestStartTime = Math.max(desiredStartTime, boundary - HISTORY_LIMIT * duration);
  return {
    desiredStartTime,
    desiredBars: (boundary - desiredStartTime) / duration,
    requestedBars: (boundary - requestStartTime) / duration,
    clippedByDocumentedLimit: requestStartTime > desiredStartTime,
    body: { type: 'candleSnapshot', req: { coin, interval, startTime: requestStartTime, endTime: boundary - 1 } },
  };
}

export function inspectHistoryRows(raw, { coin, interval, startTime, endTime }) {
  if (!Array.isArray(raw)) throw new TypeError('INVALID_CANDLE_RESPONSE');
  const duration = TIMEFRAMES[interval];
  const rows = [];
  let malformedTimestamps = 0;
  let excludedOutsideRange = 0;
  let identityErrors = 0;
  let invalidCloseTimes = 0;
  let invalidOhlc = 0;
  let invalidVolume = 0;
  let conflictingDuplicates = 0;
  const identities = new Map();
  for (const row of raw) {
    if (!row || !safeTime(row.t)) {
      malformedTimestamps += 1;
      continue;
    }
    if (row.t < startTime || row.t >= endTime) {
      excludedOutsideRange += 1;
      continue;
    }
    if (!safeTime(row.T)) malformedTimestamps += 1;
    if (row.s !== coin || row.i !== interval) identityErrors += 1;
    if (row.t % duration !== 0 || row.T !== row.t + duration - 1) invalidCloseTimes += 1;
    const values = Object.fromEntries(['o', 'h', 'l', 'c', 'v'].map(key => [key, numeric(row[key])]));
    if ([values.o, values.h, values.l, values.c].some(value => value == null || value <= 0) ||
        values.h < Math.max(values.o, values.c, values.l) || values.l > Math.min(values.o, values.c, values.h)) invalidOhlc += 1;
    if (values.v == null || values.v < 0) invalidVolume += 1;
    const identity = JSON.stringify([row.T, row.s, row.i, values]);
    if (identities.has(row.t) && identities.get(row.t) !== identity) conflictingDuplicates += 1;
    identities.set(row.t, identity);
    // Retain in-range bad values and duplicate rows for strict replay validation.
    rows.push(row);
  }
  rows.sort((a, b) => a.t - b.t);
  const opens = new Set(rows.filter(row => row.s === coin && row.i === interval &&
    row.t % duration === 0 && row.T === row.t + duration - 1).map(row => row.t));
  const expectedBars = (endTime - startTime) / duration;
  const missingRanges = [];
  let missingStart = null;
  for (let t = startTime; t < endTime; t += duration) {
    if (!opens.has(t)) {
      if (missingStart == null) missingStart = t;
    } else if (missingStart != null) {
      missingRanges.push({ startTime: missingStart, endTime: t, bars: (t - missingStart) / duration });
      missingStart = null;
    }
  }
  if (missingStart != null) missingRanges.push({ startTime: missingStart, endTime,
    bars: (endTime - missingStart) / duration });
  return { rows, coverage: {
    returnedBars: raw.length, retainedBars: rows.length, uniqueIdentityBars: opens.size,
    expectedBars, missingBars: expectedBars - opens.size, missingRanges,
    firstOpenTime: rows[0]?.t ?? null, lastCloseTime: rows.at(-1)?.T ?? null,
    malformedTimestamps, excludedOutsideRange, identityErrors, invalidCloseTimes,
    invalidOhlc, invalidVolume, conflictingDuplicates,
    duplicateRows: rows.length - new Set(rows.map(row => row.t)).size,
  } };
}

// Reuse only a strictly validated, completed contiguous prefix of this request.
// A gap stops reuse; later cached rows cannot hide missing source evidence.
export function historyReusePrefix(dataset, coin, interval, plan, asOf) {
  if (dataset === undefined) return [];
  if (dataset?.schemaVersion !== 1 || dataset.source !== 'hyperliquid' ||
      dataset.marketType !== 'PERPETUAL' || dataset.endpoint !== HISTORY_ENDPOINT ||
      !safeTime(dataset.collectedAt) || dataset.collectedAt > asOf ||
      !safeTime(dataset.requested?.startTime) || !safeTime(dataset.requested?.endTime) ||
      dataset.requested.startTime >= dataset.requested.endTime ||
      dataset.requested.endTime > dataset.collectedAt) throw new TypeError('INVALID_REUSE_DATASET');
  const raw = dataset.coins?.[coin]?.candlesByInterval?.[interval];
  if (raw == null) return [];
  const req = plan.body.req;
  const duration = TIMEFRAMES[interval];
  const inspected = inspectHistoryRows(raw, { ...req, endTime: req.endTime + 1 });
  const c = inspected.coverage;
  if (c.malformedTimestamps || c.identityErrors || c.invalidCloseTimes || c.invalidOhlc ||
      c.invalidVolume || c.conflictingDuplicates || inspected.rows.some(row =>
        row.T >= dataset.collectedAt || row.T >= dataset.requested.endTime)) {
    throw new TypeError('INVALID_REUSE_CANDLES');
  }
  const byTime = new Map(inspected.rows.map(row => [row.t, row]));
  const prefix = [];
  for (let t = req.startTime; t <= req.endTime && byTime.has(t); t += duration) prefix.push(byTime.get(t));
  return prefix;
}

/**
 * One bounded snapshot per coin/interval. The documented last-5000 retention cap
 * cannot be bypassed with pagination. Rate-limiting/retries reuse production's
 * shared transport implementation: <=2 active, >=200ms starts, <=4 429 retries.
 * Additionally, collection is serial with >=6.5s between initial requests,
 * leaving headroom below 1200 weight/min for up-to-5000 candle responses.
 */
export async function collectSetupHistory(options = {}, dependencies = {}) {
  const now = dependencies.now ?? Date.now;
  const pause = dependencies.sleep ?? sleep;
  const endTime = options.endTime ?? Math.floor(now() / TIMEFRAMES['5m']) * TIMEFRAMES['5m'];
  const startTime = options.startTime ?? endTime - 90 * DAY;
  const coins = options.coins ?? HISTORY_COINS;
  if (!Array.isArray(coins) || !coins.length || new Set(coins).size !== coins.length ||
      coins.some(coin => !HISTORY_COINS.includes(coin))) throw new TypeError('INVALID_COINS');
  if (!safeTime(startTime) || !safeTime(endTime) || startTime >= endTime || endTime > now()) {
    throw new TypeError('INVALID_RANGE');
  }
  const request = dependencies.request ?? createSpotTransport({ timeoutMs: 20_000, maxRetries: 4 });
  const cadenceMs = Math.max(6500, options.cadenceMs ?? 6500);
  if (!Number.isFinite(cadenceMs)) throw new TypeError('INVALID_CADENCE');
  const startedAt = now();
  // Preflight every reused frame before any exchange request.
  const reuse = new Map();
  for (const coin of coins) for (const interval of Object.keys(TIMEFRAMES)) {
    const plan = historyRequest(coin, interval, { startTime, endTime });
    reuse.set(`${coin}/${interval}`, historyReusePrefix(options.reuseDataset, coin, interval, plan, startedAt));
  }
  const dataset = {
    schemaVersion: 1, source: 'hyperliquid', marketType: 'PERPETUAL', endpoint: HISTORY_ENDPOINT,
    collectedAt: startedAt, requested: { startTime, endTime },
    provenance: {
      nativeCandles: true, transformedPrices: false, syntheticCandles: false,
      documentedRetentionBars: HISTORY_LIMIT, retentionAppliesAtCollectionTime: true,
      sourceDocs: [INFO_DOC, LIMIT_DOC], warmupBars: EMA_CANDLE_COUNT,
      acquisitionPolicy: { maxConcurrent: 1, initialRequestSpacingMs: cadenceMs,
        transportMaxConcurrent: 2, transportMinimumStartIntervalMs: 200, max429Retries: 4,
        timeoutMs: 20_000, perSnapshotDeadlineMs: 90_000, maximumSnapshots: coins.length * 4 },
    },
    coins: {},
  };
  if (options.reuseDataset) dataset.provenance.reuse = {
    datasetSha256: createHash('sha256').update(JSON.stringify(options.reuseDataset)).digest('hex'),
    sourceCollectedAt: options.reuseDataset.collectedAt,
    policy: 'validated_contiguous_prefix_only',
  };
  let lastStart = null;
  for (const coin of coins) {
    const record = { candlesByInterval: {}, errors: [], coverage: {} };
    dataset.coins[coin] = record;
    for (const interval of Object.keys(TIMEFRAMES)) {
      const plan = historyRequest(coin, interval, { startTime, endTime });
      const req = plan.body.req;
      const cached = reuse.get(`${coin}/${interval}`);
      const fetchStartTime = req.startTime + cached.length * TIMEFRAMES[interval];
      const fetchRequired = fetchStartTime <= req.endTime;
      const fetchBody = { ...plan.body, req: { ...req, startTime: fetchStartTime } };
      record.candlesByInterval[interval] = [];
      const desired = { desiredStartTime: plan.desiredStartTime, desiredBars: plan.desiredBars,
        requestedStartTime: req.startTime, requestedEndTime: req.endTime + 1,
        requestedBars: plan.requestedBars, clippedByDocumentedLimit: plan.clippedByDocumentedLimit };
      if (fetchRequired && lastStart != null) {
        // A timer may resolve early: check the boundary again before handoff.
        let wait;
        while ((wait = lastStart + cadenceMs - now()) > 0) await pause(wait);
      }
      if (fetchRequired) lastStart = now();
      const snapshotStartedAtMs = fetchRequired ? lastStart : null;
      try {
        const response = fetchRequired ? await request(HISTORY_ENDPOINT, { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fetchBody),
          deadlineMs: now() + 90_000 }) : { data: [], requestedAtMs: null, receivedAtMs: null };
        const rawBytes = JSON.stringify(response.data);
        const sha256 = createHash('sha256').update(rawBytes).digest('hex');
        if (!Array.isArray(response.data)) throw new TypeError('INVALID_CANDLE_RESPONSE');
        const result = inspectHistoryRows([...cached, ...response.data], { ...req, endTime: req.endTime + 1 });
        record.candlesByInterval[interval] = result.rows;
        record.coverage[interval] = { ...desired, ...result.coverage, snapshotStartedAtMs,
          ...(options.reuseDataset ? { returnedBars: response.data.length, reusedBars: cached.length, fetchRequired,
            fetchStartTime: fetchRequired ? fetchStartTime : null } : {}),
          responseSha256: fetchRequired ? sha256 : null, requestedAtMs: response.requestedAtMs,
          receivedAtMs: response.receivedAtMs };
        if (result.coverage.missingBars) record.errors.push({ interval, code: 'MISSING_CANDLES',
          missingBars: result.coverage.missingBars });
        if (result.coverage.malformedTimestamps || result.coverage.identityErrors || result.coverage.invalidCloseTimes) {
          record.errors.push({ interval, code: 'INVALID_SOURCE_IDENTITY_OR_TIME' });
        }
        if (result.coverage.invalidOhlc || result.coverage.invalidVolume || result.coverage.conflictingDuplicates) {
          record.errors.push({ interval, code: 'INVALID_SOURCE_OHLCV_OR_DUPLICATE' });
        }
        if (plan.clippedByDocumentedLimit) record.errors.push({ interval, code: 'DOCUMENTED_RETENTION_LIMIT',
          unavailableStartTime: plan.desiredStartTime, unavailableEndTime: req.startTime });
        if (dependencies.onResponse) {
          try { await dependencies.onResponse({ coin, interval,
            request: fetchRequired ? fetchBody : null, ...record.coverage[interval], rawData: response.data }); }
          catch { throw Object.assign(new Error('RAW_PERSISTENCE_FAILED'), { code: 'RAW_PERSISTENCE_FAILED' }); }
        }
      } catch (error) {
        if (error?.code === 'RAW_PERSISTENCE_FAILED') throw error;
        const code = typeof error?.code === 'string' ? error.code
          : ['INVALID_CANDLE_RESPONSE'].includes(error?.message) ? error.message : 'ACQUISITION_FAILED';
        const detail = { interval, code, ...(Number.isInteger(error?.status) ? { httpStatus: error.status } : {}) };
        record.errors.push(detail);
        record.candlesByInterval[interval] = cached;
        record.coverage[interval] = { ...desired, snapshotStartedAtMs, retainedBars: cached.length,
          firstOpenTime: cached[0]?.t ?? null, lastCloseTime: cached.at(-1)?.T ?? null,
          ...(options.reuseDataset ? { reusedBars: cached.length, fetchRequired, fetchStartTime } : {}),
          status: 'UNKNOWN', failure: code };
      }
      if (dependencies.onProgress) await dependencies.onProgress({ coin, interval,
        ...record.coverage[interval], errors: record.errors.filter(error => error.interval === interval) });
    }
  }
  dataset.completedAt = now();
  dataset.status = Object.values(dataset.coins).every(record => !record.errors.length) ? 'COMPLETE' : 'PARTIAL';
  return dataset;
}

export function parseHistoryArgs(argv) {
  const result = { outputDirectory: resolve('setup-history') };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--help') { result.help = true; continue; }
    if (!['--start', '--end', '--out', '--coins', '--reuse'].includes(key) || index + 1 >= argv.length) {
      throw new TypeError(`INVALID_ARGUMENT: ${key}`);
    }
    const value = argv[++index];
    if (key === '--out') result.outputDirectory = resolve(value);
    if (key === '--reuse') result.reusePath = resolve(value);
    if (key === '--coins') result.coins = value.split(',');
    if (key === '--start' || key === '--end') {
      // Require a timezone; locale-dependent date parsing is not reproducible.
      const parts = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(?:\.(\d{3}))?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
      const parsed = Date.parse(value);
      if (!parts || !Number.isFinite(parsed)) throw new TypeError('INVALID_ISO_TIMESTAMP');
      // Date.parse normalizes impossible dates (e.g. Feb 30) and 24:00.
      // Round-trip in the supplied offset, not the host timezone, before any
      // output directory or exchange request can be created.
      const zone = parts[5];
      const offsetMinutes = zone === 'Z' ? 0 : (zone[0] === '+' ? 1 : -1) *
        (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6)));
      const wallTime = `${parts[1]}T${parts[2]}:${parts[3] ?? '00'}.${parts[4] ?? '000'}Z`;
      if (new Date(parsed + offsetMinutes * 60_000).toISOString() !== wallTime) {
        throw new TypeError('INVALID_ISO_TIMESTAMP');
      }
      result[key === '--start' ? 'startTime' : 'endTime'] = parsed;
    }
  }
  return result;
}

export async function runHistoryCli(argv = process.argv.slice(2)) {
  const options = parseHistoryArgs(argv);
  if (options.help) {
    console.log('Usage: node scripts/collect-setup-history.mjs [--start ISO] [--end ISO] [--out DIR] [--coins BTC,SUI,SOL,HYPE,NEAR] [--reuse dataset.json[.gz]]');
    return 0;
  }
  const output = options.outputDirectory;
  if (options.reusePath) {
    if ((await stat(options.reusePath)).size > 128 * 1024 * 1024) throw new TypeError('REUSE_INPUT_TOO_LARGE');
    const input = await readFile(options.reusePath);
    if (input.length > 128 * 1024 * 1024) throw new TypeError('REUSE_INPUT_TOO_LARGE');
    const bytes = input[0] === 0x1f && input[1] === 0x8b
      ? gunzipSync(input, { maxOutputLength: 256 * 1024 * 1024 }) : input;
    options.reuseDataset = JSON.parse(bytes.toString('utf8'));
  }
  await mkdir(join(output, 'raw'), { recursive: true });
  const dataset = await collectSetupHistory(options, {
    onResponse: async value => writeFile(join(output, 'raw', `${value.coin}-${value.interval}.json`),
      JSON.stringify(value, null, 2) + '\n', { flag: 'wx' }),
    onProgress: value => console.error(JSON.stringify({ coin: value.coin, interval: value.interval,
      retainedBars: value.retainedBars, firstOpenTime: value.firstOpenTime, lastCloseTime: value.lastCloseTime,
      errors: value.errors })),
  });
  const bytes = JSON.stringify(dataset) + '\n';
  await writeFile(join(output, 'dataset.json'), bytes, { flag: 'wx' });
  const summary = { status: dataset.status, source: dataset.source, marketType: dataset.marketType,
    collectedAt: dataset.collectedAt, completedAt: dataset.completedAt, requested: dataset.requested,
    datasetSha256: createHash('sha256').update(bytes).digest('hex'),
    coins: Object.fromEntries(Object.entries(dataset.coins).map(([coin, record]) =>
      [coin, { errors: record.errors, coverage: record.coverage }])), provenance: dataset.provenance };
  await writeFile(join(output, 'acquisition.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ status: dataset.status, dataset: join(output, 'dataset.json'),
    acquisition: join(output, 'acquisition.json'), sha256: summary.datasetSha256 }));
  return dataset.status === 'COMPLETE' ? 0 : 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runHistoryCli().then(code => { process.exitCode = code; }).catch(error => {
    console.error(error?.code ?? error?.message ?? 'ACQUISITION_FAILED');
    process.exitCode = 1;
  });
}
