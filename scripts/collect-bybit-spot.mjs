#!/usr/bin/env node
// Preserve npm run spot:bybit while Docker runs the isolated worker entrypoint.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { runBybitCollectorCli } from '../workers/bybit/scripts/collect-bybit-spot.mjs';

export * from '../workers/bybit/scripts/collect-bybit-spot.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runBybitCollectorCli();
}
