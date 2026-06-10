import React from "react";

/** Euchre-style CSS card (same design as the /euchre client). */
const SYM = { Spades: "♠", Hearts: "♥", Diamonds: "♦", Clubs: "♣" };
const RED = { Hearts: true, Diamonds: true };

export default function Card({ card, back, size, className = "", style }) {
  const sz = size ? " " + size : "";
  if (back || !card) {
    return <div className={("ecard back" + sz + " " + className).trim()} style={style} />;
  }
  const color = RED[card.suit] ? "red" : "black";
  return (
    <div className={("ecard " + color + sz + " " + className).trim()} style={style}>
      <div className="corner">
        {card.rank}
        <small>{SYM[card.suit]}</small>
      </div>
      <div className="pip">{SYM[card.suit]}</div>
    </div>
  );
}
