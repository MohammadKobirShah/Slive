'use strict';
// Follow-variant test: when a master playlist has multiple #EXT-X-STREAM-INF
// variants, the relay should follow the highest-BANDWIDTH one server-side and
// return that media playlist directly (no extra master->variant round trip).
const http = require('http');
const { URL } = require('url');

const CDN = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://cdn').pathname;
  if (p === '/hls/live/1/SET/master.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end(
      [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=800000',
        '720p/index.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=3000000',
        '1080p/index.m3u8',
        '',
      ].join('\n')
    );
  } else if (p === '/hls/live/1/SET/720p/index.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXTINF:-1,\nsegA.ts\n');
  } else if (p === '/hls/live/1/SET/1080p/index.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXTINF:-1,\nsegB.ts\n');
  } else if (p.endsWith('.ts')) {
    res.setHeader('Content-Type', 'video/mp2t');
    res.end('TSBIN');
  } else { res.statusCode = 404; res.end('nope'); }
});

const SRC = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.end(
    ['#EXTM3U', '# Token Exp  : 29 Nov 2099, 06:29:50 IST',
     '#EXTINF:-1 tvg-id="set" tvg-name="SET" group-title="IN",SET',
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
  await new Promise((r) => SRC.listen(0, '127.0.0.1', r));
  const CDN_PORT = CDN.address().port;
  const SRC_PORT = SRC.address().port;
  process.env.CDN_PORT = CDN_PORT;
  process.env.PORT = '0';
  process.env.SOURCE_PLAYLIST_URL = 'http://127.0.0.1:' + SRC_PORT + '/playlist.m3u';
  process.env.UPSTREAM_PROXY = '';
  process.env.MANIFEST_CACHE_TTL = '0';
  process.env.WARMUP = 'false';

  const app = require('../src/server');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const PORT = server.address().port;

  const fails = [];
  const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + ' — ' + m); if (!c) fails.push(m); };

  const master = await get(PORT, '/ch/set/hls/live/1/SET/master.m3u8?hdnea=dummy');
  ok(master.status === 200, 'master request returns 200');
  ok(!/#EXT-X-STREAM-INF/.test(master.body), 'no STREAM-INF returned (master was followed)');
  ok(/segB\.ts/.test(master.body), 'highest-bandwidth variant (1080p/segB) was selected');
  ok(!/segA\.ts/.test(master.body), 'lower-bandwidth variant (720p/segA) was NOT selected');
  ok(master.body.includes('/ch/set/hls/live/1/SET/1080p/segB.ts'), 'selected variant segments rewritten to relay');

  const seg = await get(PORT, '/ch/set/hls/live/1/SET/1080p/segB.ts');
  ok(seg.status === 200 && seg.body === 'TSBIN', 'segment of followed variant streams');

  await new Promise((r) => server.close(r));
  CDN.close(); SRC.close();
  console.log('\n' + (fails.length ? '❌ ' + fails.length + ' failed' : '✅ all passed'));
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
