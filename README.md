# Magic Sites

一个 [Cindy](https://github.com/makecindy/cindy) 插件：在对话里说一句"把这个文件夹发布成网站"，就能把本地做好的网页、网页游戏（包括 Unity / Godot WebGL）和小工具发布到自己的域名上。

- **只用一个阿里云 OSS**：不需要服务器，按存储和流量计费。
- **自动 HTTPS**：插件向 Let's Encrypt 申请免费证书，验证文件直接放进 OSS，快到期时自动续期。
- **版本回滚**：每次发布都保留历史版本（默认最近 5 个），回滚在云端直接复制，几秒完成。
- **访问密码**：文件在你电脑上用 AES-256-GCM 加密后再上传，访客输入密码后浏览器才能解密运行。
- **作品集首页**：根地址自动生成作品卡片列表，可以选择哪些作品不上首页。
- **Unity / Godot**：自动为 `.br` / `.gz` / `.wasm` 设置正确的 Content-Encoding 和 Content-Type。
- **Cindy 里的「我的站点」页面**：查看、打开、回滚、下线。

作品网址形如 `https://<你的域名>/<作品名>/`。

## 安装

1. 在 [Releases](../../releases) 下载最新的 `magic-sites-<版本>.cindy`。
2. 在 Cindy 里导入这个文件（插件页 → 导入）。
3. 以后有新版本时，打开插件设置页就能检查并一键更新。更新来源就是本仓库的 Releases。

## 首次配置

1. **阿里云 RAM 子账号**：创建一个只能访问发布用 Bucket 的子账号，并生成 AccessKey。插件设置页里有可以直接复制的最小权限策略。
2. **插件设置页**：填写 AccessKey，确认 OSS 地域、Bucket 名称和网站域名。AccessKey 加密保存在本机，只在上传时临时交给插件的上传程序，AI 和聊天记录都看不到。
3. **在对话里说"初始化发布环境"**：插件会创建 Bucket、开启静态网站托管、生成首页，然后给出两条 DNS 记录：
   - `CNAME`：把网站域名指向 OSS；
   - `TXT`（`_dnsauth.<子域名>`）：向阿里云证明域名归你。
4. 在你的 DNS 服务商添加这两条记录，然后再说一次"继续初始化"。插件会绑定域名、申请 HTTPS 证书并验证首页能打开。

> 中国大陆地域的 Bucket 绑定域名需要 ICP 备案；没有备案可以在设置里改用香港地域。

## 使用

在 Cindy 对话里直接说：

- "把 D:\games\snake\dist 发布成网站"
- "把 Unity 导出的 WebGL 目录发布一下，标题叫太空射击，不要放到首页"
- "更新一下 snake，加个访问密码"
- "snake 回滚到上一版"
- "下线 snake"

发布前的注意事项（相对路径、单页应用路由、Godot 多线程等）写在插件自带的手册 `plugin/manual/publishing/MANUAL.md` 里，Cindy 会按需读取。

## 仓库结构

```
plugin/               插件本体（打包进 .cindy 的全部内容）
  ghost.json          插件清单：工具、权限、版本、更新来源 githubRelease
  main.js             插件主逻辑（浏览器沙箱），把请求转给 Node 上传程序
  node/               随包 Node 上传程序：OSS V4 签名、ACME 证书、加密、发布逻辑
  ui/  settings.html  main-view.html   设置页与「我的站点」页面
  manual/             给 AI 看的发布手册
tests/                离线测试（内存版 OSS，不访问外网）
scripts/pack.mjs      校验 + 打包 dist/<id>-<version>.cindy（零依赖）
.github/workflows/    test.yml：推送时跑测试；release.yml：发布新版本
```

## 开发

需要 Node.js 20 或更高版本，没有 npm 依赖。

```bash
node tests/run-all.cjs      # 全部离线测试
node scripts/pack.mjs       # 校验并打包到 dist/
```

在 Cindy 里本地调试时，可以直接让 Cindy 把 `plugin/` 目录安装或更新为本地插件。

## 发布新版本

1. 修改 `plugin/ghost.json`：
   - `version`：版本号必须比上一个版本大，格式为 `x.y.z`；
   - `releaseNotes`：用一段话写这次更新的内容，会作为 Release 说明。
2. 提交并推送到 `main`。
3. 打开仓库的 **Actions → Release → Run workflow**。可以勾选"预发布"。

工作流会依次：确认这个版本还没发布过 → 跑全部测试 → 校验清单并打包 → 创建 `v<版本>` Release 并附上 `.cindy` → 核对附件的 sha256。

**只有仓库所有者本人从 `main` 分支手动触发才会执行**，其他人触发会被直接跳过。Cindy 只认 tag 为 `v<版本>`、附件名为 `magic-sites-<版本>.cindy` 的正式 Release，草稿不会被检测到。

## 安全说明

- 仓库里没有任何密钥。AccessKey 只保存在 Cindy 的本机加密保险库。
- Bucket 设为公共读，供访客访问网站；开启静态网站托管后，匿名请求列不出文件清单。作品登记表、历史版本、证书账号这些私有数据放在一个随机命名的目录里，并单独设成私有权限，外人读不到。
- 访问密码不会被保存；加密内容不知道密码就无法解开。
