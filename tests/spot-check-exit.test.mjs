import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('legacy spot:check now exits 2 for HTTP-successful partial reports', () => {
  const script = new URL('../scripts/check-btc-spot.mjs', import.meta.url).href;
  const code = `
    for (const name of Object.keys(process.env)) {
      if (/^(STORAGE|UPSTASH|KV_|REDIS_)/.test(name)) delete process.env[name];
    }
    globalThis.fetch = async url => {
      if (new URL(url).hostname === 'api.binance.com') return new Response('[]', {status:200});
      throw new Error('unavailable');
    };
    await import(${JSON.stringify(script)});
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', code], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 2, child.stderr);
  const report = JSON.parse(child.stdout);
  assert.equal(report.status, 'PARTIAL');
  assert.equal(report.ok, true);
  assert.equal(report.verification.status, 'UNKNOWN');
  assert.equal(report.verification.exitCode, 2);
});
