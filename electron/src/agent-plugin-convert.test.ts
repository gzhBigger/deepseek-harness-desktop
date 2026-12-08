import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { convertAgentPlugin } from './agent-plugin-convert.ts'

const TOKEN = '${CLAUDE_PLUGIN_ROOT}'

async function makeFixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-convert-src-'))
  await mkdir(join(dir, 'skills', 'demo-review'), { recursive: true })
  await mkdir(join(dir, 'resources'), { recursive: true })
  await mkdir(join(dir, 'agents'), { recursive: true })
  await mkdir(join(dir, 'hooks'), { recursive: true })
  await writeFile(
    join(dir, 'plugin.json'),
    JSON.stringify(
      {
        name: 'demo',
        displayName: 'Demo Plugin',
        version: '1.2.3',
        description: 'A demo plugin for converter tests.',
        license: 'MIT',
        repository: 'https://example.com/demo',
        agents: ['./.claude-plugin/agents/reviewer.md'],
      },
      null,
      2,
    ),
  )
  await writeFile(
    join(dir, 'skills', 'demo-review', 'SKILL.md'),
    [
      '---',
      'name: demo-review',
      'description: >-',
      '  Review a document with fresh eyes.',
      'disable-model-invocation: true',
      '---',
      '',
      '# Review',
      '',
      'Read ' + TOKEN + '/resources/guide.md before acting.',
      '',
    ].join('\n'),
  )
  await writeFile(join(dir, 'resources', 'guide.md'), 'GUIDE\n')
  await writeFile(join(dir, 'agents', 'reviewer.md'), 'You are a reviewer. Read ' + TOKEN + '/resources/guide.md.\n')
  await writeFile(join(dir, 'hooks', 'hooks.json'), '{}\n')
  return dir
}

async function mountRegistry(): Promise<{ ctx: any; registry: any }> {
  const moduleDir = process.env.DSH_SKILL_MODULE as string
  const cordisEntry = join(moduleDir, '..', 'cordis', 'lib', 'index.js')
  const skillEntry = join(moduleDir, 'lib', 'index.js')
  assert.ok(existsSync(cordisEntry), `cordis not found at ${cordisEntry}`)

  const cordis = (await import(pathToFileURL(cordisEntry).href)) as { Context: new () => any }
  const skillPackage = (await import(pathToFileURL(skillEntry).href)) as {
    default?: unknown
    SkillRegistry?: unknown
  }
  const ctx = new cordis.Context()
  const fork = ctx.plugin(skillPackage.default ?? skillPackage.SkillRegistry)
  if (typeof fork?.then === 'function') await fork
  await new Promise((resolve) => setTimeout(resolve, 50))
  const registry = (ctx as any).skills ?? (ctx as any).get?.('skills')
  assert.ok(registry, 'skills service is missing from the Cordis context')
  return { ctx, registry }
}

test('converts an Agent Plugins package into a DSH bundle', async () => {
  const source = await makeFixture()
  const out = join(await mkdtemp(join(tmpdir(), 'dsh-convert-out-')), 'bundle')
  const report = await convertAgentPlugin({ sourceDir: source, outDir: out, now: '2026-01-01T00:00:00.000Z' })

  assert.equal(report.packageName, 'demo')
  assert.equal(report.version, '1.2.3')
  assert.equal(report.skills.length, 1)
  assert.equal(report.skills[0]?.name, 'demo-review')
  assert.equal(report.skills[0]?.modelInvocable, false)
  assert.ok(report.unsupported.some((item) => item.startsWith('hooks/')))
  assert.ok(report.warnings.some((item) => item.includes('agents/*.md')))

  const pkg = JSON.parse(await readFile(join(out, 'package.json'), 'utf8')) as Record<string, any>
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.private, true)
  assert.equal(pkg.dsh.converted.manifestSha256.length, 64)
  assert.ok(existsSync(join(out, 'resources', 'guide.md')))
  assert.ok(existsSync(join(out, 'agents', 'reviewer.md')))
  assert.ok(existsSync(join(out, 'plugin.json')))

  const registered: Array<Record<string, any>> = []
  const ctx = {
    skills: {
      register(skill: Record<string, any>) {
        registered.push(skill)
        return () => {}
      },
    },
    effect(callback: () => () => void) {
      return callback()
    },
  }
  const mod = (await import(pathToFileURL(join(out, 'index.js')).href)) as {
    apply: (context: typeof ctx) => void
  }
  mod.apply(ctx)

  const review = registered.find((skill) => skill.name === 'demo-review')
  assert.ok(review)
  assert.ok(review.content.includes(out))
  assert.ok(!review.content.includes(TOKEN))
  assert.equal(review.path, join(out, 'skills', 'demo-review', 'SKILL.md'))
  assert.equal(review.source, 'converted:demo')
  assert.equal(review.invocation.modelInvocable, false)
  assert.deepEqual(review.resourceBase, { kind: 'directory', path: out })

  const router = registered.find((skill) => skill.name === 'demo')
  assert.ok(router)
  assert.ok(router.content.includes('demo-review'))
  assert.ok(router.content.includes(out))
})

