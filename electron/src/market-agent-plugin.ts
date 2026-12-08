/**
 * Turn a GitHub Agent Plugins repository into an installable DSH bundle.
 *
 * The market's GitHub path admits only repositories whose `package.json` declares
 * `dsh.bundle.patch`. Agent Plugins repositories (EGM is the measured example) have no such
 * manifest: they ship `plugin.json` plus `skills/`, `agents/` and `resources/`. This module
 * closes that gap without making the shell execute upstream code:
 *
 *   1. read `plugin.json` (or `.claude-plugin/plugin.json`) over raw.githubusercontent;
 *   2. download the codeload tar.gz for the same ref;
 *   3. extract it with a small, bounded tar reader (no tar dependency, no path escapes);
 *   4. run the existing converter and `pnpm pack` into a **stable cache directory**.
 *
 * The tarball must stay outside the OS temp directory: pnpm records a local tarball as
 * `file:<absolute path>`, so a temp file that disappears leaves a profile that cannot reinstall.
 */

import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'

import { convertAgentPlugin, type ConvertReport } from './agent-plugin-convert.ts'
import { githubRawUrl, type GithubSource } from './market-github.ts'

/** Refuse to download more than this from codeload; EGM is ~2 MB. */
export const GITHUB_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024
/** Refuse to write more than this from one archive (gzip bombs / pathological repos). */
export const EXTRACT_MAX_BYTES = 256 * 1024 * 1024
/** Refuse archives with more files than this. */
const EXTRACT_MAX_FILES = 20_000

/** The fields the market needs from an Agent Plugins manifest. */
export interface AgentPluginManifest {
  readonly name: string
  readonly version?: string
  readonly description?: string
}

/** A manifest plus where it came from. */
export interface AgentPluginRef extends AgentPluginManifest {
  readonly source: GithubSource
}

/** What `pnpm pack` produced. */
export interface PackResult {
  readonly code: number | null
  readonly output: string
}

/** Everything needed to turn one repository into a tarball. */
export interface PrepareAgentPluginOptions {
  readonly source: AgentPluginRef
  /** Stable directory for converted packages; the tarballs here are referenced by the profile. */
  readonly cacheDir: string
  /** Injected for tests. */
  readonly fetchArchive?: (url: string) => Promise<Uint8Array>
  /** Injected for tests; production passes the bundled node + pnpm. */
  readonly pack?: (directory: string, destination: string) => Promise<PackResult>
  /** Injected for tests. */
  readonly convert?: typeof convertAgentPlugin
  /** Deterministic work-directory suffix for tests. */
  readonly now?: number
}

/** A converted and packed bundle, still on disk. */
export interface PreparedAgentPlugin {
  readonly report: ConvertReport
  readonly tarball: string
  readonly workDir: string
}

/**
 * Recognise an Agent Plugins manifest without accepting arbitrary `package.json` files.
 *
 * A bare `name` is not enough: many ordinary npm repositories have one. Requiring one of the
 * Agent Plugins shape markers (declared skills/agents, an `extensions` block, or a schema) keeps
 * "this repo happens to have a plugin.json" from silently becoming "convert it".
 */
export function readAgentPluginManifest(manifest: unknown): AgentPluginManifest | undefined {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) return undefined
  const record = manifest as Record<string, unknown>
  const name = typeof record.name === 'string' ? record.name.trim() : ''
  if (name === '' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name)) return undefined
  const extensions = record.extensions
  const shaped =
    Array.isArray(record.skills) ||
    Array.isArray(record.agents) ||
    (extensions !== null && typeof extensions === 'object' && !Array.isArray(extensions) && Object.keys(extensions).length > 0) ||
    typeof record.$schema === 'string'
  if (!shaped) return undefined
  const version = typeof record.version === 'string' && record.version.trim() !== '' ? record.version.trim() : undefined
  const description = typeof record.description === 'string' && record.description.trim() !== '' ? record.description.trim() : undefined
  return { name, ...(version === undefined ? {} : { version }), ...(description === undefined ? {} : { description }) }
}

/**
 * Read `plugin.json` (then `.claude-plugin/plugin.json`) for a repository.
 *
 * A 404 on one path is expected for the other layout; anything else (network, proxy, bad JSON) is
 * treated as "not convertible" so the caller can keep the original `package.json` explanation.
 */
