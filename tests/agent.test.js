'use strict';
// Regression test: the proxy-agent packages (v7) export a NAMESPACE object
// ({ HttpsProxyAgent }), not the class itself. `require('...')` therefore
// returns an object, and calling `new` on it throws "is not a constructor".
// This test fails fast if that shape changes again.
const HttpsProxyAgent = require('https-proxy-agent').HttpsProxyAgent || require('https-proxy-agent');
const HttpProxyAgent = require('http-proxy-agent').HttpProxyAgent || require('http-proxy-agent');

const fails = [];
const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + ' — ' + m); if (!c) fails.push(m); };

ok(typeof HttpsProxyAgent === 'function', 'HttpsProxyAgent is a constructor');
ok(typeof HttpProxyAgent === 'function', 'HttpProxyAgent is a constructor');

let hInst;
try { hInst = new HttpsProxyAgent('http://127.0.0.1:1'); } catch (e) { /* ok */ }
ok(hInst && typeof hInst === 'object', 'new HttpsProxyAgent(...) constructs');

let hhInst;
try { hhInst = new HttpProxyAgent('http://127.0.0.1:1'); } catch (e) { /* ok */ }
ok(hhInst && typeof hhInst === 'object', 'new HttpProxyAgent(...) constructs');

console.log('\n' + (fails.length ? '❌ ' + fails.length + ' failed' : '✅ all passed'));
process.exit(fails.length ? 1 : 0);
