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
const { platforms, retroArchCores, emulatorConfig, EmulatorRegistry, configFile, wiring, library } = core

const root = path.join(__dirname, '..')
const version = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim()
const baseline = JSON.parse(fs.readFileSync(path.join(root, 'data', 'baseline', 'slugs.json'), 'utf8'))
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'netshell-core-selftest-'))

/** Writes a throwaway file, with its folders, and hands back its path. */
function fixture(file, bytes = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, bytes)
  return file
}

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

  check('config-file: flat upsert is idempotent and keeps CRLF', () => {
    const file = path.join(temp, 'cfg', 'retroarch.cfg')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'video_fullscreen = "true"\r\n')

    assert.equal(configFile.setFlatValue(file, 'system_directory', 'C:\\BIOS').changed, true)
    const text = fs.readFileSync(file, 'utf8')
    assert.ok(text.includes('video_fullscreen = "true"\r\n'))
    assert.ok(text.includes('system_directory = "C:\\BIOS"\r\n'))
    assert.ok(!/[^\r]\n/.test(text), 'existing CRLF endings are preserved')

    assert.equal(configFile.setFlatValue(file, 'system_directory', 'C:\\BIOS').changed, false)
    assert.equal(configFile.setFlatValue(file, 'SYSTEM_DIRECTORY', 'C:\\BIOS').changed, false)
    assert.equal(configFile.getFlatValue(file, 'system_directory'), 'C:\\BIOS')
  })

  check('config-file: INI upserts inside the right section', () => {
    const file = path.join(temp, 'cfg', 'PCSX2.ini')

    assert.equal(configFile.setIniValue(file, 'Folders', 'Bios', 'C:\\BIOS\\PCSX2').changed, true)
    assert.equal(configFile.getIniValue(file, 'Folders', 'Bios'), 'C:\\BIOS\\PCSX2')
    assert.equal(configFile.setIniValue(file, 'Folders', 'Bios', 'C:\\BIOS\\PCSX2').changed, false)

    fs.writeFileSync(file, '[A]\r\nx = 1\r\n\r\n[B]\r\ny = 2\r\n')
    configFile.setIniValue(file, 'A', 'z', '3')
    const lines = fs.readFileSync(file, 'utf8').split('\r\n')
    assert.ok(lines.indexOf('z = 3') < lines.indexOf('[B]'), 'new key lands in section A, not B')
    assert.equal(configFile.getIniValue(file, 'B', 'y'), '2')

    configFile.setIniValue(file, 'C', 'k', 'v')
    assert.ok(fs.readFileSync(file, 'utf8').includes('[C]\r\nk = v'))
    assert.equal(configFile.getIniValue(file, 'C', 'k'), 'v')
    assert.equal(configFile.getIniValue(file, 'nope', 'k'), null)
  })

  check('config-file: TOML escapes backslashes', () => {
    const file = path.join(temp, 'cfg', 'melonDS.toml')
    configFile.setTomlString(file, 'DS.BIOS9Path', 'C:\\BIOS\\melonDS\\bios9.bin')
    assert.ok(fs.readFileSync(file, 'utf8').includes('DS.BIOS9Path = "C:\\\\BIOS\\\\melonDS\\\\bios9.bin"'))
    assert.equal(configFile.setTomlString(file, 'DS.BIOS9Path', 'C:\\BIOS\\melonDS\\bios9.bin').changed, false)
  })

  check('detection finds emulators under a search root and skips absent ones', () => {
    const root = path.join(temp, 'installs')
    for (const [dir, exe] of [
      ['RetroArch', 'retroarch.exe'],
      ['PCSX2', 'pcsx2-qt.exe'],
      ['melonDS', 'melonDS.exe'],
    ]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true })
      fs.writeFileSync(path.join(root, dir, exe), '')
    }

    const found = wiring.detectEmulators({ env: {}, extraRoots: [root] })
    const ids = found.map((emulator) => emulator.id)
    assert.deepEqual(ids.sort(), ['melonds', 'pcsx2', 'retroarch'])
    const retroArch = found.find((emulator) => emulator.id === 'retroarch')
    assert.equal(retroArch.installDir, path.join(root, 'RetroArch'))
    assert.equal(retroArch.bios, true)
  })

  check('BIOS wiring: RetroArch gets system_directory, a cores folder and its BIOS subfolder', () => {
    const installDir = path.join(temp, 'emu', 'RetroArch')
    fs.mkdirSync(installDir, { recursive: true })
    const biosRoot = path.join(temp, 'BIOS')
    const romsRoot = path.join(temp, 'ROMS')
    const emulator = { id: 'retroarch', name: 'RetroArch', installDir, exePath: path.join(installDir, 'retroarch.exe') }

    assert.equal(wiring.wireBios(emulator, { biosRoot, romsRoot })[0].changed, true)
    assert.equal(configFile.getFlatValue(path.join(installDir, 'retroarch.cfg'), 'system_directory'), biosRoot)
    assert.ok(fs.existsSync(path.join(installDir, 'cores')))
    assert.ok(fs.existsSync(path.join(biosRoot, 'RetroArch')))
    assert.equal(wiring.wireBios(emulator, { biosRoot, romsRoot })[0].changed, false)
  })

  check('BIOS wiring: PCSX2 follows its portable.ini, otherwise Documents', () => {
    const biosRoot = path.join(temp, 'BIOS')

    const portableDir = path.join(temp, 'emu', 'PCSX2-portable')
    fs.mkdirSync(portableDir, { recursive: true })
    fs.writeFileSync(path.join(portableDir, 'portable.ini'), '')
    wiring.wireBios(
      { id: 'pcsx2', installDir: portableDir, exePath: path.join(portableDir, 'pcsx2-qt.exe') },
      { biosRoot, documentsDir: path.join(temp, 'unused-docs') },
    )
    const portableIni = path.join(portableDir, 'inis', 'PCSX2.ini')
    assert.ok(fs.existsSync(portableIni))
    assert.equal(configFile.getIniValue(portableIni, 'Folders', 'Bios'), path.join(biosRoot, 'PCSX2'))

    const installedDir = path.join(temp, 'emu', 'PCSX2-installed')
    fs.mkdirSync(installedDir, { recursive: true })
    const documentsDir = path.join(temp, 'Documents')
    wiring.wireBios(
      { id: 'pcsx2', installDir: installedDir, exePath: path.join(installedDir, 'pcsx2-qt.exe') },
      { biosRoot, documentsDir },
    )
    assert.ok(fs.existsSync(path.join(documentsDir, 'PCSX2', 'inis', 'PCSX2.ini')))
    assert.ok(!fs.existsSync(path.join(installedDir, 'inis')), 'non-portable install is left alone')
  })

  check('BIOS wiring: DuckStation and melonDS', () => {
    const biosRoot = path.join(temp, 'BIOS')

    const duckDir = path.join(temp, 'emu', 'DuckStation')
    fs.mkdirSync(duckDir, { recursive: true })
    fs.writeFileSync(path.join(duckDir, 'portable.txt'), '')
    wiring.wireBios(
      { id: 'duckstation', installDir: duckDir, exePath: path.join(duckDir, 'duckstation.exe') },
      { biosRoot, documentsDir: path.join(temp, 'unused-docs') },
    )
    assert.equal(
      configFile.getIniValue(path.join(duckDir, 'settings.ini'), 'BIOS', 'SearchDirectory'),
      path.join(biosRoot, 'DuckStation'),
    )

    const melonDir = path.join(temp, 'emu', 'melonDS')
    fs.mkdirSync(melonDir, { recursive: true })
    const changes = wiring.wireBios(
      { id: 'melonds', installDir: melonDir, exePath: path.join(melonDir, 'melonDS.exe') },
      { biosRoot },
    )
    assert.equal(changes.length, 3)
    assert.ok(changes.every((change) => change.changed))
    const toml = fs.readFileSync(path.join(melonDir, 'melonDS.toml'), 'utf8')
    assert.ok(toml.includes('DS.BIOS9Path'))
    assert.ok(toml.includes('DS.FirmwarePath'))
  })

  check('BIOS wiring: MAME appends its folders to an existing rompath', () => {
    const biosRoot = path.join(temp, 'BIOS')
    const romsRoot = path.join(temp, 'ROMS')
    const mameDir = path.join(temp, 'emu', 'mame')
    fs.mkdirSync(mameDir, { recursive: true })
    const ini = path.join(mameDir, 'mame.ini')
    fs.writeFileSync(ini, 'rompath C:\\myroms\r\nskip_gameinfo 1\r\n')
    const emulator = { id: 'mame', installDir: mameDir, exePath: path.join(mameDir, 'mame.exe') }

    wiring.wireBios(emulator, { biosRoot, romsRoot })
    const rompath = configFile.getRawLineValue(ini, 'rompath')
    assert.ok(rompath.startsWith('C:\\myroms;'), 'the existing path is kept first')
    assert.ok(rompath.split(';').includes(path.join(romsRoot, 'mame')))
    assert.ok(rompath.split(';').includes(path.join(biosRoot, 'MAME')))
    assert.ok(fs.readFileSync(ini, 'utf8').includes('skip_gameinfo 1'))

    assert.equal(wiring.wireBios(emulator, { biosRoot, romsRoot })[0].changed, false)
    assert.throws(() => wiring.wireBios(emulator, { biosRoot }), /ROM root/)
  })

  check('RetroAchievements: RetroArch, Dolphin and PCSX2 (token in secrets.ini)', () => {
    const base = path.join(temp, 'ra')
    const documentsDir = path.join(base, 'Documents')
    const appDataDir = path.join(base, 'AppData')

    const retroArchDir = path.join(base, 'RetroArch')
    const dolphinDir = path.join(base, 'Dolphin')
    const pcsx2Dir = path.join(base, 'PCSX2')
    for (const dir of [retroArchDir, dolphinDir, pcsx2Dir]) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(pcsx2Dir, 'portable.ini'), '')

    const results = wiring.applyAchievements({
      username: 'player',
      token: 'secret-token',
      documentsDir,
      appDataDir,
      emulators: [
        { id: 'retroarch', installDir: retroArchDir, exePath: path.join(retroArchDir, 'retroarch.exe') },
        { id: 'dolphin', installDir: dolphinDir, exePath: path.join(dolphinDir, 'Dolphin.exe') },
        { id: 'pcsx2', installDir: pcsx2Dir, exePath: path.join(pcsx2Dir, 'pcsx2-qt.exe') },
      ],
    })

    assert.equal(results.length, 3)
    assert.ok(results.every((result) => !result.error), 'no emulator fails')

    const cfg = path.join(retroArchDir, 'retroarch.cfg')
    assert.equal(configFile.getFlatValue(cfg, 'cheevos_username'), 'player')
    assert.equal(configFile.getFlatValue(cfg, 'cheevos_enable'), 'true')

    const dolphinIni = path.join(documentsDir, 'Dolphin Emulator', 'Config', 'RetroAchievements.ini')
    assert.equal(configFile.getIniValue(dolphinIni, 'Achievements', 'ApiToken'), 'secret-token')
    assert.equal(configFile.getIniValue(dolphinIni, 'Achievements', 'Enabled'), 'True')

    const inis = path.join(pcsx2Dir, 'inis')
    assert.equal(configFile.getIniValue(path.join(inis, 'PCSX2.ini'), 'Achievements', 'Username'), 'player')
    assert.equal(configFile.getIniValue(path.join(inis, 'secrets.ini'), 'Achievements', 'Token'), 'secret-token')
    assert.equal(configFile.getIniValue(path.join(inis, 'PCSX2.ini'), 'Achievements', 'Token'), null)

    assert.throws(() => wiring.applyAchievements({ token: 'x', emulators: [] }), /username is required/)
  })

  check('wireAll isolates a failing emulator from the rest', () => {
    const goodDir = path.join(temp, 'emu', 'RetroArch')
    const badDir = path.join(temp, 'emu', 'DuckStation')
    const results = wiring.wireAll({
      biosRoot: path.join(temp, 'BIOS'),
      romsRoot: path.join(temp, 'ROMS'),
      documentsDir: path.join(temp, 'Documents'),
      emulators: [
        { id: 'retroarch', installDir: goodDir, exePath: path.join(goodDir, 'retroarch.exe') },
        { id: 'duckstation', installDir: badDir, exePath: path.join(badDir, 'duckstation.exe') },
        { id: 'dolphin', installDir: path.join(temp, 'emu', 'Dolphin'), exePath: 'x' },
      ],
    })

    assert.equal(results.length, 3)
    assert.equal(results[0].error, undefined)
    assert.ok(results[0].changes.length > 0)
    assert.deepEqual(results[2].changes, [], 'Dolphin is intentionally untouched')
  })

  check('romFolders points every platform at <root>/<slug>', () => {
    const folders = wiring.romFolders(path.join(temp, 'ROMS'))
    assert.equal(folders.length, baseline.count)
    assert.equal(folders.find((folder) => folder.slug === 'psx').folder, path.join(temp, 'ROMS', 'psx'))
  })

  check('library lists only a platform\'s extensions, at the depth it is given', () => {
    const root = path.join(temp, 'listing')
    const platform = platforms.find('snes')
    fixture(path.join(root, 'snes', 'Alpha.sfc'))
    fixture(path.join(root, 'snes', 'Beta.txt'))
    fixture(path.join(root, 'snes', 'Disc1', 'Inner.sfc'))
    fixture(path.join(root, 'snes', 'Disc1', 'Disc2', 'Deeper', 'Too.sfc'))

    const shallow = library.listRoms(path.join(root, 'snes'), platform, { maxDepth: 0 })
    assert.deepEqual(shallow.map((game) => game.title), ['Alpha'])

    const deep = library.listRoms(path.join(root, 'snes'), platform, { maxDepth: 1 })
    assert.deepEqual(deep.map((game) => game.title), ['Alpha', 'Inner'])
    assert.equal(deep[0].extension, '.sfc')
    assert.equal(deep[0].path, path.join(root, 'snes', 'Alpha.sfc'))

    const capped = library.listRoms(path.join(root, 'snes'), platform, { maxDepth: 3, maxGames: 1 })
    assert.equal(capped.length, 1)

    assert.throws(() => library.listRoms(root, 'not-a-system'), /not in the platform table/)
  })

  check('library resolves the registry first, then the core map', () => {
    const install = path.join(temp, 'RetroArch')
    const retroArch = { id: 'retroarch', name: 'RetroArch', exePath: path.join(install, 'retroarch.exe'), installDir: install }
    const registry = new EmulatorRegistry()
    registry.set('psx', path.join(temp, 'DuckStation', 'duckstation-qt-x64-ReleaseLTCG.exe'))

    const picked = library.launcherFor('psx', { registry, found: [retroArch] })
    assert.equal(picked.source, 'registry')
    assert.equal(picked.config.emulatorPath, path.join(temp, 'DuckStation', 'duckstation-qt-x64-ReleaseLTCG.exe'))
    assert.equal(library.launcherName(picked), 'DuckStation')

    const automatic = library.launcherFor('snes', { registry, found: [retroArch] })
    assert.equal(automatic.source, 'core-map')
    assert.equal(library.launcherName(automatic), 'RetroArch')
    assert.ok(automatic.config.argumentTemplate.includes(retroArchCores.getCoreFileName('snes')))

    assert.equal(library.launcherFor('snes', { registry, found: [] }), null)
    assert.equal(library.launcherFor('psx', { found: [] }), null)
  })

  check('library builds argv the template asks for', () => {
    const romPath = path.join(temp, 'Sony PlayStation', 'Game One.chd')
    const built = library.buildCommand(
      { config: { emulatorPath: path.join(temp, 'retroarch.exe'), argumentTemplate: '-L "cores\\snes9x_libretro.dll" "{rom}"' } },
      romPath,
    )
    assert.equal(built.emulatorPath, path.join(temp, 'retroarch.exe'))
    assert.deepEqual(built.args, ['-L', 'cores\\snes9x_libretro.dll', romPath])

    const standalone = library.buildCommand({ emulatorPath: path.join(temp, 'duckstation.exe') }, romPath)
    assert.deepEqual(standalone.args, [romPath])
  })

  check('library scans folders into one sorted library', () => {
    const root = path.join(temp, 'scanned')
    fixture(path.join(root, 'snes', 'One.sfc'))
    fixture(path.join(root, 'psx', 'Two.chd'))
    fixture(path.join(root, 'n64', 'readme.txt'))

    const result = library.scan({ romsRoot: root, found: [] })
    assert.deepEqual(result.platforms.map((platform) => platform.slug), ['psx', 'snes'])
    assert.deepEqual(result.platforms.map((platform) => platform.count), [1, 1])
    assert.equal(result.totalGames, 2)
    assert.equal(result.platforms[0].launcher, null, 'nothing installed means no launcher')
    assert.equal(result.coreVersion, version)
    assert.equal(result.platformsKnown, baseline.count)
    assert.equal(result.romsRoot, root)
  })

  check('library refuses unknown platforms, foreign paths and missing emulators', () => {
    const root = path.join(temp, 'guarded')
    const rom = fixture(path.join(root, 'snes', 'Game.sfc'))
    const outside = fixture(path.join(temp, 'elsewhere.sfc'))

    assert.throws(() => library.launch({ romsRoot: root, slug: 'not-a-system', romPath: rom }), /not in the platform table/)
    assert.throws(() => library.launch({ romsRoot: root, slug: 'snes', romPath: outside }), /is not in/)
    assert.throws(() => library.launch({ romsRoot: root, slug: 'snes', romPath: path.join(root, 'snes', 'Gone.sfc') }), /not there any more/)
    assert.throws(() => library.launch({ romsRoot: root, slug: 'snes', romPath: rom, found: [] }), /No emulator for Super Nintendo/)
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
