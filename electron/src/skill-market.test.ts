import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'

import { downloadSkillFromGithub, downloadSkillFromOneSkills, parseSkillDetail, readOneSkillsDetail, readSkillDetail, searchOneSkills, searchSkillMarket } from './skill-market.ts'

const page = `<!doctype html><html><head>
<meta name="description" content="Build reliable React interfaces." />
</head><body>
<h1>React Best Practices</h1>
<a href="https://github.com/vercel-labs/agent-skills">Repository</a>
<div>Installs</div><div>911,662</div>
<div>GitHub Stars</div><div>34,500</div>
<pre>npx skills add https://github.com/vercel-labs/agent-skills --skill react-best-practices</pre>
</body></html>`

test('parses the stable fields from a skills.sh detail page', () => {
  const detail = parseSkillDetail(page, 'vercel-labs/agent-skills/react-best-practices')
  assert.equal(detail.name, 'React Best Practices')
  assert.equal(detail.description, 'Build reliable React interfaces.')
  assert.equal(detail.repository, 'vercel-labs/agent-skills')
  assert.equal(detail.installCommand, 'npx skills add https://github.com/vercel-labs/agent-skills --skill react-best-practices')
  assert.equal(detail.installs, '911,662')
  assert.equal(detail.stars, '34,500')
  assert.equal(detail.url, 'https://www.skills.sh/vercel-labs/agent-skills/react-best-practices')
})

test('rejects ids that can escape the skill path', () => {
  for (const id of ['', 'owner/repo', 'owner/../repo/skill', 'owner/repo/../SKILL', 'owner/repo/skill/extra']) {
    assert.throws(() => parseSkillDetail(page, id), /无效的 Skill 标识/u)
  }
})

test('search keeps good rows and drops malformed ids', async () => {
  const result = await searchSkillMarket('react', {
    fetchTextImpl: async (url) => {
      assert.match(url, /\/api\/search\?/u)
      return JSON.stringify({
        count: 3,
        skills: [
          { id: 'vercel-labs/agent-skills/react-best-practices', name: 'React Best Practices', installs: 42 },
          { id: 'owner/../bad', name: 'bad' },
          { id: 'owner/repo/skill', source: 'owner/repo', skillId: 'skill', name: 'Skill', installs: '7' },
        ],
      })
    },
  })
  assert.equal(result.query, 'react')
  assert.deepEqual(result.skills.map((skill) => skill.id), [
    'vercel-labs/agent-skills/react-best-practices',
    'owner/repo/skill',
  ])
  assert.equal(result.skills[0]?.installs, 42)
  assert.equal(result.skills[1]?.installs, 7)
})

test('search rejects short queries before touching the network', async () => {
  await assert.rejects(() => searchSkillMarket('r'), /至少需要 2 个字符/u)
})

test('readSkillDetail uses the public page and parses it', async () => {
  const detail = await readSkillDetail('vercel-labs/agent-skills/react-best-practices', {
    fetchTextImpl: async (url) => {
      assert.equal(url, 'https://www.skills.sh/vercel-labs/agent-skills/react-best-practices')
      return page
    },
  })
  assert.equal(detail.name, 'React Best Practices')
  assert.equal(detail.installCommand.includes('--skill react-best-practices'), true)
})


test('downloadSkillFromGithub picks the SKILL.md directory and rejects symlinks', async () => {
  const original = globalThis.fetch
  const make = (body: string | Uint8Array, contentType = 'application/json') => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => JSON.parse(body as string),
    arrayBuffer: async () => (typeof body === 'string' ? new TextEncoder().encode(body).buffer : body.buffer),
  }) as unknown as Response
  const calls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input)
    calls.push(url)
    if (url === 'https://api.github.com/repos/acme/demo') return make(JSON.stringify({ default_branch: 'main' }))
    if (url.includes('/git/trees/main?recursive=1')) {
      return make(JSON.stringify({ tree: [
        { path: 'skills/demo/SKILL.md', type: 'blob', mode: '100644', size: 60 },
        { path: 'skills/demo/scripts/run.sh', type: 'blob', mode: '100644', size: 10 },
        { path: 'README.md', type: 'blob', mode: '100644', size: 10 },
      ] }))
    }
    if (url.endsWith('skills/demo/SKILL.md')) return make('---\nname: demo\ndescription: test\n---\n', 'text/plain')
    if (url.endsWith('skills/demo/scripts/run.sh')) return make('echo hi\n', 'text/plain')
    throw new Error(`unexpected ${url}`)
  }) as typeof fetch
  try {
    const result = await downloadSkillFromGithub('acme/demo/demo')
    assert.equal(result.name, 'demo')
    assert.equal(result.files, 2)
    assert.equal(readFileSync(join(result.directory, 'SKILL.md'), 'utf8').includes('name: demo'), true)
    assert.equal(readFileSync(join(result.directory, 'scripts', 'run.sh'), 'utf8'), 'echo hi\n')
    await rm(result.directory, { recursive: true, force: true })
    assert.equal(calls.some((url) => url.includes('raw.githubusercontent.com')), true)
  } finally {
    globalThis.fetch = original
  }

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input)
    if (url === 'https://api.github.com/repos/acme/demo') return make(JSON.stringify({ default_branch: 'main' }))
    if (url.includes('/git/trees/main?recursive=1')) {
      return make(JSON.stringify({ tree: [
        { path: 'skills/demo/SKILL.md', type: 'blob', mode: '100644', size: 60 },
        { path: 'skills/demo/link', type: 'blob', mode: '120000', size: 10 },
      ] }))
    }
    if (url.endsWith('skills/demo/SKILL.md')) return make('---\nname: demo\n---\n', 'text/plain')
    throw new Error(`unexpected ${url}`)
  }) as typeof fetch
  try {
    await assert.rejects(() => downloadSkillFromGithub('acme/demo/demo'), /符号链接/u)
  } finally {
    globalThis.fetch = original
  }
})

