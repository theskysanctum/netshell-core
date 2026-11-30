'use strict'

// Emulator detection plus the config wiring that makes a fresh emulator install usable: point its
// BIOS/firmware folder at NetShell's shared BIOS root, point RetroArch's system_directory and cores
// folder at it, and push a RetroAchievements login into every emulator that supports one.
//
// Every step is idempotent and per-emulator: a missing or locked config for one emulator does not
// stop the others, and running the same pass twice changes no file the second time.
//
// The input side is wired the same way: a pad driver that cannot see a DualSense is what a fresh
// emulator ships with, and NetShell stands its own virtual pad down for an emulator to read the
// controller itself, so RetroArch, RPCS3, Xenia and MAME are moved to a driver that reads one.
// Cemu is not: its controller lives in a per-slot profile that names the pad by its SDL GUID, which
// cannot be written without the pad in hand — its API is chosen in Cemu's own settings.
//
// What is deliberately NOT wired (the same judgement the predecessor code recorded, not guesses):
//   Dolphin, Xenia   need no BIOS/firmware at all
//   Cemu, Azahar, Vita3K, RPCS3, Supermodel, xemu   no single settable directory, or the exact
//   config key/location could not be confirmed against an authoritative source. Wiring those
//   would fail silently, which is worse than leaving them alone.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const configFile = require('./config-file')
const platforms = require('./platforms')
const { DEFAULT_ARGUMENT_TEMPLATE } = require('./emulator-config')

/**
 * The launch configuration each recognized emulator gets: a flag that starts it full screen, or
 * straight into the game, instead of leaving the TV looking at a window or a menu.
 *
 * This is the table GridShell kept on each platform row, brought over unchanged, including the
 * ones deliberately left out: DuckStation already opens full screen from its own config, RetroArch
 * is forced full screen by library.buildCommand because its launch line is per-core and cannot be a
 * fixed template here, and Mini vMac has no command-line fullscreen flag at all - inventing one
 * that does not exist is worse than leaving it alone.
 *
 * Matched by substring because release builds vary ("PPSSPPWindows64.exe", "Cemu_1.2.3.exe");
 * first match wins. This is the one place a template lives: every row in EMULATORS takes its own
 * from here, and anything else installed still launches with just the ROM path.
 */
const KNOWN_LAUNCH_TEMPLATES = [
  { exeContains: 'dolphin', argumentTemplate: '-b -e "{rom}" -C Dolphin.Display.Fullscreen=True' },
  { exeContains: 'pcsx2', argumentTemplate: '-fullscreen "{rom}"' },
  { exeContains: 'rpcs3', argumentTemplate: '--no-gui --fullscreen "{rom}"' },
  { exeContains: 'shadps4', argumentTemplate: '--fullscreen true "{rom}"' },
  { exeContains: 'cemu', argumentTemplate: '-f -g "{rom}"' },
  { exeContains: 'vita3k', argumentTemplate: '--fullscreen "{rom}"' },
  { exeContains: 'xemu', argumentTemplate: '-full-screen -dvd_path "{rom}"' },
  { exeContains: 'xenia', argumentTemplate: '--fullscreen=true "{rom}"' },
  { exeContains: 'ruffle', argumentTemplate: '--fullscreen --scale=show-all --force-scale "{rom}"' },
  { exeContains: 'azahar', argumentTemplate: '-f "{rom}"' },
  { exeContains: 'melonds', argumentTemplate: '-f "{rom}"' },
  { exeContains: 'ppsspp', argumentTemplate: '--fullscreen "{rom}"' },
  { exeContains: 'mame', argumentTemplate: '-nowindow "{rom}"' },
  { exeContains: 'supermodel', argumentTemplate: '"{rom}" -fullscreen' },
  { exeContains: 'vpinballx', argumentTemplate: '-Play "{rom}"' },
]

