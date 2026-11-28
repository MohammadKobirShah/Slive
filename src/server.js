'use strict';

const path = require('path');
const zlib = require('zlib');
const express = require('express');
const config = require('./config');
const {
  PORT,
  UPSTREAM_PROXY,
  AUTH_TOKEN,
  PUBLIC_URL,
  TRUST_PROXY,
  MANIFEST_CACHE_TTL,
  VARIANT_CACHE_TTL,
  SEGMENT_CACHE_MB,
  SEGMENT_CACHE_TTL,
  FOLLOW_VARIANT,
} = config;
const playlist = require('./playlist');
const { upstreamRequest, readBuffer, readText } = require('./upstream');
const { rewriteManifest, isManifest } = require('./rewrite');

const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY) app.set('trust proxy', true);

// ── bounded LRU caches ─────────────────────────────────────────────────────────
const MAX_MANIFEST_ENTRIES = 500;
const STALE_MANIFEST_GRACE_MS = 15000;
const manifestCache = new Map(); // key -> { exp, staleUntil, body, base }
const variantResolutionCache = new Map(); // masterKey -> { exp, variantUrl }
const inflightManifests = new Map(); // key -> Promise<{ body, base, stale }>
const channelCookies = new Map(); // channel.id -> Map(cookieName -> cookieVal)

const MAX_SEGMENT_CACHE_BYTES = Math.max(0, Math.floor(SEGMENT_CACHE_MB * 1024 * 1024));
const MAX_SEGMENT_ITEM_BYTES = 4 * 1024 * 1024; // 4 MB max single item

class ByteLRU {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.bytes = 0;
    this.map = new Map(); // key -> { exp, buf, headers }
  }
  get(key) {
    if (this.maxBytes <= 0) return null;
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.exp <= Date.now()) {
      this.bytes -= entry.buf.length;
      this.map.delete(key);
      return null;
    }
    // Promote MRU
    this.map.delete(key);
    this.map.set(key, entry);
    return entry;
  }
  set(key, buf, headers, ttlMs) {
    if (this.maxBytes <= 0 || ttlMs <= 0) return;
    if (!buf || !buf.length || buf.length > MAX_SEGMENT_ITEM_BYTES || buf.length > this.maxBytes) {
      return;
    }
    const existing = this.map.get(key);
    if (existing) {
      this.bytes -= existing.buf.length;
      this.map.delete(key);
    }
    while (this.bytes + buf.length > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value;
      const oldest = this.map.get(oldestKey);
      this.bytes -= oldest.buf.length;
      this.map.delete(oldestKey);
    }
    this.map.set(key, { exp: Date.now() + ttlMs, buf, headers });
    this.bytes += buf.length;
  }
  sweep() {
    const now = Date.now();
    for (const [k, v] of this.map) {
      if (v.exp <= now) {
        this.bytes -= v.buf.length;
        this.map.delete(k);
      }
    }
  }
}

const segmentCache = new ByteLRU(MAX_SEGMENT_CACHE_BYTES);

function setBoundedMap(map, key, value, maxEntries) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(key, value);
}

// Build a cache key that ignores rotating auth tokens (hdnea/hdntl/token) while
// preserving meaningful query params (e.g. ?track=audio, ?sn=102).
function cacheKeyForUrl(channelId, urlStr) {
  const qIdx = urlStr.indexOf('?');
  if (qIdx === -1) return (channelId || '') + '|' + urlStr;
  const base = urlStr.slice(0, qIdx);
  const rawQ = urlStr.slice(qIdx + 1);
  const kept = rawQ
    .split('&')
    .filter(
      (p) =>
        p !== '' &&
        !p.startsWith('hdnea=') &&
        !p.startsWith('hdntl=') &&
        !p.startsWith('token=')
    )
    .join('&');
  return (channelId || '') + '|' + base + (kept ? '?' + kept : '');
}

function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL.replace(/\/$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

// ── global CORS + fast OPTIONS preflight ───────────────────────────────────────
function corsHeaders(res) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.set(
    'Access-Control-Allow-Headers',
    'Range, Authorization, X-Token, Content-Type, Accept, Origin'
  );
  res.set(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Accept-Ranges, X-Slive-Cache'
  );
}