interface ZipFixtureEntry {
  readonly path: string
  readonly data: string | Buffer
  readonly method?: number
  readonly externalAttributes?: number
}

function buildZip(entries: readonly ZipFixtureEntry[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8')
    const raw = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data
    const method = entry.method ?? 8
    const payload = method === 8 ? deflateRawSync(raw) : raw
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(payload.byteLength, 18)
    local.writeUInt32LE(raw.byteLength, 22)
    local.writeUInt16LE(name.byteLength, 26)
    locals.push(local, name, payload)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(payload.byteLength, 20)
    central.writeUInt32LE(raw.byteLength, 24)
    central.writeUInt16LE(name.byteLength, 28)
    central.writeUInt32LE(entry.externalAttributes ?? 0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.byteLength + payload.byteLength
  }
  const centralDirectory = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDirectory.byteLength, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralDirectory, eocd])
}

function oneSkillsPayload(zip: Buffer, overrides: Record<string, unknown> = {}): unknown {
  const sha = createHash('sha256').update(zip).digest('hex')
  return {
    skill: {
      id: 7,
      slug: 'ponytail',
      name: 'Ponytail',
      description: 'Lazy senior dev mode',
      summary: 'short',
      download_count: 12,
      star_count: 3,
      upstream_repo: null,
      current_version_id: 2,
    },
    versions: [
      { id: 1, seq: 1, version_label: '0.9.0', package_sha256: 'old', package_bytes: 1 },
      { id: 2, seq: 2, version_label: '1.0.0', package_sha256: sha, package_bytes: zip.byteLength },
    ],
    ...overrides,
  }
}

test('searchOneSkills queries the configured server and maps rows', async () => {
  const result = await searchOneSkills('react', 'http://10.100.5.21:7788/', {
    fetchJsonImpl: async (url) => {
      assert.equal(url, 'http://10.100.5.21:7788/api/skills?q=react&page=1&pageSize=40')
      return {
        total: 2,
        items: [
          { slug: 'react-best-practices', name: 'React Best Practices', download_count: 9 },
          { slug: '../bad', name: 'bad' },
        ],
      }
    },
  })
  assert.equal(result.query, 'react')
  assert.equal(result.count, 2)
  assert.deepEqual(result.skills, [{
    id: 'react-best-practices',
    source: 'one-skills',
    skillId: 'react-best-practices',
    name: 'React Best Practices',
    installs: 9,
    url: 'http://10.100.5.21:7788/skills/react-best-practices',
  }])
})

test('One Skills calls refuse a blank or invalid server address', async () => {
  await assert.rejects(() => searchOneSkills('react', ''), /尚未配置 One Skills 地址/u)
  await assert.rejects(() => readOneSkillsDetail('ponytail', 'file:///etc/passwd'), /尚未配置 One Skills 地址/u)
})

test('readOneSkillsDetail maps the API record', async () => {
  const detail = await readOneSkillsDetail('ponytail', 'http://10.100.5.21:7788', {
    fetchJsonImpl: async (url) => {
      assert.equal(url, 'http://10.100.5.21:7788/api/skills/ponytail')
      return oneSkillsPayload(buildZip([{ path: 'SKILL.md', data: '---\nname: ponytail\n---\n' }]))
    },
  })
  assert.equal(detail.name, 'Ponytail')
  assert.equal(detail.source, 'one-skills')
  assert.equal(detail.repository, '')
  assert.equal(detail.installs, '12')
  assert.equal(detail.stars, '3')
  assert.equal(detail.url, 'http://10.100.5.21:7788/skills/ponytail')
})

