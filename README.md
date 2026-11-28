# Slive — IPTV Relay / Proxy

A self-hosted relay for geolocked HLS IPTV channels (e.g. SonyLIV via
`premiumplugx.com`). Slive pulls a provider M3U, rewrites every channel to a
local URL, and proxies the `master.m3u8`, variant playlists and `.ts`/`.m4s`
segments **through an upstream egress proxy** (e.g. `20.235.56.94:8080`) with
the headers the CDN requires (`User-Agent`, `Referer`, `Origin`, `Cookie`).

```
   Player / VLC / TiviMate / hls.js
            │  /playlist.m3u  (channel URLs rewritten to your host)
            ▼
        ┌─────────┐   upstream HTTP proxy    ┌──────────────────┐
        │  Slive  │ ───────────────────────▶ │ geolocked CDN    │
        │  relay  │  (hdnea token + headers) │ dishmt.slivcdn…  │
        └─────────┘                          └──────────────────┘
```

## Features
- Rewrites a provider playlist into a single combined M3U for any IPTV player.
- Proxies **manifests and segments** through an upstream proxy (HTTP or SOCKS
  not needed — it uses the proxy's `CONNECT` for HTTPS targets).
- Handles **AES‑128 encrypted HLS**: `#EXT-X-KEY` (and `#EXT-X-MEDIA` subtitles,
  `#EXT-X-I-FRAME-STREAM-INF`) URIs are rewritten through the relay too, so the
  decryption key and subtitle/iframe tracks are fetched with the same headers
  (hdnea cookie etc.) via the egress proxy.
- **Follows the master → variant server‑side** (default on): when a channel's
  `master.m3u8` advertises variants, Slive picks the highest‑bandwidth video
  variant (while preserving external `#EXT-X-MEDIA:TYPE=AUDIO` tracks for
  demuxed multi-audio channels) and caches the variant resolution so subsequent
  live polls take **1 upstream hop** instead of 2. Set `FOLLOW_VARIANT=false` to
  pass the master through unchanged.
- **High-speed, zero-stall architecture**:
  - Persistent `keepAlive` LIFO TLS proxy tunnels (`TCP_NODELAY`) with automatic
    retry on idle socket resets.
  - Singleflight manifest coalescing + `#EXT-X-TARGETDURATION`-aware adaptive
    manifest cache + stale-on-error fallback.
  - Bounded RAM `ByteLRU` cache for AES-128 keys, init maps, and hot `.ts`/`.m4s`
    segments (with `HTTP 206 Range` and instant `HEAD` abort).
  - Stale-While-Revalidate source refresh + automatic `401`/`403` `hdnea` token
    self-healing + unencoded Akamai `~/*=` query preservation.
  - Startup warmup of source playlist and channel manifests.
- Auto-refreshes the provider playlist before the `hdnea` token expires
  (parses the `Token Exp` line) so streams don't die after 8h.
- Built-in **web player** (hls.js with Web Worker demux, hover-prefetch, and
  automatic media/network recovery).
- Permanent token-free channel endpoints (`/live/<id>.m3u8`) alongside `/ch/<id>/…`.
- Optional `?token=` access protection.
- Streams segments (no buffering) and caches manifests briefly.

## Quick start

```bash
npm install
cp .env.example .env      # set UPSTREAM_PROXY + SOURCE_PLAYLIST_URL
npm start
```

- Web UI / player:        http://localhost:8080/
- Combined playlist:      http://localhost:8080/playlist.m3u
- Channel list (JSON):    http://localhost:8080/api/channels
- Health:                 http://localhost:8080/api/health
- **Self-test** (run on your host to confirm the egress proxy works):
  http://localhost:8080/api/selftest

### Play in VLC / TiviMate / Kodi
Add `http://<your-host>:8080/playlist.m3u` as a network playlist. Each channel
URL points back at Slive, which proxies the real stream through your upstream
proxy.

### Docker
```bash
docker compose up -d --build
# or
docker build -t slive . && docker run -d -p 8080:8080 \
  -e UPSTREAM_PROXY=http://20.235.56.94:8080 \
  -e SOURCE_PLAYLIST_URL=https://premiumplugx.com/sony2/playlist.php?m3u \
  slive
```

## Configuration
See `.env.example`. Key vars:

| Var | Default | Notes |
|-----|---------|-------|
| `PORT` | `8080` | Listen port |
| `UPSTREAM_PROXY` | _(empty = direct)_ | HTTP proxy used to reach the CDN (e.g. `http://20.235.56.94:8080`) |
| `SOURCE_PLAYLIST_URL` | `https://premiumplugx.com/sony2/playlist.php?m3u` | Provider M3U |
| `AUTH_TOKEN` | _(empty)_ | When set, signs every URL and gates `/api`,`/ch`,`/x` |
| `PUBLIC_URL` | _(auto from request)_ | External base when behind a reverse proxy |
| `MANIFEST_CACHE_TTL` | `2000` (ms) | Manifest cache cap (auto-adapts to `0.5 * TARGETDURATION` on live playlists); `0` disables |
| `VARIANT_CACHE_TTL` | `300000` (ms) | Caches `master.m3u8` → best variant URL so live polls skip master re-fetch |
| `SEGMENT_CACHE_MB` | `32` (MB) | Bounded RAM LRU for AES-128 keys, init maps & hot segments; `0` disables |
| `FOLLOW_VARIANT` | `true` | Follow master→variant server-side (skip player round trip); `false` to keep master |
| `SOURCE_REFRESH_MIN` | `20` | Background-refresh source after N minutes (Stale-While-Revalidate) |
| `UPSTREAM_TIMEOUT_MS` | `25000` (ms) | Connect / stream idle timeout per upstream request |
| `SOURCE_FETCH_TIMEOUT_MS` | `15000` (ms) | Provider playlist fetch timeout (falls back to stale cache) |
| `TRUST_PROXY` | `true` | Honour `X-Forwarded-*` (set `false` at the edge) |

## How the proxying works
1. Slive fetches the provider M3U and parses each `#EXTINF` + its
   `#EXTVLCOPT`/`#EXTHTTP` headers (UA, Referer, Origin, hdnea cookie).
2. It exposes each channel at `/ch/<id>/<original-path>/master.m3u8?hdnea=…`.
3. When a player fetches that, Slive requests the real manifest **through
   `UPSTREAM_PROXY`** with the required headers, rewrites the internal
   variant/segment URLs back to `/ch/<id>/…`, and streams segments through.
4. Cross-origin resources (keys, subtitles) are proxied via `/x/<id>/…`.

## Verifying your egress proxy
The upstream proxy (e.g. `20.235.56.94:8080`) is typically **IP-allowlisted**
to your relay/VPS host, so it will reject connections from other networks.
That's expected. To confirm it works from the machine running Slive:

```bash
curl -s http://localhost:8080/api/selftest | jq
# { "ok": true, "proxy": "http://20.235.56.94:8080", "httpStatus": 200, ... }
```

If `ok` is `false`, the proxy is unreachable / not allowlisted for this host, or
the `hdnea` token has expired (Slive refreshes the source automatically).

## Tests
```bash
npm test               # runs all 9 unit + e2e + proxy + AES + cache + auth + deep suites
npm run test:e2e       # basic relay chain against a mock CDN
```

## Disclaimer
For personal use with services you are authorised to access. Respect the
content provider's terms and applicable law.
