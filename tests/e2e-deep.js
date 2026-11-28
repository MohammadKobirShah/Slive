'use strict';
// Comprehensive deep test suite for Slive:
//  1. Akamai hdnea raw query preservation (no URLSearchParams %7E/%3D/%2F mangling)
//  2. Stale client hdnea auto-upgrade + 403 early-token-rotation auto-healing
//  3. 1-hop variantResolutionCache (skips master.m3u8 re-fetch on subsequent live polls)
//  4. Singleflight manifest coalescing under 25x concurrent thundering herd
//  5. AVERAGE-BANDWIDTH vs BANDWIDTH + audio-only filtering + demuxed #EXT-X-MEDIA:TYPE=AUDIO preservation
//  6. 302 CDN edge redirect resolution (res.finalUrl) + Set-Cookie (hdntl) jar + gzip manifest decompression
//  7. Bounded ByteLRU segment/key RAM cache + HTTP Range (206 / 416) + HEAD fast-abort
//  8. Stale-manifest fallback on transient upstream 503 + stale source-playlist fallback on provider outage
//  9. Keep-alive ECONNRESET transparent socket-retry recovery
// 10. Clean /live/:id.m3u8 endpoint, comma-in-name M3U parsing, KEYFORMATURI safety, proxy URL normalization

const http = require('http');
const zlib = require('zlib');
const { URL } = require('url');

let currentValidHdnea = 'hdnea=exp=1999999999~acl=/*~id=111~hmac=VALID_ONE';
let srcHealthy = true;
let cdnOutage = false;
let resetNextSocket = false;
let masterHits = 0;
let variantHits = 0;
let herdUpstreamHits = 0;
let segUpstreamHits = 0;
let headAbortedCleanly = false;
let lastChunkCookie = '';

const CDN = http.createServer((req, res) => {
  if (resetNextSocket) {
    resetNextSocket = false;
    req.socket.destroy();
    return;
  }
  if (cdnOutage) {
    res.statusCode = 503;
    res.end('cdn temporary outage');
    return;
  }

  const rawUrl = req.url;
  const u = new URL(rawUrl, 'http://cdn');
  const p = u.pathname;

  // Channel 1: Akamai strict hdnea check + master -> variant + 1-hop variant cache
  if (p === '/hls/live/1/SET/master.m3u8') {
    masterHits++;
    // Strict Akamai EdgeAuth simulation: reject if ~, =, or /* were percent-encoded!
    if (/%7E|%3D|%2F/i.test(rawUrl)) {
      res.statusCode = 403;
      res.end('mangled_hdnea_encoding');
      return;
    }
    if (!rawUrl.includes(currentValidHdnea) || !(req.headers.cookie || '').includes(currentValidHdnea)) {
      res.statusCode = 403;
      res.end('expired_or_invalid_hdnea');
      return;
    }
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end(
      [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=9999999,CODECS="mp4a.40.2"',
        'audio_only/index.m3u8',
        '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=800000,BANDWIDTH=4500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
        '1080p/index.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',
        '720p/index.m3u8',
        '',
      ].join('\n')
    );
    return;
  }

  if (p === '/hls/live/1/SET/1080p/index.m3u8') {
    variantHits++;
    if (!(req.headers.cookie || '').includes(currentValidHdnea)) {
      res.statusCode = 403;
      res.end('variant_cookie_stale');
      return;
    }
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end(
      [
        '#EXTM3U',
        '#EXT-X-TARGETDURATION:4',
        '#EXT-X-KEY:METHOD=SAMPLE-AES,KEYFORMATURI="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",URI="key.bin"',
        '#EXTINF:4.0,',
        'seg0.ts?sn=100',
        '',
      ].join('\n')
    );
    return;
  }

  if (p === '/hls/live/1/SET/1080p/seg0.ts') {
    segUpstreamHits++;
    const payload = Buffer.from('0123456789'); // 10 bytes
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Content-Length', String(payload.length));
    res.end(payload);
    return;
  }

  if (p === '/hls/live/1/SET/1080p/big_probe.ts') {
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Content-Length', '1048576');
    res.write(Buffer.alloc(1024, 0x47));
    req.on('close', () => {
      headAbortedCleanly = true;
    });
    return; // intentionally keep open unless client aborts on HEAD
  }

  // Channel 2: Demuxed external #EXT-X-MEDIA:TYPE=AUDIO preservation
  if (p === '/hls/live/2/SPORTS/master.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end(
      [
        '#EXTM3U',
        '#EXT-X-INDEPENDENT-SEGMENTS',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-main",NAME="Hindi",DEFAULT=YES,AUTOSELECT=YES,URI="audio_hi/index.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-main",NAME="English",DEFAULT=NO,AUTOSELECT=YES,URI="audio_en/index.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,AUDIO="aud-main"',
        '480p/index.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud-main"',
        '1080p/index.m3u8',
        '',
      ].join('\n')
    );
    return;
  }

  // Channel 3: 302 Edge Redirect + Set-Cookie (hdntl) + Gzip-compressed manifest
  if (p === '/hls/live/3/EDGE/master.m3u8') {
    res.statusCode = 302;
    res.setHeader('Location', '/edge-node-77/sessionA/live.m3u8');
    res.end();
    return;
  }
  if (p === '/edge-node-77/sessionA/live.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Set-Cookie', 'hdntl=edge_session_ok; Path=/; HttpOnly');
    const gz = zlib.gzipSync(Buffer.from('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nchunk0.ts\n'));
    res.end(gz);
    return;
  }
  if (p === '/edge-node-77/sessionA/chunk0.ts') {
    lastChunkCookie = req.headers.cookie || '';
    res.setHeader('Content-Type', 'video/mp2t');
    res.end('EDGE_TS');
    return;
  }

  // Channel 4: Thundering herd slow manifest (40ms upstream latency)
  if (p === '/hls/live/4/HERD/master.m3u8') {
    herdUpstreamHits++;
    setTimeout(() => {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nh0.ts\n');
    }, 40);
    return;
  }

  res.statusCode = 404;
  res.end('not_found');
});

