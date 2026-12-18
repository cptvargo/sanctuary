import { describe, it, expect } from 'vitest'
import { makeSong, makeSlide } from '../store/sanctuaryStore'
import {
  serializeSongs, serializeLibrary, validateSetlist, validateLibrary, applySetlist, placeSongs,
  decideSetlist, planLibrary, applyLibraryPlan, hashOf, nameKey, MAX_SONGS, hasDamagedText,
} from '../utils/setlistSync'

const lyric = (section, lines, extra = {}) => makeSlide('lyrics', { name: section, section, lines, ...extra })
const song = (name, sections = [['Verse 1', ['a', 'b']]], extra = {}) =>
  makeSong({ name, slides: sections.map(([s, l]) => lyric(s, l, { song: name, ...extra })) })
const countdown = () => ({ id: 'cd', kind: 'slide', slide: makeSlide('countdown') })
const logo = () => ({ id: 'lg', kind: 'slide', slide: makeSlide('logo') })
const pdf = () => ({ id: 'pdf1', kind: 'pdf', name: 'Celebration', pages: ['data:image/png;base64,AAAA'] })

const setlistOf = (songs) => ({ format: 1, rev: 1, songs })

describe('serializing', () => {
  it('only includes songs, in order, with no slide ids', () => {
    const a = song('A'); const b = song('B')
    const out = serializeSongs([logo(), a, countdown(), b])
    expect(out.map((s) => s.name)).toEqual(['A', 'B'])
    expect(JSON.stringify(out)).not.toContain(a.slides[0].id)
  })

  it('never includes a custom (data:) image; marks it local-only', () => {
    const s = song('A', [['V', ['x']]], { bgImageUrl: 'data:image/png;base64,AAAA', smartMediaId: 'custom-image' })
    const out = serializeSongs([s])
    expect(out[0].slides[0].look).toBeNull()
    expect(JSON.stringify(out)).not.toContain('data:')
  })

  it('keeps a built-in theme as a small reference', () => {
    const s = song('A', [['V', ['x']]], { bgImageUrl: './backgrounds/foo.jpg', smartMediaId: 'foo', bgOverlayOpacity: 0, textColor: '#fff' })
    const look = serializeSongs([s])[0].slides[0].look
    expect(look).toMatchObject({ bgImageUrl: './backgrounds/foo.jpg', smartMediaId: 'foo', bgOverlayOpacity: 0, textColor: '#fff' })
  })

  it('library serializing leaves the theme out and sorts by name', () => {
    const lib = serializeLibrary([{ id: 1, ...song('Zeta') }, { id: 2, ...song('alpha') }])
    expect(lib.map((s) => s.name)).toEqual(['alpha', 'Zeta'])
    expect(lib[0].slides[0].look).toBeUndefined()
  })
})

describe('validation', () => {
  const good = () => setlistOf(serializeSongs([song('A')]))

  it('accepts a good list', () => expect(validateSetlist(good()).ok).toBe(true))
  it('rejects the wrong format', () => expect(validateSetlist({ ...good(), format: 2 }).ok).toBe(false))
  it('rejects a song with no lines array', () => {
    const s = good(); delete s.songs[0].slides[0].lines
    expect(validateSetlist(s).ok).toBe(false)
  })
  it('rejects duplicate ids', () => {
    const s = good(); s.songs.push({ ...s.songs[0] })
    expect(validateSetlist(s).ok).toBe(false)
  })
  it('rejects too many songs', () => {
    const s = good(); s.songs = Array.from({ length: MAX_SONGS + 1 }, (_, i) => ({ ...s.songs[0], id: 'id' + i }))
    expect(validateSetlist(s).ok).toBe(false)
  })
  it('rejects absurdly long text', () => {
    const s = good(); s.songs[0].slides[0].lines = ['x'.repeat(5000)]
    expect(validateSetlist(s).ok).toBe(false)
  })
  it('rejects non-objects and nulls', () => {
    expect(validateSetlist(null).ok).toBe(false)
    expect(validateSetlist('hi').ok).toBe(false)
    expect(validateLibrary({ format: 1, songs: [null] }).ok).toBe(false)
  })
})

