'use strict';

const path = require('path');
const express = require('express');
const {
  PORT,
  UPSTREAM_PROXY,
  AUTH_TOKEN,
  PUBLIC_URL,
  TRUST_PROXY,
  MANIFEST_CACHE_TTL,
} = require('./config');
const playlist = require('./playlist');
const { upstreamRequest, readBuffer } = require('./upstream');
const { rewriteManifest, isManifest } = require('./rewrite');

const app = express();
if (TRUST_PROXY) app.set('trust proxy', true);

const manifestCache = new Map(); // key: upstreamUrl(without token) -> { exp, body }

function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL.replace(/\/$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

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

function corsHeaders(res) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.set('Access-Control-Allow-Headers', '*');
}

// ── proxy core (shared by /ch and /x) ──────────────────────────────────────────
async function proxyChannel(req, res, channel, upstreamUrl, label) {
  const headers = { ...channel.headers };
  if (req.headers.range) headers['range'] = req.headers.range;

  let resUp;
  try {
    resUp = await upstreamRequest(upstreamUrl, headers, 'GET');
  } catch (e) {
    res.status(502).json({ error: 'upstream_unreachable', detail: String(e.message), proxy: UPSTREAM_PROXY });
    return;
  }

  const status = resUp.statusCode;
  const contentType = resUp.headers['content-type'] || '';

  corsHeaders(res);

  if (isManifest(upstreamUrl, contentType)) {
    const buf = await readBuffer(resUp);
    const cacheKey = upstreamUrl.split('?')[0] + (channel.id || '');
    if (MANIFEST_CACHE_TTL > 0) {
      manifestCache.set(cacheKey, { exp: Date.now() + MANIFEST_CACHE_TTL, body: buf });
    }
    const pub = baseUrl(req);
    const rewritten = rewriteManifest(
      buf.toString('utf8'),
      upstreamUrl,
      channel,
      pub,
      AUTH_TOKEN
    );
    res.status(200);
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'no-cache');
    res.send(rewritten);
    return;
  }

  // segment / key / subtitle → stream through
  res.status(status);
  for (const h of [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'cache-control',
    'etag',
    'last-modified',
  ]) {
    if (resUp.headers[h]) res.set(h, resUp.headers[h]);
  }
  resUp.on('error', () => res.destroy());
  res.on('close', () => resUp.destroy());
  resUp.pipe(res);
}

// ── manifest cache shortcut ─────────────────────────────────────────────────────
function cachedManifest(key) {
  if (MANIFEST_CACHE_TTL <= 0) return null;
  const hit = manifestCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.body;
  if (hit) manifestCache.delete(key);
  return null;
}

// ── routes ─────────────────────────────────────────────────────────────────────
app.get('/api/health', async (req, res) => {
  const c = await playlist.getChannels().catch(() => null);
  res.json({
    ok: true,
    proxy: UPSTREAM_PROXY || '(direct)',
    source: require('./config').SOURCE_PLAYLIST_URL,
    channels: c ? c.channels.length : 0,
    tokenExp: c && c.tokenExp ? new Date(c.tokenExp).toISOString() : null,
    auth: !!AUTH_TOKEN,
  });
});

app.get(['/playlist', '/playlist.m3u', '/playlist.m3u8'], requireToken, async (req, res) => {
  const c = await playlist.getChannels().catch(() => null);
  if (!c || !c.channels.length) {
    return res.status(502).send('#EXTM3U\n# source playlist unavailable\n');
  }
  const m3u = playlist.buildCombinedPlaylist(baseUrl(req), AUTH_TOKEN);
  res.set('Content-Type', 'application/vnd.apple.mpegurl');
  res.set('Cache-Control', 'no-cache');
  res.send(m3u);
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
      headers: { referer: ch.headers.referer, origin: ch.headers.origin },
    };
  });
  res.json({ proxy: UPSTREAM_PROXY || '(direct)', channels });
});

// Self-test: fetch one channel's master through the upstream proxy. Run this on
// the deployment host to confirm the egress proxy (20.235.56.94:8080) works.
app.get('/api/selftest', requireToken, async (req, res) => {
  const c = await playlist.getChannels().catch(() => null);
  if (!c || !c.channels.length) return res.status(502).json({ error: 'source_unavailable' });
  const id = req.query.id;
  const ch = id ? c.channels.find((x) => x.id === id) : c.channels[0];
  if (!ch) return res.status(404).json({ error: 'channel_not_found', id });
  try {
    const r = await upstreamRequest(ch.url, ch.headers, 'GET');
    const buf = await readBuffer(r);
    res.json({
      ok: r.statusCode < 400,
      proxy: UPSTREAM_PROXY || '(direct)',
      id: ch.id,
      name: ch.name,
      httpStatus: r.statusCode,
      contentType: r.headers['content-type'] || '',
      bytes: buf.length,
      snippet: buf.toString('utf8').slice(0, 400),
    });
  } catch (e) {
    res.json({ ok: false, proxy: UPSTREAM_PROXY || '(direct)', id: ch.id, name: ch.name, error: String(e.message) });
  }
});

// Cross-origin proxy (/x/<id>/<base64url(fullUrl)>)
app.get('/x/:id/:enc', requireToken, async (req, res) => {
  const c = await playlist.getChannels().catch(() => null);
  const ch = c && c.channels.find((x) => x.id === req.params.id);
  if (!ch) return res.status(404).json({ error: 'channel_not_found' });
  let realUrl;
  try {
    realUrl = Buffer.from(req.params.enc, 'base64url').toString('utf8');
  } catch {
    return res.status(400).json({ error: 'bad_enc' });
  }
  try {
    const u = new URL(realUrl);
    u.searchParams.delete('token');
    realUrl = u.toString();
  } catch {
    return res.status(400).json({ error: 'bad_url' });
  }
  return proxyChannel(req, res, ch, realUrl, 'x');
});

// In-origin proxy (/ch/<id>/<path-and-query>)
app.get('/ch/:id/*', requireToken, async (req, res) => {
  const c = await playlist.getChannels().catch(() => null);
  const ch = c && c.channels.find((x) => x.id === req.params.id);
  if (!ch) return res.status(404).json({ error: 'channel_not_found' });

  const prefix = `/ch/${req.params.id}/`;
  const idx = req.originalUrl.indexOf(prefix);
  let remainder = req.originalUrl.slice(idx + prefix.length);
  remainder = remainder.replace(/^\//, '');
  const [pathPart, queryPart] = remainder.split('?');
  const q = new URLSearchParams(queryPart || '');
  q.delete('token');
  const query = q.toString();
  const upstreamUrl = ch.origin + '/' + pathPart + (query ? '?' + query : '');

  const key = upstreamUrl.split('?')[0] + ch.id;
  const cached = cachedManifest(key);
  if (cached && isManifest(upstreamUrl, '')) {
    const pub = baseUrl(req);
    const rewritten = rewriteManifest(cached.toString('utf8'), upstreamUrl, ch, pub, AUTH_TOKEN);
    corsHeaders(res);
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'no-cache');
    res.send(rewritten);
    return;
  }
  return proxyChannel(req, res, ch, upstreamUrl, 'ch');
});

// Web player UI
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[slive] listening on http://0.0.0.0:${PORT}`);
    console.log(`[slive] upstream proxy : ${UPSTREAM_PROXY || '(direct)'}`);
    console.log(`[slive] source         : ${require('./config').SOURCE_PLAYLIST_URL}`);
    console.log(`[slive] auth           : ${AUTH_TOKEN ? 'enabled' : 'disabled'}`);
  });
}

module.exports = app;
