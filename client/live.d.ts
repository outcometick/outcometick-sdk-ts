// Types for the live stream client, `outcometick/live`. Checked by client/live-types.test.mjs.
// EventEmitter's methods are declared here so that @types/node is not needed.

export type Channel = 'book' | 'bbo' | 'trades' | 'prices';
/** [price, size] as exact decimal strings. */
export type Level = [price: string, size: string];

export interface Subscription {
  assets?: readonly string[];
  intervals?: readonly string[];
  channels?: readonly Channel[];
}

export interface Side { bids: Level[]; asks: Level[] }

/** One market's order book; levels are best first. */
export declare class LiveBook {
  /** The market's slug. */
  readonly market: string;
  readonly seq: number;
  /**
   * The exchange's time and our server's receive time of the last change, in ms. Undefined right
   * after subscribing, until the first change.
   */
  readonly eventTs: number | undefined;
  readonly recvTs: number | undefined;
  readonly up: Side;
  /** The exact mirror of `up`. */
  readonly down: Side;
}

/** Any message; fields beyond these are in docs/specs/live-stream.md. */
export interface Message { type: string; market?: string; [field: string]: unknown }

export interface LiveEvents {
  connected: [url: string];
  /** Books are gone until their next snapshot, and trades in between are missed. */
  disconnected: [info: { url: string; reason: string; retryInMs: number }];
  subscribed: [message: Message];
  /** The request was refused; the previous subscription goes on. */
  refused: [message: Message];
  market: [message: Message];
  book: [book: LiveBook, message: Message];
  /** This market's book is not valid until its next 'book' event. */
  stale: [market: string];
  bbo: [message: Message];
  trade: [message: Message];
  /** One tick of the price the venue settles on, for an asset (channel `prices`). */
  price: [message: Message];
  /** The key was refused or the server ended the connection for good; there is no retry. */
  fatal: [error: Error];
}

export type Venue = 'polymarket' | 'predict' | 'kalshi';

/** One of `venue` and `urls` is required. */
export type LiveStreamOptions = LiveStreamTarget & LiveStreamIdentity;

export type LiveStreamTarget =
  /** The venue to follow. Its host lists every node; one is picked at random for each connection. */
  | { venue: Venue; urls?: undefined }
  /** Servers to follow instead, in order of preference. */
  | { urls: readonly string[]; venue?: undefined };

export interface LiveStreamIdentity {
  /** Defaults to process.env.OT_LIVE_KEY. */
  key?: string;
  /** With several programs on one key, give each its own fixed id. Default: random. */
  clientId?: string;
}

export declare class LiveStream {
  constructor(options: LiveStreamOptions);
  /** By slug. */
  readonly markets: ReadonlyMap<string, Message>;
  /** By slug; only books that are correct right now. */
  readonly books: ReadonlyMap<string, LiveBook>;
  /** Omitted lists mean everything the key allows. */
  subscribe(subscription?: Subscription): void;
  close(): void;
  on<K extends keyof LiveEvents>(event: K, listener: (...args: LiveEvents[K]) => void): this;
  once<K extends keyof LiveEvents>(event: K, listener: (...args: LiveEvents[K]) => void): this;
  off<K extends keyof LiveEvents>(event: K, listener: (...args: LiveEvents[K]) => void): this;
}

/** Exact 1 - p for a decimal string of at most six places. */
export declare function complement(price: string): string;

/** The venues a stream exists for. */
export declare const VENUES: readonly Venue[];
/** A venue's stream URL. */
export declare function venueUrl(venue: Venue): string;
/** Which of a name's addresses to use: random, and not the one that just failed when there is another. */
export declare function pickAddress<T extends { address: string }>(addresses: readonly T[], lastFailed?: string | null, rnd?: () => number): T;
