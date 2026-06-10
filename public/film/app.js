const state = {
  puzzles: [],
  puzzle: null,
  puzzleIndex: 0,
  movies: [],
  tiles: [],
  tileById: new Map(),
  board: [],
  analysis: null,
  selectedIndex: null,
  draggedIndex: null,
  moves: 0,
  solveLogInFlight: new Set(),
  solved: new Set(),
  linkedGuess: "",
  linkedGuessFeedback: "",
  linkedGuessFeedbackType: "",
  linkedMovieSolved: false,
  revealed: false,
  boardRevealed: false
};

const maxMoves = 15;
const rowColors = ["var(--row-1)", "var(--row-2)", "var(--row-3)", "var(--row-4)"];
const linkedMovieColor = "var(--linked-movie-color)";

const els = {
  puzzleMode: document.querySelector("#puzzleMode"),
  puzzleNumber: document.querySelector("#puzzleNumber"),
  puzzleTitle: document.querySelector("#puzzleTitle"),
  puzzleMeta: document.querySelector("#puzzleMeta"),
  scoreText: document.querySelector("#scoreText"),
  gameBoard: document.querySelector("#gameBoard"),
  boardStatus: document.querySelector("#boardStatus"),
  answerList: document.querySelector("#answerList"),
  linkedGuessForm: document.querySelector("#linkedGuessForm"),
  linkedGuessInput: document.querySelector("#linkedGuessInput"),
  linkedMovieOptions: document.querySelector("#linkedMovieOptions"),
  linkedGuessFeedback: document.querySelector("#linkedGuessFeedback"),
  newGameButton: document.querySelector("#newGameButton"),
  dailyButton: document.querySelector("#dailyButton"),
  revealButton: document.querySelector("#revealButton")
};

async function boot() {
  const [response, movieResponse] = await Promise.all([
    fetch("/api/film/puzzles", { cache: "no-cache" }),
    fetch("/api/film/movies", { cache: "no-cache" }).catch(() => null)
  ]);

  if (!response.ok) {
    throw new Error("Could not load puzzle data.");
  }

  const data = await response.json();
  state.puzzles = data.puzzles;
  state.movies = movieResponse?.ok ? (await movieResponse.json()).movies || [] : [];

  if (!state.puzzles.length) {
    throw new Error("No puzzles are available yet.");
  }

  renderLinkedMovieOptions();
  loadPuzzle(getInitialPuzzleIndex());
  wireEvents();
}

function renderLinkedMovieOptions() {
  const options = new Map();

  for (const movie of state.movies) {
    const title = String(movie.title || "").trim();

    if (!title) {
      continue;
    }

    const key = normalizeTitle(title);
    const label = movie.year ? `${title} (${movie.year})` : title;

    if (!options.has(key)) {
      options.set(key, { title, label });
    }
  }

  for (const puzzle of state.puzzles) {
    for (const title of getPuzzleAnswerTitles(puzzle)) {
      const key = normalizeTitle(title);

      if (key && !options.has(key)) {
        options.set(key, { title, label: title });
      }
    }
  }

  els.linkedMovieOptions.innerHTML = "";

  [...options.values()]
    .sort((first, second) => first.title.localeCompare(second.title))
    .forEach((item) => {
      const option = document.createElement("option");
      option.value = item.title;
      option.label = item.label;
      els.linkedMovieOptions.append(option);
    });
}

function getPuzzleAnswerTitles(puzzle) {
  return [
    ...(puzzle.rows || []).map((row) => row.answer),
    puzzle.spine?.answer
  ].filter(Boolean);
}

