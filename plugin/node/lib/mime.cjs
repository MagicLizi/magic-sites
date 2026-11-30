'use strict';

// 静态站点常见类型。Unity/Godot WebGL 需要 application/wasm 才能走 instantiateStreaming。
const TYPES = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  cjs: 'application/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  webmanifest: 'application/manifest+json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  ktx2: 'image/ktx2',
  basis: 'application/octet-stream',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  wasm: 'application/wasm',
  pck: 'application/octet-stream',
  data: 'application/octet-stream',
  unityweb: 'application/octet-stream',
  bin: 'application/octet-stream',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  obj: 'text/plain; charset=utf-8',
  pdf: 'application/pdf',
  zip: 'application/zip',
};

function extOf(name) {
  const base = String(name).split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/**
 * 根据相对路径给出上传时的 Content-Type 与 Content-Encoding。
 * Unity 的 *.br / *.gz（未开启 Decompression Fallback）要求服务器带 Content-Encoding，
 * 且 Content-Type 取去掉压缩后缀的真实类型。
 */
function describe(relPath) {
  const lower = String(relPath).toLowerCase();
  let encoding = null;
  let inner = lower;
  if (lower.endsWith('.br')) {
    encoding = 'br';
    inner = lower.slice(0, -3);
  } else if (lower.endsWith('.gz')) {
    encoding = 'gzip';
    inner = lower.slice(0, -3);
  } else if (lower.endsWith('.unityweb')) {
    // 旧版 Unity：压缩格式由 loader 自己处理，按二进制交付。
    return { contentType: 'application/octet-stream', encoding: null, compressed: false };
  }
  const contentType = TYPES[extOf(inner)] || 'application/octet-stream';
  return { contentType, encoding, compressed: Boolean(encoding) };
}

function isHtml(relPath) {
  const e = extOf(relPath);
  return e === 'html' || e === 'htm';
}

module.exports = { describe, isHtml, extOf, TYPES };
