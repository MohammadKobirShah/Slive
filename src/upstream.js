'use strict';

const http = require('http');
const https = require('https');
const { URL } = require('url');
const HttpsProxyAgent = require('https-proxy-agent').HttpsProxyAgent || require('https-proxy-agent');
const HttpProxyAgent = require('http-proxy-agent').HttpProxyAgent || require('http-proxy-agent');
const { UPSTREAM_PROXY, MAX_REDIRECTS } = require('./config');

let _agentCache = null;
function getAgents() {
  if (!UPSTREAM_PROXY) return null;
  if (_agentCache) return _agentCache;
  _agentCache = {
    https: new HttpsProxyAgent(UPSTREAM_PROXY),
    http: new HttpProxyAgent(UPSTREAM_PROXY),
  };
  return _agentCache;
}

/**
 * Open an upstream request through the configured egress proxy (or DIRECT when
 * UPSTREAM_PROXY is empty). Follows redirects. Resolves to the final Node
 * IncomingMessage (caller reads status/headers/body). `extraHeaders` are merged
 * into the outbound request (used to inject UA/Referer/Origin/Cookie).
 */
function upstreamRequest(targetUrl, extraHeaders = {}, method = 'GET', redirectDepth = 0) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(targetUrl);
    } catch (e) {
      return reject(new Error('Invalid upstream URL: ' + targetUrl));
    }

    const agents = getAgents();
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;

    const headers = {};
    for (const [k, v] of Object.entries(extraHeaders || {})) {
      if (v != null && v !== '') headers[k] = v;
    }
    // Ask for uncompressed so we can rewrite manifests without decoding.
    if (!headers['accept-encoding']) headers['accept-encoding'] = 'identity';

    const options = {
      method,
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      headers,
    };
    if (agents) options.agent = isHttps ? agents.https : agents.http;

    const req = transport.request(options, (res) => {
      const status = res.statusCode;
      if (
        status >= 300 &&
        status < 400 &&
        res.headers.location &&
        redirectDepth < MAX_REDIRECTS
      ) {
        const next = new URL(res.headers.location, url).toString();
        res.resume(); // drain
        upstreamRequest(next, extraHeaders, method, redirectDepth + 1)
          .then(resolve)
          .catch(reject);
        return;
      }
      resolve(res);
    });

    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('Upstream timeout')));
    req.end();
  });
}

/** Collect a response body into a Buffer. */
function readBuffer(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
  });
}

module.exports = { upstreamRequest, readBuffer };
