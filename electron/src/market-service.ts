/**
 * The market's adapters: the two places where our own code meets the outside world.
 *
 * Everything above this file is pure and injected (`market-catalog.ts`, `market-install.ts`); this is
 * where a real `fetch` and a real child process appear, and where the profile's `package.json` is
 * actually read and written. Keeping that boundary in one small file is what makes the rest testable
 * without a network, pnpm or a profile.
 *
 * The child process is deliberately **not** launched through a shell: `node.exe <pnpm.cjs> <args>`
 * with `shell: false` means no `cmd.exe`, so no console window and no path-quoting hazard — and now
 * that a real console-subsystem node ships with the runtime, the grandchildren keep inheriting the
 * invisible console instead of allocating a new one.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { packumentUrl, searchMarketPackages, type MarketSearchResult } from './market-catalog.ts'
import { countByCategory, filterByCategory, searchCatalog, sortCatalog, type Catalog, type CatalogSort } from './market-catalog-source.ts'
import { marketCatalogTitle, parseMarketCatalog } from './market-index-source.ts'
import {
  allSources,
  emptyStoredSources,
  normalizeSourceUrl,
  readStoredSources,
  sourceCachePath,
  sourceFallbackTitle,
  sourceId,
  writeStoredSources,
  type MarketSource,
  type StoredMarketSources,
} from './market-sources.ts'
import { githubSpec, inspectGithubPlugin, parseGithubInput, type GithubSource } from './market-github.ts'
import { inspectAgentPlugin, prepareAgentPluginBundle, type AgentPluginRef } from './market-agent-plugin.ts'
import type { MarketProgressEvent, MarketSearchRequest } from './market-ipc.ts'
import { readPluginReadme, type ReadmeFailure, type ReadmeRequest, type ReadmeResult } from './market-readme.ts'
import { appendMarketLog, marketLogPath, readMarketLog, type MarketLogEntry } from './market-log.ts'
import { diagnoseConflicts, readConflictWorld, type ConflictFinding, type StoreFacts } from './market-conflict.ts'
import { pruneDisabled, readDisabledNames, writeDisabledNames } from './market-disabled.ts'
import {
  describeProgress,
  marketChildEnvironment,
  runMarketAction,
  withBundleEntry,
  resolveMarketRuntime,
  type MarketAction,
  type MarketActionResult,
  type MarketInstallOptions,
  type ProfileManifest,
} from './market-install.ts'

/** Defaults that keep one slow registry from freezing the window. */
export const FETCH_TIMEOUT_MS = 20_000
/** pnpm can legitimately take minutes on a cold store; the action UI stays cancellable. */
export const PNPM_TIMEOUT_MS = 15 * 60_000
/** Registry requests must identify themselves; npm blocks anonymous-looking bulk traffic. */
export const USER_AGENT = 'dsh-desktop-market/1.0 (+https://github.com/gzhBigger/deepseek-harness-desktop)'
/** How long a parsed source stays fresh in memory/on disk. */
export const CATALOG_TTL_MS = 10 * 60 * 1000
/** Cache schema version: bump when parsing changes, so old parsed copies are refetched. */
export const CATALOG_CACHE_VERSION = 2

/** A JSON GET that fails loudly instead of returning `undefined` on an HTTP error. */
export type JsonFetcher = (url: string) => Promise<unknown>

/** 进度回调：每次 pnpm 输出被翻译成一句人话就调一次。 */
export type ProgressSink = (event: MarketProgressEvent) => void

/**
 * Fetch JSON with a timeout and an explicit failure for non-2xx.
 *
 * @param url - Registry URL.
 * @param options - Timeout, identity, and an injectable `fetch` for tests.
 */
