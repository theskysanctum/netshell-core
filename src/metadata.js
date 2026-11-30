'use strict'

// Where a game's box art and year come from.
//
// Two sources, because one does not cover the other:
//   - ArcadeItalia (adb.arcadeitalia.net) knows MAME romsets by name, needs no key, and has a title
//     snapshot, year, maker and genre for them.
//   - IGDB (api.igdb.com) knows everything else, and needs a Twitch application's client id and
//     secret (client_credentials).
//
// Both are async and both are network calls, so this is the one module in the core that a caller
// has to await. Nothing is written to disk here: an app caches what it wants, where it wants.
//
//   const art = await core.metadata.lookup({ game, platform, igdb: { clientId, clientSecret } })
//   const many = await core.metadata.enrich({ games, platform, igdb, max: 24 })
//
// A lookup that finds nothing returns null; a lookup that fails throws, and `enrich` swallows that
// per game so one bad answer does not empty a grid.

const path = require('node:path')

const ARCADE_ENDPOINT = 'https://adb.arcadeitalia.net/service_scraper.php'
const IGDB_TOKEN_ENDPOINT = 'https://id.twitch.tv/oauth2/token'
const IGDB_GAMES_ENDPOINT = 'https://api.igdb.com/v4/games'
const IGDB_PLATFORMS_ENDPOINT = 'https://api.igdb.com/v4/platforms'
const IGDB_COVER = (imageId) => `https://images.igdb.com/igdb/image/upload/t_cover_big/${imageId}.jpg`
const IGDB_THUMB = (imageId) => `https://images.igdb.com/igdb/image/upload/t_cover_small/${imageId}.jpg`
const DEFAULT_TIMEOUT_MS = 10000

const cache = new Map()
let token = null
// GridShell resolves a platform's IGDB id by name through /v4/platforms rather than keeping a
// table of ids: one wrong id from memory is worse than not narrowing at all.
const platformIds = new Map()

function timeoutSignal(ms) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined
}

/** The romset name ArcadeItalia knows: the file stem, as the MAME set names it. */
function romsetName(game) {
  const fromFile = game && typeof game.file === 'string' ? path.basename(game.file, path.extname(game.file)) : ''
  return (fromFile || (game && game.title) || '').trim().toLowerCase()
}

/** One MAME romset: title snapshot, year, maker and genre, or null when the database has no match. */
async function queryArcadeItalia({ gameName, fetchImpl = fetch, lang = 'en', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const name = String(gameName || '').trim()
  if (name.length === 0) return null

  const url = `${ARCADE_ENDPOINT}?ajax=query_mame&lang=${encodeURIComponent(lang)}&game_name=${encodeURIComponent(name)}`
  const response = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: timeoutSignal(timeoutMs) })
  if (!response.ok) throw new Error(`ArcadeItalia answered ${response.status}.`)

  const doc = await response.json()
  const entry = Array.isArray(doc && doc.result) ? doc.result[0] : null
  if (!entry) return null

  return {
    source: 'arcadeitalia',
    title: entry.short_title || entry.title || '',
    year: String(entry.year || '').slice(0, 4),
    maker: entry.manufacturer || '',
    genre: entry.genre || '',
    players: Number(entry.players) || 0,
    image:
      entry.url_image_title ||
      entry.url_image_ingame ||
      entry.url_image_marquee ||
      entry.url_image_flyer ||
      entry.url_icon ||
      '',
    page: entry.url || '',
  }
}

/** A Twitch application's bearer token, reused until it is nearly expired. */
async function igdbToken({ clientId, clientSecret, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, now = Date.now() } = {}) {
  if (typeof clientId !== 'string' || clientId.length === 0 || typeof clientSecret !== 'string' || clientSecret.length === 0) {
    throw new Error('IGDB needs a Twitch client id and client secret.')
  }

  const key = `${clientId}:${clientSecret.slice(-4)}`
  if (token !== null && token.key === key && token.expiresAt > now) return token.accessToken

  const url =
    `${IGDB_TOKEN_ENDPOINT}?client_id=${encodeURIComponent(clientId)}` +
    `&client_secret=${encodeURIComponent(clientSecret)}&grant_type=client_credentials`
  const response = await fetchImpl(url, { method: 'POST', signal: timeoutSignal(timeoutMs) })
  if (!response.ok) throw new Error(`Twitch answered ${response.status} for the IGDB token.`)

  const doc = await response.json()
  if (!doc || typeof doc.access_token !== 'string') throw new Error('Twitch returned no IGDB access token.')

  const lifetime = (Number(doc.expires_in) || 3600) - 60
  token = { key, accessToken: doc.access_token, expiresAt: now + Math.max(60, lifetime) * 1000 }
  return token.accessToken
}

function igdbBody(name) {
  const query = String(name || '').replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim()
  return `fields name,first_release_date,cover.image_id,genres.name,url; search "${query}"; limit 1;`
}