test('downloadSkillFromOneSkills verifies the package and unpacks SKILL.md', async () => {
  const zip = buildZip([
    { path: 'SKILL.md', data: '---\nname: ponytail\ndescription: lazy\n---\n# Ponytail\n' },
    { path: 'agents/openai.yaml', data: 'name: ponytail\n' },
  ])
  const payload = oneSkillsPayload(zip)
  const result = await downloadSkillFromOneSkills('ponytail', 'http://10.100.5.21:7788/', {
    fetchJsonImpl: async () => payload,
    fetchBytesImpl: async (url) => {
      assert.equal(url, 'http://10.100.5.21:7788/api/skills/ponytail/versions/latest/download')
      return zip
    },
  })
  try {
    assert.equal(result.name, 'ponytail')
    assert.equal(result.version, '1.0.0')
    assert.equal(result.provider, 'one-skills')
    assert.equal(result.baseUrl, 'http://10.100.5.21:7788')
    assert.equal(result.commit, createHash('sha256').update(zip).digest('hex'))
    assert.equal(result.files, 2)
    assert.equal(readFileSync(join(result.directory, 'SKILL.md'), 'utf8').includes('name: ponytail'), true)
    assert.equal(readFileSync(join(result.directory, 'agents', 'openai.yaml'), 'utf8'), 'name: ponytail\n')
  } finally {
    await rm(result.directory, { recursive: true, force: true })
  }
})

test('downloadSkillFromOneSkills strips a single wrapping directory', async () => {
  const zip = buildZip([
    { path: 'demo/SKILL.md', data: '---\nname: demo\n---\n' },
    { path: 'demo/notes.md', data: 'notes' },
  ])
  const result = await downloadSkillFromOneSkills('demo', 'https://skills.example/base', {
    fetchJsonImpl: async () => ({ skill: { slug: 'demo', current_version: { seq: 1, version_label: '1.0' } }, versions: [] }),
    fetchBytesImpl: async () => zip,
  })
  try {
    assert.equal(result.name, 'demo')
    assert.equal(readFileSync(join(result.directory, 'notes.md'), 'utf8'), 'notes')
    assert.equal(result.baseUrl, 'https://skills.example/base')
  } finally {
    await rm(result.directory, { recursive: true, force: true })
  }
})

test('downloadSkillFromOneSkills rejects a tampered package and a traversal path', async () => {
  const zip = buildZip([{ path: 'SKILL.md', data: '---\nname: demo\n---\n' }])
  await assert.rejects(() => downloadSkillFromOneSkills('demo', 'http://10.100.5.21:7788', {
    fetchJsonImpl: async () => oneSkillsPayload(zip, { versions: [{ id: 2, seq: 2, version_label: '1.0.0', package_sha256: '0'.repeat(64) }] }),
    fetchBytesImpl: async () => zip,
  }), /SHA-256 不匹配/u)

  const evil = buildZip([
    { path: 'SKILL.md', data: '---\nname: demo\n---\n' },
    { path: '../escape.md', data: 'x' },
  ])
  await assert.rejects(() => downloadSkillFromOneSkills('demo', 'http://10.100.5.21:7788', {
    fetchJsonImpl: async () => ({ skill: { slug: 'demo', current_version_id: 1 }, versions: [{ id: 1, seq: 1, version_label: '1.0.0' }] }),
    fetchBytesImpl: async () => evil,
  }), /非法路径/u)
})

test('downloadSkillFromGithub accepts a SKILL.md at the repository root', async () => {
  const original = globalThis.fetch
  const make = (body: string, contentType = 'application/json') => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => JSON.parse(body),
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  }) as unknown as Response
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input)
    if (url === 'https://api.github.com/repos/acme/slides') return make(JSON.stringify({ default_branch: 'main' }))
    if (url.includes('/git/trees/main?recursive=1')) {
      return make(JSON.stringify({ tree: [
        { path: 'SKILL.md', type: 'blob', mode: '100644', size: 60 },
        { path: 'assets/theme.css', type: 'blob', mode: '100644', size: 10 },
      ] }))
    }
    if (url.endsWith('/main/SKILL.md')) return make('---\nname: html-ppt\ndescription: slides\n---\n', 'text/plain')
    if (url.endsWith('/main/assets/theme.css')) return make('body {}\n', 'text/plain')
    throw new Error(`unexpected ${url}`)
  }) as typeof fetch
  try {
    const result = await downloadSkillFromGithub('acme/slides/html-ppt')
    assert.equal(result.name, 'html-ppt')
    assert.equal(result.path, '')
    assert.equal(result.files, 2)
    assert.equal(readFileSync(join(result.directory, 'SKILL.md'), 'utf8').includes('name: html-ppt'), true)
    assert.equal(readFileSync(join(result.directory, 'assets', 'theme.css'), 'utf8'), 'body {}\n')
    await rm(result.directory, { recursive: true, force: true })
  } finally {
    globalThis.fetch = original
  }
})
