'use strict';

// Ensure UPSTREAM_PROXY accepts both "http://host:port" and bare "host:port".
function normalizeProxyUrl(raw) {
  const s = (raw || '').trim();
  if (!s) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  return 'http://' + s;
}

// ── Slive configuration (all overridable via environment) ─────────────────────
const PORT = parseInt(process.env.PORT || '8080', 10);

// Upstream egress proxy used to reach the geolocked CDN.
// Example: http://20.235.56.94:8080 or 20.235.56.94:8080 (empty = DIRECT)
const UPSTREAM_PROXY = normalizeProxyUrl(process.env.UPSTREAM_PROXY);

// Source M3U playlist that already carries the hdnea token + required headers.
const SOURCE_PLAYLIST_URL =
  process.env.SOURCE_PLAYLIST_URL ||
  'https://premiumplugx.com/sony2/playlist.php?m3u';

// Browser-like UA used when fetching the source playlist itself.
const SOURCE_FETCH_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  Accept: '*/*',
};

// Optional access token. When set, every relay URL (playlist, manifest, segment)
// is signed with ?token=... and /api, /ch, /x, /live routes require it.
const AUTH_TOKEN = (process.env.AUTH_TOKEN || '').trim();

// Optional externally reachable base (scheme://host[:port]). If empty we derive
// it from each incoming request (handles reverse proxies when trust proxy is on).
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim();

// Force a source refresh if the cache is older than this (minutes).
const SOURCE_REFRESH_MIN = parseInt(process.env.SOURCE_REFRESH_MIN || '20', 10);

// Refresh the source before the hdnea token expires by this margin (ms).
const TOKEN_REFRESH_BEFORE = 15 * 60 * 1000;

// Cache proxied manifest (m3u8) responses for up to this many ms (live media
// playlists with #EXT-X-TARGETDURATION auto-cap to half a target duration so
// segment updates are never delayed). Set 0 to disable.
const MANIFEST_CACHE_TTL = parseInt(process.env.MANIFEST_CACHE_TTL || '2000', 10);

// Cache master -> highest-bandwidth variant URL resolution for this many ms so
// live playlist polls skip re-fetching master.m3u8 on every poll. 0 disables.
const VARIANT_CACHE_TTL = parseInt(process.env.VARIANT_CACHE_TTL || '300000', 10);

// Bounded in-memory LRU cache (MB) for AES-128 keys, init segments, and hot
// media segments so retries / multi-viewer streams are served from RAM. 0 disables.
const SEGMENT_CACHE_MB = parseFloat(process.env.SEGMENT_CACHE_MB || '32');

// TTL (ms) for cached media segments in the bounded LRU (keys live 5x longer).
const SEGMENT_CACHE_TTL = parseInt(process.env.SEGMENT_CACHE_TTL || '12000', 10);

// When a fetched manifest is a *master* playlist (has #EXT-X-STREAM-INF), follow
// the highest-bandwidth variant server-side and return that media playlist
// directly. This skips the extra master->variant round trip in the player.
// Set to "false" to keep the master so the player can choose quality.
const FOLLOW_VARIANT = process.env.FOLLOW_VARIANT !== 'false';

// Honour X-Forwarded-* headers (set false only if Slive is the edge server).
const TRUST_PROXY = process.env.TRUST_PROXY !== 'false';

// Per-upstream-request timeout (ms) when talking to the egress proxy / CDN.
const UPSTREAM_TIMEOUT_MS = parseInt(process.env.UPSTREAM_TIMEOUT_MS || '25000', 10);

// Timeout (ms) for the source playlist fetch. Prevents a slow/unreachable
// provider from hanging the first request; on failure a stale cache is reused.
const SOURCE_FETCH_TIMEOUT_MS = parseInt(
  process.env.SOURCE_FETCH_TIMEOUT_MS || '15000',
  10
);

// Max upstream redirects to follow.
const MAX_REDIRECTS = 4;

module.exports = {
  PORT,
  UPSTREAM_PROXY,
  SOURCE_PLAYLIST_URL,
  SOURCE_FETCH_HEADERS,
  AUTH_TOKEN,
  PUBLIC_URL,
  SOURCE_REFRESH_MIN,
  TOKEN_REFRESH_BEFORE,
  MANIFEST_CACHE_TTL,
  VARIANT_CACHE_TTL,
  SEGMENT_CACHE_MB,
  SEGMENT_CACHE_TTL,
  FOLLOW_VARIANT,
  TRUST_PROXY,
  MAX_REDIRECTS,
  UPSTREAM_TIMEOUT_MS,
  SOURCE_FETCH_TIMEOUT_MS,
  normalizeProxyUrl,
};
