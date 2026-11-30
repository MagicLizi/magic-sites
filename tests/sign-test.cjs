const crypto = require('node:crypto');
const assert = require('node:assert');
const { signV4 } = require('../plugin/node/lib/oss.cjs');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const query = [['param1','value1'],['+param1','value3'],['|param1','value4'],['+param2',''],['|param2',''],['param2','']];
const baseHeaders = { 'x-oss-head1': 'value', abc: 'value', ZAbc: 'value', XYZ: 'value', 'content-type': 'text/plain', 'x-oss-content-sha256': 'UNSIGNED-PAYLOAD' };
// Vector B
let date = new Date(1702743657 * 1000);
let r = signV4({ accessKeyId: 'ak', accessKeySecret: 'sk', region: 'cn-hangzhou', method: 'PUT', bucket: 'bucket', key: '1234+-/123/1.txt', query, headers: { ...baseHeaders, 'x-oss-date': '20231216T162057Z' }, date });
assert.strictEqual(sha(r.canonicalRequest), 'f4613657f1b108998e8dbd10a1aa5da621dc2c6e02c9ddec0f163664848704c4', 'B canonical');
assert.strictEqual(r.authorization, 'OSS4-HMAC-SHA256 Credential=ak/20231216/cn-hangzhou/oss/aliyun_v4_request,Signature=e21d18daa82167720f9b1047ae7e7f1ce7cb77a31e8203a7d5f4624fa0284afe');
console.log('vector B ok');
// Vector C
date = new Date(1702747512 * 1000);
r = signV4({ accessKeyId: 'ak', accessKeySecret: 'sk', region: 'cn-hangzhou', method: 'PUT', bucket: 'bucket', key: '1234+-/123/1.txt', query, headers: { ...baseHeaders, 'x-oss-date': '20231216T172512Z' }, additionalHeaders: ['abc', 'zabc'], date });
assert.strictEqual(sha(r.canonicalRequest), '16b86004ed2cc3406dd7a13081bd940ef6a5ad49e508da2d4fdf84e8a5dd2145', 'C canonical');
assert.strictEqual(r.authorization, 'OSS4-HMAC-SHA256 Credential=ak/20231216/cn-hangzhou/oss/aliyun_v4_request,AdditionalHeaders=abc;zabc,Signature=4a4183c187c07c8947db7620deb0a6b38d9fbdd34187b6dbaccb316fa251212f');
console.log('vector C ok');
// Vector A canonical only
r = signV4({ accessKeyId: 'x', accessKeySecret: 'y', region: 'cn-hangzhou', method: 'PUT', bucket: 'examplebucket', key: 'exampleobject', query: [], headers: { 'Content-Disposition': 'attachment', 'Content-Length': '3', 'Content-MD5': 'ICy5YqxZB1uWSwcVLSNLcA==', 'Content-Type': 'text/plain', 'x-oss-content-sha256': 'UNSIGNED-PAYLOAD', 'x-oss-date': '20250411T064124Z' }, additionalHeaders: ['content-disposition', 'content-length'], date: new Date(Date.UTC(2025,3,11,6,41,24)) });
assert.strictEqual(sha(r.canonicalRequest), 'c46d96390bdbc2d739ac9363293ae9d710b14e48081fcb22cd8ad54b63136eca', 'A canonical');
console.log('vector A canonical ok');
