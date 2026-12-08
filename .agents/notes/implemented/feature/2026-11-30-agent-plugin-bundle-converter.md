# Agent Note: 把 Agent Plugins 仓库转换成 DSH bundle

Status: implemented

## Problem

EGM（google/elephant-goldfish-model）这类工具是 Agent Plugins 1.0.0 形态：根 `plugin.json` 声明 agents/skills/resources，但没有 `package.json`，而壳市场的 `rejectReason()` 只认 `manifest.dsh.bundle.patch`，所以粘贴 GitHub 地址只会得到「读不到 … 的 package.json」。更麻烦的是 DSH 的 skill 只从固定根扫描，bundle 内的 `skills/` 不会自动注册；EGM 的 SKILL.md 还用 `${CLAUDE_PLUGIN_ROOT}` 引用包根资源，并把 `agents/` 当作运行时依赖，只复制 `skills/` 会破坏它（其 `docs/harnesses.md` 明说 skill-only installers break EGM）。

## Decision

新增 `electron/scripts/convert-agent-plugin.mjs` 与 `electron/src/agent-plugin-convert.ts`：输入 Agent Plugins 仓库目录，输出一个可直接 `npm/pnpm add <tgz>` 的 DSH bundle；市场 GitHub 安装入口会自动调用它（见下节）。

- 输出 `package.json` 的 `dsh.bundle.patch` 指向 `./cordis.patch.yml`，patch insert 一个 `<name>-skills` 插件；包名/版本沿用上游 `plugin.json`，加 `private: true`。
- 生成 `index.js`：`inject = ['skills']`，apply 时对每个 skill 调用 `ctx.effect(() => ctx.skills.register({ ... }))`，`resourceBase` 指向 bundle 根；读入正文时把 `${CLAUDE_PLUGIN_ROOT}` 替换为 `import.meta.dirname`，保留 `../../resources/...` 相对路径。
- `disable-model-invocation: true` 映射为 `modelInvocable: false`；额外注册一个 `<name>` 路由器 skill，正文列出各 workflow 和 `agents/*.md` 的读取方式，因为 DSH 的 subagent 没有 persona 参数，agents 文件只能作为文件存在。
- 复制 `skills/`、`agents/`、`resources/`、`docs/`、`assets/`、LICENSE、README；不复制也不执行 `scripts/`、`adapters/`、hooks、MCP，warnings/unsupported 写进转换报告。复制前会扫描 skill/agent 正文：显式引用根级 `scripts/`、`hooks/`、`commands/`、`adapters/` 或 MCP 配置且目标确实存在时直接失败，避免装出运行时缺文件的包。
- 验证：单测通过 `DSH_SKILL_MODULE` 指向真实 `dsh-skill@0.2.2-rc.2` registry 加载 EGM bundle，断言 8 个 egm-* workflow + 路由器、token 已替换、`docs/claude.md` 与 `resources/execution_instructions.md` 存在；`npm pack` + `npm install`/`remove` 闭环通过。

## 市场接入（2026-11-30 追加）

用户批准在壳市场里自动转换（m00268）。GitHub 安装入口先读 `package.json`；读不到或没有 `dsh.bundle.patch` 时，再读 `plugin.json` / `.claude-plugin/plugin.json`，识别为 Agent Plugins 就：

1. 用 codeload 的 `tar.gz/<ref>` 下载仓库（默认 `HEAD`，上限 64 MB）；
2. 用自写的 tar 读取器解压（只写普通文件/目录，拒绝绝对路径与 `..`，解压上限 256 MB / 20000 文件）；
3. 调用现有 `convertAgentPlugin`，再用随包 pnpm 的 `pnpm pack` 打包；
4. 把 tgz 放在 `<stateDir>/converted-plugins/<name>-<version>-<stamp>/pack/`，再走原有 `pnpm add <tgz>` + `dsh.profile.bundles` 登记。

tgz **不能**放系统临时目录：pnpm 会把本地 tgz 记成 `file:<绝对路径>`，临时目录清理后 profile 就再也装不回同一个包。转换失败只删本次工作目录，不碰 profile。

`#act` 在调用 pnpm 前会确保 profile 根目录有 `package.json`（空对象即可）：pnpm 从 cwd 向上找最近的 manifest，空 profile 会把依赖装进用户 home。真实 EGM 首跑踩到过这一点，补上后同一路径 892 ms 安装成功。

边界：不执行上游任何 JS；不转换 Agent Plugins 的 commands/hooks/MCP；发布页 tarball 不自动转换（无法确认包内是否带源码与资源），仍按原路径安装。

## 运行时引用守卫（2026-11-30 追加）

用户问（m00541）：限制复制 `scripts/` 后，如果插件运行时调用脚本，缺文件怎么办。EGM 实测：`scripts/` 只有 `pack_plugin.py` 和 `prepare_release.py`，`skills/` 43 个文件与 `agents/` 10 个文件零引用，只有 `docs/` 的维护者发布说明提到；所以 EGM 不受影响。