/**
 * The template to launch this exe with, given the one already configured.
 *
 * A template that has been set to anything but the untouched default is the user's own and is
 * returned unchanged - same rule GridShell's platform rows used, so choosing an emulator never
 * silently rewrites a launch line someone wrote on purpose.
 */
function launchTemplate(exePath, current = null) {
  if (typeof current === 'string' && current.length > 0 && current !== DEFAULT_ARGUMENT_TEMPLATE) return current

  const name = path.basename(String(exePath || '')).toLowerCase()
  if (name.length > 0) {
    const known = KNOWN_LAUNCH_TEMPLATES.find((entry) => name.includes(entry.exeContains))
    if (known !== undefined) return known.argumentTemplate
  }

  return typeof current === 'string' && current.length > 0 ? current : null
}

const EMULATORS = [
  {
    id: 'retroarch',
    name: 'RetroArch',
    exeNames: ['retroarch.exe'],
    dirNames: ['RetroArch-Win64', 'RetroArch', 'retroarch'],
    bios: true,
    achievements: true,
  },
  {
    id: 'pcsx2',
    name: 'PCSX2',
    exeNames: ['pcsx2-qt.exe', 'pcsx2.exe'],
    dirNames: ['PCSX2'],
    bios: true,
    achievements: true,
  },
  {
    id: 'duckstation',
    name: 'DuckStation',
    exeNames: ['duckstation-qt-x64-ReleaseLTCG.exe', 'duckstation-qt-x64-Release.exe', 'duckstation.exe'],
    dirNames: ['DuckStation'],
    bios: true,
    achievements: false,
  },
  {
    id: 'melonds',
    name: 'melonDS',
    exeNames: ['melonDS.exe'],
    dirNames: ['melonDS'],
    bios: true,
    achievements: false,
  },
  {
    id: 'mame',
    name: 'MAME',
    exeNames: ['mame.exe'],
    dirNames: ['mame', 'MAME'],
    bios: true,
    achievements: false,
  },
  {
    id: 'dolphin',
    name: 'Dolphin',
    exeNames: ['Dolphin.exe'],
    dirNames: ['Dolphin-x64', 'Dolphin'],
    bios: false,
    achievements: true,
  },
  {
    id: 'rpcs3',
    name: 'RPCS3',
    exeNames: ['rpcs3.exe'],
    dirNames: ['RPCS3', 'rpcs3'],
    bios: false,
    achievements: false,
  },
  {
    id: 'shadps4',
    name: 'shadPS4',
    exeNames: ['shadPS4.exe', 'shadps4.exe'],
    dirNames: ['shadPS4', 'shadps4'],
    bios: false,
    achievements: false,
  },
  {
    id: 'cemu',
    name: 'Cemu',
    exeNames: ['Cemu.exe', 'cemu.exe'],
    dirNames: ['Cemu', 'cemu'],
    bios: false,
    achievements: false,
  },
  {
    id: 'vita3k',
    name: 'Vita3K',
    exeNames: ['Vita3K.exe', 'vita3k.exe'],
    dirNames: ['Vita3K', 'vita3k'],
    bios: false,
    achievements: false,
  },
  {
    id: 'xemu',
    name: 'xemu',
    exeNames: ['xemu.exe'],
    dirNames: ['xemu', 'Xemu'],
    bios: false,
    achievements: false,
  },
  {
    id: 'xenia',
    name: 'Xenia',
    exeNames: ['xenia.exe', 'xenia_canary.exe'],
    dirNames: ['xenia', 'Xenia', 'xenia-canary'],
    bios: false,
    achievements: false,
  },
  {
    id: 'ruffle',
    name: 'Ruffle',
    exeNames: ['ruffle.exe'],
    dirNames: ['ruffle', 'Ruffle'],
    bios: false,
    achievements: false,
  },
  {
    id: 'azahar',
    name: 'Azahar',
    exeNames: ['azahar.exe'],
    dirNames: ['azahar', 'Azahar'],
    bios: false,
    achievements: false,
  },
  {
    id: 'ppsspp',
    name: 'PPSSPP',
    exeNames: ['PPSSPPWindows64.exe', 'PPSSPPWindows.exe', 'ppsspp.exe'],
    dirNames: ['PPSSPP', 'ppsspp'],
    bios: false,
    achievements: false,
  },
  {
    id: 'supermodel',
    name: 'Supermodel',
    exeNames: ['Supermodel.exe', 'supermodel.exe'],
    dirNames: ['Supermodel', 'supermodel'],
    bios: false,
    achievements: false,
  },
  {
    id: 'vpinballx',
    name: 'Visual Pinball',
    // vpinball publishes two Windows builds, plain and GL, and both carry the architecture in the
    // executable name: VPinballX64.exe and VPinballX_GL64.exe.
    exeNames: ['VPinballX64.exe', 'VPinballX_GL64.exe', 'VPinballX.exe', 'VPinballX_GL.exe'],
    dirNames: ['Visual Pinball', 'VPinballX', 'vpinball'],
    bios: false,
    achievements: false,
  },
]