function wireEvents() {
  els.newGameButton.addEventListener("click", async () => {
    await loadNextWeightedPuzzle();
  });

  els.dailyButton.addEventListener("click", () => {
    loadPuzzle(getDailyPuzzleIndex(), { updateUrl: true });
  });

  els.revealButton.addEventListener("click", handleRevealClick);
  els.linkedGuessForm.addEventListener("submit", handleLinkedGuessSubmit);

  els.gameBoard.addEventListener("dragstart", handleDragStart);
  els.gameBoard.addEventListener("dragover", handleDragOver);
  els.gameBoard.addEventListener("drop", handleDrop);
  els.gameBoard.addEventListener("dragend", handleDragEnd);
  els.gameBoard.addEventListener("click", handleTileClick);
}

function loadPuzzle(index, options = {}) {
  state.puzzleIndex = index;
  state.puzzle = state.puzzles[index];
  state.tiles = buildTiles(state.puzzle);
  state.tileById = new Map(state.tiles.map((tile) => [tile.id, tile]));
  const savedProgress = options.forceShuffle ? null : loadSavedProgress(state.puzzle.id);
  state.board = savedProgress?.board || createShuffledBoard();
  state.moves = savedProgress?.moves || 0;
  state.selectedIndex = null;
  state.draggedIndex = null;
  state.boardRevealed = Boolean(savedProgress?.boardRevealed);
  state.linkedGuess = savedProgress?.linkedGuess || "";
  state.linkedGuessFeedback = "";
  state.linkedGuessFeedbackType = "";
  state.linkedMovieSolved = savedProgress?.linkedMovieSolved === true;
  state.revealed = state.boardRevealed;
  if (options.updateUrl) {
    updatePuzzleUrl(state.puzzle.id);
  }
  renderPuzzleChrome();
  refreshGame();
}

function getInitialPuzzleIndex() {
  const requestedPuzzleId = new URLSearchParams(window.location.search).get("puzzle");

  if (requestedPuzzleId) {
    const requestedIndex = state.puzzles.findIndex((puzzle) => puzzle.id === requestedPuzzleId);

    if (requestedIndex >= 0) {
      return requestedIndex;
    }
  }

  return getDailyPuzzleIndex();
}

function getDailyPuzzleIndex() {
  const today = new Date();
  const start = Date.UTC(today.getFullYear(), 0, 0);
  const current = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const dayOfYear = Math.floor((current - start) / 86400000);
  return dayOfYear % state.puzzles.length;
}

async function loadNextWeightedPuzzle() {
  els.newGameButton.disabled = true;

  try {
    const response = await fetch("/api/film/puzzles/next", {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify({
        currentMovieKeys: getCurrentPuzzleMovieKeys(),
        currentPuzzleId: state.puzzle?.id || ""
      })
    });

    if (!response.ok) {
      let message = "Could not load a new puzzle.";

      try {
        const errorBody = await response.json();
        message = errorBody.error || message;
      } catch {
        // Keep the generic message when the response is not JSON.
      }

      throw new Error(message);
    }

    const result = await response.json();
    const nextIndex = upsertPuzzle(result.puzzle);
    loadPuzzle(nextIndex, { forceShuffle: true, updateUrl: true });
  } catch (error) {
    console.error(error);
    els.boardStatus.textContent = error.message;
  } finally {
    els.newGameButton.disabled = false;
  }
}

function updatePuzzleUrl(puzzleId) {
  const url = new URL(window.location.href);
  url.searchParams.set("puzzle", puzzleId);
  window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
}

function upsertPuzzle(puzzle) {
  const existingIndex = state.puzzles.findIndex((item) => item.id === puzzle.id);

  if (existingIndex >= 0) {
    state.puzzles[existingIndex] = puzzle;
    return existingIndex;
  }

  state.puzzles.push(puzzle);
  return state.puzzles.length - 1;
}

function getCurrentPuzzleMovieKeys() {
  if (!state.puzzle) {
    return [];
  }

  return [
    ...(state.puzzle.rows || []).map((row) => row.answer),
    state.puzzle.spine?.answer
  ].filter(Boolean);
}

