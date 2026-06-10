const els = {
  databaseStatus: document.querySelector("#databaseStatus"),
  importForm: document.querySelector("#importForm"),
  movieText: document.querySelector("#movieText"),
  importToken: document.querySelector("#importToken"),
  importFeedback: document.querySelector("#importFeedback"),
  buildCluesButton: document.querySelector("#buildCluesButton"),
  clueFeedback: document.querySelector("#clueFeedback"),
  generatePuzzleBankButton: document.querySelector("#generatePuzzleBankButton"),
  libraryTitle: document.querySelector("#libraryTitle"),
  movieTable: document.querySelector("#movieTable"),
  puzzleFeedback: document.querySelector("#puzzleFeedback"),
  puzzleList: document.querySelector("#puzzleList"),
  puzzleBankTitle: document.querySelector("#puzzleBankTitle"),
  refreshButton: document.querySelector("#refreshButton")
};

async function boot() {
  els.importForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    await uploadMovies();
  });

  els.refreshButton.addEventListener("click", loadMovies);
  els.buildCluesButton.addEventListener("click", buildClues);
  els.generatePuzzleBankButton.addEventListener("click", generatePuzzleBank);
  await checkHealth();
  await loadMovies();
  await loadPuzzles();
}

async function checkHealth() {
  const response = await fetch("/api/film/health", { cache: "no-cache" });
  const data = await response.json();
  els.databaseStatus.textContent = data.databaseConfigured ? "Connected" : "No DB";
}

async function loadMovies() {
  const response = await fetch("/api/film/movies", { cache: "no-cache" });
  const data = await response.json();

  if (!response.ok) {
    setFeedback(data.error || "Could not load movies.", "is-error");
    return;
  }

  renderMovies(data.movies || []);
}

async function uploadMovies() {
  setFeedback("Uploading...");
  const response = await fetch("/api/film/movies/import", {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({
      text: els.movieText.value
    })
  });
  const data = await response.json();

  if (!response.ok) {
    setFeedback(data.error || "Upload failed.", "is-error");
    return;
  }

  els.movieText.value = "";
  setFeedback(`Imported ${data.importedCount} movies.`, "is-success");
  await loadMovies();
}

async function buildClues() {
  els.buildCluesButton.disabled = true;
  setClueFeedback("Building clues...");

  try {
    const response = await fetch("/api/film/clues/enrich-movie-metadata", {
      method: "POST",
      headers: getHeaders(),
      body: JSON.stringify({
        limit: 60,
        targetClueCount: 18
      })
    });
    const data = await response.json();

    if (!response.ok) {
      setClueFeedback(data.error || "Could not build clues.", "is-error");
      return;
    }

    setClueFeedback(`Added ${data.importedCount} clues for ${data.enrichedMovieCount} movies.`, "is-success");
  } catch (error) {
    setClueFeedback(error.message, "is-error");
  } finally {
    els.buildCluesButton.disabled = false;
  }
}

async function generatePuzzleBank() {
  els.generatePuzzleBankButton.disabled = true;
  setPuzzleFeedback("Generating puzzles...");

  try {
    const response = await fetch("/api/film/puzzles/generate-bank", {
      method: "POST",
      headers: getHeaders(),
      body: JSON.stringify({
        count: 150,
        replaceExisting: true
      })
    });
    const data = await response.json();

    if (!response.ok) {
      setPuzzleFeedback(data.error || "Could not generate puzzles.", "is-error");
      return;
    }

    setPuzzleFeedback(`Generated ${data.generatedCount}/${data.requestedCount} puzzles from ${data.candidateCount} candidates.`, "is-success");
    await loadPuzzles();
  } catch (error) {
    setPuzzleFeedback(error.message, "is-error");
  } finally {
    els.generatePuzzleBankButton.disabled = false;
  }
}

async function loadPuzzles() {
  const response = await fetch("/api/film/puzzles", { cache: "no-cache" });
  const data = await response.json();

  if (!response.ok) {
    setPuzzleFeedback(data.error || "Could not load puzzles.", "is-error");
    return;
  }

  renderPuzzles(data.puzzles || []);
}

function getHeaders() {
  const headers = {
    "content-type": "application/json"
  };
  const arcadeToken = window.localStorage.getItem("arcade_token");

  if (arcadeToken) {
    headers.authorization = "Bearer " + arcadeToken;
  }

  const token = els.importToken.value.trim();

  if (token) {
    headers["x-import-token"] = token;
  }

  return headers;
}

function renderMovies(movies) {
  els.libraryTitle.textContent = `${movies.length} ${movies.length === 1 ? "movie" : "movies"}`;
  els.movieTable.innerHTML = "";

  if (!movies.length) {
    const empty = document.createElement("p");
    empty.className = "guess-feedback";
    empty.textContent = "No movies stored yet.";
    els.movieTable.append(empty);
    return;
  }

  for (const movie of movies) {
    const row = document.createElement("article");
    row.className = "movie-row";

    const title = document.createElement("span");
    title.className = "movie-title";
    title.textContent = movie.year ? `${movie.title} (${movie.year})` : movie.title;

    const meta = document.createElement("span");
    meta.className = "movie-meta";
    meta.textContent = getMovieMeta(movie);

    row.append(title, meta);
    els.movieTable.append(row);
  }
}

function renderPuzzles(puzzles) {
  const generatedPuzzles = puzzles.filter((puzzle) => String(puzzle.id || "").startsWith("bank-"));
  els.puzzleBankTitle.textContent = `${generatedPuzzles.length} ${generatedPuzzles.length === 1 ? "puzzle" : "puzzles"}`;
  els.puzzleList.innerHTML = "";

  if (!generatedPuzzles.length) {
    const empty = document.createElement("p");
    empty.className = "guess-feedback";
    empty.textContent = "No generated puzzles stored yet.";
    els.puzzleList.append(empty);
    return;
  }

  for (const puzzle of generatedPuzzles) {
    const row = document.createElement("a");
    row.className = "movie-row puzzle-row";
    row.href = `/?puzzle=${encodeURIComponent(puzzle.id)}`;

    const title = document.createElement("span");
    title.className = "movie-title";
    title.textContent = puzzle.title;

    const meta = document.createElement("span");
    meta.className = "movie-meta";
    meta.textContent = `${puzzle.difficulty || "Unrated"} - ${(puzzle.rows || []).length + 1} hidden answers - Play`;

    row.setAttribute("aria-label", `Play ${puzzle.title}`);

    row.append(title, meta);
    els.puzzleList.append(row);
  }
}

function getMovieMeta(movie) {
  const watchedBy = Array.isArray(movie.watchedBy) ? movie.watchedBy.filter(Boolean) : [];

  if (watchedBy.length) {
    return watchedBy.join(", ");
  }

  return movie.watched ? "Watched" : "Unwatched";
}

function setFeedback(message, className = "") {
  els.importFeedback.textContent = message;
  els.importFeedback.className = `guess-feedback ${className}`.trim();
}

function setClueFeedback(message, className = "") {
  els.clueFeedback.textContent = message;
  els.clueFeedback.className = `guess-feedback ${className}`.trim();
}

function setPuzzleFeedback(message, className = "") {
  els.puzzleFeedback.textContent = message;
  els.puzzleFeedback.className = `guess-feedback ${className}`.trim();
}

boot().catch((error) => {
  setFeedback(error.message, "is-error");
});
