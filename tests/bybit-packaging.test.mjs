import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as apiBuffer from '../lib/bybit-spot.js';
import * as workerBuffer from '../workers/bybit/lib/bybit-spot.js';
import * as apiTransport from '../lib/spot-transport.js';
import * as workerTransport from '../workers/bybit/lib/spot-transport.js';
import * as rootCli from '../scripts/collect-bybit-spot.mjs';
import * as workerCli from '../workers/bybit/scripts/collect-bybit-spot.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('API and command wrappers export the same canonical daemon implementations', () => {
  for (const [wrapper, canonical] of [[apiBuffer, workerBuffer], [apiTransport, workerTransport], [rootCli, workerCli]]) {
    assert.deepEqual(Object.keys(wrapper), Object.keys(canonical));
    for (const name of Object.keys(canonical)) assert.equal(wrapper[name], canonical[name], name);
  }
});

test('isolated Docker context resolves all imports and retains the root command failure contract', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bybit-daemon-context-'));
  try {
    await cp(join(root, 'workers/bybit'), directory, { recursive: true });
    // No runtime credentials: importing modules must not start sockets or Redis.
    const options = { cwd: directory, env: {}, encoding: 'utf8', timeout: 5_000 };
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e',
      "const worker = await import('./scripts/collect-bybit-spot.mjs'); if (typeof worker.startBybitCollector !== 'function') process.exit(2);"], options);
    assert.equal(imported.error, undefined);
    assert.equal(imported.status, 0, imported.stderr);
    const isolated = spawnSync(process.execPath, ['scripts/collect-bybit-spot.mjs'], options);
    const compatible = spawnSync(process.execPath, [join(root, 'scripts/collect-bybit-spot.mjs')], options);
    assert.equal(isolated.error, undefined);
    assert.equal(compatible.error, undefined);
    assert.equal(isolated.status, 1);
    assert.equal(compatible.status, 1);
    assert.equal(isolated.stderr, 'BYBIT_COLLECTOR_START_FAILED\n');
    assert.equal(compatible.stderr, isolated.stderr);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('daemon manifest selects only the isolated worker in the existing region', async () => {
  const config = JSON.parse(await readFile(join(root, 'vercel.json'), 'utf8'));
  assert.deepEqual(Object.keys(config).sort(), ['$schema', 'daemons']);
  assert.deepEqual(config.daemons, {
    'bybit-spot': {
      root: 'workers/bybit', entrypoint: 'Dockerfile', instances: { iad1: 1 },
      resources: { requests: { memory: '1Gi' } }, terminationGracePeriodSeconds: 30,
    },
  });
  const packageJson = JSON.parse(await readFile(join(root, 'workers/bybit/package.json'), 'utf8'));
  assert.equal(packageJson.type, 'module');
  assert.equal(packageJson.dependencies, undefined);
  const dockerfile = await readFile(join(root, 'workers/bybit/Dockerfile'), 'utf8');
  assert.match(dockerfile, /^FROM node:22\.23\.5-bookworm-slim@sha256:[0-9a-f]{64}$/m);
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /^CMD \["node", "scripts\/collect-bybit-spot\.mjs"\]$/m);
  assert.doesNotMatch(dockerfile, /^(?:ARG|ENV)\s/m, 'runtime secrets must not be captured as image build variables');
  assert.doesNotMatch(dockerfile, /^COPY.*\.\./m, 'all sources must be inside the daemon build context');
});
