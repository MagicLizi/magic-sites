'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isHtml } = require('./mime.cjs');

const MAX_FILES = 10000;
const MAX_TOTAL_BYTES = 5 * 1024 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const SKIP_NAMES = new Set(['node_modules', '__MACOSX', 'Thumbs.db', 'desktop.ini']);
const RESERVED_ROOT = ['__sw.js', '__lock', '__enc'];
const BUILD_DIR_HINTS = ['dist', 'build', 'out', 'public', 'www', 'docs', '_site', 'Build'];

function userError(message, code) {
  const e = new Error(message);
  e.code = code || 'INVALID_SITE';
  return e;
}

function walk(root) {
  const files = [];
  let total = 0;
  const stack = [''];
  while (stack.length) {
    const relDir = stack.pop();
    const absDir = path.join(root, relDir);
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (e) {
      throw userError(`无法读取文件夹：${absDir}（${e.code || e.message}）`);
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || SKIP_NAMES.has(ent.name)) continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        stack.push(rel);
      } else if (ent.isFile()) {
        const abs = path.join(root, rel);
        const size = fs.statSync(abs).size;
        if (size > MAX_FILE_BYTES) throw userError(`单个文件不能超过 1GB：${rel}`);
        total += size;
        files.push({ rel, abs, size });
        if (files.length > MAX_FILES) throw userError(`文件太多（超过 ${MAX_FILES} 个），请确认传的是构建产物目录`);
        if (total > MAX_TOTAL_BYTES) throw userError('文件总大小超过 5GB，请确认传的是构建产物目录');
      }
    }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, total };
}

function readText(abs, limit = 2 * 1024 * 1024) {
  try {
    const fd = fs.openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(Math.min(limit, fs.fstatSync(fd).size));
      fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return '';
  }
}

function detectKind(files, indexHtml) {
  if (files.some((f) => /^Build\/[^/]+\.loader\.js$/i.test(f.rel) || /^Build\/UnityLoader\.js$/i.test(f.rel))) return 'unity';
  if (files.some((f) => f.rel.toLowerCase().endsWith('.pck')) || /GODOT_CONFIG/.test(indexHtml)) return 'godot';
  return 'web';
}

/** 扫描本地作品，返回待上传文件、作品类型与提醒。 */
/**
 * 把 Agent 传来的 folder 换算成本机真实路径：
 * - 相对路径按当前任务工作目录解析；
 * - 绝对路径不存在时（远程控制等场景下 Agent 看到的路径与本机不同），在任务目录里按
 *   最长的、至少两段的路径后缀查找，找到就用它并给出提醒。
 */
function resolveFolder(input, workdir) {
  const raw = input.trim();
  if (!path.isAbsolute(raw) && !/^[A-Za-z]:[\\/]/.test(raw)) {
    if (!workdir) throw userError(`folder 需要是绝对路径：${raw}`);
    return { target: path.resolve(workdir, raw), note: null };
  }
  const target = path.resolve(raw);
  if (fs.existsSync(target) || !workdir) return { target, note: null };
  const segs = raw.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < segs.length - 1; i++) {
    const suffix = segs.slice(i);
    if (suffix.length < 2) break;
    const candidate = path.join(workdir, ...suffix);
    if (fs.existsSync(candidate)) {
      return { target: candidate, note: `路径 ${raw} 在本机不存在，已按任务目录换算为 ${candidate}` };
    }
  }
  return { target, note: null };
}

