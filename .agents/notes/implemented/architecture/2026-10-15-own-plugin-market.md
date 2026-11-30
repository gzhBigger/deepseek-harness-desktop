# Agent Note: 壳内插件市场（自建薄市场，绕开 dsh-market 的安装链）

Status: implemented

## Problem

插件市场曾是唯一一条**断掉的核心路径**：dsh-market 的安装/更新链路在 DSH Desktop 上以 `spawn D:\Program Files\DSH Desktop\DSH Desktop.exe ENOENT` 失败。

定位过程与已确证的事实：

- **ENOENT 不是文件缺失**：同一个 exe，只要给 spawn 一个**不存在的 `cwd`**，Node 就报出与用户日志逐字一致的错误；正常 `cwd` 下 `status=0`。
- **不是 market 的代码**：在 market 唯一的 spawn 出入口（`spawnShim`）插桩后重试，`shell.log` 里 **0 行**命中。
- **是 dsh 侧的 spawn**：`@deepseek-ai/dsh-plugin-manager` 有 11 处 `spawn(…, { cwd: dir })`，`dsh-web-app` 还会 `spawn(process.execPath, …)`（把 GUI 壳 exe 当 node 用）—— 与"报错里出现 `DSH Desktop.exe`"吻合。market 只是转发子进程错误。
- 三次注入探针都失败（应用带 `NODE_OPTIONS` 启动、终端里 `NODE_OPTIONS`+`ELECTRON_RUN_AS_NODE`、把追踪器当主入口），所以**具体那个 `cwd` 至今未拿到** —— 这一点如实保留为未解。

与此同时，壳自己有一条**实测可用**的路径：`bin/node.exe` + `node_modules/pnpm/bin/pnpm.cjs`，`cwd` = profile，`shell:false`（本次实测 `pnpm update` 退出码 0）。

## Decision

做一个**薄市场**，三层各写各的，只有中间一层必须自写：

| 层 | 文件 | 关键决定 |
|---|---|---|
| 目录 | `electron/src/market-catalog.ts` | 用 **npm registry 搜索**，准入判据是"包声明了 `dsh.bundle.patch`"；整族 `@deepseek-ai/dsh*` 视为平台自身不入列；命中不等于插件，每个候选都要用自己的 packument 确认；spec 一律 pin 到精确版本 |
| 安装 | `electron/src/market-install.ts` | `add name@version` / `remove name`；装完**登记 `dsh.profile.bundles`**（profile 真正加载的补丁层列表）；**pnpm 失败时绝不写 manifest**；失败按 store/git 构建许可/网络/registry 404/workspace 分类，未分类也保留首个 `ERR_` 行与完整输出 |
| 适配 | `electron/src/market-service.ts` | 真实 `fetch`（超时 + UA + 非 2xx 抛错）、真实 `node.exe + pnpm.cjs + shell:false` spawn（stdout/stderr 合并、尾部限长、超时终止）、profile `package.json` **原子写** |
| 界面 | `src/market-window.ts` + `src/market-ui/index.html` + `preload` 桥 | 壳的**原生窗口**，入口是标题栏**「插件」菜单**下的两项：「插件市场…」与「已安装的插件…」（同一个窗口两个视图，视图随菜单切换；`hash` 决定首屏）。CSP `default-src 'none'`（页面自己不能发网络请求）；展示只用 `textContent`/`createElement`；每个 handler 先校验 sender 归属 |
| 分页筛选 | `market-catalog.ts` + 界面控制条 | npm 搜索的 `from`/`size` + 我们自己的排序与筛选；**翻页要填满**：命中里大多不是插件，所以一次搜索会连走多个 registry 页直到凑满一页（否则第二页看起来是空的） |
| 日志 | `electron/src/market-log.ts` | 每次装/更新/卸载记一条 JSONL（含失败的分类、message、pnpm 输出尾部），50 万字节转一代，坏行容忍，**写日志失败绝不影响安装** |
| 诊断 | `electron/src/market-conflict.ts` | 只报**能从本地事实证明**的矛盾（见下）；读取器只读，插件的传递依赖不算"残留" |

## Alternatives considered

- **fork dsh-market 整包（MIT，合法）**：最强理由是它就是成品——浏览/搜索/一键安装/兼容性/地区/备份/恢复全都有（6582 stars，仍在更新），改一处就能用。放弃原因：① 我们要修的安装层正是它最重的部分（`src/routes.ts` 363 KB、`client/client.js` 770 KB、`src/profile.ts` 75 KB…整包数 MB）；② 它的 UI 嵌在 DSH 页面里，而**需要装插件的时候往往正是 DSH 页面不工作的时候**，把救援通道绑在故障面上是设计倒置；③ 我们无法为它其余全部行为负责。
- **只修上游的 spawn 缺陷**：最强理由是成本最低、修好后用户直接拿到完整功能。放弃作为主方案是因为缺陷在第三方代码与 dsh 自身里，我们能提 issue 但无法保证时间；**保留为并行动作**（证据已整理：错误原文、`dsh-plugin-manager`/`dsh-web-app` 的 spawn 位置、最小复现步骤）。
- **继续只给命令行方案**：最强理由是零开发量且已验证可用。放弃原因是它只能装普通 npm/git spec——市场里像 `billion-context` 这种**只存在上游 catalog** 的条目根本装不了，等于把"找插件"和"装插件"都丢给用户自己拼。
- **让 dsh 宿主改跑随包真 node（原方案 A）**：曾被当作"治本"，实测后撤回——ENOENT 与"用哪个 node"无关（是 `cwd`），换了也一样失败。