function defaultDocumentsDirectory() {
  return path.join(os.homedir(), 'Documents')
}

function defaultAppDataDirectory() {
  return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
}

/** Steam library roots, read from Steam's own libraryfolders.vdf when present. */
function steamRoots(env = process.env) {
  const candidates = [
    env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], 'Steam'),
    env.ProgramFiles && path.join(env.ProgramFiles, 'Steam'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Steam'),
  ].filter(Boolean)

  const roots = []
  const seen = new Set()

  const add = (steamDir) => {
    const common = path.join(steamDir, 'steamapps', 'common')
    if (!seen.has(common.toLowerCase()) && fs.existsSync(common)) {
      seen.add(common.toLowerCase())
      roots.push(common)
    }
  }

  for (const steamDir of candidates) {
    if (!fs.existsSync(steamDir)) continue
    add(steamDir)

    const vdf = path.join(steamDir, 'steamapps', 'libraryfolders.vdf')
    let text = null
    try {
      text = fs.readFileSync(vdf, 'utf8')
    } catch {
      continue
    }

    for (const match of text.matchAll(/"path"\s+"([^"]+)"/g)) {
      add(match[1].replace(/\\\\/g, '\\'))
    }
  }

  return roots
}

function searchRoots({ env = process.env, extraRoots = [] } = {}) {
  const roots = [
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'),
    env.LOCALAPPDATA,
    env.USERPROFILE,
    ...extraRoots,
    ...steamRoots(env),
  ].filter(Boolean)

  const unique = []
  const seen = new Set()
  for (const root of roots) {
    const key = path.resolve(root).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(root)
  }

  return unique
}

/**
 * Finds the emulators that are actually installed.
 *
 * overrides ({ id: exePath }) wins, then the usual install roots and Steam libraries are searched
 * for each emulator's known directory and executable names. Anything installed somewhere else is
 * meant to be picked by hand in the app, not guessed here.
 */
const subdirectoryCache = new Map()

/** One root's immediate subfolders, read once and shared: the scan asks every emulator for them. */
function subdirectories(root) {
  const key = path.resolve(root).toLowerCase()
  if (subdirectoryCache.has(key)) return subdirectoryCache.get(key)

  let names = []
  try {
    names = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    names = []
  }

  subdirectoryCache.set(key, names)
  return names
}

/**
 * Every folder an exe might sit in, under one root: the root itself (releases that extract flat -
 * xemu, PPSSPP, RPCS3, Ruffle, shadPS4), a known folder name, then any folder one level down.
 *
 * One level down is not a guess: Cemu unpacks into `Cemu_2.6`, Azahar into
 * `azahar-windows-msvc-2127.1`, Supermodel into `supermodel-0.4-...`, and the versions in those
 * names change with every release, so an exact folder list would go stale.
 */
