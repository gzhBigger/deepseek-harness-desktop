# 已安装插件：启用 / 停用

## 目标
「已安装的插件」视图里每个插件都能在**不卸载**的前提下停用与重新启用。停用 = 从 `dsh.profile.bundles` 移除该名字（运行期唯一真相），依赖与 `node_modules` 原样保留；启用 = 重新登记。

## 已确认的语义（来自用户 3 问 + DSH 源码）
1. **更新不改变启用状态**：`update` 只改版本，登记状态保持原样（`dsh` 更新后失效的插件不会因为点更新被无声重新载入）。
2. **不加「重启应用」按钮**：页面继续提示「改完需重启应用生效」（bundle 只在启动时加载；DSH 自己的 HMR 只重算 patch，不重载 bundle 层）。
3. **区分两种「不在 bundles 里」**：用户主动停用 → 记进 `<profile>/.market/disabled.json`，诊断为 info「已停用」；从未登记的半状态 → 仍报 warn「未登记」。运行期真相仍只看 bundles：marker 与 bundles 冲突时以 bundles 为准并忽略 marker（下次写入时自愈）。

## 关键实现约束
- 不跑 pnpm、不动 `node_modules`、不改 `dependencies`：启用/停用只是读写 profile 的 `package.json` + 一个壳自有 marker 文件。
- **启用前校验** `node_modules/<name>/package.json` 存在且 `dsh.bundle.patch` 是非空字符串，否则拒绝并说明原因（否则会往启动列表塞一个「贡献不了任何层」的名字）。已核实本机 8 个插件全部声明 `dsh.bundle.patch`。
- 兼容性（`dsh.compatibility`）**不在壳里判**：DSH 启动时对无法解析/不兼容的 bundle 只是记录「未贡献任何层」，不会因此起不来；壳没有可靠的运行版本，硬判反而可能误拦。
- `update` 走 `withBundleRegistration` 的三态语义后，marker 只服务「诊断措辞」与「更新不重启用」两件事，不参与 UI 的启用状态判定。
- 版本号**不在本次改动里递增**：本仓库惯例是 `feat(...)` 提交后单独 `chore(release)`。

## 任务
### T1 marker 模块 + 登记写入的三态语义（纯函数）
- 新文件 `electron/src/market-disabled.ts`：`disabledMarkerPath(profileDir)`、`readDisabledNames(profileDir)`（坏文件/缺文件 → 空集）、`writeDisabledNames(profileDir, names)`（`mkdirSync` + 写 `.tmp` 再 `rename`），文件形状 `{ "disabled": ["name", …] }`，位置 `<profile>/.market/disabled.json`（与 `sources.json` 同目录）。
- `electron/src/market-install.ts`：`withBundleRegistration` 改成三态——`install` 添加、`uninstall` 移除、**`update` 完全不改登记**；抽出并导出 `withBundleEntry(manifest, name, enabled)` 供启用/停用复用。
- 测试 `electron/src/market-disabled.test.ts`（新）+ `market-install.test.ts` 补「update 不改 bundles」。

### T2 服务层：`setEnabled` 与 `installed()` 状态
- `electron/src/market-service.ts`：`installed()` 每项增加 `enabled: boolean`（bundles 含名）与 `disabled: boolean`（marker 含名且 bundles 不含）。
- 新增 `setEnabled(name, enabled): { ok, name, enabled, reason? }`：名字必须在 `dependencies` 里；停用 = 从 bundles 移除 + marker 记名；启用 = 校验 bundle 声明 → 追加到 bundles 末尾 + marker 去名；任一次写 marker 前做 prune（只保留「仍在依赖里且仍不在 bundles 里」的名字）。
- 测试：停用后依赖仍在、bundles 去掉、marker 写入；启用后 bundles 末尾出现、marker 清空；没装 `node_modules` 时启用被拒；坏 marker 不影响列表。

### T3 冲突诊断区分「已停用 / 未登记」
- `electron/src/market-conflict.ts`：`ConflictWorld` 增 `disabled?: readonly string[]`，`readConflictWorld()` 读默认 marker 路径、`options.disabled` 可覆盖；`not-registered` 分支按名单分成 `severity: "info", code: "disabled"`（「已停用…在「已安装的插件」里点「启用」恢复」）与原来的 warn。
- `MarketService.diagnose()` 把 marker 名单传进去（尊重自定义 `stateDir`）。
- 测试：两种情形的 finding code / severity 各一例。

### T4 IPC 通道
- `electron/src/market-ipc.ts`：`setEnabled: "market:set-enabled"` + `MarketEnableResponse`。
- `electron/src/market-window.ts`：`guard` 后校验 name 为非空字符串、enabled 为布尔，调 `service.setEnabled`，写一行 shell.log（`market set-enabled <name> on/off`）。
- `electron/src/preload.ts`：`__DSH_MARKET__.setEnabled(name, enabled)`。
- 验收：`tsc --noEmit` 通过；窗口侧无新网络/文件能力（仍只有主进程动作）。

### T5 已安装视图 UI
- `electron/src/market-ui/index.html`：卡片 badge 增「已停用」（outline）或「未启用」（warn）；卡片加 `is-off` 类并配 `.card.is-off { opacity: .62 }`（放进现有唯一 style 块）；动作区在 README 后插入「停用」/「启用」按钮（停用 ghost、启用 accent），点击 `toggleEnabled(entry)` 调 `api.setEnabled` → 刷新 installed + 重绘 + 刷新诊断，提示「已停用 X（重启应用后生效）」；计数文案在有人停用时显示 `N 个已安装 · M 个已停用`。
- 只用 `createElement` / `textContent`（页面仍禁止 innerHTML，静态测试会查）。
- `electron/src/market-ui.test.ts` 补静态 guard：脚本调 `api.setEnabled(`、存在 `.card.is-off` 样式、停用不经过 uninstall。

### T6 验证
- `pnpm typecheck`、`pnpm test`、`pnpm build`；`pnpm preview:market` 看一眼停用态样式。
- 可选（需用户同意，会改真实 profile）：真实 profile 停用 `dsh-ops` → 重启应用确认未加载、诊断显示「已停用」→ 启用恢复。

## 风险与已知限制
- 壳与 DSH 自己的插件管理器都会「读整份 package.json → 改 → 整份写回」，两者同时操作会互相覆盖（install/uninstall 本来就有这个窗口；启用/停用不新增并发面，但会让操作更频繁）。
- 停用期间若在 DSH 页面里重装同一插件（走 DSH 的 reconcile），它会重新出现在 bundles 里——这是 DSH 的语义，壳以 bundles 为准，UI 会随之显示「启用」。
