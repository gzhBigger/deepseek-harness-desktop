#!/usr/bin/env node
/**
 * Render the market page outside the app, so its layout can be looked at.
 *
 * Why this exists: the market window is an Electron window, which means neither a screenshot tool nor
 * the sidebar browser can see it — and "the layout is ugly" is not something unit tests can answer.
 * This builds a copy of the page with a **stub** `__DSH_MARKET__` bridge returning realistic fixture
 * data (taken from the real community catalog when a copy is around), so the exact same HTML/CSS/JS can
 * be opened in a browser and reviewed, or screenshotted.
 *
 * It is a development tool: nothing here ships, and it never touches the user's profile.
 *
 * Usage: node scripts/preview-market.mjs [--out <file>] [--entries <n>] [--page-size <n>]
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
// 预览用的 README 节点直接由**真实渲染器**生成（Node 24 直接跑 .ts），截图才能反映线上行为。
import { renderMarkdown } from '../src/market-readme.ts'

import { deflateSync } from 'node:zlib'

/** Tiny pure-Node PNG generator for realistic preview badges & screenshot fixtures. */
function makePngDataUrl(width, height, fill) {
  const raw = Buffer.alloc(height * (1 + width * 4))
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 4)
    raw[row] = 0
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a = 255] = fill(x, y, width, height)
      const offset = row + 1 + x * 4
      raw[offset] = r; raw[offset + 1] = g; raw[offset + 2] = b; raw[offset + 3] = a
    }
  }
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length, 0)
    head.write(type, 4, 4, 'ascii')
    const body = Buffer.concat([head.subarray(4), data])
    let crc = 0xffffffff
    for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
    const tail = Buffer.alloc(4)
    tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0)
    return Buffer.concat([head, data, tail])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 6
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
  return 'data:image/png;base64,' + png.toString('base64')
}

const BADGE_A = makePngDataUrl(96, 20, x => x < 42 ? [44, 46, 52] : [65, 118, 230])
const BADGE_B = makePngDataUrl(96, 20, x => x < 48 ? [44, 46, 52] : [34, 197, 94])
const PREVIEW_SHOT = makePngDataUrl(520, 180, (x, y) => {
  if (x < 140 && x > 14 && y > 14 && y < 166) return [36, 40, 50]
  if (x >= 154 && x < 506 && y > 14 && y < 60) return [42, 48, 62]
  if (x >= 154 && x < 324 && y > 72 && y < 166) return [40, 54, 82]
  if (x >= 336 && x < 506 && y > 72 && y < 166) return [34, 62, 54]
  return [26, 28, 34]
})

const README_SAMPLE = `
<!-- preview banner -->
<p align="center">
  <img src="${BADGE_A}" alt="npm version">
  <img src="${BADGE_B}" alt="MIT license">
</p>

# DSH Cost Meter 用量与花费面板

实时统计每一次对话的 **Token 消耗**、**缓存命中率** 与 **预估费用**，配置保存在 \`dsh.config.yml\` 中。按 <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>M</kbd> 快速呼出。

> [!TIP]
> 在桌面壳插件市场点击「安装」后，重启 DSH Desktop 即可在右上角看到实时用量芯片。

## 快速开始

\`\`\`bash
# 如需在 CLI 中手动校验配置
dsh doctor --verbose
\`\`\`

\`\`\`yaml
# dsh.config.yml
costMeter:
  currency: CNY
  budgetAlert: 50
  showCacheSavings: true
\`\`\`

## 功能特性

- [x] 按会话与模型维度统计 Prompt Cache 命中率
- [x] 支持自定义汇率与每日预算上限提醒
- [ ] 导出月度 CSV / Markdown 账单报表

> [!WARNING]
> 本插件会读取本地会话记录目录（\`fs-read\`），但绝不上传任何对话正文到第三方服务器。

## 配置项参考

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :---: | :---: | :--- |
| \`currency\` | \`"CNY" \\| "USD"\` | \`"CNY"\` | 显示币种 |
| \`budgetAlert\` | \`number\` | \`0\` | 超出预算后高亮提醒 |
| \`refreshMs\` | \`number\` | \`3000\` | 面板刷新间隔（毫秒） |

<details open>
<summary>高级排查与常见问题</summary>

| 现象 | 处理方式 |
| --- | --- |
| 统计延迟 | 确认后台服务处于活跃状态 |
| 价格偏差 | 在设置里更新自定义单价表 |

</details>

## 界面预览

<figure>
  <img src="${PREVIEW_SHOT}" alt="实时用量统计面板截图" width="560">
  <figcaption>图 1：DSH Cost Meter 侧边栏面板与缓存命中率视图</figcaption>
</figure>
`
const README_NODES = renderMarkdown(README_SAMPLE)

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}

