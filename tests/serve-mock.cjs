'use strict';
// 用内存 OSS 发布几个作品，再以“OSS 静态网站托管”的规则在 localhost 提供访问，供浏览器端到端测试。
const http = require('node:http');
const path = require('node:path');
const mock = require('./offline.cjs');
const { runAction } = require('../plugin/node/lib/sites.cjs');

const PORT = Number(process.env.PORT || 8787);
const config = { region: 'cn-hangzhou', bucket: 'magiclizi-sites', domain: 'sites.magiclizi.com', homeTitle: 'Magic Lizi', homeSubtitle: '我做的网页、小游戏和小工具', keepVersions: 5 };
const run = (action, args = {}) => runAction({ action, args, config, credentials: { accessKeyId: 'a', accessKeySecret: 'b' }, progress: () => {} });
const FIX = path.join(__dirname, 'fixtures');

(async () => {
  await run('setup');
  await run('publish', { folder: path.join(FIX, 'web'), slug: 'snake', mode: 'create', title: 'Snake 贪吃蛇', description: '经典小游戏，方向键控制' });
  await run('publish', { folder: path.join(FIX, 'web'), slug: 'locked-demo', mode: 'create', title: '加密演示', description: '需要密码才能玩', password: 'test1234' });
  await run('publish', { folder: path.join(FIX, 'unity'), slug: 'space-game', mode: 'create', title: 'Space Shooter', description: 'Unity WebGL 示例' });

  http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let key = decodeURIComponent(url.pathname.slice(1));
    if (key === '' || key.endsWith('/')) key += 'index.html';
    const obj = mock.store.get(key);
    if (obj) {
      const h = { 'Content-Type': obj.headers.contentType || 'application/octet-stream', 'Cache-Control': obj.headers.cacheControl || 'no-cache' };
      if (obj.headers.contentEncoding) h['Content-Encoding'] = obj.headers.contentEncoding;
      res.writeHead(200, h);
      res.end(req.method === 'HEAD' ? undefined : obj.body);
      return;
    }
    if (mock.store.has(key + '/index.html')) {
      res.writeHead(302, { Location: url.pathname + '/' });
      res.end();
      return;
    }
    const nf = mock.store.get('404.html');
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(nf ? nf.body : 'not found');
  }).listen(PORT, '127.0.0.1', () => console.log('READY http://localhost:' + PORT));
})().catch((e) => { console.error(e); process.exit(1); });
