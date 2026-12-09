import test from 'node:test';
import assert from 'node:assert/strict';
import { SETUP_NOW, SETUP_PERIODS, setupCandles } from './helpers/setup-fixtures.mjs';

let serial = 0;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'retry-after': '0' },
  });
}

function untilAbort(signal) {
  return new Promise((_, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

function metadataCalls(calls) {
  return calls.filter(p => ['perpDexs', 'metaAndAssetCtxs'].includes(p.type));
}

function nativeCalls(calls) {
  return calls.filter(p => p.type === 'metaAndAssetCtxs' && !p.dex);
}

function marketDataCalls(calls) {
  return calls.filter(p => ['l2Book', 'candleSnapshot'].includes(p.type));
}

function expectedDexMetadata(dex) {
  return [{ type: 'perpDexs' }, { type: 'metaAndAssetCtxs', dex }];
}

function assertLive(res, coin) {
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.live, true);
  assert.equal(res.body.market.bookCoin, coin);
  assert.equal(res.body.technicalAnalysis.coin, coin);
  assert.equal(res.body.technicalAnalysis.confirmedTimeframes, true);
  assert.equal(res.body.setupAnalysis.coin, coin);
  assert.equal(res.headers['Cache-Control'], 'no-store');
}

function assertUnresolved(res, calls) {
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.live, false);
  assert.equal(res.body.market.universeIndex, -1);
  assert.deepEqual(marketDataCalls(calls), []);
}

async function withMarket(run, { timeoutMs = 1000, delayMs = 0 } = {}) {
  const previous = {
    fetch: globalThis.fetch, now: Date.now, error: console.error,
    timeout: process.env.SIGNAL_API_TIMEOUT_MS,
    retry: process.env.SIGNAL_RETRY_BASE_MS,
  };
  const calls = [];
  const starts = [];
  const logs = [];
  const failures = new Map();
  const names = new Map([
    ['native', ['BTC']], ['xyz', ['xyz:BTC']], ['flx', ['flx:BTC']],
  ]);
  const marks = { native: '100', xyz: '200', flx: '300' };
  let now = SETUP_NOW;
  let active = 0;
  let maxActive = 0;

  Date.now = () => now;
  console.error = message => logs.push(String(message));
  process.env.SIGNAL_API_TIMEOUT_MS = String(timeoutMs);
  process.env.SIGNAL_RETRY_BASE_MS = '1';
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'https://api.hyperliquid.xyz/info');
    const p = JSON.parse(options.body);
    calls.push(p);
    starts.push(performance.now());
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      const failure = failures.get(p.type === 'metaAndAssetCtxs' ? p.dex || 'native' : p.type);
      if (failure === 'network') throw new Error('simulated metadata network failure');
      if (failure === 'timeout') return await untilAbort(options.signal);
      if (failure) return json({ error: 'simulated metadata failure' }, Number(failure));

      if (p.type === 'perpDexs') return json([{ name: 'xyz' }, { name: 'flx' }]);
      if (p.type === 'metaAndAssetCtxs') {
        const venue = p.dex || 'native';
        assert.ok(names.has(venue), `unexpected metadata venue ${venue}`);
        const universe = names.get(venue).map(name => ({ name }));
        const contexts = universe.map(() => ({
          markPx: marks[venue], oraclePx: marks[venue], funding: '0',
          openInterest: '100', dayNtlVlm: '1000000', premium: '0',
        }));
        return json([{ universe }, contexts]);
      }
      if (p.type === 'l2Book') return json({
        time: now,
        levels: [[{ px: '124.99', sz: '100' }], [{ px: '125.01', sz: '100' }]],
      });
      if (p.type === 'candleSnapshot') {
        const req = p.req;
        if (req.interval === '1m') return json([{
          t: req.endTime - 60_000, o: '124', c: '125', h: '125', l: '124', v: '10',
        }]);
        const period = SETUP_PERIODS[req.interval];
        assert.ok(period, `unexpected interval ${req.interval}`);
        assert.equal(req.startTime % period, 0);
        assert.equal(req.endTime - req.startTime + 1, 250 * period);
        return json(setupCandles({ coin: req.coin, asOf: now })[req.interval]);
      }
      throw new Error(`unexpected request ${JSON.stringify(p)}`);
    } finally {
      active -= 1;
    }
  };

  try {
    const handler = (await import(`../api/signal.js?dependency=${++serial}`)).default;
    const call = async coin => {
      const res = {
        statusCode: 200, headers: {},
        setHeader(name, value) { this.headers[name] = value; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
      };
      await handler({ url: `/api/signal?coin=${encodeURIComponent(coin)}` }, res);
      return res;
    };
    await run({
      call, calls, starts, logs, names, failures,
      setNow: value => { now = value; },
      maxActive: () => maxActive,
    });
    assert.equal(active, 0, 'all mocked requests must finish before globals are restored');
  } finally {
    globalThis.fetch = previous.fetch;
    Date.now = previous.now;
    console.error = previous.error;
    if (previous.timeout === undefined) delete process.env.SIGNAL_API_TIMEOUT_MS;
    else process.env.SIGNAL_API_TIMEOUT_MS = previous.timeout;
    if (previous.retry === undefined) delete process.env.SIGNAL_RETRY_BASE_MS;
    else process.env.SIGNAL_RETRY_BASE_MS = previous.retry;
  }
}

