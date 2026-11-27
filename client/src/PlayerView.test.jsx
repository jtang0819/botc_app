import { describe, it, expect, vi } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createFakeSocket } from './test/fakeSocket'
import rolesData from './roles.json'
import PlayerView from './PlayerView'

const setup = () => {
  const socket = createFakeSocket()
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

  it('registers listeners and removes them on unmount', () => {
    const { socket, unmount } = setup()
    for (const e of ['join_success', 'receive_character', 'error']) expect(socket.listenerCount(e)).toBe(1)
    unmount()
    for (const e of ['join_success', 'receive_character', 'error']) {
      expect(socket.off).toHaveBeenCalledWith(e)
      expect(socket.listenerCount(e)).toBe(0)
    }
  })
})
