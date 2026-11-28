'use strict';
// Auth + CORS preflight + Gzip listing test:
// Verifies AUTH_TOKEN gates /playlist.m3u, /api/channels, /ch/*, /x/*, /live/*,
// accepts ?token=, X-Token, and Authorization: Bearer, while allowing CORS
// OPTIONS preflights (204) without requiring credentials.

const http = require('http');
const zlib = require('zlib');
const { URL } = require('url');

const CDN = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://cdn').pathname;
  if (p === '/hls/live/1/SET/master.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n');
    return;
  }
  if (p.endsWith('.ts')) {
    res.setHeader('Content-Type', 'video/mp2t');
    res.end('TS_AUTH_OK');
    return;
  }
  res.statusCode = 404;
  res.end('nope');
});

const SRC = http.createServer((req, res) => {
  const lines = ['#EXTM3U', '# Token Exp  : 29 Nov 2099, 06:29:50 IST'];
  // Generate 15 channels so /playlist.m3u exceeds 1 KB and exercises gzip compression
  for (let i = 1; i <= 15; i++) {
    lines.push(`#EXTINF:-1 tvg-id="ch${i}" tvg-name="Channel ${i}" group-title="Group",Channel ${i}`);
    lines.push(`http://127.0.0.1:${process.env.CDN_PORT}/hls/live/1/SET/master.m3u8?hdnea=tok${i}`);
  }
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.end(lines.join('\n') + '\n');
});

function reqHttp(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const body =
          res.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(raw) : raw;
        resolve({ status: res.statusCode, headers: res.headers, text: body.toString('utf8') });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  await new Promise((r) => CDN.listen(0, '127.0.0.1', r));
  await new Promise((r) => SRC.listen(0, '127.0.0.1', r));
  process.env.CDN_PORT = String(CDN.address().port);
  process.env.PORT = '0';
  process.env.SOURCE_PLAYLIST_URL = `http://127.0.0.1:${SRC.address().port}/playlist.m3u`;
  process.env.UPSTREAM_PROXY = '';
  process.env.AUTH_TOKEN = 'supersecret';
  process.env.MANIFEST_CACHE_TTL = '0';
  process.env.WARMUP = 'false';

  const app = require('../src/server');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const PORT = server.address().port;

  const fails = [];
  const ok = (c, m) => {
    console.log((c ? 'PASS' : 'FAIL') + ' — ' + m);
    if (!c) fails.push(m);
  };

  // 1) Unauthenticated requests rejected with 403
  const noTok = await reqHttp(PORT, 'GET', '/playlist.m3u');
  ok(noTok.status === 403, 'unauthenticated /playlist.m3u rejected (403)');

  const noTokLive = await reqHttp(PORT, 'GET', '/live/channel-1.m3u8');
  ok(noTokLive.status === 403, 'unauthenticated /live/:id.m3u8 rejected (403)');

  // 2) CORS OPTIONS preflight succeeds WITHOUT auth token
  const preflight = await reqHttp(PORT, 'OPTIONS', '/live/channel-1.m3u8', {
    Origin: 'https://player.example.com',
    'Access-Control-Request-Method': 'GET',
    'Access-Control-Request-Headers': 'x-token, range',
  });
  ok(
    preflight.status === 204 && preflight.headers['access-control-allow-origin'] === '*',
    'CORS OPTIONS preflight succeeds without credentials (204)'
  );

  // 3) Query ?token=, X-Token header, and Bearer header all work + gzip compression works
  const withQuery = await reqHttp(PORT, 'GET', '/playlist.m3u?token=supersecret', {
    'Accept-Encoding': 'gzip',
  });
  ok(
    withQuery.status === 200 &&
      withQuery.headers['content-encoding'] === 'gzip' &&
      withQuery.text.includes('token=supersecret'),
    '/playlist.m3u?token=... returns signed URLs with gzip compression'
  );

  const withHeader = await reqHttp(PORT, 'GET', '/api/channels', { 'X-Token': 'supersecret' });
  ok(withHeader.status === 200 && JSON.parse(withHeader.text).channels.length === 15, 'X-Token header accepted');

  const withBearer = await reqHttp(PORT, 'GET', '/live/channel-1.m3u8', {
    Authorization: 'Bearer supersecret',
  });
  ok(
    withBearer.status === 200 && withBearer.text.includes('token=supersecret'),
    'Bearer token accepted and rewritten segment URLs signed with token='
  );

  await new Promise((r) => server.close(r));
  CDN.close();
  SRC.close();
  console.log('\n' + (fails.length ? '❌ ' + fails.length + ' failed' : '✅ all auth tests passed'));
  process.exit(fails.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