function renderPuzzleChrome() {
  const puzzle = state.puzzle;
  els.puzzleMode.textContent = puzzle.mode || "Original";
  els.puzzleNumber.textContent = `#${String(puzzle.number).padStart(3, "0")}`;
  els.puzzleTitle.textContent = puzzle.title;
  els.puzzleMeta.textContent = `${puzzle.difficulty} - ${puzzle.theme}`;
}

function buildTiles(puzzle) {
  const hasExplicitLinkTiles = puzzle.rows.some((row) => row.tiles.some(isExplicitLinkTile));

  return puzzle.rows.flatMap((row, rowIndex) => row.tiles.map((tile, columnIndex) => ({
    id: `${row.id}-tile-${columnIndex}`,
    groupId: row.id,
    groupIndex: rowIndex,
    isLinkTile: hasExplicitLinkTiles
      ? isExplicitLinkTile(tile)
      : isFallbackLinkColumn(puzzle, columnIndex),
    originalColumn: columnIndex,
    row,
    tile
  })));
}

function isExplicitLinkTile(tile) {
  return tile?.isLinkTile === true || tile?.is_link_tile === true || tile?.linkTile === true || tile?.link_tile === true;
}

function isFallbackLinkColumn(puzzle, columnIndex) {
  if (String(puzzle.id || "").startsWith("bank-") || String(puzzle.id || "").startsWith("generated-")) {
    return columnIndex === 0;
  }

  return columnIndex === puzzle.spineColumn;
}

function createShuffledBoard() {
  const ids = state.tiles.map((tile) => tile.id);
  let shuffled = ids;

  for (let attempt = 0; attempt < 80; attempt += 1) {
    shuffled = shuffle(ids);

    if (!hasInitialGiveaway(shuffled)) {
      return shuffled;
    }
  }

  return shuffled;
}

function shuffle(items) {
  const shuffled = [...items];

  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }

  return shuffled;
}

function hasInitialGiveaway(board) {
  const analysis = analyzeBoard(board);
  return analysis.rowStates.some((row) => row.isSolved || row.nearTileIds.size >= 3);
}

function createSolvedBoard() {
  return state.tiles
    .slice()
    .sort((a, b) => a.groupIndex - b.groupIndex || a.originalColumn - b.originalColumn)
    .map((tile) => tile.id);
}

function refreshGame() {
  state.analysis = analyzeBoard();
  state.solved = state.analysis.solvedIds;
  renderBoard();
  renderAnswers();
  renderBoardStatus();
  renderLinkedGuessForm();
  updateRevealButton();
  saveProgress(state.puzzle.id);
  maybeLogSolve();
}

function analyzeBoard(board = state.board) {
  const rowStates = [];
  const solvedIds = new Set();

  for (let rowIndex = 0; rowIndex < 4; rowIndex += 1) {
    const tileIds = board.slice(rowIndex * 4, rowIndex * 4 + 4);
    const groups = new Map();

    for (const tileId of tileIds) {
      const tile = state.tileById.get(tileId);

      if (!tile) {
        continue;
      }

      const group = groups.get(tile.groupId) || [];
      group.push(tileId);
      groups.set(tile.groupId, group);
    }

    const solvedGroupId = [...groups.entries()].find(([, ids]) => ids.length === 4)?.[0] || null;
    const nearTileIds = new Set();

    if (solvedGroupId) {
      solvedIds.add(solvedGroupId);
    } else {
      const nearGroup = [...groups.values()].find((ids) => ids.length === 3);

      if (nearGroup) {
        nearGroup.forEach((tileId) => nearTileIds.add(tileId));
      }
    }

    rowStates.push({
      isSolved: Boolean(solvedGroupId),
      nearTileIds,
      solvedGroupId,
      tileIds
    });
  }

  const rowsSolved = state.puzzle.rows.every((row) => solvedIds.has(row.id));
  const linkedMovieSolved = rowsSolved && state.linkedMovieSolved === true;

  if (linkedMovieSolved) {
    solvedIds.add(state.puzzle.spine.id);
  }

  return {
    rowStates,
    solvedIds,
    rowsSolved,
    linkedMovieSolved
  };
}

