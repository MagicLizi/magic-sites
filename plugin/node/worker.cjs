'use strict';

// Magic Sites Node 工作进程：一行一个 JSON-RPC 2.0 消息。stdout 只写协议消息，日志写 stderr。
// AccessKey 只来自宿主注入的 request.cindy.secrets，用完即弃，不落盘、不回传、不写日志。

const readline = require('node:readline');
const { runAction } = require('./lib/sites.cjs');

function write(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function notifier(opId) {
  let last = 0;
  return (message, progress, total, force) => {
    const now = Date.now();
    if (!force && now - last < 700) return;
    last = now;
    write({ jsonrpc: '2.0', method: 'progress', params: { opId, message, progress, total } });
  };
}

async function handle(request) {
  if (request.method !== 'sites/run') {
    write({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  const params = request.params && typeof request.params === 'object' ? request.params : {};
  const secrets = (request.cindy && request.cindy.secrets) || {};
  const credentials = {
    accessKeyId: typeof secrets.oss_access_key_id === 'string' ? secrets.oss_access_key_id.trim() : '',
    accessKeySecret: typeof secrets.oss_access_key_secret === 'string' ? secrets.oss_access_key_secret.trim() : '',
  };
  try {
    const data = await runAction({
      action: params.action,
      args: params.args && typeof params.args === 'object' ? params.args : {},
      config: params.config && typeof params.config === 'object' ? params.config : {},
      credentials,
      progress: notifier(params.opId),
    });
    write({ jsonrpc: '2.0', id: request.id, result: { ok: true, data } });
  } catch (error) {
    const code = error && error.code && /^[A-Z0-9_]+$/i.test(error.code) ? String(error.code).toUpperCase() : 'FAILED';
    let message = error && error.message ? String(error.message) : '操作失败';
    if (credentials.accessKeySecret) message = message.split(credentials.accessKeySecret).join('***');
    if (!error || !error.code) process.stderr.write(`[magic-sites] ${error && error.stack ? error.stack : message}\n`);
    write({ jsonrpc: '2.0', id: request.id, result: { ok: false, error: { code, message } } });
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch (_) {
    write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (!request || request.id === undefined) return;
  handle(request).catch((error) => {
    write({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: String(error && error.message ? error.message : error) } });
  });
});
