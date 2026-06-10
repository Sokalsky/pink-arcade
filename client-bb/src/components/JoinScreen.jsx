import React from "react";

export default function JoinScreen({ playerName, roomCode, setRoomCode, createRoom, joinRoom, toggleTheme }) {
  const canSubmit = Boolean(roomCode);

  return (
    <div className="app-root">
      <a className="arcade-link" href="/">🌸 Izzy’s Game</a>
      <button className="theme-btn" onClick={toggleTheme} title="Toggle dark mode">◐</button>
      <div className="screen-join">
        <div className="join-ambient">
          <div className="ambient-suit s1">♠</div>
          <div className="ambient-suit s2">♥</div>
          <div className="ambient-suit s3">♦</div>
          <div className="ambient-suit s4">♣</div>
        </div>
        <div className="join-panel">
          <div className="join-brand">
            <div className="brand-icon">♠</div>
            <h1>Bugger Bridge</h1>
            <p>Trick-taking card game</p>
          </div>
          <div className="join-form">
            <div className="field">
              <label>Room Code</label>
              <input
                value={roomCode}
                onChange={(e) => setRoomCode(e.target.value.toUpperCase())}
                placeholder="e.g. GAME1"
                maxLength={8}
                onKeyDown={(e) => e.key === "Enter" && canSubmit && createRoom()}
              />
            </div>
            <div className="join-btns">
              <button className="btn-main" onClick={createRoom} disabled={!canSubmit}>Create Room</button>
              <button className="btn-alt" onClick={joinRoom} disabled={!canSubmit}>Join Room</button>
            </div>
            <p className="playing-as">Playing as <strong>{playerName}</strong></p>
          </div>
        </div>
      </div>
    </div>
  );
}
