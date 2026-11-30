'use strict';
// 运行全部离线测试：签名向量、CSR、业务流程、Service Worker 解密模拟。
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');

const node = process.execPath;
const here = (f) => path.join(__dirname, f);

function run(file) {
  console.log(`\n▶ ${file}`);
  const r = spawnSync(node, [here(file)], { stdio: 'inherit' });
  if (r.status !== 0) { console.error(`✕ ${file} failed`); process.exit(r.status || 1); }
}

run('sign-test.cjs');
run('csr-test.cjs');
run('flows-test.cjs');

const PORT = String(18000 + Math.floor(Math.random() * 1000));
console.log(`\n▶ serve-mock.cjs + sw-sim-test.cjs (port ${PORT})`);
const server = spawn(node, [here('serve-mock.cjs')], { env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'inherit'] });
const timer = setTimeout(() => { console.error('mock server did not start'); server.kill(); process.exit(1); }, 30000);
server.stdout.on('data', (d) => {
  if (!String(d).includes('READY')) return;
  clearTimeout(timer);
  const r = spawnSync(node, [here('sw-sim-test.cjs')], { env: { ...process.env, PORT }, stdio: 'inherit' });
  server.kill();
  if (r.status !== 0) { console.error('✕ sw-sim-test.cjs failed'); process.exit(r.status || 1); }
  console.log('\n✓ all tests passed');
});
