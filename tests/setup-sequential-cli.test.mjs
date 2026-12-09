import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, symlink, link } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { parseSequentialArgs, runSequentialCli } from '../scripts/research-setup-sequential.mjs';
import { runSequentialResearch } from '../lib/setup-sequential-research.js';
import { renderSequentialResearchMarkdown } from '../lib/setup-sequential-report.js';

const END = Date.UTC(2026, 11, 6, 6);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const incompleteDataset = () => ({ schemaVersion: 1, source: 'hyperliquid', collectedAt: END,
  requested: { startTime: END - 60 * 60_000, endTime: END }, coins: {} });
const quiet = { log: () => {} };

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'setup-sequential-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('sequential CLI help succeeds without an input or network access', async () => {
  const logs = [];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network forbidden in offline research'); };
  try {
    assert.equal(parseSequentialArgs(['--help']).help, true);
    assert.equal(await runSequentialCli(['--help'], { log: line => logs.push(line) }), 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /research-setup-sequential\.mjs --input dataset\.json\[\.gz\]/);
  } finally { globalThis.fetch = savedFetch; }
});

test('sequential CLI rejects unsupported, repeated and missing argument values', () => {
  for (const args of [[], ['--input'], ['--input', 'in.json', '--input', 'another.json'],
    ['--input', 'in.json', '--output'], ['--input', '--output', 'out.json'],
    ['--input', 'in.json', '--apply'], ['--input', 'in.json', '--network'],
    ['--input', 'in.json', '--output', 'out.json', '--output', 'another.json'],
    ['--input', 'in.json', '--markdown', 'one.md', '--markdown', 'two.md']]) {
    assert.throws(() => parseSequentialArgs(args), /INPUT_REQUIRED|INVALID_ARGUMENT/);
  }
  const parsed = parseSequentialArgs(['--input', 'data.json', '--markdown', 'report.md']);
  assert.equal(parsed.input, resolve('data.json'));
  assert.equal(parsed.markdown, resolve('report.md'));
  assert.equal(parsed.output, resolve('setup-sequential-research.json'));
});

test('sequential CLI detects same paths before reading or writing inputs', () => {
  for (const args of [
    ['--input', 'same.json', '--output', './same.json'],
    ['--input', 'same.json', '--markdown', './same.json'],
    ['--input', 'in.json', '--output', 'same.json', '--markdown', './same.json'],
    ['--input', 'setup-sequential-research.json'],
  ]) assert.throws(() => parseSequentialArgs(args), /OUTPUT_MUST_BE_DISTINCT/);
});

test('sequential CLI completes offline with UNKNOWN exit 2, immutable input and verifiable source hashes', async t => {
  const directory = await temporary(t);
  const input = join(directory, 'input.json');
  const output = join(directory, 'nested', 'output.json');
  const markdown = join(directory, 'nested', 'report.md');
  const bytes = Buffer.from(JSON.stringify(incompleteDataset()) + '\n');
  await writeFile(input, bytes);
  const logs = [];
  const savedFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async () => { networkCalls += 1; throw new Error('network forbidden in offline research'); };
  try {
    assert.equal(await runSequentialCli(['--input', input, '--output', output, '--markdown', markdown], {
      log: line => logs.push(JSON.parse(line)),
    }), 2);
  } finally { globalThis.fetch = savedFetch; }
  assert.equal(networkCalls, 0);
  assert.deepEqual(await readFile(input), bytes);
  const result = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(result.executionStatus, 'COMPLETED');
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.analysisOnly, true);
  assert.equal(result.thresholdsApproved, false);
  assert.equal(result.appliedToTrading, false);
  assert.equal(result.selection.selectedMethod, null);
  assert.equal(result.methods.length, 7);
  assert.equal(result.candidatePolicies.length, 9);
  assert.equal(result.reproducibility.noExchangeRequests, true);
  assert.equal(result.reproducibility.inputSha256, hash(bytes));
  assert.equal(result.reproducibility.referenceBaselineCommit, 'aba37cb4e2dc2579a0e4fa97d7d0cc69b3567471');
  assert.equal(Object.hasOwn(result.reproducibility, 'archiveSha256'), false);
  const sourcePaths = ['lib/setup-analysis.js', 'lib/ema-analysis.js', 'lib/setup-validation.js',
    'lib/setup-sequential-research.js', 'lib/setup-sequential-state.js', 'lib/setup-sequential-metrics.js',
    'lib/setup-sequential-report.js', 'scripts/research-setup-sequential.mjs'];
  assert.deepEqual(Object.keys(result.reproducibility.sourceSha256).sort(), sourcePaths.sort());
  for (const path of sourcePaths) {
    assert.equal(result.reproducibility.sourceSha256[path], hash(await readFile(new URL(`../${path}`, import.meta.url))), path);
  }
  assert.equal(logs.length, 1);
  assert.equal(logs[0].status, 'UNKNOWN');
  assert.equal(logs[0].executionStatus, 'COMPLETED');
  assert.equal(logs[0].observedOpportunities, 0);
  assert.match(logs[0].explanation, /UNKNOWN.*本番には未適用/);
  const rendered = await readFile(markdown, 'utf8');
  assert.match(rendered, /UNKNOWN/);
  assert.match(rendered, /保留区間はすでに閲覧済み/);
  assert.match(rendered, /本番の売買条件、EMA判定、429対策、先物休止方針へは接続していません/);
  const methodTable = rendered.split('## 比較方式')[1].split('### 現行値')[0];
  assert.match(methodTable, /\| 同時確認 \|/);
  for (const order of ['価格→出来高', '出来高→価格']) {
    for (const minutes of [15, 30, 60]) assert.ok(methodTable.includes(`| ${order}・${minutes}分 |`));
  }
  assert.doesNotMatch(rendered, /\b(?:0|100)(?:\.0+)?%/, 'zero observations must not appear as zero or perfect performance');
});

