'use strict';
// Cache test: within MANIFEST_CACHE_TTL, a repeated channel request must be served
// from the in-memory cache (no new upstream hit) — this is what makes live
// playback smooth (the player polls the manifest several times per second).
const http = require('http');
const { URL } = require('url');

let cdnHits = 0;
const CDN = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://cdn').pathname;
  if (p === '/hls/live/1/SET/master.m3u8') {
    cdnHits++;
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\n720p/index.m3u8\n');
  } else if (p === '/hls/live/1/SET/720p/index.m3u8') {
    cdnHits++;
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXTINF:-1,\nseg0.ts\n');
  } else if (p.endsWith('.ts')) {
    res.setHeader('Content-Type', 'video/mp2t'); res.setHeader('Content-Length', '5'); res.end('TSBIN');
  } else { res.statusCode = 404; res.end('nope'); }
});

const SRC = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.end(['#EXTM3U', '# Token Exp  : 29 Nov 2099, 06:29:50 IST',
    '#EXTINF:-1 tvg-id="set" tvg-name="SET" group-title="IN",SET',
    '#EXTVLCOPT:http-cookie=hdnea=dummy',
    'http://127.0.0.1:' + (process.env.CDN_PORT) + '/hls/live/1/SET/master.m3u8?hdnea=dummy', ''].join('\n'));
});

function get(port, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, cache: res.headers['x-slive-cache'], body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject); req.end();
  });
}

(async () => {
  await new Promise((r) => CDN.listen(0, '127.0.0.1', r));
  await new Promise((r) => SRC.listen(0, '127.0.0.1', r));
  process.env.CDN_PORT = CDN.address().port;
  process.env.PORT = '0';
  process.env.SOURCE_PLAYLIST_URL = 'http://127.0.0.1:' + SRC.address().port + '/playlist.m3u';
  process.env.UPSTREAM_PROXY = '';
  process.env.MANIFEST_CACHE_TTL = '3000';
  process.env.WARMUP = 'false';

  const app = require('../src/server');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const PORT = server.address().port;

  const fails = [];
  const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + ' — ' + m); if (!c) fails.push(m); };

  const hitsBefore = cdnHits;
  const r1 = await get(PORT, '/ch/set/hls/live/1/SET/master.m3u8?hdnea=dummy');
  ok(r1.status === 200, 'first request 200');
  ok(r1.cache === 'MISS', 'first request served MISS (got ' + r1.cache + ')');
  ok(r1.body.includes('/ch/set/hls/live/1/SET/720p/seg0.ts'), 'followed variant returned');

  const r2 = await get(PORT, '/ch/set/hls/live/1/SET/master.m3u8?hdnea=dummy');
  ok(r2.cache === 'HIT', 'second request served HIT (got ' + r2.cache + ')');

  // No NEW upstream (CDN) manifest hits on the cached second request.
  ok(cdnHits === hitsBefore + 2, 'only the initial master+variant hits reached CDN, cache served the rest (' + cdnHits + ')');

  await new Promise((r) => server.close(r));
  CDN.close(); SRC.close();
  console.log('\n' + (fails.length ? '❌ ' + fails.length + ' failed' : '✅ all passed'));
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
