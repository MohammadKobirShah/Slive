'use strict';
const { spawnSync } = require('child_process');
const path = require('path');

const SUITES = [
  'parse.test.js',
  'agent.test.js',
  'e2e.js',
  'e2e-aes.js',
  'e2e-proxy.js',
  'e2e-follow.js',
  'e2e-cache.js',
  'e2e-auth.js',
  'e2e-deep.js',
];

let failed = 0;
const tAll = Date.now();

for (const name of SUITES) {
  const file = path.join(__dirname, name);
  const t0 = Date.now();
  const res = spawnSync(process.execPath, [file], { encoding: 'utf8' });
  const ms = Date.now() - t0;
  if (res.status === 0) {
    console.log(`✅ PASS  ${name.padEnd(18)} (${ms}ms)`);
  } else {
    failed++;
    console.error(`❌ FAIL  ${name.padEnd(18)} (${ms}ms)`);
    if (res.stdout) console.error(res.stdout);
    if (res.stderr) console.error(res.stderr);
  }
}

console.log(
  `\n${SUITES.length - failed}/${SUITES.length} suites passed in ${Date.now() - tAll}ms`
);
process.exit(failed ? 1 : 0);