test('qualified market resolution is independent of native metadata', async t => {
  await t.test('cold explicit lookup uses two metadata calls and eight total calls with qualified analysis', async () => {
    await withMarket(async ({ call, calls }) => {
      const res = await call(' FlX:bTc ');
      assertLive(res, 'flx:BTC');
      assert.equal(res.body.price.mark, 300);
      assert.deepEqual(metadataCalls(calls), expectedDexMetadata('flx'));
      assert.equal(calls.length, 8, 'two metadata calls, one book and five candle snapshots');
      assert.equal(nativeCalls(calls).length, 0);
      assert.deepEqual(calls.filter(p => p.type === 'candleSnapshot').map(p => p.req.interval).sort(),
        ['1m', '4h', '1h', '15m', '5m'].sort());
      assert.ok(marketDataCalls(calls).every(p => (p.coin ?? p.req.coin) === 'flx:BTC'));
    });
  });

  for (const failure of ['503', '429', 'network', 'timeout']) {
    await t.test(`native ${failure} failure cannot block an explicit DEX or consume its request budget`, async () => {
      await withMarket(async ({ call, calls, failures, logs }) => {
        failures.set('native', failure);
        // First prove the injected native failure is active on the legacy path.
        const native = await call('BTC');
        assert.equal(native.statusCode, 500);
        assert.equal(native.body.ok, false);
        assert.equal(native.body.live, false);
        assert.match(native.body.error, failure === 'timeout' ? /timeout after 25ms/ :
          failure === 'network' ? /metadata network failure/ : new RegExp(`HL ${failure}`));
        assert.equal(calls.length, failure === '429' ? 5 : 1);
        assert.equal(nativeCalls(calls).length, calls.length);
        assert.equal(logs.length, 1);

        calls.length = 0;
        const dex = await call('xyz:BTC');
        assertLive(dex, 'xyz:BTC');
        assert.deepEqual(metadataCalls(calls), expectedDexMetadata('xyz'));
        assert.equal(nativeCalls(calls).length, 0);
        assert.equal(calls.length, 8);
        assert.equal(logs.length, 1, 'explicit lookup must not produce another native failure');
      }, { timeoutMs: failure === 'timeout' ? 25 : 1000 });
    });
  }

  await t.test('requested DEX failure remains unresolved without fallback and can recover immediately', async () => {
    await withMarket(async ({ call, calls, failures }) => {
      failures.set('xyz', '503');
      assertUnresolved(await call('xyz:BTC'), calls);
      assert.deepEqual(calls, expectedDexMetadata('xyz'));

      failures.delete('xyz');
      const count = calls.length;
      assertLive(await call('xyz:BTC'), 'xyz:BTC');
      assert.deepEqual(metadataCalls(calls.slice(count)), [{ type: 'metaAndAssetCtxs', dex: 'xyz' }]);
      assert.equal(calls.length - count, 7, 'failed metadata is retried while the DEX list stays cached');
      assert.equal(nativeCalls(calls).length, 0);
    });
  });

  await t.test('DEX 429 exhaustion retains four retries, no fallback, and no failure cache', async () => {
    await withMarket(async ({ call, calls, failures, starts }) => {
      failures.set('xyz', '429');
      assertUnresolved(await call('xyz:BTC'), calls);
      assert.deepEqual(calls, [
        { type: 'perpDexs' },
        ...Array.from({ length: 5 }, () => ({ type: 'metaAndAssetCtxs', dex: 'xyz' })),
      ]);
      const gaps = starts.slice(1).map((start, index) => start - starts[index]);
      assert.ok(Math.min(...gaps) >= 199.5, `retry start spacing was ${Math.min(...gaps)}ms`);

      failures.delete('xyz');
      const count = calls.length;
      assertLive(await call('xyz:BTC'), 'xyz:BTC');
      assert.deepEqual(metadataCalls(calls.slice(count)), [{ type: 'metaAndAssetCtxs', dex: 'xyz' }]);
      assert.equal(calls.length - count, 7);
      assert.equal(nativeCalls(calls).length, 0);
    });
  });

  await t.test('unqualified native priority keeps one metadata call and seven total calls', async () => {
    await withMarket(async ({ call, calls }) => {
      const res = await call('BTC');
      assertLive(res, 'BTC');
      assert.equal(res.body.market.dex, '');
      assert.equal(res.body.price.mark, 100);
      assert.deepEqual(metadataCalls(calls), [{ type: 'metaAndAssetCtxs' }]);
      assert.equal(calls.length, 7);
    });
  });

  await t.test('unqualified native miss retains discovery order and prefix-free DEX metadata support', async () => {
    await withMarket(async ({ call, calls, names }) => {
      names.set('native', []);
      names.set('xyz', ['BTC']);
      assertLive(await call('BTC'), 'xyz:BTC');
      assert.deepEqual(metadataCalls(calls), [{ type: 'metaAndAssetCtxs' }, ...expectedDexMetadata('xyz')]);
      assert.equal(calls.length, 9);
    });
  });

  await t.test('concurrent and repeated explicit requests share metadata and confirmed candle fetches', async () => {
    await withMarket(async ({ call, calls, starts, maxActive }) => {
      const responses = await Promise.all([call('xyz:BTC'), call('xyz:BTC')]);
      for (const res of responses) assertLive(res, 'xyz:BTC');
      assert.deepEqual(metadataCalls(calls), expectedDexMetadata('xyz'));
      assert.equal(calls.length, 10, 'two metadata, two books, two rolling windows, four shared EMA windows');
      assert.equal(calls.filter(p => p.type === 'l2Book').length, 2);
      assert.equal(calls.filter(p => p.type === 'candleSnapshot' && p.req.interval === '1m').length, 2);
      assert.equal(maxActive(), 2);
      const gaps = starts.slice(1).map((start, index) => start - starts[index]);
      assert.ok(Math.min(...gaps) >= 199.5, `concurrent request start spacing was ${Math.min(...gaps)}ms`);

      const count = calls.length;
      assertLive(await call('xyz:BTC'), 'xyz:BTC');
      assert.deepEqual(calls.slice(count).map(p => p.type), ['l2Book', 'candleSnapshot']);
      assert.equal(calls.at(-1).req.interval, '1m');
      assert.equal(nativeCalls(calls).length, 0);
    }, { delayMs: 240 });
  });

  await t.test('explicit metadata and EMA caches stay valid through 7999ms and expire at 8000ms', async () => {
    await withMarket(async ({ call, calls, setNow }) => {
      assertLive(await call('xyz:BTC'), 'xyz:BTC');
      assert.equal(calls.length, 8);

      setNow(SETUP_NOW + 7999);
      assertLive(await call('xyz:BTC'), 'xyz:BTC');
      assert.equal(calls.length, 10, 'only book and rolling 1m data are refreshed before expiry');
      assert.deepEqual(metadataCalls(calls), expectedDexMetadata('xyz'));

      setNow(SETUP_NOW + 8000);
      const count = calls.length;
      assertLive(await call('xyz:BTC'), 'xyz:BTC');
      assert.equal(calls.length - count, 8);
      assert.deepEqual(metadataCalls(calls.slice(count)), expectedDexMetadata('xyz'));
      assert.equal(nativeCalls(calls).length, 0);
    });
  });

  await t.test('native and two DEX caches keep same-name prices and candle namespaces separate', async () => {
    await withMarket(async ({ call, calls }) => {
      for (const [coin, mark] of [['BTC', 100], ['xyz:BTC', 200], ['flx:BTC', 300], ['xyz:BTC', 200]]) {
        const res = await call(coin);
        assertLive(res, coin);
        assert.equal(res.body.price.mark, mark);
      }
      assert.deepEqual(metadataCalls(calls), [
        { type: 'metaAndAssetCtxs' }, ...expectedDexMetadata('xyz'),
        { type: 'metaAndAssetCtxs', dex: 'flx' },
      ]);
      assert.equal(calls.length, 24);
      for (const coin of ['BTC', 'xyz:BTC', 'flx:BTC']) {
        assert.equal(calls.filter(p => p.type === 'candleSnapshot' &&
          p.req.coin === coin && p.req.interval !== '1m').length, 4);
      }
    });
  });

  await t.test('an undiscovered explicit DEX stays unresolved without querying native or other DEX metadata', async () => {
    await withMarket(async ({ call, calls }) => {
      assertUnresolved(await call('missing:BTC'), calls);
      assert.deepEqual(calls, [{ type: 'perpDexs' }]);
    });
  });

  await t.test('DEX-list failure retains its existing error behavior without requesting native metadata', async () => {
    await withMarket(async ({ call, calls, failures }) => {
      failures.set('perpDexs', '503');
      const res = await call('xyz:BTC');
      assert.equal(res.statusCode, 500);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.live, false);
      assert.match(res.body.error, /HL 503/);
      assert.deepEqual(calls, [{ type: 'perpDexs' }]);
    });
  });
});
