import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runVerificationCli } from '../scripts/verify-btc-spot.mjs';
import { completeSpotFixture, markVenueUnknown, VERIFY_NOW } from './helpers/spot-verification-fixtures.mjs';

async function call(args, fetchImpl = async () => { throw new Error('unexpected network access'); }) {
  let output = '';
  const exitCode = await runVerificationCli(args, { fetchImpl, now: () => VERIFY_NOW, stdout: value => { output += value; } });
  return { exitCode, output, result: args.includes('--json') ? JSON.parse(output) : null };
}

async function inputFile(t, contents) {
  const directory = await mkdtemp(join(tmpdir(), 'btc-spot-verification-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'report.json');
  await writeFile(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
  return path;
}

test('CLI default performs one bounded public GET and accepts only the fully verified response', async () => {
  const calls = [];
  const response = await call(['--json'], async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify(completeSpotFixture()), { status: 200 });
  });
  assert.equal(response.exitCode, 0);
  assert.equal(response.result.status, 'PASS');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://hyperliquid-live-relay.vercel.app/api/rank?mode=spot');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.redirect, 'error');
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.equal(calls[0].options.headers.Accept, 'application/json');
  assert.equal(response.result.source.requests, 1);
  assert.equal(response.result.source.httpStatus, 200);
});

test('CLI partial response uses exit 2 even though HTTP is 200 and API ok is true', async () => {
  const report = markVenueUnknown(completeSpotFixture(), 'okx');
  let calls = 0;
  const response = await call(['--json'], async () => {
    calls += 1; return new Response(JSON.stringify(report));
  });
  assert.equal(response.exitCode, 2);
  assert.equal(response.result.status, 'UNKNOWN');
  assert.equal(calls, 1);
});

test('CLI numeric contradiction uses exit 1', async () => {
  const report = completeSpotFixture(); report.exchanges[0].windows.h1.cvd.base += 1;
  const response = await call(['--json'], async () => new Response(JSON.stringify(report)));
  assert.equal(response.exitCode, 1);
  assert.equal(response.result.status, 'FAIL');
});

test('CLI historical file verification makes no network request and labels freshness as historical', async t => {
  const file = await inputFile(t, completeSpotFixture());
  let calls = 0;
  const response = await call(['--file', file, '--now-ms', String(VERIFY_NOW), '--json'], async () => { calls += 1; });
  assert.equal(response.exitCode, 0);
  assert.equal(calls, 0);
  assert.equal(response.result.source.freshnessBasis, 'historical_replay');
  assert.equal(response.result.source.currentFreshnessProven, false);
  const japanese = await call(['--file', file, '--now-ms', String(VERIFY_NOW)]);
  assert.match(japanese.output, /過去時点/);
  assert.match(japanese.output, /現在の鮮度を証明しません/);
});

test('CLI file mode checks current verification time unless historical replay is explicit', async t => {
  const file = await inputFile(t, completeSpotFixture());
  let output = '';
  const exitCode = await runVerificationCli(['--file', file, '--json'], {
    now: () => VERIFY_NOW + 120_000,
    fetchImpl: async () => { throw new Error('file mode must not use network'); },
    stdout: value => { output += value; },
  });
  assert.equal(exitCode, 2);
  const result = JSON.parse(output);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.source.freshnessBasis, 'verification_clock');
});

test('CLI malformed local JSON is a failed input without reflecting private contents', async t => {
  const file = await inputFile(t, 'secret_token_do_not_echo{broken');
  const response = await call(['--file', file, '--json']);
  assert.equal(response.exitCode, 1);
  assert.equal(response.result.status, 'FAIL');
  assert.ok(!response.output.includes('secret_token_do_not_echo'));
});

test('CLI absent input file returns failure with a safe code', async () => {
  const response = await call(['--file', '/does-not-exist/private-sensitive-path/report.json', '--json']);
  assert.equal(response.exitCode, 1);
  assert.ok(response.result.checks.some(check => check.code === 'INPUT_FILE_UNREADABLE'));
  assert.ok(!response.output.includes('private-sensitive-path'));
});

