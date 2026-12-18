// Pure logic for syncing the worship song list and song library through a Gist.
// No network, no React, no store writes: everything here takes data in and returns data out,
// so every safety rule can be tested directly.
//
// Scope, on purpose:
//   - The SETLIST covers only the song items in the service (order, lyrics, theme look).
//     Countdown, logo, PDFs, rotation and any other item are never read or changed.
//   - The LIBRARY is add-only. Sync never deletes a library song, in either direction.
import { makeSlide, uid } from '../store/sanctuaryStore'

export const FORMAT = 1
const LOOK_KEYS = ['bgColor', 'bgGradient', 'bgImageUrl', 'textColor', 'bgOverlayOpacity', 'fontId', 'smartMediaId']

// Limits so a corrupt or hostile cloud file can never flood the app.
export const MAX_SONGS = 400
const MAX_SLIDES_PER_SONG = 80
const MAX_LINES_PER_SLIDE = 60
const MAX_TEXT = 500

// ── Hashing ─────────────────────────────────────────────────────────────────
export function cyrb53(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed
  let h2 = 0x41c6ce57 ^ seed
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

export const hashOf = (value) => cyrb53(JSON.stringify(value))

// ── Damaged text ────────────────────────────────────────────────────────────
// U+FFFD is what a broken download leaves behind in place of a character. Real lyrics never contain it,
// so any song with it is treated as damaged: never saved to the cloud, never trusted from the cloud.
export const hasDamagedText = (value) => JSON.stringify(value ?? '').includes('\uFFFD')

// ── Serializing ─────────────────────────────────────────────────────────────
const isDataUrl = (v) => typeof v === 'string' && v.startsWith('data:')

function serializeSlide(slide, withLook) {
  const out = {
    section: slide.section || '',
    name: slide.name || '',
    lines: (slide.lines || []).map((l) => String(l ?? '')),
  }
  if (slide.transition && slide.transition !== 'cut') out.transition = slide.transition
  if (typeof slide.fontSize === 'number') out.fontSize = slide.fontSize
  if (withLook) {
    if (isDataUrl(slide.bgImageUrl)) {
      out.look = null // a custom image lives only on the computer that has it
    } else {
      const look = {}
      for (const k of LOOK_KEYS) if (slide[k] !== undefined && slide[k] !== null) look[k] = slide[k]
      out.look = look
    }
  }
  return out
}

// The songs in the service, in order, with their theme look.
export function serializeSongs(serviceOrder) {
  return serviceOrder
    .filter((i) => i.kind === 'song')
    .map((i) => ({ id: i.id, name: i.name || '', slides: (i.slides || []).map((s) => serializeSlide(s, true)) }))
}

// A library song: lyrics only. Theme is deliberately left out, so each computer keeps its own look.
export function serializeLibrarySong(entry) {
  return { name: entry.name || '', slides: (entry.slides || []).map((s) => serializeSlide(s, false)) }
}

export function serializeLibrary(songLibrary) {
  return songLibrary
    .map(serializeLibrarySong)
    .filter((s) => s.name.trim())
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
}

export const nameKey = (name) => String(name || '').trim().toLowerCase()

// ── Validating cloud data ───────────────────────────────────────────────────
function validSlide(s) {
  return (
    s &&
    typeof s === 'object' &&
    Array.isArray(s.lines) &&
    s.lines.length <= MAX_LINES_PER_SLIDE &&
    s.lines.every((l) => typeof l === 'string' && l.length <= MAX_TEXT) &&
    typeof s.section === 'string' && s.section.length <= MAX_TEXT &&
    typeof s.name === 'string' && s.name.length <= MAX_TEXT
  )
}

function validSongShape(song, needId) {
  return (
    song &&
    typeof song === 'object' &&
    (!needId || (typeof song.id === 'string' && song.id.length > 0 && song.id.length <= 100)) &&
    typeof song.name === 'string' && song.name.length > 0 && song.name.length <= MAX_TEXT &&
    Array.isArray(song.slides) && song.slides.length <= MAX_SLIDES_PER_SONG &&
    song.slides.every(validSlide)
  )
}

// Strict: any malformed song rejects the whole list, so a bad file changes nothing.
export function validateSetlist(setlist) {
  if (!setlist || setlist.format !== FORMAT) return { ok: false, error: 'unknown format' }
  if (!Array.isArray(setlist.songs)) return { ok: false, error: 'no song list' }
  if (setlist.songs.length > MAX_SONGS) return { ok: false, error: 'too many songs' }
  const ids = new Set()
  for (const song of setlist.songs) {
    if (!validSongShape(song, true)) return { ok: false, error: 'a song is malformed' }
    if (ids.has(song.id)) return { ok: false, error: 'duplicate song ids' }
    ids.add(song.id)
  }
  return { ok: true }
}

export function validateLibrary(library) {
  if (!library || library.format !== FORMAT || !Array.isArray(library.songs)) return { ok: false, error: 'unknown format' }
  if (library.songs.length > 3000) return { ok: false, error: 'too many songs' }
  if (!library.songs.every((s) => validSongShape(s, false))) return { ok: false, error: 'a song is malformed' }
  return { ok: true }
}

// ── Building slides from synced data ────────────────────────────────────────
// look: the synced theme. If it is missing (custom image) the existing local slide's look is kept,
// otherwise this computer's own current theme is used.
function composeSlides(songName, slidesData, existingSlides, themeFallback, withLook) {
  return slidesData.map((sl, i) => {
    const existing = existingSlides?.[i]
    let look
    if (withLook && sl.look) {
      look = sl.look
    } else if (existing) {
      look = {}
      for (const k of LOOK_KEYS) if (existing[k] !== undefined) look[k] = existing[k]
    } else {
      look = themeFallback || {}
    }
    return makeSlide('lyrics', {
      ...(existing?.id ? { id: existing.id } : {}),
      name: sl.name,
      song: songName,
      section: sl.section,
      lines: sl.lines.slice(),
      transition: sl.transition || 'cut',
      ...look,
      ...(typeof sl.fontSize === 'number' ? { fontSize: sl.fontSize } : {}),
    })
  })
}

// Put the given song items into the service, replacing the current song items and nothing else.
// They go where the first song was; if there were none, after the logo/countdown; otherwise at the end.
// Every non-song item keeps its place. The input is never mutated.
export function placeSongs(serviceOrder, songItems) {
  const firstSong = serviceOrder.findIndex((i) => i.kind === 'song')
  let insertAt
  if (firstSong >= 0) {
    insertAt = firstSong
  } else {
    let afterIdx = -1
    serviceOrder.forEach((i, idx) => {
      if (i.kind === 'slide' && ['logo', 'countdown'].includes(i.slide?.type)) afterIdx = idx
    })
    insertAt = afterIdx >= 0 ? afterIdx + 1 : serviceOrder.length
  }
  const withoutSongs = serviceOrder.filter((i) => i.kind !== 'song')
  const songsBefore = serviceOrder.slice(0, insertAt).filter((i) => i.kind === 'song').length
  const at = insertAt - songsBefore
  return [...withoutSongs.slice(0, at), ...songItems, ...withoutSongs.slice(at)]
}

// Replace ONLY the song items in the service with the cloud list. Everything else stays exactly
// where it is. Inputs are never mutated. Songs that are not yet in the library are added to it.
export function applySetlist(serviceOrder, songLibrary, songs, themeFallback) {
  const localSongs = new Map(serviceOrder.filter((i) => i.kind === 'song').map((i) => [i.id, i]))
  const items = songs.map((s) => {
    const local = localSongs.get(s.id)
    return {
      id: s.id,
      kind: 'song',
      name: s.name,
      expanded: local ? local.expanded : true,
      slides: composeSlides(s.name, s.slides, local?.slides, themeFallback, true),
    }
  })

  const nextOrder = placeSongs(serviceOrder, items)

  const have = new Set(songLibrary.map((l) => nameKey(l.name)))
  const additions = []
  for (const s of songs) {
    if (!have.has(nameKey(s.name))) {
      have.add(nameKey(s.name))
      additions.push({ id: uid(), name: s.name, slides: composeSlides(s.name, s.slides, null, themeFallback, true) })
    }
  }
  return { serviceOrder: nextOrder, songLibrary: additions.length ? [...songLibrary, ...additions] : songLibrary }
}

// ── Deciding what to do with the setlist ────────────────────────────────────
// cloud: { rev, hash, count } or null. local: { hash, count }. base: { rev, hash } or null (never synced here).
// Returns { action, reason }. Actions: none | push | pull | adopt | conflict | deferred.
//
// Guards: an empty list never replaces a non-empty one, in either direction, without asking.
export function decideSetlist({ cloud, local, base, isLive }) {
  const SHRINK_MIN = 4 // only treat a big drop as suspicious once the list is a real size

  const cloudShrinks = (c) => c.count === 0 || (local.count >= SHRINK_MIN && c.count < local.count / 2)

  if (!cloud) {
    if (local.count === 0) return { action: 'none', reason: 'nothing to save yet' }
    return { action: 'push', reason: 'first save to the cloud' }
  }

  if (!base) {
    if (local.count === 0) return cloud.count === 0 ? { action: 'adopt', reason: 'both empty' } : { action: isLive ? 'deferred' : 'pull', reason: 'first sync, this list is empty' }
    if (cloud.count === 0) return { action: 'push', reason: 'cloud list is empty' }
    if (local.hash === cloud.hash) return { action: 'adopt', reason: 'already identical' }
    return { action: 'conflict', reason: 'both computers already have different lists' }
  }

  if (cloud.rev === base.rev) {
    if (local.hash === base.hash) return { action: 'none', reason: 'in sync' }
    if (local.count === 0 && cloud.count > 0) return { action: 'none', reason: 'empty list is not saved over the cloud list' }
    return { action: 'push', reason: 'changed on this computer' }
  }

  // The cloud list changed somewhere else.
  if (cloud.hash === local.hash) return { action: 'adopt', reason: 'already identical' }
  if (local.hash === base.hash) {
    if (cloudShrinks(cloud)) return { action: 'conflict', reason: 'the cloud list is much smaller than this one' }
    return { action: isLive ? 'deferred' : 'pull', reason: 'changed on another computer' }
  }
  return { action: 'conflict', reason: 'changed on both computers' }
}

// ── Library (add-only) ──────────────────────────────────────────────────────
const librarySongHash = (song) => hashOf(song.slides)
const damaged = (song) => hasDamagedText(song.slides)

// local, cloud: arrays of { name, slides } (serialized). base: { [nameKey]: hash } from the last sync.
// Never deletes. If a song was changed on both computers, the cloud version takes the name here and this
// computer's version is kept as "<name> (this computer)", so neither is lost.
export function planLibrary({ local, cloud, base }) {
  const L = new Map(local.map((s) => [nameKey(s.name), { song: s, h: librarySongHash(s) }]))
  const C = new Map(cloud.map((s) => [nameKey(s.name), { song: s, h: librarySongHash(s) }]))
  const names = new Set([...L.keys(), ...C.keys()])
  const taken = new Set(names)

  const addToLocal = []
  const replaceLocal = []
  const merged = []
  const newBase = {}
  let pushNeeded = false

  for (const key of names) {
    const l = L.get(key)
    const c = C.get(key)
    const b = base ? base[key] : undefined
    if (!l) {
      if (!damaged(c.song)) addToLocal.push(c.song) // never bring a damaged song in
      merged.push(c.song)
      newBase[key] = c.h
    } else if (!c) {
      if (!damaged(l.song)) {
        merged.push(l.song)
        pushNeeded = true
      } // a damaged song is never sent to the cloud
      newBase[key] = l.h
    } else if (l.h === c.h) {
      merged.push(c.song)
      newBase[key] = c.h
    } else if (damaged(l.song) && !damaged(c.song)) {
      replaceLocal.push(c.song) // heal this computer from the clean cloud copy
      merged.push(c.song)
      newBase[key] = c.h
    } else if (damaged(c.song) && !damaged(l.song)) {
      merged.push(l.song) // repair the cloud from this computer's clean copy
      newBase[key] = l.h
      pushNeeded = true
    } else if (damaged(c.song) && damaged(l.song)) {
      merged.push(c.song) // both damaged: leave it alone
      newBase[key] = c.h
    } else if (b === l.h) {
      replaceLocal.push(c.song) // unchanged here, changed elsewhere: take the newer one
      merged.push(c.song)
      newBase[key] = c.h
    } else if (b === c.h) {
      merged.push(l.song) // changed here, unchanged elsewhere: send ours
      newBase[key] = l.h
      pushNeeded = true
    } else {
      let copyName = `${l.song.name} (this computer)`
      let n = 2
      while (taken.has(nameKey(copyName))) copyName = `${l.song.name} (this computer ${n++})`
      taken.add(nameKey(copyName))
      const copy = { name: copyName, slides: l.song.slides }
      replaceLocal.push(c.song)
      addToLocal.push(copy)
      merged.push(c.song, copy)
      newBase[key] = c.h
      newBase[nameKey(copyName)] = librarySongHash(copy)
      pushNeeded = true
    }
  }
  merged.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
  return { addToLocal, replaceLocal, merged, newBase, pushNeeded }
}

// Apply a library plan to the local library. Adds and replaces only; nothing is removed.
export function applyLibraryPlan(songLibrary, plan, themeFallback) {
  const replace = new Map(plan.replaceLocal.map((s) => [nameKey(s.name), s]))
  const next = songLibrary.map((entry) => {
    const r = replace.get(nameKey(entry.name))
    if (!r) return entry
    return { ...entry, slides: composeSlides(entry.name, r.slides, entry.slides, themeFallback, false) }
  })
  for (const s of plan.addToLocal) {
    next.push({ id: uid(), name: s.name, slides: composeSlides(s.name, s.slides, null, themeFallback, false) })
  }
  return next
}

// Builds the file saved to the cloud.
export function buildSetlistFile(songs, rev, deviceId) {
  return { format: FORMAT, rev, updatedAt: new Date().toISOString(), updatedBy: deviceId, songs }
}

export function buildLibraryFile(songs) {
  return { format: FORMAT, updatedAt: new Date().toISOString(), songs }
}
