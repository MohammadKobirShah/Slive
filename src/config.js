'use strict';

// ── Slive configuration (all overridable via environment) ─────────────────────
const PORT = parseInt(process.env.PORT || '8080', 10);

// Upstream egress proxy used to reach the geolocked CDN.
// Example: http://20.235.56.94:8080  (leave empty for DIRECT / local testing)
const UPSTREAM_PROXY = (process.env.UPSTREAM_PROXY || '').trim();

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
// is signed with ?token=... and /api, /ch, /x routes require it.
const AUTH_TOKEN = (process.env.AUTH_TOKEN || '').trim();

// Optional externally reachable base (scheme://host[:port]). If empty we derive
// it from each incoming request (handles reverse proxies when trust proxy is on).
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim();

// Force a source refresh if the cache is older than this (minutes).
const SOURCE_REFRESH_MIN = parseInt(process.env.SOURCE_REFRESH_MIN || '20', 10);

// Refresh the source before the hdnea token expires by this margin (ms).
const TOKEN_REFRESH_BEFORE = 15 * 60 * 1000;

// Cache proxied manifest (m3u8) responses for this many ms to avoid hammering
// the CDN while players poll live playlists. Set 0 to disable.
const MANIFEST_CACHE_TTL = parseInt(process.env.MANIFEST_CACHE_TTL || '5000', 10);

// When a fetched manifest is a *master* playlist (has #EXT-X-STREAM-INF), follow
// the highest-bandwidth variant server-side and return that media playlist
// directly. This skips the extra master->variant round trip in the player.
// Set to "false" to keep the master so the player can choose quality.
const FOLLOW_VARIANT = process.env.FOLLOW_VARIANT !== 'false';

// Honour X-Forwarded-* headers (set false only if Slive is the edge server).
const TRUST_PROXY = process.env.TRUST_PROXY !== 'false';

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
  FOLLOW_VARIANT,
  TRUST_PROXY,
  MAX_REDIRECTS,
};