function renderBoard() {
  els.gameBoard.innerHTML = "";
  els.gameBoard.classList.toggle("has-linked-board-answer", canShowLinkedMovieOnBoard());

  state.board.forEach((tileId, index) => {
    const tile = state.tileById.get(tileId);
    const rowIndex = Math.floor(index / 4);
    const rowState = state.analysis.rowStates[rowIndex];
    const isRowSolved = rowState.solvedGroupId === tile.groupId;
    const isNearMatch = rowState.nearTileIds.has(tile.id);
    const canMoveTile = canMove();
    const imageUrl = getTileImageUrl(tile.tile);
    const card = document.createElement("button");
    card.className = [
      "clue-card",
      imageUrl ? "has-image" : "",
      tile.isLinkTile && canShowLinkedMovieOnBoard() ? "is-link-tile" : "",
      isRowSolved ? "is-row-solved" : "",
      isNearMatch ? "is-near-match" : "",
      state.selectedIndex === index ? "is-selected" : ""
    ].filter(Boolean).join(" ");
    card.type = "button";
    card.draggable = canMoveTile;
    card.dataset.index = String(index);
    card.style.setProperty("--row-color", rowColors[tile.groupIndex]);
    card.setAttribute("aria-label", `Clue ${index + 1}`);
    card.setAttribute("aria-pressed", state.selectedIndex === index ? "true" : "false");

    if (imageUrl) {
      const image = document.createElement("img");
      image.className = "clue-image";
      image.src = imageUrl;
      image.alt = "";
      image.loading = "lazy";
      image.decoding = "async";
      image.addEventListener("error", () => {
        image.remove();
        card.classList.remove("has-image");
      });
      card.append(image);
    }

    const tileText = getTileText(tile.tile);
    const text = document.createElement("span");
    text.className = "clue-text";
    text.classList.add(...getClueTextFitClasses(tileText));

    if (imageUrl) {
      text.append(...formatHeadshotName(tileText));
    } else {
      text.textContent = tileText;
    }

    card.append(text);

    els.gameBoard.append(card);
    fitClueText(text);
  });

  if (canShowLinkedMovieOnBoard()) {
    const linkedAnswer = document.createElement("div");
    linkedAnswer.className = "linked-board-answer";
    linkedAnswer.textContent = `Linked Movie: ${state.puzzle.spine.answer}`;
    els.gameBoard.append(linkedAnswer);
  }
}

function renderAnswers() {
  const targets = getTargets();
  const solvedCount = targets.filter((target) => isSolved(target.id)).length;
  const movesLeft = Math.max(0, maxMoves - state.moves);
  els.scoreText.textContent = `${solvedCount}/5 solved - ${movesLeft}/${maxMoves} moves left`;
  els.answerList.innerHTML = "";

  targets.forEach((target, index) => {
    const solved = isSolved(target.id);
    const slot = document.createElement("section");
    slot.className = `answer-slot ${solved ? "is-solved" : ""}`;
    slot.style.setProperty("--slot-color", index < 4 ? rowColors[index] : linkedMovieColor);

    const label = document.createElement("span");
    label.className = "slot-label";
    label.textContent = target.label;

    const title = document.createElement("span");
    const showAnswer = state.revealed || solved;
    title.className = `slot-title ${showAnswer ? "" : "is-hidden"}`;
    title.textContent = showAnswer ? target.answer : "Movie title";

    slot.append(label, title);
    els.answerList.append(slot);
  });
}