/** An IGDB row, in the shape a tile draws: title, year, cover, genres and the page. */
function igdbRowToMetadata(game) {
  const cover = game.cover && game.cover.image_id ? IGDB_COVER(game.cover.image_id) : ''
  const year = game.first_release_date ? String(new Date(game.first_release_date * 1000).getUTCFullYear()) : ''
  const genres = Array.isArray(game.genres) ? game.genres.map((genre) => genre.name).filter(Boolean) : []

  return {
    source: 'igdb',
    title: game.name || '',
    year,
    maker: '',
    genre: genres.join(', '),
    players: 0,
    image: cover,
    page: game.url || '',
  }
}

async function igdbRequest({ body, endpoint = IGDB_GAMES_ENDPOINT, clientId, clientSecret, fetchImpl, timeoutMs, now }) {
  const accessToken = await igdbToken({ clientId, clientSecret, fetchImpl, timeoutMs, now })
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'text/plain',
      'client-id': clientId,
      authorization: `Bearer ${accessToken}`,
    },
    body,
    signal: timeoutSignal(timeoutMs),
  })
  if (!response.ok) throw new Error(`IGDB answered ${response.status}.`)
  return response.json()
}

/** A platform's IGDB id, looked up by name once and remembered; null means "do not narrow". */
async function resolvePlatformId({ platformName, clientId, clientSecret, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const name = String(platformName || '').trim()
  if (name.length === 0 || !clientId || !clientSecret) return null
  if (platformIds.has(name)) return platformIds.get(name)

  let resolved = null
  try {
    const rows = await igdbRequest({
      body: `search "${name.replace(/["\\]/g, ' ')}"; fields name; limit 1;`,
      endpoint: IGDB_PLATFORMS_ENDPOINT,
      clientId,
      clientSecret,
      fetchImpl,
      timeoutMs,
    })
    const row = Array.isArray(rows) ? rows[0] : null
    if (row && Number.isFinite(Number(row.id))) resolved = Number(row.id)
  } catch {
    resolved = null
  }

  platformIds.set(name, resolved)
  return resolved
}

/**
 * The cover IGDB rates highest among the matches. A plain title search is full of fan romhacks and
 * compilation entries that outrank the real game in search order, so GridShell fetches a handful of
 * candidates and takes the most-rated one client-side: an obscure entry essentially never has one.
 */
function bestCoveredRow(rows) {
  let best = null
  let bestRating = -1
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.cover || typeof row.cover.image_id !== 'string' || row.cover.image_id.length === 0) continue
    const rating = Number(row.rating_count) || 0
    if (rating > bestRating) {
      bestRating = rating
      best = row
    }
  }
  return best
}

/** One game by name: cover, year and the IGDB page, or null when nothing matches. */
async function queryIgdb({ name, platformName, clientId, clientSecret, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, now = Date.now() } = {}) {
  const platformId = await resolvePlatformId({ platformName, clientId, clientSecret, fetchImpl, timeoutMs })
  const where = platformId === null ? '' : ` where platforms = (${platformId});`
  const query = String(name || '').replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim()
  const rows = await igdbRequest({
    body: `search "${query}";${where} fields name,cover.image_id,first_release_date,rating_count; limit 10;`,
    clientId,
    clientSecret,
    fetchImpl,
    timeoutMs,
    now,
  })
  const game = bestCoveredRow(rows)
  return game ? igdbRowToMetadata(game) : null
}

/**
 * The metadata for one game: ArcadeItalia for a platform in the Arcade category, IGDB for the rest.
 * Null means "nothing to show" - no arcade match, or no IGDB credentials configured.
 */
async function lookup({ game, platform, igdb = {}, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!game) return null

  const arcade = Boolean(platform && platform.category === 'Arcade')
  const key = `${arcade ? 'arcade' : 'igdb'}:${game.id || game.path || game.title}`
  if (cache.has(key)) return cache.get(key)

  let found = null
  if (arcade) {
    found = await queryArcadeItalia({ gameName: romsetName(game), fetchImpl, timeoutMs })
  } else if (igdb.clientId && igdb.clientSecret) {
    found = await queryIgdb({
      name: game.title,
      // The same title on two systems has different art; narrow by this platform when IGDB knows it.
      platformName: platform && platform.name,
      clientId: igdb.clientId,
      clientSecret: igdb.clientSecret,
      fetchImpl,
      timeoutMs,
    })
  }

  cache.set(key, found)
  return found
}

/**
 * The candidates a manual scrape shows. ArcadeItalia's LIKE query takes a romset name and answers
 * with the sets that start with it; IGDB takes a title and answers with its closest games.
 */
