/**
 * Convert an Agent Plugins / Claude plugin tree into an installable DSH bundle.
 *
 * The output is a normal profile bundle: package.json declares `dsh.bundle.patch`,
 * cordis.patch.yml inserts the plugin, and index.js registers the source package's
 * skills through `ctx.skills.register()` at activation. Nothing from the source
 * package is executed: index.js is a fixed template and the copied markdown is data.
 *
 * Usage: see electron/scripts/convert-agent-plugin.mjs
 */

import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse as parseYaml } from 'yaml'

/** Bump when the emitted package layout or index.js template changes. */
export const CONVERTER_VERSION = '0.1.1'

/** Agent Plugins substitutes this in skill and agent bodies. */
const PLUGIN_ROOT_TOKEN = '${CLAUDE_PLUGIN_ROOT}'
const PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/u
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const SKIP_NAMES = new Set(['.git', 'node_modules', '.DS_Store'])

export interface ConvertOptions {
  /** Agent Plugins / Claude plugin directory. */
  sourceDir: string
  /** Destination for the generated bundle; must not exist unless `force` is set. */
  outDir: string
  /** Override the generated npm package name. */
  packageName?: string
  /** Prefix every converted skill name, for example `egm-`. */
  skillPrefix?: string
  /** Overwrite an existing output directory. */
  force?: boolean
  /** Deterministic timestamp for tests. */
  now?: string
  /** Emit the router skill that lists converted workflows and personas. */
  router?: boolean
  /** Explicit manifest path, relative to `sourceDir`. */
  manifestPath?: string
}

export interface ConvertedSkillReport {
  name: string
  sourceName: string
  entry: string
  description: string
  modelInvocable: boolean
  userInvocable: boolean
}

export interface ConvertReport {
  packageName: string
  version: string
  sourceDir: string
  outDir: string
  skills: ConvertedSkillReport[]
  agents: string[]
  copied: string[]
  warnings: string[]
  unsupported: string[]
  files: number
  bytes: number
}

interface ManifestInfo {
  path: string
  label: string
  data: Record<string, unknown>
  raw: string
}

interface SourceSkill {
  relativeDir: string
  entry: string
  name: string
  description: string
  whenToUse?: string
  modelInvocable: boolean
  userInvocable: boolean
}

interface CopySink {
  files: number
  bytes: number
  warnings: string[]
}