function renderBoardStatus() {
  const solvedCount = state.solved.size;
  const movesLeft = Math.max(0, maxMoves - state.moves);
  const nearRows = state.analysis.rowStates.filter((row) => row.nearTileIds.size === 3).length;
  const rowsSolved = state.analysis.rowsSolved;

  if (state.boardRevealed) {
    els.boardStatus.textContent = "Answer key revealed. The board is in the correct order.";
  } else if (solvedCount === 5) {
    els.boardStatus.textContent = `Grid solved in ${state.moves} move${state.moves === 1 ? "" : "s"}.`;
  } else if (rowsSolved) {
    els.boardStatus.textContent = "Rows solved. Enter the linked movie.";
  } else if (movesLeft === 0) {
    els.boardStatus.textContent = "Out of moves. Reveal the board or start a new game.";
  } else if (nearRows) {
    els.boardStatus.textContent = `Yellow clues belong together. ${movesLeft} move${movesLeft === 1 ? "" : "s"} left.`;
  } else {
    els.boardStatus.textContent = `Drag clues into matching rows. ${movesLeft} move${movesLeft === 1 ? "" : "s"} left.`;
  }
}

function renderLinkedGuessForm() {
  const rowsSolved = state.analysis.rowsSolved;
  const shouldShow = rowsSolved && !state.linkedMovieSolved && !state.boardRevealed && !state.revealed;

  els.linkedGuessForm.hidden = !shouldShow;
  els.linkedGuessInput.disabled = !shouldShow;

  if (!shouldShow) {
    return;
  }

  els.linkedGuessInput.value = state.linkedGuess;
  els.linkedGuessFeedback.textContent = state.linkedGuessFeedback;
  els.linkedGuessFeedback.className = [
    "guess-feedback",
    state.linkedGuessFeedbackType ? `is-${state.linkedGuessFeedbackType}` : ""
  ].filter(Boolean).join(" ");
}

function handleRevealClick() {
  if (canRevealSolvedBoard()) {
    revealSolvedBoard();
    return;
  }

  state.revealed = !state.revealed;
  renderBoard();
  renderAnswers();
  updateRevealButton();
  renderLinkedGuessForm();
}

function handleLinkedGuessSubmit(event) {
  event.preventDefault();

  if (!state.analysis.rowsSolved) {
    setLinkedGuessFeedback("Solve all four rows first.", "error");
    return;
  }

  const guess = els.linkedGuessInput.value;
  state.linkedGuess = guess;

  if (!doesMovieTitleMatch(guess, state.puzzle.spine.answer)) {
    setLinkedGuessFeedback("Not it.", "error");
    renderLinkedGuessForm();
    saveProgress(state.puzzle.id);
    return;
  }

  state.linkedMovieSolved = true;
  state.linkedGuess = state.puzzle.spine.answer;
  setLinkedGuessFeedback("Linked movie solved.", "success");
  refreshGame();
}

function setLinkedGuessFeedback(message, type = "") {
  state.linkedGuessFeedback = message;
  state.linkedGuessFeedbackType = type;
}

function canRevealSolvedBoard() {
  return !state.boardRevealed && state.solved.size < 5 && state.moves >= maxMoves;
}

function revealSolvedBoard() {
  state.board = createSolvedBoard();
  state.boardRevealed = true;
  state.revealed = true;
  state.selectedIndex = null;
  state.draggedIndex = null;
  refreshGame();
}

function updateRevealButton() {
  if (canRevealSolvedBoard()) {
    els.revealButton.textContent = "Reveal Board";
    return;
  }

  els.revealButton.textContent = state.revealed ? "Hide" : "Reveal";
}

function canShowLinkedMovieOnBoard() {
  return state.boardRevealed || state.revealed || state.linkedMovieSolved === true;
}

function handleDragStart(event) {
  const card = event.target.closest(".clue-card");

  if (!card) {
    return;
  }

  if (!canMove()) {
    event.preventDefault();
    return;
  }

  state.draggedIndex = Number(card.dataset.index);
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", card.dataset.index);
  card.classList.add("is-dragging");
}

function handleDragOver(event) {
  if (event.target.closest(".clue-card")) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  }
}