const SRC = http.createServer((req, res) => {
  if (!srcHealthy) {
    res.statusCode = 500;
    res.end('provider down');
    return;
  }
  const port = process.env.CDN_PORT;
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.end(
    [
      '#EXTM3U',
      '# Token Exp  : 29 Nov 2099, 06:29:50 IST',
      '#EXTINF:-1 tvg-id="set" tvg-name="SET" group-title="Movies, Live",Sony BBC Earth, HD',
      `#EXTVLCOPT:http-cookie=${currentValidHdnea}`,
      `http://127.0.0.1:${port}/hls/live/1/SET/master.m3u8?${currentValidHdnea}`,
      '#EXTINF:-1 tvg-id="sports" tvg-name="Sony Sports" group-title="Sports",Sony Sports',
      `http://127.0.0.1:${port}/hls/live/2/SPORTS/master.m3u8?${currentValidHdnea}`,
      '#EXTINF:-1 tvg-id="edge" tvg-name="Sony Edge" group-title="Live",Sony Edge',
      `http://127.0.0.1:${port}/hls/live/3/EDGE/master.m3u8?${currentValidHdnea}`,
      '#EXTINF:-1 tvg-id="herd" tvg-name="Sony Herd" group-title="Live",Sony Herd',
      `http://127.0.0.1:${port}/hls/live/4/HERD/master.m3u8`,
      '',
    ].join('\n')
  );
});