/** Convert one plugin directory into a DSH bundle directory. */
export async function convertAgentPlugin(options: ConvertOptions): Promise<ConvertReport> {
  const sourceDir = resolve(options.sourceDir)
  const outDir = resolve(options.outDir)
  const warnings: string[] = []
  const unsupported: string[] = []

  if (sourceDir === outDir) throw new Error('sourceDir 与 outDir 不能相同')
  if (isInside(sourceDir, outDir)) throw new Error(`outDir 不能位于 sourceDir 内：${outDir}`)

  if (await pathExists(outDir)) {
    if (options.force !== true) throw new Error(`输出目录已存在：${outDir}（用 force 覆盖）`)
    await rm(outDir, { recursive: true, force: true })
  }
  await mkdir(outDir, { recursive: true })

  const manifest = await readManifest(sourceDir, options.manifestPath)
  const secondary =
    manifest.label === 'plugin.json' ? await readOptionalManifest(sourceDir, '.claude-plugin/plugin.json') : undefined

  const displayName = stringOf(manifest.data.displayName) ?? stringOf(manifest.data.name) ?? 'converted-plugin'
  const rawName = stringOf(manifest.data.name) ?? 'converted-plugin'
  const packageName = options.packageName ?? rawName.toLowerCase().replace(/[^a-z0-9-._~@/]/gu, '-')
  if (!PACKAGE_NAME.test(packageName)) throw new Error(`不是合法的 npm 包名：${packageName}`)

  const version = stringOf(manifest.data.version)
  const safeVersion = version !== undefined && /^\d+\.\d+\.\d+(?:[-+].*)?$/u.test(version) ? version : '0.0.0'
  if (safeVersion !== version) warnings.push(`清单版本 "${version ?? ''}" 不是 semver，已写为 0.0.0`)

  const declaredSkills = pickDeclared(manifest.data.skills, secondary?.skills)
  const declaredAgents = pickDeclared(manifest.data.agents, secondary?.agents)

  const skills = await discoverSkills(sourceDir, declaredSkills, options.skillPrefix ?? '', warnings)
  if (skills.length === 0) warnings.push('没有找到任何 skill：输出包只包含 agent persona 文件和资源')

  for (const rel of ['hooks', 'commands', 'scripts', 'adapters']) {
    if (await isDirectory(join(sourceDir, rel))) {
      unsupported.push(`${rel}/：转换器不执行上游代码，未复制`)
    }
  }
  for (const rel of ['.mcp.json', 'mcp.json']) {
    if (await isFile(join(sourceDir, rel))) unsupported.push(`${rel}：MCP server 需要在 DSH 里单独配置`)
  }

  const copiedRoots = new Set<string>(skills.map((skill) => skill.relativeDir))
  if ((await isDirectory(join(sourceDir, 'agents'))) || declaredAgents.length > 0) copiedRoots.add('agents')
  for (const dir of ['resources', 'docs', 'assets']) {
    if (await isDirectory(join(sourceDir, dir))) copiedRoots.add(dir)
  }
  for (const file of ['LICENSE', 'README.md', 'NOTICE']) {
    if (await isFile(join(sourceDir, file))) copiedRoots.add(file)
  }
  copiedRoots.add('plugin.json')
  await assertNoRuntimeReferences(sourceDir, skills, declaredAgents, copiedRoots)

  const sink: CopySink = { files: 0, bytes: 0, warnings }
  const copiedDirs = new Set<string>()
  const copiedFiles = new Set<string>()

  for (const dir of new Set(skills.map((skill) => skill.relativeDir))) {
    await copyTree(sourceDir, outDir, dir, sink)
    copiedDirs.add(dir)
  }

  let agents: string[] = []
  if (await isDirectory(join(sourceDir, 'agents'))) {
    await copyTree(sourceDir, outDir, 'agents', sink)
    copiedDirs.add('agents')
    agents = (await readdir(join(outDir, 'agents'), { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => `agents/${entry.name}`)
      .sort()
    if (declaredAgents.length > 0) {
      warnings.push('使用 agents/ 原文件；清单里的 .claude-plugin/agents/* 适配文件未复制')
    }
  } else if (declaredAgents.length > 0) {
    await mkdir(join(outDir, 'agents'), { recursive: true })
    for (const declared of declaredAgents) {
      const path = resolve(sourceDir, declared)
      if (!isInside(sourceDir, path) || !(await isFile(path))) {
        warnings.push(`清单里的 agent 不存在：${declared}`)
        continue
      }
      const target = `agents/${basename(path)}`
      await copyFile(path, join(outDir, target))
      sink.files += 1
      sink.bytes += (await stat(path)).size
      copiedFiles.add(target)
      agents.push(target)
    }
  }
  if (agents.length > 0) {
    warnings.push('agents/*.md 作为 persona 文件复制，未注册为命名 agent（DSH 的 subagent 没有 persona 参数）')
  }

  for (const dir of ['resources', 'docs', 'assets']) {
    if (await isDirectory(join(sourceDir, dir))) {
      await copyTree(sourceDir, outDir, dir, sink)
      copiedDirs.add(dir)
    }
  }

  for (const file of ['LICENSE', 'README.md', 'NOTICE']) {
    if (await isFile(join(sourceDir, file))) {
      await copyFile(join(sourceDir, file), join(outDir, file))
      copiedFiles.add(file)
    }
  }
  await copyFile(manifest.path, join(outDir, 'plugin.json'))
  copiedFiles.add('plugin.json')

  const router = options.router === false ? null : buildRouter(displayName, manifest, skills, agents, packageName)
  const pluginId = packageName.replace(/^@/u, '').replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '') || 'converted-plugin'
  const sourceLabel = `converted:${packageName}`
  const digest = createHash('sha256').update(manifest.raw).digest('hex')

  const topLevel = new Set<string>()
  for (const dir of copiedDirs) topLevel.add(dir.split('/')[0] ?? dir)
  for (const file of copiedFiles) topLevel.add(file.split('/')[0] ?? file)
  topLevel.add('index.js')
  topLevel.add('cordis.patch.yml')
  topLevel.add('package.json')

  const files = [...topLevel].filter((entry) => entry !== '').sort()

  await writeFile(
    join(outDir, 'index.js'),
    renderIndex({ pluginId, packageName, sourceLabel, skills, router }),
    'utf8',
  )
  await writeFile(
    join(outDir, 'cordis.patch.yml'),
    [
      '# Generated by dsh-agent-plugin-convert; do not edit by hand.',
      '- insert:',
      `    - id: ${JSON.stringify(pluginId)}`,
      `      name: ${JSON.stringify(packageName)}`,
      '',
    ].join('\n'),
    'utf8',
  )

  const packageJson = {
    name: packageName,
    version: safeVersion,
    description: stringOf(manifest.data.description) ?? `Converted from ${manifest.label}`,
    license: stringOf(manifest.data.license) ?? 'UNLICENSED',
    private: true,
    type: 'module',
    main: './index.js',
    exports: {
      '.': './index.js',
      './package.json': './package.json',
    },
    files,
    dsh: {
      bundle: { patch: './cordis.patch.yml' },
      converted: {
        converter: 'dsh-agent-plugin-convert',
        converterVersion: CONVERTER_VERSION,
        source: stringOf(manifest.data.repository) ?? stringOf(manifest.data.homepage) ?? sourceDir,
        manifest: manifest.label,
        manifestSha256: digest,
        convertedAt: options.now ?? new Date().toISOString(),
        skills: skills.map((skill) => ({
          name: skill.name,
          entry: skill.entry,
          modelInvocable: skill.modelInvocable,
        })),
        agents,
        unsupported,
      },
    },
  }
  await writeFile(join(outDir, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8')

  const disabled = skills.filter((skill) => !skill.modelInvocable).length
  if (disabled > 0) {
    warnings.push(`${disabled} 个技能声明 disable-model-invocation，已注册为 modelInvocable:false；路由器技能负责发现`)
  }

  const stats = await walkStats(outDir)
  return {
    packageName,
    version: safeVersion,
    sourceDir,
    outDir,
    skills: skills.map((skill) => ({
      name: skill.name,
      sourceName: skill.name,
      entry: skill.entry,
      description: skill.description,
      modelInvocable: skill.modelInvocable,
      userInvocable: skill.userInvocable,
    })),
    agents,
    copied: [...copiedDirs, ...copiedFiles].sort(),
    warnings,
    unsupported,
    files: stats.files,
    bytes: stats.bytes,
  }
}

/**
 * Register every converted skill, plus one routing skill that tells the model where the
 * plugin root is and which workflow file to read. All paths are token-relative so the
 * package keeps working after pnpm copies it into a profile.
 */
function renderIndex(input: {
  pluginId: string
  packageName: string
  sourceLabel: string
  skills: SourceSkill[]
  router: { name: string; description: string; content: string } | null
}): string {
  const skillData = input.skills.map((skill) => ({
    name: skill.name,
    description: skill.description,
    ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
    entry: skill.entry,
    invocation: { modelInvocable: skill.modelInvocable, userInvocable: skill.userInvocable },
  }))
  const routerData =
    input.router === null
      ? null
      : {
          name: input.router.name,
          description: input.router.description,
          content: input.router.content,
          invocation: { modelInvocable: true, userInvocable: true },
        }

  return [
    '/**',
    ` * Generated by dsh-agent-plugin-convert ${CONVERTER_VERSION} from ${input.packageName}.`,
    ' * Do not edit by hand: re-run the converter when the source plugin changes.',
    ' */',
    "import { readFileSync } from 'node:fs'",
    "import { dirname, join } from 'node:path'",
    "import { fileURLToPath } from 'node:url'",
    '',
    `export const name = ${JSON.stringify(input.pluginId)}`,
    "export const inject = ['skills']",
    '',
    'const ROOT = dirname(fileURLToPath(import.meta.url))',
    `const PLUGIN_ROOT_TOKEN = ${JSON.stringify(PLUGIN_ROOT_TOKEN)}`,
    `const SOURCE = ${JSON.stringify(input.sourceLabel)}`,
    `const SKILLS = ${JSON.stringify(skillData, null, 2)}`,
    `const ROUTER = ${JSON.stringify(routerData, null, 2)}`,
    '',
    'function bodyOf(entry) {',
    "  const raw = readFileSync(join(ROOT, entry), 'utf8')",
    "  const withoutFrontmatter = raw.replace(/^---\\r?\\n[\\s\\S]*?\\r?\\n---\\r?\\n?/u, '')",
    '  return withoutFrontmatter.split(PLUGIN_ROOT_TOKEN).join(ROOT)',
    '}',
    '',
    'function register(ctx, skill) {',
    '  const definition = {',
    '    name: skill.name,',
    '    description: skill.description,',
    '    content: bodyOf(skill.entry),',
    '    path: join(ROOT, skill.entry),',
    '    source: SOURCE,',
    '    invocation: skill.invocation,',
    "    resourceBase: { kind: 'directory', path: ROOT },",
    '  }',
    '  if (skill.whenToUse !== undefined) definition.whenToUse = skill.whenToUse',
    '  return ctx.skills.register(definition)',
    '}',
    '',
    'export function apply(ctx) {',
    '  for (const skill of SKILLS) {',
    '    ctx.effect(() => register(ctx, skill))',
    '  }',
    '  if (ROUTER !== null) {',
    '    ctx.effect(() =>',
    '      ctx.skills.register({',
    '        name: ROUTER.name,',
    '        description: ROUTER.description,',
    '        content: ROUTER.content.split(PLUGIN_ROOT_TOKEN).join(ROOT),',
    '        source: SOURCE,',
    '        invocation: ROUTER.invocation,',
    "        resourceBase: { kind: 'directory', path: ROOT },",
    '      }),',
    '    )',
    '  }',
    '}',
    '',
  ].join('\n')
}

function buildRouter(
  displayName: string,
  manifest: ManifestInfo,
  skills: SourceSkill[],
  agents: string[],
  packageName: string,
): { name: string; description: string; content: string } | null {
  if (skills.length === 0 && agents.length === 0) return null
  const base = normalizeSkillName(stringOf(manifest.data.name) ?? packageName.split('/').at(-1) ?? 'plugin')
  const used = new Set(skills.map((skill) => skill.name))
  let name = base
  while (used.has(name)) name = `${name}-router`

  const lines = [
    `# ${displayName}`,
    '',
    `Converted from \`${manifest.label}\` by dsh-agent-plugin-convert ${CONVERTER_VERSION}.`,
    `Plugin root: ${PLUGIN_ROOT_TOKEN}`,
    '',
    `In every file under this plugin, ${PLUGIN_ROOT_TOKEN} means the absolute path above. Replace that token before reading a referenced file.`,
    '',
    '## Workflows',
  ]
  if (skills.length === 0) lines.push('- (none)')
  for (const skill of skills) {
    lines.push(`- \`${skill.name}\` — ${truncate(skill.description, 200)} (\`${skill.entry}\`)`)
  }
  lines.push('', '## Reviewer personas')
  if (agents.length === 0) lines.push('- (none)')
  for (const agent of agents) lines.push(`- \`${agent}\``)
  lines.push(
    '',
    'Workflows declare disable-model-invocation, so when the user asks for one, read its SKILL.md path directly and follow it. Reviewer personas are meant to run in fresh-context subagents; pass the absolute persona path and the document standard path.',
  )

  return {
    name,
    description: truncate(stringOf(manifest.data.description) ?? `${displayName} workflows and personas`, 180),
    content: lines.join('\n'),
  }
}

async function discoverSkills(
  sourceDir: string,
  declared: string[],
  prefix: string,
  warnings: string[],
): Promise<SourceSkill[]> {
  const files: string[] = []
  if (declared.length > 0) {
    for (const item of declared) {
      const path = resolve(sourceDir, item)
      if (!isInside(sourceDir, path) || !(await pathExists(path))) {
        warnings.push(`清单里的 skill 不存在：${item}`)
        continue
      }
      if (await isDirectory(path)) files.push(join(path, 'SKILL.md'))
      else files.push(path)
    }
  } else {
    const skillsDir = join(sourceDir, 'skills')
    if (await isDirectory(skillsDir)) {
      for (const entry of await readdir(skillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const file = join(skillsDir, entry.name, 'SKILL.md')
        if (await isFile(file)) files.push(file)
      }
    }
  }
  files.sort()

  const skills: SourceSkill[] = []
  const seen = new Set<string>()
  for (const file of files) {
    if (!(await isFile(file))) {
      warnings.push(`找不到 SKILL.md：${file}`)
      continue
    }
    const entry = relativeToPosix(sourceDir, file)
    if (entry === undefined) throw new Error(`skill 文件逃出了源目录：${file}`)
    const raw = await readFile(file, 'utf8')
    const parsed = splitFrontmatter(raw)
    const sourceName = stringOf(parsed.data.name) ?? basename(dirname(file))
    const name = normalizeSkillName(`${prefix}${sourceName}`)
    if (seen.has(name)) throw new Error(`skill 名重复：${name}（来自 ${entry}）`)
    seen.add(name)
    if (name !== `${prefix}${sourceName}`) warnings.push(`skill 名 "${prefix}${sourceName}" 已规范化为 "${name}"`)

    const description = stringOf(parsed.data.description) ?? fallbackDescription(parsed.body)
    if (description === '') throw new Error(`skill ${entry} 缺少 description`)
    const whenToUse = stringOf(parsed.data.when_to_use) ?? stringOf(parsed.data.whenToUse)
    const modelInvocable = !(isTrue(parsed.data['disable-model-invocation']) || isTrue(parsed.data.disable_model_invocation))
    const userInvocable = !isFalse(parsed.data['user-invocable'])

    const relativeDir = dirname(entry)
    if (relativeDir === '.') throw new Error(`skill 不能放在包根：${entry}`)
    skills.push({
      relativeDir,
      entry,
      name,
      description,
      ...(whenToUse === undefined ? {} : { whenToUse }),
      modelInvocable,
      userInvocable,
    })
  }
  return skills
}

function splitFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(text)
  if (match === null) return { data: {}, body: text }
  let data: Record<string, unknown> = {}
  try {
    const parsed: unknown = parseYaml(match[1] ?? '')
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>
    }
  } catch (error) {
    throw new Error(`skill frontmatter 不是合法 YAML：${messageOf(error)}`)
  }
  return { data, body: text.slice((match[0] ?? '').length) }
}

async function readManifest(sourceDir: string, explicit?: string): Promise<ManifestInfo> {
  const candidates = explicit === undefined ? ['plugin.json', '.claude-plugin/plugin.json'] : [explicit]
  for (const candidate of candidates) {
    const path = resolve(sourceDir, candidate)
    if (!isInside(sourceDir, path)) throw new Error(`清单路径逃出了源目录：${candidate}`)
    if (!(await isFile(path))) continue
    const raw = await readFile(path, 'utf8')
    let data: unknown
    try {
      data = JSON.parse(raw)
    } catch (error) {
      throw new Error(`${candidate} 不是合法 JSON：${messageOf(error)}`)
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new Error(`${candidate} 必须是一个 JSON 对象`)
    }
    return {
      path,
      label: relativeToPosix(sourceDir, path) ?? candidate,
      data: data as Record<string, unknown>,
      raw,
    }
  }
  throw new Error(`不是 Agent Plugins/Claude 插件目录：找不到 ${candidates.join(' 或 ')}`)
}

async function readOptionalManifest(sourceDir: string, rel: string): Promise<Record<string, unknown> | undefined> {
  const path = join(sourceDir, rel)
  if (!(await isFile(path))) return undefined
  try {
    const data: unknown = JSON.parse(await readFile(path, 'utf8'))
    return typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

const RUNTIME_REFERENCE =
  /(?<![A-Za-z0-9_./-])(?:\$\{CLAUDE_PLUGIN_ROOT\}\/)?(?:\.\.\/|\.\/)*(?:scripts|hooks|commands|adapters)\/[^\s"'<>()\[\]\x60]+/gu
const MCP_REFERENCE =
  /(?<![A-Za-z0-9_./-])(?:\$\{CLAUDE_PLUGIN_ROOT\}\/)?(?:\.\.\/|\.\/)*\.?mcp\.json\b/gu

async function assertNoRuntimeReferences(
  sourceDir: string,
  skills: SourceSkill[],
  declaredAgents: string[],
  copiedRoots: ReadonlySet<string>,
): Promise<void> {
  const files = new Set<string>(skills.map((skill) => skill.entry))
  for (const rel of await collectAgentMarkdown(sourceDir, declaredAgents)) files.add(rel)
  const missing: Array<{ file: string; line: number; reference: string }> = []
  for (const rel of [...files].sort()) {
    const absolute = resolve(sourceDir, rel)
    if (!isInside(sourceDir, absolute) || !(await isFile(absolute))) continue
    const lines = (await readFile(absolute, 'utf8')).split(/\r?\n/u)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      for (const pattern of [RUNTIME_REFERENCE, MCP_REFERENCE]) {
        for (const match of line.matchAll(pattern)) {
          const target = await resolveRuntimeReference(sourceDir, rel, match[0])
          if (target === undefined) continue
          const targetRel = relativeToPosix(sourceDir, target)
          if (targetRel === undefined || isUnderAny(targetRel, copiedRoots)) continue
          missing.push({ file: rel, line: index + 1, reference: match[0] })
        }
      }
    }
  }
  if (missing.length === 0) return
  const shown = missing.slice(0, 8).map((item) => item.file + ':' + item.line + ' 引用 ' + item.reference)
  if (missing.length > shown.length) shown.push('…另有 ' + (missing.length - shown.length) + ' 处')
  throw new Error(
    '转换后不会包含这些被引用的文件：\n' +
      shown.join('\n') +
      '\n转换器不复制 scripts/、hooks/、commands/、adapters/ 和 MCP 配置；请把运行时依赖移进 resources/，或删除这些引用后再安装。',
  )
}

async function resolveRuntimeReference(
  sourceDir: string,
  fileRel: string,
  reference: string,
): Promise<string | undefined> {
  const clean = reference.replace(/[.,;:!?\x60'")\]]+$/u, '')
  if (clean.startsWith(PLUGIN_ROOT_TOKEN + '/')) {
    const fromRoot = resolve(sourceDir, clean.slice(PLUGIN_ROOT_TOKEN.length + 1))
    return (await pathExists(fromRoot)) ? fromRoot : undefined
  }
  const fromFile = resolve(sourceDir, dirname(fileRel), clean)
  if (await pathExists(fromFile)) return fromFile
  const fromRoot = resolve(sourceDir, clean)
  return isInside(sourceDir, fromRoot) && (await pathExists(fromRoot)) ? fromRoot : undefined
}

function isUnderAny(relativePath: string, roots: ReadonlySet<string>): boolean {
  for (const root of roots) {
    if (relativePath === root || relativePath.startsWith(root + '/')) return true
  }
  return false
}

async function collectAgentMarkdown(sourceDir: string, declaredAgents: string[]): Promise<string[]> {
  const files = new Set<string>()
  for (const declared of declaredAgents) {
    const absolute = resolve(sourceDir, declared)
    if (!isInside(sourceDir, absolute) || !(await isFile(absolute))) continue
    const rel = relativeToPosix(sourceDir, absolute)
    if (rel !== undefined) files.add(rel)
  }
  if (!(await isDirectory(join(sourceDir, 'agents')))) return [...files].sort()
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(join(sourceDir, rel), { withFileTypes: true })) {
      if (SKIP_NAMES.has(entry.name)) continue
      const childRel = rel + '/' + entry.name
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await walk(childRel)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        files.add(childRel)
      }
    }
  }
  await walk('agents')
  return [...files].sort()
}

async function copyTree(sourceRoot: string, targetRoot: string, rel: string, sink: CopySink): Promise<void> {
  const from = join(sourceRoot, rel)
  const to = join(targetRoot, rel)
  await mkdir(to, { recursive: true })
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name)) continue
    const childRel = `${rel}/${entry.name}`
    const childFrom = join(sourceRoot, childRel)
    if (entry.isSymbolicLink()) {
      sink.warnings.push(`跳过符号链接：${childRel}`)
      continue
    }
    if (entry.isDirectory()) {
      await copyTree(sourceRoot, targetRoot, childRel, sink)
      continue
    }
    if (!entry.isFile()) continue
    await mkdir(dirname(join(targetRoot, childRel)), { recursive: true })
    await copyFile(childFrom, join(targetRoot, childRel))
    sink.files += 1
    sink.bytes += (await stat(childFrom)).size
  }
}

