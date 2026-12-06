#!/usr/bin/env node
// Independent, read-only verification of ONE API response or a captured JSON file.
// No exchange fan-out, retry loop, WebSocket, storage write, order, or notification.
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifySpotReport, formatSpotVerificationJapanese } from '../lib/spot-verification.js';

const DEFAULT_URL = 'https://hyperliquid-live-relay.vercel.app/api/rank?mode=spot';
const MAX_BYTES = 2 * 1024 * 1024;
const HELP = `BTC現物・独立した厳格検証（読み取り専用）

node scripts/verify-btc-spot.mjs [--url URL] [--json]
node scripts/verify-btc-spot.mjs --file response.json [--now-ms 時刻] [--json]

既定: 本番の mode=spot へ1回だけGET（再試行なし、30秒上限）。
--file: 保存したJSONを検証。ネットワーク通信なし。
--now-ms: 保存ファイルを、その取得時点のミリ秒時刻で再検証。
          過去の再現用であり、現在の鮮度を証明しません。
--json: 機械で読める検証結果。省略時は日本語。

終了コード: 0=全5社×15分/1時間・CVD・鮮度・Bybit証拠を確認
            2=UNKNOWN（部分取得・欠損・古いデータ・接続不可）
            1=FAIL（矛盾・不正な入力・実行エラー）
`;

function fail(code) { return Object.assign(new Error(code), { code }); }

function parseArgs(argv) {
  const out = { json: false, help: false, file: null, url: DEFAULT_URL, nowMs: null };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!['--json', '--help', '--file', '--url', '--now-ms'].includes(flag) || seen.has(flag)) throw fail('INVALID_ARGUMENT');
    seen.add(flag);
    if (flag === '--json' || flag === '--help') { out[flag.slice(2)] = true; continue; }
    const value = argv[++i];
    if (typeof value !== 'string' || !value || value.startsWith('--')) throw fail('MISSING_ARGUMENT_VALUE');
    if (flag === '--now-ms') {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 8.64e15) throw fail('INVALID_REPLAY_TIME');
      out.nowMs = Number(value);
    } else out[flag.slice(2)] = value;
  }
  if (out.file && seen.has('--url')) throw fail('CONFLICTING_INPUT_SOURCES');
  if (out.nowMs !== null && !out.file) throw fail('REPLAY_TIME_REQUIRES_FILE');
  let url;
  try { url = new URL(out.url); } catch { throw fail('INVALID_URL'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.hash) throw fail('INVALID_URL');
  return out;
}

function unavailable(code, nowMs, source, status = 'UNKNOWN') {
  return {
    schemaVersion: 1, kind: 'btc_spot_strict_verification', status,
    exitCode: status === 'UNKNOWN' ? 2 : 1, verifiedAtMs: nowMs,
    reportGeneratedAtMs: null, asOfMs: null,
    summary: { completeWindows: 0, totalWindows: 10, completeExchanges: 0, totalExchanges: 5 },
    checks: [{ code, status, path: 'input' }], exchanges: [],
    bybitCollector: { status: 'UNKNOWN', reasonCodes: [code] },
    source,
    limitations: ['API応答を検証できないため、5社の完全取得とCVDはUNKNOWNです。'],
  };
}

async function fetchReport(url, fetchImpl, now) {
  const parsed = new URL(url);
  const source = { kind: 'http', origin: parsed.origin, pathname: parsed.pathname,
    requestStartedAtMs: now(), receivedAtMs: null, httpStatus: null, requests: 1 };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    // Do not follow a redirect into a sign-in page or another host.
    const response = await fetchImpl(url, { method: 'GET', redirect: 'error', signal: controller.signal,
      headers: { Accept: 'application/json' } });
    source.httpStatus = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      return { error: 'HTTP_ERROR', source };
    }
    const reader = response.body?.getReader();
    if (!reader) return { error: 'EMPTY_HTTP_BODY', source };
    const chunks = [];
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) { await reader.cancel(); return { error: 'RESPONSE_TOO_LARGE', source }; }
      chunks.push(Buffer.from(value));
    }
    source.receivedAtMs = now();
    let report;
    try { report = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')); }
    catch { return { error: 'INVALID_JSON', source }; }
    return { report, source };
  } catch {
    return { error: controller.signal.aborted ? 'TIMEOUT' : 'FETCH_FAILED', source };
  } finally {
    clearTimeout(timer);
    source.receivedAtMs ??= now();
  }
}

export async function runVerificationCli(argv = process.argv.slice(2), {
  fetchImpl = globalThis.fetch, now = Date.now, stdout = (value) => process.stdout.write(value),
} = {}) {
  let options;
  let result;
  try {
    options = parseArgs(argv);
    if (options.help) { stdout(HELP); return 0; }
    if (options.file) {
      const info = await stat(options.file);
      if (!info.isFile() || info.size > MAX_BYTES) throw fail('INVALID_INPUT_FILE');
      const contents = await readFile(options.file, 'utf8');
      if (Buffer.byteLength(contents) > MAX_BYTES) throw fail('INVALID_INPUT_FILE');
      let report;
      try { report = JSON.parse(contents); } catch { throw fail('INVALID_JSON'); }
      result = verifySpotReport(report, { nowMs: options.nowMs ?? now() });
      result.source = { kind: 'captured_file', freshnessBasis: options.nowMs === null ? 'verification_clock' : 'historical_replay',
        replayAtMs: options.nowMs, currentFreshnessProven: false };
    } else {
      const fetched = await fetchReport(options.url, fetchImpl, now);
      result = fetched.error ? unavailable(fetched.error, now(), fetched.source)
        : { ...verifySpotReport(fetched.report, { nowMs: now() }), source: fetched.source };
    }
  } catch (error) {
    const knownCodes = new Set(['INVALID_ARGUMENT', 'MISSING_ARGUMENT_VALUE', 'INVALID_REPLAY_TIME',
      'CONFLICTING_INPUT_SOURCES', 'REPLAY_TIME_REQUIRES_FILE', 'INVALID_URL', 'INVALID_INPUT_FILE', 'INVALID_JSON']);
    const code = knownCodes.has(error?.code) ? error.code : ['ENOENT', 'EACCES', 'EISDIR'].includes(error?.code)
      ? 'INPUT_FILE_UNREADABLE' : 'VERIFICATION_EXECUTION_FAILED';
    result = unavailable(code, now(), { kind: 'input_error' }, 'FAIL');
  }
  const json = options?.json ?? argv.includes('--json');
  const replayNote = result.source?.freshnessBasis === 'historical_replay'
    ? '【保存データの再検証】指定した過去時点での判定です。現在の鮮度を証明しません。\n\n' : '';
  stdout(json ? `${JSON.stringify(result, null, 2)}\n` : `${replayNote}${formatSpotVerificationJapanese(result)}\n`);
  return result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await runVerificationCli();
}
