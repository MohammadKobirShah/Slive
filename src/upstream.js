'use strict';

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { URL } = require('url');
const HttpsProxyAgent =
  require('https-proxy-agent').HttpsProxyAgent || require('https-proxy-agent');
const HttpProxyAgent =
  require('http-proxy-agent').HttpProxyAgent || require('http-proxy-agent');
const {
  UPSTREAM_PROXY,
  MAX_REDIRECTS,
  UPSTREAM_TIMEOUT_MS,
  normalizeProxyUrl,
} = require('./config');

let _agentCacheKey = null;
let _agentCache = null;

function getAgents() {
  const proxyUrl = normalizeProxyUrl(process.env.UPSTREAM_PROXY ?? UPSTREAM_PROXY);
  if (!proxyUrl) return null;
  if (_agentCache && _agentCacheKey === proxyUrl) return _agentCache;
  // keepAlive + LIFO scheduling reuses the warmest TLS+CONNECT proxy tunnel,
  // avoiding both TCP/TLS handshake latency and stale-socket resets on idle pools.
  const opts = {
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 128,
    maxFreeSockets: 32,
    scheduling: 'lifo',
  };
  _agentCacheKey = proxyUrl;
  _agentCache = {
    https: new HttpsProxyAgent(proxyUrl, opts),
    http: new HttpProxyAgent(proxyUrl, opts),
  };
  return _agentCache;
}

const RETRYABLE_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
  'ETIMEDOUT',
]);

function isRetryableSocketError(err) {
  if (!err) return false;
  if (err.code && RETRYABLE_CODES.has(err.code)) return true;
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('socket hang up') || msg.includes('client network socket disconnected');
}

/**
 * Open an upstream request through the configured egress proxy (or DIRECT when
 * UPSTREAM_PROXY is empty). Follows redirects and sets `res.finalUrl` to the
 * post-redirect URL so callers resolve relative HLS references accurately.
 * Automatically retries once if an idle keep-alive socket was reset before
 * response headers arrived.
 */
function upstreamRequest(
  targetUrl,
  extraHeaders = {},
  method = 'GET',
  redirectDepth = 0,
  attempt = 0
) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(targetUrl);
    } catch {
      return reject(new Error('Invalid upstream URL: ' + targetUrl));
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return reject(new Error('Unsupported upstream protocol: ' + url.protocol));
    }

    const agents = getAgents();
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;

    const headers = {};
    for (const [k, v] of Object.entries(extraHeaders || {})) {
      if (v != null && v !== '') {
        const lk = k.toLowerCase();
        if (lk === 'host') continue; // never leak Host across redirects
        headers[lk] = v;
      }
    }
    // Ask for uncompressed so manifests can be rewritten without extra CPU; if
    // an upstream ignores this, readText() still decompresses transparently.
    if (!headers['accept-encoding']) headers['accept-encoding'] = 'identity';
    if (!headers['connection']) headers['connection'] = 'keep-alive';

    const options = {
      method,
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      headers,
    };
    if (agents) options.agent = isHttps ? agents.https : agents.http;

    let settled = false;
    const req = transport.request(options, (res) => {
      const status = res.statusCode || 0;
      if (
        (status === 301 ||
          status === 302 ||
          status === 303 ||
          status === 307 ||
          status === 308) &&
        res.headers.location &&
        redirectDepth < MAX_REDIRECTS
      ) {
        settled = true;
        clearTimeout(connectTimer);
        let next;
        try {
          next = new URL(res.headers.location, url).toString();
        } catch (e) {
          res.resume();
          return reject(e);
        }
        res.resume(); // drain socket so keep-alive agent can reuse it
        const nextMethod = status === 303 ? 'GET' : method;
        upstreamRequest(next, extraHeaders, nextMethod, redirectDepth + 1, 0)
          .then(resolve)
          .catch(reject);
        return;
      }

      settled = true;
      clearTimeout(connectTimer);
      res.finalUrl = url.href;
      // Guard against mid-stream stalls without cutting off large healthy segments.
      res.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
        res.destroy(new Error('Upstream stream idle timeout'));
      });
      resolve(res);
    });

    req.on('socket', (sock) => {
      try {
        sock.setNoDelay(true);
      } catch {
        /* ignore */
      }
    });

    const connectTimer = setTimeout(() => {
      if (!settled) req.destroy(new Error('Upstream timeout'));
    }, UPSTREAM_TIMEOUT_MS);

    req.on('error', (err) => {
      clearTimeout(connectTimer);
      if (settled) return;
      settled = true;
      if (
        attempt === 0 &&
        (method === 'GET' || method === 'HEAD') &&
        isRetryableSocketError(err)
      ) {
        upstreamRequest(targetUrl, extraHeaders, method, redirectDepth, attempt + 1)
          .then(resolve)
          .catch(reject);
        return;
      }
      reject(err);
    });

    req.end();
  });
}

/** Collect a response body into a Buffer (bounded by maxBytes to prevent OOM). */
function readBuffer(res, maxBytes = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    res.on('data', (c) => {
      if (done) return;
      total += c.length;
      if (total > maxBytes) {
        done = true;
        res.destroy();
        reject(new Error('Upstream response exceeded max buffer size'));
        return;
      }
      chunks.push(c);
    });
    res.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks, total));
    });
    res.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

/**
 * Read an upstream response as UTF-8 text, transparently decompressing gzip,
 * deflate, or brotli if the CDN compressed the manifest despite identity.
 */
async function readText(res, maxBytes = 8 * 1024 * 1024) {
  const buf = await readBuffer(res, maxBytes);
  const enc = String(res.headers['content-encoding'] || '')
    .trim()
    .toLowerCase();
  if (!enc || enc === 'identity') return buf.toString('utf8');
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf).toString('utf8');
    if (enc === 'deflate') return zlib.inflateSync(buf).toString('utf8');
    if (enc === 'br') return zlib.brotliDecompressSync(buf).toString('utf8');
  } catch {
    /* fall back to raw UTF-8 if header lied */
  }
  return buf.toString('utf8');
}

module.exports = { upstreamRequest, readBuffer, readText };
