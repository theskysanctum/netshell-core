#!/usr/bin/env node
'use strict'

// Exercises the core the way an Electron main process would, against the real data files.
//   node tools/selftest.js
//
// Covers: table load/validation, slug guards, folder creation, extension lookup, core filenames,
// argument templates, the registry round trip, and a tampered-table rejection.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const core = require('../src')
const { platforms, retroArchCores, emulatorConfig, EmulatorRegistry } = core

const root = path.join(__dirname, '..')
const version = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim()
const baseline = JSON.parse(fs.readFileSync(path.join(root, 'data', 'baseline', 'slugs.json'), 'utf8'))
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'netshell-core-selftest-'))

let checks = 0
let failures = 0

function check(label, fn) {
  try {
    fn()
    checks += 1
  } catch (error) {
    failures += 1
    console.error(`FAIL ${label}: ${error.message}`)
  }
}

try {
  check('table loads and matches VERSION + baseline', () => {
    const table = platforms.load()
    assert.equal(table.schemaVersion, 1)
    assert.equal(table.coreVersion, version)
    assert.equal(table.platforms.length, baseline.count)
    assert.match(table.dataHash, /^[0-9a-f]{64}$/)
    assert.match(table.source.commit, /^[0-9a-f]{40}$/)
    assert.equal(table.source.repo, 'theskysanctum/gridshell')
    assert.equal(platforms.coreVersion(), version)
    assert.equal(platforms.dataHash(), table.dataHash)
  })

  check('slug lookup is case-insensitive and rejects junk', () => {
    assert.equal(platforms.isKnownSlug('psx'), true)
    assert.equal(platforms.isKnownSlug('PSX'), true)
    assert.equal(platforms.isKnownSlug('not-a-system'), false)
    assert.equal(platforms.isKnownSlug(''), false)
    assert.equal(platforms.isKnownSlug(null), false)
    assert.equal(platforms.find('snes').slug, 'snes')
  })

  check('romFolder joins and guards', () => {
    assert.equal(platforms.romFolder('/roms', 'psx'), path.join('/roms', 'psx'))
    assert.throws(() => platforms.romFolder('/roms', '../etc'), /not a valid platform slug/)
    assert.throws(() => platforms.romFolder('/roms', 'nope'), /not in the platform table/)
    assert.throws(() => platforms.romFolder('', 'psx'), /ROM root/)
  })

  check('ensureSlugFoldersExist creates one folder per platform', () => {
    const roms = path.join(temp, 'roms')
    platforms.ensureSlugFoldersExist(roms)
    const created = fs.readdirSync(roms).filter((entry) => fs.statSync(path.join(roms, entry)).isDirectory())
    assert.equal(created.length, baseline.count)
    assert.ok(fs.existsSync(path.join(roms, 'psx')))
    assert.ok(fs.existsSync(path.join(roms, 'snes')))
    // Second call is a no-op, not an error.
    platforms.ensureSlugFoldersExist(roms)
  })

  check('extension lookup', () => {
    assert.ok(platforms.findByExtension('.chd').some((platform) => platform.slug === 'psx'))
    assert.ok(platforms.findByExtension('chd').some((platform) => platform.slug === 'mame'))
    assert.deepEqual(platforms.findByExtension(''), [])
    assert.deepEqual(platforms.findByExtension(null), [])
    const extensions = platforms.allExtensions()
    assert.ok(extensions.includes('.zip'))
    assert.ok(extensions.every((extension) => extension.startsWith('.')))
    assert.equal(new Set(extensions).size, extensions.length)
  })

  check('RetroArch core filenames', () => {
    assert.equal(retroArchCores.getCoreFileName('snes'), 'snes9x_libretro.dll')
    assert.equal(retroArchCores.getCoreFileName('nes'), 'fceumm_libretro.dll')
    assert.equal(retroArchCores.getCore('nes'), 'fceumm')
    assert.equal(retroArchCores.getCoreFileName('teknoparrot'), null)
    assert.equal(retroArchCores.getCoreFileName(undefined), null)
    assert.ok(retroArchCores.mappedSlugs().length > 0)
  })

  check('argument templates', () => {
    const config = emulatorConfig.createEmulatorConfig({ emulatorPath: 'emu.exe' })
    assert.equal(emulatorConfig.formatArguments(config, 'C:\\roms\\a.cue'), '"C:\\roms\\a.cue"')
    const retroArch = emulatorConfig.createEmulatorConfig({
      emulatorPath: 'retroarch.exe',
      argumentTemplate: '-L "cores\\snes9x_libretro.dll" "{rom}"',
    })
    assert.equal(
      emulatorConfig.formatArguments(retroArch, 'C:\\roms\\a.sfc'),
      '-L "cores\\snes9x_libretro.dll" "C:\\roms\\a.sfc"',
    )
    assert.equal(emulatorConfig.formatArguments(null, 'x.rom'), '"x.rom"')
  })

  check('registry round trip', () => {
    const file = path.join(temp, 'appdata', 'emulators.json')
    const registry = new EmulatorRegistry()
    registry.set('psx', 'C:\\emu\\duckstation.exe')
    registry.set('snes', 'C:\\emu\\retroarch.exe', '-L "cores\\snes9x_libretro.dll" "{rom}"')
    registry.extraRomFolders.push('D:\\Games\\ROMs')
    registry.save(file)

    const loaded = EmulatorRegistry.load(file)
    assert.equal(loaded.isConfigured('psx'), true)
    assert.equal(loaded.for('snes').emulatorPath, 'C:\\emu\\retroarch.exe')
    assert.deepEqual(loaded.configuredSlugs(), ['psx', 'snes'])
    assert.deepEqual(loaded.extraRomFolders, ['D:\\Games\\ROMs'])
    assert.equal(loaded.remove('psx'), true)
    assert.equal(loaded.isConfigured('psx'), false)
    assert.throws(() => loaded.set('not-a-system', 'x.exe'), /not in the platform table/)
    assert.throws(() => loaded.set('psx', ''), /emulator path/)
  })

  check('missing registry file is not an error', () => {
    const loaded = EmulatorRegistry.load(path.join(temp, 'nope', 'emulators.json'))
    assert.deepEqual(loaded.configuredSlugs(), [])
    assert.equal(loaded.isConfigured('psx'), false)
  })

  check('corrupt registry falls back to empty', () => {
    const file = path.join(temp, 'corrupt.json')
    fs.writeFileSync(file, '{ not json')
    const loaded = EmulatorRegistry.load(file)
    assert.deepEqual(loaded.configuredSlugs(), [])
  })

  check('unsupported schemaVersion is rejected', () => {
    const dataDir = path.join(temp, 'future-data')
    fs.mkdirSync(dataDir, { recursive: true })
    const doc = JSON.parse(fs.readFileSync(path.join(root, 'data', 'platforms.json'), 'utf8'))
    doc.schemaVersion = 2
    fs.writeFileSync(path.join(dataDir, 'platforms.json'), JSON.stringify(doc))
    assert.throws(() => platforms.load(dataDir), /schemaVersion 2 is not supported/)
  })
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`selftest: FAILED - ${failures} of ${checks + failures} checks`)
  process.exit(1)
}

console.log(`selftest: OK - ${checks} checks against ${baseline.count} platforms`)