async function search({ name, platform, igdb = {}, fetchImpl = fetch, limit = 20, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const query = String(name || '').trim()
  if (query.length === 0) return []

  if (platform && platform.category === 'Arcade') {
    const url =
      `${ARCADE_ENDPOINT}?ajax=query_mame_like&lang=en&game_name=${encodeURIComponent(query.replace(/\s+/g, '').toLowerCase())}`
    const response = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: timeoutSignal(timeoutMs) })
    if (!response.ok) throw new Error(`ArcadeItalia answered ${response.status}.`)
    const doc = await response.json()
    const rows = Array.isArray(doc && doc.result) ? doc.result : []
    return rows.slice(0, limit).map((entry) => ({
      source: 'arcadeitalia',
      ref: entry.game_name || '',
      title: entry.short_title || entry.title || entry.game_name || '',
      year: String(entry.year || '').slice(0, 4),
      maker: entry.manufacturer || '',
      image: '',
      page: entry.url || '',
    }))
  }

  // GridShell's window asks for a screenful (twenty), with the cover and rating it shows and sorts
  // by, and quietly drops the entries that have no cover to show.
  if (!igdb.clientId || !igdb.clientSecret) throw new Error('Enter your IGDB Client ID and Secret first.')

  const body = `search "${query.replace(/["\\]/g, ' ')}"; fields name,cover.image_id,first_release_date,rating_count; limit ${Math.max(1, limit)};`
  let rows
  try {
    rows = await igdbRequest({ body, clientId: igdb.clientId, clientSecret: igdb.clientSecret, fetchImpl, timeoutMs })
  } catch (error) {
    const message = String(error && error.message)
    const status = /answered (\d{3})/.exec(message)
    if (status) throw new Error(`IGDB rejected the request (HTTP ${status[1]}). Check the Client ID and Secret.`)
    if (/timed out|abort/i.test(message)) throw new Error('The IGDB lookup timed out. Please try again.')
    throw new Error("Couldn't connect to IGDB. Check your internet connection and try again.")
  }

  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.cover && typeof row.cover.image_id === 'string' && row.cover.image_id.length > 0)
    .slice(0, limit)
    .map((row) => {
      const metadata = igdbRowToMetadata(row)
      return {
        source: 'igdb',
        ref: String(row.cover.image_id),
        title: metadata.title,
        year: metadata.year,
        maker: '',
        // The candidate row shows a small thumb; picking it gets the full cover.
        image: IGDB_THUMB(row.cover.image_id),
        page: metadata.page,
      }
    })
}

/**
 * The full metadata behind a candidate the user picked. An ArcadeItalia candidate is only a romset
 * name, so its detail is fetched now; an IGDB candidate already carries what the tile needs.
 */
async function resolveCandidate({ candidate, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!candidate || typeof candidate !== 'object') throw new Error('No candidate was chosen.')

  if (candidate.source === 'arcadeitalia') {
    if (typeof candidate.ref !== 'string' || candidate.ref.length === 0) throw new Error('That arcade candidate has no romset name.')
    const found = await queryArcadeItalia({ gameName: candidate.ref, fetchImpl, timeoutMs })
    return found ?? {
      source: 'arcadeitalia',
      title: candidate.title || candidate.ref,
      year: candidate.year || '',
      maker: candidate.maker || '',
      genre: '',
      players: 0,
      image: candidate.image || '',
      page: candidate.page || '',
    }
  }

  if (candidate.source === 'igdb') {
    // ref is the image id: the manual pick is stored by it, the way GridShell caches
    // manual_<imageId>.jpg apart from its name-keyed automatic cover.
    const imageId = typeof candidate.ref === 'string' && candidate.ref.length > 0 ? candidate.ref : ''
    return {
      source: 'igdb',
      title: candidate.title || '',
      year: candidate.year || '',
      maker: candidate.maker || '',
      genre: candidate.genre || '',
      players: 0,
      image: imageId ? IGDB_COVER(imageId) : candidate.image || '',
      page: candidate.page || '',
    }
  }

  throw new Error(`"${candidate.source}" is not a scrape source.`)
}

/**
 * Metadata for a batch of games, a few at a time so a grid of 200 tiles does not open 200 sockets.
 * `max` bounds how many of the games are looked up; failures are dropped, not thrown.
 */
async function enrich({ games = [], platform, igdb = {}, fetchImpl = fetch, max = 24, concurrency = 4 } = {}) {
  const pending = games.slice(0, Math.max(0, max))
  const found = {}

  let index = 0
  const worker = async () => {
    while (index < pending.length) {
      const game = pending[index]
      index += 1
      try {
        const metadata = await lookup({ game, platform, igdb, fetchImpl })
        if (metadata !== null) found[game.id] = metadata
      } catch {
        // one unreachable answer leaves that tile as it was drawn
      }
    }
  }

  const workers = []
  for (let slot = 0; slot < Math.max(1, concurrency); slot += 1) workers.push(worker())
  await Promise.all(workers)

  return found
}

/** Forgets the answers and the token, for a test or a credentials change. */
function clearCache() {
  cache.clear()
  platformIds.clear()
  token = null
}

module.exports = {
  ARCADE_ENDPOINT,
  IGDB_TOKEN_ENDPOINT,
  IGDB_GAMES_ENDPOINT,
  IGDB_COVER,
  IGDB_THUMB,
  romsetName,
  queryArcadeItalia,
  igdbToken,
  igdbBody,
  igdbRowToMetadata,
  resolvePlatformId,
  queryIgdb,
  lookup,
  search,
  resolveCandidate,
  enrich,
  clearCache,
}
