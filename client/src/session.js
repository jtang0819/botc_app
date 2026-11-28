const KEY = 'botc_session';

export function getSession() {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (
      s &&
      (s.role === 'storyteller' || s.role === 'player') &&
      typeof s.roomCode === 'string' &&
      typeof s.token === 'string'
    ) {
      return { role: s.role, roomCode: s.roomCode, token: s.token };
    }
  } catch {
    // storage unavailable or corrupt JSON
  }
  return null;
}

export function saveSession({ role, roomCode, token }) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ role, roomCode, token }));
  } catch {
    // ignore
  }
}

export function clearSession() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}