## Consequences

- 装/更新/卸载不再经过 dsh 的子进程 spawn，**不受该缺陷影响**；失败带分类原因、处置提示、pnpm 原始输出与"复制诊断信息"。
- **冲突诊断只报可证明的矛盾**（`market-conflict.ts`）：声明了却没装（error）、装了却没登记进 `dsh.profile.bundles`（"装了但没生效"的半状态）、`node_modules` 里的残留、bundle 列表重复、平台包被当插件装、声明版本与实际不符（info），以及两类会让所有安装都失败的环境问题（profile 落在 pnpm workspace 之下、`node_modules` 的 store 主版本与随包 pnpm 不一致）。**能力冲突只取可读形式**：插件自己的补丁文件里缩进为 0 的顶层键＝它声明要改的挂点，两个插件写同一个键就报 `capability-overlap`（warn，因为 DSH 允许多层补丁，用户需要知道的是"两个插件在这里相遇"）。**任何需要猜的（例如"谁抢了某个工具名"）一律不报** —— 诊断报错报多了比没有更糟。
- **一条给未来的教训**：诊断里的版本前缀解析用**扫描**而不是 `-` 字符类正则。这个仓库的文件常被脚本改，一层多余的转义会把 `\\d` 变成 `\\\\d`、让分类器静默失效（实测发生过，被单元测试抓到）。
- 市场只收录声明了 `dsh` 字段的包，且把"要装的 spec"原样展示；供应链风险被限制在"来源明确 + 准入字段"两条上，而不是靠上游 catalog 的隐藏规则。
- **只读到 dsh 插件（`bundle.patch`）这一半**：插件若还要求运行时预装、或依赖上游 catalog 的归一化（如 `billion-context`），本市场目前装不到 —— 这是已知边界，不是 bug。
- 上游若修好 spawn 缺陷，本市场依然有效（更薄、更贴近壳）；届时应以"壳内市场"为唯一入口，避免两套 UI 造成困惑。
- 列表现在同时给出「已装 vX / 最新 vY」，并可从卡片直接预览 README（图片内联）；新增的 IPC 面、网络边界与节点树渲染见
  [市场 README 预览与版本显示](../feature/2026-10-30-market-readme-preview-and-versions.md)。

## Evidence

- 单元测试：目录层 14 条（含"翻页填满"与"未请求的名字不发 packument"）、安装层 10 条、适配层 13 条（含"真实随包运行时跑 `pnpm --version`"、分页请求转发、日志往返与坏行容忍、`checkUpdates` 对 link 依赖不猜）、诊断 14 条（含"不该说什么"：传递依赖不是残留、自己的挂点不算重叠）、日志写法 1 条；失败路径均有断言（失败不落盘、未分类失败保留错误行、平台包在取 packument 前即被拒）。
- **端到端**（`DSH_DESKTOP_MARKET_E2E=1` 开启，默认跳过）：真实随包 node + pnpm 把 `dsh-win-notify@0.1.0` 装进临时 profile → 断言 `dependencies` 与 `dsh.profile.bundles` 双双写入 → 卸载后双双复原；不存在的版本 → 失败被分类且 profile 未被改动。实测两条通过（1460ms / 1741ms）。
- 套件：323 条 / 313 通过 / 7 条既有 blake2b 失败；`tsc` 干净。
- **页面内联脚本单独 `node --check`**（从 `index.html` 抽出 `<script>` 再检查）：窗口 smoke **抓不到**内联脚本的语法错（页面照样 `did-finish-load`），这条检查抓到过一次真实故障（`\`n` 被写成了字面量导致脚本未闭合）。发版前固定跑。
- 打包：`verify-package` 新增断言（市场页面、preload 桥、main.js 的市场频道必须在 asar 内），`build` + `--dir` + `verify-package` + 打包态 smoke 全通过。
- **窗口能真的打开**（`scripts/smoke-market.mjs`）：壳支持 `DSH_DESKTOP_OPEN_MARKET=1` 的验证钩子在启动时开窗，窗口在 `ready-to-show` 与 `did-finish-load` 各记一行日志，smoke 断言两行都出现、且没有 `did-fail-load`。实测输出 `{"ok":true,"markers":["market window ready","market page loaded"]}` —— 而且全程**没有用到 DSH 服务**，这正是"市场必须是壳的面板而不是 DSH 页面里的插件"的实测依据。
  （`DSH_DESKTOP_OPEN_MARKET` 是验证钩子，不是用户功能：菜单项本身仍需要人点。）