const pagePath = [join(root, 'dist', 'market', 'index.html'), join(root, 'src', 'market-ui', 'index.html')].find(candidate => existsSync(candidate))
if (pagePath === undefined) {
  process.stderr.write('preview-market: 找不到市场页面（先运行 node build.mjs）\n')
  process.exit(1)
}

const catalogPath = [
  join(root, '..', '.tmp-dshmarket', 'plugins.json'),
  join(tmpdir(), 'dshmarket-plugins.json'),
].find(candidate => existsSync(candidate))

/** Fallback fixture, so the preview still works without a catalog copy on disk. */
const fallback = {
  categories: {
    'ui-experience': { en: 'UI & Experience', zh: '界面与体验' },
    'agents-workflows': { en: 'Agent Workflows', zh: 'Agent 工作流' },
    'developer-tools': { en: 'Developer Tools', zh: '开发者工具' },
    'integrations-sharing': { en: 'Integrations', zh: '集成与分享' },
    'knowledge-research': { en: 'Knowledge', zh: '知识与研究' },
    'web-browser': { en: 'Web & Browser', zh: '网页与浏览器' },
  },
  plugins: [
    { name: 'dsh-cost-meter', owner: 'Han-1413141', category: 'ui-experience', npm: 'dsh-cost-meter', version: '1.8.26', stars: 1420, downloads: 12800, capabilities: ['fs-read'], description: { zh: '实时统计每次对话的 Token 用量、Prompt Cache 命中率与预估花费。', en: 'Usage and cost meter.' } },
    { name: 'Better Sidebar 侧边工作区', owner: 'omdsh-dev', category: 'ui-experience', npm: 'dsh-better-sidebar', version: '0.33.0', stars: 5400, downloads: 46200, capabilities: ['fs-read', 'fs-write'], description: { zh: '开放的侧边栏底座，支持第三方扩展注册页面，内置文件预览编辑、终端、Git 与子代理面板。' } },
    { name: 'dsh-agent-teams', owner: 'NanmiCoder', category: 'agents-workflows', npm: 'dsh-agent-teams', version: '2.1.4', stars: 2890, downloads: 19300, capabilities: ['subagent', 'llm'], description: { zh: '多智能体协作编排面板，支持任务拆解、角色分工与进度追踪。' } },
    { name: 'dsh-plugin-kit', owner: 'dsh-contrib', category: 'developer-tools', npm: 'dsh-plugin-kit', version: '0.4.2', stars: 318, downloads: 4120, capabilities: ['fs-read'], description: { zh: '面向 DSH 插件开发者的脚手架、热重载调试工具与类型检查套件。' } },
    { name: 'dsh-im', owner: 'xmanrui', category: 'integrations-sharing', npm: 'dsh-im', version: '1.3.0', stars: 1950, downloads: 8900, capabilities: ['net', 'secrets'], description: { zh: '将飞书、钉钉、企业微信与 Telegram 接入 DeepSeek Harness 的双向聊天机器人桥接。' } },
    { name: 'dsh-win-notify', owner: 'example', category: 'developer-tools', version: '0.1.0', stars: 87, downloads: 490, capabilities: ['exec'], description: { zh: '长任务完成或等待审批时发送 Windows 原生桌面通知。' } },
    { name: 'dsh-mnemon', owner: 'omdsh-dev', category: 'knowledge-research', npm: 'dsh-mnemon', version: '0.9.5', stars: 1120, downloads: 7340, capabilities: ['fs-read', 'fs-write'], description: { zh: '可组合的长期记忆系统，自动提炼项目约定与跨会话上下文。' } },
    { name: 'modsearch', owner: 'liustack', category: 'web-browser', npm: 'modsearch', version: '1.5.2', stars: 1640, downloads: 15200, capabilities: ['net'], description: { zh: '聚合多引擎联网检索与网页正文抓取，为 Agent 提供高信噪比实时资料。' } },
  ],
}

