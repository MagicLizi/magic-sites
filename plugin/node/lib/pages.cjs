'use strict';

const { escapeHtml } = require('./lock.cjs');

const KIND_LABEL = { unity: 'Unity', godot: 'Godot', web: '网页' };

function hueOf(text) {
  let h = 0;
  for (const ch of String(text)) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

function initialOf(title) {
  const first = Array.from(String(title).trim())[0] || '?';
  return first.toUpperCase();
}

function formatDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const BASE_CSS = `
:root { color-scheme: light dark; --bg:#f6f5f2; --card:#ffffff; --text:#1d1c1a; --muted:#6f6c66; --line:#e6e3dd; --chip:#efede8; --accent:#5b5bd6; }
@media (prefers-color-scheme: dark) { :root { --bg:#131312; --card:#1c1b1a; --text:#efede8; --muted:#a29f98; --line:#2f2d2a; --chip:#2a2826; --accent:#8d8dff; } }
* { box-sizing: border-box; }
html, body { margin: 0; }
body { background: var(--bg); color: var(--text); font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; -webkit-font-smoothing: antialiased; }
a { color: inherit; }
`;

function homePage({ title, subtitle, sites }) {
  const listed = sites
    .filter((s) => s.listed)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const cards = listed.map((s) => {
    const hue = hueOf(s.slug);
    const cover = s.coverKey
      ? `<img src="/${escapeHtml(s.coverKey)}" alt="" loading="lazy">`
      : `<div class="ph" style="--h:${hue}"><span>${escapeHtml(initialOf(s.title))}</span></div>`;
    const chips = [];
    if (KIND_LABEL[s.kind]) chips.push(`<span class="chip">${KIND_LABEL[s.kind]}</span>`);
    if (s.locked) chips.push('<span class="chip">🔒 需要密码</span>');
    const date = formatDate(s.updatedAt);
    return `
    <a class="card" href="/${escapeHtml(s.slug)}/">
      <div class="cover">${cover}</div>
      <div class="body">
        <h2>${escapeHtml(s.title)}</h2>
        ${s.description ? `<p>${escapeHtml(s.description)}</p>` : ''}
        <div class="meta">${chips.join('')}${date ? `<span class="date">${date}</span>` : ''}</div>
      </div>
    </a>`;
  }).join('');

  const empty = `<div class="empty">还没有公开的作品。</div>`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(subtitle || title)}">
<style>${BASE_CSS}
.wrap { max-width: 1120px; margin: 0 auto; padding: 56px 24px 72px; }
header { margin-bottom: 36px; }
header h1 { font-size: clamp(28px, 5vw, 40px); line-height: 1.15; margin: 0 0 8px; letter-spacing: -0.02em; }
header p { margin: 0; color: var(--muted); font-size: 16px; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 20px; }
.card { display: flex; flex-direction: column; text-decoration: none; background: var(--card); border: 1px solid var(--line); border-radius: 16px; overflow: hidden; transition: transform .15s ease, box-shadow .15s ease, border-color .15s ease; }
.card:hover { transform: translateY(-2px); border-color: color-mix(in srgb, var(--accent) 40%, var(--line)); box-shadow: 0 10px 30px -18px rgba(0,0,0,.35); }
.cover { aspect-ratio: 16 / 9; background: var(--chip); overflow: hidden; }
.cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.ph { width: 100%; height: 100%; display: grid; place-items: center; background: linear-gradient(135deg, hsl(var(--h) 70% 62%), hsl(calc(var(--h) + 40) 70% 48%)); }
.ph span { font-size: 44px; font-weight: 700; color: rgba(255,255,255,.92); }
.body { padding: 14px 16px 16px; display: flex; flex-direction: column; gap: 6px; flex: 1; }
.body h2 { font-size: 16px; margin: 0; line-height: 1.4; }
.body p { margin: 0; color: var(--muted); font-size: 14px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.meta { margin-top: auto; padding-top: 6px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
.chip { background: var(--chip); border-radius: 999px; padding: 2px 9px; }
.date { margin-left: auto; }
.empty { padding: 48px; text-align: center; color: var(--muted); border: 1px dashed var(--line); border-radius: 16px; }
footer { margin-top: 48px; color: var(--muted); font-size: 12px; text-align: center; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>${escapeHtml(title)}</h1>
    ${subtitle ? `<p>${escapeHtml(subtitle)}</p>` : ''}
  </header>
  ${listed.length ? `<main class="grid">${cards}\n  </main>` : empty}
  <footer>${listed.length} 个作品</footer>
</div>
</body>
</html>
`;
}

function notFoundPage({ title }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>页面不存在 · ${escapeHtml(title)}</title>
<style>${BASE_CSS}
body { min-height: 100vh; display: grid; place-items: center; padding: 24px; text-align: center; }
h1 { font-size: 56px; margin: 0; letter-spacing: -0.03em; }
p { color: var(--muted); margin: 6px 0 22px; }
a.btn { display: inline-block; text-decoration: none; border: 1px solid var(--line); background: var(--card); padding: 8px 16px; border-radius: 10px; }
</style>
</head>
<body>
<div>
  <h1>404</h1>
  <p>这个页面不存在，或者作品已经下线。</p>
  <a class="btn" href="/">回到作品集</a>
</div>
<script>
(function () {
  // 加密作品的子页面在未解锁时会落到这里：发现所在作品有密码页就带上原地址跳过去。
  var seg = location.pathname.split('/')[1];
  if (!seg || seg.charAt(0) === '_') return;
  fetch('/' + encodeURIComponent(seg) + '/__lock/meta.json', { cache: 'no-cache' }).then(function (r) {
    if (r.ok) location.replace('/' + encodeURIComponent(seg) + '/#next=' + encodeURIComponent(location.pathname + location.search));
  }).catch(function () {});
})();
</script>
</body>
</html>
`;
}

module.exports = { homePage, notFoundPage };
