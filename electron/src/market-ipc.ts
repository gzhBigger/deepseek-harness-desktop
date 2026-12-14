/**
 * The market window's IPC contract.
 *
 * The channel names live here rather than in `constants.ts` because exactly two modules speak them —
 * this window and the preload — and keeping them together makes it obvious that adding a channel
 * means touching both sides. The shapes below are what crosses the bridge; the window treats every
 * field as untrusted and the main process validates the sender before answering.
 */

import type { MarketFailure } from './market-install.ts'

/** Renderer → main: one market operation. */
export const MARKET_IPC = {
  /** Search the catalog. */
  search: 'market:search',
  /** List what the profile declares. */
  installed: 'market:installed',
  /** Install / update / uninstall. */
  act: 'market:act',
  /** Pause or resume one installed plugin without uninstalling it. */
  setEnabled: 'market:set-enabled',
  /** Compare installed plugins against the registry. */
  updates: 'market:updates',
  /** Compare one installed plugin against the registry (the per-card check). */
  checkUpdate: 'market:check-update',
  /** The tail of the action log, plus where the file lives. */
  log: 'market:log',
  /** Contradictions this profile can be proven to have. */
  diagnose: 'market:diagnose',
  /** Browse the selected catalog source (category, sort, local search). */
  browse: 'market:browse',
  /** List configured catalog sources and the selected one. */
  sources: 'market:sources',
  /** Validate and add one official-format index. */
  addSource: 'market:add-source',
  /** Remove one user-added source. */
  removeSource: 'market:remove-source',
  /** Install one exact pnpm spec (Git index entries carry a commit and optional path). */
  installSpec: 'market:install-spec',
  /** Read one plugin's README for the preview dialog (fetched and parsed in the main process). */
  readme: 'market:readme',
  /** Read a GitHub repository's manifest without installing anything (the window warns first). */
  githubInspect: 'market:github-inspect',
  /** Install a plugin straight from a GitHub repository or a release tarball. */
  githubInstall: 'market:github-install',
  /**
   * Renderer → main: one line describing what the page actually rendered.
   *
   * The page can load successfully and still show nothing — a script that throws before its first
   * paint is invisible from the outside, which is how "the market opens empty" stayed hidden. This
   * channel turns that into a line in `shell.log` the packaged smoke can require.
   */
  note: 'market:note',
  /** Main → renderer: switch the visible view (the 插件 menu opens the installed one). */
  view: 'market:view',
  /**
   * Main → renderer: one progress tick while an action runs.
   *
   * pnpm 的一次安装要 2 秒到几分钟，而结果只有一个 `ok`。这个通道把「现在在解析/下载/链接」和
   * 已经跑了多久推给窗口，否则用户在安装期间看到的是一动不动的列表。
   */
  progress: 'market:progress',
  /** The profile directory the actions run against (shown in the header). */
  profileDir: 'market:profile-dir',
  /** Put diagnostic text on the clipboard (the "复制诊断信息" button). */
  copyDiagnostics: 'market:copy-diagnostics',
  /** Close the window. */
  close: 'market:close',
} as const

/**
 * Which view the window shows.
 *
 * Both live in one window: they answer the same question about the same profile, and a second window
 * would only add another thing for the user to find.
 */
export type MarketView = 'market' | 'installed'

/** One installed plugin, as the installed view sees it. */
export interface MarketUpdateStatusResponse {
  readonly name: string
  /** What the profile declares. */
  readonly current: string
  /** Latest version the registry reports, when it could be determined. */
  readonly latest?: string
  readonly hasUpdate: boolean
  /** `registry` and `agent-plugin` can be compared; anything else (link/file/git) cannot. */
  readonly source: 'registry' | 'agent-plugin' | 'other'
  readonly reason?: string
}

/** One proven contradiction, as the window shows it. */
export interface MarketDiagnosisFinding {
  readonly severity: 'error' | 'warn' | 'info'
  readonly code: string
  readonly subject: string
  readonly message: string
  readonly hint?: string
}

/** The action-log tail plus its file path. */
export interface MarketLogResponse {
  readonly entries: readonly {
    readonly at: string
    readonly action: string
    readonly name: string
    readonly spec: string
    readonly ok: boolean
    readonly code: number | null
    readonly kind?: string
    readonly message?: string
    readonly output?: string
    readonly ms?: number
  }[]
  readonly path: string
}

/** What the window asks for: a query plus the page it wants and how to narrow it. */
export interface MarketSearchRequest {
  readonly query: string
  /** Registry offset (page * size). */
  readonly from?: number
  /** Registry hits confirmed per request; the window asks for more when filling a page. */
  readonly pageSize?: number
  readonly sort?: 'relevance' | 'updated' | 'name'
  /** Only plugins that also inject a browser half (`dsh.client`). */
  readonly clientOnly?: boolean
}

/** One catalog entry as the renderer sees it. */
export interface MarketSearchResponse {
  readonly ok: boolean
  readonly packages: readonly {
    readonly name: string
    readonly version: string
    readonly description: string
    readonly published: string
    readonly keywords: readonly string[]
    readonly spec: string
    readonly client: boolean
  }[]
  readonly skipped: readonly { readonly name: string; readonly reason: string }[]
  /** Where this page sits in the catalog, so the window can offer a next/previous page. */
  readonly page?: { readonly from: number; readonly size: number; readonly hasMore: boolean; readonly scanned: number }
  /** Present when the query itself failed (network, registry); `packages` is then empty. */
  readonly failure?: MarketFailure
  readonly output?: string
}

/** What one action answers. */
export interface MarketActionResultResponse {
  readonly ok: boolean
  readonly action: 'install' | 'update' | 'uninstall'
  readonly name: string
  readonly spec: string
  readonly code: number | null
  readonly output: string
  readonly failure?: MarketFailure
  readonly bundleRegistered: boolean
}

/** What enabling or disabling one plugin answers. */
export interface MarketEnableResponse {
  readonly ok: boolean
  readonly name: string
  /** The registration state the profile is in afterwards (unchanged when `ok` is false). */
  readonly enabled: boolean
  /** Why the switch was refused, in words the card can show verbatim. */
  readonly reason?: string
}

/**
 * 一次安装/更新/卸载的进度刻度。
 *
 * `phase` 是机器可读的阶段，窗口只用它选一句文案；`detail` 已经把 pnpm 的原始行翻译成人话
 * （例如「已下载 3 · 已链接 1」），所以窗口不必理解 pnpm 的输出格式。
 */
export interface MarketProgressEvent {
  readonly action: 'install' | 'update' | 'uninstall' | 'github-install'
  readonly name: string
  readonly phase: 'starting' | 'resolve' | 'download' | 'link' | 'done' | 'failed'
  readonly detail: string
  readonly elapsedMs: number
}
