# 进度（追加式，不要改写历史）

- 2026-12-14 08:57 创建任务（阶段 research）
- 2026-12-14 08:59 澄清：问：已停用的插件点「更新」后应保持停用还是重新启用？答：保持停用。 问：要不要在；写入计划（sha256 a3303a2188af，6 步）
- 2026-12-14 08:59 计划已批准（sha256 a3303a2188af），进入执行
- 2026-12-14 08:59 T1 → in_progress：开会：marker 模块与登记三态
- 2026-12-14 09:00 T1 → done：新增 market-disabled.ts（marker 读写/prune）+ withBundleEntry；withBundleRegistration 的 update 改成不动登记。4+2 个新用例通过。
- 2026-12-14 09:00 T2 → in_progress：开始：installed() 状态字段 + setEnabled
- 2026-12-14 09:01 T2 → done：installed() 增 enabled/disabled；新增 setEnabled（校验 node_modules 与 dsh.bundle.patch，写 marker 前去重 prune，日志一句）。3 个新用例 + 旧断言更新，25/25 通过，typecheck 干净。
- 2026-12-14 09:01 T3 → in_progress：开始：诊断区分已停用/未登记
- 2026-12-14 09:02 T3 → done：ConflictWorld 增 disabled；readConflictWorld 默认读 marker、可被显式名单覆盖；not-registered 分叉出 info/disabled。service.diagnose 传 stateDir 里的 marker。21/21 通过。
- 2026-12-14 09:02 T4 → in_progress：开始：IPC 通道 + preload
- 2026-12-14 09:02 T4 → done：MARKET_IPC.setEnabled + MarketEnableResponse；窗口 handler 校验参数（拒绝时补日志）；preload 暴露 setEnabled 并给 installed 补类型。typecheck 干净。
- 2026-12-14 09:02 T5 → in_progress：开始：已安装视图按钮与停用态样式
- 2026-12-14 09:06 T5 → done：市场页：enabled/disabled 进入 installed 缓存与 updateStatuses；卡片加 is-off（opacity .6，hover .85）、badge「已停用/未启用」、README 后加 停用/启用 按钮并调 api.setEnabled；计数显示 N 个已安装 · M 个已停用；静态 guard 3 条。preview 里 DOM 点击验证：停用→灰显+已停用 badge+重启提示，启用→恢复。
- 2026-12-14 09:06 T6 → in_progress：跑 typecheck / 全量测试 / build，并核对文档
- 2026-12-14 09:08 T6 → done：验证与回归完成：typecheck 干净、全量 730 tests（720 pass / 0 fail / 10 e2e 门控跳过）、build 通过；preview:market 在停用态下确认灰显、badge 与计数正确。自查中发现并修复 diagnose() 读停用 marker 的路径错位（stateDir 被再次拼上 .market），并补了一条 service 级诊断用例（会捕获该回归）。
- 2026-12-14 09:09 收尾：T1–T6 全部完成。能力：已安装插件卡上「停用/启用」，停用只从 dsh.profile.bundles 摘名（依赖与 node_modules 保留），记录在 <profile>/.market/disabled.json，重启生效；诊断把主动停用报为 info「已停用」。全量 730 tests 全绿、typecheck 干净、build 通过。注：09:02 那条「service.diagnose 传 stateDir」已被 T6 修正为按 profileDir 读（见 market-service.ts diagnose() 注释）。
- 2026-12-14 09:09 未提交：改动留在工作区，等用户决定是否提交（建议 feat(market): 已安装插件可停用/启用，再单独 chore(release) 升版本）。

- 2026-12-14 09:28 发版 0.4.51 完成（本地打包，未上传）：feature 提交 6fe8f69；`electron/package.json` 0.4.50→0.4.51 并重新生成随包运行时（desktop-runtime.json shell 0.4.51）。打包脚本：首次全量 build 因 smoke wrapper 被孤儿 dsh 进程持有 stdout 管道而挂住（打包版 smoke 本身通过：`dsh-desktop-smoke-45tb6q/smoke-result.json` ok:true），用 `MSYS_NO_PATHCONV=1 taskkill /PID …` 结束 wrapper 后，以 `--skip-build --skip-smoke` 复核打包载荷、APK、签名并写出 latest.json。手机访问 smoke 单独跑过：ok:true（密码持久化、匿名拿登录页、外来 Host 403、错密码拒绝、登录后由 DSH 服务且不泄漏 cookie、DSH 只监听 127.0.0.1:41734）。产物在 electron/release/（244.3 MiB 安装包 + .sig + latest.json + APK），未发布，已装客户端不会收到更新。release 提交 aaf4e94 已推送。- 2026-12-14 09:28 发版 0.4.51 完成：feature 6fe8f69、版本提交 aaf4e94 已推送；本地打包产物齐全，未发布
- 2026-12-14 16:13 收尾：feature 6fe8f69 + release aaf4e94（0.4.51）均已推送，本地打包产物齐全（未发布）。任务完成，关闭。
