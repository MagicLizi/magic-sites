#!/usr/bin/env node
// 校验 plugin/ 并打包成 Cindy 安装包 dist/<id>-<version>.cindy（零依赖）。
//
// .cindy 是 ZIP：ghost.json 在根目录，只含文件条目（不写目录条目），DEFLATE 压缩，
// UNIX 权限位；与 Cindy Forge 一样跳过以 “.” 开头的文件/目录、node_modules 和 *.cindy。
//
// 用法：
//   node scripts/pack.mjs                     打包到 dist/
//   node scripts/pack.mjs --repo owner/name   同时校验 ghost.json 的 githubRelease
//   node scripts/pack.mjs --print-version     只输出 id= / version=（供 CI 使用）

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugin');
const MAX_CINDY_BYTES = 128 * 1024 * 1024;
const MAX_FILES = 2048;

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

/* ---------------- manifest validation ---------------- */

const manifestPath = path.join(PLUGIN, 'ghost.json');
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (e) {
  fail(`plugin/ghost.json 无法解析：${e.message}`);
}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
if (manifest.schemaVersion !== 3) fail('ghost.json 的 schemaVersion 必须是 3');
if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(manifest.id || '')) fail(`插件 id 不合法：${manifest.id}`);
if (!SEMVER.test(manifest.version || '')) fail(`version 必须是 x.y.z：${manifest.version}`);
if (!SEMVER.test(manifest.minCindyVersion || '')) fail(`minCindyVersion 必须是 x.y.z：${manifest.minCindyVersion}`);

if (flag('--print-version')) {
  console.log(`id=${manifest.id}`);
  console.log(`version=${manifest.version}`);
  process.exit(0);
}

const repo = option('--repo');
if (repo !== undefined) {
  if (manifest.githubRelease !== repo) {
    fail(`ghost.json 的 githubRelease（${manifest.githubRelease}）必须等于当前仓库 ${repo}，否则 Cindy 不会从这里检查更新`);
  }
  if (!manifest.settingsHtml) fail('使用 githubRelease 时必须声明 settingsHtml（更新入口在插件设置页）');
}

function mustExist(rel, what) {
  if (!rel) return;
  const abs = path.join(PLUGIN, rel);
  if (!abs.startsWith(PLUGIN + path.sep) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    fail(`${what} 指向的文件不存在：plugin/${rel}`);
  }
}
mustExist(manifest.entry || 'main.js', 'entry');
mustExist(manifest.icon, 'icon');
mustExist(manifest.settingsHtml, 'settingsHtml');
mustExist(manifest.mainView && manifest.mainView.html, 'mainView.html');
mustExist(manifest.panel && manifest.panel.html, 'panel.html');
mustExist(manifest.node && manifest.node.entry, 'node.entry');
for (const item of (manifest.manual && manifest.manual.items) || []) {
  mustExist(path.join(item.dir, 'MANUAL.md'), `manual ${item.name}`);
}
for (const tool of manifest.tools || []) {
  const size = Buffer.byteLength(JSON.stringify(tool.parameters || {}));
  if (size > 16384) fail(`工具 ${tool.name} 的参数定义超过 16KB（${size} 字节）`);
}

/* ---------------- collect files ---------------- */

const skip = (name) => name.startsWith('.') || name.toLowerCase() === 'node_modules' || name.toLowerCase().endsWith('.cindy');
const files = [];
(function walk(dir, prefix) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (skip(ent.name)) continue;
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    const abs = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) fail(`不支持符号链接：plugin/${rel}`);
    if (ent.isDirectory()) walk(abs, rel);
    else if (ent.isFile()) files.push({ rel, abs });
  }
})(PLUGIN, '');
if (files.length > MAX_FILES) fail(`文件太多（${files.length} > ${MAX_FILES}）`);
for (const f of files.filter((f) => f.rel.startsWith('manual/'))) {
  if (!f.rel.endsWith('.md')) fail(`manual 目录里只能放 .md 文件：plugin/${f.rel}`);
}

/* ---------------- zip writer ---------------- */

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

const stamp = dosDateTime(new Date());
const locals = [];
const centrals = [];
let offset = 0;
for (const f of files) {
  const data = fs.readFileSync(f.abs);
  const name = Buffer.from(f.rel, 'utf8');
  const deflated = zlib.deflateRawSync(data, { level: 9 });
  const useDeflate = deflated.length < data.length;
  const body = useDeflate ? deflated : data;
  const method = useDeflate ? 8 : 0;
  const crc = crc32(data);
  const mode = (fs.statSync(f.abs).mode & 0o111) ? 0o100755 : 0o100644;

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(stamp.time, 10);
  local.writeUInt16LE(stamp.day, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);
  locals.push(local, name, body);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE((3 << 8) | 20, 4); // made by UNIX
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt16LE(stamp.time, 12);
  central.writeUInt16LE(stamp.day, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE((mode << 16) >>> 0, 38);
  central.writeUInt32LE(offset, 42);
  centrals.push(central, name);

  offset += local.length + name.length + body.length;
}
const centralBuf = Buffer.concat(centrals);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(centralBuf.length, 12);
end.writeUInt32LE(offset, 16);
const zip = Buffer.concat([...locals, centralBuf, end]);
if (zip.length > MAX_CINDY_BYTES) fail(`安装包超过 128MB（${zip.length} 字节）`);

/* ---------------- write outputs ---------------- */

const outDir = path.resolve(ROOT, option('--out') || 'dist');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `${manifest.id}-${manifest.version}.cindy`);
fs.writeFileSync(outFile, zip);

const notes = typeof manifest.releaseNotes === 'string' && manifest.releaseNotes.trim()
  ? manifest.releaseNotes.trim()
  : `${manifest.name} ${manifest.version}`;
fs.writeFileSync(path.join(outDir, 'RELEASE_NOTES.md'), `${notes}\n\n安装：在 Cindy 里导入下面的 \`${path.basename(outFile)}\`；已安装的插件可在插件设置页直接检查并更新。\n`);

console.log(`packed ${files.length} files → ${path.relative(ROOT, outFile)} (${(zip.length / 1024).toFixed(1)} KB)`);