function executablePlaces(root, definition) {
  const places = [root]
  const seen = new Set([path.resolve(root).toLowerCase()])
  const push = (dir) => {
    const key = path.resolve(dir).toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    places.push(dir)
  }

  for (const dirName of definition.dirNames) push(path.join(root, dirName))

  // A named folder usually holds the unpacked release one level further down: `Cemu/Cemu_2.6`,
  // `azahar/azahar-windows-msvc-2127.1`, `Supermodel/supermodel-0.4-...`. Only the folders each
  // emulator already knows are read further, not every folder in Program Files: 17 emulators times
  // every application installed there is a scan this does not need to pay for.
  for (const dirName of definition.dirNames) {
    const dir = path.join(root, dirName)
    for (const name of subdirectories(dir)) push(path.join(dir, name))
  }

  return places
}

function detectEmulators({ overrides = {}, extraRoots = [], env = process.env } = {}) {
  const roots = searchRoots({ env, extraRoots })

  return EMULATORS.map((definition) => {
    const overridden = overrides[definition.id]
    if (typeof overridden === 'string' && overridden.length > 0 && fs.existsSync(overridden)) {
      return describe(definition, overridden)
    }

    for (const root of roots) {
      for (const place of executablePlaces(root, definition)) {
        for (const exeName of definition.exeNames) {
          const candidate = path.join(place, exeName)
          if (fs.existsSync(candidate)) return describe(definition, candidate)
        }
      }
    }

    return null
  }).filter(Boolean)
}

function describe(definition, exePath) {
  return {
    id: definition.id,
    name: definition.name,
    exePath,
    installDir: path.dirname(exePath),
    bios: definition.bios,
    achievements: definition.achievements,
    // What to launch it with: the emulator's own entry, or the known table by exe name.
    argumentTemplate: definition.argumentTemplate || launchTemplate(exePath),
  }
}

function capabilityFor(id) {
  const definition = EMULATORS.find((emulator) => emulator.id === id)
  return definition ? { bios: definition.bios, achievements: definition.achievements } : null
}

function ensureDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true })
  return directory
}

function biosSubfolder(biosRoot, name) {
  return ensureDirectory(path.join(biosRoot, name))
}

/**
 * PCSX2 keeps PCSX2.ini under Documents unless a portable.ini sits next to the exe, in which case
 * it is inis/ beside the exe. Which one it is gets detected, never assumed - winget's default
 * install is the non-portable layout.
 */
function pcsx2InisDirectory(emulator, documentsDir) {
  const portable = fs.existsSync(path.join(emulator.installDir, 'portable.ini'))
  return portable
    ? path.join(emulator.installDir, 'inis')
    : path.join(documentsDir, 'PCSX2', 'inis')
}

/** Same portable-vs-Documents split for DuckStation, keyed on an empty portable.txt. */
// RPCS3 has one handler per pad family, and each names its devices "… Pad #N". The profile is built
// from whichever pad is connected, so an Xbox pad is never handed a DualSense handler.
// Order matters: \"Xbox Wireless Controller\" carries the same two words as a DualShock's own SDL name,
// and a DualSense is caught before either of them.
const RPCS3_PADS = [
  { match: /dualsense/, handler: 'DualSense', device: 'DualSense Pad #1' },
  { match: /xbox|xinput/, handler: 'XInput', device: 'XInput Pad #1' },
  { match: /dualshock|ds4|playstation|wireless controller/, handler: 'DualShock 4', device: 'DS4 Pad #1' },
]

/**
 * The player-1 profile for the pad that is connected, exactly as RPCS3's own UI writes it, or null
 * when there is no pad to name or RPCS3 has no handler for that kind. Every other key in the profile
 * is filled in by RPCS3 when it loads the file.
 */
