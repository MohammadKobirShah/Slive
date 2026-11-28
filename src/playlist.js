'use strict';

const { URL } = require('url');
const {
  SOURCE_PLAYLIST_URL,
  SOURCE_FETCH_HEADERS,
  SOURCE_REFRESH_MIN,
  TOKEN_REFRESH_BEFORE,
} = require('./config');

const UA =
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

function slugify(s) {
  return (s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function parseExpFromText(text, url) {
  // Prefer the human-readable "Token Exp : 29 Nov 2026, 06:29:50 IST" line.
  const m = text.match(/Token\s*Exp\s*:\s*([^\n]+)/i);
  if (m) {
    let s = m[1]
      .trim()
      .replace(/,/g, ' ')
      .replace(/\s*IST\s*$/i, ' +05:30')
      .replace(/\s*GMT\s*$/i, ' +00:00')
      .replace(/\s*UTC\s*$/i, ' +00:00');
    const t = Date.parse(s);
    if (!isNaN(t)) return t;
  }
  // Fallback: exp= unix-seconds param in the URL.
  const e = String(url).match(/[?&]exp=(\d+)/);
  if (e) return parseInt(e[1], 10) * 1000;
  return 0;
}

/**
 * Parse a provider M3U into channel objects.
 * Each channel: { id, name, tvgId, tvgName, logo, group, url, headers, origin,
 *                 originHost, streamPath, extinf }
 */
function parseM3U(text) {
  const lines = text.split(/\r?\n/);
  const channels = [];
  let pending = null;
  const usedIds = new Set();

  const flush = () => {
    if (!pending) return;
    const ch = pending;
    pending = null;
    if (!ch.url) return;

    let u;
    try {
      u = new URL(ch.url);
    } catch {
      return;
    }
    const origin = u.protocol + '//' + u.host;
    let id = slugify(ch.tvgName || ch.name || ch.tvgId || u.pathname);
    if (!id) id = 'ch';
    let uniq = id;
    let n = 2;
    while (usedIds.has(uniq)) uniq = id + '-' + n++;
    usedIds.add(uniq);

    channels.push({
      id: uniq,
      name: ch.name || ch.tvgName || uniq,
      tvgId: ch.tvgId || '',
      tvgName: ch.tvgName || '',
      logo: ch.logo || '',
      group: ch.group || 'Live',
      url: ch.url,
      headers: ch.headers,
      origin,
      originHost: u.host,
      streamPath: u.pathname + u.search,
      extinf: ch.extinf,
    });
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line.startsWith('#EXTINF')) {
      flush();
      const attrs = {};
      const attrRe = /([\w-]+)="([^"]*)"/g;
      let mm;
      while ((mm = attrRe.exec(line)) !== null) attrs[mm[1]] = mm[2];
      const name = line.includes(',') ? line.slice(line.lastIndexOf(',') + 1).trim() : '';
      pending = {
        extinf: line,
        tvgId: attrs['tvg-id'] || '',
        tvgName: attrs['tvg-name'] || attrs['tvg-id'] || '',
        logo: attrs['tvg-logo'] || '',
        group: attrs['group-title'] || 'Live',
        name,
        headers: { 'user-agent': UA, referer: '', origin: '', cookie: '' },
      };
      continue;
    }

    if (pending && line.startsWith('#EXTVLCOPT:')) {
      const kv = line.slice('#EXTVLCOPT:'.length).split('=');
      const key = (kv.shift() || '').toLowerCase();
      const val = kv.join('=');
      if (key === 'http-user-agent') pending.headers['user-agent'] = val;
      else if (key === 'http-referrer') pending.headers.referer = val;
      else if (key === 'http-cookie') pending.headers.cookie = val;
      continue;
    }

    if (pending && line.startsWith('#EXTHTTP:')) {
      try {
        const json = JSON.parse(line.slice('#EXTHTTP:'.length).trim());
        if (json['User-Agent']) pending.headers['user-agent'] = json['User-Agent'];
        if (json['Referer']) pending.headers.referer = json['Referer'];
        if (json['Origin']) pending.headers.origin = json['Origin'];
        if (json['Cookie']) pending.headers.cookie = json['Cookie'];
      } catch {
        /* ignore malformed EXHTTP */
      }
      continue;
    }

    if (pending && line.startsWith('#EXT-X-')) {
      // stream-level tags we keep no state for; ignore while collecting
      continue;
    }

    if (line && !line.startsWith('#')) {
      if (pending) {
        pending.url = line.trim();
        flush();
      }
    }
  }
  flush();
  return channels;
}

// ── cached source playlist ────────────────────────────────────────────────────
let cache = null; // { at, tokenExp, channels }
let inflight = null;

async function fetchAndParse() {
  const res = await fetch(SOURCE_PLAYLIST_URL, {
    headers: SOURCE_FETCH_HEADERS,
    redirect: 'follow',
  });
  if (!res.ok) throw new Error('source playlist HTTP ' + res.status);
  const text = await res.text();
  const channels = parseM3U(text);
  const tokenExp = parseExpFromText(text, SOURCE_PLAYLIST_URL);
  return { at: Date.now(), tokenExp, channels };
}

function isFresh() {
  if (!cache || !cache.channels.length) return false;
  const now = Date.now();
  if (now - cache.at > SOURCE_REFRESH_MIN * 60 * 1000) return false;
  if (cache.tokenExp && now > cache.tokenExp - TOKEN_REFRESH_BEFORE) return false;
  return true;
}

async function getChannels(force = false) {
  if (!force && isFresh()) return cache;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      cache = await fetchAndParse();
    } finally {
      inflight = null;
    }
    return cache;
  })();
  return inflight;
}

async function refreshIfStale() {
  return getChannels(false);
}

function appendToken(url, token) {
  if (!token) return url;
  return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token);
}

/** Build the combined M3U served to players. */
function buildCombinedPlaylist(baseUrl, authToken) {
  const lines = ['#EXTM3U'];
  for (const ch of cache.channels) {
    lines.push(
      `#EXTINF:-1 tvg-id="${ch.tvgId}" tvg-name="${ch.tvgName}" tvg-logo="${ch.logo}" group-title="${ch.group}",${ch.name}`
    );
    let url = `${baseUrl}/ch/${ch.id}${ch.streamPath}`;
    url = appendToken(url, authToken);
    lines.push(url);
  }
  return lines.join('\n') + '\n';
}

module.exports = {
  getChannels,
  refreshIfStale,
  buildCombinedPlaylist,
  appendToken,
  parseExpFromText,
  parseM3U,
  UA,
};