## 第二批：浏览改走社区目录，界面重做

### 目录源：npm 搜索 → 社区精选目录

**换的原因（用户一句"人家的市场一打开就有一堆插件，我们的打开是空的"）**：npm 搜索的形状是"命中里大多是噪声，每个候选还要单独取 packument 确认"——所以第一版必须写"翻页填满"这种补丁，且打开时要等一串请求。**真实上游源码**（解包 `dshmarket@1.66.27` 阅读，非凭印象）给了答案：`lib/regions.js` 定义 `CATALOG_OFFICIAL = https://awesome-dsh-plugin.com/plugins.json`，README 写明**每次打开都实时请求**；该文档实测 5.79 MB / 4765 条，每条自带 `category`、`stars`、`downloads`、`npm` 映射、`capabilities`，顶层还有分类词表——**一次请求**即可铺满列表并在本地完成筛选/排序/搜索。

- 放弃「保留 npm 搜索为主」：最强的理由是它零新依赖且已验证；但它是"搜索"而非"浏览"，用户打开看到空列表正是它的形状决定的。
- 放弃「本地目录快照兜底」：上游自己明确拒绝（过期目录会把今早刚发布的插件答成"不存在"，错答比慢答更糟）。我们同样只在内存里缓存 10 分钟，不落盘。
- 目录是**外部输入**：逐条校验、坏条目丢弃、绝不用于准入——装的时候仍由我们自己确认包声明了 `dsh.bundle.patch`。
- 分类词表的真实形状是**对象映射** `{id: {en, zh}}`（自带中文名），且以条目实际用到的分类为准补齐（不能出现"点了没结果"的 chip）。

### 打包态两个 spawn 失败（都在用户机上实测到）

1. `spawn …\resources\app.asar\dsh\bin\node.exe ENOENT`：Electron 的 `fs` 能读归档，于是 `existsSync` 说"在"，但 `spawn` 是真实系统调用、进不了归档。**凡是要启动的东西都必须取归档的物理孪生 `app.asar.unpacked`**。之前没发现，是因为市场所有测试都跑在开发树（路径本来就物理）——现在加了打包态自检：用市场真正会用的那套解析跑 `node pnpm.cjs --version`，成功才写 `market runtime ok`。
2. 新装应用立刻开市场时 `pnpm 没能启动`：安装发生在壳 seed profile **之前**，`cwd`（= profile 目录）不存在，而 spawn 在 `cwd` 缺失时报的是**可执行文件名**——错误信息看起来像"运行时缺失"。市场现在动手前先 `mkdirSync(profileDir)`。

### 界面：四个只有"看"才能发现的 bug

1. 分类 chips 显示 **0 个**：见上（对象映射被当字符串数组解析）。
2. 分类换成 4 行、列表只剩一条缝：页面里**有两个 `<style>` 块**，body 里那个把 `.chips` 重新声明成 `flex-wrap: wrap`，覆盖了头部的单行滚动规则。
3. 切到「已安装」仍残留排序/筛选/分页：`[hidden]` 是 UA 规则，**打不过作者样式里的 `display: flex`**——`node.hidden = true` 对 flex 容器无效。现在全局 `[hidden] { display: none !important }`，并按整块 `.market-only` 切换。
4. "页面加载成功但什么都没画"无法被察觉：脚本在首次绘制前抛错时，`did-finish-load` 照样触发、smoke 照样绿。现在页面通过 `market:note` 通道自报 `market ui rendered N cards of M`，smoke 把它列为必需标记。

### 为了让界面可被验证而加的工具

- `scripts/preview-market.mjs`：用**真实目录数据** + 打桩 `__DSH_MARKET__` 桥把同一份 `dist/market/index.html` 渲染到浏览器里，于是"好不好看"可以截图评审而不是靠想象（市场是 Electron 窗口，截图工具看不到它）。
- `src/market-ui.test.ts`：把上述四个 bug 变成静态守卫（只能有一个 `<style>`、`[hidden]` 兜底存在、`.catbar` 不得 wrap、脚本查的每个 id 必须存在于标记、市场控件必须按 `.market-only` 整块切换、页面必须自报渲染、CSP 保留且脚本不得出现 `fetch`/`innerHTML`）。
- `scripts/smoke-market.mjs` 自己清环境：在**应用内的会话**里运行 smoke 时，spawn 出去的 packaged exe 会继承 `ELECTRON_RUN_AS_NODE=1`，于是它被当成普通 node 跑、**1 秒内零输出退出**——现象和"构建坏了"一模一样（发版收尾时实测踩到，白查一轮）。现在两个 smoke 脚本（`smoke.mjs` / `smoke-market.mjs`）都在 spawn 前删掉它，并且"一行日志都没写就退出"立刻报错并点名这个变量，而不是干等满超时。
- 界面本身：设计令牌（OKLCH 颜色 / 间距 / 圆角 / 字号 / 时长）、头部三行内解决（标题+profile、标签页、工具栏）、分类栏单行横向滚动、列表占满剩余高度、卡片分层次（名称+分类+状态 → star/下载/作者 → 两行描述 → **能力标签，碰机器的能力用琥珀色警示**）、空结果与骨架屏、按钮/输入/chip 的 hover·active·focus-visible·disabled 态、`prefers-reduced-motion`。

