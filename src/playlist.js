'use strict';

const { URL } = require('url');
const {
  SOURCE_PLAYLIST_URL,
  SOURCE_FETCH_HEADERS,
  SOURCE_REFRESH_MIN,
  SOURCE_FETCH_TIMEOUT_MS,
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
    const s = m[1]
      .trim()
      .replace(/,/g, ' ')
      .replace(/\s*IST\s*$/i, ' +05:30')
      .replace(/\s*GMT\s*$/i, ' +00:00')
      .replace(/\s*UTC\s*$/i, ' +00:00');
    const t = Date.parse(s);
    if (!isNaN(t)) return t;
  }
  // Fallback: exp= unix-seconds param in the URL or text (e.g. hdnea=exp=1795913990~...).
  const e = String(url || text).match(/(?:[?&~]|^)exp=(\d{9,12})/);
  if (e) return parseInt(e[1], 10) * 1000;
  return 0;
}

// Extract the display title after the first comma outside double quotes on #EXTINF.
function extractExtinfTitle(line) {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ',' && !inQuotes) return line.slice(i + 1).trim();
  }
  return '';
}

// Extract a raw `name=...` query segment from `?a=1&hdnea=exp=...~acl=/*...`
// WITHOUT running URLSearchParams (which percent-encodes `~`, `=`, `/` and breaks Akamai EdgeAuth).
function extractRawQueryParam(search, paramName) {
  if (!search) return '';
  const raw = search.startsWith('?') ? search.slice(1) : search;
  const prefix = paramName + '=';
  for (const part of raw.split('&')) {
    if (part.startsWith(prefix)) return part;
  }
  return '';
}

/**
 * Parse a provider M3U into channel objects.
 * Each channel: { id, name, tvgId, tvgName, logo, group, url, headers, origin,
 *                 originHost, streamPath, masterPathname, hdneaParam, extinf }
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
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;

    const origin = u.protocol + '//' + u.host;
    const hdneaParam = extractRawQueryParam(u.search, 'hdnea');
    if (!ch.headers.cookie && hdneaParam) {
      ch.headers.cookie = hdneaParam;
    }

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
      masterPathname: u.pathname,
      hdneaParam,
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
      const name = extractExtinfTitle(line);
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
      const key = (kv.shift() || '').trim().toLowerCase();
      const val = kv.join('=').trim();
      if (key === 'http-user-agent') pending.headers['user-agent'] = val;
      else if (key === 'http-referrer' || key === 'http-referer') pending.headers.referer = val;
      else if (key === 'http-origin') pending.headers.origin = val;
      else if (key === 'http-cookie') pending.headers.cookie = val;
      continue;
    }

    if (pending && line.startsWith('#EXTHTTP:')) {
      try {
        const json = JSON.parse(line.slice('#EXTHTTP:'.length).trim());
        for (const [k, v] of Object.entries(json || {})) {
          if (typeof v !== 'string' || !v) continue;
          const lk = k.toLowerCase();
          if (lk === 'user-agent') pending.headers['user-agent'] = v;
          else if (lk === 'referer' || lk === 'referrer') pending.headers.referer = v;
          else if (lk === 'origin') pending.headers.origin = v;
          else if (lk === 'cookie') pending.headers.cookie = v;
        }
      } catch {
        /* ignore malformed EXTHTTP */
      }
      continue;
    }

    if (pending && line.startsWith('#EXT-X-')) {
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

// ── cached source playlist (O(1) lookup + Stale-While-Revalidate) ─────────────
let cache = null; // { at, tokenExp, channels, byId: Map }
let inflight = null;

async function fetchAndParse() {
  const sourceUrl = process.env.SOURCE_PLAYLIST_URL || SOURCE_PLAYLIST_URL;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), SOURCE_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(sourceUrl, {
      headers: SOURCE_FETCH_HEADERS,
      redirect: 'follow',
      signal: ac.signal,
    });
    if (!res.ok) throw new Error('source playlist HTTP ' + res.status);
    const text = await res.text();
    const channels = parseM3U(text);
    const byId = new Map();
    for (const ch of channels) byId.set(ch.id, ch);
    const tokenExp = parseExpFromText(text, sourceUrl);
    return { at: Date.now(), tokenExp, channels, byId };
  } finally {
    clearTimeout(timer);
  }
}

function isFresh() {
  if (!cache || !cache.channels.length) return false;
  const now = Date.now();
  if (now - cache.at > SOURCE_REFRESH_MIN * 60 * 1000) return false;
  if (cache.tokenExp && now > cache.tokenExp - TOKEN_REFRESH_BEFORE) return false;
  return true;
}

function isHardExpired() {
  if (!cache || !cache.channels.length) return true;
  if (cache.tokenExp && Date.now() >= cache.tokenExp - 30 * 1000) return true;
  return false;
}

function triggerRefresh() {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const fresh = await fetchAndParse();
      if (fresh.channels.length || !cache) {
        cache = fresh;
      }
    } catch (e) {
      // Transient provider error: keep serving previously fetched playlist
      // instead of taking all live channels offline.
      if (cache && cache.channels && cache.channels.length) {
        console.warn('[slive] source refresh failed, serving stale cache:', e.message);
        return cache;
      }
      throw e;
    } finally {
      inflight = null;
    }
    return cache;
  })();
  return inflight;
}

async function getChannels(force = false) {
  if (!force && isFresh()) return cache;
  // Stale-While-Revalidate: if we have a valid non-expired playlist in RAM,
  // return it in 0ms and refresh asynchronously so live requests never stall.
  if (!force && !isHardExpired()) {
    triggerRefresh().catch(() => {});
    return cache;
  }
  return triggerRefresh();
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
  const list = cache && cache.channels ? cache.channels : [];
  for (const ch of list) {
    lines.push(
      `#EXTINF:-1 tvg-id="${ch.tvgId}" tvg-name="${ch.tvgName}" tvg-logo="${ch.logo}" group-title="${ch.group}",${ch.name}`
    );
    let url = `${baseUrl}/ch/${ch.id}${ch.streamPath}`;
    url = appendToken(url, authToken);
    lines.push(url);
  }
  return lines.join('\n') + '\n';
}

function peekChannel(id) {
  return cache && cache.byId ? cache.byId.get(id) || null : null;
}

module.exports = {
  getChannels,
  peekChannel,
  refreshIfStale,
  buildCombinedPlaylist,
  appendToken,
  parseExpFromText,
  extractRawQueryParam,
  parseM3U,
  UA,
};
