'use strict';

const http = require('node:http');
const https = require('node:https');

const agent = new https.Agent({ keepAlive: true, maxSockets: 16 });

/**
 * 最小 HTTP 客户端。body 可以是 Buffer、字符串或可读流（流需同时给 Content-Length）。
 * 返回 { status, headers, body: Buffer }，不对 4xx/5xx 抛错。
 */
function request({ method = 'GET', url, headers = {}, body, timeoutMs = 120000, maxRedirects = 0 }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const lib = target.protocol === 'http:' ? http : https;
    const req = lib.request(target, {
      method,
      headers,
      agent: target.protocol === 'https:' ? agent : undefined,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const out = { status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) };
        const loc = res.headers.location;
        if (maxRedirects > 0 && loc && [301, 302, 303, 307, 308].includes(out.status)) {
          resolve(request({
            method: out.status === 303 ? 'GET' : method,
            url: new URL(loc, target).toString(),
            headers,
            body: out.status === 303 ? undefined : body,
            timeoutMs,
            maxRedirects: maxRedirects - 1,
          }));
          return;
        }
        resolve(out);
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）：${target.host}`)));
    req.on('error', reject);
    if (body && typeof body.pipe === 'function') {
      body.on('error', (e) => req.destroy(e));
      body.pipe(req);
    } else {
      if (body !== undefined && body !== null) req.write(body);
      req.end();
    }
  });
}

async function withRetry(fn, { attempts = 3, baseDelayMs = 800, shouldRetry } = {}) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn(i);
    } catch (error) {
      lastError = error;
      if (shouldRetry && !shouldRetry(error)) break;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, i)));
    }
  }
  throw lastError;
}

module.exports = { request, withRetry };