export async function fetchJson(
  url: string,
  options: { readonly timeoutMs?: number; readonly fetchImpl?: typeof fetch } = {},
): Promise<unknown> {
  const doFetch = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    const response = await doFetch(url, { headers: { accept: 'application/json', 'user-agent': USER_AGENT }, signal: controller.signal })
    if (!response.ok) throw new Error(`registry ${String(response.status)} ${response.statusText}`.trim())
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

/** What one pnpm run produced. */
export interface PnpmRunResult {
  readonly code: number | null
  readonly output: string
}

/**
 * Run pnpm's JavaScript entry on a node executable and collect its output.
 *
 * stdout and stderr are merged on purpose: pnpm reports failures on both, and a diagnostics pane that
 * shows only half of the story is worse than none. `shell: false` keeps `cmd.exe` (and therefore any
 * console window) out of the picture entirely.
 *
 * @param options - Executables, working directory, args and timeout.
 */
export function runPnpm(
  options: {
    readonly nodeExecutable: string
    readonly pnpmEntry: string
    readonly args: readonly string[]
    readonly cwd: string
    readonly environment: NodeJS.ProcessEnv
    readonly timeoutMs?: number
    readonly appBinary?: boolean
    /** 每读到一行就回调（进度条用）。行尾的 `\r` 已去掉，空行不回调。 */
    readonly onLine?: (line: string) => void
  },
): Promise<PnpmRunResult> {
  return new Promise(resolve => {
    const child = spawn(options.nodeExecutable, [options.pnpmEntry, ...options.args], {
      cwd: options.cwd,
      env: options.environment,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    let pending = ''
    const emitLines = (text: string): void => {
      pending += text
      const parts = pending.split(/\r?\n/u)
      pending = parts.pop() ?? ''
      for (const line of parts) {
        const trimmed = line.trim()
        if (trimmed !== '') options.onLine?.(trimmed)
      }
    }
    const append = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      output += text
      // Keep the tail bounded: a pathological install can print megabytes, and the UI shows the end.
      if (output.length > 256 * 1024) output = output.slice(-192 * 1024)
      if (options.onLine !== undefined) emitLines(text)
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    const timer = setTimeout(() => {
      append(Buffer.from(`\n[market] 超时 ${String(options.timeoutMs ?? PNPM_TIMEOUT_MS)} ms，已终止 pnpm\n`))
      child.kill()
    }, options.timeoutMs ?? PNPM_TIMEOUT_MS)
    child.on('error', error => {
      clearTimeout(timer)
      resolve({ code: null, output: `${output}\n[market] ${error.message}` })
    })
    child.on('close', code => {
      clearTimeout(timer)
      if (options.onLine !== undefined && pending.trim() !== '') options.onLine(pending.trim())
      resolve({ code, output })
    })
  })
}

/** Read the profile manifest, tolerating a missing or broken file. */
export function readProfileManifest(profileDir: string): ProfileManifest {
  const path = join(profileDir, 'package.json')
  if (!existsSync(path)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed as ProfileManifest : {}
  } catch {
    return {}
  }
}

/**
 * Write the profile manifest atomically.
 *
 * The harness reads this file at boot: a truncated write (crash, power loss) would leave a profile
 * that cannot start, so the new content lands under a temporary name and is renamed into place.
 *
 * @param profileDir - The profile directory.
 * @param manifest - Manifest to persist.
 */
export function writeProfileManifest(profileDir: string, manifest: ProfileManifest): void {
  const path = join(profileDir, 'package.json')
  const temporary = `${path}.market.tmp`
  writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  renameSync(temporary, path)
}

/** What enabling or disabling one plugin produced. */
export interface MarketEnableResult {
  readonly ok: boolean
  /** The package the request named. */
  readonly name: string
  /** The state the profile is in afterwards — unchanged when `ok` is false. */
  readonly enabled: boolean
  /** Why the switch was refused, in words the card can show verbatim. */
  readonly reason?: string
}

/** Everything the market window needs from the shell. */
export interface MarketServiceOptions {
  /** Profile whose `package.json`/`node_modules` actions apply to. */
  readonly profileDir: string
  /** Prepared runtime root (`resources/…/dsh`), for the bundled node and pnpm. */
  readonly runtimeRoot: string
  /** The app binary, used only when the runtime has no bundled node. */
  readonly appExecutable: string
  /** Injected for tests. */
  readonly fetchJsonImpl?: JsonFetcher
  /** Injected for tests: README 与图片的抓取。 */
  readonly readmeFetchImpl?: typeof fetch
  /** Injected for tests: codeload 归档下载。 */
  readonly fetchArchiveImpl?: (url: string) => Promise<Uint8Array>
  /** Injected for tests: 下载、转换并打包一个 Agent Plugins 仓库。 */
  readonly prepareAgentPluginImpl?: typeof prepareAgentPluginBundle
  /** Injected for tests. */
  readonly runPnpmImpl?: MarketInstallOptions['runPnpm']
  /** Progress/log sink (the window's activity line). */
  readonly log?: (line: string) => void
  /** Directory for the action log (the shell's log directory); omit to keep no file log. */
  readonly logDir?: string
  /** Where source preferences and their parsed caches live; defaults under the profile. */
  readonly stateDir?: string
}

/**
 * 已安装插件的**实际**版本：读 profile 里 `node_modules/<name>/package.json`。
 *
 * 不解析 `dependencies` 的 spec：那里可能是 `^1.2.0`、`github:owner/repo` 或本地路径，用户要知道的
 * 是「我装的是哪个版本」，只有落盘的 manifest 说得准。读不到就当未知（新装未落盘、包被删了）。
 */
function installedVersion(profileDir: string, name: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'node_modules', name, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' && manifest.version !== '' ? manifest.version : undefined
  } catch {
    return undefined
  }
}

/** The names DSH would actually load: `dsh.profile.bundles`, string entries only. */
function bundleNames(manifest: ProfileManifest): readonly string[] {
  const current = manifest.dsh?.profile?.bundles
  return Array.isArray(current) ? current.filter((entry): entry is string => typeof entry === 'string') : []
}

/**
 * Why a package cannot be registered as a bundle, or `undefined` when it can.
 *
 * Enabling is only allowed to add a name the harness can actually load. Two cases matter: a dependency
 * whose `node_modules` entry is gone (nothing to load) and a package that never declares a patch
 * (`dsh.bundle.patch`) — registering that succeeds silently and looks broken later. Compatibility
 * (`dsh.compatibility`) is *not* judged here: DSH itself records "contributed no layer" for a bundle
 * it cannot apply instead of refusing to boot, and the shell has no reliable running-version check.
 */
function bundleDeclarationProblem(profileDir: string, name: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(profileDir, 'node_modules', name, 'package.json'), 'utf8'))
  } catch {
    return `${name} 还没装到这个 profile 里（node_modules 里没有它的 package.json），先安装再启用`
  }
  const declaration = parsed !== null && typeof parsed === 'object' ? parsed as { dsh?: { bundle?: { patch?: unknown } } } : undefined
  const patch = declaration?.dsh?.bundle?.patch
  if (typeof patch !== 'string' || patch === '') {
    return `${name} 不是 DSH 插件（包声明里没有 dsh.bundle.patch），登记进启动列表也不会被加载`
  }
  return undefined
}

/** Same membership, without depending on insertion order. */
function sameNames(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false
  for (const name of left) if (!right.has(name)) return false
  return true
}

/**
 * The GitHub repository a converted plugin was built from, when the converter recorded one.
 *
 * A converted plugin is installed as a `file:` tarball, so its dependency spec says nothing about
 * where a newer version could come from. The converter writes `dsh.converted.source` into the
 * package manifest for exactly this reason; only a value that still parses as a GitHub reference is
 * usable here, because older checkouts and local paths must stay "cannot compare".
 */
function convertedSource(profileDir: string, name: string): GithubSource | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'node_modules', name, 'package.json'), 'utf8')) as {
      dsh?: { converted?: { source?: unknown } }
    }
    const source = manifest.dsh?.converted?.source
    return typeof source === 'string' ? parseGithubInput(source) : undefined
  } catch {
    return undefined
  }
}

/**
 * The market, as the window sees it: search, install, update, uninstall.
 *
 * A thin coordinator on purpose — each layer below it owns one decision (what may be offered; what
 * pnpm is asked to do; how the profile changes), so this class only has to sequence them and turn
 * "the runtime is not where we expected" into an actionable result rather than a crash.
 */
export class MarketService {
  readonly #options: MarketServiceOptions
  /**
   * Parsed catalogs by source id, kept in memory for a short while.
   *
   * A hit is returned before any network request, so reopening the window or switching back to a
   * source shows its previous list instantly; an expired hit is returned as `stale` and refreshed in
   * the background by the window.
   */
  #catalogCache = new Map<string, { readonly at: number; readonly catalog: Catalog }>()
  /** Sources with a stale-while-revalidate fetch in flight, so one slow publisher is fetched once. */
  #refreshing = new Set<string>()
  /** Source preferences, loaded lazily from `stateDir`. */
  #sources: StoredMarketSources | undefined
  /** README 预览缓存：同一次会话里反复打开同一个插件不该重复抓取。 */
  #readmeCache = new Map<string, { readonly at: number; readonly value: ReadmeResult | ReadmeFailure }>()

