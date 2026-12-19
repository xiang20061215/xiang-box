# 祥盒子 XiangBox

> 手机电脑快速互传文件、私人网盘、贴链接服务器帮你下载——一个文件跑起来的个人小盒子。
> Fast phone↔PC file transfer, a private drive, and paste-a-link server downloads — in a single Perl program.

**三大核心功能：**

- **⚡ 双端快速传文件**：手机和电脑打开同一个网址自动配对，不用登录 QQ、不用扫码输配对码。
  WebRTC 直连优先、失败自动走服务器中转并行传输，单文件最大 10GB、断点续传；
  对方不在线时先存服务器，上线自动下载。
- **☁️ 私人网盘**：密码保护，文件夹、搜索、分类、图片墙、多选打包 zip、分享链接、断点续传，
  数据全在你自己的服务器上。
- **⬇️ 链接远程下载**：把下载链接贴进来（比如 GitHub Release 的安装包直链），
  服务器在后台先下好存进网盘，你再从网盘慢慢拉——不用在手机上守着下载进度。

<!-- TODO: 截图放这里 / Screenshots go here: docs/screenshot-home.png, docs/screenshot-drive.png -->

## 这是什么 / What is it

祥盒子是我给自己做的一个自托管小应用，跑在自己的服务器上，手机和电脑打开同一个网址就能用。
不用注册账号、不用装客户端，浏览器打开就是一个像 App 一样的界面（也可以添加到桌面当 PWA 用）。

XiangBox is a self-hosted personal web app. Open the same URL on your phone and computer —
no accounts, no client installs. It looks and feels like a native app and can be added to the
home screen as a PWA.

后端只有一个 `server.pl`（纯 Perl，无外部模块依赖），前端是原生 JS + Framework7，
所有第三方库都打包在仓库里，运行时不加载任何 CDN。

The backend is a single `server.pl` (pure Perl, zero CPAN dependencies). The frontend is
vanilla JS + Framework7, with all third-party libraries vendored locally — no CDN at runtime.

## 功能 / Features

- **传文件**：两台设备打开页面自动配对，WebRTC 直连优先、失败自动走服务器中转；
  单文件最大 10GB，支持断点续传；对方不在线时先存服务器，上线自动下载（保留 24 小时）
- **网盘**：密码保护的私人网盘，文件夹、搜索、分类、图片墙、多选打包 zip 下载、
  分享链接（可设有效期）、断点续传
- **远程下载**：贴链接，服务器后台下载进网盘（带 SSRF 防护）
- **工具箱**：二维码生成、图片压缩/转换、PDF 合并/拆分/旋转/压缩、阅后即焚临时文字、短链接
- **剪贴板同步**：手机电脑之间同步文字
- **相册 / 音乐**：网盘里的图片按月成墙、音乐在线播放（收藏、队列、睡眠定时）
- **密码库**：浏览器端 AES-GCM 加密，服务器只存密文
- **状态监控**：监控你配置的站点是否存活
- **游戏房**：你画我猜、幸运转盘、投票，发链接就能玩
- **模型聊天**：填自己的 DeepSeek / Gemini API key 在页面里聊天（key 只存在你的服务器上）

## 快速开始 / Quick start

需要：Perl 5（系统自带即可）。可选：`curl`（远程下载 https 链接、模型聊天、状态监控需要）。

```bash
git clone https://github.com/xiang20061215/xiang-box.git
cd xiang-box
PORT=8080 perl server.pl
```

然后浏览器打开 `http://你的服务器:8080/`。手机和电脑都打开这个地址即可互传文件。

生产环境建议放在反向代理（Nginx/Caddy）后面开 HTTPS——WebRTC、剪贴板、PWA 安装等
浏览器能力都要求安全上下文（https 或 localhost）。

可选的自愈脚本（挂了自动重启，配合 cron 每 5 分钟跑一次）：

```bash
PORT=8080 sh watchdog.sh
```

## 配置 / Configuration

全部通过环境变量配置，见 [config.example](config.example)。常用项：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 监听端口 |
| `XIANG_BOX_APP_NAME` | `祥盒子 XiangBox` | 应用显示名 |
| `XIANG_BOX_OWNER_NAME` | 空 | 首页问候里带的名字 |
| `XIANG_BOX_STATUS_TARGETS` | 只监控本机 | `名称\|https://example.com;名称2\|https://example.org` |
| `XIANG_BOX_EXT_LINK_URL` / `_LABEL` | 空（不显示） | 顶栏可选外部链接按钮 |

数据都存在程序目录下的 `data/` 里（已被 `.gitignore` 忽略），备份时拷走这个目录即可。

## 安全须知 / Security notes

- **先设网盘密码**：第一次打开网盘页时设置。在你设置之前，任何人打开页面都能抢先设置——
  部署后请立刻自己设好。网盘密码同时保护远程下载、剪贴板、相册、音乐、密码库、模型 key。
- **传文件链接别乱发**：打开页面即自动配对（无配对码），拿到链接的人能和你配对、
  接收离线文件。把它当作你自己的私人地址，不要公开分享。
- **密码库主密码忘了找不回来**：加密在浏览器里完成，服务器只有密文。主密码请记在可靠的地方。
- 模型聊天的 API key 存在你服务器的 `data/ai-keys.json`（600 权限），建议为它单独建一个 key。
- 远程下载带 SSRF 防护（拦截内网/回环地址，含八进制等绕过写法），但仍建议只给自己用。

## 结构 / Layout

```
server.pl        后端全部逻辑（HTTP、信令、中转、网盘、工具接口）
index.html       页面结构
send.js          传文件 + 网盘前端
features.js      远程下载/工具箱/剪贴板/相册/音乐/游戏/模型前端
extras.js        PDF 工具 / 密码库 / 状态监控前端
app.js, app.css  应用外壳（Dock、首页 Bento 卡片）
framework7-*     Framework7 9.4.0（MIT，见 THIRD_PARTY.md）
pdf-lib.min.js   pdf-lib 1.17.1（MIT，见 THIRD_PARTY.md）
watchdog.sh      自愈脚本
data/            运行时数据（不入库）
```

## 许可 / License

MIT，见 [LICENSE](LICENSE)。第三方库许可见 [THIRD_PARTY.md](THIRD_PARTY.md)。