### 证据（本批）

- 套件 **340 / 330 / 7**（当时 7 条为既有 blake2b 失败；这 7 条已不复现，当前实测见第四批证据），`tsc` 干净；页面内联脚本单独 `node --check` 通过。
- 打包态 smoke（`--install dsh-win-notify@0.1.0`）实测六标记全中，`shell.log` 证据链：
  `market window ready` → `market page loaded` → `market runtime ok pnpm 11.7.0` → `market install ok dsh-win-notify@0.1.0` → `market catalog ok 4765 entries, 40 on page` → **`market ui rendered 40 cards of 4765`**。
- 界面截图（侧边栏浏览器渲染同一页面）：市场视图与「已安装」视图各一张，确认分类栏、列表可视区与"已安装视图无市场控件"。

## 第三批：GitHub 源安装（既不在目录的 npm 映射、也不在 registry 的插件）

**为什么必须补这条路**：用户的原话是"我还需要安装一些 github 上的插件，可能既不在目录里，也不在 registry 中"。社区目录 4765 条里 **2347 条只做 GitHub 发布**（实测：`dsh-prompt-polish`、`dsh-quality-review`、`dsh-outswourcing-expert`…），npm 永远搜不到它们。

**三条实测事实撑起整个设计**（都是先验证再动手）：

1. **目录已经给出上游使用的 spec**：`dsh plugin --profile web add github:CAI-MH/dsh-quality-review`、`… add "https://github.com/<owner>/<repo>/releases/download/v0.2.3/<name>.tgz"`、`…/releases/latest/download/<name>.tgz` 三种。所以市场按目录原样安装，不猜 ref：目录给 tarball 就用 tarball，给 `github:` 就用 `github:`。
2. **装前可以准入**：`https://raw.githubusercontent.com/<owner>/<repo>/HEAD/package.json` 对公开仓库返回 200 且含 `name` 与 `dsh`——抽查 8 个"仅 GitHub"条目，**8/8 都声明了 `dsh.bundle.patch`**，所以准入门槛不需要为 GitHub 放宽。
3. **登记的必须是仓库声明的包名**：抽查里 `portable-dsh-multi-agent-plugin` → 真名 `portable-dsh-multi-agent`、`dsh-workspace-menu` → `@dsh-external/dsh-workspace-menu`、`dsh-prompt-polish` → `@benrong/dsh-prompt-polish`。harness 按 `dsh.profile.bundles` 里的名字加载，登记目录条目名等于装了一个永不加载的插件。

**顺序是安全性质，不是实现细节**：先读仓库 manifest 并准入，再启动 pnpm。不是插件就**一个字都不动 profile**（装完再卸载会在中间留下半登记状态，而半登记的 bundle 会让 harness 起不来）。

**安装脚本必须说清楚**：清单声明 `preinstall/install/postinstall/prepare` 时，界面写出"会在你机器上执行安装脚本（…）"，并把按钮换成"确认执行安装脚本并安装"，必须再点一次（不弹窗）。`prepublishOnly`/`prepack` **不列入**——它们只在发布/打包时运行，把它算进去就是一次假警报，而假警报会教会用户忽略警报（这是实现里踩到并改掉的）。

**放弃的方案**：①"让用户在命令行自己 `dsh plugin add github:…`"——零开发量，但把"找插件"和"装插件"又丢回给用户，且失败时没有分类原因；②"装完再验证是否声明 dsh，不是就卸载"——会在 profile 里留下中间状态，违反本项目"pnpm 失败/不是插件时绝不改 profile"的硬约束；③把 GitHub 仓库整体 clone 下来自己读——比一次 raw 请求重得多，而且判定所需信息只有 package.json。

**证据**：真实网络 + 真实随包 pnpm 的 gated E2E（`DSH_DESKTOP_MARKET_E2E=1`）——`github:CAI-MH/dsh-quality-review` 装成（11.4 s）、`dependencies` 以声明名记录、`dsh.profile.bundles` 同名登记、卸载后双双复原；非插件仓库（`jonschlinkert/is-odd`）被拒且 profile 未变。打包态 smoke 新增 `--github`：`market github install ok dsh-quality-review (github:CAI-MH/dsh-quality-review)`，以及目录原样 tarball spec 的 `market github install ok @benrong/dsh-prompt-polish (…tgz)`——两种 spec 形状都在打包后跑通。