describe('applySetlist', () => {
  const theme = { bgColor: '#123', smartMediaId: 'church-theme', bgOverlayOpacity: 0 }

  it('swaps in only the songs and leaves every other item exactly where it is', () => {
    const order = [logo(), countdown(), song('Old 1'), song('Old 2'), pdf()]
    const cloud = serializeSongs([song('New 1'), song('New 2'), song('New 3')])
    const { serviceOrder } = applySetlist(order, [], cloud, theme)
    expect(serviceOrder.map((i) => i.kind === 'song' ? i.name : i.id)).toEqual(['lg', 'cd', 'New 1', 'New 2', 'New 3', 'pdf1'])
    expect(serviceOrder[0]).toBe(order[0]) // same object: untouched
    expect(serviceOrder[1]).toBe(order[1])
    expect(serviceOrder[5]).toBe(order[4])
  })

  it('does not mutate its inputs', () => {
    const order = [logo(), countdown(), song('Old')]
    const lib = [{ id: 'l', name: 'Old', slides: [] }]
    const before = JSON.stringify({ order, lib })
    applySetlist(order, lib, serializeSongs([song('New')]), theme)
    expect(JSON.stringify({ order, lib })).toBe(before)
  })

  it('puts songs after the countdown when the service had none', () => {
    const { serviceOrder } = applySetlist([logo(), countdown(), pdf()], [], serializeSongs([song('S')]), theme)
    expect(serviceOrder.map((i) => i.kind === 'song' ? 'song' : i.id)).toEqual(['lg', 'cd', 'song', 'pdf1'])
  })

  it('uses this computer\'s theme when the synced look is missing, and the synced look when present', () => {
    const withLook = song('A', [['V', ['x']]], { bgImageUrl: './backgrounds/foo.jpg', smartMediaId: 'foo' })
    const noLook = song('B', [['V', ['x']]], { bgImageUrl: 'data:image/png;base64,AAAA' })
    const { serviceOrder } = applySetlist([], [], serializeSongs([withLook, noLook]), theme)
    expect(serviceOrder[0].slides[0].smartMediaId).toBe('foo')
    expect(serviceOrder[1].slides[0].smartMediaId).toBe('church-theme')
  })

  it('keeps a local custom image when the cloud copy has none', () => {
    const local = song('A', [['V', ['old']]], { bgImageUrl: 'data:image/png;base64,AAAA', smartMediaId: 'custom-image' })
    const cloud = serializeSongs([{ ...local, slides: local.slides.map((s) => ({ ...s, lines: ['new'] })) }])
    const { serviceOrder } = applySetlist([local], [], cloud, theme)
    expect(serviceOrder[0].slides[0].lines).toEqual(['new'])
    expect(serviceOrder[0].slides[0].bgImageUrl).toBe('data:image/png;base64,AAAA')
  })

  it('reuses slide ids for the same song so the selection does not jump', () => {
    const local = song('A', [['V', ['x']], ['C', ['y']]])
    const cloud = serializeSongs([local])
    const { serviceOrder } = applySetlist([local], [], cloud, theme)
    expect(serviceOrder[0].slides.map((s) => s.id)).toEqual(local.slides.map((s) => s.id))
  })

  it('adds songs missing from the library, and never overwrites an existing one', () => {
    const lib = [{ id: 'keep', name: 'Existing', slides: [lyric('V', ['MY OWN LYRICS'])] }]
    const cloud = serializeSongs([song('existing', [['V', ['cloud lyrics']]]), song('Brand New')])
    const { songLibrary } = applySetlist([], lib, cloud, theme)
    expect(songLibrary.map((s) => s.name)).toEqual(['Existing', 'Brand New'])
    expect(songLibrary[0].slides[0].lines).toEqual(['MY OWN LYRICS'])
  })

  it('round trips: applying a list then serializing gives the same list', () => {
    const a = song('A', [['V1', ['l1', 'l2']], ['C', ['l3']]], { bgImageUrl: './backgrounds/foo.jpg', smartMediaId: 'foo', fontSize: 90 })
    const cloud = serializeSongs([a, song('B')])
    const { serviceOrder } = applySetlist([logo()], [], cloud, {})
    expect(hashOf(serializeSongs(serviceOrder))).toBe(hashOf(cloud))
  })
})

describe('placeSongs (used by sync and by restoring a backup)', () => {
  it('replaces only song items and keeps the rest in place', () => {
    const a = song('A'); const b = song('B'); const c = song('C')
    const order = [logo(), a, countdown(), b, pdf()]
    const out = placeSongs(order, [c])
    expect(out.map((i) => (i.kind === 'song' ? i.name : i.id))).toEqual(['lg', 'C', 'cd', 'pdf1'])
    expect(order).toHaveLength(5) // input untouched
  })
  it('restores songs exactly as saved', () => {
    const saved = song('Saved', [['V', ['exact']]], { fontSize: 77 })
    const out = placeSongs([logo(), song('Other')], [saved])
    expect(out[1]).toBe(saved)
  })
})

