import React, { useState } from "react";

/** Site-wide theme toggle: 🌙 in pink mode, 🌸 in dark mode. */
export default function ThemeButton() {
  const [dark, setDark] = useState(
    typeof document !== "undefined" && document.body.classList.contains("theme-dark")
  );
  const toggle = () => {
    const next = document.body.classList.contains("theme-dark") ? "pink" : "dark";
    document.body.classList.toggle("theme-dark", next === "dark");
    try { localStorage.setItem("arcade_theme", next); } catch { /* fine */ }
    setDark(next === "dark");
  };
  return (
    <button className="theme-btn" onClick={toggle} title={dark ? "Back to pink mode" : "Dark mode"}>
      {dark ? "🌸" : "🌙"}
    </button>
  );
}