## 第四批：冲突诊断的误报（真机 profile 上十几条黄条把真问题埋了）

**为什么改**：用户在真机上打开「已安装的插件」，看到一片警告，里面**没有一条是真问题**：

- profile 自己的 `pnpm-workspace.yaml` 被判成致命（error）「workspace 接管」——但 pnpm 11 正是把设置（`nodeLinker`、`onlyBuiltDependencies`）放在这个文件里，**profile 拥有它是正常的**；
- harness 给每个 profile 自播种的包（`@deepseek-ai/dsh-base`、`dsh-web-app`、experimental profiles）在 `node_modules` 里，被报成「残留」；
- 由**别的插件管理器**装的插件（profile 里带着 `.dsh-market` / `.plugin-manager` 的状态）同样被报成「残留」；
- 插件把补丁写成 YAML 列表（`- insert:`）时，**列表项被当成顶层挂点键**，于是一整族插件看起来都改了同一个挂点——一条吓人且错误的结论。

「诊断报错报多了比没有更糟」是第一批就定下的原则，所以这一批只做**收窄**，不加任何新检查。

**五条收窄**（全部在 `market-conflict.ts`）：

1. 不再只看「有没有 `pnpm-workspace.yaml`」，而是读它的**上下文**：`inProfile`（是否就在 profile 目录里）与 `packages`（它声明的成员）。profile 自己的、且只声明 `.`（或根本没声明 packages）＝**跳过**；profile 自己的但把别的目录拉进来＝warn；**祖先**目录里的＝error 原样保留——它真的会把 profile 的安装连 store 一起接管。
2. `isPlatformPackage` 命中的包一律不参与「残留」判定：harness 自播种的包必然出现在 `node_modules` 而不在 `dependencies` 里。
3. 已登记进 `dsh.profile.bundles` 的也不算残留——那是「本 profile 会加载它」的另一半证据。
4. `orphan-install` 从 warn 降为 **info**：本地事实只支持「没人声明它」，不支持「它是残留」；hint 里直接写明「如果是别的插件管理器装的，这属于正常」。
5. `readPatchKeys` 跳过以 `-` 开头的行：列表项不是挂点键。

**不引 YAML 解析器**：这里只需要顶层 `packages:` 下的 `- <glob>`，一个扫描器（遇到另一个顶层键就结束、剥掉引号）就够；读不出来就当「没声明成员」，也就是**不会**因为解析失败而误报。

**放弃的方案**：① 保持 warn、只在文案里加一句「可能是别的管理器装的」——最强理由是严重级别不变、信息最全；放弃是因为黄条的数量本身就是噪声源，用户看到的就是一片黄。② 直接删掉 `orphan-install`——最强理由是零误报；放弃是因为「确实没人声明」对排查半登记状态仍有用，降级保留比删掉划算。③ 引一个 YAML 依赖把文件解析准——最强理由是正确性；放弃是因为市场至今零新依赖，而这里要的只是一个列表。④ 只要 profile 里有这个文件就整块跳过——最强理由是彻底消除误报；放弃是因为**祖先**目录的 workspace 是真会把安装接管走（连 store 一起换），必须报。

**代价与收益**：正常 profile 安静下来（真机实测只剩 6 条 info、0 warn、0 error）；代价是「别的管理器装的插件」不再被升级为警告，用户得自己到市场重装一次才会登记进 `dsh.profile.bundles`——这一点写进了那条 hint 里。

**证据**：

- 新增 gated 用例 `market-conflict-profile.test.ts`（`DSH_DESKTOP_MARKET_PROFILE=<profile 目录>` 才跑，因为它读的是「只有跑过应用的机器上才有」的路径）：对真实 profile 断言「正常的东西不被报警」。
- 离线单测 +69 行（workspace 上下文、平台包、bundle 登记、补丁列表项各一条），并保留「该报的还是要报」的反向断言。
- 实测（2026-10-16）：默认 361 条 / 355 通过 / 0 失败 / 6 跳过；`DSH_DESKTOP_MARKET_E2E=1` 下 360 通过 / 0 失败 / 1 跳过；真实 profile 那条单跑通过（输出 6 条 info）；blake2b + minisign 8 条全过。

## 第五批：可添加市场源与持久缓存（2026-11-18）

**问题**：用户明确要的正是官方 Discover 已经具备的两件事——"自己添加市场"和"打开得快"。壳内市场当时只有一个写死的 5 MB 社区目录，每次打开/切换都重新下载并解析；没有源的概念，也没有可复用的磁盘缓存。

**决定**：