function handleDrop(event) {
  const card = event.target.closest(".clue-card");

  if (!card) {
    return;
  }

  if (!canMove()) {
    return;
  }

  event.preventDefault();
  const fromIndex = state.draggedIndex ?? Number(event.dataTransfer.getData("text/plain"));
  const toIndex = Number(card.dataset.index);
  swapTiles(fromIndex, toIndex);
}

function handleDragEnd() {
  state.draggedIndex = null;
  renderBoard();
}

function handleTileClick(event) {
  const card = event.target.closest(".clue-card");

  if (!card) {
    return;
  }

  if (!canMove()) {
    state.selectedIndex = null;
    renderBoard();
    renderBoardStatus();
    return;
  }

  const index = Number(card.dataset.index);

  if (state.selectedIndex === null) {
    state.selectedIndex = index;
    renderBoard();
    return;
  }

  if (state.selectedIndex === index) {
    state.selectedIndex = null;
    renderBoard();
    return;
  }

  swapTiles(state.selectedIndex, index);
}

function swapTiles(fromIndex, toIndex) {
  if (!canMove()) {
    state.selectedIndex = null;
    renderBoard();
    renderBoardStatus();
    return;
  }

  if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex) || fromIndex === toIndex) {
    state.selectedIndex = null;
    renderBoard();
    return;
  }

  [state.board[fromIndex], state.board[toIndex]] = [state.board[toIndex], state.board[fromIndex]];
  state.moves += 1;
  state.selectedIndex = null;
  state.draggedIndex = null;
  refreshGame();
}

function canMove() {
  return !state.analysis?.rowsSolved && state.solved.size < 5 && state.moves < maxMoves;
}

function maybeLogSolve() {
  if (!state.puzzle || state.boardRevealed || state.solved.size !== 5) {
    return;
  }

  const puzzleId = state.puzzle.id;

  if (state.solveLogInFlight.has(puzzleId) || hasLoggedSolve(puzzleId)) {
    return;
  }

  state.solveLogInFlight.add(puzzleId);
  fetch("/api/film/puzzles/solve", {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      board: state.board,
      moves: state.moves,
      movieKeys: getCurrentPuzzleMovieKeys(),
      puzzle: state.puzzle,
      puzzleId
    })
  })
    .then((response) => {
      if (!response.ok) {
        throw new Error("Could not log solve.");
      }

      markSolveLogged(puzzleId);
    })
    .catch((error) => {
      console.error(error);
      state.solveLogInFlight.delete(puzzleId);
    });
}

function getTargets() {
  return [
    ...state.puzzle.rows.map((row, index) => ({
      id: row.id,
      label: `Movie #${index + 1}`,
      answer: row.answer
    })),
    {
      id: state.puzzle.spine.id,
      label: "Linked Movie",
      answer: state.puzzle.spine.answer
    }
  ];
}

function isSolved(id) {
  return state.solved.has(id);
}

function doesMovieTitleMatch(guess, answer) {
  const guessVariants = getTitleVariants(guess);
  const answerVariants = getTitleVariants(answer);

  return [...guessVariants].some((variant) => answerVariants.has(variant));
}

function getTitleVariants(value) {
  const normalized = normalizeTitle(value);
  const withoutArticles = normalized.replace(/\b(the|a|an)\b/g, " ").replace(/\s+/g, " ").trim();

  return new Set([normalized, withoutArticles].filter(Boolean));
}

