'use strict';
// 测试专用：把阿里云 OSS 换成内存实现，并屏蔽对外网络（DNS 查询、HTTPS 探测），
// 让业务流程测试在本机和 CI 上都离线、可重复。必须在 require sites.cjs 之前加载。
const dns = require('node:dns');
const ossModule = require('../plugin/node/lib/oss.cjs');
const httpModule = require('../plugin/node/lib/http.cjs');
const mock = require('./mock-oss.cjs');

ossModule.OssClient = mock.MockOssClient;
httpModule.request = async () => ({ status: 404, headers: {}, body: Buffer.alloc(0) });

const noData = () => Object.assign(new Error('ENODATA'), { code: 'ENODATA' });
class OfflineResolver {
  setServers() {}
  async resolveNs() { return ['ns1.offline.test']; }
  async resolve4() { return ['127.0.0.1']; }
  async resolveCname() { throw noData(); }
  async resolveTxt() { throw noData(); }
}
dns.promises.Resolver = OfflineResolver;

module.exports = mock;
