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
    if (line.startsWith('#') || line.trim() === '') {
      out.push(line);
      continue;
    }
    let resolved;
    try {
      resolved = new URL(line, absBaseUrl);
    } catch {
      out.push(line);
      continue;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      out.push(line);
      continue;
    }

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
    out.push(relay);
  }
  return out.join('\n');
}

module.exports = { rewriteManifest, isManifest };