app.use((req, res, next) => {
  corsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

// ── auth middleware ────────────────────────────────────────────────────────────
function requireToken(req, res, next) {
  if (!AUTH_TOKEN) return next();
  const q = req.query.token;
  const h = req.get('x-token');
  const auth = req.get('authorization') || '';
  const bearer = auth.toLowerCase().startsWith('bearer ')
    ? auth.slice(7).trim()
    : null;
  const provided = q || h || bearer;
  if (provided && provided === AUTH_TOKEN) return next();
  res.status(403).json({ error: 'missing_or_invalid_token' });
}

// ── query & cookie helpers (preserve Akamai ~ / * = characters verbatim!) ─────
function stripAuthTokenQuery(rawQuery) {
  if (!rawQuery) return '';
  return rawQuery
    .split('&')
    .filter((p) => p !== '' && p !== 'token' && !p.startsWith('token='))
    .join('&');
}

// Replace an expired/stale hdnea=... query param (or inject it on the channel's
// master path) with the latest hdnea token from the refreshed source playlist.
function syncChannelQuery(pathname, rawQuery, channel) {
  const clean = stripAuthTokenQuery(rawQuery);
  const freshHdnea = channel && channel.hdneaParam;
  if (!freshHdnea) return clean;

  if (clean) {
    const parts = clean.split('&');
    let replaced = false;
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].startsWith('hdnea=')) {
        parts[i] = freshHdnea;
        replaced = true;
      }
    }
    if (replaced) return parts.join('&');
  }

  if (channel.masterPathname && pathname === channel.masterPathname) {
    return clean ? `${clean}&${freshHdnea}` : freshHdnea;
  }
  return clean;
}

function captureSetCookies(channelId, resHeaders) {
  const setCookie = resHeaders && resHeaders['set-cookie'];
  if (!channelId || !setCookie || !setCookie.length) return;
  let jar = channelCookies.get(channelId);
  if (!jar) {
    if (channelCookies.size >= 200) {
      channelCookies.delete(channelCookies.keys().next().value);
    }
    jar = new Map();
    channelCookies.set(channelId, jar);
  }
  const list = Array.isArray(setCookie) ? setCookie : [setCookie];
  for (const raw of list) {
    const pair = String(raw).split(';')[0].trim();
    const eq = pair.indexOf('=');
    if (eq > 0) {
      jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
}

function buildOutboundHeaders(channel, rangeHeader) {
  const liveCh = (channel && playlist.peekChannel(channel.id)) || channel;
  const headers = { ...liveCh.headers };
  const jar = channelCookies.get(liveCh.id);
  if (jar && jar.size > 0) {
    const merged = new Map();
    if (headers.cookie) {
      for (const part of String(headers.cookie).split(';')) {
        const p = part.trim();
        const eq = p.indexOf('=');
        if (eq > 0) merged.set(p.slice(0, eq).trim(), p.slice(eq + 1).trim());
      }
    }
    for (const [k, v] of jar) {
      // Keep channel's fresh hdnea cookie authoritative unless missing.
      if (k === 'hdnea' && merged.has('hdnea')) continue;
      merged.set(k, v);
    }
    headers.cookie = Array.from(merged.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
  if (rangeHeader) headers['range'] = rangeHeader;
  return headers;
}

function isForbiddenTarget(u) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
  const h = u.hostname.toLowerCase();
  if (
    h === '169.254.169.254' ||
    h === 'metadata.google.internal' ||
    h === '[fd00:ec2::254]'
  ) {
    return true;
  }
  return false;
}

// ── HLS master -> variant resolution ───────────────────────────────────────────
function isMasterPlaylist(body) {
  return /#EXT-X-STREAM-INF:/.test(body);
}

function isAudioOnlyStreamInf(line) {
  if (/RESOLUTION=\d+x\d+/i.test(line)) return false;
  const cm = line.match(/CODECS="([^"]+)"/i);
  if (!cm) return false;
  const codecs = cm[1].toLowerCase();
  const hasVideo = /(avc1|hvc1|hev1|vp09|vp8|av01|mp4v|dvh1|dvhe)/.test(codecs);
  const hasAudio = /(mp4a|ac-3|ec-3|opus|flac|vorbis)/.test(codecs);
  return hasAudio && !hasVideo;
}

// Parse variants from a master playlist, picking the highest-BANDWIDTH video
// variant (never confused by AVERAGE-BANDWIDTH=...). Also detects whether the
// chosen variant relies on an external #EXT-X-MEDIA:TYPE=AUDIO URI="..." track:
//  - If muxed (no external audio URI), returns { mode: 'follow', variantUrl }.
//  - If demuxed external audio is present, returns { mode: 'prune', body } with
//    only the winning variant + #EXT-X-MEDIA preserved so audio is never lost!
function resolveMasterVariant(body, baseUrlStr) {
  const lines = body.split(/\r?\n/);
  const variants = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const bwMatch =
      line.match(/(?:^|[:,])BANDWIDTH=(\d+)/i) ||
      line.match(/AVERAGE-BANDWIDTH=(\d+)/i);
    const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
    const audioMatch = line.match(/(?:^|[:,])AUDIO="([^"]+)"/i);
    const audioGroup = audioMatch ? audioMatch[1] : null;
    const audioOnly = isAudioOnlyStreamInf(line);

    let j = i + 1;
    while (j < lines.length && (lines[j].startsWith('#') || lines[j].trim() === '')) {
      if (lines[j].startsWith('#EXT-X-STREAM-INF:')) break;
      j++;
    }
    if (j >= lines.length || lines[j].startsWith('#')) continue;
    variants.push({
      infIdx: i,
      uriIdx: j,
      uri: lines[j].trim(),
      bw,
      audioGroup,
      audioOnly,
    });
  }

  if (!variants.length) return null;

  const candidates = variants.some((v) => !v.audioOnly)
    ? variants.filter((v) => !v.audioOnly)
    : variants;

  let best = candidates[0];
  for (const v of candidates) {
    if (v.bw >= best.bw) best = v;
  }

  // Check if master declares external demuxed #EXT-X-MEDIA:TYPE=AUDIO with URI=
  const hasExternalAudio = lines.some((l) => {
    if (!l.startsWith('#EXT-X-MEDIA:')) return false;
    if (!/(?:^|[:,])TYPE=AUDIO(?:[,$]|$)/i.test(l)) return false;
    if (!/(?:^|[:,])URI=/i.test(l)) return false;
    if (best.audioGroup) {
      const gm = l.match(/(?:^|[:,])GROUP-ID="([^"]+)"/i);
      if (gm && gm[1] !== best.audioGroup) return false;
    }
    return true;
  });

  if (hasExternalAudio) {
    const dropLines = new Set();
    for (const v of variants) {
      if (v !== best) {
        dropLines.add(v.infIdx);
        dropLines.add(v.uriIdx);
      }
    }
    const pruned = lines.filter((_, idx) => !dropLines.has(idx)).join('\n');
    return { mode: 'prune', body: pruned, variantUrl: null };
  }

  try {
    return {
      mode: 'follow',
      variantUrl: new URL(best.uri, baseUrlStr).toString(),
      body: null,
    };
  } catch {
    return null;
  }
}

