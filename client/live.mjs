// Live stream client, exported as outcometick/live. Follows the first server that answers, moves
// to the next one when a connection is lost, and keeps the order books for you. Like the data
// client it is not for strategies: the sandbox has no network and rejects this import.
// The protocol is docs/specs/live-stream.md.
//
//   import { LiveStream } from 'outcometick/live';
//   const live = new LiveStream({ venue: 'polymarket' });   // key from OT_LIVE_KEY
//   live.on('book', (book) => console.log(book.market, book.up.bids[0], book.up.asks[0]));
//   live.on('trade', console.log);
//   live.on('fatal', (err) => { throw err; });
//   live.subscribe({ assets: ['BTC'], intervals: ['5m'], channels: ['book', 'trades'] });
import { randomUUID } from 'node:crypto';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

// The server ended the connection for good: reconnecting would only repeat it, and for
// `replaced` two programs sharing a key would keep throwing each other out.
const FATAL = new Set(['replaced', 'revoked', 'expired', 'too_many_requests']);
const IDLE_MS = 45_000; // the server pings every 20 s
const MAX_BACKOFF_MS = 15_000;
const STABLE_MS = 30_000; // a connection that lasted this long clears the backoff

/** A venue's stream. The name lists every node of that venue; see pickAddress. */
export const VENUES = ['polymarket', 'predict', 'kalshi'];
export const venueUrl = (venue) => `wss://live-${venue}.outcometick.com/v1/stream`;

/**
 * Which of a name's addresses to connect to: a random one, so clients spread over the nodes,
 * and not the one that just failed when there is another, so a dead node costs one attempt.
 * `rnd` is injectable for the tests.
 */
export function pickAddress(addresses, lastFailed = null, rnd = Math.random) {
  const others = addresses.filter((a) => a.address !== lastFailed);
  // every record may be the address that failed (one node, or the same address listed twice)
  const rest = others.length ? others : addresses;
  return rest[Math.floor(rnd() * rest.length)];
}

/** Exact 1 - p for a decimal string of at most six places. */
export function complement(p) {
  const n = 1_000_000 - Math.round(Number(p) * 1e6);
  return (n / 1e6).toFixed(6).replace(/\.?0+$/, '');
}

/** One market's order book. Levels are [price, size] decimal strings, best first. */
export class LiveBook {
  constructor(market) { this.market = market; this.seq = 0; this.bids = new Map(); this.asks = new Map(); }

  reset(m) { this.bids.clear(); this.asks.clear(); this.#set(m); }

  /** False when a change is missing: the book is wrong and needs a new snapshot. */
  apply(m) {
    if (m.first_seq !== this.seq + 1) return false;
    this.#set(m);
    return true;
  }

  #set(m) {
    for (const [side, levels] of [[this.bids, m.bids], [this.asks, m.asks]]) {
      for (const [price, size] of levels) { if (size === '0') side.delete(price); else side.set(price, size); }
    }
    this.seq = m.seq; this.eventTs = m.event_ts; this.recvTs = m.recv_ts;
  }

  get up() { return { bids: sorted(this.bids, -1), asks: sorted(this.asks, 1) }; }

  /** The Down side is the exact mirror: an Up bid at p is a Down ask at 1 - p. */
  get down() {
    const flip = (levels) => levels.map(([p, s]) => [complement(p), s]);
    const { bids, asks } = this.up;
    return { bids: flip(asks), asks: flip(bids) };
  }
}

const sorted = (side, dir) => [...side].sort((a, b) => dir * (a[0] - b[0]));

export class LiveStream extends EventEmitter {
  #urls; #key; #ws = null; #accepted = null; #pending = []; #openedAt = 0; #next = 0; #failures = 0; #timer = null; #idle = null; #closed = false;
  #id; #at = null; #failedAt = null;

  /**
   * clientId names this program to the connection limit: a new connection takes the place of the
   * old one with the same id. With several programs on one key, give each its own fixed id, or
   * restarting one can end another. The default is random, which only covers reconnects.
   */
  constructor({ venue, urls = VENUES.includes(venue) ? [venueUrl(venue)] : undefined, key = process.env.OT_LIVE_KEY, clientId = randomUUID() } = {}) {
    super();
    if (!Array.isArray(urls) || urls.length === 0) throw new Error(`pass { venue } (one of ${VENUES.join(', ')}) or { urls }`);
    if (!key) throw new Error('no live key: pass { key } or set OT_LIVE_KEY');
    this.#urls = urls; this.#key = key; this.#id = clientId;
    this.markets = new Map(); // slug -> market message
    this.books = new Map(); // slug -> Book; only books that are correct right now
  }

