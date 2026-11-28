'use strict';
// Local end-to-end test for Slive WITHOUT the geolocked upstream proxy.
// Spins up a mock CDN (master.m3u8 -> variant -> .ts) and a mock source
// playlist, runs the real Slive server against them (DIRECT mode), then
// exercises: /playlist.m3u, /api/channels, /ch/... manifest rewrite, and a
// segment stream. Validates the whole relay chain except the external proxy.
const http = require('http');
const path = require('path');
const { URL } = require('url');

// ── mock CDN ────────────────────────────────────────────────────────────────────
const CDN = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://cdn');
  if (u.pathname === '/hls/live/1/SET/master.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\n720p/index.m3u8\n');
    return;
  }
  if (u.pathname === '/hls/live/1/SET/720p/index.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXTINF:-1,\nseg0.ts\nseg1.ts\n');
    return;
  }
  if (u.pathname.endsWith('.ts')) {
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Content-Length', '5');
    res.end('TSBIN');
    return;
  }
  res.statusCode = 404; res.end('nope');
});

// ── mock source playlist host ───────────────────────────────────────────────────
const SRC = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.end(
    [
      '#EXTM3U',
      '# Token Exp  : 29 Nov 2099, 06:29:50 IST',
      '#EXTINF:-1 tvg-id="set" tvg-name="SET" tvg-logo="http://cdn/logo.png" group-title="IN",SET',
      '#EXTVLCOPT:http-user-agent=TestUA',
      '#EXTVLCOPT:http-referrer=https://www.example.com/',
      '#EXTVLCOPT:http-cookie=hdnea=dummy',
      'http://127.0.0.1:' + (process.env.CDN_PORT) + '/hls/live/1/SET/master.m3u8?hdnea=dummy',
      '',
    ].join('\n')
  );
});

function get(port, p, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, headers: headers || {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  await new Promise((r) => CDN.listen(0, '127.0.0.1', r));
  await new Promise((r) => SRC.listen(0, '127.0.0.1', r));
  const CDN_PORT = CDN.address().port;
  const SRC_PORT = SRC.address().port;
  process.env.CDN_PORT = CDN_PORT;
  process.env.PORT = '0';
  process.env.SOURCE_PLAYLIST_URL = 'http://127.0.0.1:' + SRC_PORT + '/playlist.m3u';
  process.env.UPSTREAM_PROXY = ''; // DIRECT
  process.env.MANIFEST_CACHE_TTL = '0';
  process.env.WARMUP = 'false';

  const app = require('../src/server');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const PORT = server.address().port;
  const base = 'http://127.0.0.1:' + PORT;

  const fails = [];
  const ok = (cond, msg) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + msg); if (!cond) fails.push(msg); };

  // 1) source fetch + parse
  const health = await get(PORT, '/api/health');
  ok(health.status === 200 && health.body.includes('"channels":1'), 'health reports 1 channel');

  // 2) combined playlist rewrites to /ch/...
  const pl = await get(PORT, '/playlist.m3u');
  ok(pl.body.includes('/ch/set/hls/live/1/SET/master.m3u8'), 'combined playlist points to relay URL');
  ok(!pl.body.includes('http://127.0.0.1:' + CDN_PORT), 'combined playlist does NOT leak CDN host');

  // 3) channel list
  const ch = await get(PORT, '/api/channels');
  const j = JSON.parse(ch.body);
  ok(j.channels.length === 1 && j.channels[0].url.includes('/ch/set/'), 'api/channels returns relay url');

  // 4) master.m3u8 is followed server-side to its (single) variant, so the
  //    response is the media playlist (segments rewritten), no STREAM-INF left.
  const master = await get(PORT, '/ch/set/hls/live/1/SET/master.m3u8?hdnea=dummy');
  ok(master.status === 200, 'master.m3u8 proxied (200)');
  ok(!/#EXT-X-STREAM-INF/.test(master.body), 'master followed to variant (no STREAM-INF in response)');
  ok(master.body.includes('/ch/set/hls/live/1/SET/720p/seg0.ts'), 'followed variant segments rewritten to relay path');

  // 5) variant reachable directly + rewritten to segment
  const variant = await get(PORT, '/ch/set/hls/live/1/SET/720p/index.m3u8');
  ok(variant.body.includes('/ch/set/hls/live/1/SET/720p/seg0.ts'), 'segment rewritten to relay path');

  // 6) segment streamed
  const seg = await get(PORT, '/ch/set/hls/live/1/SET/720p/seg0.ts');
  ok(seg.status === 200 && seg.body === 'TSBIN', 'segment streamed through relay');

  // 7) selftest
  const st = await get(PORT, '/api/selftest');
  ok(JSON.parse(st.body).ok === true, 'selftest ok');

  await new Promise((r) => server.close(r));
  CDN.close(); SRC.close();
  console.log('\n' + (fails.length ? ('❌ ' + fails.length + ' failed') : '✅ all passed'));
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
