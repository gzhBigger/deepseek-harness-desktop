# deploy

## 2026-12-08 10:23

发布规则（用户 2026-12-08 约定）：以后发新版只做「本地打包 + 推送代码」，不要把打包产物上传到 GitHub / 不建 Release（不用 release-electron.mjs 的 --publish）。本地打包仍走 electron/scripts/release-electron.mjs <version>（不带 --publish），产物留在 electron/release/ 供自测。需要公开分发/自动更新时，先跟用户确认再显式加 --publish。
