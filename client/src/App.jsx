import React, { useState } from 'react';
import { io } from 'socket.io-client';
import StorytellerView from './StorytellerView';
import PlayerView from './PlayerView';
import { getSession, clearSession } from './session';

// Connect to the backend Node server
const socket = io();

export default function App() {
  // 'home', 'storyteller', 'player' — resume the saved session's view if any
  const [view, setView] = useState(() => getSession()?.role || 'home');

  // Back to the home screen. Leaves (and forgets) any room we are still in.
  const goBack = () => {
    if (getSession()) {
      socket.emit('leave_room', {});
      clearSession();
    }
    setView('home');
  };

  if (view === 'storyteller') {
    return <StorytellerView socket={socket} goBack={goBack} />;
  }

  if (view === 'player') {
    return <PlayerView socket={socket} goBack={goBack} />;
  }

  return (
    <div className="flex flex-col items-center justify-center min-h-screen p-4 bg-gray-900 text-white">
      <h1 className="text-4xl font-bold mb-8 text-red-600 tracking-widest text-center">
        BLOOD ON THE CLOCKTOWER
      </h1>
      <div className="flex flex-col gap-4 w-full max-w-xs">
        <button 
          onClick={() => setView('player')}
          className="bg-gray-800 border-2 border-gray-600 hover:bg-gray-700 py-3 rounded-lg text-xl"
        >
          Join Game
        </button>
        <button 
          onClick={() => setView('storyteller')}
          className="bg-red-900 border-2 border-red-700 hover:bg-red-800 py-3 rounded-lg text-xl"
        >
          Host (Storyteller)
        </button>
      </div>
    </div>
  );
}
