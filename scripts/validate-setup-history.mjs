#!/usr/bin/env node
// Offline replay only: this command never calls an exchange or changes policy.
import { readFile, open, mkdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSetupValidation } from '../lib/setup-validation.js';
import { renderValidationMarkdown } from '../lib/setup-validation-report.js';

export function parseValidationArgs(argv) {
  const options = { output: resolve('setup-validation.json') };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--help') { options.help = true; continue; }
    if (!['--input', '--output', '--markdown'].includes(key) || seen.has(key) ||
        index + 1 >= argv.length || argv[index + 1].startsWith('--')) {
      throw new TypeError(`INVALID_ARGUMENT: ${key}`);
    }
    seen.add(key);
    options[key.slice(2)] = resolve(argv[++index]);
  }
  if (!options.help && !options.input) throw new TypeError('INPUT_REQUIRED');
  if ((options.input && (options.input === options.output || options.input === options.markdown)) ||
      (options.markdown && options.markdown === options.output)) throw new TypeError('OUTPUT_MUST_BE_DISTINCT');
  return options;
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function saveDistinctFiles(entries, inputIdentity) {
  const handles = [];
  const identities = [inputIdentity];
  try {
    // Open without truncation, then compare device/inode before any write.
    // This also protects the input from aliases via symlinks and hardlinks.
    for (const [path, contents] of entries) {
      await mkdir(dirname(path), { recursive: true });
      const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o644);
      handles.push({ handle, contents });
      const identity = await handle.stat();
      if (identities.some(item => item.dev === identity.dev && item.ino === identity.ino)) {
        throw new TypeError('OUTPUT_MUST_BE_DISTINCT');
      }
      identities.push(identity);
    }
    for (const { handle, contents } of handles) {
      await handle.truncate(0);
      await handle.writeFile(contents);
    }
  } finally {
    await Promise.all(handles.map(({ handle }) => handle.close()));
  }
}

export async function runValidationCli(argv = process.argv.slice(2), { log = console.log } = {}) {
  const options = parseValidationArgs(argv);
  if (options.help) {
    log('Usage: node scripts/validate-setup-history.mjs --input dataset.json[.gz] --output result.json [--markdown report.md]');
    return 0;
  }
  const inputHandle = await open(options.input, 'r');
  let input;
  let inputIdentity;
  try {
    inputIdentity = await inputHandle.stat();
    if (inputIdentity.size > 128 * 1024 * 1024) throw new TypeError('INPUT_TOO_LARGE');
    input = await inputHandle.readFile();
  } finally { await inputHandle.close(); }
  if (input.length > 128 * 1024 * 1024) throw new TypeError('INPUT_TOO_LARGE');
  const gzip = input[0] === 0x1f && input[1] === 0x8b;
  const bytes = gzip ? gunzipSync(input, { maxOutputLength: 256 * 1024 * 1024 }) : input;
  const dataset = JSON.parse(bytes.toString('utf8'));
  const report = runSetupValidation(dataset, { includeEvents: true });
  const sources = ['lib/setup-analysis.js', 'lib/ema-analysis.js', 'lib/setup-validation.js'];
  const sourceSha256 = Object.fromEntries(await Promise.all(sources.map(async path =>
    [path, sha256(await readFile(new URL(`../${path}`, import.meta.url)))])));
  report.reproducibility = {
    baselineCommit: 'eb12053a568127991a559a4ec03754c1ed7ad44a',
    inputSha256: sha256(bytes),
    ...(gzip ? { archiveSha256: sha256(input) } : {}),
    sourceSha256,
    command: 'node scripts/validate-setup-history.mjs --input data/setup-history-2026-12-06.json.gz --output result.json --markdown report.md',
    numericResultsDeterministic: true,
    nodeVersion: process.version,
  };
  const entries = [[options.output, JSON.stringify(report, null, 2) + '\n']];
  if (options.markdown) entries.push([options.markdown, renderValidationMarkdown(report)]);
  await saveDistinctFiles(entries, inputIdentity);
  log(JSON.stringify({ executionStatus: report.executionStatus, status: report.status,
    selectedCandidateId: report.selection?.selectedCandidateId ?? null,
    inputSha256: report.reproducibility.inputSha256, output: options.output,
    explanation: report.status === 'UNKNOWN' ? '実行完了。証拠不足のため閾値の優位性は未確認。' : '実行完了。売買設定の自動変更は行いません。' }));
  return report.status === 'UNKNOWN' ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runValidationCli().then(code => { process.exitCode = code; }).catch(error => {
    console.error(error?.message ?? 'VALIDATION_FAILED');
    process.exitCode = 1;
  });
}
