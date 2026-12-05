# WorkBuddy fnOS 原生版适配层

基于腾讯官方 WorkBuddy（国内版 `5.11.8`）构建的飞牛 fnOS 原生 WebUI 适配层（非 Docker、非桌面串流，直接复用应用中心 Node.js v22）。

## 目录结构
- `adapter/server.mjs`：HTTP/WebSocket 反向代理、静态资源压缩与认证桥接
- `adapter/shim.js`：浏览器端 Electron / IPC / Preload 桥接补丁
- `adapter/daemon-entry.cjs`：守护进程入口包装
- `scripts/patch-runtime.mjs`：针对官方 `runtime/renderer` 的最小兼容性补丁
- `cmd/`、`config/`、`wizard/`、`manifest`：fnOS `.fpk` 应用打包配置

## 已包含的核心修复（v5.11.8-5）
1. **加载性能优化**：静态资源启用 Brotli / Gzip 压缩，`/assets/` 启用缓存控制，骨架屏超时放宽至 `60s`。
2. **语言切换修复**：拦截 `window:saveLocale` / `app:setLocale` / `app:setMenuLocale`，切换简体中文不再报错。
3. **本地附件上传**：新增 `POST /_wb/upload-attachment` 与浏览器端文件选择上传桥接，支持移动端直接选择本地文件。
4. **连接器图标修复**：新增受控 `GET /_wb/local-file` 与 `local-file://` 透明改写，修复连接器图片裂图问题。
5. **查看所有产物修复**：补全 `window.__workbuddyCloseTabShortcut`（`setArmed` / `onRequestClose` / `onRequestNew` / `onRequestCycle`），修复 `TypeError: e.setArmed is not a function`。
6. **资料库 / 扩展模块修复**：新增 `GET /_wb/ext/` 同源静态代理并改写 `wb-extension://`，修复 `library` 与 `workbuddy-baas-v2` 联邦模块加载失败，并加入一次性自动清缓存机制。
7. **成长计划外网域名跳转修复**：新增受控 `/_wb/uc-cdn/web/usercenter/` 代理，在公网自定义域名访问时确保品牌识别为 `workbuddy`、正常挂载 `/profile/growth-center`，不再误跳回 `/profile/plans-usage` 个人积分中心。
8. **前端异常诊断**：内置 `POST /_wb/client-error` 与 `GET /_wb/client-errors`。

## 安装包
已打包好的 `.fpk` 安装包请前往本仓库 **Releases** 下载（默认端口 `28471`）。
