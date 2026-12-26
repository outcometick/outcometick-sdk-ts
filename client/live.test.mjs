import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { LiveStream, complement } from './live.mjs';

const snap = (market, seq = 1) => ({ type: 'snapshot', market, epoch: 'e', seq, bids: [['0.4', '1']], asks: [['0.6', '2']] });

async function server(t, onRequest, onConnection = () => {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(wss, 'listening');
  t.after(() => { for (const c of wss.clients) c.terminate(); wss.close(); });
  const s = { wss, n: 0, times: [], url: `ws://127.0.0.1:${wss.address().port}` };
  wss.on('connection', (ws) => {
    s.n += 1; s.times.push(Date.now());
    const send = (...ms) => { for (const m of ms) ws.send(JSON.stringify(m)); };
    onConnection(ws, send);
    ws.on('message', (d) => onRequest(JSON.parse(d), send, ws));
  });
  return s;
}
const client = (t, s) => { const l = new LiveStream({ urls: [s.url], key: 'k' }); t.after(() => l.close()); return l; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('complement is exact', () => {
  assert.deepEqual(['0.51', '0.001', '0.4', '0.999999'].map(complement), ['0.49', '0.999', '0.6', '0.000001']);
});

test('a snapshot of the old subscription that was still on its way does not survive the switch', async (t) => {
  const s = await server(t, (req, send) => {
    if (req.assets[0] === 'BTC') send({ type: 'subscribed' }, snap('btc'));
    else send(snap('btc', 5), { type: 'subscribed' }, snap('eth'));
  });
  const live = client(t, s);
  live.subscribe({ assets: ['BTC'] });
  await once(live, 'book');
  live.subscribe({ assets: ['ETH'] });
  await new Promise((r) => { live.on('book', (b) => { if (b.market === 'eth') r(); }); });
  assert.deepEqual([...live.books.keys()], ['eth']);
});

test('a refused change keeps the books, and the working subscription across a reconnect', async (t) => {
  const asked = [];
  const s = await server(t, (req, send) => {
    asked.push(req.assets[0]);
    if (req.assets[0] === 'BTC') send({ type: 'subscribed' }, snap('btc'));
    else send({ type: 'error', code: 'bad_subscription' });
  });
  const live = client(t, s);
  live.subscribe({ assets: ['BTC'] });
  await once(live, 'book');
  live.subscribe({ assets: ['NOPE'] });
  await once(live, 'refused');
  assert.deepEqual([...live.books.keys()], ['btc']);
  for (const c of s.wss.clients) c.terminate();
  await once(live, 'book');
  assert.deepEqual(asked, ['BTC', 'NOPE', 'BTC']);
});

test('a malformed request does not spoil the next one', async (t) => {
  const asked = [];
  const s = await server(t, (req, send) => {
    asked.push(req.assets);
    if (Array.isArray(req.assets)) send({ type: 'subscribed' }, snap('eth'));
    else send({ type: 'error', code: 'bad_request' });
  });
  const live = client(t, s);
  live.subscribe({ assets: 'ETH' });
  await once(live, 'refused');
  live.subscribe({ assets: ['ETH'] });
  await once(live, 'book');
  for (let i = 0; i < 2; i += 1) {
    for (const c of s.wss.clients) c.terminate();
    await once(live, 'book');
  }
  assert.deepEqual(asked, ['ETH', ['ETH'], ['ETH'], ['ETH']]);
});

test('a missing change withdraws the book and reconnects', async (t) => {
  const s = await server(t, (_r, send) => send({ type: 'subscribed' }, snap('btc'), ...(s.n === 1 ? [{ type: 'delta', market: 'btc', first_seq: 3, seq: 3, bids: [], asks: [] }] : [])));
  const live = client(t, s);
  let times;
  live.once('book', (b) => { times = [b.eventTs, b.recvTs]; });
  live.subscribe();
  await once(live, 'stale');
  assert.deepEqual(times, [undefined, undefined]); // a first snapshot has none
  assert.equal(live.books.size, 0);
  await once(live, 'book');
  assert.equal(s.n, 2);
});

test('a server that drops everyone right after the snapshot is not hammered', async (t) => {
  const s = await server(t, (_r, send, ws) => { send({ type: 'subscribed' }, snap('btc')); ws.close(1012, 'restarting'); });
  const live = client(t, s);
  live.subscribe();
  await sleep(2000);
  live.close();
  // 0, 0, then about 0.5, 1, 2 s
  assert.ok(s.n >= 3 && s.n <= 5, `${s.n} connections in 2 s`);
});

test('close() and subscribe() inside a callback do what they say', async (t) => {
  const s = await server(t, (_r, send, ws) => { send({ type: 'subscribed' }, snap('btc')); ws.close(1012, 'restarting'); });
  const closing = client(t, s);
  closing.on('disconnected', () => closing.close());
  closing.subscribe();
  await once(closing, 'disconnected');
  await sleep(300);
  assert.equal(s.n, 1, 'reconnected after close()');
  assert.throws(() => closing.subscribe(), /closed/);

  const s3 = await server(t, (_r, send) => send({ type: 'subscribed' }, { type: 'market', market: 'btc', status: 'open' }, snap('btc')));
  const early = client(t, s3);
  early.on('subscribed', () => early.close());
  early.on('book', () => assert.fail('a book after close()'));
  early.subscribe();
  await once(early, 'subscribed');
  await sleep(100);
  assert.equal(early.books.size + early.markets.size, 0);

  const s2 = await server(t, (_r, send) => send({ type: 'subscribed' }, snap('btc')), (ws) => { if (s2.n === 1) setTimeout(() => ws.terminate(), 50); });
  const again = client(t, s2);
  again.on('stale', () => again.subscribe({ assets: ['ETH'] }));
  again.subscribe();
  await sleep(500);
  assert.equal(s2.wss.clients.size, 1, 'opened two connections');
});

// ---- several nodes behind one name ----
import { pickAddress, venueUrl, VENUES } from './live.mjs';

test('a venue names its host, and urls are still accepted', () => {
  assert.equal(venueUrl('kalshi'), 'wss://live-kalshi.outcometick.com/v1/stream');
  assert.deepEqual(VENUES, ['polymarket', 'predict', 'kalshi']);
  assert.throws(() => new LiveStream({ key: 'k' }), /venue/);
  assert.throws(() => new LiveStream({ venue: 'nowhere', key: 'k' }), /venue/);
  new LiveStream({ venue: 'predict', key: 'k' }).close();
  new LiveStream({ urls: ['ws://127.0.0.1:1/v1/stream'], key: 'k' }).close();
});

test('pickAddress spreads over the nodes and passes over the one that just failed', () => {
  const list = ['10.0.0.1', '10.0.0.2', '10.0.0.3'].map((address) => ({ address, family: 4 }));
  const seen = new Set();
  for (let i = 0; i < 300; i += 1) seen.add(pickAddress(list).address);
  assert.equal(seen.size, 3, 'every node gets clients');
  for (let i = 0; i < 100; i += 1) assert.notEqual(pickAddress(list, '10.0.0.2').address, '10.0.0.2');
  assert.equal(pickAddress(list, null, () => 0).address, '10.0.0.1');
  assert.equal(pickAddress(list, null, () => 0.999).address, '10.0.0.3');
  // the only node is used even right after it failed: there is nowhere else to go
  assert.equal(pickAddress([list[0]], '10.0.0.1').address, '10.0.0.1');
});

test('pickAddress never comes back empty: one failed address listed twice is still used', () => {
  const twice = [{ address: '10.0.0.9', family: 4 }, { address: '10.0.0.9', family: 4 }];
  assert.equal(pickAddress(twice, '10.0.0.9').address, '10.0.0.9');
});