function scanSite(inputPath, { locked, workdir } = {}) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) throw userError('请提供作品文件夹路径（folder）');
  const resolved = resolveFolder(inputPath, typeof workdir === 'string' && workdir ? workdir : null);
  const target = resolved.target;
  let stat;
  try {
    stat = fs.statSync(target);
  } catch (_) {
    throw userError(`找不到这个路径：${target}`);
  }

  const warnings = resolved.note ? [resolved.note] : [];
  let files;
  let total;
  let root;
  if (stat.isFile()) {
    if (!isHtml(target)) throw userError('单个文件只支持 .html；多文件作品请传整个文件夹');
    root = path.dirname(target);
    files = [{ rel: 'index.html', abs: target, size: stat.size }];
    total = stat.size;
  } else if (stat.isDirectory()) {
    root = target;
    ({ files, total } = walk(target));
    if (!files.length) throw userError(`文件夹是空的：${target}`);
  } else {
    throw userError(`不支持的路径类型：${target}`);
  }

  const relSet = new Set(files.map((f) => f.rel));
  for (const name of RESERVED_ROOT) {
    if (relSet.has(name) || files.some((f) => f.rel.startsWith(name + '/'))) {
      throw userError(`作品根目录里不能有 ${name}（这是 Magic Sites 保留的名字）`);
    }
  }

  if (!relSet.has('index.html')) {
    const hinted = BUILD_DIR_HINTS.find((d) => relSet.has(`${d}/index.html`));
    if (hinted) {
      throw userError(`根目录没有 index.html，但 ${hinted}/index.html 存在。请把 folder 改成 ${path.join(root, hinted)}`, 'WRONG_FOLDER');
    }
    if (relSet.has('package.json')) {
      throw userError('这看起来是源码目录（有 package.json 但没有 index.html）。请先构建（例如 npm run build），再发布构建产物目录', 'NEEDS_BUILD');
    }
    const rootHtml = files.filter((f) => !f.rel.includes('/') && isHtml(f.rel));
    if (rootHtml.length === 1) {
      files.push({ rel: 'index.html', abs: rootHtml[0].abs, size: rootHtml[0].size });
      total += rootHtml[0].size;
      warnings.push(`根目录没有 index.html，已把 ${rootHtml[0].rel} 同时作为首页。`);
    } else {
      const names = rootHtml.map((f) => f.rel).join('、') || '无';
      throw userError(`根目录没有 index.html（根目录的 html 文件：${names}）。请指定入口或把入口改名为 index.html`, 'NO_INDEX');
    }
  }

  const indexFile = files.find((f) => f.rel === 'index.html');
  const indexHtml = readText(indexFile.abs);
  const kind = detectKind(files, indexHtml);
  let isolate = false;

  // 部署在 /<slug>/ 子路径下，以 / 开头的站内资源会指向域名根目录而 404。
  const htmlFiles = files.filter((f) => isHtml(f.rel)).slice(0, 50);
  const absoluteRefs = [];
  for (const f of htmlFiles) {
    const text = f === indexFile ? indexHtml : readText(f.abs, 512 * 1024);
    const re = /\b(?:src|href)\s*=\s*["']\/(?!\/)([^"']*)["']/gi;
    let m;
    while ((m = re.exec(text)) && absoluteRefs.length < 5) absoluteRefs.push(`${f.rel} → /${m[1]}`);
  }
  if (absoluteRefs.length) {
    warnings.push(`发现以 “/” 开头的站内路径（例如 ${absoluteRefs.slice(0, 3).join('；')}）。作品会放在 /<名字>/ 子路径下，这些资源会找不到。Vite 请在配置里设 base: './'，其它工具请改成相对路径后重新构建。`);
  }

  const registersSw = htmlFiles.some((f) => /serviceWorker\s*\.\s*register/.test(f === indexFile ? indexHtml : readText(f.abs, 512 * 1024)));

  if (kind === 'godot') {
    const threadsFlag = /GODOT_THREADS_ENABLED\s*=\s*(true|false)/.exec(indexHtml);
    const needsThreads = threadsFlag ? threadsFlag[1] === 'true' : /GODOT_CONFIG/.test(indexHtml);
    const godotSw = /"ensureCrossOriginIsolationHeaders"\s*:\s*true/.test(indexHtml) && /"serviceWorker"\s*:\s*"[^"]+"/.test(indexHtml);
    if (needsThreads) {
      if (locked) {
        isolate = true;
        if (godotSw) {
          throw userError('加密模式下 Godot 自带的 PWA Service Worker 会和解密程序冲突。请在 Godot 导出设置里关闭 Progressive Web App（Magic Sites 会自动补上跨域隔离头），再重新导出发布', 'GODOT_PWA_CONFLICT');
        }
      } else if (!godotSw) {
        warnings.push('这个 Godot 导出开启了多线程，需要跨域隔离响应头，OSS 无法直接提供。请在 Godot 导出设置里关闭 Thread Support，或开启 Progressive Web App 并勾选 Ensure Cross Origin Isolation Headers 后重新导出；也可以给它设访问密码（加密模式会自动补上这些头）。');
      }
    }
  }
  if (locked && registersSw && kind !== 'godot') {
    warnings.push('作品自己注册了 Service Worker（例如 PWA 模板）。加密模式下它可能接管页面导致加载失败；如果打不开，请导出时关闭 PWA 后重新发布。');
  }
  return { root, files, total, kind, isolate, warnings };
}

module.exports = { scanSite, MAX_FILE_BYTES };
