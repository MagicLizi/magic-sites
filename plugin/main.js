/**
 * Magic Sites 电子脑。
 *
 * 浏览器沙箱只做三件事：读取 /kv 里的非敏感配置、校验工具参数、把请求转给随包 Node
 * 工作进程（node/worker.cjs）。阿里云 AccessKey 由设置页写入 /secrets，宿主只在
 * sites/run 方法上把它临时注入 Worker，本文件与 Agent 参数都拿不到明文。
 */

/* global BroadcastChannel, cindy, fetch, setTimeout */
'use strict';

var CHANNEL = 'magic-sites';
var DEFAULTS = {
  region: 'cn-hangzhou',
  bucket: 'magiclizi-sites',
  domain: 'sites.magiclizi.com',
  homeTitle: 'Magic Lizi',
  homeSubtitle: '我做的网页、小游戏和小工具',
  keepVersions: 5,
};

var TOOL_ACTIONS = {
  sites_publish: 'publish',
  sites_list: 'list',
  sites_status: 'status',
  sites_setup: 'setup',
  sites_rollback: 'rollback',
  sites_update: 'update',
  sites_remove: 'remove',
};

var TOOL_FIELDS = {
  publish: ['folder', 'slug', 'mode', 'title', 'description', 'listed', 'password', 'remove_password', 'cover', 'note'],
  list: [],
  status: [],
  setup: ['force_renew_cert', 'disable_account_block'],
  rollback: ['slug', 'version'],
  update: ['slug', 'title', 'description', 'listed'],
  remove: ['slug'],
};

// 管理页 / 设置页可以发起的操作（不含发布：发布需要读取本机目录，只走 Agent 工具调用）。
var PAGE_ACTIONS = { list: true, status: true, setup: true, rollback: true, update: true, remove: true };

var opCallIds = new Map();
var seenRequests = new Map();
var channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL) : null;

function isObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function randomId() {
  var bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
}

async function loadConfig() {
  var kv = {};
  try {
    var res = await fetch('/kv');
    if (res.ok) kv = await res.json();
  } catch (_) {
    kv = {};
  }
  var cfg = {};
  Object.keys(DEFAULTS).forEach(function (key) {
    var value = isObject(kv) ? kv[key] : undefined;
    cfg[key] = value === undefined || value === null || value === '' ? DEFAULTS[key] : value;
  });
  cfg.keepVersions = Math.min(20, Math.max(1, Math.floor(Number(cfg.keepVersions) || DEFAULTS.keepVersions)));
  return cfg;
}

function pick(args, fields) {
  var out = {};
  fields.forEach(function (key) {
    if (isObject(args) && args[key] !== undefined && args[key] !== null) out[key] = args[key];
  });
  return out;
}

/** 调 Node 工作进程。callId 存在时绑定本次 Agent 调用（缺凭证会弹出保密输入卡）。 */
async function runNode(action, args, callId) {
  var config = await loadConfig();
  var opId = randomId();
  if (callId) opCallIds.set(opId, callId);
  try {
    var request = {
      method: 'sites/run',
      params: { action: action, args: args, config: config, opId: opId },
      timeoutMs: 120000,
      maxTotalMs: 900000,
    };
    if (callId) {
      request.callId = callId;
      request.cancelWithCall = true;
    }
    var response = await cindy.node.request(request);
    if (!response || response.ok !== true) {
      var hostMessage = response && response.message ? response.message : '上传程序没有响应，请稍后重试';
      var err = new Error(hostMessage);
      err.code = (response && response.errorCode) || 'NODE_FAILED';
      throw err;
    }
    var result = response.result;
    if (isObject(result) && result.ok === false) {
      var e = new Error(result.error && result.error.message ? result.error.message : '操作失败');
      e.code = result.error && result.error.code ? result.error.code : 'FAILED';
      throw e;
    }
    return isObject(result) && 'data' in result ? result.data : result;
  } finally {
    opCallIds.delete(opId);
  }
}

cindy.onHostMessage(async function (msg) {
  if (!msg) return;

  // Worker 的进度通知：续命当前工具调用，并同步给管理页。
  if (msg.type === 'event' && msg.name === 'node-notification' && msg.method === 'progress') {
    var p = isObject(msg.params) ? msg.params : {};
    var callId = opCallIds.get(p.opId);
    if (callId) {
      var progress = { type: 'tool-progress', callId: callId };
      if (typeof p.message === 'string') progress.message = p.message.slice(0, 200);
      if (typeof p.progress === 'number' && typeof p.total === 'number' && p.total > 0) {
        progress.progress = p.progress;
        progress.total = p.total;
      }
      cindy.send(progress);
    }
    if (channel) channel.postMessage({ kind: 'event', type: 'progress', opId: p.opId, message: p.message, progress: p.progress, total: p.total });
    return;
  }

  if (msg.type !== 'tool-call') return;
  var action = TOOL_ACTIONS[msg.tool];
  if (!action) {
    cindy.send({ type: 'tool-result', callId: msg.callId, ok: false, errorCode: 'UNKNOWN_TOOL', message: '未知工具：' + msg.tool });
    return;
  }
  try {
    var nodeArgs = pick(msg.args || {}, TOOL_FIELDS[action]);
    // 宿主铸造的会话上下文：本地工作目录用于解析相对路径（远程任务的路径不能当本机路径用）。
    var sc = msg.args && msg.args.session_context;
    if (action === 'publish' && isObject(sc) && sc.workdir_is_local === true && typeof sc.workdir === 'string') {
      nodeArgs.workdir = sc.workdir;
    }
    var data = await runNode(action, nodeArgs, msg.callId);
    cindy.send({ type: 'tool-result', callId: msg.callId, ok: true, result: data });
    if (channel && action !== 'list' && action !== 'status') channel.postMessage({ kind: 'event', type: 'changed' });
  } catch (error) {
    cindy.send({
      type: 'tool-result',
      callId: msg.callId,
      ok: false,
      errorCode: String(error && error.code ? error.code : 'FAILED').replace(/[^A-Z0-9_]/gi, '_').toUpperCase().slice(0, 64),
      message: error && error.message ? error.message : '操作失败，请稍后重试',
    });
  }
});

// 管理页与设置页经同源 BroadcastChannel 发来请求；按 id 去重（页面会重发直到收到回执）。
if (channel) {
  channel.onmessage = function (event) {
    var m = event && event.data;
    if (!isObject(m) || m.kind !== 'req' || typeof m.id !== 'string' || typeof m.method !== 'string') return;
    var cached = seenRequests.get(m.id);
    if (cached) {
      if (cached.response) channel.postMessage(cached.response);
      return;
    }
    var entry = { response: null };
    seenRequests.set(m.id, entry);
    var finish = function (response) {
      entry.response = response;
      channel.postMessage(response);
      setTimeout(function () { seenRequests.delete(m.id); }, 60000);
    };
    if (!PAGE_ACTIONS[m.method]) {
      finish({ kind: 'res', id: m.id, ok: false, error: { code: 'UNSUPPORTED', message: '页面不支持这个操作' } });
      return;
    }
    var fields = TOOL_FIELDS[m.method] || [];
    runNode(m.method, pick(isObject(m.params) ? m.params : {}, fields), null)
      .then(function (result) {
        finish({ kind: 'res', id: m.id, ok: true, result: result });
        if (m.method !== 'list' && m.method !== 'status') channel.postMessage({ kind: 'event', type: 'changed' });
      })
      .catch(function (error) {
        finish({ kind: 'res', id: m.id, ok: false, error: { code: error.code || 'FAILED', message: error.message || '操作失败' } });
      });
  };
}
