import test from 'node:test';
import assert from 'node:assert/strict';

let serial = 0;
const context = { markPx: '100', oraclePx: '100', funding: '0',
  openInterest: '100', dayNtlVlm: '1000000', premium: '0' };

async function observe(coin, { native = ['BTC'], xyz = ['xyz:BTC'],
  flx = ['flx:BTC'], failedDex = null } = {}) {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, options) => {
    const p = JSON.parse(options.body);
    calls.push(p);
    let data;
    if (p.type === 'metaAndAssetCtxs') {
      if (p.dex === failedDex) return new Response('unavailable', { status: 503 });
      const names = !p.dex ? native : p.dex === 'xyz' ? xyz : flx;
      data = [{ universe: names.map(name => ({ name })) }, names.map(() => context)];
    } else if (p.type === 'perpDexs') data = [{ name: 'xyz' }, { name: 'flx' }];
    else if (p.type === 'l2Book') data = { time: Date.now(),
      levels: [[{ px: '99', sz: '100' }], [{ px: '101', sz: '100' }]] };
    else if (p.type === 'candleSnapshot') data = [];
    else throw new Error(`unexpected request: ${p.type}`);
    return new Response(JSON.stringify(data), { status: 200 });
  };
  try {
    const handler = (await import(`../api/signal.js?identity=${++serial}`)).default;
    const res = { statusCode: 200, setHeader() {},
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; } };
    await handler({ url: `/api/signal?coin=${encodeURIComponent(coin)}` }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    return { body: res.body, calls };
  } finally { globalThis.fetch = previous; }
}

function assertNoMarketData(calls) {
  assert.equal(calls.some(p => ['l2Book', 'candleSnapshot'].includes(p.type)), false);
}

test('explicit DEX identity is never replaced by a same-name market', async t => {
  await t.test('qualified market cannot resolve to native BTC', async () => {
    const { body, calls } = await observe('xyz:BTC');
    assert.equal(body.market.bookCoin, 'xyz:BTC');
    assert.equal(body.technicalAnalysis.coin, 'xyz:BTC');
    assert.ok(calls.filter(p => p.type === 'l2Book' || p.type === 'candleSnapshot')
      .every(p => (p.coin ?? p.req.coin) === 'xyz:BTC'));
  });
  await t.test('qualified market cannot resolve to another DEX before its own', async () => {
    const { body } = await observe('flx:BTC', { native: [] });
    assert.equal(body.market.bookCoin, 'flx:BTC');
  });
  await t.test('missing requested market never falls back to a native or other DEX', async () => {
    const { body, calls } = await observe('flx:BTC', { flx: [] });
    assert.equal(body.live, false);
    assertNoMarketData(calls);
  });
  await t.test('requested DEX failure cannot select another DEX', async () => {
    const { body, calls } = await observe('xyz:BTC', { failedDex: 'xyz' });
    assert.equal(body.live, false);
    assertNoMarketData(calls);
  });
  await t.test('contradictory qualified metadata is not trusted', async () => {
    const { body, calls } = await observe('xyz:BTC', { xyz: ['flx:BTC'] });
    assert.equal(body.live, false);
    assertNoMarketData(calls);
  });
  await t.test('unqualified native priority is unchanged', async () => {
    const { body, calls } = await observe('BTC');
    assert.equal(body.market.bookCoin, 'BTC');
    assert.equal(calls.some(p => p.type === 'perpDexs'), false);
  });
  await t.test('unqualified HIP-3 lookup and prefix-free metadata remain supported', async () => {
    const { body } = await observe('BTC', { native: [], xyz: ['BTC'] });
    assert.equal(body.market.bookCoin, 'xyz:BTC');
  });
});
