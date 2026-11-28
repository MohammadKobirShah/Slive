'use strict';
// Full relay chain THROUGH a real upstream HTTP proxy (not DIRECT mode).
// Spins up: a mock CDN (http), a minimal forward HTTP proxy, a source playlist,
// and Slive with UPSTREAM_PROXY=<the proxy>. Asserts that channel/segment/key
// requests are actually routed via the proxy (proxy request counter > 0) and
// that the relay still rewrites + streams correctly.
const http = require('http');
const { URL } = require('url');

const CDN = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://cdn').pathname;
  if (p === '/hls/live/1/SET/master.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\n720p/index.m3u8\n');
  } else if (p === '/hls/live/1/SET/720p/index.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:-1,\nseg0.ts\n');
  } else if (p === '/hls/live/1/SET/720p/key.bin') {
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', '16');
    res.end(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]));
  } else if (p.endsWith('.ts')) {
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Content-Length', '5');
    res.end('TSBIN');
  } else { res.statusCode = 404; res.end('nope'); }
});

// Minimal forward HTTP proxy (handles "GET http://host/path HTTP/1.1").
let proxyHits = 0;
const PROXY = http.createServer((req, res) => {
  proxyHits++;
  const target = new URL(req.url); // absolute URL for forward proxying
  const creq = http.request(
    { host: target.hostname, port: target.port || 80, path: target.pathname + target.search, method: req.method, headers: req.headers },
    (cres) => { res.writeHead(cres.statusCode, cres.headers); cres.pipe(res); }
  );
  creq.on('error', () => { res.statusCode = 502; res.end('proxy error'); });
  req.pipe(creq);
});

const SRC = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.end(
    ['#EXTM3U', '# Token Exp  : 29 Nov 2099, 06:29:50 IST',
     '#EXTINF:-1 tvg-id="set" tvg-name="SET" group-title="IN",SET',
     '#EXTVLCOPT:http-user-agent=UA', '#EXTVLCOPT:http-referrer=https://x/',
     '#EXTVLCOPT:http-cookie=hdnea=dummy',
     'http://127.0.0.1:' + (process.env.CDN_PORT) + '/hls/live/1/SET/master.m3u8?hdnea=dummy', ''].join('\n')
  );
});

function get(port, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject); req.end();
  });
}

(async () => {
  await new Promise((r) => CDN.listen(0, '127.0.0.1', r));
  await new Promise((r) => PROXY.listen(0, '127.0.0.1', r));
  await new Promise((r) => SRC.listen(0, '127.0.0.1', r));
  const CDN_PORT = CDN.address().port;
  const PROXY_PORT = PROXY.address().port;
  const SRC_PORT = SRC.address().port;
  process.env.CDN_PORT = CDN_PORT;
  process.env.PORT = '0';
  process.env.SOURCE_PLAYLIST_URL = 'http://127.0.0.1:' + SRC_PORT + '/playlist.m3u';
  process.env.UPSTREAM_PROXY = 'http://127.0.0.1:' + PROXY_PORT;
  process.env.MANIFEST_CACHE_TTL = '0';
  process.env.WARMUP = 'false';

  const app = require('../src/server');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const PORT = server.address().port;

  const fails = [];
  const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + ' — ' + m); if (!c) fails.push(m); };

  const heal = await get(PORT, '/api/health');
  ok(JSON.parse(heal.body).proxy === 'http://127.0.0.1:' + PROXY_PORT, 'relay reports upstream proxy');

  const master = await get(PORT, '/ch/set/hls/live/1/SET/master.m3u8?hdnea=dummy');
  ok(master.status === 200 && !/#EXT-X-STREAM-INF/.test(master.body) && master.body.includes('/ch/set/hls/live/1/SET/720p/seg0.ts'), 'master followed to variant + proxied via upstream proxy');

  const variant = await get(PORT, '/ch/set/hls/live/1/SET/720p/index.m3u8');
  ok(variant.body.includes('URI="') && /key\.bin/.test(variant.body), 'variant (AES-128 key) proxied');

  const keyRelay = (variant.body.match(/URI="([^"]*key\.bin)"/) || [])[1];
  const key = await get(PORT, keyRelay);
  ok(key.status === 200 && key.body.length === 16, 'AES-128 key streamed through proxy');

  const seg = await get(PORT, '/ch/set/hls/live/1/SET/720p/seg0.ts');
  ok(seg.status === 200 && seg.body === 'TSBIN', 'segment streamed through proxy');

  const st = await get(PORT, '/api/selftest');
  ok(JSON.parse(st.body).ok === true, 'selftest ok through proxy');

  ok(proxyHits >= 5, 'upstream proxy was actually used (' + proxyHits + ' hits)');

  await new Promise((r) => server.close(r));
  CDN.close(); PROXY.close(); SRC.close();
  console.log('\n' + (fails.length ? '❌ ' + fails.length + ' failed' : '✅ all passed'));
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