function normalizeTitle(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .toLowerCase()
    .replace(/\bpart\s+one\b/g, "part 1")
    .replace(/\bpart\s+two\b/g, "part 2")
    .replace(/\bpart\s+three\b/g, "part 3")
    .replace(/\bchapter\s+one\b/g, "chapter 1")
    .replace(/\bchapter\s+two\b/g, "chapter 2")
    .replace(/\bchapter\s+three\b/g, "chapter 3")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getTileText(tile) {
  const hints = Array.isArray(tile.hints) && tile.hints.length ? tile.hints : [tile.text];
  return hints[0];
}

function getClueTextFitClasses(value) {
  const words = String(value || "").trim().split(/\s+/).filter(Boolean);
  const longestWord = words.reduce((longest, word) => Math.max(longest, word.length), 0);
  const totalLength = words.join("").length;
  const classes = [];

  if (longestWord >= 14 || totalLength >= 24) {
    classes.push("is-tight");
  }

  if (longestWord >= 18 || totalLength >= 30) {
    classes.push("is-extra-tight");
  }

  return classes;
}

function fitClueText(element) {
  const maxFontSize = Number.parseFloat(window.getComputedStyle(element).fontSize) || 15;
  let fontSize = maxFontSize;

  element.style.fontSize = `${fontSize}px`;

  while (fontSize > 8 && element.scrollWidth > element.clientWidth) {
    fontSize -= 0.5;
    element.style.fontSize = `${fontSize}px`;
  }
}

function formatHeadshotName(name) {
  const parts = String(name || "").trim().split(/\s+/);

  if (parts.length < 2) {
    return [document.createTextNode(name)];
  }

  const firstName = document.createElement("span");
  firstName.textContent = parts[0];

  const lastName = document.createElement("span");
  lastName.textContent = parts.slice(1).join(" ");

  return [firstName, lastName];
}

function getTileImageUrl(tile) {
  if (!isHeadshotTile(tile)) {
    return "";
  }

  return String(tile.imageUrl || tile.image_url || "").trim();
}

function isHeadshotTile(tile) {
  const clueType = String(tile.type || tile.clueType || tile.clue_type || tile.category || "")
    .trim()
    .toLowerCase();
  return clueType === "actor";
}

function progressStorageKey(puzzleId) {
  return `ms-wheelers-movie-grid:${puzzleId}:board`;
}

function solveLogStorageKey(puzzleId) {
  return `ms-wheelers-movie-grid:${puzzleId}:solve-logged`;
}

function hasLoggedSolve(puzzleId) {
  try {
    return window.localStorage.getItem(solveLogStorageKey(puzzleId)) === "1";
  } catch {
    return false;
  }
}

function markSolveLogged(puzzleId) {
  try {
    window.localStorage.setItem(solveLogStorageKey(puzzleId), "1");
  } catch {
    // The database write already happened; this only prevents duplicate browser logs.
  }
}

function loadSavedProgress(puzzleId) {
  try {
    const saved = window.localStorage.getItem(progressStorageKey(puzzleId));
    const parsed = saved ? JSON.parse(saved) : null;
    const validIds = new Set(state.tiles.map((tile) => tile.id));
    const board = parsed?.board;

    if (
      Array.isArray(board) &&
      board.length === state.tiles.length &&
      board.every((tileId) => validIds.has(tileId)) &&
      new Set(board).size === state.tiles.length
    ) {
      return {
        board,
        moves: clampMoves(parsed?.moves),
        boardRevealed: parsed?.boardRevealed === true,
        linkedGuess: typeof parsed?.linkedGuess === "string" ? parsed.linkedGuess : "",
        linkedMovieSolved: parsed?.linkedMovieSolved === true
      };
    }
  } catch {
    return null;
  }

  return null;
}

function saveProgress(puzzleId) {
  try {
    window.localStorage.setItem(progressStorageKey(puzzleId), JSON.stringify({
      board: state.board,
      moves: state.moves,
      boardRevealed: state.boardRevealed,
      linkedGuess: state.linkedGuess,
      linkedMovieSolved: state.linkedMovieSolved
    }));
  } catch {
    // Progress persistence is optional.
  }
}

function clampMoves(value) {
  const moves = Number(value);
  return Number.isInteger(moves) ? Math.min(maxMoves, Math.max(0, moves)) : 0;
}

boot().catch((error) => {
  els.gameBoard.innerHTML = `<p class="guess-feedback is-error">${error.message}</p>`;
});
