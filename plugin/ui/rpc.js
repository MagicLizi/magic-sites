/* 页面与 main.js 的同源 BroadcastChannel 通信。电子脑按需拉起，所以先 /wake 再发，
 * 并按 id 定期重发直到收到回执（main.js 按 id 去重）。 */
(function () {
  'use strict';
  var channel = new BroadcastChannel('magic-sites');
  var pending = new Map();
  var listeners = [];
  var lastWake = 0;

  function uid() {
    var b = new Uint8Array(8);
    crypto.getRandomValues(b);
    return Array.from(b, function (x) { return x.toString(16).padStart(2, '0'); }).join('');
  }

  function wake() {
    if (Date.now() - lastWake < 15000) return Promise.resolve();
    lastWake = Date.now();
    return fetch('/wake').then(function () {}, function () {});
  }

  function call(method, params) {
    return new Promise(function (resolve, reject) {
      var id = uid();
      var send = function () { channel.postMessage({ kind: 'req', id: id, method: method, params: params || {} }); };
      var timer = setInterval(function () { wake(); send(); }, 1500);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      wake().then(send);
    });
  }

  channel.onmessage = function (event) {
    var m = event.data;
    if (!m) return;
    if (m.kind === 'res' && pending.has(m.id)) {
      var p = pending.get(m.id);
      pending.delete(m.id);
      clearInterval(p.timer);
      if (m.ok) p.resolve(m.result);
      else {
        var err = new Error((m.error && m.error.message) || '操作失败');
        err.code = m.error && m.error.code;
        p.reject(err);
      }
    } else if (m.kind === 'event') {
      listeners.forEach(function (fn) { try { fn(m); } catch (_) {} });
    }
  };

  window.MagicRpc = {
    call: call,
    onEvent: function (fn) { listeners.push(fn); },
    notifySettingsChanged: function () { channel.postMessage({ kind: 'event', type: 'settings-changed' }); },
  };
})();
