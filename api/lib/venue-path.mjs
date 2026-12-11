// Archive venue classification, separate from scope.mjs download permissions.
// Keep entitlement code out of the published SDK dependency graph.
// scope.mjs re-exports this function for compatibility.

/** The venue a given archive path belongs to. */
export function venueOfPath(filePath) {
  const segs = String(filePath).toLowerCase().split('/');
  if (segs.includes('predict-fun')) return 'predict';
  if (segs.includes('kalshi')) return 'kalshi';
  return 'polymarket';
}

/**
 * A Kalshi file that shows the day was actually collected: an order book, trades or the
 * index. The exporter publishes the gaps file (and a markets list, possibly empty) even for
 * a day it collected nothing. One rule for what a day can be sold for
 * (mirror-catalog.mjs kalshiDayServable) and what the settlement statistics count (asset-stats.mjs).
 */
export function isKalshiCollectedPath(filePath) {
  return /^data\/kalshi\/(orderbook|trades|index|index5hz)\//.test(String(filePath));
}