function selectVariant(body, baseUrlStr) {
  const res = resolveMasterVariant(body, baseUrlStr);
  if (!res) return null;
  if (res.mode === 'follow') return res.variantUrl;
  return null;
}

// Compute adaptive manifest TTL: respects MANIFEST_CACHE_TTL while capping live
// media playlists with #EXT-X-TARGETDURATION to half a target duration (min 500ms)
// so players polling for new segments never experience buffer starvation.
function effectiveManifestTtl(body) {
  if (MANIFEST_CACHE_TTL <= 0) return 0;
  if (/#EXT-X-ENDLIST/.test(body)) return MANIFEST_CACHE_TTL;
  const m = body.match(/#EXT-X-TARGETDURATION:(\d+(?:\.\d+)?)/i);
  if (m) {
    const tdMs = parseFloat(m[1]) * 1000;
    if (tdMs > 0) {
      return Math.min(MANIFEST_CACHE_TTL, Math.max(500, Math.floor(tdMs * 0.5)));
    }
  }
  return MANIFEST_CACHE_TTL;
}

// ── upstream fetch with automatic 401/403 token-refresh self-healing ───────────
let lastTokenHealAt = 0;
const TOKEN_HEAL_COOLDOWN_MS = 30000;

async function fetchWithTokenHeal(channel, urlStr, rangeHeader) {
  const headers = buildOutboundHeaders(channel, rangeHeader);
  let resUp = await upstreamRequest(urlStr, headers, 'GET');
  captureSetCookies(channel.id, resUp.headers);

  if (
    (resUp.statusCode === 401 || resUp.statusCode === 403) &&
    Date.now() - lastTokenHealAt > TOKEN_HEAL_COOLDOWN_MS
  ) {
    lastTokenHealAt = Date.now();
    try {
      const fresh = await playlist.getChannels(true);
      const freshCh = fresh && fresh.byId && fresh.byId.get(channel.id);
      if (freshCh) {
        let retryUrl = urlStr;
        let pathname = '';
        try {
          pathname = new URL(urlStr).pathname;
        } catch {
          /* ignore */
        }
        if (freshCh.hdneaParam) {
          const qIdx = urlStr.indexOf('?');
          const rawQ = qIdx === -1 ? '' : urlStr.slice(qIdx + 1);
          const basePart = qIdx === -1 ? urlStr : urlStr.slice(0, qIdx);
          const synced = syncChannelQuery(pathname, rawQ, freshCh);
          retryUrl = basePart + (synced ? '?' + synced : '');
        }
        resUp.resume(); // drain rejected response before replacing
        variantResolutionCache.clear();
        const retryHeaders = buildOutboundHeaders(freshCh, rangeHeader);
        resUp = await upstreamRequest(retryUrl, retryHeaders, 'GET');
        captureSetCookies(freshCh.id, resUp.headers);
      }
    } catch {
      /* if force-refresh failed, keep original resUp intact for caller */
    }
  }
  return resUp;
}

// ── manifest fetch + singleflight + cache + stale-on-error ────────────────────
async function fetchManifestUncached(channel, urlStr, key) {
  const now = Date.now();

  // Fast path: if we already resolved master -> variantUrl recently, fetch the
  // live variant playlist directly in 1 upstream hop instead of 2 sequential hops!
  if (FOLLOW_VARIANT && VARIANT_CACHE_TTL > 0) {
    const vCached = variantResolutionCache.get(key);
    if (vCached && vCached.exp > now) {
      try {
        const vRes = await fetchWithTokenHeal(channel, vCached.variantUrl, null);
        if (vRes.statusCode < 400) {
          const vBody = await readText(vRes);
          const vBase = vRes.finalUrl || vCached.variantUrl;
          return { body: vBody, base: vBase };
        }
        vRes.resume();
      } catch {
        /* variant URL rotated or failed; invalidate and re-resolve via master */
      }
      variantResolutionCache.delete(key);
    } else if (vCached) {
      variantResolutionCache.delete(key);
    }
  }

  const resUp = await fetchWithTokenHeal(channel, urlStr, null);
  if (resUp.statusCode >= 400) {
    const code = resUp.statusCode;
    resUp.resume();
    const err = new Error('upstream ' + code);
    err.httpStatus = code;
    throw err;
  }

  let body = await readText(resUp);
  let base = resUp.finalUrl || urlStr;

  if (FOLLOW_VARIANT && isMasterPlaylist(body)) {
    const plan = resolveMasterVariant(body, base);
    if (plan && plan.mode === 'prune') {
      body = plan.body;
    } else if (plan && plan.mode === 'follow' && plan.variantUrl) {
      try {
        const vRes = await fetchWithTokenHeal(channel, plan.variantUrl, null);
        if (vRes.statusCode < 400) {
          body = await readText(vRes);
          base = vRes.finalUrl || plan.variantUrl;
          if (VARIANT_CACHE_TTL > 0) {
            setBoundedMap(
              variantResolutionCache,
              key,
              { exp: Date.now() + VARIANT_CACHE_TTL, variantUrl: base },
              MAX_MANIFEST_ENTRIES
            );
          }
        } else {
          vRes.resume();
        }
      } catch {
        /* fall back to returning the master as-is */
      }
    }
  }

  return { body, base };
}

async function getManifest(channel, urlStr) {
  const key = cacheKeyForUrl(channel.id, urlStr);
  const now = Date.now();
  const prev = manifestCache.get(key);

  if (MANIFEST_CACHE_TTL > 0 && prev && prev.exp > now) {
    // Promote MRU
    manifestCache.delete(key);
    manifestCache.set(key, prev);
    return {
      body: prev.body,
      base: prev.base,
      rewritten: prev.rewritten,
      hit: true,
      stale: false,
    };
  }

  let pending = inflightManifests.get(key);
  if (pending) {
    const shared = await pending;
    return {
      body: shared.body,
      base: shared.base,
      rewritten: shared.rewritten,
      hit: true,
      stale: !!shared.stale,
    };
  }

  pending = (async () => {
    try {
      const fresh = await fetchManifestUncached(channel, urlStr, key);
      const rewritten = new Map(); // pub -> Buffer
      const ttl = effectiveManifestTtl(fresh.body);
      if (ttl > 0) {
        setBoundedMap(
          manifestCache,
          key,
          {
            exp: Date.now() + ttl,
            staleUntil: Date.now() + Math.max(ttl, STALE_MANIFEST_GRACE_MS),
            body: fresh.body,
            base: fresh.base,
            rewritten,
          },
          MAX_MANIFEST_ENTRIES
        );
      } else if (prev) {
        manifestCache.delete(key);
      }
      return { body: fresh.body, base: fresh.base, rewritten, stale: false };
    } catch (err) {
      // Resilient fallback: if a live poll hits a transient proxy timeout/5xx
      // and we have a very recent manifest, serve it so playback doesn't stall.
      if (prev && prev.staleUntil > Date.now()) {
        return {
          body: prev.body,
          base: prev.base,
          rewritten: prev.rewritten,
          stale: true,
        };
      }
      throw err;
    } finally {
      inflightManifests.delete(key);
    }
  })();

  inflightManifests.set(key, pending);
  const result = await pending;
  return {
    body: result.body,
    base: result.base,
    rewritten: result.rewritten,
    hit: false,
    stale: !!result.stale,
  };
}

// ── byte-range helper for RAM-cached segments/keys ────────────────────────────
function serveCachedBuffer(req, res, entry) {
  for (const [k, v] of Object.entries(entry.headers)) {
    if (v) res.set(k, v);
  }
  res.set('Accept-Ranges', 'bytes');
  res.set('X-Slive-Cache', 'HIT');

  const total = entry.buf.length;
  const range = req.headers.range;
  if (range && /^bytes=\d*-\d*$/.test(range.trim())) {
    const [sStr, eStr] = range.trim().slice(6).split('-');
    let start = sStr === '' ? 0 : parseInt(sStr, 10);
    let end = eStr === '' ? total - 1 : parseInt(eStr, 10);
    if (sStr === '' && eStr !== '') {
      start = Math.max(0, total - parseInt(eStr, 10));
      end = total - 1;
    }
    if (isNaN(start) || isNaN(end) || start > end || start >= total) {
      res.status(416).set('Content-Range', `bytes */${total}`).end();
      return;
    }
    end = Math.min(end, total - 1);
    const slice = entry.buf.subarray(start, end + 1);
    res.status(206);
    res.set('Content-Range', `bytes ${start}-${end}/${total}`);
    res.set('Content-Length', String(slice.length));
    if (req.method === 'HEAD') return res.end();
    return res.end(slice);
  }

  res.status(200);
  res.set('Content-Length', String(total));
  if (req.method === 'HEAD') return res.end();
  return res.end(entry.buf);
}

const FORWARDED_ASSET_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'cache-control',
  'etag',
  'last-modified',
  'content-encoding',
];

// ── proxy core (shared by /ch, /x, /live) ──────────────────────────────────────
async function proxyChannel(req, res, channel, upstreamUrl) {
  // 1) Manifest path (.m3u8 / .m3u)
  if (isManifest(upstreamUrl, '')) {
    let mf;
    try {
      mf = await getManifest(channel, upstreamUrl);
    } catch (e) {
      const code = e.httpStatus && e.httpStatus >= 400 && e.httpStatus < 500 ? e.httpStatus : 502;
      res.status(code).json({
        error: code === 502 ? 'upstream_unreachable' : 'upstream_http_error',
        status: e.httpStatus || null,
        detail: String(e.message),
        proxy: UPSTREAM_PROXY,
      });
      return;
    }
    const pub = baseUrl(req);
    let outBuf = mf.rewritten && mf.rewritten.get(pub);
    if (!outBuf) {
      const rewrittenText = rewriteManifest(mf.body, mf.base, channel, pub, AUTH_TOKEN);
      outBuf = Buffer.from(rewrittenText, 'utf8');
      if (mf.rewritten && mf.rewritten.size < 8) mf.rewritten.set(pub, outBuf);
    }
    res.status(200);
    res.set('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('Content-Length', String(outBuf.length));
    res.set('X-Slive-Cache', mf.stale ? 'STALE' : mf.hit ? 'HIT' : 'MISS');
    if (req.method === 'HEAD') return res.end();
    return res.end(outBuf);
  }

  // 2) Segment / AES-128 key / init map / subtitle — check bounded RAM cache first!
  const assetKey = cacheKeyForUrl(channel.id, upstreamUrl);
  const cachedAsset = segmentCache.get(assetKey);
  if (cachedAsset) {
    return serveCachedBuffer(req, res, cachedAsset);
  }

  // 3) Single upstream fetch on warm keep-alive socket; stream immediately!
  let resUp;
  try {
    resUp = await fetchWithTokenHeal(channel, upstreamUrl, req.headers.range);
  } catch (e) {
    res.status(502).json({
      error: 'upstream_unreachable',
      detail: String(e.message),
      proxy: UPSTREAM_PROXY,
    });
    return;
  }

  const status = resUp.statusCode || 502;
  const contentType = resUp.headers['content-type'] || '';

  // Edge case: an HLS manifest served without a .m3u8/.m3u extension in the URL.
  if (status < 400 && isManifest(upstreamUrl, contentType)) {
    let body = await readText(resUp);
    let base = resUp.finalUrl || upstreamUrl;
    if (FOLLOW_VARIANT && isMasterPlaylist(body)) {
      const plan = resolveMasterVariant(body, base);
      if (plan && plan.mode === 'prune') body = plan.body;
      else if (plan && plan.mode === 'follow' && plan.variantUrl) {
        try {
          const vRes = await fetchWithTokenHeal(channel, plan.variantUrl, null);
          if (vRes.statusCode < 400) {
            body = await readText(vRes);
            base = vRes.finalUrl || plan.variantUrl;
          } else {
            vRes.resume();
          }
        } catch {
          /* return master as-is */
        }
      }
    }
    const pub = baseUrl(req);
    const rewritten = rewriteManifest(body, base, channel, pub, AUTH_TOKEN);
    res.status(200);
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('X-Slive-Cache', 'MISS');
    if (req.method === 'HEAD') {
      res.set('Content-Length', String(Buffer.byteLength(rewritten, 'utf8')));
      return res.end();
    }
    res.send(rewritten);
    return;
  }

  res.status(status);
  for (const h of FORWARDED_ASSET_HEADERS) {
    if (resUp.headers[h]) res.set(h, resUp.headers[h]);
  }
  res.set('X-Slive-Cache', 'MISS');

  // Never download full segment bodies when a player only sent a HEAD probe.
  if (req.method === 'HEAD') {
    res.end();
    resUp.destroy();
    return;
  }

  // Stream chunks straight to client with zero buffering delay, while teeing
  // eligible 200 OK full responses into the bounded RAM LRU for instant reuse.
  const declaredLen = parseInt(resUp.headers['content-length'] || '0', 10);
  const canCache =
    MAX_SEGMENT_CACHE_BYTES > 0 &&
    status === 200 &&
    !req.headers.range &&
    (!declaredLen || declaredLen <= MAX_SEGMENT_ITEM_BYTES);

  let teeChunks = canCache ? [] : null;
  let teeBytes = 0;
  if (teeChunks) {
    resUp.on('data', (chunk) => {
      if (!teeChunks) return;
      teeBytes += chunk.length;
      if (teeBytes > MAX_SEGMENT_ITEM_BYTES) {
        teeChunks = null; // too big to cache; keep streaming normally
        return;
      }
      teeChunks.push(chunk);
    });
    resUp.on('end', () => {
      if (!teeChunks || !resUp.complete) return;
      const buf = Buffer.concat(teeChunks, teeBytes);
      // Small keys / fMP4 init segments (<= 4 KB) are immutable over longer windows.
      const isKeyOrInit =
        buf.length <= 4096 || /\.(key|bin)(\?|$)/i.test(upstreamUrl);
      const ttl = isKeyOrInit ? Math.max(SEGMENT_CACHE_TTL * 5, 60000) : SEGMENT_CACHE_TTL;
      segmentCache.set(
        assetKey,
        buf,
        {
          'content-type': resUp.headers['content-type'] || '',
          'cache-control': resUp.headers['cache-control'] || '',
          etag: resUp.headers['etag'] || '',
          'last-modified': resUp.headers['last-modified'] || '',
          'content-encoding': resUp.headers['content-encoding'] || '',
        },
        ttl
      );
    });
  }

  resUp.on('error', () => {
    if (!res.writableEnded) res.destroy();
  });
  // Only destroy upstream if the client disconnected early; when resUp finished
  // cleanly (`resUp.complete`), let Node return the warm socket to the keepAlive pool!
  res.on('close', () => {
    if (!res.writableEnded && !resUp.complete) {
      resUp.destroy();
    }
  });
  resUp.pipe(res);
}

// ── optional gzip helper for JSON / M3U listings ───────────────────────────────
function sendCompressible(req, res, contentType, text) {
  res.set('Content-Type', contentType);
  const buf = Buffer.from(text, 'utf8');
  const ae = String(req.headers['accept-encoding'] || '');
  if (buf.length > 1024 && /\bgzip\b/i.test(ae)) {
    const gz = zlib.gzipSync(buf, { level: zlib.constants.Z_BEST_SPEED });
    res.set('Content-Encoding', 'gzip');
    res.set('Vary', 'Accept-Encoding');
    res.set('Content-Length', String(gz.length));
    if (req.method === 'HEAD') return res.end();
    return res.end(gz);
  }
  res.set('Content-Length', String(buf.length));
  if (req.method === 'HEAD') return res.end();
  return res.end(buf);
}

async function lookupChannel(id) {
  const c = await playlist.getChannels().catch(() => null);
  if (!c) return null;
  if (c.byId) return c.byId.get(id) || null;
  return c.channels.find((x) => x.id === id) || null;
}

// ── routes ─────────────────────────────────────────────────────────────────────
app.get('/api/health', async (req, res) => {
  const c = await playlist.getChannels().catch(() => null);
  res.json({
    ok: true,
    proxy: UPSTREAM_PROXY || '(direct)',
    source: config.SOURCE_PLAYLIST_URL,
    channels: c ? c.channels.length : 0,
    tokenExp: c && c.tokenExp ? new Date(c.tokenExp).toISOString() : null,
    auth: !!AUTH_TOKEN,
    cache: {
      manifests: manifestCache.size,
      variants: variantResolutionCache.size,
      segments: segmentCache.map.size,
      segmentMB: +(segmentCache.bytes / (1024 * 1024)).toFixed(2),
    },
  });
});

app.get(['/playlist', '/playlist.m3u', '/playlist.m3u8'], requireToken, async (req, res) => {
  const c = await playlist.getChannels().catch(() => null);
  if (!c || !c.channels.length) {
    return res.status(502).send('#EXTM3U\n# source playlist unavailable\n');
  }
  const m3u = playlist.buildCombinedPlaylist(baseUrl(req), AUTH_TOKEN);
  res.set('Cache-Control', 'no-cache');
  return sendCompressible(req, res, 'application/vnd.apple.mpegurl; charset=utf-8', m3u);
});

app.get('/api/channels', requireToken, async (req, res) => {
  const c = await playlist.getChannels().catch(() => null);
  if (!c) return res.status(502).json({ error: 'source_unavailable' });
  const base = baseUrl(req);
  const channels = c.channels.map((ch) => {
    let url = `${base}/ch/${ch.id}${ch.streamPath}`;
    url = playlist.appendToken(url, AUTH_TOKEN);
    return {
      id: ch.id,
      name: ch.name,
      group: ch.group,
      logo: ch.logo,
      url,
      liveUrl: playlist.appendToken(`${base}/live/${ch.id}.m3u8`, AUTH_TOKEN),
      headers: { referer: ch.headers.referer, origin: ch.headers.origin },
    };
  });
  const payload = JSON.stringify({ proxy: UPSTREAM_PROXY || '(direct)', channels });
  res.set('Cache-Control', 'no-cache');
  return sendCompressible(req, res, 'application/json; charset=utf-8', payload);
});

// Self-test: fetch one channel's master through the upstream proxy. Run this on
// the deployment host to confirm the egress proxy (20.235.56.94:8080) works.
app.get('/api/selftest', requireToken, async (req, res) => {
  const c = await playlist.getChannels().catch(() => null);
  if (!c || !c.channels.length) return res.status(502).json({ error: 'source_unavailable' });
  const id = req.query.id;
  const ch = id ? (c.byId ? c.byId.get(id) : c.channels.find((x) => x.id === id)) : c.channels[0];
  if (!ch) return res.status(404).json({ error: 'channel_not_found', id });
  const t0 = Date.now();
  try {
    const r = await upstreamRequest(ch.url, ch.headers, 'GET');
    const buf = await readBuffer(r);
    res.json({
      ok: r.statusCode < 400,
      proxy: UPSTREAM_PROXY || '(direct)',
      id: ch.id,
      name: ch.name,
      httpStatus: r.statusCode,
      latencyMs: Date.now() - t0,
      contentType: r.headers['content-type'] || '',
      bytes: buf.length,
      snippet: buf.toString('utf8').slice(0, 400),
    });
  } catch (e) {
    res.json({
      ok: false,
      proxy: UPSTREAM_PROXY || '(direct)',
      id: ch.id,
      name: ch.name,
      latencyMs: Date.now() - t0,
      error: String(e.message),
    });
  }
});

// Clean permanent channel endpoint (/live/<id>.m3u8 or /live/<id>) — never embeds
// an expiring hdnea token in the client URL.
app.get(['/live/:id.m3u8', '/live/:id'], requireToken, async (req, res) => {
  const rawId = req.params.id.replace(/\.m3u8$/i, '');
  const ch = await lookupChannel(rawId);
  if (!ch) return res.status(404).json({ error: 'channel_not_found' });
  return proxyChannel(req, res, ch, ch.url);
});

// Cross-origin proxy (/x/<id>/<base64url(fullUrl)>)
app.get('/x/:id/:enc', requireToken, async (req, res) => {
  const ch = await lookupChannel(req.params.id);
  if (!ch) return res.status(404).json({ error: 'channel_not_found' });
  let realUrl;
  try {
    realUrl = Buffer.from(req.params.enc, 'base64url').toString('utf8');
  } catch {
    return res.status(400).json({ error: 'bad_enc' });
  }
  const qIdx = realUrl.indexOf('?');
  if (qIdx !== -1) {
    const cleanQ = stripAuthTokenQuery(realUrl.slice(qIdx + 1));
    realUrl = realUrl.slice(0, qIdx) + (cleanQ ? '?' + cleanQ : '');
  }
  let u;
  try {
    u = new URL(realUrl);
  } catch {
    return res.status(400).json({ error: 'bad_url' });
  }
  if (isForbiddenTarget(u)) {
    return res.status(400).json({ error: 'bad_url' });
  }
  return proxyChannel(req, res, ch, realUrl);
});

// In-origin proxy (/ch/<id>/<path-and-query>)
app.get('/ch/:id/*', requireToken, async (req, res) => {
  const ch = await lookupChannel(req.params.id);
  if (!ch) return res.status(404).json({ error: 'channel_not_found' });

  const prefix = `/ch/${req.params.id}/`;
  const idx = req.originalUrl.indexOf(prefix);
  let remainder = idx >= 0 ? req.originalUrl.slice(idx + prefix.length) : req.params[0] || '';
  remainder = remainder.replace(/^\//, '');

  const qIdx = remainder.indexOf('?');
  const pathPart = qIdx === -1 ? remainder : remainder.slice(0, qIdx);
  const rawQuery = qIdx === -1 ? '' : remainder.slice(qIdx + 1);
  const pathname = '/' + pathPart;
  const query = syncChannelQuery(pathname, rawQuery, ch);
  const upstreamUrl = ch.origin + pathname + (query ? '?' + query : '');

  return proxyChannel(req, res, ch, upstreamUrl);
});

// Web player UI
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// Periodic maintenance: sweep expired RAM entries and proactively keep the
// source playlist warm before tokens expire.
function sweepCaches() {
  const now = Date.now();
  for (const [k, v] of manifestCache) {
    if (v.staleUntil <= now) manifestCache.delete(k);
  }
  for (const [k, v] of variantResolutionCache) {
    if (v.exp <= now) variantResolutionCache.delete(k);
  }
  segmentCache.sweep();
}

const maintenanceTimer = setInterval(() => {
  sweepCaches();
  if (process.env.WARMUP !== 'false') {
    playlist.refreshIfStale().catch(() => {});
  }
}, 60 * 1000);
if (maintenanceTimer.unref) maintenanceTimer.unref();

// Warm the source playlist and each channel's manifest + keep-alive proxy
// tunnels in the background so the first user click plays instantaneously.
async function warmup() {
  if (process.env.WARMUP === 'false') return;
  try {
    const c = await playlist.getChannels();
    console.log(`[slive] warmed source: ${c.channels.length} channels`);
    let i = 0;
    const POOL = 4;
    async function worker() {
      while (i < c.channels.length) {
        const ch = c.channels[i++];
        try {
          await getManifest(ch, ch.url);
        } catch {
          /* best-effort */
        }
      }
    }
    await Promise.all(Array.from({ length: POOL }, worker));
    console.log(`[slive] warmed ${c.channels.length} channel manifests`);
  } catch (e) {
    console.warn('[slive] warmup skipped:', e.message);
  }
}

if (require.main === module) {
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[slive] listening on http://0.0.0.0:${PORT}`);
    console.log(`[slive] upstream proxy : ${UPSTREAM_PROXY || '(direct)'}`);
    console.log(`[slive] source         : ${config.SOURCE_PLAYLIST_URL}`);
    console.log(`[slive] auth           : ${AUTH_TOKEN ? 'enabled' : 'disabled'}`);
    warmup();
  });
  // Keep-alive higher than Render/Nginx/Cloudflare LB idle timeout (60s) to
  // prevent 502 Bad Gateway connection-reuse races.
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.on('connection', (sock) => {
    try {
      sock.setNoDelay(true);
    } catch {
      /* ignore */
    }
  });
}

app._internals = {
  selectVariant,
  resolveMasterVariant,
  stripAuthTokenQuery,
  syncChannelQuery,
  effectiveManifestTtl,
  cacheKeyForUrl,
  manifestCache,
  variantResolutionCache,
  segmentCache,
};

module.exports = app;