test('plain and compressed inputs produce identical research results and decoded-input SHA', async t => {
  const directory = await temporary(t);
  const input = join(directory, 'input.json');
  const archive = join(directory, 'input.json.gz');
  const plainOutput = join(directory, 'plain.json');
  const compressedOutput = join(directory, 'compressed.json');
  const bytes = Buffer.from(JSON.stringify(incompleteDataset()) + '\n');
  const compressedBytes = gzipSync(bytes);
  await writeFile(input, bytes);
  await writeFile(archive, compressedBytes);
  assert.equal(await runSequentialCli(['--input', input, '--output', plainOutput], quiet), 2);
  assert.equal(await runSequentialCli(['--input', archive, '--output', compressedOutput], quiet), 2);
  const plain = JSON.parse(await readFile(plainOutput, 'utf8'));
  const compressed = JSON.parse(await readFile(compressedOutput, 'utf8'));
  assert.equal(plain.reproducibility.inputSha256, hash(bytes));
  assert.equal(compressed.reproducibility.inputSha256, hash(bytes));
  assert.equal(compressed.reproducibility.archiveSha256, hash(compressedBytes));
  delete compressed.reproducibility.archiveSha256;
  assert.deepEqual(compressed, plain);
});

test('invalid JSON, invalid compressed bytes and missing input reject without publishing a report', async t => {
  const directory = await temporary(t);
  const input = join(directory, 'broken.json');
  const output = join(directory, 'out.json');
  const markdown = join(directory, 'out.md');
  const args = ['--input', input, '--output', output, '--markdown', markdown];
  await assert.rejects(runSequentialCli(args, quiet), { code: 'ENOENT' });
  await writeFile(input, '{"broken":');
  await assert.rejects(runSequentialCli(args, quiet), SyntaxError);
  await writeFile(input, Buffer.from([0x1f, 0x8b, 0x00, 0xff]));
  await assert.rejects(runSequentialCli(args, quiet));
  await assert.rejects(readFile(output), { code: 'ENOENT' });
  await assert.rejects(readFile(markdown), { code: 'ENOENT' });
});

test('input aliases via symlink and hardlink are rejected before any original bytes are truncated', async t => {
  const directory = await temporary(t);
  const input = join(directory, 'input.json');
  const symbolic = join(directory, 'symbolic.json');
  const hardlinked = join(directory, 'hardlinked.json');
  const bytes = Buffer.from(JSON.stringify(incompleteDataset()) + '\n');
  await writeFile(input, bytes);
  await symlink(input, symbolic);
  await link(input, hardlinked);
  for (const alias of [symbolic, hardlinked]) {
    await assert.rejects(runSequentialCli(['--input', input, '--output', alias], quiet), /OUTPUT_MUST_BE_DISTINCT|ELOOP/);
    assert.deepEqual(await readFile(input), bytes);
  }
  const output = join(directory, 'old-output.json');
  await writeFile(output, 'preserve existing output');
  for (const alias of [symbolic, hardlinked]) {
    await assert.rejects(runSequentialCli(['--input', input, '--output', output, '--markdown', alias], quiet),
      /OUTPUT_MUST_BE_DISTINCT|ELOOP/);
    assert.deepEqual(await readFile(input), bytes);
    assert.equal(await readFile(output, 'utf8'), 'preserve existing output');
  }
});

