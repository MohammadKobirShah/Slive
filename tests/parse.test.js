'use strict';
// Validates parsing against the REAL premiumplugx playlist format:
//  - "# Token Exp  : 29 Nov 2026, 06:29:50 IST" header line
//  - per-channel #EXTINF + #EXTVLCOPT + #EXTHTTP + URL
//  - duplicate display names must get unique ids
const { parseM3U, parseExpFromText } = require('../src/playlist');

const HDNA = 'hdnea=exp=1795913990~acl=/*~id=88191865191505087692061948077734~hmac=37a668b304b73760aea56388875f2e39b74e1cff0be1be9239b1fb4532e808e7';
const UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

const SAMPLE = [
  '#EXTM3U',
  '# SonyLIV Direct CDN Playlist v3.0',
  '# Generated  : 28 Nov 2026, 22:32:01 IST',
  '# Token Exp  : 29 Nov 2026, 06:29:50 IST',
  '# CDN Host   : dishmt.slivcdn.com',
  '# Channels   : 22',
  '',
  '#EXTINF:-1 tvg-id="set-hd.sonyliv" tvg-name="SET HD" tvg-logo="" group-title="SonyLIV Entertainment",SET HD',
  `#EXTVLCOPT:http-user-agent=${UA}`,
  '#EXTVLCOPT:http-referrer=https://www.sonyliv.com/',
  `#EXTVLCOPT:http-cookie=${HDNA}`,
  `#EXTHTTP:{"User-Agent":"${UA}","Referer":"https://www.sonyliv.com/","Origin":"https://www.sonyliv.com","Cookie":"${HDNA}"}`,
  `https://dishmt.slivcdn.com/hls/live/2011671/SETHD/master.m3u8?${HDNA}`,
  '',
  '#EXTINF:-1 tvg-id="max-hd.sonyliv" tvg-name="Sony MAX HD" tvg-logo="" group-title="SonyLIV Movies",Sony MAX HD',
  `#EXTVLCOPT:http-user-agent=${UA}`,
  '#EXTVLCOPT:http-referrer=https://www.sonyliv.com/',
  `#EXTVLCOPT:http-cookie=${HDNA}`,
  `#EXTHTTP:{"User-Agent":"${UA}","Referer":"https://www.sonyliv.com/","Origin":"https://www.sonyliv.com","Cookie":"${HDNA}"}`,
  `https://dishmt.slivcdn.com/hls/live/2011670/SonyMaxhd/master.m3u8?${HDNA}`,
  '',
  '#EXTINF:-1 tvg-id="max.sonyliv" tvg-name="Sony MAX" tvg-logo="" group-title="SonyLIV Movies",Sony MAX',
  `#EXTVLCOPT:http-user-agent=${UA}`,
  '#EXTVLCOPT:http-referrer=https://www.sonyliv.com/',
  `#EXTVLCOPT:http-cookie=${HDNA}`,
  `https://dishmt.slivcdn.com/hls/live/2011670/SonyMaxsd/master.m3u8?${HDNA}`,
  '',
].join('\n');

const fails = [];
const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + ' — ' + m); if (!c) fails.push(m); };

const ch = parseM3U(SAMPLE);
ok(ch.length === 3, 'parsed 3 channels (got ' + ch.length + ')');

const ids = ch.map((c) => c.id);
ok(new Set(ids).size === ids.length, 'channel ids are unique: ' + ids.join(', '));

const set = ch.find((c) => c.tvgName === 'SET HD');
ok(set && set.id === 'set-hd', 'SET HD -> id set-hd');
ok(set && set.origin === 'https://dishmt.slivcdn.com', 'origin captured');
ok(set && set.streamPath.startsWith('/hls/live/2011671/SETHD/master.m3u8'), 'streamPath captured');
ok(set && set.headers.cookie.startsWith('hdnea='), 'cookie (hdnea) extracted');
ok(set && set.headers.referer === 'https://www.sonyliv.com/', 'referer extracted');
ok(set && set.headers.origin === 'https://www.sonyliv.com', 'origin header extracted');

const exp = parseExpFromText(SAMPLE, '');
ok(!isNaN(exp) && exp > Date.now(), 'Token Exp parsed into a future timestamp: ' + new Date(exp).toISOString());

console.log('\n' + (fails.length ? ('❌ ' + fails.length + ' failed') : '✅ all passed'));
process.exit(fails.length ? 1 : 0);