- **采用官方 index format 1**，而不是再发明一种源格式。这样官方市场里已有的 index 可以直接粘贴进来，用户不必为两个市场各维护一份清单；解析器在 `market-index-source.ts`，只接受 `format === 1`、`plugins` 数组，坏条目/坏版本跳过，单个源坏掉不会拖垮其他源。
- **源是用户显式添加的信任边界**：只接受 `http(s)`，拒绝 URL 里的用户名/密码与 fragment；添加时先下载并校验，校验失败不落盘——"保存一个拼错的地址"比"添加失败"更糟，因为它会显示成一个空市场。
- **每个源独立缓存**：源清单在 `<profile>/.market/sources.json`，解析结果在 `.market/market-cache/<sourceId>.json`；`browse()` 先内存、再磁盘、最后网络。缓存超过 10 分钟时先返回缓存并标记 `stale`，同时后台刷新；刷新失败继续用缓存并在界面明确写"刷新失败，显示的是缓存"。
- **内置社区目录保留且不可删除**：它是首次打开就能看到内容的兜底；自定义源可以添加/移除，移除只删源和缓存，不卸载插件。
- **安装仍走现有 `MarketService.#act`**：npm 源用 `name@version`；官方 Git 源使用发布者固定的 `git+<url>.git#<40-hex>&path:/<dir>`，不按分支猜。Git index 的安装按钮明确写"固定提交"。

**放弃的方案**：

- 直接内嵌官方 `dsh-plugin-market` bundle：它是成品、格式最标准，但市场必须能在 DSH 页面故障时独立打开（这是壳内市场存在的第一理由），把救援通道重新绑回 DSH 页面是设计倒置；而且它的 UI 与壳的窗口、安装链是两套。
- 继续只保留社区目录：零新代码，但无法满足用户添加源的需求，也无法解决 5 MB 全量拉取。
- 不落盘、只保留 10 分钟内存缓存：最简单，但用户每次重开窗口仍要等整份目录；官方自己的体验也证明磁盘缓存 + 后台刷新是正确方向。
- 把所有源合并成一个大列表：实现简单，但源之间无法独立失效/刷新，一个源超时会拖慢所有源；独立源 + 独立缓存是"添加一个坏源不影响其他源"的前提。

**代价**：

- 磁盘缓存会短暂展示过期目录；界面用 `stale` / "刷新失败"明确标注，不让用户以为它刚刚更新过。
- 自定义 index 的 Git 条目依赖发布者提供的 commit；本市场不重新解析分支，也不为 Git index 额外做 GitHub manifest 准入（原有 GitHub 安装路径仍保留自己的准入）。这是信任用户显式添加的源的边界，不是隐藏行为。

**证据**：

- `market-index-source.test.ts`：npm/git 索引、稳定版选择、相对 icon、坏版本跳过、非法 format/plugins 抛错。
- `market-sources.test.ts`：URL 规范化/指纹、内置源不可写掉、坏文件回退、失效 selected 回 community。
- `market-service.test.ts`：自定义源先校验后保存、缓存命中不重复 fetch、remove 删缓存、坏索引不保存、刷新失败用缓存。
- `market-ui.test.ts`：新增源控件后"脚本查找的每个 id 都存在"仍通过。
- `npm run typecheck`、4 个市场测试文件 28/28、全量 `npm test` 672/664 通过/8 跳过、`npm run build` 通过；真实窗口验证（添加源、切换、安装 Git 源）待打包后补。

## 第六批：默认无源，GitHub 安装收进弹窗（2026-11-18）

**改变**：用户看到第五批的界面后明确说「现在不需要内置市场源，然后直接从 github 安装的功能不要一直显示，可以做成某个按钮或弹窗点开来」。所以第五批「内置社区目录保留且不可删除」的决定被本条取代。

**决定**：

- **默认无源，不预置社区目录**：`emptyStoredSources()` 的 `selected` 为空；市场无源时显示「还没有添加市场源。」和「添加市场源…」，不自动请求 `awesome-dsh-plugin.com/plugins.json`。这样窗口打开就是本地缓存/空状态，不再被一份 5 MB 固定目录拖慢；用户显式添加的官方 format 1 index 才是唯一来源。
- **移除源不再有社区特判**：`removeSource` 删 custom + 缓存，选中项回退到第一个剩余源，没有就空；`browse` 无源直接报「还没有添加市场源」，不再 fallback 到 registry。
- **GitHub 安装改为弹窗**：常驻 `#githubRow` 删除，工具栏「从 GitHub 安装…」打开 `<dialog id="github-dialog">`；检查、脚本确认、错误/成功提示都留在弹窗内。卡片里的「从 GitHub 安装」仍直接调用同一 `githubAction`，不改变安装准入链。
- **默认空状态的代价**：第一次打开没有可浏览内容，用户必须知道/拿到一个 index URL；这是用「默认不替用户选源」换启动速度和源边界清晰，空状态已给出添加按钮与说明。

**证据**：

- `market-sources.test.ts`：无内置源、fresh selected 为空、custom 持久化、失效 selected 回第一个 custom 或空。
- `market-service.test.ts`：added.items 长度 1、remove 后 0/空、坏源不保存、无源 browse 明确失败。
- `market-ui.test.ts`：无内置源、无 `githubRow`、`github-dialog`/`github-open`/`showNoSources` 断言。
- 真实窗口（源码 dev 壳）：无源空状态、GitHub 弹窗、临时 `format:1` 源添加→卡片渲染→移除→回空状态均实测；`npm test` 675/667 通过/8 跳过，`typecheck`、`build` 通过。