function rpcs3PadProfile(padName) {
  const name = String(padName || '').toLowerCase()
  if (!name) return null
  const found = RPCS3_PADS.find((entry) => entry.match.test(name))
  if (!found) return null
  return {
    handler: found.handler,
    text: ['Player 1 Input:', `  Handler: ${found.handler}`, `  Device: "${found.device}"`, ''].join('\r\n'),
  }
}

/** A portable RPCS3 keeps its config beside the exe; an installed one keeps it under %APPDATA%. */
function rpcs3ConfigDirectory(emulator, appDataDir) {
  const beside = path.join(emulator.installDir, 'config')
  if (fs.existsSync(path.join(emulator.installDir, 'portable.ini')) || fs.existsSync(beside)) return beside
  return path.join(appDataDir || defaultAppDataDirectory(), 'rpcs3', 'config')
}

/** Canary is portable on Windows; the master build keeps its config in Documents unless told otherwise. */
function xeniaConfigFile(emulator, documentsDir) {
  const exe = path.win32.basename(String(emulator.exePath || '')).toLowerCase()
  const canary = path.join(emulator.installDir, 'xenia-canary.config.toml')
  if (exe.includes('canary') || fs.existsSync(canary)) return canary
  const local = path.join(emulator.installDir, 'xenia.config.toml')
  if (fs.existsSync(path.join(emulator.installDir, 'portable.txt')) || fs.existsSync(local)) return local
  return path.join(documentsDir || defaultDocumentsDirectory(), 'Xenia', 'xenia.config.toml')
}

// Cemu names a controller by its SDL GUID and keeps the button mapping in the profile, so the profile
// below is Cemu's own default mapping for an SDL pad (VPADController::set_default_mapping), written
// with the emulated button ids on the left and the SDL button ids on the right. Sticks and triggers
// are axes, hence the 38+ ids in the second column.
const CEMU_SDL_MAPPINGS = [
  [1, 1], [2, 0], [3, 3], [4, 2], // A B X Y
  [5, 9], [6, 10], [7, 42], [8, 43], // L R ZL ZR
  [9, 6], [10, 4], // + and -
  [11, 11], [12, 12], [13, 13], [14, 14], // d-pad
  [15, 7], [16, 8], // stick clicks
  [17, 45], [18, 39], [19, 44], [20, 38], // left stick
  [21, 47], [22, 41], [23, 46], [24, 40], // right stick
]

/** A Cemu player-1 profile for the pad whose SDL GUID this is, exactly as Cemu writes one. */
function cemuControllerProfile(guid, padName) {
  const name = String(padName || 'Controller 1').replace(/[<>&]/g, '')
  const entries = CEMU_SDL_MAPPINGS.map(
    ([mapping, button]) =>
      `\t\t\t<entry>\n\t\t\t\t<mapping>${mapping}</mapping>\n\t\t\t\t<button>${button}</button>\n\t\t\t</entry>`,
  ).join('\n')

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<emulated_controller>',
    '\t<type>Wii U Gamepad</type>',
    '\t<controller>',
    '\t\t<api>SDLController</api>',
    `\t\t<uuid>0_${guid}</uuid>`,
    `\t\t<display_name>${name}</display_name>`,
    '\t\t<rumble>0</rumble>',
    '\t\t<axis>\n\t\t\t<deadzone>0.25</deadzone>\n\t\t\t<range>1</range>\n\t\t</axis>',
    '\t\t<rotation>\n\t\t\t<deadzone>0.25</deadzone>\n\t\t\t<range>1</range>\n\t\t</rotation>',
    '\t\t<trigger>\n\t\t\t<deadzone>0.25</deadzone>\n\t\t\t<range>1</range>\n\t\t</trigger>',
    '\t\t<mappings>',
    entries,
    '\t\t</mappings>',
    '\t</controller>',
    '</emulated_controller>',
    '',
  ].join('\n')
}

/**
 * Where Cemu keeps its profiles: a folder literally named "portable" beside the exe for 2.1 and later,
 * settings.xml beside it for older portable copies, and %APPDATA%\Cemu for an installed one.
 */
