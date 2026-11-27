#!/usr/bin/env node
// Regenerates this core's data/*.json from the upstream C# source, so the table is copied rather
// than retyped. The upstream repo is archived, so the source is a frozen, known-good snapshot.
//
//   node tools/import-platform-data.mjs --source <dir> --commit <40-hex sha>
//
// <dir> must contain EmulationPlatform.cs and RetroArchCoreCatalog.cs, fetched from
// src/GridShell.Core/Tiles/ at the given commit.

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const coreRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      args[arg.slice(2)] = argv[i + 1]
      i += 1
    }
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
const sourceDir = args.source && resolve(args.source)
const commit = args.commit

if (!sourceDir || !commit) {
  console.error('usage: node tools/import-platform-data.mjs --source <dir> --commit <sha>')
  process.exit(2)
}

if (!/^[0-9a-f]{40}$/.test(commit)) {
  console.error(`--commit must be a full 40-character commit sha, got: ${commit}`)
  process.exit(2)
}

const coreVersion = readFileSync(join(coreRoot, 'VERSION'), 'utf8').trim()
if (!/^\d+\.\d+\.\d+$/.test(coreVersion)) {
  console.error(`VERSION must be a plain x.y.z version, got: ${coreVersion}`)
  process.exit(2)
}

// Strips C# // comments while leaving anything inside a string literal alone (paths like
// "C:\\Games" and any "//" inside a display name survive intact).
function stripLineComments(text) {
  let out = ''
  let inString = false
  let escaped = false

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]

    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      continue
    }

    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      out += '\n'
      continue
    }

    out += ch
  }

  return out
}

function unescapeCSharp(value) {
  return value.replace(/\\(["\\])/g, '$1')
}

function extractPlatforms(csSource) {
  const text = stripLineComments(csSource)
  const entry = /EmulationPlatform\(\s*"((?:[^"\\]|\\.)*)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*,\s*new\[\]\s*\{([^}]*)\}/g

  const platforms = []
  for (const match of text.matchAll(entry)) {
    const extensions = [...match[4].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => unescapeCSharp(m[1]))
    platforms.push({
      slug: unescapeCSharp(match[1]),
      name: unescapeCSharp(match[2]),
      category: unescapeCSharp(match[3]),
      extensions,
    })
  }

  return platforms
}

function extractCores(csSource) {
  const text = stripLineComments(csSource)
  const entry = /\["([^"]+)"\]\s*=\s*"([^"]+)"/g

  const cores = []
  for (const match of text.matchAll(entry)) {
    cores.push({ slug: match[1], core: match[2] })
  }

  return cores.sort((a, b) => a.slug.localeCompare(b.slug))
}

function fail(message) {
  console.error(`extract: ${message}`)
  process.exit(1)
}

const platforms = extractPlatforms(readFileSync(join(sourceDir, 'EmulationPlatform.cs'), 'utf8'))
const cores = extractCores(readFileSync(join(sourceDir, 'RetroArchCoreCatalog.cs'), 'utf8'))

if (platforms.length === 0) fail('no platform entries found - did the source layout change?')
if (cores.length === 0) fail('no core entries found - did the source layout change?')

const bySlug = new Map()
for (const platform of platforms) {
  if (bySlug.has(platform.slug)) fail(`duplicate platform slug: ${platform.slug}`)
  if (!/^[a-z0-9][a-z0-9+-]*$/.test(platform.slug)) fail(`invalid slug: ${platform.slug}`)
  if (platform.extensions.length === 0) fail(`no extensions for slug: ${platform.slug}`)
  if (new Set(platform.extensions).size !== platform.extensions.length) {
    fail(`duplicate extensions for slug: ${platform.slug}`)
  }
  for (const extension of platform.extensions) {
    if (!/^\.[a-z0-9]+$/.test(extension)) fail(`invalid extension "${extension}" for ${platform.slug}`)
  }
  bySlug.set(platform.slug, platform)
}

for (const entry of cores) {
  if (!bySlug.has(entry.slug)) fail(`core mapping for unknown platform slug: ${entry.slug}`)
}

const source = { repo: 'theskysanctum/gridshell', ref: 'master', commit }

mkdirSync(join(coreRoot, 'data', 'baseline'), { recursive: true })

writeFileSync(
  join(coreRoot, 'data', 'platforms.json'),
  `${JSON.stringify({ schemaVersion: 1, coreVersion, source, platforms }, null, 2)}\n`,
)

writeFileSync(
  join(coreRoot, 'data', 'cores.json'),
  `${JSON.stringify({ schemaVersion: 1, coreVersion, source, cores }, null, 2)}\n`,
)

// The baseline is the append-only contract: every slug a shipped app may have already used to
// create a folder. verify-core.mjs fails the build if one of these ever disappears.
const slugs = [...bySlug.keys()].sort()
const baseline = {
  coreVersion,
  count: slugs.length,
  sha256: createHash('sha256').update(slugs.join('\n')).digest('hex'),
  slugs,
}
writeFileSync(join(coreRoot, 'data', 'baseline', 'slugs.json'), `${JSON.stringify(baseline, null, 2)}\n`)

const categories = [...new Set(platforms.map((platform) => platform.category))].sort()
console.log(`platforms: ${platforms.length} (${categories.join(', ')})`)
console.log(`cores: ${cores.length}`)
console.log(`baseline: ${baseline.count} slugs, sha256 ${baseline.sha256}`)
