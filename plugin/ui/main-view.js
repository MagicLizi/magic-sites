/* Magic Sites「我的站点」主视图。页面没有宿主能力，所有操作经 BroadcastChannel 交给 main.js。
 * 渲染一律用 textContent / 属性赋值，不把站点数据拼进 innerHTML。 */
(function () {
  'use strict';
  var rpc = window.MagicRpc;
  var $ = function (id) { return document.getElementById(id); };
  var KIND = { unity: 'Unity', godot: 'Godot', web: '网页' };
  var state = { sites: [], status: null, openVersions: {}, confirming: null, busy: {} };
  var toastTimer = null;

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') node.textContent = attrs[k];
      else if (k === 'className') node.className = attrs[k];
      else if (k.indexOf('on') === 0) node.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== undefined && attrs[k] !== null && attrs[k] !== false) node.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return node;
  }

  function toast(text, sticky) {
    var t = $('toast');
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    if (!sticky) toastTimer = setTimeout(function () { t.hidden = true; }, 3200);
  }

  function fmtTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function hue(text) {
    var h = 0;
    Array.from(String(text)).forEach(function (ch) { h = (h * 31 + ch.codePointAt(0)) % 360; });
    return h;
  }

  /* ---------- status / setup ---------- */

  function renderStatus() {
    var s = state.status;
    var chip = $('statusChip');
    var card = $('setupCard');
    if (!s) { chip.textContent = '检查中…'; chip.className = 'chip'; return; }
    if (s.error) {
      chip.textContent = '无法检查';
      chip.className = 'chip bad';
      card.hidden = true;
      return;
    }
    if (s.domain) {
      $('homeLink').textContent = s.domain;
      $('homeLink').setAttribute('href', 'https://' + s.domain + '/');
    }
    chip.textContent = s.ready ? '● 已就绪' : '● 需要配置';
    chip.className = 'chip ' + (s.ready ? 'ok' : 'warn');
    card.hidden = Boolean(s.ready);
    if (s.ready) return;
    var ul = $('setupChecks');
    ul.textContent = '';
    (s.checks || []).forEach(function (c) {
      ul.appendChild(el('li', { className: c.ok ? 'ok' : 'bad' }, [
        el('span', { className: 'mark', text: c.ok ? '✓' : '✕' }),
        el('span', { text: c.detail }),
      ]));
    });
    var dnsPending = (s.checks || []).some(function (c) { return (c.item === 'dns_cname' || c.item === 'domain_binding') && !c.ok; });
    renderDns(dnsPending ? s.dns_records : null);
  }

  function renderDns(records) {
    var block = $('dnsBlock');
    var rows = $('dnsRows');
    rows.textContent = '';
    block.hidden = !records || !records.length;
    (records || []).forEach(function (r) {
      rows.appendChild(el('tr', {}, [
        el('td', { text: r.type }),
        el('td', { className: 'mono', text: r.host }),
        el('td', { className: 'mono', text: r.value }),
        el('td', { text: r.purpose || '' }),
      ]));
    });
  }

  async function runSetup(extra) {
    var btn = $('runSetup');
    btn.disabled = true;
    $('setupMsg').textContent = '正在配置，可能需要一两分钟…';
    try {
      var r = await rpc.call('setup', extra || {});
      $('setupMsg').textContent = r.message || '';
      if (r.dns_records) renderDns(r.dns_records);
      if (r.stage === 'account_block') {
        var agree = el('button', { className: 'btn small', text: '同意关闭账号级“阻止公共访问”并继续', onclick: function () { runSetup({ disable_account_block: true }); } });
        $('setupMsg').appendChild(document.createElement('br'));
        $('setupMsg').appendChild(agree);
      }
      if (r.ready) toast('发布环境已就绪');
      loadStatus();
    } catch (e) {
      $('setupMsg').textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function loadStatus() {
    try {
      state.status = await rpc.call('status');
    } catch (e) {
      state.status = { error: e.message };
    }
    renderStatus();
  }

  /* ---------- sites ---------- */

  function siteCard(site) {
    var thumb = el('div', { className: 'thumb' });
    if (site.cover_url) {
      thumb.appendChild(el('img', { src: site.cover_url, alt: '' }));
    } else {
      var h = hue(site.slug);
      var initial = el('div', { className: 'initial', text: (Array.from(site.title || '?')[0] || '?').toUpperCase() });
      initial.style.background = 'linear-gradient(135deg, hsl(' + h + ' 65% 60%), hsl(' + (h + 40) + ' 65% 46%))';
      thumb.appendChild(initial);
    }

    var chips = [
      el('span', { className: 'chip', text: site.listed ? '首页展示' : '未上首页' }),
    ];
    if (site.locked) chips.push(el('span', { className: 'chip', text: '🔒 有密码' }));
    if (KIND[site.kind] && site.kind !== 'web') chips.push(el('span', { className: 'chip', text: KIND[site.kind] }));

    var current = (site.versions || []).find(function (v) { return v.current; }) || {};
    var meta = ['更新于 ' + fmtTime(site.updated_at)];
    if (current.files) meta.push(current.files + ' 个文件');
    if (current.size) meta.push(current.size);
    meta.push((site.versions || []).length + ' 个版本');

    var busy = state.busy[site.slug];
    var actions = el('div', { className: 'actions' }, [
      el('a', { className: 'btn small', href: site.url, text: '打开' }),
      el('button', { className: 'btn small', text: '复制链接', onclick: function () { copy(site.url); } }),
      el('button', { className: 'btn small', text: state.openVersions[site.slug] ? '收起版本' : '版本历史', onclick: function () { state.openVersions[site.slug] = !state.openVersions[site.slug]; render(); } }),
      el('button', { className: 'btn small', disabled: busy, text: site.listed ? '从首页隐藏' : '展示到首页', onclick: function () { act(site.slug, 'update', { slug: site.slug, listed: !site.listed }, site.listed ? '已从首页隐藏' : '已展示到首页'); } }),
      el('button', { className: 'btn small danger', disabled: busy, text: '下线', onclick: function () { state.confirming = site.slug; render(); } }),
    ]);

    var main = el('div', { className: 'site-main' }, [
      el('div', { className: 'title-row' }, [el('h2', { text: site.title })].concat(chips)),
      el('a', { className: 'url', href: site.url, text: site.url }),
      site.description ? el('div', { className: 'desc', text: site.description }) : null,
      el('div', { className: 'meta', text: meta.join(' · ') }),
      actions,
    ]);

    if (state.openVersions[site.slug]) {
      var rows = (site.versions || []).map(function (v) {
        var cell = v.current
          ? el('span', { className: 'chip ok', text: '线上版本' })
          : el('button', { className: 'btn small', disabled: busy, text: '回滚到此版本', onclick: function () { act(site.slug, 'rollback', { slug: site.slug, version: v.id }, '已回滚到 ' + v.id); } });
        return el('tr', {}, [
          el('td', { className: 'mono', text: v.id }),
          el('td', { text: fmtTime(v.created_at) }),
          el('td', { text: v.files + ' 个 · ' + v.size }),
          el('td', { text: (v.locked ? '🔒 ' : '') + (v.note || '') }),
          el('td', {}, [cell]),
        ]);
      });
      main.appendChild(el('div', { className: 'versions' }, [
        el('table', { className: 'table' }, [
          el('thead', {}, [el('tr', {}, [el('th', { text: '版本' }), el('th', { text: '发布时间' }), el('th', { text: '文件' }), el('th', { text: '说明' }), el('th', { text: '' })])]),
          el('tbody', {}, rows),
        ]),
      ]));
    }

    if (state.confirming === site.slug) {
      main.appendChild(el('div', { className: 'confirm' }, [
        el('span', { className: 'grow', text: '下线后网址立即失效，全部历史版本也会删除，无法恢复。确定下线「' + site.title + '」吗？' }),
        el('button', { className: 'btn small danger', text: '确定下线', onclick: function () { state.confirming = null; act(site.slug, 'remove', { slug: site.slug }, '已下线「' + site.title + '」'); } }),
        el('button', { className: 'btn small', text: '取消', onclick: function () { state.confirming = null; render(); } }),
      ]));
    }

    return el('article', { className: 'site' }, [thumb, main]);
  }

  function render() {
    var box = $('sites');
    box.textContent = '';
    state.sites.forEach(function (s) { box.appendChild(siteCard(s)); });
    $('empty').hidden = state.sites.length > 0 || state.loading;
  }

  async function loadSites() {
    state.loading = true;
    try {
      var r = await rpc.call('list');
      state.sites = r.sites || [];
      $('pluginVersion').textContent = r.plugin_version ? 'v' + r.plugin_version : '';
      $('errorCard').hidden = true;
    } catch (e) {
      state.sites = [];
      $('errorCard').hidden = false;
      $('errorText').textContent = e.message;
    }
    state.loading = false;
    render();
  }

  async function act(slug, method, params, doneText) {
    state.busy[slug] = true;
    render();
    toast('处理中…', true);
    try {
      await rpc.call(method, params);
      toast(doneText);
      await loadSites();
    } catch (e) {
      toast(e.message);
    } finally {
      delete state.busy[slug];
      render();
    }
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('链接已复制');
    } catch (_) {
      toast('无法自动复制，请手动复制：' + text);
    }
  }

  rpc.onEvent(function (m) {
    if (m.type === 'progress' && m.message && !$('toast').hidden) toast(m.message, true);
    if (m.type === 'changed') loadSites();
    if (m.type === 'settings-changed') { loadSites(); loadStatus(); }
  });

  $('refresh').addEventListener('click', function () { loadSites(); state.status = null; renderStatus(); loadStatus(); });
  $('runSetup').addEventListener('click', function () { runSetup(); });

  state.loading = true;
  render();
  loadSites();
  loadStatus();
})();