  constructor(options: MarketServiceOptions) {
    this.#options = options
  }

  /** Where the actions run, for display and for error messages. */
  get profileDir(): string {
    return this.#options.profileDir
  }

  /**
   * Search one page of the catalog.
   *
   * The registry is walked (and its noise filtered) by `searchMarketPackages`; this only forwards the
   * window's page/filter choices, because the window owns what the user asked for. The whole thing is
   * bounded by a deadline: an interactive search must always settle, or the window stays disabled and
   * the search looks broken — which is exactly how it was reported.
   */
  search(request: MarketSearchRequest): Promise<MarketSearchResult> {
    const getJson = this.#options.fetchJsonImpl ?? (url => fetchJson(url))
    return withDeadline(searchMarketPackages(request.query, {
      getJson,
      from: request.from ?? 0,
      limit: request.pageSize ?? 20,
      // Interactive budget: 30 candidates per registry page and at most two pages. A search is a
      // fallback path (the catalog is the main one), and every extra candidate is another request the
      // user waits for with the button disabled.
      candidates: 30,
      fillPages: 2,
      sort: request.sort ?? 'relevance',
      // `exactOptionalPropertyTypes` is on, so an absent filter must be an absent key.
      ...(request.clientOnly === true ? { filter: { clientOnly: true } } : {}),
    }), SEARCH_DEADLINE_MS, 'registry 查询超时（网络慢，或 registry 不可达）')
  }

  /** Where source preferences and caches live. */
  get stateDir(): string {
    return this.#options.stateDir ?? join(this.#options.profileDir, '.market')
  }

  /** Current sources, and which one the window is showing (`''` when none has been added). */
  sources(): { readonly items: readonly MarketSource[]; readonly selected: string } {
    const state = this.#sourceState()
    return { items: allSources(state), selected: state.selected }
  }

