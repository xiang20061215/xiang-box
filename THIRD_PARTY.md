# 第三方库 / Third-party libraries

本项目打包了以下第三方库，运行时不从 CDN 加载。各自的许可证原文保留在对应文件头部。

This project vendors the following libraries (no CDN at runtime).
Their license texts are retained in the file headers.

## Framework7 9.4.0

- 文件：`framework7-bundle.min.js`、`framework7-bundle.min.css`
- 主页：https://framework7.io/
- 许可：MIT License，Copyright 2014-2026 Vladimir Kharlampidi

## pdf-lib 1.17.1

- 文件：`pdf-lib.min.js`
- 主页：https://github.com/Hopding/pdf-lib
- 许可：MIT License，Copyright (c) 2019 Andrew Dillon

## 公共 STUN 服务器（仅传文件直连时使用）

`send.js` 里配置了几个公共 STUN 地址（Google / Cloudflare / 小米 / Bilibili），
只用于 WebRTC 建立直连时探测公网地址，不传输文件内容。自托管时可按需替换为自己的 STUN/TURN。