function cemuConfigDirectory(emulator, appDataDir) {
  const install = emulator.installDir
  if (fs.existsSync(path.join(install, 'portable'))) return path.join(install, 'portable')
  if (fs.existsSync(path.join(install, 'settings.xml'))) return install
  return path.join(appDataDir || defaultAppDataDirectory(), 'Cemu')
}

function duckStationSettingsDirectory(emulator, documentsDir) {
  const portable = fs.existsSync(path.join(emulator.installDir, 'portable.txt'))
  return portable ? emulator.installDir : path.join(documentsDir, 'DuckStation')
}

function dolphinConfigDirectory(emulator, documentsDir, appDataDir) {
  if (fs.existsSync(path.join(emulator.installDir, 'portable.txt'))) {
    return path.join(emulator.installDir, 'User', 'Config')
  }

  const documents = path.join(documentsDir, 'Dolphin Emulator', 'Config')
  if (fs.existsSync(documents)) return documents

  const appData = path.join(appDataDir, 'Dolphin Emulator', 'Config')
  if (fs.existsSync(appData)) return appData

  return documents
}

/**
 * BIOS/firmware wiring for one emulator. Returns the list of files it looked at, each with
 * whether it actually changed, so an app can show "12 files, 2 updated".
 */
function wireBios(emulator, options = {}) {
  const biosRoot = options.biosRoot
  const romsRoot = options.romsRoot
  const documentsDir = options.documentsDir || defaultDocumentsDirectory()

  if (!biosRoot) throw new Error('A BIOS root is required to wire BIOS folders.')

  switch (emulator.id) {
    case 'retroarch': {
      // RetroArch's BIOS lookup is recursive, so system_directory points at the shared root, and
      // a RetroArch subfolder is just a conventionally named place for its own files.
      ensureDirectory(biosRoot)
      biosSubfolder(biosRoot, 'RetroArch')
      ensureDirectory(path.join(emulator.installDir, 'cores'))
      const cfg = path.join(emulator.installDir, 'retroarch.cfg')

      const changes = [configFile.setFlatValue(cfg, 'system_directory', biosRoot)]
      // A Windows RetroArch arrives on the XInput driver, which only ever sees Xbox pads. NetShell
      // takes its own virtual pad out of the way whenever RetroArch is in front, so that driver
      // leaves a DualSense reading nothing at all. SDL reads both kinds, so the driver it ships with
      // is corrected here — and a driver someone picked for themselves is left alone.
      const driver = String(configFile.getFlatValue(cfg, 'input_joypad_driver') || '').toLowerCase()
      if (driver === '' || driver === 'xinput') {
        changes.push(configFile.setFlatValue(cfg, 'input_joypad_driver', 'sdl2'))
      }
      return changes
    }

    case 'pcsx2': {
      const biosDir = biosSubfolder(biosRoot, 'PCSX2')
      const inisDir = ensureDirectory(pcsx2InisDirectory(emulator, documentsDir))
      return [configFile.setIniValue(path.join(inisDir, 'PCSX2.ini'), 'Folders', 'Bios', biosDir)]
    }

    case 'duckstation': {
      const biosDir = biosSubfolder(biosRoot, 'DuckStation')
      const settingsDir = ensureDirectory(duckStationSettingsDirectory(emulator, documentsDir))
      return [
        configFile.setIniValue(path.join(settingsDir, 'settings.ini'), 'BIOS', 'SearchDirectory', biosDir),
      ]
    }

    case 'melonds': {
      const biosDir = biosSubfolder(biosRoot, 'melonDS')
      const tomlPath = path.join(emulator.installDir, 'melonDS.toml')
      return [
        configFile.setTomlString(tomlPath, 'DS.BIOS9Path', path.join(biosDir, 'bios9.bin')),
        configFile.setTomlString(tomlPath, 'DS.BIOS7Path', path.join(biosDir, 'bios7.bin')),
        configFile.setTomlString(tomlPath, 'DS.FirmwarePath', path.join(biosDir, 'firmware.bin')),
      ]
    }

    case 'mame': {
      if (!romsRoot) throw new Error('A ROM root is required to wire MAME.')
      const biosDir = biosSubfolder(biosRoot, 'MAME')
      const romsDir = ensureDirectory(path.join(romsRoot, 'mame'))
      const iniPath = path.join(emulator.installDir, 'mame.ini')

      // MAME has no separate BIOS directory: arcade BIOS sets are searched in the same rompath
      // list, so both folders are appended to whatever the user already configured.
      const existing = configFile.getRawLineValue(iniPath, 'rompath') ?? ''
      const paths = existing
        .split(';')
        .map((entry) => entry.trim())
        .filter(Boolean)

      for (const required of [romsDir, biosDir]) {
        if (!paths.some((entry) => entry.toLowerCase() === required.toLowerCase())) paths.push(required)
      }

      const changes = [configFile.setRawLineValue(iniPath, 'rompath', paths.join(';'))]
      // A fresh mame.ini has gamepads switched off, and the provider it then uses on Windows reads a
      // DualSense through DirectInput, so the switch is the only thing standing in the way.
      if (String(configFile.getRawLineValue(iniPath, 'joystick') || '').trim() !== '1') {
        changes.push(configFile.setRawLineValue(iniPath, 'joystick', '1'))
      }
      return changes
    }

    case 'rpcs3': {
      // A fresh RPCS3 leaves player 1 on Null, which is no pad at all. NetShell stands its own virtual
      // pad down for RPCS3 to read the controller itself, so the handler for the pad that is connected
      // is put in place once, and a profile that already names one is left alone. Without a pad — or
      // with one RPCS3 has no handler for — nothing is written rather than guessed at.
      const profile = rpcs3PadProfile(options.padName)
      if (!profile) return []
      const directory = ensureDirectory(
        path.join(rpcs3ConfigDirectory(emulator, options.appDataDir), 'input_configs', 'global'),
      )
      const file = path.join(directory, 'Default.yml')
      const existing = configFile.readText(file)
      if (existing !== null && /^\s*Handler\s*:/m.test(existing)) return []
      fs.writeFileSync(file, profile.text)
      return [{ changed: true, file }]
    }

    case 'xenia': {
      // Xenia's shipped "any" already builds SDL, which reads a DualSense. An explicit XInput choice is
      // the one that cannot see it, so that is the only value moved; anything else is left as it is.
      const file = xeniaConfigFile(emulator, documentsDir)
      const driver = String(configFile.getFlatValue(file, 'hid') || '').toLowerCase()
      return driver === 'xinput' ? [configFile.setFlatValue(file, 'hid', 'sdl')] : []
    }

    case 'cemu': {
      // Cemu names a controller by its SDL GUID, so its profile can only be written for a pad that is
      // actually connected: the API over someone else's GUID is a controller Cemu lists and cannot
      // read. A profile that already names an API Cemu was set to is left alone.
      const guid = String(options.padGuid || '').trim().toLowerCase()
      if (!/^[0-9a-f]{32}$/.test(guid)) return []
      const directory = ensureDirectory(
        path.join(cemuConfigDirectory(emulator, options.appDataDir), 'controllerProfiles'),
      )
      const file = path.join(directory, 'controller0.xml')
      const existing = configFile.readText(file)
      if (existing !== null) {
        const api = (existing.match(/<api>\s*([^<]*?)\s*<\/api>/i) || [])[1] || ''
        if (!/^xinput$/i.test(api)) return []
      }
      fs.writeFileSync(file, cemuControllerProfile(guid, options.padName))
      return [{ changed: true, file }]
    }

    case 'dolphin':
      // Dolphin needs no BIOS/firmware for normal operation.
      return []

    default:
      return []
  }
}

