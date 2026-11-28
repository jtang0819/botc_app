import { describe, it, expect, vi } from 'vitest'
import { render, screen, act, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createFakeSocket } from './test/fakeSocket'
import StorytellerView from './StorytellerView'
import { getSession, saveSession } from './session'

const setup = ({ connected = false } = {}) => {
  const socket = createFakeSocket({ connected })
  const goBack = vi.fn()
  const utils = render(<StorytellerView socket={socket} goBack={goBack} />)
  return { socket, goBack, ...utils }
}

const scriptFile = (content, name = 'script.json') =>
  new File([typeof content === 'string' ? content : JSON.stringify(content)], name, { type: 'application/json' })

const uploadScript = async (user, content) => {
  const input = document.querySelector('input[type="file"]')
  await user.upload(input, scriptFile(content))
}

const players = (n) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `Player ${i}` }))

const toLobby = async (user, socket) => {
  await uploadScript(user, [{ id: '_meta', name: 'Test Script' }, 'imp', 'washerwoman'])
  await user.click(await screen.findByRole('button', { name: 'Create Room' }))
  act(() => socket.receive('room_created', { roomCode: 'ABCDE' }))
}

describe('StorytellerView', () => {
  it('shows the upload prompt initially with no Create Room button', () => {
    setup()
    expect(screen.getByText('Upload Script to Start')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create Room' })).not.toBeInTheDocument()
  })

  it('parses an uploaded script and emits create_room', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    await uploadScript(user, [{ id: '_meta', name: 'Test Script' }, 'imp', { id: 'washerwoman' }])
    expect(await screen.findByText('Loaded: Test Script')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Create Room' }))
    expect(socket.emit).toHaveBeenCalledTimes(1)
    const [event, payload] = socket.emit.mock.calls[0]
    expect(event).toBe('create_room')
    expect(payload.scriptName).toBe('Test Script')
    expect(payload.characters.slice(0, 2)).toEqual([
      { id: 'imp', name: 'Imp', team: 'demon' },
      { id: 'washerwoman', name: 'Washerwoman', team: 'townsfolk' },
    ])
    expect(payload.characters.length).toBeGreaterThan(2) // travellers appended
  })

  it('alerts on invalid JSON', async () => {
    const user = userEvent.setup()
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    setup()
    await uploadScript(user, 'not json{')
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Invalid Script JSON'))
    expect(screen.queryByRole('button', { name: 'Create Room' })).not.toBeInTheDocument()
    alertSpy.mockRestore()
  })

  it('alerts on unrecognized script format', async () => {
    const user = userEvent.setup()
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    setup()
    await uploadScript(user, { nope: true })
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Invalid Script JSON'))
    alertSpy.mockRestore()
  })

  it('calls goBack from the upload screen', async () => {
    const user = userEvent.setup()
    const { goBack } = setup()
    await user.click(screen.getByRole('button', { name: /Back/ }))
    expect(goBack).toHaveBeenCalled()
  })

  it('shows the room code on room_created', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    await toLobby(user, socket)
    expect(screen.getByText('ABCDE')).toBeInTheDocument()
    expect(screen.getByText('Waiting for players...')).toBeInTheDocument()
  })

  it('renders the player list and count text', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    await toLobby(user, socket)
    act(() => socket.receive('players_updated', players(3)))
    expect(screen.getByText('Player 0')).toBeInTheDocument()
    expect(screen.getByText('Player 2')).toBeInTheDocument()
    expect(screen.getByText(/3 joined — need 5-20/)).toBeInTheDocument()
  })

  it.each([
    [0, true],
    [4, true],
    [5, false],
    [12, false],
    [20, false],
    [21, true],
  ])('Start button with %i players: disabled=%s', async (n, disabled) => {
    const user = userEvent.setup()
    const { socket } = setup()
    await toLobby(user, socket)
    act(() => socket.receive('players_updated', players(n)))
    const btn = screen.getByRole('button', { name: new RegExp(`Start Game \\(${n} players\\)`) })
    if (disabled) expect(btn).toBeDisabled()
    else expect(btn).toBeEnabled()
  })

  it('emits start_game with the room code', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    await toLobby(user, socket)
    act(() => socket.receive('players_updated', players(5)))
    await user.click(screen.getByRole('button', { name: /Start Game/ }))
    expect(socket.emit).toHaveBeenLastCalledWith('start_game', { roomCode: 'ABCDE' })
  })

  it('shows server errors in the lobby and clears them on start', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    await toLobby(user, socket)
    act(() => socket.receive('players_updated', players(5)))
    act(() => socket.receive('error', 'Not enough characters'))
    expect(screen.getByText('Not enough characters')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Start Game/ }))
    expect(screen.queryByText('Not enough characters')).not.toBeInTheDocument()
  })

  it('renders assignments on game_started', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    await toLobby(user, socket)
    act(() =>
      socket.receive('game_started', {
        assignments: [
          { playerName: 'Alice', character: { id: 'imp', name: 'Imp', team: 'demon' } },
          { playerName: 'Bob', character: { id: 'washerwoman', name: 'Washerwoman', team: 'townsfolk' } },
        ],
      }),
    )
    expect(screen.getByText('Game In Progress')).toBeInTheDocument()
    expect(screen.getByText('Room: ABCDE')).toBeInTheDocument()
    expect(screen.getByText('Alice')).toBeInTheDocument()
    expect(screen.getByText('Imp')).toBeInTheDocument()
    expect(screen.getByText('(demon)')).toBeInTheDocument()
    expect(screen.getByText('(townsfolk)')).toBeInTheDocument()
  })

  it('registers listeners and removes only its own handlers on unmount', () => {
    const { socket, unmount } = setup()
    const events = ['connect', 'room_created', 'rejoin_success', 'rejoin_failed', 'room_closed', 'players_updated', 'game_started', 'error']
    const other = vi.fn()
    socket.on('players_updated', other)
    events.forEach((e) => expect(socket.listenerCount(e)).toBeGreaterThanOrEqual(1))
    unmount()
    events.forEach((e) => expect(socket.listenerCount(e)).toBe(e === 'players_updated' ? 1 : 0))
    socket.receive('players_updated', [])
    expect(other).toHaveBeenCalled()
  })

  it('saves the token on room_created', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    await uploadScript(user, ['imp'])
    await user.click(await screen.findByRole('button', { name: 'Create Room' }))
    act(() => socket.receive('room_created', { roomCode: 'ABCDE', token: 'tok' }))
    expect(getSession()).toEqual({ role: 'storyteller', roomCode: 'ABCDE', token: 'tok' })
  })

  it('emits rejoin on mount when connected and on every connect', () => {
    saveSession({ role: 'storyteller', roomCode: 'ABCDE', token: 'tok' })
    const { socket } = setup({ connected: true })
    expect(socket.emit).toHaveBeenCalledWith('rejoin', { roomCode: 'ABCDE', token: 'tok' })
    act(() => socket.connect())
    expect(socket.emit).toHaveBeenCalledTimes(2)
  })

  it('emits rejoin on connect when not connected at mount; ignores player sessions', () => {
    saveSession({ role: 'player', roomCode: 'ABCDE', token: 'tok' })
    const { socket } = setup({ connected: false })
    act(() => socket.connect())
    expect(socket.emit).not.toHaveBeenCalled()
  })

  it('rejoin_success restores the lobby without an uploaded script', () => {
    saveSession({ role: 'storyteller', roomCode: 'ABCDE', token: 'tok' })
    const { socket } = setup({ connected: true })
    act(() => socket.receive('rejoin_success', { role: 'storyteller', roomCode: 'ABCDE', players: players(3), assignments: null }))
    expect(screen.getByText('ABCDE')).toBeInTheDocument()
    expect(screen.getByText('Player 1')).toBeInTheDocument()
  })

  it('rejoin_success restores a running game', () => {
    saveSession({ role: 'storyteller', roomCode: 'ABCDE', token: 'tok' })
    const { socket } = setup({ connected: true })
    act(() =>
      socket.receive('rejoin_success', {
        role: 'storyteller', roomCode: 'ABCDE', players: [],
        assignments: [{ playerName: 'Alice', character: { id: 'imp', name: 'Imp', team: 'demon' } }],
      }),
    )
    expect(screen.getByText('Game In Progress')).toBeInTheDocument()
    expect(screen.getByText('Alice')).toBeInTheDocument()
  })

  it.each(['rejoin_failed', 'room_closed'])('%s resets to upload, clears the session and shows the reason', async (evt) => {
    const user = userEvent.setup()
    saveSession({ role: 'storyteller', roomCode: 'ABCDE', token: 'tok' })
    const { socket } = setup({ connected: true })
    act(() => socket.receive('rejoin_success', { roomCode: 'ABCDE', players: [], assignments: null }))
    act(() => socket.receive(evt, { reason: 'Room expired' }))
    expect(screen.getByText('Upload Script to Start')).toBeInTheDocument()
    expect(screen.getByText('Room expired')).toBeInTheDocument()
    expect(getSession()).toBeNull()
    await user.click(screen.getByRole('button', { name: /Back/ }))
  })

  it('dims disconnected players with a reconnecting label', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    await toLobby(user, socket)
    act(() =>
      socket.receive('players_updated', [
        { id: 'a', name: 'Alice', connected: true },
        { id: 'b', name: 'Bob', connected: false },
      ]),
    )
    expect(screen.getAllByText('(reconnecting…)')).toHaveLength(1)
    expect(screen.getByText('Bob').parentElement).toHaveClass('opacity-50')
    expect(screen.getByText('Alice').parentElement).not.toHaveClass('opacity-50')
  })

  it('Close room emits leave_room, clears the session and resets to upload', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    await toLobby(user, socket)
    saveSession({ role: 'storyteller', roomCode: 'ABCDE', token: 't' })
    await user.click(screen.getByRole('button', { name: 'Close room' }))
    expect(socket.emit).toHaveBeenLastCalledWith('leave_room', {})
    expect(getSession()).toBeNull()
    expect(screen.getByText('Upload Script to Start')).toBeInTheDocument()
  })

  it('colours travellers purple in the assignments', async () => {
    const user = userEvent.setup()
    const { socket } = setup()
    await toLobby(user, socket)
    act(() =>
      socket.receive('game_started', {
        assignments: [{ playerName: 'Tom', character: { id: 'bureaucrat', name: 'Bureaucrat', team: 'traveller' } }],
      }),
    )
    expect(screen.getByText('Bureaucrat')).toHaveClass('text-purple-400')
  })
})
