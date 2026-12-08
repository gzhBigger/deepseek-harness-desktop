#!/usr/bin/env node
/**
 * Convert an Agent Plugins / Claude plugin directory into an installable DSH bundle.
 *
 *   node electron/scripts/convert-agent-plugin.mjs <source> <out> [options]
 *
 * Options:
 *   --name <npm-name>    override the generated package name
 *   --prefix <prefix>    prefix converted skill names (for example egm-)
 *   --manifest <path>    explicit manifest, relative to source
 *   --no-router          do not emit the routing skill
 *   --force              overwrite an existing output directory
 *   --json               print the full report as JSON
 */

import { resolve } from 'node:path'
import { convertAgentPlugin } from '../src/agent-plugin-convert.ts'

function usage() {
  process.stderr.write(
    'usage: node electron/scripts/convert-agent-plugin.mjs <source> <out> [--name name] [--prefix p] [--manifest path] [--no-router] [--force] [--json]\n',
  )
}

const argv = process.argv.slice(2)
const positional = []
const options = { force: false, router: true, json: false }

for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]
  if (arg === undefined) continue
  if (arg === '--force') options.force = true
  else if (arg === '--no-router') options.router = false
  else if (arg === '--json') options.json = true
  else if (arg === '--name' || arg === '--prefix' || arg === '--manifest') {
    const value = argv[index + 1]
    if (value === undefined) {
      process.stderr.write(`missing value for ${arg}\n`)
      process.exit(2)
    }
    index += 1
    if (arg === '--name') options.name = value
    else if (arg === '--prefix') options.prefix = value
    else options.manifest = value
  } else if (arg.startsWith('--')) {
    process.stderr.write(`unknown option: ${arg}\n`)
    usage()
    process.exit(2)
  } else {
    positional.push(arg)
  }
}

const source = positional[0]
const out = positional[1]
if (source === undefined || out === undefined || positional.length > 2) {
  usage()
  process.exit(2)
}

try {
  const report = await convertAgentPlugin({
    sourceDir: resolve(source),
    outDir: resolve(out),
    ...(options.name === undefined ? {} : { packageName: options.name }),
    ...(options.prefix === undefined ? {} : { skillPrefix: options.prefix }),
    ...(options.manifest === undefined ? {} : { manifestPath: options.manifest }),
    force: options.force,
    router: options.router,
  })

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(
      [
        `converted ${report.packageName}@${report.version} -> ${report.outDir}`,
        `skills: ${report.skills.map((skill) => skill.name).join(', ') || '(none)'}`,
        `agents: ${report.agents.length} persona file(s)`,
        `files: ${report.files}, bytes: ${report.bytes}`,
        ...report.warnings.map((warning) => `warning: ${warning}`),
        ...report.unsupported.map((item) => `unsupported: ${item}`),
        '',
      ].join('\n'),
    )
  }
} catch (error) {
  process.stderr.write(`convert failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}