async function walkStats(root: string): Promise<{ files: number; bytes: number }> {
  let files = 0
  let bytes = 0
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) {
      const nested = await walkStats(path)
      files += nested.files
      bytes += nested.bytes
    } else if (entry.isFile()) {
      files += 1
      bytes += (await stat(path)).size
    }
  }
  return { files, bytes }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function relativeToPosix(root: string, target: string): string | undefined {
  const rel = relative(root, target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined
  return rel.split(sep).join('/')
}

function normalizeSkillName(raw: string): string {
  const name = raw.trim().toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '')
  if (!SKILL_NAME.test(name)) throw new Error(`无法把 "${raw}" 变成合法 skill 名`)
  return name
}

function pickDeclared(primary: unknown, fallback: unknown): string[] {
  const first = arrayOfStrings(primary)
  return first.length > 0 ? first : arrayOfStrings(fallback)
}

function arrayOfStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : []
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function isTrue(value: unknown): boolean {
  return value === true || value === 'true'
}

function isFalse(value: unknown): boolean {
  return value === false || value === 'false'
}

function fallbackDescription(body: string): string {
  for (const line of body.split(/\r?\n/u)) {
    const text = line.replace(/^#+\s*/u, '').trim()
    if (text !== '') return text.slice(0, 160)
  }
  return ''
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
