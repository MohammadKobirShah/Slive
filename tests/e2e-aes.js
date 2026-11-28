'use strict';
// Deep test: AES-128 encrypted HLS through the relay.
// Mock CDN serves a master -> variant that carries #EXT-X-KEY:METHOD=AES-128
// (URI="key.bin") plus a #EXT-X-MEDIA subtitle, then verifies the key URI is
// rewritten to the relay, the key itself streams through (binary), and the
// subtitle manifest + its segments are proxied too.
const http = require('http');
const { URL } = require('url');

const CDN = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://cdn');
  const p = u.pathname;

  if (p === '/hls/live/1/SET/master.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\n720p/index.m3u8\n');
    return;
  }
  if (p === '/hls/live/1/SET/720p/index.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end(
      [
        '#EXTM3U',
        '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",URI="subs.m3u8"',
        '#EXTINF:-1,',
        'seg0.ts',
        '#EXTINF:-1,',
        'seg1.ts',
        '',
      ].join('\n')
    );
    return;
  }
  if (p === '/hls/live/1/SET/720p/key.bin') {
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', '16');
    res.end(Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10]));
    return;
  }
  if (p === '/hls/live/1/SET/720p/subs.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXTINF:-1,\nsub0.vtt\n');
    return;
  }
  if (p === '/hls/live/1/SET/720p/sub0.vtt') {
    res.setHeader('Content-Type', 'text/vtt');
    res.setHeader('Content-Length', '3');
    res.end('WEB');
    return;
  }
  if (p.endsWith('.ts')) {
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Content-Length', '5');
    res.end('TSBIN');
    return;
  }
  res.statusCode = 404;
  res.end('nope');
});

const SRC = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.end(
    [
      '#EXTM3U',
      '# Token Exp  : 29 Nov 2099, 06:29:50 IST',
      '#EXTINF:-1 tvg-id="set" tvg-name="SET" tvg-logo="" group-title="IN",SET',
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
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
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
  process.env.UPSTREAM_PROXY = '';
  process.env.MANIFEST_CACHE_TTL = '0';
  process.env.WARMUP = 'false';

  const app = require('../src/server');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const PORT = server.address().port;

  const fails = [];
  const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + ' — ' + m); if (!c) fails.push(m); };

  // variant (carries AES-128 key + subtitle media)
  const variant = await get(PORT, '/ch/set/hls/live/1/SET/720p/index.m3u8');
  ok(variant.status === 200, 'variant proxied (200)');
  ok(/#EXT-X-KEY:METHOD=AES-128,URI="[^"]*key\.bin"/.test(variant.body.toString()), 'AES-128 key URI rewritten to relay');
  ok(!variant.body.toString().includes('URI="key.bin"'), 'key URI no longer points at origin');
  ok(/#EXT-X-MEDIA:TYPE=SUBTITLES.*URI="[^"]*subs\.m3u8"/.test(variant.body.toString()), 'subtitle #EXT-X-MEDIA URI rewritten to relay');

  // the AES-128 key itself, fetched through the relay
  const keyRelay = (variant.body.toString().match(/URI="([^"]*key\.bin)"/) || [])[1];
  ok(!!keyRelay, 'extracted relay key URL');
  const key = await get(PORT, keyRelay);
  ok(key.status === 200 && key.body.length === 16, 'AES-128 key streamed through relay (16 bytes)');

  // subtitle manifest + its segment
  const subsRelay = (variant.body.toString().match(/URI="([^"]*subs\.m3u8)"/) || [])[1];
  const subs = await get(PORT, subsRelay);
  ok(subs.status === 200 && /sub0\.vtt/.test(subs.body.toString()), 'subtitle manifest proxied');
  const subRelay = (subs.body.toString().match(/([^\s]*sub0\.vtt)/) || [])[1];
  const sub = await get(PORT, subRelay);
  ok(sub.status === 200 && sub.body.toString() === 'WEB', 'subtitle segment proxied');

  // regular segment still works alongside encryption
  const seg = await get(PORT, '/ch/set/hls/live/1/SET/720p/seg0.ts');
  ok(seg.status === 200 && seg.body.toString() === 'TSBIN', 'encrypted-stream segment proxied');

  await new Promise((r) => server.close(r));
  CDN.close();
  SRC.close();
  console.log('\n' + (fails.length ? '❌ ' + fails.length + ' failed' : '✅ all passed'));
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