export async function inspectAgentPlugin(
  getJson: (url: string) => Promise<unknown>,
  source: GithubSource,
): Promise<AgentPluginRef | undefined> {
  if (source.tarball !== undefined) return undefined
  for (const file of ['plugin.json', '.claude-plugin/plugin.json']) {
    try {
      const parsed = readAgentPluginManifest(await getJson(githubRawUrl(source, file)))
      if (parsed !== undefined) return { ...parsed, source }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/404|not found/iu.test(message)) return undefined
    }
  }
  return undefined
}

/** The codeload archive URL for a repository, or `undefined` for a release tarball. */
export function githubArchiveUrl(source: GithubSource): string | undefined {
  if (source.tarball !== undefined) return undefined
  const ref = source.ref ?? 'HEAD'
  const encodedRef = ref.split('/').filter(part => part !== '').map(part => encodeURIComponent(part)).join('/')
  return `https://codeload.github.com/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/tar.gz/${encodedRef}`
}

/** Download a codeload archive with a hard byte cap. */
export async function downloadGithubArchive(url: string, fetchImpl: typeof fetch = fetch): Promise<Uint8Array> {
  const response = await fetchImpl(url, {
    redirect: 'follow',
    headers: { 'user-agent': 'dsh-desktop-market/1.0 (+https://github.com/gzhBigger/deepseek-harness-desktop)' },
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) throw new Error(`下载 GitHub 仓库失败：HTTP ${String(response.status)} ${response.statusText}`.trim())
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > GITHUB_ARCHIVE_MAX_BYTES) {
    throw new Error(`GitHub 仓库压缩包超过 ${String(Math.round(GITHUB_ARCHIVE_MAX_BYTES / 1024 / 1024))} MB，已拒绝下载`)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.byteLength > GITHUB_ARCHIVE_MAX_BYTES) {
    throw new Error(`GitHub 仓库压缩包超过 ${String(Math.round(GITHUB_ARCHIVE_MAX_BYTES / 1024 / 1024))} MB，已拒绝下载`)
  }
  return bytes
}

/** A NUL-terminated tar header field. */
function cString(buffer: Buffer, start: number, length: number): string {
  const slice = buffer.subarray(start, start + length)
  const zero = slice.indexOf(0)
  return slice.subarray(0, zero < 0 ? slice.length : zero).toString('utf8')
}

/** Parse octal and base-256 tar sizes. */
function tarNumber(field: Buffer): number {
  const text = field.toString('utf8').replace(/\u0000.*$/u, '').trim()
  if (text === '') return 0
  if (/^[0-7]+$/u.test(text)) return Number.parseInt(text, 8)
  if ((field[0] ?? 0) & 0x80) {
    let value = 0
    for (const byte of field) value = value * 256 + byte
    return value
  }
  return 0
}

/** `path=...` out of a PAX extended header. */
function paxPath(data: Buffer): string | undefined {
  const text = data.toString('utf8')
  let offset = 0
  while (offset < text.length) {
    const space = text.indexOf(' ', offset)
    if (space < 0) return undefined
    const length = Number.parseInt(text.slice(offset, space), 10)
    if (!Number.isFinite(length) || length <= 0) return undefined
    const record = text.slice(space + 1, offset + length).replace(/\n$/u, '')
    const equals = record.indexOf('=')
    if (equals > 0 && record.slice(0, equals) === 'path') return record.slice(equals + 1)
    offset += length
  }
  return undefined
}

/**
 * Strip GitHub's single archive root and reject anything that could escape the destination.
 *
 * @returns A relative POSIX path, or `undefined` for the root directory / unsafe entries.
 */
function safeRelativePath(raw: string): string | undefined {
  const normalized = raw.replace(/\\/gu, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) return undefined
  const parts = normalized.split('/').filter(part => part !== '' && part !== '.')
  if (parts.length < 2) return undefined
  const root = parts[0]
  const rest = parts.slice(1)
  if (root === '..' || rest.some(part => part === '..')) return undefined
  return rest.join('/')
}

/**
 * Extract a GitHub tar.gz into `destination`.
 *
 * Only regular files and directories are written. Symlinks and hardlinks are skipped: a symlink
 * could point outside the extracted tree even when its name looks harmless. Every path is resolved
 * under `destination` as a second line of defence.
 */