test('output files that alias each other cannot be merged or truncated during multi-file save', async t => {
  const directory = await temporary(t);
  const input = join(directory, 'input.json');
  const output = join(directory, 'output.json');
  const markdown = join(directory, 'report.md');
  await writeFile(input, JSON.stringify(incompleteDataset()));
  await writeFile(output, 'existing output');
  await link(output, markdown);
  await assert.rejects(runSequentialCli(['--input', input, '--output', output, '--markdown', markdown], quiet), /OUTPUT_MUST_BE_DISTINCT/);
  assert.equal(await readFile(output, 'utf8'), 'existing output');
  assert.equal(await readFile(markdown, 'utf8'), 'existing output');
});

test('process entry point distinguishes completed UNKNOWN exit 2 from execution error exit 1', async t => {
  const directory = await temporary(t);
  const input = join(directory, 'input.json');
  const output = join(directory, 'output.json');
  const script = fileURLToPath(new URL('../scripts/research-setup-sequential.mjs', import.meta.url));
  await writeFile(input, JSON.stringify(incompleteDataset()));
  const completed = spawnSync(process.execPath, [script, '--input', input, '--output', output], { encoding: 'utf8' });
  assert.equal(completed.status, 2, completed.stderr);
  assert.equal(JSON.parse(completed.stdout).status, 'UNKNOWN');
  const invalid = spawnSync(process.execPath, [script, '--unsupported'], { encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /INVALID_ARGUMENT/);
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
});

test('UNKNOWN sample rates remain UNKNOWN even when raw fractions are zero or one', () => {
  const report = runSequentialResearch(incompleteDataset());
  const metrics = report.training.methodMetrics['baseline/simultaneous']['4h'];
  metrics.falseSignalRate = { status: 'UNKNOWN', numerator: 0, denominator: 1, descriptiveValue: 0, value: null };
  metrics.missedOpportunityRate = { status: 'UNKNOWN', numerator: 1, denominator: 1, descriptiveValue: 1, value: null };
  const rendered = renderSequentialResearchMarkdown(report);
  assert.match(rendered, /UNKNOWN（観測 0\/1）/);
  assert.match(rendered, /UNKNOWN（観測 1\/1）/);
  assert.doesNotMatch(rendered, /\b(?:0|100)(?:\.0+)?%/);
});

test('unavailable volume shapes in lag timelines display UNKNOWN rather than failed candles', () => {
  const report = runSequentialResearch(incompleteDataset());
  const absent = { previousStatus: 'UNKNOWN', nextStatus: 'UNKNOWN', previousMinutes: null, nextMinutes: null };
  const unknownOutcome = { status: 'UNKNOWN', label: null, mfeAtr: null, maeAtr: null, mfePct: null, maePct: null };
  report.lagDiagnostics = [{
    coin: 'BTC', priceAsOf: END, firstPricePassCandidates: ['baseline'],
    nearestWithin60m: { fullVolume: absent }, nearestFullVolumeWithin240m: absent,
    referenceOutcomes: { '1h': unknownOutcome, '4h': unknownOutcome },
    timeline: [{
      offsetMinutes: 0, volumeStatus: 'UNKNOWN', volumeReason: 'volume_data_unavailable',
      priceStatus: 'UNKNOWN', priceReason: 'price_timeframe_unavailable', m5ConfirmationDistanceAtr: null,
      m15: { status: 'UNKNOWN', meanRatio: null, medianRatio: null },
      m5: { status: 'UNKNOWN', meanRatio: null, medianRatio: null },
      components: { m15Shape: null, m5Shape: null },
    }],
  }];
  const rendered = renderSequentialResearchMarkdown(report);
  const timeline = rendered.split('\n').find(line => line.startsWith('| 0 |'));
  assert.ok(timeline, 'expected one timeline row');
  const cells = timeline.split('|').map(value => value.trim());
  assert.equal(cells[4], 'UNKNOWN / UNKNOWN');
  assert.doesNotMatch(timeline, /FAIL/);
});
