'use strict';

const { URL } = require('url');

const MANIFEST_RE = /\.(m3u8|m3u)(\?|$)/i;

function isManifest(path, contentType) {
  if (MANIFEST_RE.test(path || '')) return true;
  if (contentType) {
    const ct = contentType.toLowerCase();
    if (
      ct.includes('mpegurl') ||
      ct.includes('x-mpegurl') ||
      ct.includes('vnd.apple.mpegurl')
    )
      return true;
  }
  return false;
}

// Build the relay URL for an absolute upstream URL.
function buildRelayUrl(resolved, channel, publicBase, authToken) {
  const sameOrigin = channel.origin
    ? resolved.origin === channel.origin
    : resolved.host === channel.originHost;
  let relay;
  if (sameOrigin) {
    relay = `${publicBase}/ch/${channel.id}${resolved.pathname}${resolved.search}`;
  } else {
    const enc = Buffer.from(resolved.href).toString('base64url');
    relay = `${publicBase}/x/${channel.id}/${enc}`;
  }
  if (authToken) {
    relay += (relay.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(authToken);
  }
  return relay;
}

// Rewrite a bare (non-comment) URL line.
function rewriteUrlLine(line, absBaseUrl, channel, publicBase, authToken) {
  let resolved;
  try {
    resolved = new URL(line.trim(), absBaseUrl);
  } catch {
    return line;
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return line;
  return buildRelayUrl(resolved, channel, publicBase, authToken);
}

// Rewrite URI="..." attributes inside tag lines (#EXT-X-KEY, #EXT-X-MAP,
// #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF, #EXT-X-PART, #EXT-X-PRELOAD-HINT,
// #EXT-X-RENDITION-REPORT, #EXT-X-SESSION-KEY) without touching KEYFORMATURI.
const URI_RE = /(^|[:,])URI=("([^"]*)"|'([^']*)'|[^\s,]+)/gi;
function rewriteAttrUris(line, absBaseUrl, channel, publicBase, authToken) {
  return line.replace(URI_RE, (full, prefix, rawVal) => {
    let val = rawVal;
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!val) return full;
    let resolved;
    try {
      resolved = new URL(val, absBaseUrl);
    } catch {
      return full;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return full;
    const relay = buildRelayUrl(resolved, channel, publicBase, authToken);
    return `${prefix}URI="${relay}"`;
  });
}

/**
 * Rewrite every URL inside an HLS manifest so it points back through the relay.
 * `absBaseUrl` is the absolute upstream URL of the manifest being rewritten
 * (used to resolve relative references). `channel` provides id + origin.
 * `publicBase` is the externally reachable base (scheme://host[:port]).
 */
function rewriteManifest(body, absBaseUrl, channel, publicBase, authToken) {
  const lines = body.split(/\r?\n/);
  const out = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#')) {
      out[i] =
        line.includes('URI=') || line.includes('uri=')
          ? rewriteAttrUris(line, absBaseUrl, channel, publicBase, authToken)
          : line;
      continue;
    }
    if (line.trim() === '') {
      out[i] = line;
      continue;
    }
    out[i] = rewriteUrlLine(line, absBaseUrl, channel, publicBase, authToken);
  }
  return out.join('\n');
}

module.exports = { rewriteManifest, isManifest, buildRelayUrl };
