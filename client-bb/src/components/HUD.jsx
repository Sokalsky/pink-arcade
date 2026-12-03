import React from "react";

export default function HUD({ me, myId, scores, myBidVal, myTricksVal, isMyTurn, bidding, myBid, setMyBid, submitBid, roundData, bids = {}, playerCount = 0 }) {
  // The last player to bid can't make the bids add up to the number of cards.
  const cards = roundData?.cardsThisRound || 13;
  const placed = Object.values(bids || {});
  const iAmLast = playerCount > 0 && placed.length === playerCount - 1;
  const bidSum = placed.reduce((a, b) => a + (Number(b) || 0), 0);
  const forbidden = iAmLast && cards - bidSum >= 0 ? cards - bidSum : null;
  const current = parseInt(myBid) || 0;
  const isForbidden = forbidden !== null && current === forbidden;

  return (
    <div className={`hud ${isMyTurn ? "hud-myturn" : ""}`}>
      <div className="hud-who">
        <div className="hud-av">{me?.name?.charAt(0).toUpperCase() || "?"}</div>
        <span className="hud-name">{me?.name || "You"}</span>
      </div>
      <div className="hud-nums">
        <div className="hud-n">
          <span className="hn-label">Score</span>
          <span className="hn-val">{scores[myId] || 0}</span>
        </div>
        <div className="hud-sep" />
        <div className="hud-n">
          <span className="hn-label">Bid</span>
          <span className="hn-val">{myBidVal !== undefined ? myBidVal : "—"}</span>
        </div>
        <div className="hud-sep" />
        <div className="hud-n">
          <span className="hn-label">Tricks</span>
          <span className={`hn-val ${myBidVal !== undefined && myTricksVal === myBidVal ? "val-hit" : ""}`}>{myTricksVal}</span>
        </div>
      </div>
      {bidding && isMyTurn && (
        <div className="bid-ctrl">
          {forbidden !== null && (
            <div className={`bid-hook ${isForbidden ? "bid-hook-hit" : ""}`}>
              {isForbidden
                ? <>Can’t bid <b>{forbidden}</b> — bids would total {cards}</>
                : <>You can’t bid <b>{forbidden}</b></>}
            </div>
          )}
          <button className="bid-btn" onClick={() => setMyBid(String(Math.max(0, current - 1)))}>−</button>
          <span className={`bid-num ${isForbidden ? "bid-num-blocked" : ""}`}>{myBid || "0"}</span>
          <button className="bid-btn" onClick={() => setMyBid(String(Math.min(cards, current + 1)))}>+</button>
          <button className="btn-main bid-submit" onClick={submitBid} disabled={isForbidden}
            title={isForbidden ? `Bids can't add up to ${cards}` : undefined}>Bid</button>
        </div>
      )}
    </div>
  );
}