  /**
   * Add one official index after reading and validating it.
   *
   * The window cannot validate the index itself (no network), and saving a URL before its first fetch
   * would make a typo look exactly like an empty market. Fetching here means "add" either succeeds
   * with a usable source or fails with the publisher's actual error.
   */
  async addSource(input: string): Promise<{
    readonly ok: boolean
    readonly reason?: string
    readonly items?: readonly MarketSource[]
    readonly selected?: string
  }> {
    let url: string
    try {
      url = normalizeSourceUrl(input)
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
    const state = this.#sourceState()
    const existing = state.custom.find(source => source.url === url)
    if (existing !== undefined) {
      this.#select(existing.id)
      return { ok: true, ...this.sources() }
    }
    const getJson = this.#options.fetchJsonImpl ?? (target => fetchJson(target))
    try {
      const document = await getJson(url)
      const catalog = parseMarketCatalog(document, url)
      const id = sourceId(url)
      const custom = [
        ...state.custom,
        {
          id,
          url,
          title: marketCatalogTitle(document, sourceFallbackTitle(url)),
          addedAt: new Date().toISOString(),
        },
      ]
      this.#sources = { custom, selected: id }
      this.#writeSources()
      this.#writeCache(id, catalog)
      this.#catalogCache.set(id, { at: Date.now(), catalog })
      return { ok: true, ...this.sources() }
    } catch (error) {
      return { ok: false, reason: `读取索引失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /** Remove one source; the next remaining source becomes selected, or the market is empty. */
  removeSource(id: string): { readonly ok: boolean; readonly reason?: string; readonly items?: readonly MarketSource[]; readonly selected?: string } {
    const state = this.#sourceState()
    if (!state.custom.some(source => source.id === id)) return { ok: false, reason: '没有这个市场源' }
    const custom = state.custom.filter(source => source.id !== id)
    const selected = state.selected === id ? (custom[0]?.id ?? '') : state.selected
    this.#sources = { custom, selected }
    this.#writeSources()
    try {
      rmSync(sourceCachePath(this.stateDir, id), { force: true })
    } catch {
      // A cache we cannot delete only wastes space; the source itself is gone.
    }
    this.#catalogCache.delete(id)
    return { ok: true, ...this.sources() }
  }

  /**
   * The browsable catalog: a cached source is returned before the network, so opening the window is
   * immediate after the first successful load. `refresh` bypasses both caches on purpose.
   */
  async browse(request: {
    readonly source?: string
    readonly query?: string
    readonly category?: string
    readonly sort?: CatalogSort
    readonly page?: number
    readonly pageSize?: number
    /** Ignore cached copies and refetch (the window's "reload" button). */
    readonly refresh?: boolean
  } = {}): Promise<{
    readonly source: { readonly id: string; readonly title: string; readonly kind: 'index' }
    readonly stale?: boolean
    readonly warning?: string
    /** The requested sort could not be honored; the list was ordered another way. */
    readonly notice?: string
    readonly categories: readonly { readonly id: string; readonly en?: string; readonly zh?: string }[]
    /** Entries per category over the whole catalog (a chip's number must not depend on the page). */
    readonly categoryCounts: Readonly<Record<string, number>>
    readonly updated?: string
    readonly total: number
    readonly page: number
    readonly pageSize: number
    readonly entries: readonly unknown[]
    readonly installed: readonly string[]
  }> {
    const getJson = this.#options.fetchJsonImpl ?? (url => fetchJson(url))
    const source = this.#sourceById(request.source)
    if (source === undefined) throw new Error('还没有添加市场源')
    this.#select(source.id)
    const loaded = await this.#catalog(source, getJson, request.refresh === true)
    const catalog = loaded.catalog
    const filtered = searchCatalog(filterByCategory(catalog.entries, request.category), request.query ?? '')
    const requestedSort = request.sort ?? 'stars'
    // An index may publish no sort keys at all (the curated dsh-plugin-catalog does not). Sorting
    // every entry with 0 would silently look broken, so fall back to the one key that is always
    // present and tell the window why.
    const missingSortData = filtered.length > 0 && (
      (requestedSort === 'stars' && !filtered.some(entry => entry.stars > 0)) ||
      (requestedSort === 'downloads' && !filtered.some(entry => entry.downloads > 0))
    )
    const effectiveSort = missingSortData ? 'added' : requestedSort
    const sorted = sortCatalog(filtered, effectiveSort)
    const notice = missingSortData
      ? requestedSort === 'stars'
        ? '当前市场源没有 Star 数据，已按最新收录排序。'
        : '当前市场源没有下载量数据，已按最新收录排序。'
      : undefined
    const pageSize = Math.min(120, Math.max(1, Math.trunc(request.pageSize ?? 40)))
    const page = Math.max(0, Math.trunc(request.page ?? 0))
    const start = page * pageSize
    return {
      source: { id: source.id, title: source.title, kind: source.kind },
      ...(loaded.stale ? { stale: true } : {}),
      ...(loaded.warning === undefined ? {} : { warning: loaded.warning }),
      ...(notice === undefined ? {} : { notice }),
      categories: catalog.categories,
      categoryCounts: countByCategory(catalog.entries),
      ...(catalog.updated === undefined ? {} : { updated: catalog.updated }),
      total: sorted.length,
      page,
      pageSize,
      entries: sorted.slice(start, start + pageSize),
      installed: this.installed().map(entry => entry.name),
    }
  }

  /** Fetch one source, falling back to its disk cache when the publisher is unreachable. */
  async #catalog(source: MarketSource, getJson: JsonFetcher, refresh: boolean): Promise<{ catalog: Catalog; stale: boolean; warning?: string }> {
    const memory = this.#catalogCache.get(source.id)
    if (!refresh && memory !== undefined) {
      const stale = Date.now() - memory.at >= CATALOG_TTL_MS
      if (stale) void this.#refreshSource(source, getJson)
      return { catalog: memory.catalog, stale }
    }
    if (!refresh) {
      const disk = this.#readCache(source.id)
      if (disk !== undefined) {
        this.#catalogCache.set(source.id, disk)
        const stale = Date.now() - disk.at >= CATALOG_TTL_MS
        if (stale) void this.#refreshSource(source, getJson)
        return { catalog: disk.catalog, stale }
      }
    }
    try {
      const catalog = await this.#fetchSource(source, getJson)
      this.#catalogCache.set(source.id, { at: Date.now(), catalog })
      this.#writeCache(source.id, catalog)
      return { catalog, stale: false }
    } catch (error) {
      const fallback = this.#readCache(source.id)
      if (fallback !== undefined) {
        this.#catalogCache.set(source.id, fallback)
        const reason = error instanceof Error ? error.message : String(error)
        this.#options.log?.(`插件市场：刷新 ${source.title} 失败，使用缓存（${reason}）`)
        return { catalog: fallback.catalog, stale: true, warning: `刷新失败，显示的是缓存：${reason}` }
      }
      throw error
    }
  }

  async #fetchSource(source: MarketSource, getJson: JsonFetcher): Promise<Catalog> {
    return parseMarketCatalog(await getJson(source.url), source.url)
  }

  /** Refresh one stale source in the background; failures leave the cached copy in place. */
  async #refreshSource(source: MarketSource, getJson: JsonFetcher): Promise<void> {
    if (this.#refreshing.has(source.id)) return
    this.#refreshing.add(source.id)
    try {
      const catalog = await this.#fetchSource(source, getJson)
      // The user may remove the source while its refresh is in flight; do not resurrect its cache.
      if (!this.#sourceState().custom.some(item => item.id === source.id)) return
      this.#catalogCache.set(source.id, { at: Date.now(), catalog })
      this.#writeCache(source.id, catalog)
    } catch (error) {
      this.#options.log?.(`插件市场：后台刷新 ${source.title} 失败（${error instanceof Error ? error.message : String(error)}）`)
    } finally {
      this.#refreshing.delete(source.id)
    }
  }

  #sourceState(): StoredMarketSources {
    if (this.#sources === undefined) {
      try {
        this.#sources = readStoredSources(this.#sourcesFile())
      } catch {
        this.#sources = emptyStoredSources()
      }
      // A source that vanished from the file while its id was still selected is not a source.
      if (this.#sources.selected !== '' && !this.#sources.custom.some(source => source.id === this.#sources?.selected)) {
        this.#sources = { ...this.#sources, selected: this.#sources.custom[0]?.id ?? '' }
      }
    }
    return this.#sources
  }

  #sourceById(id: string | undefined): MarketSource | undefined {
    const state = this.#sourceState()
    return allSources(state).find(source => source.id === id) ?? allSources(state)[0]
  }

  #select(id: string): void {
    const state = this.#sourceState()
    if (state.selected === id) return
    if (id !== '' && !state.custom.some(source => source.id === id)) return
    this.#sources = { ...state, selected: id }
    this.#writeSources()
  }

  #sourcesFile(): string {
    return join(this.stateDir, 'sources.json')
  }

  #writeSources(): void {
    if (this.#sources === undefined) return
    try {
      writeStoredSources(this.#sourcesFile(), this.#sources)
    } catch (error) {
      this.#options.log?.(`插件市场：保存市场源失败（${error instanceof Error ? error.message : String(error)}）`)
    }
  }

  #readCache(id: string): { readonly at: number; readonly catalog: Catalog } | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(sourceCachePath(this.stateDir, id), 'utf8'))
      if (parsed === null || typeof parsed !== 'object') return undefined
      const record = parsed as Record<string, unknown>
      if (record.version !== CATALOG_CACHE_VERSION) return undefined
      const at = typeof record.at === 'number' ? record.at : 0
      const catalog = record.catalog
      if (catalog === null || typeof catalog !== 'object' || !Array.isArray((catalog as { entries?: unknown }).entries)) return undefined
      return { at, catalog: catalog as Catalog }
    } catch {
      return undefined
    }
  }

  #writeCache(id: string, catalog: Catalog): void {
    const path = sourceCachePath(this.stateDir, id)
    try {
      mkdirSync(join(this.stateDir, 'market-cache'), { recursive: true })
      const temporary = `${path}.tmp`
      writeFileSync(temporary, `${JSON.stringify({ version: CATALOG_CACHE_VERSION, at: Date.now(), catalog })}\n`, 'utf8')
      renameSync(temporary, path)
    } catch (error) {
      this.#options.log?.(`插件市场：写缓存失败（${error instanceof Error ? error.message : String(error)}）`)
    }
  }
  /** Install an exact version. */
  install(name: string, version: string, onProgress?: ProgressSink): Promise<MarketActionResult> {
    return this.#act('install', name, version, undefined, onProgress)
  }

  /** Install an exact pnpm spec (official Git indexes carry a commit and optional subdirectory). */
  installSpec(name: string, spec: string, onProgress?: ProgressSink): Promise<MarketActionResult> {
    return this.#act('install', name, undefined, spec, onProgress)
  }

  /** Move a plugin to an exact version; a converted plugin is rebuilt from its recorded GitHub source. */
  update(name: string, version: string, onProgress?: ProgressSink): Promise<MarketActionResult> {
    const entry = this.installed().find(item => item.name === name)
    const source = entry !== undefined && specSource(entry.spec) !== 'registry'
      ? convertedSource(this.#options.profileDir, name)
      : undefined
    if (entry !== undefined && source !== undefined) {
      this.#options.log?.(`更新转换插件 ${name}：重新从 ${source.owner}/${source.repo} 转换并安装`)
      return this.#installAgentPlugin(
        { name, ...(entry.version === undefined ? {} : { version: entry.version }), source },
        onProgress,
        'update',
      )
    }
    return this.#act('update', name, version, undefined, onProgress)
  }

  /** Remove a plugin and unregister its bundle. */
  uninstall(name: string, onProgress?: ProgressSink): Promise<MarketActionResult> {
    return this.#act('uninstall', name, undefined, undefined, onProgress)
  }

  /**
   * Install a plugin straight from GitHub — the case where it is in neither the catalog's npm mapping
   * nor the registry.
   *
   * The repository's own manifest is read and vetted **before** anything touches the profile. That
   * ordering is the point: a package that declares no `dsh` cannot be registered as a bundle, and
   * installing it first only to remove it afterwards would change the profile in between. The name
   * that gets registered is the one the repository declares (`portable-dsh-multi-agent`, not the
   * catalog's `portable-dsh-multi-agent-plugin`), because that is the name the harness looks up.
   *
   * @param input - `owner/repo`, a repository URL, or a release tarball URL (optionally with a ref).
   */
  async installFromGithub(input: string, onProgress?: ProgressSink): Promise<MarketActionResult> {
    const getJson = this.#options.fetchJsonImpl ?? (url => fetchJson(url))
    const inspected = await inspectGithubPlugin(getJson, input)
    if ('reason' in inspected) {
      const source = parseGithubInput(input)
      const plugin = source === undefined ? undefined : await inspectAgentPlugin(getJson, source)
      if (plugin !== undefined) {
        this.#options.log?.(`检测到 Agent Plugins 仓库 ${source?.owner ?? ''}/${source?.repo ?? ''}，自动转换为 DSH 插件后安装`)
        return this.#installAgentPlugin(plugin, onProgress)
      }
      return {
        ok: false,
        action: 'install',
        name: input,
        spec: input,
        code: null,
        output: inspected.reason,
        failure: {
          kind: inspected.kind,
          message: inspected.reason,
          hint: '示例：owner/repo、https://github.com/owner/repo，或仓库发布页里的 .tgz 地址',
        },
        bundleRegistered: false,
      }
    }
    const { source, name, spec, scripts } = inspected.plugin
    this.#options.log?.(`从 GitHub 安装 ${source.owner}/${source.repo} → ${name}${scripts.length === 0 ? '' : `（会执行安装脚本：${scripts.join('、')}）`}`)
    return this.#act('install', name, undefined, spec, onProgress)
  }

  /** Read a GitHub source without installing it: what the window shows before the user commits. */
  async inspectGithub(input: string): Promise<{ readonly ok: boolean; readonly name?: string; readonly version?: string; readonly spec?: string; readonly scripts?: readonly string[]; readonly agentPlugin?: boolean; readonly reason?: string }> {
    const getJson = this.#options.fetchJsonImpl ?? (url => fetchJson(url))
    const inspected = await inspectGithubPlugin(getJson, input)
    if ('reason' in inspected) {
      const source = parseGithubInput(input)
      const plugin = source === undefined ? undefined : await inspectAgentPlugin(getJson, source)
      if (plugin !== undefined) {
        return {
          ok: true,
          name: plugin.name,
          ...(plugin.version === undefined ? {} : { version: plugin.version }),
          spec: githubSpec(plugin.source),
          scripts: [],
          agentPlugin: true,
        }
      }
      return { ok: false, reason: inspected.reason }
    }
    return {
      ok: true,
      name: inspected.plugin.name,
      ...(inspected.plugin.version === undefined ? {} : { version: inspected.plugin.version }),
      spec: inspected.plugin.spec,
      scripts: inspected.plugin.scripts,
    }
  }

  /**
   * Download an Agent Plugins repository, convert it into a DSH bundle, pack it, and install the
   * tarball through the normal pnpm path. The tarball lives under `stateDir` because the profile
   * records it as an absolute `file:` spec — deleting it would break future reinstalls.
   */
  async #installAgentPlugin(
    plugin: AgentPluginRef,
    onProgress?: ProgressSink,
    action: 'install' | 'update' = 'install',
  ): Promise<MarketActionResult> {
    const { runtimeRoot, appExecutable } = this.#options
    const started = Date.now()
    const tick = (phase: MarketProgressEvent['phase'], detail: string): void => {
      onProgress?.({ action, name: plugin.name, phase, detail, elapsedMs: Date.now() - started })
    }
    tick('starting', '正在下载并转换 Agent Plugins 仓库…')
    const runtime = resolveMarketRuntime(runtimeRoot, appExecutable)
    if (runtime === undefined) {
      return {
        ok: false,
        action,
        name: plugin.name,
        spec: githubSpec(plugin.source),
        code: null,
        output: '随包运行时里找不到 pnpm 的入口',
        failure: { kind: 'conversion', message: '随包运行时不可用，无法转换 Agent Plugins 仓库', hint: '重新安装 DSH Desktop' },
        bundleRegistered: false,
      }
    }
    try {
      const prepare = this.#options.prepareAgentPluginImpl ?? prepareAgentPluginBundle
      const prepared = await prepare({
        source: plugin,
        cacheDir: join(this.stateDir, 'converted-plugins'),
        ...(this.#options.fetchArchiveImpl === undefined ? {} : { fetchArchive: this.#options.fetchArchiveImpl }),
        pack: async (directory, destination) => runPnpm({
          nodeExecutable: runtime.nodeExecutable,
          pnpmEntry: runtime.pnpmEntry,
          args: ['pack', '--pack-destination', destination, '--reporter=append-only'],
          cwd: directory,
          environment: marketChildEnvironment(process.env, runtime.appBinary),
          appBinary: runtime.appBinary,
          timeoutMs: 5 * 60_000,
          onLine: line => { tick('resolve', line) },
        }),
      })
      tick('resolve', '已转换 ' + String(prepared.report.skills.length) + ' 个技能，正在安装…')
      const result = await this.#act(action, prepared.report.packageName, undefined, prepared.tarball, onProgress)
      if (!result.ok) return result
      return {
        ...result,
        conversion: {
          skills: prepared.report.skills.length,
          agents: prepared.report.agents.length,
          warnings: prepared.report.warnings,
        },
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      tick('failed', message)
      return {
        ok: false,
        action,
        name: plugin.name,
        spec: githubSpec(plugin.source),
        code: null,
        output: message,
        failure: {
          kind: 'conversion',
          message: 'Agent Plugins 转换失败：' + message,
          hint: '确认仓库根目录有 plugin.json 或 .claude-plugin/plugin.json，并且包含 skills/agents/resources',
        },
        bundleRegistered: false,
      }
    }
  }

  /** Plugin names the profile currently declares, in the window's list order. */
  installed(): readonly { readonly name: string; readonly spec: string; readonly version?: string; readonly enabled: boolean; readonly disabled: boolean }[] {
    const manifest = readProfileManifest(this.#options.profileDir)
    const dependencies = manifest.dependencies ?? {}
    const bundles = bundleNames(manifest)
    const paused = readDisabledNames(this.#options.profileDir)
    return Object.entries(dependencies).map(([name, spec]) => {
      const version = installedVersion(this.#options.profileDir, name)
      const enabled = bundles.includes(name)
      // 「停用」只认壳自己的记录：从没登记过的半状态仍要让诊断去告警，而不是被当成用户的选择。
      const disabled = !enabled && paused.has(name)
      // `exactOptionalPropertyTypes` 下不能把 undefined 写进可选字段。
      return version === undefined ? { name, spec, enabled, disabled } : { name, spec, version, enabled, disabled }
    })
  }

  /**
   * Pause or resume one installed plugin — registration only, no pnpm.
   *
   * Disabling removes the name from `dsh.profile.bundles` (the one thing DSH consults at boot) and
   * records it in the shell's marker so the diagnosis can say "paused" instead of "never registered".
   * The dependency and its `node_modules` stay exactly where they are: this is the "keep it, just turn
   * it off" path, so undoing it costs one write and a restart.
   *
   * @param name - Package name; must already be a dependency of this profile.
   * @param enabled - `true` registers it as a bundle, `false` unregisters (and marks it paused).
   * @returns Whether the write happened, plus the reason when it did not.
   */
  setEnabled(name: string, enabled: boolean): MarketEnableResult {
    const { profileDir } = this.#options
    const manifest = readProfileManifest(profileDir)
    const dependencies = manifest.dependencies ?? {}
    if (dependencies[name] === undefined) {
      return { ok: false, name, enabled, reason: `${name} 不在这个 profile 的依赖里，先安装再启用` }
    }
    if (enabled) {
      const problem = bundleDeclarationProblem(profileDir, name)
      if (problem !== undefined) return { ok: false, name, enabled, reason: problem }
    }
    const registered = withBundleEntry(manifest, name, enabled)
    if (registered.changed) writeProfileManifest(profileDir, registered.manifest)

    // Keep the marker honest: only names that are still dependencies *and* still unregistered belong
    // in it. Re-enabling therefore drops the name here without a second write.
    const before = readDisabledNames(profileDir)
    const nextBundles = bundleNames(registered.manifest)
    const wanted = pruneDisabled(enabled ? before : [...before, name], dependencies, nextBundles)
    if (!sameNames(wanted, before)) writeDisabledNames(profileDir, wanted)

    this.#options.log?.(`插件市场：${enabled ? '启用' : '停用'} ${name}（${enabled ? '重新登记为 bundle' : '从 dsh.profile.bundles 移除，依赖保留'}，重启应用后生效）`)
    return { ok: true, name, enabled }
  }

  /**
   * 一个插件的 README：抓取、解析成节点树、图片内联，交给预览对话框渲染。
   *
   * 结果按 `名字@版本 + 来源` 缓存 10 分钟：同一插件反复打开、以及列表与已安装视图各点一次，
   * 都不该重复打 GitHub/npm。
   */
  async readme(request: ReadmeRequest): Promise<ReadmeResult | ReadmeFailure> {
    const key = `${request.name}@${request.version ?? ''}|${request.url ?? ''}|${request.spec ?? ''}`
    const cached = this.#readmeCache.get(key)
    if (cached !== undefined && Date.now() - cached.at < 10 * 60 * 1000) return cached.value
    const value = await readPluginReadme(request, {
      ...(this.#options.readmeFetchImpl === undefined ? {} : { fetchImpl: this.#options.readmeFetchImpl }),
    })
    this.#readmeCache.set(key, { at: Date.now(), value })
    return value
  }

  async #act(action: MarketAction, name: string, version?: string, spec?: string, onProgress?: ProgressSink): Promise<MarketActionResult> {
    const { profileDir, runtimeRoot, appExecutable } = this.#options
    const started = Date.now()
    const tick = (phase: MarketProgressEvent['phase'], detail: string): void => {
      onProgress?.({ action, name, phase, detail, elapsedMs: Date.now() - started })
    }
    tick('starting', action === "uninstall" ? `正在卸载 ${name}…` : `正在准备 pnpm（${name}）…`)
    // pnpm runs with `cwd` = the profile, and a spawn whose `cwd` does not exist fails with ENOENT
    // **naming the executable** — a message that reads like "the runtime is missing" while the real
    // problem is an empty profile directory (fresh `DSH_HOME`, or a first run before seeding). Creating
    // it first costs nothing and removes the whole class of confusion.
    try {
      mkdirSync(profileDir, { recursive: true })
    } catch {
      // A profile we cannot create will fail below with pnpm's own error, which is the useful one.
    }
    const runtime = resolveMarketRuntime(runtimeRoot, appExecutable)
    if (runtime === undefined) {
      return {
        ok: false,
        action,
        name,
        spec: name,
        code: null,
        output: `随包运行时里找不到 pnpm 的入口：${join(runtimeRoot, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')}`,
        failure: { kind: 'unknown', message: '随包运行时不可用', hint: '重新安装 DSH Desktop，或在诊断信息里查看运行时路径' },
        bundleRegistered: false,
      }
    }
    // pnpm resolves the nearest package.json by walking **up** from its cwd. An empty profile
    // (fresh DSH_HOME, or a test directory) would therefore write into whatever package.json sits
    // above it — including the user's home directory. An empty manifest is enough to anchor it.
    if (!existsSync(join(profileDir, 'package.json'))) writeProfileManifest(profileDir, {})
    this.#options.log?.(`${action} ${spec ?? name}${version === undefined || spec !== undefined ? '' : `@${version}`}（${runtime.appBinary ? '应用二进制' : '随包 node'}）`)
    const run = this.#options.runPnpmImpl ?? ((args, environment, onLine) => runPnpm({
      nodeExecutable: runtime.nodeExecutable,
      pnpmEntry: runtime.pnpmEntry,
      args,
      cwd: profileDir,
      environment,
      appBinary: runtime.appBinary,
      ...(onLine === undefined ? {} : { onLine }),
    }))
    const result = await runMarketAction(action, name, {
      profileDir,
      nodeExecutable: runtime.nodeExecutable,
      pnpmEntry: runtime.pnpmEntry,
      appBinary: runtime.appBinary,
      readManifest: () => readProfileManifest(profileDir),
      writeManifest: manifest => { writeProfileManifest(profileDir, manifest) },
      runPnpm: run,
      onOutput: line => {
        const parsed = describeProgress(line)
        if (parsed !== undefined) tick(parsed.phase, parsed.detail)
      },
    }, version, spec)
    tick(result.ok ? 'done' : 'failed', result.ok
      ? `完成，用时 ${((Date.now() - started) / 1000).toFixed(1)} 秒`
      : (result.failure?.message ?? "安装失败"))
    // Recorded even when it succeeded: "it worked yesterday" is only checkable if successes are logged.
    this.#record({
      at: new Date().toISOString(),
      action,
      name,
      spec: result.spec,
      ok: result.ok,
      code: result.code,
      ms: Date.now() - started,
      ...(result.failure === undefined ? {} : { kind: result.failure.kind, message: result.failure.message }),
      ...(result.output === '' ? {} : { output: result.output }),
    })
    return result
  }

  /** The tail of the action log, newest last (the window shows this). */
  log(limit = 50): readonly MarketLogEntry[] {
    const dir = this.#options.logDir
    return dir === undefined ? [] : readMarketLog(dir, limit)
  }

  /** Where the action log lives, for the window to show (empty when file logging is off). */
  logPath(): string {
    const dir = this.#options.logDir
    return dir === undefined ? '' : marketLogPath(dir)
  }

  /**
   * Compare every installed plugin against the registry.
   *
   * Registry specs compare through the registry. A `file:` dependency can still be compared when the
   * package records a converted GitHub source; a plain `link:`/`file:` checkout or a `github:` spec
   * with no provenance is reported as "cannot compare" rather than silently looking up to date — a
   * wrong "up to date" is worse than an honest "unknown".
   */
  async checkUpdates(): Promise<readonly MarketUpdateStatus[]> {
    // One plugin per registry request; do them together so the installed view does not spend
    // N × the fetch timeout waiting for the slowest registry before it can render anything.
    return await Promise.all(this.installed().map(entry => this.checkUpdate(entry.name)))
  }

  /**
   * Compare one installed plugin against its update source.
   *
   * The installed view calls this per card, so one slow or unreachable update source only changes
   * that card. `checkUpdates` is the same work for every card, kept for the "check all" action.
   */
  async checkUpdate(name: string): Promise<MarketUpdateStatus> {
    const entry = this.installed().find(item => item.name === name)
    if (entry === undefined) {
      return { name, current: '', hasUpdate: false, source: 'other', reason: '没有安装这个插件' }
    }
    const source = specSource(entry.spec)
    if (source !== 'registry') {
      const converted = convertedSource(this.#options.profileDir, entry.name)
      if (converted !== undefined) return this.#checkConverted(entry, converted)
      return { name: entry.name, current: entry.spec, hasUpdate: false, source, reason: '不是 registry 版本，无法比较' }
    }
    const current = stripRangePrefix(entry.spec)
    try {
      const getJson = this.#options.fetchJsonImpl ?? (url => fetchJson(url))
      const document = await getJson(packumentUrl(entry.name))
      const latest = latestVersion(document)
      return {
        name: entry.name,
        current,
        ...(latest === undefined ? {} : { latest }),
        hasUpdate: latest !== undefined && compareVersions(latest, current) > 0,
        source: 'registry',
      }
    } catch (error) {
      return { name: entry.name, current, hasUpdate: false, source: 'registry', reason: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Compare a converted plugin against the GitHub repository recorded in its package manifest.
   *
   * There is no registry packument to consult here; the repository's Agent Plugins `plugin.json` is
   * the authority, and a missing or unreadable one is reported as a failed check instead of a false
   * "up to date". The installed version comes from `node_modules`, never from the `file:` spec.
   */
  async #checkConverted(entry: { readonly name: string; readonly spec: string; readonly version?: string }, source: GithubSource): Promise<MarketUpdateStatus> {
    const current = entry.version ?? entry.spec
    if (entry.version === undefined) {
      return { name: entry.name, current, hasUpdate: false, source: 'agent-plugin', reason: '本地包没有可读的版本号，无法比较' }
    }
    try {
      const getJson = this.#options.fetchJsonImpl ?? (url => fetchJson(url))
      const plugin = await inspectAgentPlugin(getJson, source)
      if (plugin === undefined) {
        return { name: entry.name, current, hasUpdate: false, source: 'agent-plugin', reason: '转换来源已不是 Agent Plugins 仓库，无法比较' }
      }
      if (plugin.version === undefined) {
        return { name: entry.name, current, hasUpdate: false, source: 'agent-plugin', reason: '转换来源没有报告版本号，无法比较' }
      }
      return {
        name: entry.name,
        current,
        latest: plugin.version,
        hasUpdate: compareVersions(plugin.version, current) > 0,
        source: 'agent-plugin',
      }
    } catch (error) {
      return { name: entry.name, current, hasUpdate: false, source: 'agent-plugin', reason: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Diagnose this profile: contradictions provable from local files.
   *
   * The store comparison is the interesting one — it is the same mismatch the shell relinks at startup,
   * so seeing it here means the relink did not take effect (or the app has not been restarted since).
   */
  diagnose(): readonly ConflictFinding[] {
    const store = readStoreFacts(this.#options.runtimeRoot, this.#options.profileDir)
    // marker 的位置跟着 profile 走（`<profile>/.market/disabled.json`，与 sources.json 同一层），
    // 诊断靠它把「已停用」和「未登记」分开说。
    return diagnoseConflicts(readConflictWorld(this.#options.profileDir, { store, disabled: [...readDisabledNames(this.#options.profileDir)] }))
  }
  /** Append one entry to the action log, if file logging is configured. */
  #record(entry: MarketLogEntry): void {
    const dir = this.#options.logDir
    if (dir === undefined) return
    appendMarketLog(dir, entry)
  }
}
/** How one installed plugin compares to the registry. */
export interface MarketUpdateStatus {
  readonly name: string
  /** Installed version when known (converted plugins), otherwise what the profile declares. */
  readonly current: string
  /** Latest version the registry reports, when it could be determined. */
  readonly latest?: string
  readonly hasUpdate: boolean
  /** `registry` and `agent-plugin` can be compared; anything else cannot. */
  readonly source: 'registry' | 'agent-plugin' | 'other'
  /** Why it could not be compared, or what went wrong while checking. */
  readonly reason?: string
}

/**
 * Classify a dependency spec by whether a registry version can be compared against it.
 *
 * A registry spec is a version or a version range (`1.2.3`, `^1.2.3`, `~1.2.3`, `>=1.2.3`).
 * `link:`/`file:` point at a checkout and `github:`/`git+…` at a revision: neither has a "latest"
 * to compare with. A `file:` package may still be checkable through its recorded converted source;
 * `specSource` only classifies the spec itself.
 */
export function specSource(spec: string): 'registry' | 'other' {
  const trimmed = spec.trim()
  if (trimmed === '') return 'other'
  if (/^(link|file|portal|workspace|git|git\+|https?):/iu.test(trimmed)) return 'other'
  const rest = stripRangePrefix(trimmed)
  const first = rest.slice(0, 1)
  return first >= '0' && first <= '9' ? 'registry' : 'other'
}

/**
 * Drop the range decoration a version spec may carry, so the first digit is where a version starts.
 *
 * Written as a scan rather than a character-class regex on purpose: this file is edited by scripts as
 * often as by hand, and a `\\d`/`\\s` that survives one escaping layer too many silently turns a
 * working classifier into "everything is incomparable".
 *
 * @param spec - A dependency spec such as `^1.2.3`, `>=2.0.0` or `v1.0.0`.
 * @returns The spec without leading `^ ~ > < = v` and spaces.
 */
export function stripRangePrefix(spec: string): string {
  const decoration = '^~><=vV '
  let index = 0
  while (index < spec.length && decoration.includes(spec.slice(index, index + 1))) index += 1
  return spec.slice(index)
}

/**
 * Compare two versions the way a user reads them: numerically, release over prerelease.
 *
 * Deliberately small — this only decides whether to *offer* an update, and a wrong "yes" costs one
 * click, while a wrong "no" is the failure mode worth avoiding. Build metadata is ignored (as in
 * semver) and a missing part counts as zero (`1.2` == `1.2.0`).
 */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string) => {
    const [core = '', pre = ''] = value.trim().replace(/^v/u, '').split('-', 2)
    const parts = core.split('.').map(part => Number.parseInt(part, 10))
    return { parts: [0, 1, 2].map(index => Number.isFinite(parts[index]) ? (parts[index] as number) : 0), pre }
  }
  const a = parse(left); const b = parse(right)
  for (let index = 0; index < 3; index++) {
    if (a.parts[index] !== b.parts[index]) return (a.parts[index] as number) > (b.parts[index] as number) ? 1 : -1
  }
  if (a.pre === b.pre) return 0
  if (a.pre === '') return 1
  if (b.pre === '') return -1
  return a.pre.localeCompare(b.pre)
}

/** The version a packument calls latest, if it says so. */
function latestVersion(document: unknown): string | undefined {
  if (document === null || typeof document !== 'object') return undefined
  const latest = (document as { 'dist-tags'?: { latest?: unknown } })[ 'dist-tags' ]?.latest
  return typeof latest === 'string' && latest !== '' ? latest : undefined
}
/**
 * How long an interactive registry search may take before it is reported as a failure.
 *
 * Bounded on purpose: the window disables its button while a search is in flight, so a search that
 * never settles leaves the whole view stuck. A deadline turns that into an ordinary, explainable
 * failure the user can retry.
 */
const SEARCH_DEADLINE_MS = 25_000

/** Resolve with `work`, or reject with `message` once `ms` have passed. */
function withDeadline<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(message)) }, ms)
    work.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))) },
    )
  })
}