test('refuses a root script that the bundle would not contain', async () => {
  const source = await makeFixture()
  await mkdir(join(source, 'scripts'), { recursive: true })
  await writeFile(join(source, 'scripts', 'tool.py'), 'print(1)\n')
  const skillPath = join(source, 'skills', 'demo-review', 'SKILL.md')
  await writeFile(skillPath, (await readFile(skillPath, 'utf8')) + '\nRun ' + TOKEN + '/scripts/tool.py.\n')
  const out = join(await mkdtemp(join(tmpdir(), 'dsh-convert-out-')), 'bundle')
  await assert.rejects(
    () => convertAgentPlugin({ sourceDir: source, outDir: out }),
    /scripts\/tool\.py/u,
  )
})

test('keeps scripts inside a skill directory', async () => {
  const source = await makeFixture()
  await mkdir(join(source, 'skills', 'demo-review', 'scripts'), { recursive: true })
  await writeFile(join(source, 'skills', 'demo-review', 'scripts', 'tool.py'), 'print(1)\n')
  const skillPath = join(source, 'skills', 'demo-review', 'SKILL.md')
  await writeFile(skillPath, (await readFile(skillPath, 'utf8')) + '\nRun scripts/tool.py.\n')
  const out = join(await mkdtemp(join(tmpdir(), 'dsh-convert-out-')), 'bundle')
  await convertAgentPlugin({ sourceDir: source, outDir: out })
  assert.ok(existsSync(join(out, 'skills', 'demo-review', 'scripts', 'tool.py')))
})

test('keep model invocation when the skill does not disable it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-convert-src-'))
  await mkdir(join(dir, 'skills', 'open'), { recursive: true })
  await writeFile(join(dir, 'plugin.json'), JSON.stringify({ name: 'open-demo', version: '0.1.0' }))
  await writeFile(join(dir, 'skills', 'open', 'SKILL.md'), '---\nname: open-skill\ndescription: Open skill.\n---\n\nDo it.\n')
  const out = join(await mkdtemp(join(tmpdir(), 'dsh-convert-out-')), 'bundle')
  const report = await convertAgentPlugin({ sourceDir: dir, outDir: out })
  assert.equal(report.skills[0]?.modelInvocable, true)
})

test('rejects a directory without a plugin manifest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-convert-empty-'))
  const out = join(await mkdtemp(join(tmpdir(), 'dsh-convert-out-')), 'bundle')
  await assert.rejects(convertAgentPlugin({ sourceDir: dir, outDir: out }), /Agent Plugins/u)
})

test(
  'registers the generated skills through the real dsh-skill registry',
  { skip: process.env.DSH_SKILL_MODULE === undefined },
  async () => {
    const { ctx, registry } = await mountRegistry()

    const source = await makeFixture()
    const out = join(await mkdtemp(join(tmpdir(), 'dsh-convert-real-')), 'bundle')
    await convertAgentPlugin({ sourceDir: source, outDir: out })
    const mod = (await import(pathToFileURL(join(out, 'index.js')).href + `?t=${Date.now()}`)) as {
      apply: (ctx: any) => void
    }
    mod.apply(ctx)

    const names = ((await registry.list({})) as Array<{ name: string }>).map((skill) => skill.name)
    assert.ok(names.includes('demo-review'), `registry did not list demo-review: ${names.join(', ')}`)
    const loaded = (await registry.get('demo-review', {})) as Record<string, any> | undefined
    assert.ok(loaded)
    assert.ok(loaded.content.includes(out))
    assert.equal(loaded.source, 'converted:demo')
  },
)

test(
  'loads a converted EGM checkout when EGM_BUNDLE_DIR is set',
  { skip: process.env.EGM_BUNDLE_DIR === undefined },
  async () => {
    const bundleDir = resolve(process.env.EGM_BUNDLE_DIR as string)
    const { ctx, registry } = await mountRegistry()
    const mod = (await import(pathToFileURL(join(bundleDir, 'index.js')).href + `?t=${Date.now()}`)) as {
      apply: (ctx: any) => void
    }
    mod.apply(ctx)

    const names = ((await registry.list({})) as Array<{ name: string }>).map((skill) => skill.name)
    const workflows = names.filter((name) => name.startsWith('egm-'))
    assert.equal(workflows.length, 8, `expected 8 EGM workflows, got: ${workflows.join(', ')}`)
    assert.ok(names.includes('egm'), 'router skill egm is missing')

    const review = (await registry.get('egm-review', {})) as Record<string, any> | undefined
    assert.ok(review)
    assert.ok(review.content.includes(bundleDir), 'plugin-root token was not replaced')
    assert.ok(!review.content.includes(TOKEN), 'plugin-root token survived')
    assert.ok(existsSync(join(bundleDir, 'docs', 'claude.md')))
    assert.ok(existsSync(join(bundleDir, 'resources', 'execution_instructions.md')))

    const router = (await registry.get('egm', {})) as Record<string, any> | undefined
    assert.ok(router)
    assert.ok(router.content.includes('egm-review'))
    assert.ok(router.content.includes('agents/structural.md'))
  },
)

