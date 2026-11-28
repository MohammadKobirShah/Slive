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
  let relay;
  if (resolved.host === channel.originHost) {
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
    resolved = new URL(line, absBaseUrl);
  } catch {
    return line;
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return line;
  return buildRelayUrl(resolved, channel, publicBase, authToken);
}

// Rewrite URI="..." attributes inside tag lines (#EXT-X-KEY, #EXT-X-MEDIA,
// #EXT-X-I-FRAME-STREAM-INF, etc.) so keys/subtitles/iframes are proxied too.
const URI_RE = /URI=("([^"]*)"|'([^']*)'|[^\s,]+)/gi;
function rewriteAttrUris(line, absBaseUrl, channel, publicBase, authToken) {
  return line.replace(URI_RE, (m) => {
    let val = m.slice(4); // strip the leading "URI="
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!val) return m;
    let resolved;
    try {
      resolved = new URL(val, absBaseUrl);
    } catch {
      return m;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return m;
    const relay = buildRelayUrl(resolved, channel, publicBase, authToken);
    return `URI="${relay}"`;
  });
}

/**
 * Rewrite every URL inside an HLS manifest so it points back through the relay.
 * `absBaseUrl` is the absolute upstream URL of the manifest being rewritten
 * (used to resolve relative references). `channel` provides id + originHost.
 * `publicBase` is the externally reachable base (scheme://host[:port]).
 */
function rewriteManifest(body, absBaseUrl, channel, publicBase, authToken) {
  const lines = body.split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    if (line.startsWith('#')) {
      if (/URI=/i.test(line)) {
        out.push(rewriteAttrUris(line, absBaseUrl, channel, publicBase, authToken));
      } else {
        out.push(line);
      }
      continue;
    }
    if (line.trim() === '') {
      out.push(line);
      continue;
    }
    out.push(rewriteUrlLine(line, absBaseUrl, channel, publicBase, authToken));
  }
  return out.join('\n');
}

module.exports = { rewriteManifest, isManifest };
