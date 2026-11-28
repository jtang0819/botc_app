import { describe, it, expect, vi, afterEach } from 'vitest'
import { getSession, saveSession, clearSession } from './session'

afterEach(() => vi.restoreAllMocks())

describe('session', () => {
  it('saves, reads and clears', () => {
    expect(getSession()).toBeNull()
    saveSession({ role: 'player', roomCode: 'ABCDE', token: 'tok' })
    expect(getSession()).toEqual({ role: 'player', roomCode: 'ABCDE', token: 'tok' })
    clearSession()
    expect(getSession()).toBeNull()
  })

  it('returns null for bad JSON', () => {
    sessionStorage.setItem('botc_session', '{nope')
    expect(getSession()).toBeNull()
  })

  it.each([
    [{ role: 'admin', roomCode: 'A', token: 't' }],
    [{ role: 'player', roomCode: 1, token: 't' }],
    [{ role: 'player', roomCode: 'A' }],
    [null],
  ])('rejects invalid shape %j', (v) => {
    sessionStorage.setItem('botc_session', JSON.stringify(v))
    expect(getSession()).toBeNull()
  })

  it('never throws when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('no') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('no') })
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('no') })
    expect(getSession()).toBeNull()
    expect(() => saveSession({ role: 'player', roomCode: 'A', token: 't' })).not.toThrow()
    expect(() => clearSession()).not.toThrow()
  })
})
