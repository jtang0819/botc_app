import { describe, it, expect, vi } from 'vitest'
import { render, screen, act, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createFakeSocket } from './test/fakeSocket'
import StorytellerView from './StorytellerView'

const setup = () => {
  const socket = createFakeSocket()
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

  it('registers listeners and removes them on unmount', () => {
    const { socket, unmount } = setup()
    const events = ['room_created', 'players_updated', 'game_started', 'error']
    events.forEach((e) => expect(socket.listenerCount(e)).toBe(1))
    unmount()
    events.forEach((e) => {
      expect(socket.off).toHaveBeenCalledWith(e)
      expect(socket.listenerCount(e)).toBe(0)
    })
  })
})