describe('decideSetlist', () => {
  const cloud = (rev, hash, count = 5) => ({ rev, hash, count })
  const local = (hash, count = 5) => ({ hash, count })
  const base = (rev, hash) => ({ rev, hash })

  it('does nothing when in sync', () => {
    expect(decideSetlist({ cloud: cloud(3, 'h'), local: local('h'), base: base(3, 'h') }).action).toBe('none')
  })
  it('pushes a local change', () => {
    expect(decideSetlist({ cloud: cloud(3, 'h'), local: local('new'), base: base(3, 'h') }).action).toBe('push')
  })
  it('pulls a cloud change when nothing changed here', () => {
    expect(decideSetlist({ cloud: cloud(4, 'c'), local: local('h'), base: base(3, 'h') }).action).toBe('pull')
  })
  it('defers a pull while live', () => {
    expect(decideSetlist({ cloud: cloud(4, 'c'), local: local('h'), base: base(3, 'h'), isLive: true }).action).toBe('deferred')
  })
  it('asks when both changed', () => {
    expect(decideSetlist({ cloud: cloud(4, 'c'), local: local('mine'), base: base(3, 'h') }).action).toBe('conflict')
  })
  it('adopts when the lists already match', () => {
    expect(decideSetlist({ cloud: cloud(4, 'x'), local: local('x'), base: base(3, 'h') }).action).toBe('adopt')
  })

  it('first ever save pushes a non-empty list and ignores an empty one', () => {
    expect(decideSetlist({ cloud: null, local: local('h'), base: null }).action).toBe('push')
    expect(decideSetlist({ cloud: null, local: local('h', 0), base: null }).action).toBe('none')
  })
  it('first sync with different lists on both sides asks', () => {
    expect(decideSetlist({ cloud: cloud(2, 'c'), local: local('mine'), base: null }).action).toBe('conflict')
  })
  it('first sync with an empty local list loads the cloud list', () => {
    expect(decideSetlist({ cloud: cloud(2, 'c'), local: local('e', 0), base: null }).action).toBe('pull')
  })

  describe('safety guards', () => {
    it('NEVER pushes an empty list over a non-empty cloud list', () => {
      const d = decideSetlist({ cloud: cloud(3, 'h'), local: local('empty', 0), base: base(3, 'h') })
      expect(d.action).toBe('none')
    })
    it('NEVER auto-applies an empty cloud list over a non-empty local list', () => {
      const d = decideSetlist({ cloud: cloud(4, 'empty', 0), local: local('h', 6), base: base(3, 'h') })
      expect(d.action).toBe('conflict')
    })
    it('asks before applying a cloud list that is less than half the size', () => {
      const d = decideSetlist({ cloud: cloud(4, 'c', 2), local: local('h', 8), base: base(3, 'h') })
      expect(d.action).toBe('conflict')
    })
    it('does not treat a small list shrinking as suspicious', () => {
      const d = decideSetlist({ cloud: cloud(4, 'c', 1), local: local('h', 3), base: base(3, 'h') })
      expect(d.action).toBe('pull')
    })
    it('pushes to an empty cloud list from a first sync', () => {
      expect(decideSetlist({ cloud: cloud(1, 'e', 0), local: local('h', 5), base: null }).action).toBe('push')
    })
  })
})

