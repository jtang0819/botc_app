import { vi } from 'vitest'

// Minimal socket.io-client stand-in: event emitter with spies.
// Mirrors socket.io semantics: off(event) with no handler removes all handlers.
export function createFakeSocket({ connected = false } = {}) {
  const handlers = new Map()
  const socket = {
    handlers,
    connected,
    on: vi.fn((event, fn) => {
      if (!handlers.has(event)) handlers.set(event, new Set())
      handlers.get(event).add(fn)
      return socket
    }),
    off: vi.fn((event, fn) => {
      if (!handlers.has(event)) return socket
      if (fn) handlers.get(event).delete(fn)
      else handlers.delete(event)
      return socket
    }),
    emit: vi.fn(),
    // test helper: simulate a (re)connect
    connect() {
      socket.connected = true
      socket.receive('connect')
    },
    // test helper: simulate a server -> client event
    receive(event, ...args) {
      ;[...(handlers.get(event) || [])].forEach((fn) => fn(...args))
    },
    listenerCount(event) {
      return handlers.get(event)?.size || 0
    },
  }
  return socket
}