通用情况不能只靠“EGM 没引用”这个巧合。转换器在复制前计算会被复制的根（每个 skill 的 relativeDir、agents、resources、docs、assets、LICENSE/README/NOTICE、plugin.json），扫描每个 `SKILL.md` 与 `agents/**/*.md`，把 `scripts/`、`hooks/`、`commands/`、`adapters/`、`.mcp.json` 的路径引用先按引用文件所在目录解析，再按包根解析；只要目标在源树存在但不在 copied roots 内，就直接报错并列出 `file:line`，不生成坏包。技能目录内的 `scripts/` 属于该 skill 的 relativeDir，会被复制，不会误报。

没有选择“把根级 scripts/ 一并复制”：那能保留运行时资源，但转换器会开始分发未审查的可执行代码和它未安装的依赖，安全边界与“不执行上游代码”冲突；失败并说明原因更可控。测试覆盖根级脚本引用失败与技能本地脚本成功两种情况。

## 更新检查（2026-11-30 追加）

转换安装的依赖是 `file:<tgz>`，没有 registry 版本可比，`checkUpdate` 原本只能回「不是 registry 版本，无法比较」。生成包在 `dsh.converted` 里记录了 `source`、`manifest`、`manifestSha256`、`converterVersion`、`convertedAt`、`skills`、`agents`，来源足以反向定位上游。

- `market-service.ts` 的 `convertedSource(profileDir, name)` 从 `node_modules/<name>/package.json` 读 `dsh.converted.source`，只接受能 `parseGithubInput` 的字符串。
- `checkUpdate` 遇到非 registry 依赖且 provenance 命中时走 `#checkConverted`：用现有 `inspectAgentPlugin` 读上游 `plugin.json`，比较远端 `version` 与已安装版本；状态 `source` 为 `agent-plugin`。上游没有版本号、仓库不再是 Agent Plugins、网络错误分别给出可读原因，不冒充「已最新」。
- `update` 遇到同样的 provenance 不调用 `pnpm add name@version`，而是用记录的 GitHub source 重新走 `#installAgentPlugin(..., "update")`：下载 HEAD、转换、`pnpm pack`、`pnpm add <新 tgz>`，再登记同一个 bundle。更新动作始终以 HEAD 重新生成，不把 `name@version` 交给 registry。
- UI 把 `agent-plugin` 视为可比较来源，显示「转换插件已是最新」或 `current → latest`；IPC 的 `MarketUpdateStatusResponse.source` 同步扩展。
- 验证：`market-service.test.ts` 覆盖远端版本变化与重新转换安装；定向 22 tests、UI 15 tests、`tsc --noEmit` 全过。对真实 profile `C:/Users/gzh33/.dsh/profiles/dsh-desktop` 只读调用 `checkUpdate("egm")` 返回 `{"current":"0.1.1","latest":"0.1.1","hasUpdate":false,"source":"agent-plugin"}`，证明已安装的转换包能被识别。
- 未验证：没有在真实用户 profile 上执行 update；更新会重新下载/转换，耗时与安装相同，失败时不登记新 bundle（沿用 `#act` 的失败处理）。

## Alternatives considered

- **只把 skills 复制进 `$DSH_HOME/skills`**：最省事，但 EGM 的 SKILL.md 读 `agents/` 和 `resources/`，`docs/harnesses.md` 明确说 skill-only installers break EGM；放弃。
- **在壳里实现 Agent Plugins 运行时**：能原样消费上游 `plugin.json`/agents，但要把 Claude/Codex 的 agent 语义、`${CLAUDE_PLUGIN_ROOT}` 与权限映射进 DSH，兼容面远大于转换；且 DSH 的 `subagent` 没有 persona 入口，无法忠实还原命名 reviewer。
- **直接接 `dsh-plugin.json` + `@dsh-std/adapter-dsh` 社区标准**：适配器版本与 0.2.2-rc.2 不兼容，EGM 也不是该形态；暂不走。
- **`pnpm add ./dir`**：会在 profile 留下 `link:` 依赖，卸载和迁移都不可靠；改用打包后的 tgz。

## Consequences

- 产物能被标准包管理器安装/卸载，DSH 侧由原生 skill registry 接管；skill 出现在 registry 目录、token 替换、包根资源可读三项已在真实 registry 验证。
- 代价：产物包含 `docs/designs` 等设计文档（115 files / 727971 bytes），体积偏大；agents 只是文件，不能作为命名 subagent 被调度；EGM 的 8 个 skill 全部 `modelInvocable: false`，只能靠路由器发现。
- 市场一键安装已在真实 EGM 上跑通（2026-11-30）：installFromGithub 返回 ok、conversion.skills=8、agents=10、bundleRegistered=true，tgz 在 profile/.market/converted-plugins；同 profile 卸载后 node_modules/egm 与 dependencies.egm 消失、dsh.profile.bundles 为 []。
- 尚未验证：真实 DSH 进程内热卸载（插件 dispose 后 registry 立刻消失）；市场路径只验证了包与 bundle 登记，不等于运行中的 registry 已释放。