const catalog = catalogPath === undefined ? fallback : JSON.parse(readFileSync(catalogPath, 'utf8'))
const rawEntries = Array.isArray(catalog.plugins) ? catalog.plugins : []
const vocabulary = catalog.categories !== null && typeof catalog.categories === 'object' && !Array.isArray(catalog.categories) ? catalog.categories : {}

const wanted = Number(arg('--entries', '160'))
const counts = new Map()
for (const entry of rawEntries) {
  const key = typeof entry.category === 'string' ? entry.category : ''
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

// Realistic fixture: round-robin across the busiest categories, keeping whole entries (including the
// ones with no npm mapping, which is a state the UI has to render honestly).
const ordered = [...counts.entries()].sort((left, right) => right[1] - left[1]).map(([id]) => id)
const byCategory = new Map(ordered.map(id => [id, rawEntries.filter(entry => (entry.category ?? '') === id)]))
const entries = []
const cursors = new Map(ordered.map(id => [id, 0]))
while (entries.length < wanted) {
  let added = false
  for (const id of ordered) {
    const bucket = byCategory.get(id) ?? []
    const cursor = cursors.get(id) ?? 0
    if (cursor >= bucket.length) continue
    entries.push(bucket[cursor])
    cursors.set(id, cursor + 1)
    added = true
    if (entries.length >= wanted) break
  }
  if (!added) break
}

const categoryList = ordered
  .filter(id => id !== '')
  .map(id => {
    const label = vocabulary[id]
    return {
      id,
      ...(label !== null && typeof label === 'object'
        ? { ...(typeof label.en === 'string' ? { en: label.en } : {}), ...(typeof label.zh === 'string' ? { zh: label.zh } : {}) }
        : {}),
    }
  })
const categoryCounts = Object.fromEntries(counts)

const page = readFileSync(pagePath, 'utf8')
const fixture = JSON.stringify({ entries, categoryList, categoryCounts, total: entries.length })
  // A `</script>` inside a JSON string would end the block; escape every `<` for safety.
  .replace(/</gu, '\\u003c')

const stub = `  <script>
    // Preview harness only (scripts/preview-market.mjs): a stub bridge with fixture data, so the real
    // page can be rendered and reviewed in a browser. Nothing here exists in the app.
    window.addEventListener('error', event => {
      const line = document.getElementById('activity')
      if (line !== null) line.textContent = 'JS 错误：' + String(event.message)
    })
    window.addEventListener('unhandledrejection', event => {
      const line = document.getElementById('activity')
      if (line !== null) line.textContent = 'JS 拒绝：' + String(event.reason && event.reason.message ? event.reason.message : event.reason)
    })
    let previewProgress = null
    const FIXTURE = JSON.parse(${JSON.stringify(fixture)})
    const sorted = (list, sort) => {
      const copy = [...list]
      if (sort === 'name') return copy.sort((a, b) => a.name.localeCompare(b.name))
      if (sort === 'added') return copy.sort((a, b) => String(b.added ?? '').localeCompare(String(a.added ?? '')))
      if (sort === 'downloads') return copy.sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0))
      return copy.sort((a, b) => (b.stars ?? 0) - (a.stars ?? 0))
    }
    if (window.location.hash.includes('light')) {
      document.documentElement.dataset.theme = 'light'
    } else if (window.location.hash.includes('dark')) {
      document.documentElement.dataset.theme = 'dark'
    }
    const emptySources = window.location.hash.includes('empty')
    // 停用在预览里要真的可点：页面成功后会重读 installed()，所以状态放在桩里而不是写死。
    const pausedPreview = new Set(['@changfenhuang/dsh-genui'])
    const installedEntry = (name, spec, version) => ({
      name, spec, version,
      enabled: !pausedPreview.has(name),
      disabled: pausedPreview.has(name),
    })
    window.__DSH_MARKET__ = {
      sources: async () => emptySources
        ? { items: [], selected: '' }
        : {
            items: [
              { id: 'dsh-market-pro', title: 'DSH Market Pro', url: 'https://dsh-market-pro.com/index.json' },
              { id: 'team-internal', title: '团队内部插件索引', url: 'https://plugins.internal.example/plugins.json' },
            ],
            selected: 'dsh-market-pro',
          },
      addSource: async () => ({ ok: true, selected: 'dsh-market-pro' }),
      removeSource: async () => ({ ok: true }),
      browse: async request => {
        const query = String(request?.query ?? '').trim().toLowerCase()
        const category = String(request?.category ?? '')
        const pageSize = Number(request?.pageSize ?? 40)
        const page = Number(request?.page ?? 0)
        let list = FIXTURE.entries.filter(entry => category === '' || entry.category === category)
        if (query !== '') {
          list = list.filter(entry => JSON.stringify(entry).toLowerCase().includes(query))
        }
        list = sorted(list, request?.sort ?? 'stars')
        return {
          categories: FIXTURE.categoryList,
          categoryCounts: FIXTURE.categoryCounts,
          updated: new Date().toISOString(),
          total: list.length,
          page,
          pageSize,
          entries: list.slice(page * pageSize, page * pageSize + pageSize),
          installed: ['dsh-plugin-kit'],
        }
      },
      installed: async () => ({ items: [
        installedEntry('dsh-plugin-kit', 'link:D:/workspace/research/deepseek-harness-plugins/dsh-plugin-kit', '0.4.2'),
        installedEntry('@changfenhuang/dsh-genui', 'github:omdsh-dev/dsh-genui', '0.9.1'),
      ] }),
      setEnabled: async (name, enabled) => {
        if (enabled) pausedPreview.delete(name)
        else pausedPreview.add(name)
        return { ok: true, name, enabled }
      },
      // README 预览的示例：节点树形状与主进程一致，对话框、图片与排版都能直接看到。
      readme: async request => ({
        ok: true,
        source: 'github',
        url: 'https://raw.githubusercontent.com/example/' + String(request && request.name ? request.name : 'plugin') + '/HEAD/README.md',
        images: 1,
        bytes: 2048,
        truncated: false,
        // 真实渲染器的输出：HTML 块（居中、徽章、details、figure）都在里面。
        nodes: ${JSON.stringify(README_NODES)},
      }),
      profileDir: async () => 'C:\\\\Users\\\\gzh33\\\\.dsh\\\\profiles\\\\dsh-desktop',
      search: async () => ({ ok: true, packages: [], skipped: [], page: { from: 0, size: 20, hasMore: false, scanned: 0 } }),
      // 进度条需要一个"会慢慢跑"的 act 才能看出来：真机上 pnpm 的每一行由主进程翻译后推来，
      // 预览里就用同样的形状定时喂几帧，截图才有东西可看。
      onProgress: listener => {
        previewProgress = listener
        return () => { previewProgress = null }
      },
      act: async (action, name) => {
        const ticks = [
          { phase: 'starting', detail: '正在准备 pnpm' },
          { phase: 'resolve', detail: '共 12 个包' },
          { phase: 'download', detail: '已解析 12 · 复用 9 · 下载 3 · 已链接 0' },
          { phase: 'link', detail: '已解析 12 · 复用 9 · 下载 3 · 已链接 3' },
          { phase: 'done', detail: '完成，用时 1.2 秒' },
        ]
        for (const [index, tick] of ticks.entries()) {
          if (previewProgress !== null) previewProgress({ action, name, ...tick, elapsedMs: index * 400 })
          await new Promise(resolve => setTimeout(resolve, 400))
        }
        return { ok: true, action, name, spec: name, code: 0, output: '', bundleRegistered: true }
      },
      updates: async () => ([
        { name: 'dsh-cost-meter', current: '1.8.26', latest: '1.9.0', hasUpdate: true, source: 'registry' },
        { name: '@changfenhuang/dsh-genui', current: 'github:omdsh-dev/dsh-genui', hasUpdate: false, source: 'other', reason: '不是 registry 版本，无法比较' },
      ]),
      checkUpdate: async name => {
        if (name === 'dsh-plugin-kit') return { name, current: '0.4.2', latest: '0.5.0', hasUpdate: true, source: 'registry' }
        return { name, current: '0.9.1', hasUpdate: false, source: 'agent-plugin', latest: '0.9.1' }
      },
      log: async () => ({ entries: [
        { at: '2026-10-16T01:22:58.865Z', action: 'install', name: 'dsh-cost-meter', spec: 'dsh-cost-meter@1.8.26', ok: true, code: 0, ms: 1573 },
        { at: '2026-10-16T01:25:11.004Z', action: 'install', name: 'dsh-nope', spec: 'dsh-nope@9.9.9', ok: false, code: 1, kind: 'not-found', message: 'registry 上没有这个包', output: 'ERR_PNPM_FETCH_404  Not found' },
      ], path: 'C:\\\\Users\\\\gzh33\\\\AppData\\\\Roaming\\\\ai.deepseek.dsh-desktop\\\\market.log' }),
      diagnose: async () => ([
        { severity: 'error', code: 'missing-install', subject: 'dsh-absent', message: '声明了依赖 dsh-absent（1.0.0），但 node_modules 里没有它', hint: '在市场里重新安装这个插件' },
        { severity: 'warn', code: 'not-registered', subject: 'dsh-half', message: 'dsh-half 已安装，但没有登记进 dsh.profile.bundles，这个 profile 不会加载它', hint: '在市场里重装一次' },
      ]),
      copyDiagnostics: async () => ({ ok: true }),
      // The GitHub stubs declare an install script on purpose: the two-step warning is the part of
      // that flow worth looking at, and a stub that returns no scripts would never show it.
      inspectGithub: async input => ({ ok: true, name: 'preview-plugin', version: '1.0.0', spec: input, scripts: ['prepare', 'postinstall'] }),
      installGithub: async input => ({ ok: true, action: 'install', name: 'preview-plugin', spec: input, code: 0, output: 'preview', bundleRegistered: true }),
      close: async () => true,
      onView: () => () => {},
    }

    // 截图辅助：URL 带 #readme 时自动打开第一条 README，headless 截图才有对话框可看；带 scroll 时滚到下半部分。
    window.addEventListener('load', () => {
      if (!window.location.hash.includes('readme')) return
      const open = () => {
        const button = [...document.querySelectorAll('button')].find(node => /README/u.test(node.textContent || ''))
        if (button) {
          button.click()
          if (window.location.hash.includes('scroll')) {
            setTimeout(() => {
              const scroller = document.getElementById('readme-scroll')
              if (scroller) scroller.scrollTop = 480
            }, 150)
          }
          return true
        }
        return false
      }
      if (!open()) setTimeout(open, 300)
    })
  </script>
`

// Inject before the page's own script so `window.__DSH_MARKET__` exists when the page reads it.
const headMarker = page.indexOf('</head>')
const themeOverride = headMarker < 0 ? '' : `  <script>
    if (window.location.hash.includes('light')) document.documentElement.dataset.theme = 'light'
    else if (window.location.hash.includes('dark')) document.documentElement.dataset.theme = 'dark'
  </script>\n`
const pageWithTheme = headMarker < 0 ? page : `${page.slice(0, headMarker)}${themeOverride}${page.slice(headMarker)}`
const marker = pageWithTheme.lastIndexOf('  <script>')
if (marker < 0) {
  process.stderr.write('preview-market: 页面里找不到脚本块\n')
  process.exit(1)
}
const preview = `${pageWithTheme.slice(0, marker)}${stub}${pageWithTheme.slice(marker)}`

const out = resolve(arg('--out', join(tmpdir(), 'dsh-market-preview', 'index.html')))
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, preview, 'utf8')

process.stdout.write(`${JSON.stringify({
  ok: true,
  page: out,
  source: pagePath,
  catalog: catalogPath ?? '(内置小样本)',
  entries: entries.length,
  categories: categoryList.length,
  installedView: `file:///${out.replace(/\\/gu, '/')}#installed`,
}, null, 2)}\n`)