describe('library sync is add-only', () => {
  const s = (name, ...lines) => ({ name, slides: [{ section: 'V', name: 'V', lines }] })
  const names = (arr) => arr.map((x) => x.name).sort()

  it('adds cloud songs that are missing here', () => {
    const plan = planLibrary({ local: [s('A', 'a')], cloud: [s('A', 'a'), s('B', 'b')], base: {} })
    expect(names(plan.addToLocal)).toEqual(['B'])
    expect(plan.replaceLocal).toEqual([])
  })

  it('sends songs that are missing from the cloud, and never removes any', () => {
    const plan = planLibrary({ local: [s('A', 'a'), s('Mine', 'm')], cloud: [s('A', 'a'), s('Church only', 'c')], base: {} })
    expect(names(plan.merged)).toEqual(['A', 'Church only', 'Mine'])
    expect(plan.pushNeeded).toBe(true)
  })

  it('a song missing on one side is never treated as a deletion', () => {
    const h = hashOf(s('Gone', 'x').slides)
    const plan = planLibrary({ local: [], cloud: [s('Gone', 'x')], base: { gone: h } })
    expect(names(plan.addToLocal)).toEqual(['Gone'])
  })

  it('takes the cloud version when only the cloud changed', () => {
    const old = s('A', 'old'); const oldHash = hashOf(old.slides)
    const plan = planLibrary({ local: [old], cloud: [s('A', 'new')], base: { a: oldHash } })
    expect(plan.replaceLocal).toHaveLength(1)
    expect(plan.replaceLocal[0].slides[0].lines).toEqual(['new'])
    expect(plan.addToLocal).toEqual([])
  })

  it('sends our version when only we changed it', () => {
    const old = s('A', 'old'); const oldHash = hashOf(old.slides)
    const plan = planLibrary({ local: [s('A', 'mine')], cloud: [old], base: { a: oldHash } })
    expect(plan.replaceLocal).toEqual([])
    expect(plan.pushNeeded).toBe(true)
    expect(plan.merged.find((x) => x.name === 'A').slides[0].lines).toEqual(['mine'])
  })

  it('keeps BOTH versions when changed on both sides, losing nothing', () => {
    const plan = planLibrary({ local: [s('A', 'mine')], cloud: [s('A', 'theirs')], base: {} })
    expect(plan.replaceLocal[0].slides[0].lines).toEqual(['theirs'])
    expect(plan.addToLocal).toHaveLength(1)
    expect(plan.addToLocal[0].name).toBe('A (this computer)')
    expect(plan.addToLocal[0].slides[0].lines).toEqual(['mine'])
    expect(names(plan.merged)).toEqual(['A', 'A (this computer)'])
  })

  it('applying a plan adds and replaces but never removes a library song', () => {
    const lib = [
      { id: '1', name: 'A', slides: [lyric('V', ['old'])] },
      { id: '2', name: 'Mine only', slides: [lyric('V', ['keep me'])] },
    ]
    const plan = planLibrary({ local: serializeLibrary(lib), cloud: [s('A', 'new'), s('B', 'b')], base: { a: hashOf(serializeLibrary(lib)[0].slides) } })
    const next = applyLibraryPlan(lib, plan, {})
    expect(next.map((x) => x.name).sort()).toEqual(['A', 'B', 'Mine only'])
    expect(next.find((x) => x.name === 'A').slides[0].lines).toEqual(['new'])
    expect(next.find((x) => x.name === 'A').id).toBe('1')
    expect(next.find((x) => x.name === 'Mine only').slides[0].lines).toEqual(['keep me'])
  })

  it('is stable: syncing twice with no changes plans nothing', () => {
    const local = [s('A', 'a'), s('B', 'b')]
    const first = planLibrary({ local, cloud: local, base: {} })
    const second = planLibrary({ local, cloud: local, base: first.newBase })
    expect(second.addToLocal).toEqual([])
    expect(second.replaceLocal).toEqual([])
    expect(second.pushNeeded).toBe(false)
  })

  it('uses a case-insensitive name', () => {
    expect(nameKey('  Goodness Of God ')).toBe('goodness of god')
    const plan = planLibrary({ local: [s('goodness of god', 'a')], cloud: [s('Goodness Of God', 'a')], base: {} })
    expect(plan.addToLocal).toEqual([])
  })
})

describe('damaged text (U+FFFD) is never trusted or sent', () => {
  const s = (name, ...lines) => ({ name, slides: [{ section: 'V', name: 'V', lines }] })
  const names = (arr) => arr.map((x) => x.name).sort()
  const BAD = 'I\uFFFD\uFFFD\uFFFDm clean'

  it('detects damaged characters', () => {
    expect(hasDamagedText(s('A', BAD))).toBe(true)
    expect(hasDamagedText(s('A', 'I’m clean'))).toBe(false)
  })

  it('never brings a damaged cloud song into this computer, and keeps it in the cloud', () => {
    const plan = planLibrary({ local: [], cloud: [s('Bad', BAD), s('Good', 'ok')], base: {} })
    expect(names(plan.addToLocal)).toEqual(['Good'])
    expect(names(plan.merged)).toEqual(['Bad', 'Good'])
  })

  it('never sends a damaged local-only song to the cloud', () => {
    const plan = planLibrary({ local: [s('Bad', BAD), s('Good', 'ok')], cloud: [], base: {} })
    expect(names(plan.merged)).toEqual(['Good'])
  })

  it('heals a damaged local song from the clean cloud copy', () => {
    const plan = planLibrary({ local: [s('A', BAD)], cloud: [s('A', 'I’m clean')], base: {} })
    expect(plan.replaceLocal).toHaveLength(1)
    expect(plan.replaceLocal[0].slides[0].lines).toEqual(['I’m clean'])
    expect(plan.addToLocal).toEqual([]) // no confusing extra copy
  })

  it('repairs a damaged cloud song from this computer\'s clean copy', () => {
    const plan = planLibrary({ local: [s('A', 'I’m clean')], cloud: [s('A', BAD)], base: {} })
    expect(plan.replaceLocal).toEqual([])
    expect(plan.pushNeeded).toBe(true)
    expect(plan.merged.find((x) => x.name === 'A').slides[0].lines).toEqual(['I’m clean'])
  })

  it('leaves it alone when both copies are damaged', () => {
    const plan = planLibrary({ local: [s('A', BAD)], cloud: [s('A', BAD + '!')], base: {} })
    expect(plan.replaceLocal).toEqual([])
    expect(plan.addToLocal).toEqual([])
  })
})
