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
const { platforms, retroArchCores, emulatorConfig, EmulatorRegistry, configFile, wiring, library, apiKeys } = core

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
    assert.equal(retroArchCores.getCoreFileName('nes'), 'nestopia_libretro.dll')
    assert.equal(retroArchCores.getCore('nes'), 'nestopia')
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

    // The living-room settings ride along as their own file, which the launch appends: nothing on
    // screen, no menu, and the Guide button out of a game.
    const kiosk = fs.readFileSync(path.join(installDir, wiring.RETROARCH_KIOSK_FILE), 'utf8')
    assert.ok(kiosk.includes('video_font_enable = "false"'))
    assert.ok(kiosk.includes('input_menu_toggle = "nul"'))
    assert.ok(kiosk.includes('input_menu_toggle_gamepad_combo = "0"'))
    // Leaving is the launcher's card, so RetroArch must not also quit on a pad button itself.
    assert.ok(kiosk.includes('input_enable_hotkey_btn = "nul"'))
    assert.ok(kiosk.includes('input_exit_emulator_btn = "nul"'))
    assert.ok(kiosk.includes('quit_press_twice = "false"'))
    // Saving and loading are the panel's rows: it sends these keys itself, and no pad button is bound
    // to either, so a resting thumb cannot overwrite a save.
    assert.ok(kiosk.includes('input_save_state = "f2"'))
    assert.ok(kiosk.includes('input_save_state_btn = "nul"'))
    assert.ok(kiosk.includes('input_load_state = "f4"'))
    assert.ok(kiosk.includes('input_load_state_btn = "nul"'))
    // Written once per pass, byte for byte, so it cannot drift from the settings it was written for.
    assert.equal(wiring.wireBios(emulator, { biosRoot, romsRoot }).length, 1)
  })

  check('BIOS wiring: RetroArch is moved to XInput for the virtual pad, and keeps a driver that was chosen', () => {
    const installDir = path.join(temp, 'emu', 'RetroArch-input')
    fs.mkdirSync(installDir, { recursive: true })
    const cfg = path.join(installDir, 'retroarch.cfg')
    const biosRoot = path.join(temp, 'BIOS-input')
    const emulator = { id: 'retroarch', name: 'RetroArch', installDir, exePath: path.join(installDir, 'retroarch.exe') }

    // SDL opens the controller itself, which paints over the lights NetShell set for it; XInput only
    // sees NetShell's virtual Xbox pad, so wiring moves it there.
    fs.writeFileSync(cfg, 'input_joypad_driver = "sdl2"\r\n')
    const first = wiring.wireInput(emulator, {})
    assert.equal(first.length, 1)
    assert.equal(first[0].changed, true)
    assert.equal(configFile.getFlatValue(cfg, 'input_joypad_driver'), 'xinput')
    // Once it is XInput there is nothing left to change.
    assert.equal(wiring.wireInput(emulator, {}).length, 0)

    // A driver someone picked is theirs: only the shipped one is corrected.
    fs.writeFileSync(cfg, 'input_joypad_driver = "dinput"\r\n')
    assert.equal(wiring.wireInput(emulator, {}).length, 0)
    assert.equal(configFile.getFlatValue(cfg, 'input_joypad_driver'), 'dinput')
  })

  check('API keys: one store per profile, shared and trimmed, unknown fields dropped', () => {
    const appDataDir = path.join(temp, 'appdata-keys')
    assert.equal(apiKeys.filePath({ appDataDir }), path.join(appDataDir, 'netshell', 'api.json'))

    const written = apiKeys.set(
      {
        retroachievements: { username: '  someone  ', key: ' abc123 ' },
        github: { token: ' ghp_x ' },
        evil: { token: 'nope' },
      },
      { appDataDir },
    )
    assert.equal(written.ok, true)

    // A second program reading the same profile sees what the first saved: there is one file.
    const read = apiKeys.get({ appDataDir })
    assert.equal(read.retroachievements.username, 'someone')
    assert.equal(read.retroachievements.key, 'abc123')
    assert.equal(read.github.token, 'ghp_x')
    assert.equal(read.evil, undefined)
    assert.equal(read.igdb.clientId, '')

    // Nothing saved yet is every field empty, not a throw.
    assert.equal(apiKeys.get({ appDataDir: path.join(temp, 'appdata-none') }).igdb.clientSecret, '')
  })

  check('Wiring: MAME turns gamepads on once and leaves the provider alone', () => {
    const installDir = path.join(temp, 'emu', 'MAME-input')
    fs.mkdirSync(installDir, { recursive: true })
    const ini = path.join(installDir, 'mame.ini')
    fs.writeFileSync(ini, 'joystick                  0\r\n#\r\n# OSD INPUT OPTIONS\r\n#\r\njoystickprovider          auto\r\n')
    const emulator = { id: 'mame', installDir, exePath: path.join(installDir, 'mame.exe') }
    const biosRoot = path.join(temp, 'BIOS-mame')
    const romsRoot = path.join(temp, 'ROMS-mame')

    assert.equal(wiring.wireBios(emulator, { biosRoot, romsRoot }).length, 1)
    assert.equal(wiring.wireInput(emulator, {}).length, 1)
    assert.equal(configFile.getRawLineValue(ini, 'joystick'), '1')
    // winhybrid still reads a DualSense through its DirectInput half: only the switch was missing.
    assert.equal(configFile.getRawLineValue(ini, 'joystickprovider'), 'auto')
    assert.equal(wiring.wireInput(emulator, {}).length, 0)
  })

  check('Wiring: Xenia is moved off an explicit XInput driver, and "any" is left alone', () => {
    const installDir = path.join(temp, 'emu', 'Xenia')
    fs.mkdirSync(installDir, { recursive: true })
    const cfg = path.join(installDir, 'xenia-canary.config.toml')
    const emulator = { id: 'xenia', installDir, exePath: path.join(installDir, 'xenia_canary.exe') }
    const biosRoot = path.join(temp, 'BIOS-xenia')

    fs.writeFileSync(cfg, '[HID]\r\nhid = "xinput"\r\nkeyboard_mode = 0\r\n')
    assert.equal(wiring.wireInput(emulator, {})[0].changed, true)
    assert.equal(configFile.getFlatValue(cfg, 'hid'), 'sdl')
    assert.equal(wiring.wireInput(emulator, {}).length, 0)

    // "any" already builds SDL and skips XInput, so it is not the setting that needs correcting.
    fs.writeFileSync(cfg, '[HID]\r\nhid = "any"\r\n')
    assert.deepEqual(wiring.wireInput(emulator, {}), [])
  })

  // A folder nothing published a pad in: wiring that is given no pad must read none rather than
  // finding the one this machine happens to be running with.
  const noPad = path.join(temp, 'appdata-no-pad')

  check('Wiring: RPCS3 names the handler of the connected pad, and writes nothing without one', () => {
    const installDir = path.join(temp, 'emu', 'RPCS3')
    fs.mkdirSync(path.join(installDir, 'config'), { recursive: true })
    const emulator = { id: 'rpcs3', installDir, exePath: path.join(installDir, 'rpcs3.exe') }
    const biosRoot = path.join(temp, 'BIOS-rpcs3')
    const file = path.join(installDir, 'config', 'input_configs', 'global', 'Default.yml')

    // No pad seen, or one RPCS3 has no handler for: nothing is written rather than guessed at.
    assert.deepEqual(wiring.wireInput(emulator, { appDataDir: noPad }), [])
    assert.deepEqual(wiring.wireInput(emulator, { appDataDir: noPad, padName: 'Nintendo Switch Pro Controller' }), [])
    assert.ok(!fs.existsSync(file))

    // An Xbox pad gets the XInput handler, never the DualSense one.
    assert.equal(wiring.wireInput(emulator, { padName: 'Xbox Wireless Controller' })[0].changed, true)
    let text = fs.readFileSync(file, 'utf8')
    assert.ok(/Handler: XInput/.test(text))
    assert.ok(/Device: "XInput Pad #1"/.test(text))
    assert.ok(!/DualSense/.test(text))
    assert.deepEqual(wiring.wireInput(emulator, { padName: 'Xbox Wireless Controller' }), [])

    // Each Sony pad is named for itself, the DualSense before the DualShock 4 it also resembles.
    fs.rmSync(file, { force: true })
    wiring.wireInput(emulator, { padName: 'DualSense Wireless Controller' })
    text = fs.readFileSync(file, 'utf8')
    assert.ok(/Handler: DualSense/.test(text))
    assert.ok(/Device: "DualSense Pad #1"/.test(text))

    fs.rmSync(file, { force: true })
    wiring.wireInput(emulator, { padName: 'Sony Computer Entertainment Wireless Controller' })
    text = fs.readFileSync(file, 'utf8')
    assert.ok(/Handler: DualShock 4/.test(text))
    assert.ok(/Device: "DS4 Pad #1"/.test(text))

    // A profile that already names a handler is someone's choice.
    fs.writeFileSync(file, 'Player 1 Input:\r\n  Handler: Keyboard\r\n')
    assert.deepEqual(wiring.wireInput(emulator, { padName: 'DualSense Wireless Controller' }), [])
    assert.ok(/Handler: Keyboard/.test(fs.readFileSync(file, 'utf8')))
  })

  check('Wiring: Cemu gets an SDL controller profile for the pad that is connected', () => {
    const installDir = path.join(temp, 'emu', 'Cemu')
    fs.mkdirSync(path.join(installDir, 'portable'), { recursive: true })
    const emulator = { id: 'cemu', installDir, exePath: path.join(installDir, 'Cemu.exe') }
    const biosRoot = path.join(temp, 'BIOS-cemu')
    const file = path.join(installDir, 'portable', 'controllerProfiles', 'controller0.xml')

    // No GUID means no controller Cemu could match, so nothing is written rather than guessed at.
    assert.deepEqual(wiring.wireInput(emulator, { appDataDir: noPad }), [])
    assert.deepEqual(wiring.wireInput(emulator, { padGuid: 'not-a-guid' }), [])
    assert.ok(!fs.existsSync(file))

    const guid = '030000004c050000c405000011810000'
    const changes = wiring.wireInput(emulator, { padGuid: guid, padName: 'DualSense Wireless Controller' })
    assert.equal(changes[0].changed, true)
    const text = fs.readFileSync(file, 'utf8')
    assert.ok(text.includes('<api>SDLController</api>'))
    assert.ok(text.includes(`<uuid>0_${guid}</uuid>`))
    assert.ok(text.includes('<display_name>DualSense Wireless Controller</display_name>'))
    // Cemu's own default mapping: face buttons, shoulders and the sticks as axes.
    assert.ok(/<mapping>1<\/mapping>\s*<button>1<\/button>/.test(text))
    assert.ok(/<mapping>7<\/mapping>\s*<button>42<\/button>/.test(text))
    assert.ok(/<mapping>17<\/mapping>\s*<button>45<\/button>/.test(text))
    assert.ok(/<mapping>24<\/mapping>\s*<button>40<\/button>/.test(text))

    // A profile Cemu already holds is not replaced.
    assert.deepEqual(wiring.wireInput(emulator, { padGuid: guid }), [])

    // The XInput profile is the one that cannot see this pad, so it is the one that is replaced.
    fs.writeFileSync(file, '<emulated_controller>\n\t<controller>\n\t\t<api>XInput</api>\n\t\t<uuid>0</uuid>\n\t</controller>\n</emulated_controller>\n')
    assert.equal(wiring.wireInput(emulator, { padGuid: guid })[0].changed, true)
    assert.ok(fs.readFileSync(file, 'utf8').includes('<api>SDLController</api>'))
  })

  check('Wiring: the pad comes from the feed when a pass is not handed one', () => {
    const appDataDir = path.join(temp, 'appdata-pad')
    fs.mkdirSync(path.join(appDataDir, 'netshell'), { recursive: true })
    fs.writeFileSync(
      path.join(appDataDir, 'netshell', 'pad-feed.json'),
      JSON.stringify({ port: 1, token: 't', pid: 1, pad: { name: 'DualSense Wireless Controller', guid: '050057564C050000E60C000000006800' } }),
    )
    assert.deepEqual(wiring.connectedPad(appDataDir), {
      name: 'DualSense Wireless Controller',
      guid: '050057564c050000e60c000000006800',
    })
    // Nothing published, or a file that is not a feed: no pad rather than a guess.
    assert.deepEqual(wiring.connectedPad(path.join(temp, 'appdata-empty')), { name: '', guid: '' })

    // A pass that names the pad but not its GUID still gets Cemu its profile from the feed.
    const cemuDir = path.join(temp, 'emu', 'Cemu-feed')
    fs.mkdirSync(cemuDir, { recursive: true })
    const cemu = { id: 'cemu', installDir: cemuDir, exePath: path.join(cemuDir, 'Cemu.exe') }
    wiring.wireInput(cemu, { appDataDir, padName: 'DualSense Wireless Controller' })
    assert.ok(
      fs
        .readFileSync(path.join(appDataDir, 'Cemu', 'controllerProfiles', 'controller0.xml'), 'utf8')
        .includes('0_050057564c050000e60c000000006800'),
    )
  })

  check('Library: a RetroArch launch appends the NetShell config, when it is there', () => {
    const installDir = path.join(temp, 'emu', 'RetroArch-launch')
    fs.mkdirSync(path.join(installDir, 'cores'), { recursive: true })
    const emulatorPath = path.join(installDir, 'retroarch.exe')
    const launcher = { emulatorPath, argumentTemplate: '-f -L "cores/snes9x_libretro.dll" "{rom}"' }
    const rom = path.join(temp, 'game.sfc')

    // Nothing written yet: the launch is exactly what it was before the config existed.
    const plain = library.buildCommand(launcher, rom)
    assert.ok(plain.args.includes('-f'))
    assert.ok(!plain.args.some((arg) => arg.startsWith('--appendconfig=')))

    fs.writeFileSync(path.join(installDir, wiring.RETROARCH_KIOSK_FILE), 'video_font_enable = "false"\n')
    const withKiosk = library.buildCommand(launcher, rom)
    assert.ok(
      withKiosk.args.includes(`--appendconfig=${path.join(installDir, wiring.RETROARCH_KIOSK_FILE)}`),
      'the appended config is named on the command line',
    )
    assert.ok(withKiosk.args.some((arg) => arg.endsWith('game.sfc')), 'the ROM is still last')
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
    // RetroArch always gets fullscreen, even from a template that does not ask for it.
    assert.deepEqual(built.args, ['-f', '-L', 'cores\\snes9x_libretro.dll', romPath])

    const asked = library.buildCommand(
      { emulatorPath: path.join(temp, 'retroarch.exe'), argumentTemplate: '-f -L "cores\\snes9x_libretro.dll" "{rom}"' },
      romPath,
    )
    assert.deepEqual(asked.args, ['-f', '-L', 'cores\\snes9x_libretro.dll', romPath])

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

// The metadata module is the one part that talks to the network, so its checks are async and every
// request in them is a stub: a fetch that returns a fixture, or one that fails on purpose.
async function checkAsync(label, fn) {
  try {
    await fn()
    checks += 1
  } catch (error) {
    failures += 1
    console.error(`FAIL ${label}: ${error.message}`)
  }
}

const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

async function metadataChecks() {
  const arcadeEntry = {
    game_name: 'mslug',
    title: 'Metal Slug (set 1)',
    short_title: 'Metal Slug',
    year: '1996',
    manufacturer: 'Nazca',
    genre: 'Platform',
    players: 2,
    url_image_title: 'https://adb.arcadeitalia.net/media/title/mslug.png',
    url: 'https://adb.arcadeitalia.net/dettaglio_mame.php?game_name=mslug',
  }

  await checkAsync('metadata reads an arcade romset from ArcadeItalia', async () => {
    core.metadata.clearCache()
    const calls = []
    const fetchImpl = async (url) => {
      calls.push(String(url))
      return json({ release: 6, result: [arcadeEntry] })
    }

    const found = await core.metadata.lookup({
      game: { id: 'C:\\Roms\\mame\\mslug.zip', file: 'mslug.zip', title: 'mslug' },
      platform: { slug: 'mame', category: 'Arcade' },
      fetchImpl,
    })

    assert.equal(found.source, 'arcadeitalia')
    assert.equal(found.title, 'Metal Slug')
    assert.equal(found.year, '1996')
    assert.equal(found.maker, 'Nazca')
    assert.equal(found.image, arcadeEntry.url_image_title)
    assert.match(calls[0], /ajax=query_mame/)
    assert.match(calls[0], /game_name=mslug$/)

    // the same game again comes out of the cache, without a second request
    await core.metadata.lookup({ game: { id: 'C:\\Roms\\mame\\mslug.zip', file: 'mslug.zip' }, platform: { category: 'Arcade' }, fetchImpl })
    assert.equal(calls.length, 1)
  })

  await checkAsync('metadata reads a console game from IGDB with the token', async () => {
    core.metadata.clearCache()
    const seen = []
    const fetchImpl = async (url, options = {}) => {
      seen.push({ url: String(url), options })
      if (String(url).includes('id.twitch.tv')) return json({ access_token: 'tok123', expires_in: 5000 })
      return json([
        {
          name: 'Super Mario World',
          first_release_date: 662688000,
          cover: { image_id: 'abc123' },
          genres: [{ name: 'Platform' }],
          url: 'https://www.igdb.com/games/super-mario-world',
        },
      ])
    }

    const found = await core.metadata.lookup({
      game: { id: 'x', file: 'Super Mario World.sfc', title: 'Super Mario World' },
      platform: { slug: 'snes', category: 'Home Console' },
      igdb: { clientId: 'id1', clientSecret: 'secret1' },
      fetchImpl,
    })

    assert.equal(found.source, 'igdb')
    assert.equal(found.title, 'Super Mario World')
    assert.equal(found.year, '1991')
    assert.equal(found.image, 'https://images.igdb.com/igdb/image/upload/t_cover_big/abc123.jpg')
    assert.equal(seen.length, 2)
    assert.equal(seen[1].options.headers['client-id'], 'id1')
    assert.equal(seen[1].options.headers.authorization, 'Bearer tok123')
    assert.match(seen[1].options.body, /search "Super Mario World"/)
  })

  await checkAsync('metadata narrows by resolved platform id and keeps the most-rated cover', async () => {
    core.metadata.clearCache()
    const calls = []
    const fetchImpl = async (url, options = {}) => {
      calls.push({ url: String(url), body: String(options.body || '') })
      if (String(url).includes('id.twitch.tv')) return json({ access_token: 'tok123', expires_in: 5000 })
      if (String(url).includes('/v4/platforms')) return json([{ id: 19, name: 'Super Nintendo Entertainment System' }])
      return json([
        // search order puts the fan romhack first; the real game is only the more-rated one
        { name: 'Super Mario World Romhack', cover: { image_id: 'hack' }, rating_count: 4 },
        { name: 'Super Mario World', cover: { image_id: 'real' }, rating_count: 901, first_release_date: 662688000 },
      ])
    }

    const found = await core.metadata.lookup({
      game: { id: 'x', file: 'Super Mario World.sfc', title: 'Super Mario World' },
      platform: { slug: 'snes', name: 'Super Nintendo Entertainment System', category: 'Home Console' },
      igdb: { clientId: 'id1', clientSecret: 'secret1' },
      fetchImpl,
    })

    const platforms = calls.find((call) => call.url.includes('/v4/platforms'))
    const games = calls.filter((call) => call.url.includes('/v4/games'))
    assert.match(platforms.body, /search "Super Nintendo Entertainment System"/)
    assert.equal(games.length, 1)
    assert.match(games[0].body, /where platforms = \(19\);/)
    assert.match(games[0].body, /rating_count/)
    assert.match(games[0].body, /limit 10;/)
    assert.equal(found.title, 'Super Mario World')
    assert.equal(found.image, 'https://images.igdb.com/igdb/image/upload/t_cover_big/real.jpg')
  })

  await checkAsync('metadata lists manual cover candidates, and explains IGDB refusals', async () => {
    core.metadata.clearCache()
    const fetchImpl = async (url, options = {}) => {
      if (String(url).includes('id.twitch.tv')) return json({ access_token: 'tok123', expires_in: 5000 })
      if (String(options.body).includes('limit 20;')) {
        return json([
          { name: 'Metal Slug', cover: { image_id: 'slug' }, first_release_date: 820454400, rating_count: 88 },
          { name: 'No Art', rating_count: 3 },
        ])
      }
      return json([])
    }

    const rows = await core.metadata.search({ name: 'Metal Slug', igdb: { clientId: 'id1', clientSecret: 'secret1' }, fetchImpl })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].source, 'igdb')
    assert.equal(rows[0].ref, 'slug')
    assert.equal(rows[0].title, 'Metal Slug')
    assert.equal(rows[0].year, '1996')
    assert.equal(rows[0].image, 'https://images.igdb.com/igdb/image/upload/t_cover_small/slug.jpg')

    const chosen = await core.metadata.resolveCandidate({ candidate: rows[0] })
    assert.equal(chosen.image, 'https://images.igdb.com/igdb/image/upload/t_cover_big/slug.jpg')

    await assert.rejects(
      () => core.metadata.search({ name: 'Metal Slug', igdb: {}, fetchImpl }),
      /Enter your IGDB Client ID and Secret/,
    )

    const refused = async (url) => {
      if (String(url).includes('id.twitch.tv')) return json({ access_token: 'tok123', expires_in: 5000 })
      return json({ message: 'Unauthorized' }, 401)
    }
    await assert.rejects(
      () => core.metadata.search({ name: 'Metal Slug', igdb: { clientId: 'id1', clientSecret: 'bad' }, fetchImpl: refused }),
      /IGDB rejected the request \(HTTP 401\)/,
    )
  })

  await checkAsync('metadata asks nothing without credentials, and returns null on no match', async () => {
    core.metadata.clearCache()
    const never = async () => {
      throw new Error('no request should be made')
    }
    assert.equal(await core.metadata.lookup({ game: { id: 'y', title: 'Zelda' }, platform: { category: 'Home Console' }, fetchImpl: never }), null)

    const empty = async () => json({ release: 6, result: [] })
    assert.equal(await core.metadata.lookup({ game: { id: 'z', file: 'unknown.zip' }, platform: { category: 'Arcade' }, fetchImpl: empty }), null)
  })

  await checkAsync('metadata enriches a batch and drops the failures', async () => {
    core.metadata.clearCache()
    const fetchImpl = async (url) => {
      if (String(url).includes('game_name=bad')) return json({ error: 'down' }, 503)
      return json({ result: [{ title: 'Ok', year: '1990' }] })
    }

    const found = await core.metadata.enrich({
      games: [{ id: 'a', file: 'good.zip' }, { id: 'b', file: 'bad.zip' }, { id: 'c', file: 'alsogood.zip' }],
      platform: { category: 'Arcade' },
      fetchImpl,
      max: 2,
    })

    assert.deepEqual(Object.keys(found), ['a'])
    assert.equal(found.a.title, 'Ok')
  })
}

metadataChecks().then(() => {
  if (failures > 0) {
    console.error(`selftest: FAILED - ${failures} of ${checks + failures} checks`)
    process.exit(1)
  }

  console.log(`selftest: OK - ${checks} checks against ${baseline.count} platforms`)
})