export async function extractGithubArchive(archive: Uint8Array, destination: string): Promise<void> {
  const tar = gunzipSync(archive, { maxOutputLength: EXTRACT_MAX_BYTES + 1024 * 1024 })
  const root = resolve(destination)
  let offset = 0
  let files = 0
  let total = 0
  let longName: string | undefined
  let paxName: string | undefined
  await mkdir(root, { recursive: true })
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const size = tarNumber(header.subarray(124, 136))
    const type = String.fromCharCode(header[156] ?? 0)
    const dataStart = offset + 512
    if (size < 0 || dataStart + size > tar.length) throw new Error('GitHub 压缩包的 tar 头损坏（长度越界）')
    const data = tar.subarray(dataStart, dataStart + size)
    if (type === 'L') {
      longName = cString(data, 0, data.length)
    } else if (type === 'x') {
      paxName = paxPath(data) ?? paxName
    } else if (type === '0' || type === '\0') {
      const headerName = cString(header, 0, 100)
      const prefix = cString(header, 345, 155)
      const raw = longName ?? paxName ?? (prefix === '' ? headerName : `${prefix}/${headerName}`)
      longName = undefined
      paxName = undefined
      const relative = safeRelativePath(raw)
      if (relative !== undefined) {
        total += size
        if (total > EXTRACT_MAX_BYTES) throw new Error('GitHub 仓库解压后体积过大，已停止')
        files += 1
        if (files > EXTRACT_MAX_FILES) throw new Error('GitHub 仓库文件数过多，已停止')
        const target = resolve(root, relative)
        if (target !== root && !target.startsWith(root + sep)) throw new Error('GitHub 压缩包包含越界路径')
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, data)
      }
    } else {
      longName = undefined
      paxName = undefined
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }
}

/** Directory names cannot carry slashes or shell metacharacters. */
function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/gu, '-').replace(/^-+|-+$/gu, '') || 'agent-plugin'
}

/**
 * Download, convert, and pack one Agent Plugins repository.
 *
 * The work directory is kept after success because the profile stores an absolute `file:` spec
 * pointing at the tarball inside it. It is removed only when a step fails.
 */
export async function prepareAgentPluginBundle(options: PrepareAgentPluginOptions): Promise<PreparedAgentPlugin> {
  const archiveUrl = githubArchiveUrl(options.source.source)
  if (archiveUrl === undefined) {
    throw new Error('发布页的 .tgz 不是仓库源码，无法自动转换；请填仓库地址（owner/repo 或 https://github.com/owner/repo）')
  }
  const version = options.source.version ?? '0.0.0'
  const stamp = options.now === undefined ? `${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}` : String(options.now)
  const workDir = join(options.cacheDir, `${safeSegment(options.source.name)}-${safeSegment(version)}-${stamp}`)
  const sourceDir = join(workDir, 'source')
  const outDir = join(workDir, 'bundle')
  const packDir = join(workDir, 'pack')
  await mkdir(options.cacheDir, { recursive: true })
  await rm(workDir, { recursive: true, force: true })
  await mkdir(workDir, { recursive: true })
  try {
    const bytes = await (options.fetchArchive ?? downloadGithubArchive)(archiveUrl)
    await extractGithubArchive(bytes, sourceDir)
    const convert = options.convert ?? convertAgentPlugin
    const report = await convert({ sourceDir, outDir, packageName: options.source.name, force: true })
    if (options.pack === undefined) throw new Error('没有配置 pnpm 打包器，无法生成可安装的 tgz')
    await mkdir(packDir, { recursive: true })
    const packed = await options.pack(outDir, packDir)
    if (packed.code !== 0) {
      const tail = packed.output.split(/\r?\n/u).filter(line => line.trim() !== '').slice(-8).join('\n')
      throw new Error(`打包转换结果失败（pnpm 退出码 ${String(packed.code)}）${tail === '' ? '' : `：\n${tail}`}`)
    }
    const tarballs = (await readdir(packDir)).filter(file => file.endsWith('.tgz')).sort()
    const tarball = tarballs[0]
    if (tarball === undefined) throw new Error('pnpm pack 没有生成 .tgz 文件')
    return { report, tarball: join(packDir, tarball), workDir }
  } catch (error) {
    await rm(workDir, { recursive: true, force: true })
    throw error
  }
}
