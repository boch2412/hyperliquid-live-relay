#!/usr/bin/env node
// Offline completed-candle replay. Exchange requests and policy writes are absent.
import { readFile, open, mkdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSequentialResearch } from '../lib/setup-sequential-research.js';
import { renderSequentialResearchMarkdown } from '../lib/setup-sequential-report.js';

export function parseSequentialArgs(argv) {
  const options = { output: resolve('setup-sequential-research.json') };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--help') { options.help = true; continue; }
    if (!['--input', '--output', '--markdown'].includes(key) || seen.has(key) ||
        index + 1 >= argv.length || argv[index + 1].startsWith('--')) throw new TypeError(`INVALID_ARGUMENT: ${key}`);
    seen.add(key);
    options[key.slice(2)] = resolve(argv[++index]);
  }
  if (!options.help && !options.input) throw new TypeError('INPUT_REQUIRED');
  if ((options.input && (options.input === options.output || options.input === options.markdown)) ||
      (options.markdown && options.markdown === options.output)) throw new TypeError('OUTPUT_MUST_BE_DISTINCT');
  return options;
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function saveFiles(entries, inputIdentity) {
  const handles = [], identities = [inputIdentity];
  try {
    for (const [path, contents] of entries) {
      await mkdir(dirname(path), { recursive: true });
      const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o644);
      handles.push({ handle, contents });
      const identity = await handle.stat();
      if (identities.some(item => item.dev === identity.dev && item.ino === identity.ino)) throw new TypeError('OUTPUT_MUST_BE_DISTINCT');
      identities.push(identity);
    }
    for (const { handle, contents } of handles) {
      await handle.truncate(0);
      await handle.writeFile(contents);
    }
  } finally { await Promise.all(handles.map(({ handle }) => handle.close())); }
}

export async function runSequentialCli(argv = process.argv.slice(2), { log = console.log } = {}) {
  const options = parseSequentialArgs(argv);
  if (options.help) {
    log('Usage: node scripts/research-setup-sequential.mjs --input dataset.json[.gz] --output result.json [--markdown report.md]');
    return 0;
  }
  const handle = await open(options.input, 'r');
  let input, inputIdentity;
  try {
    inputIdentity = await handle.stat();
    if (inputIdentity.size > 128 * 1024 * 1024) throw new TypeError('INPUT_TOO_LARGE');
    input = await handle.readFile();
  } finally { await handle.close(); }
  if (input.length > 128 * 1024 * 1024) throw new TypeError('INPUT_TOO_LARGE');
  const gzip = input[0] === 0x1f && input[1] === 0x8b;
  const bytes = gzip ? gunzipSync(input, { maxOutputLength: 256 * 1024 * 1024 }) : input;
  const dataset = JSON.parse(bytes.toString('utf8'));
  const report = runSequentialResearch(dataset, { onProgress: progress => log(JSON.stringify({ progress })) });
  const sourcePaths = ['lib/setup-analysis.js', 'lib/ema-analysis.js', 'lib/setup-validation.js',
    'lib/setup-sequential-research.js', 'lib/setup-sequential-state.js', 'lib/setup-sequential-metrics.js',
    'lib/setup-sequential-report.js', 'scripts/research-setup-sequential.mjs'];
  report.reproducibility = {
    referenceBaselineCommit: 'aba37cb4e2dc2579a0e4fa97d7d0cc69b3567471',
    inputSha256: sha256(bytes), ...(gzip ? { archiveSha256: sha256(input) } : {}),
    sourceSha256: Object.fromEntries(await Promise.all(sourcePaths.map(async path =>
      [path, sha256(await readFile(new URL(`../${path}`, import.meta.url)))]))),
    nodeVersion: process.version, numericResultsDeterministic: true,
    noExchangeRequests: true,
    command: 'npm run setup:sequential -- --input data/setup-history-2026-12-06.json.gz --output docs/validation/setup-sequential-research-2026-12-09.json --markdown docs/setup-sequential-research-2026-12-09.md',
  };
  const entries = [[options.output, JSON.stringify(report, null, 2) + '\n']];
  if (options.markdown) entries.push([options.markdown, renderSequentialResearchMarkdown(report)]);
  await saveFiles(entries, inputIdentity);
  log(JSON.stringify({ executionStatus: report.executionStatus, status: report.status, output: options.output,
    inputSha256: report.reproducibility.inputSha256,
    observedOpportunities: report.training.opportunities.length + report.holdout.opportunities.length,
    explanation: '研究の実行完了。標本不足および既視保留区間のため性能評価はUNKNOWN。本番には未適用。' }));
  return report.status === 'UNKNOWN' ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runSequentialCli().then(code => { process.exitCode = code; }).catch(error => {
    console.error(error?.message ?? 'SEQUENTIAL_RESEARCH_FAILED');
    process.exitCode = 1;
  });
}