  /**
   * Follow this from now on, on every server. Omitted lists mean everything the key allows.
   * It takes effect at the 'subscribed' event; after 'refused' the previous one goes on.
   */
  subscribe({ assets, intervals, channels } = {}) {
    if (this.#closed) throw new Error('this stream is closed');
    this.#pending.push(JSON.stringify({ op: 'subscribe', assets, intervals, channels }));
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(this.#pending.at(-1));
    else if (!this.#ws && !this.#timer) this.#connect();
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer); clearTimeout(this.#idle);
    this.#ws?.close();
    this.books.clear(); this.markets.clear();
  }

  // Nothing from the previous connection may be mixed with the next one's.
  #clear() {
    const slugs = [...this.books.keys()];
    this.books.clear(); this.markets.clear();
    for (const slug of slugs) this.emit('stale', slug);
  }

  #connect() {
    this.#timer = null;
    if (this.#closed) return;
    const url = this.#urls[this.#next++ % this.#urls.length];
    // The name is resolved again for every connection and one address is picked from all it
    // lists: a node added to the name starts taking clients, a node removed stops, and a node
    // that just failed is passed over. Node hands `all: true` to this when it wants a list.
    const lookup = (host, opts, cb) => dns.lookup(host, { ...opts, all: true }, (err, list) => {
      if (err || !list?.length) return cb(err ?? new Error(`no address for ${host}`));
      const a = pickAddress(list, this.#failedAt);
      this.#at = a.address;
      return opts.all ? cb(null, [a]) : cb(null, a.address, a.family);
    });
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.#key}`, 'x-client-id': this.#id }, handshakeTimeout: 10_000, lookup });
    this.#ws = ws;
    let refused = null;
    const alive = () => { clearTimeout(this.#idle); this.#idle = setTimeout(() => ws.terminate(), IDLE_MS); };
    ws.on('open', () => {
      alive();
      this.#openedAt = Date.now();
      // What worked before, then the latest wish: if that is refused, the first goes on.
      this.#pending = [this.#accepted, this.#pending.at(-1)].filter(Boolean);
      for (const p of this.#pending) ws.send(p);
      this.emit('connected', url);
    });
    ws.on('ping', alive);
    ws.on('message', (data) => { alive(); this.#onMessage(ws, JSON.parse(data)); });
    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401) refused = 'the key was refused (invalid, revoked or expired)';
      res.resume();
      ws.terminate();
    });
    ws.on('error', () => {}); // 'close' always follows
    ws.on('close', (_code, reason) => {
      clearTimeout(this.#idle);
      this.#ws = null;
      if (this.#closed) return;
      const why = reason.toString();
      if (refused || FATAL.has(why)) {
        this.#closed = true;
        this.#clear();
        this.emit('fatal', new Error(refused ?? `the server ended the connection: ${why}`));
        return;
      }
      // The address this attempt used did not hold: the next attempt prefers another.
      this.#failedAt = this.#at;
      if (this.#openedAt && Date.now() - this.#openedAt >= STABLE_MS) this.#failures = 0;
      this.#openedAt = 0;
      // The first retry is immediate: with a second server that is the failover.
      const round = Math.floor(this.#failures++ / this.#urls.length);
      const wait = this.#failures === 1 ? 0 : Math.min(250 * 2 ** round, MAX_BACKOFF_MS) * (0.75 + Math.random() / 2);
      // Before any callback: one of them may call close() or subscribe().
      this.#timer = setTimeout(() => this.#connect(), wait);
      this.#clear();
      this.emit('disconnected', { url, reason: why, retryInMs: Math.round(wait) });
    });
  }

  #onMessage(ws, m) {
    if (ws !== this.#ws || this.#closed) return;
    switch (m.type) {
      case 'subscribed':
        // Everything before this line belongs to the previous subscription.
        this.#accepted = this.#pending.shift() ?? this.#accepted;
        this.#clear();
        this.emit('subscribed', m);
        break;
      case 'market':
        if (m.status === 'closed') { this.markets.delete(m.market); this.books.delete(m.market); } else this.markets.set(m.market, m);
        this.emit('market', m);
        break;
      case 'snapshot': {
        const book = new LiveBook(m.market);
        book.reset(m);
        this.books.set(m.market, book);
        this.emit('book', book, m);
        break;
      }
      case 'delta': {
        const book = this.books.get(m.market);
        if (!book) break;
        if (!book.apply(m)) { ws.terminate(); this.books.delete(m.market); this.emit('stale', m.market); break; }
        this.emit('book', book, m);
        break;
      }
      case 'stale': this.books.delete(m.market); this.emit('stale', m.market); break;
      case 'bbo': this.emit('bbo', m); break;
      case 'trade': this.emit('trade', m); break;
      case 'price': this.emit('price', m); break; // the settlement price, per asset
      case 'error': // e.g. an asset the key does not cover
        this.#pending.shift(); // subscriptions are all this client ever asks for
        this.emit('refused', m);
        break;
      default: break; // new message types may be added
    }
  }
}