/**
 * RetroAchievements credentials for every emulator that reads them from a config file.
 *
 * RetroArch's cheevos_username/cheevos_token are flagged sensitive by current builds and may be
 * stripped when RetroArch next saves its own config, so that one is best-effort and documented
 * rather than promised; Dolphin and PCSX2 keep them.
 */
function applyAchievements({ username, token, emulators = [], documentsDir = defaultDocumentsDirectory(), appDataDir = defaultAppDataDirectory() } = {}) {
  if (typeof username !== 'string' || username.length === 0) throw new Error('A RetroAchievements username is required.')
  if (typeof token !== 'string' || token.length === 0) throw new Error('A RetroAchievements token is required.')

  const results = []

  for (const emulator of emulators) {
    try {
      if (emulator.id === 'retroarch') {
        const cfg = path.join(emulator.installDir, 'retroarch.cfg')
        results.push({
          emulatorId: emulator.id,
          changes: [
            configFile.setFlatValue(cfg, 'cheevos_enable', 'true'),
            configFile.setFlatValue(cfg, 'cheevos_username', username),
            configFile.setFlatValue(cfg, 'cheevos_token', token),
          ],
        })
      } else if (emulator.id === 'dolphin') {
        const configDir = ensureDirectory(dolphinConfigDirectory(emulator, documentsDir, appDataDir))
        const ini = path.join(configDir, 'RetroAchievements.ini')
        results.push({
          emulatorId: emulator.id,
          changes: [
            configFile.setIniValue(ini, 'Achievements', 'Enabled', 'True'),
            configFile.setIniValue(ini, 'Achievements', 'Username', username),
            configFile.setIniValue(ini, 'Achievements', 'ApiToken', token),
          ],
        })
      } else if (emulator.id === 'pcsx2') {
        // PCSX2 splits these on purpose: the token belongs in secrets.ini, not PCSX2.ini.
        const inisDir = ensureDirectory(pcsx2InisDirectory(emulator, documentsDir))
        results.push({
          emulatorId: emulator.id,
          changes: [
            configFile.setIniValue(path.join(inisDir, 'PCSX2.ini'), 'Achievements', 'Username', username),
            configFile.setIniValue(path.join(inisDir, 'secrets.ini'), 'Achievements', 'Token', token),
          ],
        })
      }
    } catch (error) {
      results.push({ emulatorId: emulator.id, error: error.message, changes: [] })
    }
  }

  return results
}

