/**
 * Agent Plugins → DSH bundle, at the two seams the market depends on:
 * recognising the repository shape, and turning a codeload tar.gz into a pnpm-installable tgz.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { test } from 'node:test'

import {
  extractGithubArchive,
  githubArchiveUrl,
  prepareAgentPluginBundle,
  readAgentPluginManifest,
} from './market-agent-plugin.ts'
import { MarketService } from './market-service.ts'

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, '0') + '\u0000'
}

function tarHeader(name: string, size: number, type = '0'): Buffer {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write(octal(0o644, 8), 100, 'ascii')
  header.write(octal(0, 8), 108, 'ascii')
  header.write(octal(0, 8), 116, 'ascii')
  header.write(octal(size, 12), 124, 'ascii')
  header.write(octal(0, 12), 136, 'ascii')
  header.write('        ', 148, 'ascii')
  header[156] = type.charCodeAt(0)
  header.write('ustar', 257, 'ascii')
  return header
}

function tarEntry(name: string, data: Buffer, type = '0'): Buffer {
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([tarHeader(name, data.length, type), data, padding])
}

function paxRecord(path: string): Buffer {
  const body = 'path=' + path + '\n'
  let size = Buffer.byteLength(body) + 1
  for (;;) {
    const total = Buffer.byteLength(String(size) + ' ' + body)
    if (total === size) break
    size = total
  }
  return Buffer.from(String(size) + ' ' + body, 'utf8')
}

function archive(entries: readonly Buffer[]): Uint8Array {
  return new Uint8Array(gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)])))
}

test('an Agent Plugins manifest is recognised by its own shape, not by a package name', () => {
  assert.deepEqual(readAgentPluginManifest({ name: 'egm', version: '0.1.1', extensions: { 'com.openai': {} } }), {
    name: 'egm',
    version: '0.1.1',
  })
  assert.deepEqual(readAgentPluginManifest({ name: 'x', skills: ['a'] }), { name: 'x' })
  assert.equal(readAgentPluginManifest({ name: 'left-pad', version: '1.0.0' }), undefined)
  assert.equal(readAgentPluginManifest({ name: '../escape', extensions: { a: {} } }), undefined)
  assert.equal(readAgentPluginManifest(null), undefined)
})

test('the archive URL points at codeload, with a ref-safe path', () => {
  assert.equal(
    githubArchiveUrl({ owner: 'google', repo: 'elephant-goldfish-model' }),
    'https://codeload.github.com/google/elephant-goldfish-model/tar.gz/HEAD',
  )
  assert.equal(
    githubArchiveUrl({ owner: 'a', repo: 'b', ref: 'feature/x' }),
    'https://codeload.github.com/a/b/tar.gz/feature/x',
  )
  assert.equal(githubArchiveUrl({ owner: 'a', repo: 'b', tarball: 'https://x/y.tgz' }), undefined)
})

test('extraction strips the archive root, follows PAX paths, and refuses escapes', async () => {
  const destination = mkdtempSync(join(tmpdir(), 'dsh-agent-plugin-extract-'))
  try {
    const longPath = 'repo-main/skills/' + 'x'.repeat(90) + '/SKILL.md'
    await extractGithubArchive(archive([
      tarEntry('repo-main/plugin.json', Buffer.from('{"name":"egm"}')),
      tarEntry('repo-main/skills/egm-review/SKILL.md', Buffer.from('# review')),
      tarEntry('repo-main/../evil.txt', Buffer.from('nope')),
      tarEntry('repo-main/pax-placeholder', paxRecord(longPath), 'x'),
      tarEntry('repo-main/skills/' + 'x'.repeat(90) + '/SKILL.md', Buffer.from('# long')),
      tarEntry('repo-main/link', Buffer.from('/etc/passwd'), '2'),
    ]), destination)
    assert.equal(readFileSync(join(destination, 'plugin.json'), 'utf8'), '{"name":"egm"}')
    assert.equal(readFileSync(join(destination, 'skills', 'egm-review', 'SKILL.md'), 'utf8'), '# review')
    assert.equal(readFileSync(join(destination, longPath.slice('repo-main/'.length)), 'utf8'), '# long')
    assert.equal(existsSync(join(destination, 'evil.txt')), false)
    assert.equal(existsSync(join(destination, 'link')), false)
  } finally {
    rmSync(destination, { recursive: true, force: true })
  }
})

test('prepare downloads, converts and packs into a stable directory', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'dsh-agent-plugin-cache-'))
  try {
    const bytes = archive([
      tarEntry('repo-main/plugin.json', Buffer.from(JSON.stringify({ name: 'egm', version: '0.1.1', extensions: { 'com.openai': {} } }))),
      tarEntry('repo-main/skills/egm-review/SKILL.md', Buffer.from('---\nname: egm-review\ndescription: Review code\n---\n\nRead the code.')),
    ])
    const prepared = await prepareAgentPluginBundle({
      source: { name: 'egm', version: '0.1.1', source: { owner: 'google', repo: 'elephant-goldfish-model' } },
      cacheDir,
      now: 7,
      fetchArchive: () => Promise.resolve(bytes),
      pack: (directory, destination) => {
        mkdirSync(destination, { recursive: true })
        writeFileSync(join(destination, 'egm-0.1.1.tgz'), 'packed')
        return Promise.resolve({ code: 0, output: 'packed ' + directory })
      },
    })
    assert.equal(prepared.report.packageName, 'egm')
    assert.ok(prepared.report.skills.some(skill => skill.name === 'egm-review'))
    assert.equal(prepared.tarball, join(prepared.workDir, 'pack', 'egm-0.1.1.tgz'))
    assert.equal(existsSync(prepared.tarball), true)
    assert.ok(prepared.workDir.startsWith(cacheDir))
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('the service recognises an Agent Plugins repo and installs the converted tarball', async () => {
  const profileDir = mkdtempSync(join(tmpdir(), 'dsh-agent-plugin-profile-'))
  const runtimeRoot = mkdtempSync(join(tmpdir(), 'dsh-agent-plugin-runtime-'))
  try {
    mkdirSync(join(runtimeRoot, 'node_modules', 'pnpm', 'bin'), { recursive: true })
    writeFileSync(join(runtimeRoot, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'), '')
    mkdirSync(join(runtimeRoot, 'bin'), { recursive: true })
    writeFileSync(join(runtimeRoot, 'bin', 'node.exe'), '')
    const pnpmArgs: string[][] = []
    const service = new MarketService({
      profileDir,
      runtimeRoot,
      appExecutable: 'x',
      fetchJsonImpl: url => {
        if (url.endsWith('/package.json')) return Promise.reject(new Error('HTTP 404'))
        if (url.endsWith('/plugin.json')) return Promise.resolve({ name: 'egm', version: '0.1.1', extensions: { 'com.openai': {} } })
        return Promise.reject(new Error('HTTP 404'))
      },
      prepareAgentPluginImpl: options => Promise.resolve({
        report: {
          packageName: 'egm',
          version: '0.1.1',
          sourceDir: '',
          outDir: '',
          skills: [{ name: 'egm-review', sourceName: 'egm-review', entry: 'SKILL.md', description: 'Review', modelInvocable: true, userInvocable: true }],
          agents: ['structural'],
          copied: [],
          warnings: ['w'],
          unsupported: [],
          files: 1,
          bytes: 1,
        },
        tarball: join(options.cacheDir, 'egm-0.1.1.tgz'),
        workDir: options.cacheDir,
      }),
      runPnpmImpl: async args => {
        assert.equal(existsSync(join(profileDir, 'package.json')), true, 'pnpm must run against a profile manifest, not a parent directory')
        pnpmArgs.push([...args])
        return { code: 0, output: 'Done' }
      },
    })
    const inspected = await service.inspectGithub('google/elephant-goldfish-model')
    assert.equal(inspected.ok, true)
    assert.equal(inspected.agentPlugin, true)
    assert.equal(inspected.name, 'egm')

    const result = await service.installFromGithub('google/elephant-goldfish-model')
    assert.equal(result.ok, true)
    assert.deepEqual(result.conversion, { skills: 1, agents: 1, warnings: ['w'] })
    assert.equal(pnpmArgs.length, 1)
    assert.equal(pnpmArgs[0]?.[0], 'add')
    assert.match(pnpmArgs[0]?.[1] ?? '', /egm-0\.1\.1\.tgz$/u)
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
    assert.deepEqual(manifest.dsh?.profile?.bundles, ['egm'])
  } finally {
    rmSync(profileDir, { recursive: true, force: true })
    rmSync(runtimeRoot, { recursive: true, force: true })
  }
})