/**
 * Read the two store facts a mismatch needs, each best-effort.
 *
 * `modulesMajor` comes from the profile's `node_modules/.modules.yaml` (pnpm writes the store it used);
 * `pnpmMajor` from the bundled pnpm's own version. Either missing means "cannot tell", and the
 * diagnosis must then stay silent rather than guess.
 */
function readStoreFacts(runtimeRoot: string, profileDir: string): StoreFacts {
  let modulesMajor: string | undefined
  try {
    const match = /store\/v(\d+)/u.exec(readFileSync(join(profileDir, 'node_modules', '.modules.yaml'), 'utf8'))
    if (match?.[1] !== undefined) modulesMajor = match[1]
  } catch {
    // No modules file yet: nothing to compare against.
  }
  let pnpmMajor: string | undefined
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(runtimeRoot, 'node_modules', 'pnpm', 'package.json'), 'utf8'))
    const version = (manifest as { version?: unknown }).version
    if (typeof version === 'string' && version !== '') pnpmMajor = version.split('.')[0]
  } catch {
    // Bundled pnpm's version unreadable: skip the comparison.
  }
  return {
    ...(modulesMajor === undefined ? {} : { modulesMajor }),
    ...(pnpmMajor === undefined ? {} : { pnpmMajor }),
  }
}