/** One pass over every emulator: BIOS folders, then (when asked) RetroAchievements. */
function wireAll({ biosRoot, romsRoot, emulators = [], achievements = null, documentsDir, appDataDir, padName, padGuid } = {}) {
  const results = emulators.map((emulator) => {
    try {
      return { emulatorId: emulator.id, changes: wireBios(emulator, { biosRoot, romsRoot, documentsDir, appDataDir, padName, padGuid }) }
    } catch (error) {
      return { emulatorId: emulator.id, error: error.message, changes: [] }
    }
  })

  if (achievements && achievements.username && achievements.token) {
    results.push(
      ...applyAchievements({
        username: achievements.username,
        token: achievements.token,
        emulators: emulators.filter((emulator) => emulator.achievements !== false),
        documentsDir,
        appDataDir,
      }),
    )
  }

  return results
}

/** Every platform slug, with the folder it belongs in under a ROM root. */
function romFolders(romsRoot) {
  return platforms.all().map((platform) => ({
    slug: platform.slug,
    name: platform.name,
    folder: platforms.romFolder(romsRoot, platform.slug),
  }))
}

module.exports = {
  EMULATORS,
  KNOWN_LAUNCH_TEMPLATES,
  launchTemplate,
  detectEmulators,
  capabilityFor,
  wireBios,
  applyAchievements,
  wireAll,
  romFolders,
  steamRoots,
  defaultDocumentsDirectory,
  defaultAppDataDirectory,
}
