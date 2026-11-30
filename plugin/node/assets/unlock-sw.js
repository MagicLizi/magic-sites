/* Magic Sites：站点已取消访问密码。若访客浏览器里还留着旧的解密 Worker，
 * 浏览器更新到这个版本后会立即注销自己并刷新页面，之后直接访问普通文件。 */
'use strict';

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) {
  event.waitUntil((async function () {
    await self.registration.unregister();
    const clients = await self.clients.matchAll({ type: 'window' });
    clients.forEach(function (client) {
      try { client.navigate(client.url); } catch (_) { /* ignore */ }
    });
  })());
});
