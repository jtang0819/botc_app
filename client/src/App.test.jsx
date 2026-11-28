import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { saveSession } from './session'
import { createFakeSocket } from './test/fakeSocket'

const fake = createFakeSocket()
vi.mock('socket.io-client', () => ({ io: () => fake }))

const { default: App } = await import('./App')

describe('App', () => {
  it('shows the home screen with both buttons', () => {
    render(<App />)
    expect(screen.getByText('BLOOD ON THE CLOCKTOWER')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Join Game' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Host/ })).toBeInTheDocument()
  })

  it('navigates to the player view and back', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Join Game' }))
    expect(screen.getByPlaceholderText('Your Name')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Back/ }))
    expect(screen.getByRole('button', { name: 'Join Game' })).toBeInTheDocument()
  })

  it('navigates to the storyteller view and back', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: /Host/ }))
    expect(screen.getByText('Upload Script to Start')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Back/ }))
    expect(screen.getByRole('button', { name: 'Join Game' })).toBeInTheDocument()
  })

  it('removes socket listeners when leaving a view', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Join Game' }))
    expect(fake.listenerCount('join_success')).toBe(1)
    await user.click(screen.getByRole('button', { name: /Back/ }))
    expect(fake.listenerCount('join_success')).toBe(0)
  })

  it('starts in the player view when a player session exists', () => {
    saveSession({ role: 'player', roomCode: 'ABCDE', token: 't' })
    render(<App />)
    expect(screen.getByPlaceholderText('Your Name')).toBeInTheDocument()
  })

  it('starts in the storyteller view when a storyteller session exists', () => {
    saveSession({ role: 'storyteller', roomCode: 'ABCDE', token: 't' })
    render(<App />)
    expect(screen.getByText('Upload Script to Start')).toBeInTheDocument()
  })

  it('goBack with a session emits leave_room and clears it', async () => {
    const user = userEvent.setup()
    saveSession({ role: 'player', roomCode: 'ABCDE', token: 't' })
    fake.emit.mockClear()
    render(<App />)
    await user.click(screen.getByRole('button', { name: /Back/ }))
    expect(fake.emit).toHaveBeenCalledWith('leave_room', {})
    expect(sessionStorage.getItem('botc_session')).toBeNull()
    expect(screen.getByRole('button', { name: 'Join Game' })).toBeInTheDocument()
  })
})