## 第七批：同时接受富社区目录（2026-11-24）

**问题**：用户对比 `dsh-market` 后发现它按 Star/下载排序，而壳内市场添加自己的源后这些值全是 0。根因不是排序实现，而是数据源：壳市场只认官方 format 1 index，用户添加的 `dsh-plugin-catalog/index.json` 只有版本信息；`dsh-market` 默认拉 `https://awesome-dsh-plugin.com/plugins.json`，条目里已经预计算了 `stars`、`downloads`、`githubReleaseDownloads`。

**决定**：`parseMarketCatalog()` 按文档形状分流——`format === 1` 仍走官方 index 解析器；没有 `format` 且 `plugins` 是数组时走原有富目录 `parseCatalog`。两种源共用同一份源模型/缓存/排序；不合并两个源、也不在运行时逐仓库请求 GitHub。富目录的 `downloads` 为空时回退 `githubReleaseDownloads`，因为市场卡片只有一个「下载」数字，否则所有 GitHub-only 条目都会显示 0。

**放弃的方案**：① 只给用户一个「去用 dsh-market」的答复——最强理由是零代码；放弃是因为我们已经有源机制，缺的只是解析分支。② 把富目录转成 format 1 再喂旧解析器——会丢掉 `stars`/`downloads`，正是用户要的字段。③ 在壳里逐条请求 GitHub API 补齐 Star——6554/12960 条会触发限流且打开极慢；富目录已经预计算，没有理由重算。

**证据**：`market-index-source.test.ts` 的 rich catalog 用例断言 stars=42、`downloads` 回退 GitHub release 下载数 5678；`market-service.test.ts` 断言无 `format` 的富目录可添加、`browse` 按 stars 排序、源标题为 `awesome-dsh-plugin`。市场测试 30/30，全量 688/680/8/0，`typecheck`、`build` 通过。

## 第八批：逐插件检查更新与市场导航重排（2026-11-24）

**问题**：用户打开「已安装」时，旧实现用一个 `api.updates()` 并行检查全部插件；等待期间把所有卡片先填成 `source: 'other'`、`reason: '正在检查版本'`，于是每张卡都显示「无法比较」。用户要求每个插件能独立检查，并指出左侧市场源栏太宽、两个 tab 的胶囊样式也不合适。

**决定**：

- **每张卡独立检查**：`MarketService.checkUpdate(name)` 只比较一个插件，`checkUpdates` 复用它；新增 `market:check-update` IPC/preload。打开已安装页先渲染「未检查」的本地事实，随后在后台只检查尚未检查的卡；每张卡独立完成、独立显示结果。顶部「检查全部」可强制复查，逐项并发且每项完成即更新自己的卡。
- **状态诚实**：`checking` / `checked` / `reason` 分开；检查中显示「检查中…」，成功后「已最新 / 有新版」，registry 错误显示「检查失败」，link/git 等不可比较项显示「无法比较」。不再用「正在检查」伪装成不可比较。
- **布局**：市场左栏 286 → 236px（窄屏 208px）；tabs 从悬浮胶囊改为整行下划线式，去掉 47px 偏移和 `fit-content`，active 用 accent 下划线；已安装视图仍隐藏 rail，tab 从 26px 起。
- **放弃的方案**：① 保留全量检查但只把文案改成「检查中」——最强理由是最小改动；放弃是因为一个慢 registry 仍会拖住所有卡，用户无法只重试失败项。② 让每张卡自己直接访问 registry——页面 CSP 禁止网络，且凭据/超时只能留在主进程，违反现有桥边界。

**证据**：`market-service.test.ts` 新增单插件检查与未知名字；`market-ui.test.ts` 断言 `checkOne`、`api.checkUpdate`、初始 `checked:false`、`#check` 文案「检查全部」且不再 `await api.updates()`。真实窗口：已安装页 6 张卡初始均「未检查」，点第一张后先「检查中…」再「已最新」；左栏 236px、tabs 整行下划线。全量 `npm test` 690/682/8/0，`typecheck`、`build` 通过。


## 第九批：安装动作结束即释放进度，已安装页默认后台检查（2026-11-24）

**问题**：用户从 GitHub 安装插件成功后，进度条一直不消失，随后想更新别的插件也被 `busy` 挡住；打开「已安装」页又不会自动检查新版本。

**根因**：`githubAction()` 在 `api.installGithub()` 返回后先 `refreshInstalled()`，再 `await loadCatalog(catalog.page)`，而 `endProgress()` 只在 `finally`。这条 5 MB 目录重载把「安装已完成」和「UI 解锁」拖在一起；目录请求慢或挂起时，进度条和 `busy` 一起卡住。`refreshInstalledView()` 只初始化 `checked:false`，从未自动调用检查。

