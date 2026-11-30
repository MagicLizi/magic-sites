# Magic Sites 发布手册

Magic Sites 把用户电脑上的静态作品（网页、H5、网页游戏、Unity/Godot WebGL、小工具）发布到用户自己的阿里云 OSS，网址形如 `https://<域名>/<slug>/`，首页 `https://<域名>/` 是自动生成的作品集。没有服务器，只有静态文件。

## 一、首次配置（只做一次）

1. 调用 `sites_status`。如果返回 `NO_CREDENTIALS` 或宿主弹出保密输入卡，请用户在卡片或「插件 → Magic Sites」设置页填写阿里云 AccessKey。不要让用户把 AccessKey 发到聊天里。建议用 RAM 子账号，设置页里有可复制的最小权限策略。
2. 调用 `sites_setup`。它按顺序：创建 Bucket（如不存在）→ 允许匿名读取文件、不允许列目录 → 开启静态网站托管 → 生成首页和 404 → 申请域名验证 → 绑定域名 → 申请 HTTPS 证书。每一步都可重复执行。
3. 按返回的 `stage` 处理：
   - `account_block`：阿里云账号开启了账号级“阻止公共访问”。向用户解释（关闭它不会把其它 Bucket 变公开，只是不再强制拦截），**用户同意后**再用 `disable_account_block: true` 调用 `sites_setup`。
   - `dns`：把 `dns_records` 原样整理成表格给用户，请用户在 DNS 服务商（例如 DNSPod）添加 TXT 和 CNAME 记录。主机记录列是相对主域名的写法（如 `_dnsauth.sites`、`sites`）。用户说加好了再调用 `sites_setup`。
   - `cname`：只差 CNAME 记录，同上。
   - `public_access`：匿名读取仍被拒绝，按 message 引导用户去 OSS 控制台检查。
   - `verify`：配置完成但首页暂时打不开，通常几分钟后自然恢复，稍后用 `sites_status` 复查。
   - `done`：就绪。
4. 大陆地域的 Bucket 绑定域名要求域名已 ICP 备案；报 `NoSuchCnameInRecord` 时说明备案问题，可改用香港地域（设置页切换地域和 Bucket 名称后重新 `sites_setup`）。

## 二、发布前准备构建产物

`sites_publish` 的 `folder` 必须是**构建后的产物目录**，根目录有 `index.html`。插件会拒绝源码目录并提示正确目录。

- **作品放在子路径 `/<slug>/` 下**：所有站内资源必须是相对路径。插件发现以 `/` 开头的站内路径会在 `warnings` 里提醒，必须转告用户并修正后重新发布。
  - Vite：`vite.config` 里设 `base: './'`，然后 `npm run build`，发布 `dist/`。
  - Create React App：`package.json` 设 `"homepage": "."`，发布 `build/`。
  - Next.js：`output: 'export'` 且 `basePath: '/<slug>'`（或 `assetPrefix: './'`），发布 `out/`。
  - 单页应用请用 hash 路由（`/#/about`）；OSS 不能对每个作品做“找不到就回首页”。
- **纯 HTML 单文件**：可以直接把 `.html` 文件路径传给 `folder`。
- **Unity WebGL**：发布 Build 输出目录（含 `index.html`、`Build/`、`TemplateData/`）。Brotli / Gzip 压缩都可以，不需要开启 Decompression Fallback，插件会自动给 `.br` / `.gz` 设置正确的 Content-Encoding 和 Content-Type（`.wasm` 为 `application/wasm`）。
- **Godot 4 Web**：发布导出目录。若导出开启了多线程（Thread Support），OSS 无法提供跨域隔离响应头：
  - 推荐关闭 Thread Support 后重新导出；或
  - 开启 Progressive Web App 并勾选 Ensure Cross Origin Isolation Headers；或
  - 给作品设访问密码（加密模式会自动补上这些头），此时必须关闭 PWA，否则插件会拒绝发布。
- 单个文件最大 1GB，全部文件最多 5GB / 10000 个。

## 三、新作品与更新

- 新作品：`mode: "create"`，`slug` 由你根据作品名生成（小写字母、数字、连字符），`title` 必填。不必先问用户网址叫什么，发布后告诉用户即可。
- 更新：用户说“更新 / 重新发布 / 再发一次”时先 `sites_list` 找到对应作品，用它的 `slug` 和 `mode: "update"`。`title`、`description`、`listed` 省略则沿用。
- 每次发布都会保留历史版本（默认最近 5 个，可在设置页调整），超出的最旧版本自动删除。
- 发布完成后把 `url` 交给用户；`warnings` 每一条都要转告。

## 四、访问密码

- 只有用户明确要求时才传 `password`（至少 4 个字符）。文件在用户电脑上用 AES-256-GCM 加密后上传，访客必须输入密码，浏览器才能解密运行；不知道密码的人拿到文件也看不了。
- 插件**不保存密码**。更新一个有密码的作品时，必须让用户再提供一次密码，或用户明确要取消时传 `remove_password: true`；否则会返回 `PASSWORD_REQUIRED`。
- 改密码 = 带新密码重新发布（`mode: "update"`）。
- 回滚到旧版本会恢复那个版本的密码状态。
- 不要在回复里复述密码。
- 需要较新的浏览器（支持 Service Worker），访客必须通过 https 打开。

## 五、回滚、修改与下线

- `sites_rollback`：不传 `version` 回到上一个版本；传版本号回到指定版本。云端直接复制，几秒完成。
- `sites_update`：只改标题、简介、是否展示到首页，不重新上传。
- `sites_remove`：删除线上文件和全部历史版本，不可恢复。只在用户明确要求下线时调用，调用前说清楚后果。
- 用户也可以在 Cindy 左侧导航的「我的站点」页面完成这些操作。

## 六、常见失败

| 错误码 / 现象 | 处理 |
|---|---|
| `NO_CREDENTIALS`、`OSS_INVALIDACCESSKEYID`、`OSS_SIGNATUREDOESNOTMATCH` | 请用户到设置页重新填写 AccessKey |
| `OSS_ACCESSDENIED` | RAM 子账号缺权限，或 Bucket 名被别人占用；让用户核对设置页里的推荐策略 |
| `OSS_BUCKETALREADYEXISTS` | Bucket 名全局唯一且已被占用，请用户在设置页换一个名字后重新 `sites_setup` |
| `NOT_SETUP` | 先走第一节的首次配置 |
| `SLUG_TAKEN` | 换 slug 发新作品，或改用 `mode: "update"` 更新原作品（先确认用户意图） |
| `PASSWORD_REQUIRED` | 见第四节 |
| `WRONG_FOLDER`、`NEEDS_BUILD`、`NO_INDEX` | 按 message 改用正确的构建产物目录或先构建 |
| 发布成功但网址打不开 | 用 `sites_status` 检查域名、证书和匿名读取 |
| 证书快到期 | 每次发布会自动续期；也可以调用 `sites_setup` 立即续期 |
