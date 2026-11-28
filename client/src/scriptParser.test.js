import { describe, it, expect } from 'vitest'
import contempt from '../../Contempt.json'
import rolesData from './roles.json'
import { parseScript, formatName } from './scriptParser'

const travellers = rolesData.filter((r) => r.team === 'traveller')
const nonTravellers = (chars) => chars.filter((c) => c.team !== 'traveller')

describe('formatName', () => {
  it('formats underscores, camelCase and capitalisation', () => {
    expect(formatName('some_new_role')).toBe('Some new role')
    expect(formatName('fooBar')).toBe('Foo Bar')
    expect(formatName('imp')).toBe('Imp')
  })
})

describe('parseScript with Contempt.json', () => {
  const result = parseScript(contempt, rolesData)
  const base = nonTravellers(result.characters)

  it('reads the script name from _meta', () => {
    expect(result.scriptName).toBe('Contempt')
  })

  it('has 24 script characters (no _meta entry)', () => {
    expect(base).toHaveLength(24)
    expect(base.find((c) => c.id === '_meta')).toBeUndefined()
  })

  it('assigns correct teams', () => {
    const count = (t) => base.filter((c) => c.team === t).length
    expect(count('townsfolk')).toBe(13)
    expect(count('outsider')).toBe(4)
    expect(count('minion')).toBe(4)
    expect(count('demon')).toBe(3)
    expect(base.find((c) => c.id === 'imp')).toMatchObject({ name: 'Imp', team: 'demon' })
    expect(base.find((c) => c.id === 'butler').team).toBe('outsider')
    expect(base.some((c) => c.team === 'Unknown')).toBe(false)
  })

  it('appends all travellers since the script has none', () => {
    expect(result.characters).toHaveLength(24 + travellers.length)
  })
})

describe('parseScript array format', () => {
  it('defaults script name when no _meta or _meta has no name', () => {
    expect(parseScript(['imp'], rolesData).scriptName).toBe('Custom Script')
    expect(parseScript([{ id: '_meta' }, 'imp'], rolesData).scriptName).toBe('Custom Script')
  })

  it('handles string ids and object ids equivalently', () => {
    const a = nonTravellers(parseScript(['imp', 'washerwoman'], rolesData).characters)
    const b = nonTravellers(parseScript([{ id: 'imp' }, { id: 'washerwoman' }], rolesData).characters)
    expect(a).toEqual(b)
    expect(a[0]).toEqual({ id: 'imp', name: 'Imp', team: 'demon' })
  })

  it('skips items without an id', () => {
    const r = parseScript([{ foo: 1 }, 'imp'], rolesData)
    expect(nonTravellers(r.characters)).toHaveLength(1)
  })

  it('unknown ids get a formatted name and Unknown team', () => {
    const [c] = parseScript(['my_custom_role'], rolesData).characters
    expect(c).toEqual({ id: 'my_custom_role', name: 'My custom role', team: 'Unknown' })
    const [d] = parseScript([{ id: 'strangerThing' }], rolesData).characters
    expect(d).toEqual({ id: 'strangerThing', name: 'Stranger Thing', team: 'Unknown' })
  })

  it('prefers explicit name and team from input', () => {
    const [c] = parseScript([{ id: 'imp', name: 'Big Imp', team: 'minion' }], rolesData).characters
    expect(c).toEqual({ id: 'imp', name: 'Big Imp', team: 'minion' })
  })
})

describe('parseScript object format', () => {
  it('parses {scriptName, characters}', () => {
    const r = parseScript({ scriptName: 'Mine', characters: [{ id: 'imp' }, { id: 'zzz', name: 'Zed', team: 'outsider' }] }, rolesData)
    expect(r.scriptName).toBe('Mine')
    expect(nonTravellers(r.characters)).toEqual([
      { id: 'imp', name: 'Imp', team: 'demon' },
      { id: 'zzz', name: 'Zed', team: 'outsider' },
    ])
  })

  it('defaults scriptName', () => {
    expect(parseScript({ characters: [] }, rolesData).scriptName).toBe('Custom Script')
  })
})

describe('traveller handling', () => {
  it('appends travellers when absent', () => {
    const r = parseScript(['imp'], rolesData)
    expect(r.characters.filter((c) => c.team === 'traveller')).toHaveLength(travellers.length)
  })

  it('does not append when a traveller is already present', () => {
    const t = travellers[0].id
    const r = parseScript(['imp', t], rolesData)
    expect(r.characters).toHaveLength(2)
  })

  it('respects the 100-character cap', () => {
    const ids = Array.from({ length: 95 }, (_, i) => `custom${i}`)
    const r = parseScript(ids, rolesData)
    expect(r.characters).toHaveLength(100)
    expect(r.characters.filter((c) => c.team === 'traveller')).toHaveLength(5)
  })

  it('does not append anything when already at 100', () => {
    const ids = Array.from({ length: 100 }, (_, i) => `custom${i}`)
    expect(parseScript(ids, rolesData).characters).toHaveLength(100)
  })

  it('uses the bundled roles.json by default', () => {
    expect(parseScript(['imp']).characters[0].team).toBe('demon')
  })
})

describe('garbage input', () => {
  it('throws on unrecognized object', () => {
    expect(() => parseScript({ foo: 'bar' }, rolesData)).toThrow('Unrecognized format')
  })
  it.each([null, undefined, 42, 'str'])('throws on %s', (v) => {
    expect(() => parseScript(v, rolesData)).toThrow()
  })
  it('throws on null items in array', () => {
    expect(() => parseScript([null], rolesData)).toThrow()
  })
})

describe('parseScript dedupe', () => {
  it('keeps the first occurrence of duplicate ids (array form)', () => {
    const r = parseScript(['imp', { id: 'imp', name: 'Second' }, 'washerwoman', 'imp'], rolesData)
    const ids = r.characters.map((c) => c.id)
    expect(ids.filter((i) => i === 'imp')).toHaveLength(1)
    expect(r.characters.find((c) => c.id === 'imp').name).toBe('Imp')
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('dedupes the object form too', () => {
    const r = parseScript({ characters: [{ id: 'imp' }, { id: 'imp' }] }, rolesData)
    expect(r.characters.filter((c) => c.id === 'imp')).toHaveLength(1)
  })
})
