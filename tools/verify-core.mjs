#!/usr/bin/env node
// Checks the data directory as a whole: shape, uniqueness, and the append-only slug contract.
// Run this in the core repo before tagging, and in every vendoring app's CI after a sync.
//
//   node tools/verify-core.mjs [--dir <core root>]

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      args[argv[i].slice(2)] = argv[i + 1]
      i += 1
    }
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
const coreRoot = args.dir
  ? resolve(args.dir)
  : resolve(dirname(fileURLToPath(import.meta.url)), '..')

const CATEGORIES = new Set(['Arcade', 'Home Computer', 'Home Console', 'Portable Game Console'])
const SLUG = /^[a-z0-9][a-z0-9+-]*$/
const EXTENSION = /^\.[a-z0-9]+$/
const CORE = /^[a-z0-9_]+$/
const SEMVER = /^\d+\.\d+\.\d+$/
const COMMIT = /^[0-9a-f]{40}$/

const problems = []
const fail = (message) => problems.push(message)

function readJson(relativePath) {
  const path = join(coreRoot, relativePath)
  if (!existsSync(path)) {
    fail(`missing file: ${relativePath}`)
    return null
  }

  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    fail(`${relativePath} is not valid JSON: ${error.message}`)
    return null
  }
}

const version = readFileSync(join(coreRoot, 'VERSION'), 'utf8').trim()
if (!SEMVER.test(version)) fail(`VERSION is not x.y.z: "${version}"`)

const pkg = readJson('package.json')
if (pkg) {
  if (pkg.version !== version) {
    fail(`package.json version (${pkg.version}) does not match VERSION (${version})`)
  }
  if (pkg.name !== 'netshell-core') fail(`package.json name must be netshell-core, got ${pkg.name}`)
  if (pkg.main !== 'src/index.js') fail(`package.json main must be src/index.js, got ${pkg.main}`)
}

const platformsDoc = readJson('data/platforms.json')
const coresDoc = readJson('data/cores.json')
const baseline = readJson('data/baseline/slugs.json')

function checkEnvelope(doc, label) {
  if (!doc) return false
  if (doc.schemaVersion !== 1) fail(`${label}.schemaVersion must be 1, got ${doc.schemaVersion}`)
  if (doc.coreVersion !== version) {
    fail(`${label}.coreVersion (${doc.coreVersion}) does not match VERSION (${version})`)
  }
  if (!doc.source || !COMMIT.test(doc.source.commit ?? '')) {
    fail(`${label}.source.commit must be a 40-character sha`)
  }
  if (doc.source?.repo !== 'theskysanctum/gridshell') {
    fail(`${label}.source.repo must be theskysanctum/gridshell`)
  }
  return true
}

checkEnvelope(platformsDoc, 'platforms')
checkEnvelope(coresDoc, 'cores')

// Platforms.
const slugs = []
if (platformsDoc) {
  if (!Array.isArray(platformsDoc.platforms) || platformsDoc.platforms.length === 0) {
    fail('platforms.platforms must be a non-empty array')
  } else {
    const seen = new Set()
    for (const platform of platformsDoc.platforms) {
      const where = `platform "${platform.slug}"`
      if (typeof platform.slug !== 'string' || !SLUG.test(platform.slug)) {
        fail(`${where}: invalid slug`)
        continue
      }
      if (seen.has(platform.slug)) fail(`${where}: duplicate slug`)
      seen.add(platform.slug)
      slugs.push(platform.slug)

      if (typeof platform.name !== 'string' || platform.name.trim() === '') {
        fail(`${where}: name must be a non-empty string`)
      }
      if (!CATEGORIES.has(platform.category)) fail(`${where}: unknown category "${platform.category}"`)

      if (!Array.isArray(platform.extensions) || platform.extensions.length === 0) {
        fail(`${where}: extensions must be a non-empty array`)
      } else {
        const seenExtensions = new Set()
        for (const extension of platform.extensions) {
          if (!EXTENSION.test(extension)) fail(`${where}: invalid extension "${extension}"`)
          if (seenExtensions.has(extension)) fail(`${where}: duplicate extension "${extension}"`)
          seenExtensions.add(extension)
        }
      }
    }
  }
}

// Cores must point at real platforms.
if (coresDoc) {
  if (!Array.isArray(coresDoc.cores) || coresDoc.cores.length === 0) {
    fail('cores.cores must be a non-empty array')
  } else {
    const platformSet = new Set(slugs)
    const seen = new Set()
    for (const entry of coresDoc.cores) {
      const where = `core mapping "${entry.slug}"`
      if (seen.has(entry.slug)) fail(`${where}: duplicate slug`)
      seen.add(entry.slug)
      if (!platformSet.has(entry.slug)) fail(`${where}: slug not present in platforms.json`)
      if (typeof entry.core !== 'string' || !CORE.test(entry.core)) {
        fail(`${where}: invalid core name "${entry.core}"`)
      }
    }
  }
}

// The append-only contract: nothing may leave the baseline.
if (baseline) {
  const current = [...slugs].sort()
  const expectedHash = createHash('sha256').update(current.join('\n')).digest('hex')

  if (baseline.count !== current.length) {
    fail(`baseline count ${baseline.count} != current ${current.length}`)
  }
  if (baseline.sha256 !== expectedHash) {
    fail(
      `baseline sha256 ${baseline.sha256} != current ${expectedHash} - ` +
        'the platform list changed; update data/baseline/slugs.json in the same commit',
    )
  }

  const currentSet = new Set(current)
  for (const slug of baseline.slugs ?? []) {
    if (!currentSet.has(slug)) {
      fail(`REMOVED OR RENAMED SLUG: "${slug}" was in the baseline but is gone (breaks existing ROM folders)`)
    }
  }

  const baselineSet = new Set(baseline.slugs ?? [])
  const added = current.filter((slug) => !baselineSet.has(slug))
  if (added.length > 0) {
    console.log(`note: ${added.length} slug(s) not yet in the baseline: ${added.join(', ')}`)
  }
}

for (const schema of ['data/schema/platforms.schema.json', 'data/schema/cores.schema.json']) {
  readJson(schema)
}

if (problems.length > 0) {
  console.error(`verify-core: ${problems.length} problem(s)`)
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}

console.log(`verify-core: OK - ${slugs.length} platforms, ${coresDoc.cores.length} cores, v${version}`)
console.log(`  baseline sha256 ${baseline.sha256}`)
console.log(`  source ${platformsDoc.source.repo}@${platformsDoc.source.commit.slice(0, 12)}`)
