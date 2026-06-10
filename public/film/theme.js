const storageKey = "arcade_theme";
const darkThemeColor = "#111111";
const pinkThemeColor = "#f7e9ef";

function getStoredTheme() {
  try {
    return window.localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

function storeTheme(theme) {
  try {
    window.localStorage.setItem(storageKey, theme);
  } catch {
    // The visual toggle still works if localStorage is unavailable.
  }
}

function applyTheme(theme) {
  const activeTheme = theme === "pink" ? "pink" : "dark";
  document.documentElement.dataset.theme = activeTheme;

  const meta = document.querySelector('meta[name="theme-color"]');

  if (meta) {
    meta.setAttribute("content", activeTheme === "pink" ? pinkThemeColor : darkThemeColor);
  }

  document.querySelectorAll("[data-theme-toggle]").forEach((button) => {
    button.textContent = activeTheme === "dark" ? "\u{1F338}" : "\u{1F319}";
    button.title = activeTheme === "dark" ? "Back to pink mode" : "Dark mode";
  });
}

function wireThemeControls() {
  document.querySelectorAll("[data-theme-toggle]").forEach((button) => {
    button.addEventListener("click", () => {
      const nextTheme = document.documentElement.dataset.theme === "dark" ? "pink" : "dark";
      applyTheme(nextTheme);
      storeTheme(nextTheme);
    });
  });
}

applyTheme(getStoredTheme() || "pink");
wireThemeControls();
