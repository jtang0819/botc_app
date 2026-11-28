import { describe, it, expect, vi } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createFakeSocket } from './test/fakeSocket'
import rolesData from './roles.json'
import PlayerView from './PlayerView'
import { getSession, saveSession } from './session'

const setup = ({ connected = false } = {}) => {
  const socket = createFakeSocket({ connected })
  const goBack = vi.fn()
  const utils = render(<PlayerView socket={socket} goBack={goBack} />)
  return { socket, goBack, ...utils }
}

describe('PlayerView', () => {
  it('limits room code to 5 characters', async () => {
    const user = userEvent.setup()
    setup()
    const input = screen.getByPlaceholderText(/Room Code/)
    expect(input).toHaveAttribute('maxLength', '5')
    await user.type(input, 'abcdefgh')
    expect(input).toHaveValue('abcde')
  })

  it('submits uppercased code and name via join_room', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    await user.type(screen.getByPlaceholderText(/Room Code/), 'k7qxm')
    await user.type(screen.getByPlaceholderText('Your Name'), 'Alice')
    await user.click(screen.getByRole('button', { name: 'Join' }))
    expect(socket.emit).toHaveBeenCalledWith('join_room', { roomCode: 'K7QXM', playerName: 'Alice' })
  })

  it('does not emit when fields are empty', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    await user.click(screen.getByRole('button', { name: 'Join' }))
    expect(socket.emit).not.toHaveBeenCalled()
  })

  it('calls goBack from the join screen', async () => {
    const user = userEvent.setup()
    const { goBack } = setup()
    await user.click(screen.getByRole('button', { name: /Back/ }))
    expect(goBack).toHaveBeenCalled()
  })

  it('shows the waiting state on join_success', () => {
    const { socket } = setup()
    act(() => socket.receive('join_success'))
    expect(screen.getByText('You are in the room!')).toBeInTheDocument()
    expect(screen.getByText(/Waiting for the Storyteller/)).toBeInTheDocument()
  })

  it('shows role name, team and ability on receive_character', () => {
    const { socket } = setup()
    const role = rolesData.find((r) => r.id === 'imp')
    act(() => socket.receive('receive_character', { character: { id: 'imp', name: 'Imp', team: 'demon' } }))
    expect(screen.getByRole('heading', { name: 'Imp' })).toBeInTheDocument()
    expect(screen.getByText('demon')).toBeInTheDocument()
    expect(screen.getByText(role.ability)).toBeInTheDocument()
  })

  it('renders a traveller character', () => {
    const { socket } = setup()
    const t = rolesData.find((r) => r.team === 'traveller')
    act(() => socket.receive('receive_character', { character: { id: t.id, name: t.name, team: 'traveller' } }))
    expect(screen.getByRole('heading', { name: t.name })).toBeInTheDocument()
    expect(screen.getByText('traveller')).toBeInTheDocument()
    expect(screen.getByText(t.ability)).toBeInTheDocument()
  })

  it('falls back to a wiki link for unknown roles and hides Unknown team', () => {
    const { socket } = setup()
    act(() => socket.receive('receive_character', { character: { id: 'zzz', name: 'Custom Role', team: 'Unknown' } }))
    expect(screen.queryByText('Unknown')).not.toBeInTheDocument()
    const link = screen.getByRole('link', { name: /Custom Role/ })
    expect(link).toHaveAttribute('href', 'https://wiki.bloodontheclocktower.com/Custom_Role')
  })

  it('displays server errors as text on the join screen', () => {
    const { socket } = setup()
    act(() => socket.receive('error', 'Room not found'))
    expect(screen.getByText('Room not found')).toBeInTheDocument()
  })

  it('registers listeners and removes only its own handlers on unmount', () => {
    const { socket, unmount } = setup()
    const events = ['connect', 'join_success', 'rejoin_success', 'rejoin_failed', 'room_closed', 'receive_character', 'error']
    const other = vi.fn()
    socket.on('error', other)
    events.forEach((e) => expect(socket.listenerCount(e)).toBeGreaterThanOrEqual(1))
    unmount()
    events.forEach((e) => expect(socket.listenerCount(e)).toBe(e === 'error' ? 1 : 0))
    socket.receive('error', 'x')
    expect(other).toHaveBeenCalledWith('x')
    socket.off.mock.calls.forEach(([, fn]) => expect(typeof fn).toBe('function'))
  })

  it('saves the token on join_success', () => {
    const { socket } = setup()
    act(() => socket.receive('join_success', { roomCode: 'ABCDE', script: {}, token: 'tok' }))
    expect(getSession()).toEqual({ role: 'player', roomCode: 'ABCDE', token: 'tok' })
  })

  it('does not rejoin without a session', () => {
    const { socket } = setup({ connected: true })
    act(() => socket.receive('connect'))
    expect(socket.emit).not.toHaveBeenCalled()
  })

  it('ignores a storyteller session', () => {
    saveSession({ role: 'storyteller', roomCode: 'ABCDE', token: 't' })
    const { socket } = setup({ connected: true })
    expect(socket.emit).not.toHaveBeenCalled()
  })

  it('emits rejoin on mount when connected and on every connect', () => {
    saveSession({ role: 'player', roomCode: 'ABCDE', token: 'tok' })
    const { socket } = setup({ connected: true })
    expect(socket.emit).toHaveBeenCalledWith('rejoin', { roomCode: 'ABCDE', token: 'tok' })
    expect(socket.emit).toHaveBeenCalledTimes(1)
    act(() => socket.connect())
    expect(socket.emit).toHaveBeenCalledTimes(2)
  })

  it('emits rejoin on connect when not yet connected at mount', () => {
    saveSession({ role: 'player', roomCode: 'ABCDE', token: 'tok' })
    const { socket } = setup({ connected: false })
    expect(socket.emit).not.toHaveBeenCalled()
    act(() => socket.connect())
    expect(socket.emit).toHaveBeenCalledWith('rejoin', { roomCode: 'ABCDE', token: 'tok' })
  })

  it('rejoin_success restores the waiting state', () => {
    saveSession({ role: 'player', roomCode: 'ABCDE', token: 'tok' })
    const { socket } = setup({ connected: true })
    act(() => socket.receive('rejoin_success', { role: 'player', roomCode: 'ABCDE', script: {}, character: null }))
    expect(screen.getByText('You are in the room!')).toBeInTheDocument()
  })

  it('rejoin_success restores the character', () => {
    saveSession({ role: 'player', roomCode: 'ABCDE', token: 'tok' })
    const { socket } = setup({ connected: true })
    act(() =>
      socket.receive('rejoin_success', {
        role: 'player', roomCode: 'ABCDE', script: {}, character: { id: 'imp', name: 'Imp', team: 'demon' },
      }),
    )
    expect(screen.getByRole('heading', { name: 'Imp' })).toBeInTheDocument()
  })

  it.each(['rejoin_failed', 'room_closed'])('%s resets to the join form, clears the session and shows the reason', (evt) => {
    saveSession({ role: 'player', roomCode: 'ABCDE', token: 'tok' })
    const { socket } = setup({ connected: true })
    act(() => socket.receive('join_success', {}))
    act(() => socket.receive('receive_character', { character: { id: 'imp', name: 'Imp', team: 'demon' } }))
    act(() => socket.receive(evt, { reason: 'Room expired' }))
    expect(screen.getByRole('heading', { name: 'Join Game' })).toBeInTheDocument()
    expect(screen.getByText('Room expired')).toBeInTheDocument()
    expect(getSession()).toBeNull()
  })

  it('shows errors in the waiting and character states', () => {
    const { socket } = setup()
    act(() => socket.receive('join_success', {}))
    act(() => socket.receive('error', 'Something odd'))
    expect(screen.getByText('Something odd')).toBeInTheDocument()
    act(() => socket.receive('receive_character', { character: { id: 'imp', name: 'Imp', team: 'demon' } }))
    expect(screen.getByText('Something odd')).toBeInTheDocument()
  })

  it('Leave room emits leave_room, clears the session and returns to the join form', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    act(() => socket.receive('join_success', { roomCode: 'ABCDE', token: 'tok' }))
    await user.click(screen.getByRole('button', { name: 'Leave room' }))
    expect(socket.emit).toHaveBeenCalledWith('leave_room', {})
    expect(getSession()).toBeNull()
    expect(screen.getByPlaceholderText('Your Name')).toBeInTheDocument()
  })

  it('clears the error when the join form is resubmitted', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    act(() => socket.receive('error', 'Room not found'))
    await user.type(screen.getByPlaceholderText(/Room Code/), 'abcde')
    await user.type(screen.getByPlaceholderText('Your Name'), 'Al')
    await user.click(screen.getByRole('button', { name: 'Join' }))
    expect(screen.queryByText('Room not found')).not.toBeInTheDocument()
  })
})