**决定**：

- `githubAction()` 在 `installGithub` 返回后立即 `endProgress()`；GitHub 安装成功不再重载整份目录，只用刚取回的 installed 状态本地重绘。已安装视图走 `refreshInstalledView()`，目录视图走 `renderCatalog()`。
- `refreshInstalledView()` 先渲染「未检查」，再 `void checkAllUpdates(true)` 后台逐卡检查；`checkAllUpdates(onlyUnchecked=false)` 支持只查未检查项，且已安装为空时不会递归刷新。
- 保留手动「检查全部」做强制复查；失败项仍可单卡重试。

**放弃的方案**：① 在 `githubAction` 的 `finally` 里无条件 `endProgress()` 再等待目录——进度条会消失，但 `busy` 仍锁住，用户还是不能更新别的插件；② 把目录重载改成超时——只是把卡住时间变短，没消除不必要的网络请求。

**证据**：`market-ui.test.ts` 新增「GitHub install ends progress before refreshing and never reloads the catalog」与「opening installed runs the unchecked checks in the background」；全量 `npm test` 692/684/8/0，`typecheck`、`build` 通过。真实 dev 窗口打开已安装页，7 张卡从「未检查」自动变为「已最新/有新版/无法比较」，无需点击。

## 第十批：市场源栏可折叠，所有源完整列出（2026-11-26）

**问题**：用户先说「这个优化一下左侧可折叠」，又说「然后市场源完整显示所有的，选中就使用哪个」。旧左栏把全部源放进一个 `select#source-select`，任何时刻只看得到当前目录，其他源必须展开下拉才知道；左栏固定 236px，不可收起，窄窗口下白占宽度。

**决定**：

- 源列表改成 `role="listbox"` 的 `#source-list`，每个源一个 `button.source-item`：标题一行、域名一行，完整 URL 放在 `title`，当前项用 `aria-selected="true"` 高亮。点选调用 `selectSource(id)`：设置 `sources.selected`，清空 `catalogCategory`/`catalog.entries`/`catalog.total`，再 `void loadCatalog(0)` 重载目录；不再需要 `select` 的 change 事件。
- 左栏加 `#rail-toggle`（`aria-expanded` / `aria-controls="rail-body"`）。折叠时 `body[data-rail="collapsed"] .app` 第一列从 236px 收到 54px，`.rail-body` 隐藏，只留展开按钮和竖排「市场源」标签；状态写入 `localStorage['dsh-market-rail-collapsed']`，下次打开窗口沿用。
- 源为空时保留 `p.source-empty`，`#source-count` 显示「N 个」；没有选中项但已有源时，自动使用第一个源，避免窗口打开后明明有源却显示空目录。
- 界面仍不内置任何源；CSP 与只用 `textContent`/`createElement` 的渲染约定不变。

**放弃的方案**：

- **保留 select，额外做一个「全部源」弹层** — 最强理由是最小改动；但源列表仍不是常驻信息，用户必须多点一次才能看到有哪些源，而且与左栏空间问题无关，放弃。
- **折叠时把左栏收到 0，工具栏放一个浮动按钮** — 能给目录最多宽度；但按钮浮在内容上、没有稳定的栏位，展开入口和当前源状态都更弱，放弃。
- **折叠成只显示源首字母的图标列** — 视觉上最省空间；但源标题普遍很长且可能重名，只有首字母无法辨认，仍要靠 tooltip，放弃。
- **按窗口宽度自动折叠** — 不用用户操作；但用户明确要的是可控的折叠，自动规则会和手动选择打架，且窗口宽度变化时状态不可预测，放弃。

**Consequences**：

- **收益**：所有源一眼可见，点一下即切换；折叠后目录多出 182px 宽度；折叠状态跨窗口打开保留。
- **代价**：源很多时左栏本身要滚动；列表项是原生 button，键盘可以 Tab/Enter 操作，但没有实现 listbox 的方向键漫游。
- **行为变化**：已有源但 `selected` 为空时现在会自动选第一个源并加载，旧实现会显示「还没有市场源」；这与「选中就使用哪个」一致，但属于可观察变化。
- **不影响**：源的增删、缓存、目录解析、安装/卸载、CSP 与 preload 桥契约。

**证据**：

- `market-ui.test.ts` 新增三条静态守卫：左栏有 `rail-toggle`/`rail-body` 且没有 `source-select`/`source-status`；折叠 CSS 把第一列设为 54px 并隐藏 `rail-body`；每个源生成 `button[role=option]`，点击调 `selectSource`，且折叠键写入 `localStorage`。
- 全量 `npm test`：695 条 / 687 通过 / 8 跳过 / 0 失败；`npm run typecheck`、`npm run build` 通过。未启动真实桌面窗口，手工验收需重启 DSH Desktop 后检查折叠/展开、切换另一个源会重载目录。
