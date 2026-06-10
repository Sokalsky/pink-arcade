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

  document.querySelectorAll(".theme-toggle-input").forEach((input) => {
    input.checked = activeTheme === "dark";
  });

  document.querySelectorAll("[data-theme-mode-label]").forEach((label) => {
    label.textContent = activeTheme === "dark" ? "Dark" : "Pink";
  });
}

function wireThemeControls() {
  document.querySelectorAll(".theme-toggle-input").forEach((input) => {
    input.addEventListener("change", () => {
      const nextTheme = input.checked ? "dark" : "pink";
      applyTheme(nextTheme);
      storeTheme(nextTheme);
    });
  });
}

applyTheme(getStoredTheme() || "pink");
wireThemeControls();
