#!/usr/bin/env node
// Run one instance as a persistent Node >=22.4 service, NOT in a Vercel handler.
// Native WebSocket is stable from Node 22.4: https://nodejs.org/api/globals.html#class-websocket
// Public market data only; no exchange API key, account or trading permission.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createSpotTransport } from '../lib/spot-transport.js';
import { createBybitBuffer, getBybitStorageConfig, writeBybitSnapshot } from '../lib/bybit-spot.js';

const SOCKET_URL = 'wss://stream.bybit.com/v5/public/spot';
const commonEnd = (nowMs) => Math.floor((nowMs - 5_000) / 60_000) * 60_000;

export async function startBybitCollector({
  env = process.env,
  now = Date.now,
  WebSocketClass = globalThis.WebSocket,
  request = createSpotTransport(),
  log = (message) => process.stderr.write(`${message}\n`),
} = {}) {
  if (!getBybitStorageConfig(env)) throw new Error('BYBIT_STORAGE_UNCONFIGURED');
  if (typeof WebSocketClass !== 'function') throw new Error('NATIVE_WEBSOCKET_UNAVAILABLE_USE_NODE_22_4_OR_NEWER');
  const buffer = createBybitBuffer({ now });
  let socket = null;
  let acknowledged = false;
  let stopping = false;
  let retryMs = 1_000;
  let retryTimer = null;
  let connectTimer = null;
  let subscribeTimer = null;
  let publication = null;
  let healthySinceMs = null;

  async function publish() {
    if (publication) return publication;
    publication = (async () => {
      try {
        await writeBybitSnapshot({
          snapshot: buffer.snapshot(commonEnd(now())),
          request,
          deadlineMs: now() + 7_000,
          env,
        });
      } catch {
        // This message is deliberately generic: configured URLs and tokens must
        // never enter process logs. Redis TTL expires the last snapshot on loss.
        log('Bybit spot snapshot publication failed; previous snapshot will expire.');
      }
    })();
    try { await publication; } finally { publication = null; }
  }

  function clearConnectionTimers() {
    clearTimeout(connectTimer);
    clearTimeout(subscribeTimer);
    connectTimer = null;
    subscribeTimer = null;
  }

  function closeSocket(reason = 'DISCONNECTED') {
    buffer.disconnected(reason, now());
    acknowledged = false;
    healthySinceMs = null;
    clearConnectionTimers();
    const previous = socket;
    socket = null;
    try { previous?.close(1000, reason.toLowerCase()); } catch { /* already closed */ }
    if (!stopping) scheduleReconnect();
  }

  function scheduleReconnect() {
    if (stopping || retryTimer) return;
    // Bounded exponential reconnect avoids a tight retry loop even if a server
    // accepts the connection and then immediately rejects the subscription.
    const delay = retryMs + Math.floor(Math.random() * Math.min(1_000, retryMs / 4));
    retryMs = Math.min(30_000, retryMs * 2);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  }

  function connect() {
    if (stopping) return;
    let current;
    try { current = new WebSocketClass(SOCKET_URL); } catch {
      buffer.disconnected('CONNECT_FAILED', now());
      scheduleReconnect();
      return;
    }
    socket = current;
    acknowledged = false;
    connectTimer = setTimeout(() => { if (socket === current) closeSocket('CONNECT_TIMEOUT'); }, 15_000);
    current.addEventListener('open', () => {
      if (stopping || socket !== current) return;
      clearTimeout(connectTimer);
      connectTimer = null;
      buffer.connected(now());
      try {
        current.send(JSON.stringify({ op: 'subscribe', args: ['publicTrade.BTCUSDT'] }));
      } catch {
        closeSocket('SUBSCRIBE_FAILED');
        return;
      }
      subscribeTimer = setTimeout(() => { if (socket === current && !acknowledged) closeSocket('SUBSCRIBE_TIMEOUT'); }, 15_000);
    });
    current.addEventListener('message', (event) => {
      if (stopping || socket !== current) return;
      if (typeof event.data !== 'string') {
        buffer.ingest(null, now());
        closeSocket('MALFORMED_MESSAGE');
        return;
      }
      let payload;
      try { payload = JSON.parse(event.data); } catch {
        buffer.ingest(event.data, now());
        closeSocket('MALFORMED_MESSAGE');
        return;
      }
      const result = buffer.ingest(payload, now());
      if (payload?.op === 'subscribe') {
        if (payload.success !== true) {
          closeSocket('SUBSCRIBE_REJECTED');
          return;
        }
        acknowledged = true;
        healthySinceMs = now();
        clearTimeout(subscribeTimer);
        subscribeTimer = null;
      }
      if (result.invalid && !acknowledged) closeSocket('INVALID_MESSAGE');
    });
    current.addEventListener('close', () => { if (socket === current) closeSocket('DISCONNECTED'); });
    current.addEventListener('error', () => { if (socket === current) closeSocket('SOCKET_ERROR'); });
  }

  // The acknowledgement starts coverage. Pings only keep the socket alive;
  // receipt of data or a pong advances coverage in the buffer.
  const pingTimer = setInterval(() => {
    if (stopping || !socket || socket.readyState !== WebSocketClass.OPEN) return;
    try { socket.send(JSON.stringify({ op: 'ping' })); } catch { closeSocket('PING_FAILED'); }
  }, 20_000);
  const healthTimer = setInterval(() => {
    if (stopping || !acknowledged) return;
    if (!buffer.snapshot(commonEnd(now())).connected) {
      closeSocket('STALE_STREAM');
    } else if (healthySinceMs !== null && now() - healthySinceMs >= 60_000) {
      retryMs = 1_000;
    }
  }, 5_000);
  const publishTimer = setInterval(() => { if (!stopping) void publish(); }, 8_000);
  connect();
  await publish();

  return {
    async stop() {
      if (stopping) return;
      stopping = true;
      clearInterval(pingTimer);
      clearInterval(healthTimer);
      clearInterval(publishTimer);
      clearTimeout(retryTimer);
      clearConnectionTimers();
      closeSocket('SHUTDOWN');
      if (publication) await publication;
      await publish();
    },
  };
}

export async function runBybitCollectorCli() {
  try {
    const collector = await startBybitCollector();
    const stop = async () => {
      await collector.stop();
      process.exitCode = 0;
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    process.stderr.write(`${error?.code || 'BYBIT_COLLECTOR_START_FAILED'}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runBybitCollectorCli();
}