function reqHttp(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
          text: Buffer.concat(chunks).toString('utf8'),
        })
      );
    });
    req.on('error', reject);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await new Promise((r) => CDN.listen(0, '127.0.0.1', r));
  await new Promise((r) => SRC.listen(0, '127.0.0.1', r));
  process.env.CDN_PORT = String(CDN.address().port);
  process.env.PORT = '0';
  process.env.SOURCE_PLAYLIST_URL = `http://127.0.0.1:${SRC.address().port}/playlist.m3u`;
  process.env.UPSTREAM_PROXY = '';
  process.env.MANIFEST_CACHE_TTL = '80'; // short TTL so we can test expiry & 1-hop refresh quickly
  process.env.VARIANT_CACHE_TTL = '60000';
  process.env.SEGMENT_CACHE_MB = '8';
  process.env.WARMUP = 'false';

  const { normalizeProxyUrl } = require('../src/config');
  const app = require('../src/server');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const PORT = server.address().port;

  const fails = [];
  const ok = (cond, msg) => {
    console.log((cond ? 'PASS' : 'FAIL') + ' — ' + msg);
    if (!cond) fails.push(msg);
  };

  // 0) Config proxy URL normalization + comma-in-channel-name parsing
  ok(
    normalizeProxyUrl('20.235.56.94:8080') === 'http://20.235.56.94:8080' &&
      normalizeProxyUrl('http://20.235.56.94:8080') === 'http://20.235.56.94:8080' &&
      normalizeProxyUrl('') === '',
    'normalizeProxyUrl handles bare host:port and full URL'
  );

  const chRes = await reqHttp(PORT, 'GET', '/api/channels');
  const chJson = JSON.parse(chRes.text);
  const setCh = chJson.channels.find((c) => c.id === 'set');
  ok(
    setCh && setCh.name === 'Sony BBC Earth, HD',
    'M3U parser preserves commas inside channel display names ("' + (setCh && setCh.name) + '")'
  );

  // 1) Akamai raw hdnea preservation + AVERAGE-BANDWIDTH + audio-only skip + KEYFORMATURI untouched
  const r1 = await reqHttp(
    PORT,
    'GET',
    '/ch/set/hls/live/1/SET/master.m3u8?hdnea=exp=100~acl=/*~id=OLD~hmac=STALE_CLIENT_URL'
  );
  ok(r1.status === 200, 'stale client hdnea auto-upgraded + literal ~/*= preserved (200 OK)');
  ok(
    r1.text.includes('/ch/set/hls/live/1/SET/1080p/seg0.ts?sn=100'),
    'picked 1080p (BANDWIDTH=4.5M over 720p 2M despite AVERAGE-BANDWIDTH=800k, skipped audio-only 9.9M)'
  );
  ok(
    r1.text.includes('KEYFORMATURI="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"') &&
      r1.text.includes(',URI="http://127.0.0.1:' + PORT + '/ch/set/hls/live/1/SET/1080p/key.bin"'),
    'KEYFORMATURI preserved untouched while URI="key.bin" rewritten to relay'
  );

  // 2) 1-hop variantResolutionCache: wait for MANIFEST_CACHE_TTL to expire, then poll again
  const mBefore = masterHits;
  const vBefore = variantHits;
  await sleep(550); // effectiveManifestTtl min is 500ms when #EXT-X-TARGETDURATION is present
  const rPoll = await reqHttp(PORT, 'GET', '/live/set.m3u8');
  ok(rPoll.status === 200 && rPoll.headers['x-slive-cache'] === 'MISS', 'live /live/set.m3u8 refreshed after TTL');
  ok(
    masterHits === mBefore && variantHits === vBefore + 1,
    `1-hop variant refresh skipped master.m3u8 completely (masterDelta=${masterHits - mBefore}, variantDelta=${variantHits - vBefore})`
  );

  // 3) Automatic 403 token-rotation self-healing (across BOTH cold master AND variant hops!)
  await sleep(550);
  app._internals.variantResolutionCache.clear();
  currentValidHdnea = 'hdnea=exp=1999999999~acl=/*~id=222~hmac=ROTATED_NEW';
  const rHeal = await reqHttp(PORT, 'GET', '/live/set.m3u8');
  ok(
    rHeal.status === 200 && rHeal.text.includes('seg0.ts'),
    'upstream 403 triggered automatic source token refresh + healed both master and variant hops (200 OK)'
  );

  // 4) Stale-manifest fallback when CDN has a transient 503 outage during live polling
  await sleep(550);
  cdnOutage = true;
  const rStale = await reqHttp(PORT, 'GET', '/live/set.m3u8');
  cdnOutage = false;
  ok(
    rStale.status === 200 && rStale.headers['x-slive-cache'] === 'STALE' && rStale.text.includes('seg0.ts'),
    'transient CDN 503 served recent cached manifest (X-Slive-Cache: STALE) with zero stream interruption'
  );

  // 5) Thundering herd: 25 simultaneous requests to an uncached slow manifest -> 1 upstream fetch
  const herdResponses = await Promise.all(
    Array.from({ length: 25 }, () => reqHttp(PORT, 'GET', '/live/sony-herd.m3u8'))
  );
  ok(
    herdResponses.every((x) => x.status === 200 && x.text.includes('h0.ts')) && herdUpstreamHits === 1,
    `25 concurrent requests coalesced into 1 upstream fetch (got ${herdUpstreamHits})`
  );

  // 6) Demuxed external #EXT-X-MEDIA:TYPE=AUDIO preserved + pruned to best video variant
  const rSports = await reqHttp(PORT, 'GET', '/live/sony-sports.m3u8');
  ok(
    rSports.status === 200 &&
      rSports.text.includes('#EXT-X-MEDIA:TYPE=AUDIO') &&
      rSports.text.includes('/ch/sony-sports/hls/live/2/SPORTS/audio_hi/index.m3u8') &&
      rSports.text.includes('/ch/sony-sports/hls/live/2/SPORTS/1080p/index.m3u8') &&
      !rSports.text.includes('480p/index.m3u8'),
    'demuxed multi-audio master keeps #EXT-X-MEDIA audio tracks + locks to 1080p variant'
  );

  // 7) 302 Edge Redirect + Gzip manifest decompression + Set-Cookie (hdntl) jar forwarding
  const rEdge = await reqHttp(PORT, 'GET', '/live/sony-edge.m3u8');
  ok(
    rEdge.status === 200 &&
      rEdge.text.includes('/ch/sony-edge/edge-node-77/sessionA/chunk0.ts'),
    '302 redirect + gzipped manifest decompressed & resolved against post-redirect edge URL'
  );
  const rEdgeSeg = await reqHttp(PORT, 'GET', '/ch/sony-edge/edge-node-77/sessionA/chunk0.ts');
  ok(
    rEdgeSeg.status === 200 &&
      rEdgeSeg.text === 'EDGE_TS' &&
      lastChunkCookie.includes('hdntl=edge_session_ok') &&
      lastChunkCookie.includes('hdnea='),
    'Set-Cookie (hdntl) from manifest merged with hdnea cookie on subsequent segment request'
  );

  // 8) Segment RAM cache + Range (206 / 416) + HEAD fast-abort
  const seg1 = await reqHttp(PORT, 'GET', '/ch/set/hls/live/1/SET/1080p/seg0.ts?sn=100');
  const seg2 = await reqHttp(PORT, 'GET', '/ch/set/hls/live/1/SET/1080p/seg0.ts?sn=100');
  ok(
    seg1.status === 200 &&
      seg1.headers['x-slive-cache'] === 'MISS' &&
      seg2.status === 200 &&
      seg2.headers['x-slive-cache'] === 'HIT' &&
      segUpstreamHits === 1,
    `segment served from bounded RAM LRU on 2nd hit (upstream hits=${segUpstreamHits})`
  );

  const segRange = await reqHttp(PORT, 'GET', '/ch/set/hls/live/1/SET/1080p/seg0.ts?sn=100', {
    Range: 'bytes=2-5',
  });
  ok(
    segRange.status === 206 &&
      segRange.text === '2345' &&
      segRange.headers['content-range'] === 'bytes 2-5/10',
    'RAM-cached segment serves HTTP 206 Partial Content byte-range accurately'
  );

  const segBadRange = await reqHttp(PORT, 'GET', '/ch/set/hls/live/1/SET/1080p/seg0.ts?sn=100', {
    Range: 'bytes=50-60',
  });
  ok(segBadRange.status === 416, 'out-of-bounds Range returns 416');

  const headProbe = await reqHttp(PORT, 'HEAD', '/ch/set/hls/live/1/SET/1080p/big_probe.ts');
  await sleep(30);
  ok(
    headProbe.status === 200 &&
      headProbe.headers['content-length'] === '1048576' &&
      headProbe.body.length === 0 &&
      headAbortedCleanly,
    'HEAD probe returns headers immediately and aborts upstream segment body download'
  );

  // 9) Keep-alive socket reset auto-retry + Gzip /playlist.m3u + Provider outage resilience + SSRF guard
  resetNextSocket = true;
  const rReset = await reqHttp(PORT, 'GET', '/ch/sony-edge/edge-node-77/sessionA/chunk0.ts?uncached=1');
  ok(rReset.status === 200 && rReset.text === 'EDGE_TS', 'ECONNRESET on pooled socket transparently retried');

  srcHealthy = false;
  const plWhileDown = await reqHttp(PORT, 'GET', '/playlist.m3u');
  ok(
    plWhileDown.status === 200 && plWhileDown.text.includes('/ch/set/'),
    'source playlist outage seamlessly served from stale cache'
  );

  const ssrfEnc = Buffer.from('http://169.254.169.254/latest/meta-data/').toString('base64url');
  const ssrfRes = await reqHttp(PORT, 'GET', `/x/set/${ssrfEnc}`);
  ok(ssrfRes.status === 400, 'cloud metadata SSRF target blocked on /x/:id/:enc');

  await new Promise((r) => server.close(r));
  CDN.close();
  SRC.close();
  console.log('\n' + (fails.length ? '❌ ' + fails.length + ' failed' : '✅ all deep tests passed'));
  process.exit(fails.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
