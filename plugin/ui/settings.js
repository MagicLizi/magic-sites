/* Magic Sites 设置页。AccessKey 输入后立即经 /secrets 交给 Cindy 保险库，不写入 /kv、
 * 不经 BroadcastChannel、不留在页面变量里；之后只能查回“已保存 + 尾号”。 */
(function () {
  'use strict';
  var DEFAULTS = {
    region: 'cn-hangzhou',
    bucket: 'magiclizi-sites',
    domain: 'sites.magiclizi.com',
    homeTitle: 'Magic Lizi',
    homeSubtitle: '我做的网页、小游戏和小工具',
    keepVersions: 5,
  };
  var SECRET_ID = 'oss_access_key_id';
  var SECRET_KEY = 'oss_access_key_secret';
  var $ = function (id) { return document.getElementById(id); };
  var kv = {};

  function cfgValue(key) {
    var v = kv[key];
    return v === undefined || v === null || v === '' ? DEFAULTS[key] : v;
  }

  function policyFor(bucket) {
    return JSON.stringify({
      Version: '1',
      Statement: [
        { Effect: 'Allow', Action: 'oss:*', Resource: ['acs:oss:*:*:' + bucket, 'acs:oss:*:*:' + bucket + '/*'] },
        { Effect: 'Allow', Action: ['oss:GetPublicAccessBlock', 'oss:DeletePublicAccessBlock'], Resource: '*' },
        {
          Effect: 'Allow',
          Action: ['yundun-cert:CreateSSLCertificate', 'yundun-cert:DescribeSSLCertificatePrivateKey', 'yundun-cert:DescribeSSLCertificatePublicKeyDetail'],
          Resource: '*',
        },
      ],
    }, null, 2);
  }

  function setMsg(el, text, cls) {
    el.textContent = text || '';
    el.className = 'small' + (cls ? ' ' + cls : '');
  }

  async function loadSecrets() {
    var list = [];
    try { list = await (await fetch('/secrets')).json(); } catch (_) { list = []; }
    var byKey = {};
    (Array.isArray(list) ? list : []).forEach(function (s) { if (s && s.key) byKey[s.key] = s; });
    var id = byKey[SECRET_ID] || {};
    var sec = byKey[SECRET_KEY] || {};
    $('akIdTail').textContent = id.saved ? '已保存' + (id.tail ? '（尾号 ' + id.tail + '）' : '') : '未填写';
    $('akSecretTail').textContent = sec.saved ? '已保存' + (sec.tail ? '（尾号 ' + sec.tail + '）' : '') : '未填写';
    var chip = $('keyState');
    if (id.saved && sec.saved) { chip.textContent = '已配置'; chip.className = 'chip ok'; }
    else { chip.textContent = '未配置'; chip.className = 'chip warn'; }
  }

  async function putSecret(key, value) {
    var res = await fetch('/secrets/' + key, { method: 'PUT', body: JSON.stringify({ value: value }) });
    if (!res.ok) throw new Error('保存失败（' + res.status + '）');
  }

  $('saveKeys').addEventListener('click', async function () {
    var idInput = $('akId');
    var secretInput = $('akSecret');
    var id = idInput.value.trim();
    var secret = secretInput.value.trim();
    if (!id && !secret) return;
    this.disabled = true;
    try {
      if (id) await putSecret(SECRET_ID, id);
      if (secret) await putSecret(SECRET_KEY, secret);
      idInput.value = '';
      secretInput.value = '';
      await loadSecrets();
    } catch (e) {
      $('keyState').textContent = e.message;
      $('keyState').className = 'chip bad';
    } finally {
      this.disabled = false;
    }
  });

  $('clearKeys').addEventListener('click', async function () {
    this.disabled = true;
    try {
      await fetch('/secrets/' + SECRET_ID, { method: 'DELETE' });
      await fetch('/secrets/' + SECRET_KEY, { method: 'DELETE' });
      await loadSecrets();
    } finally {
      this.disabled = false;
    }
  });

  $('copyPolicy').addEventListener('click', async function () {
    var area = $('policy');
    try {
      await navigator.clipboard.writeText(area.value);
      this.textContent = '已复制';
    } catch (_) {
      area.focus();
      area.select();
      this.textContent = '已选中，请按 Ctrl+C 复制';
    }
    var btn = this;
    setTimeout(function () { btn.textContent = '复制策略'; }, 2500);
  });

  function fillConfig() {
    ['region', 'bucket', 'domain', 'homeTitle', 'homeSubtitle', 'keepVersions'].forEach(function (k) {
      $(k).value = cfgValue(k);
    });
    $('domainEcho').textContent = cfgValue('domain');
    $('policy').value = policyFor(cfgValue('bucket'));
  }

  $('bucket').addEventListener('input', function () {
    $('policy').value = policyFor(this.value.trim() || DEFAULTS.bucket);
  });
  $('domain').addEventListener('input', function () {
    $('domainEcho').textContent = this.value.trim() || DEFAULTS.domain;
  });

  $('saveCfg').addEventListener('click', async function () {
    var msg = $('cfgMsg');
    var next = {
      region: $('region').value,
      bucket: $('bucket').value.trim().toLowerCase(),
      domain: $('domain').value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''),
      homeTitle: $('homeTitle').value.trim(),
      homeSubtitle: $('homeSubtitle').value.trim(),
      keepVersions: Math.min(20, Math.max(1, Math.floor(Number($('keepVersions').value) || DEFAULTS.keepVersions))),
    };
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(next.bucket)) { setMsg(msg, 'Bucket 名称只能用 3–63 位小写字母、数字和连字符', 'bad'); return; }
    if (!/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(next.domain)) { setMsg(msg, '域名格式不正确，例如 sites.magiclizi.com', 'bad'); return; }
    this.disabled = true;
    try {
      var merged = Object.assign({}, kv, next);
      var res = await fetch('/kv', { method: 'PUT', body: JSON.stringify(merged) });
      if (!res.ok) throw new Error('保存失败（' + res.status + '）');
      kv = merged;
      fillConfig();
      window.MagicRpc.notifySettingsChanged();
      setMsg(msg, '已保存', 'ok');
    } catch (e) {
      setMsg(msg, e.message, 'bad');
    } finally {
      this.disabled = false;
    }
  });

  function renderChecks(items) {
    var ul = $('checks');
    ul.textContent = '';
    items.forEach(function (it) {
      var li = document.createElement('li');
      li.className = it.cls || '';
      var mark = document.createElement('span');
      mark.className = 'mark';
      mark.textContent = it.cls === 'ok' ? '✓' : it.cls === 'bad' ? '✕' : '·';
      var text = document.createElement('span');
      text.textContent = it.text;
      li.appendChild(mark);
      li.appendChild(text);
      ul.appendChild(li);
    });
  }

  $('check').addEventListener('click', async function () {
    this.disabled = true;
    renderChecks([{ cls: 'note', text: '正在检查，可能需要十几秒…' }]);
    try {
      var r = await window.MagicRpc.call('status');
      var items = (r.checks || []).map(function (c) { return { cls: c.ok ? 'ok' : 'bad', text: c.detail }; });
      (r.next_steps || []).forEach(function (s) { items.push({ cls: 'note', text: '下一步：' + s.replace(/调用 sites_setup/g, '在对话里让 AI 运行“初始化发布环境”').replace(/sites_status/g, '检查') }); });
      if (r.ready) items.push({ cls: 'ok', text: '全部就绪，可以发布作品了' });
      renderChecks(items);
    } catch (e) {
      renderChecks([{ cls: 'bad', text: e.message }]);
    } finally {
      this.disabled = false;
    }
  });

  fetch('/kv').then(function (r) { return r.json(); }).then(function (v) {
    kv = v && typeof v === 'object' ? v : {};
  }).catch(function () { kv = {}; }).then(fillConfig);
  loadSecrets();
})();
