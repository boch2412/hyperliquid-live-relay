import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, symlink, link } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { parseValidationArgs, runValidationCli } from '../scripts/validate-setup-history.mjs';
import { renderValidationHtml, renderValidationMarkdown } from '../lib/setup-validation-report.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const END = Date.UTC(2026, 11, 6, 6);
const incompleteDataset = () => ({ schemaVersion: 1, source: 'hyperliquid', collectedAt: END,
  requested: { startTime: END - 86400000, endTime: END }, coins: {} });

async function temporary(t) {
  const path = await mkdtemp(join(tmpdir(), 'setup-validation-delivery-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('validation CLI rejects missing, duplicate, unsupported and colliding path arguments', () => {
  assert.equal(parseValidationArgs(['--help']).help, true);
  for (const args of [[], ['--input'], ['--input', 'in.json', '--input', 'other.json'],
    ['--input', 'in.json', '--apply'], ['--input', '--output', 'out.json']]) {
    assert.throws(() => parseValidationArgs(args), /INPUT_REQUIRED|INVALID_ARGUMENT/);
  }
  for (const args of [
    ['--input', 'same.json', '--output', './same.json'],
    ['--input', 'input.json', '--output', 'same.json', '--markdown', './same.json'],
    ['--input', 'same.json', '--markdown', './same.json'],
  ]) assert.throws(() => parseValidationArgs(args), /OUTPUT_MUST_BE_DISTINCT/);
});

test('validation CLI saves incomplete results with exit 2 and identical decoded-input SHA for JSON or gzip', async t => {
  const dir = await temporary(t);
  const input = join(dir, 'input.json');
  const archive = join(dir, 'input.json.gz');
  const output = join(dir, 'result.json');
  const compressedOutput = join(dir, 'compressed-result.json');
  const markdown = join(dir, 'report.md');
  const bytes = Buffer.from(JSON.stringify(incompleteDataset()) + '\n');
  const gz = gzipSync(bytes);
  await writeFile(input, bytes);
  await writeFile(archive, gz);
  const logs = [];
  const plainCode = await runValidationCli(['--input', input, '--output', output, '--markdown', markdown], {
    log: value => logs.push(JSON.parse(value)),
  });
  const gzipCode = await runValidationCli(['--input', archive, '--output', compressedOutput], { log: () => {} });
  assert.equal(plainCode, 2);
  assert.equal(gzipCode, 2);
  const plain = JSON.parse(await readFile(output, 'utf8'));
  const compressed = JSON.parse(await readFile(compressedOutput, 'utf8'));
  assert.equal(plain.status, 'UNKNOWN');
  assert.equal(plain.executionStatus, 'COMPLETED');
  assert.equal(plain.appliedToTrading, false);
  assert.equal(plain.reproducibility.inputSha256, hash(bytes));
  assert.equal(compressed.reproducibility.inputSha256, hash(bytes));
  assert.equal(compressed.reproducibility.archiveSha256, hash(gz));
  assert.ok(!Object.hasOwn(plain.reproducibility, 'archiveSha256'));
  delete compressed.reproducibility.archiveSha256;
  assert.deepEqual(compressed, plain);
  assert.equal(logs[0].status, 'UNKNOWN');
  const rendered = await readFile(markdown, 'utf8');
  assert.match(rendered, /証拠不足/);
  assert.match(rendered, /未確認/);
  assert.doesNotMatch(rendered, /0\.0%/);
});

test('validation CLI rejects invalid compressed bytes or JSON instead of publishing a result', async t => {
  const dir = await temporary(t);
  const output = join(dir, 'out.json');
  const broken = join(dir, 'broken.json.gz');
  await writeFile(broken, Buffer.from([0x1f, 0x8b, 0x00, 0xff]));
  await assert.rejects(runValidationCli(['--input', broken, '--output', output], { log: () => {} }));
  await assert.rejects(readFile(output), { code: 'ENOENT' });
  await writeFile(broken, '{"unterminated":');
  await assert.rejects(runValidationCli(['--input', broken, '--output', output], { log: () => {} }), SyntaxError);
  await assert.rejects(readFile(output), { code: 'ENOENT' });
});

test('validation CLI refuses filesystem aliases that would overwrite input or merge output files', async t => {
  const dir = await temporary(t);
  const input = join(dir, 'input.json');
  const symbolicOutput = join(dir, 'symlink.json');
  const linkedOutput = join(dir, 'hardlink.json');
  const bytes = JSON.stringify(incompleteDataset()) + '\n';
  await writeFile(input, bytes);
  await symlink(input, symbolicOutput);
  await link(input, linkedOutput);
  for (const output of [symbolicOutput, linkedOutput]) {
    await assert.rejects(runValidationCli(['--input', input, '--output', output], { log: () => {} }),
      /OUTPUT_MUST_BE_DISTINCT|ELOOP/);
    assert.equal(await readFile(input, 'utf8'), bytes);
  }
  const output = join(dir, 'output.json');
  const markdown = join(dir, 'report.md');
  await writeFile(output, 'existing-output');
  await link(output, markdown);
  await assert.rejects(runValidationCli(['--input', input, '--output', output, '--markdown', markdown],
    { log: () => {} }), /OUTPUT_MUST_BE_DISTINCT/);
  assert.equal(await readFile(output, 'utf8'), 'existing-output');
});

test('validation HTML escapes source text and displays unknown rates without inventing zero percent', () => {
  const payload = '<img src=x onerror="alert(1)"><script>alert(2)</script>&';
  const report = { status: 'UNKNOWN', candidatePolicies: [{ id: payload, overrides: {} }],
    selection: { selectedCandidateId: payload }, insufficientData: [payload],
    reproducibility: { inputSha256: payload } };
  const rendered = renderValidationHtml(report);
  assert.doesNotMatch(rendered, /<img\b|<script\b|0\.0%/i);
  assert.match(rendered, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(rendered, /&lt;script&gt;alert\(2\)&lt;\/script&gt;&amp;/);
  assert.match(rendered, /<td>未確認<\/td>/);
  assert.match(rendered, /データ不足：閾値の優劣は未確認/);
});

function response() {
  return { code: null, body: undefined, ended: false, headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; this.ended = true; return this; },
    send(body) { this.body = body; this.ended = true; return this; },
    end() { this.ended = true; return this; },
  };
}

test('saved validation API is read-only and preserves UNKNOWN evidence with successful HTTP delivery', async () => {
  // Uses the actual completed report checked into data/; no synthetic production
  // artifact is created when this test runs. A missing deliverable fails this gate.
  const savedBytes = await readFile(new URL('../data/setup-validation-2026-12-06.json', import.meta.url));
  const saved = JSON.parse(savedBytes);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('historical delivery must stay offline'); };
  try {
    const { default: handler } = await import('../api/setup-validation.js');
    const json = response();
    await handler({ method: 'GET', query: { view: 'json', apply: 'true', touchBandAtr: '0.9' } }, json);
    assert.equal(json.code, 200);
    assert.deepEqual(json.body, saved);
    assert.equal(json.body.status, 'UNKNOWN');
    assert.equal(json.body.executionStatus, 'COMPLETED');
    assert.equal(json.body.appliedToTrading, false);
    assert.equal(json.headers['x-validation-input-sha256'], saved.reproducibility.inputSha256);
    assert.equal(json.headers['x-content-type-options'], 'nosniff');
    const html = response();
    await handler({ method: 'GET', query: { view: 'ja' } }, html);
    assert.equal(html.code, 200);
    assert.match(html.headers['content-type'], /^text\/html; charset=utf-8$/);
    assert.match(html.headers['content-security-policy'], /default-src 'none'/);
    assert.match(html.body, /EMA実相場検証/);
    assert.match(html.body, /データ不足/);
    for (const query of [{}, { view: 'ja' }]) {
      const head = response();
      await handler({ method: 'HEAD', query }, head);
      assert.equal(head.code, 200);
      assert.ok(head.body === undefined || head.body === '');
      assert.equal(head.ended, true);
      assert.equal(head.headers['content-type'], query.view === 'ja'
        ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8');
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const rejected = response();
      await handler({ method, query: { view: 'ja' } }, rejected);
      assert.equal(rejected.code, 405);
      assert.equal(rejected.headers.allow, 'GET, HEAD');
      assert.deepEqual(rejected.body, { error: 'method_not_allowed' });
    }
    assert.equal(calls, 0);
    assert.deepEqual(JSON.parse(await readFile(new URL('../data/setup-validation-2026-12-06.json', import.meta.url))), saved);
  } finally { globalThis.fetch = original; }
});
