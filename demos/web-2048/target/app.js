(() => {
  const GRID_SIZE = 4;
  const BEST_KEY = "bestScore";
  const STATE_KEY = "gameState";

  const VECTORS = [
    { x: 0, y: -1 }, // 0: up
    { x: 1, y: 0 },  // 1: right
    { x: 0, y: 1 },  // 2: down
    { x: -1, y: 0 }  // 3: left
  ];

  const KEY_TO_DIR = {
    ArrowUp: 0, KeyW: 0, KeyK: 0,
    ArrowRight: 1, KeyD: 1, KeyL: 1,
    ArrowDown: 2, KeyS: 2, KeyJ: 2,
    ArrowLeft: 3, KeyA: 3, KeyH: 3
  };

  const CODE_TO_DIR = {
    38: 0, 87: 0, 75: 0,
    39: 1, 68: 1, 76: 1,
    40: 2, 83: 2, 74: 2,
    37: 3, 65: 3, 72: 3
  };

  const memoryStore = new Map();
  const storage = (() => {
    try {
      window.localStorage.setItem("__probe_2048", "1");
      window.localStorage.removeItem("__probe_2048");
      return window.localStorage;
    } catch {
      return {
        getItem: (k) => (memoryStore.has(k) ? memoryStore.get(k) : null),
        setItem: (k, v) => { memoryStore.set(k, String(v)); },
        removeItem: (k) => { memoryStore.delete(k); }
      };
    }
  })();

  const dom = {
    tiles: document.querySelector(".tile-container"),
    score: document.querySelector(".score-container"),
    best: document.querySelector(".best-container"),
    message: document.querySelector(".game-message"),
    messageText: document.querySelector(".game-message p"),
    board: document.querySelector(".game-container"),
    restart: document.querySelector(".restart-button"),
    retry: document.querySelector(".retry-button"),
    keepPlaying: document.querySelector(".keep-playing-button")
  };

  let cells = emptyGrid();
  let score = 0;
  let renderedScore = 0;
  let over = false;
  let won = false;
  let keepPlaying = false;

  function emptyGrid() {
    return Array.from({ length: GRID_SIZE }, () => Array(GRID_SIZE).fill(null));
  }

  function inBounds(x, y) {
    return x >= 0 && x < GRID_SIZE && y >= 0 && y < GRID_SIZE;
  }

  function availableCells() {
    const out = [];
    for (let x = 0; x < GRID_SIZE; x++) {
      for (let y = 0; y < GRID_SIZE; y++) {
        if (!cells[x][y]) out.push({ x, y });
      }
    }
    return out;
  }

  function spawnRandomTile() {
    const free = availableCells();
    if (free.length === 0) return;
    const value = Math.random() < 0.9 ? 2 : 4;
    const spot = free[Math.floor(Math.random() * free.length)];
    cells[spot.x][spot.y] = {
      x: spot.x,
      y: spot.y,
      value,
      isNew: true,
      merged: false
    };
  }

  function hasMovesAvailable() {
    if (availableCells().length > 0) return true;
    for (let x = 0; x < GRID_SIZE; x++) {
      for (let y = 0; y < GRID_SIZE; y++) {
        const current = cells[x][y];
        if (!current) continue;
        for (const v of VECTORS) {
          const nx = x + v.x;
          const ny = y + v.y;
          if (inBounds(nx, ny) && cells[nx][ny] && cells[nx][ny].value === current.value) {
            return true;
          }
        }
      }
    }
    return false;
  }

  function serializeState() {
    return {
      grid: {
        size: GRID_SIZE,
        cells: cells.map((col, x) =>
          col.map((t, y) => (t ? { position: { x, y }, value: t.value } : null))
        )
      },
      score,
      over,
      won,
      keepPlaying
    };
  }

  function loadBest() {
    const raw = Number(storage.getItem(BEST_KEY));
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  }

  function persist() {
    if (score > loadBest()) {
      storage.setItem(BEST_KEY, String(score));
    }
    if (over) {
      storage.removeItem(STATE_KEY);
    } else {
      storage.setItem(STATE_KEY, JSON.stringify(serializeState()));
    }
  }

  function cellMetrics() {
    const gap = window.innerWidth <= 520 ? 10 : 15;
    const width = dom.tiles.clientWidth || (window.innerWidth <= 520 ? 270 : 470);
    const size = (width - gap * (GRID_SIZE - 1)) / GRID_SIZE;
    return { step: size + gap, size };
  }

  function render() {
    const { step, size } = cellMetrics();
    dom.tiles.textContent = "";

    for (let x = 0; x < GRID_SIZE; x++) {
      for (let y = 0; y < GRID_SIZE; y++) {
        const tile = cells[x][y];
        if (!tile) continue;
        const el = document.createElement("div");
        const posClass = `tile-position-${x + 1}-${y + 1}`;
        const classes = ["tile", `tile-${tile.value}`, posClass];
        if (tile.value > 2048) classes.push("tile-super");
        if (tile.merged) classes.push("tile-merged");
        else if (tile.isNew) classes.push("tile-new");
        el.className = classes.join(" ");
        el.style.width = `${size}px`;
        el.style.height = `${size}px`;
        el.style.transform = `translate(${x * step}px, ${y * step}px)`;

        const inner = document.createElement("div");
        inner.className = "tile-inner";
        inner.textContent = String(tile.value);
        el.appendChild(inner);
        dom.tiles.appendChild(el);
      }
    }

    const delta = score - renderedScore;
    renderedScore = score;
    dom.score.textContent = String(score);
    if (delta > 0) {
      const add = document.createElement("div");
      add.className = "score-addition";
      add.textContent = `+${delta}`;
      dom.score.appendChild(add);
    }
    dom.best.textContent = String(loadBest());

    dom.message.classList.remove("game-won", "game-over");
    if (over) {
      dom.message.classList.add("game-over");
      dom.messageText.textContent = "Game over!";
    } else if (won && !keepPlaying) {
      dom.message.classList.add("game-won");
      dom.messageText.textContent = "You win!";
    } else {
      dom.messageText.textContent = "";
    }
  }

  function setup() {
    let saved = null;
    try {
      const raw = storage.getItem(STATE_KEY);
      saved = raw ? JSON.parse(raw) : null;
    } catch {
      saved = null;
    }

    if (saved && saved.grid && Array.isArray(saved.grid.cells) && saved.grid.size === GRID_SIZE) {
      cells = emptyGrid();
      for (let x = 0; x < GRID_SIZE; x++) {
        for (let y = 0; y < GRID_SIZE; y++) {
          const entry = saved.grid.cells[x]?.[y];
          if (entry && typeof entry.value === "number") {
            cells[x][y] = { x, y, value: entry.value, isNew: false, merged: false };
          }
        }
      }
      score = Number(saved.score) || 0;
      renderedScore = score;
      over = Boolean(saved.over);
      won = Boolean(saved.won);
      keepPlaying = Boolean(saved.keepPlaying);
    } else {
      cells = emptyGrid();
      score = 0;
      renderedScore = 0;
      over = false;
      won = false;
      keepPlaying = false;
      spawnRandomTile();
      spawnRandomTile();
    }

    persist();
    render();
  }

  function restart(event) {
    if (event) event.preventDefault();
    storage.removeItem(STATE_KEY);
    setup();
  }

  function continueAfterWin(event) {
    if (event) event.preventDefault();
    keepPlaying = true;
    persist();
    render();
  }

  function move(direction) {
    if (over || (won && !keepPlaying)) return;
    const vec = VECTORS[direction];
    if (!vec) return;

    for (let x = 0; x < GRID_SIZE; x++) {
      for (let y = 0; y < GRID_SIZE; y++) {
        if (cells[x][y]) {
          cells[x][y].merged = false;
          cells[x][y].isNew = false;
        }
      }
    }

    const xs = [0, 1, 2, 3];
    const ys = [0, 1, 2, 3];
    if (vec.x === 1) xs.reverse();
    if (vec.y === 1) ys.reverse();

    let moved = false;
    for (const x of xs) {
      for (const y of ys) {
        const tile = cells[x][y];
        if (!tile) continue;

        let fx = x;
        let fy = y;
        let nx = x + vec.x;
        let ny = y + vec.y;
        while (inBounds(nx, ny) && !cells[nx][ny]) {
          fx = nx;
          fy = ny;
          nx += vec.x;
          ny += vec.y;
        }

        const target = inBounds(nx, ny) ? cells[nx][ny] : null;
        if (target && target.value === tile.value && !target.merged) {
          const nextValue = tile.value * 2;
          cells[x][y] = null;
          cells[nx][ny] = { x: nx, y: ny, value: nextValue, isNew: false, merged: true };
          score += nextValue;
          if (nextValue === 2048) won = true;
          moved = true;
        } else if (fx !== x || fy !== y) {
          cells[x][y] = null;
          tile.x = fx;
          tile.y = fy;
          cells[fx][fy] = tile;
          moved = true;
        }
      }
    }

    if (moved) {
      spawnRandomTile();
      if (!hasMovesAvailable()) over = true;
      persist();
      render();
    }
  }

  document.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const dir = KEY_TO_DIR[event.code] ?? CODE_TO_DIR[event.which ?? event.keyCode];
    if (dir !== undefined) {
      event.preventDefault();
      move(dir);
      return;
    }
    if (event.code === "KeyR" || (event.which ?? event.keyCode) === 82) {
      restart(event);
    }
  });

  function bindAction(el, handler) {
    if (!el) return;
    el.addEventListener("click", handler);
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") handler(e);
    });
  }

  bindAction(dom.restart, restart);
  bindAction(dom.retry, restart);
  bindAction(dom.keepPlaying, continueAfterWin);

  let touchStartX = 0;
  let touchStartY = 0;
  dom.board.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1) return;
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
  }, { passive: true });

  dom.board.addEventListener("touchend", (e) => {
    if (e.changedTouches.length !== 1) return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    const dy = e.changedTouches[0].clientY - touchStartY;
    if (Math.max(Math.abs(dx), Math.abs(dy)) > 10) {
      move(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 1 : 3) : (dy > 0 ? 2 : 0));
    }
  }, { passive: true });

  window.addEventListener("resize", render);
  setup();
})();