test('CLI invalid args, duplicate switches, unsafe URLs and mixed sources never fetch', async () => {
  const cases = [
    ['--bad'], ['--file'], ['--json', '--json'], ['--now-ms', String(VERIFY_NOW)],
    ['--file', 'a.json', '--url', 'https://example.com/report'],
    ['--file', 'a.json', '--now-ms', '-1'], ['--file', 'a.json', '--now-ms', 'NaN'],
    ['--file', 'a.json', '--now-ms', '1.2'], ['--file', 'a.json', '--now-ms', String(Number.MAX_SAFE_INTEGER + 1)],
    ['--url', 'ftp://example.com/report'], ['--url', 'http://example.com/report'],
    ['--url', 'https://username:private-secret@example.com/report'], ['--url', 'https://example.com/report#fragment'],
  ];
  for (const args of cases) {
    let calls = 0;
    const response = await call([...args, ...args.includes('--json') ? [] : ['--json']], async () => { calls += 1; });
    assert.equal(response.exitCode, 1, args.join(' '));
    assert.equal(calls, 0);
    assert.ok(!response.output.includes('private-secret'));
  }
});

test('CLI HTTP failures and redirects yield UNKNOWN without retry or error-body disclosure', async () => {
  for (const status of [302, 403, 429, 500]) {
    let calls = 0;
    const response = await call(['--json'], async () => {
      calls += 1;
      return new Response('private-response-body', { status, headers: status === 302 ? { Location: 'https://login.example.com' } : {} });
    });
    assert.equal(response.exitCode, 2);
    assert.equal(response.result.status, 'UNKNOWN');
    assert.equal(response.result.source.httpStatus, status);
    assert.equal(calls, 1);
    assert.ok(!response.output.includes('private-response-body'));
    assert.ok(!response.output.includes('login.example.com'));
  }
});

test('CLI fetch failure keeps unverified market data UNKNOWN and removes error secrets', async () => {
  let calls = 0;
  const response = await call(['--url', 'https://example.com/report?token=private-query', '--json'], async () => {
    calls += 1; throw new Error('Authorization: Bearer private-error-secret');
  });
  assert.equal(response.exitCode, 2);
  assert.equal(calls, 1);
  assert.equal(response.result.source.origin, 'https://example.com');
  assert.ok(!response.output.includes('private-query'));
  assert.ok(!response.output.includes('private-error-secret'));
});

test('CLI malformed remote JSON and an absent response body stay UNKNOWN', async () => {
  for (const body of ['<html>not market data</html>', null]) {
    const response = await call(['--json'], async () => new Response(body));
    assert.equal(response.exitCode, 2);
    assert.equal(response.result.status, 'UNKNOWN');
  }
});

test('CLI limits both network and local-file payloads to two MiB', async t => {
  const oversized = 'x'.repeat(2 * 1024 * 1024 + 1);
  const remote = await call(['--json'], async () => new Response(oversized));
  assert.equal(remote.exitCode, 2);
  assert.ok(remote.result.checks.some(check => check.code === 'RESPONSE_TOO_LARGE'));
  const file = await inputFile(t, oversized);
  const local = await call(['--file', file, '--json']);
  assert.equal(local.exitCode, 1);
  assert.ok(local.result.checks.some(check => check.code === 'INVALID_INPUT_FILE'));
});

test('CLI help is Japanese, read-only and does not contact an API', async () => {
  let calls = 0;
  const response = await call(['--help'], async () => { calls += 1; });
  assert.equal(response.exitCode, 0);
  assert.equal(calls, 0);
  assert.match(response.output, /読み取り専用/);
  assert.match(response.output, /終了コード/);
});

test('CLI process returns a real nonzero exit status for a captured PARTIAL report', async t => {
  const file = await inputFile(t, markVenueUnknown(completeSpotFixture(), 'okx'));
  const cli = fileURLToPath(new URL('../scripts/verify-btc-spot.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [cli, '--file', file, '--now-ms', String(VERIFY_NOW), '--json'], {
    encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 2, child.stderr);
  assert.equal(JSON.parse(child.stdout).status, 'UNKNOWN');
});
