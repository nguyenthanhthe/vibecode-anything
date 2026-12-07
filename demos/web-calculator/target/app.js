(() => {
  const THEME_KEY = "theme";
  const HISTORY_KEY = "calcHistory";
  const MAX_HISTORY = 50;

  const screen = document.getElementById("answer");
  const buttons = document.querySelectorAll(".calc-btn");
  const themeToggle = document.getElementById("theme-toggle");
  const historyBtn = document.getElementById("history-btn");
  const historyPanel = document.getElementById("history-panel");
  const historyList = document.getElementById("history-list");
  const closeHistory = document.getElementById("close-history");
  const clearHistory = document.getElementById("clear-history");

  function setTheme(mode) {
    const isDark = mode === "dark";
    document.documentElement.classList.toggle("dark", isDark);
    themeToggle.setAttribute("aria-pressed", String(isDark));
    try { localStorage.setItem(THEME_KEY, isDark ? "dark" : "light"); } catch { /* ignore */ }
  }

  function loadHistory() {
    try {
      const parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function pushHistory(expr, res) {
    const items = loadHistory();
    items.push({ expr, res });
    while (items.length > MAX_HISTORY) items.shift();
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(items)); } catch { /* ignore */ }
  }

  function renderHistory() {
    const items = loadHistory().slice().reverse();
    historyList.textContent = "";
    if (items.length === 0) {
      const empty = document.createElement("p");
      empty.className = "history-empty";
      empty.textContent = "No history yet";
      historyList.appendChild(empty);
      return;
    }
    for (const item of items) {
      const row = document.createElement("div");
      row.className = "history-row";
      const exprEl = document.createElement("span");
      exprEl.textContent = String(item.expr);
      const resEl = document.createElement("span");
      resEl.className = Number(item.res) < 0 ? "history-res-neg" : "history-res-pos";
      resEl.textContent = String(item.res);
      row.append(exprEl, resEl);
      historyList.appendChild(row);
    }
  }

  function openPanel() {
    renderHistory();
    historyPanel.classList.remove("translate-y-full", "sm:translate-x-full");
    historyPanel.setAttribute("aria-hidden", "false");
  }

  function closePanel() {
    historyPanel.classList.add("translate-y-full", "sm:translate-x-full");
    historyPanel.setAttribute("aria-hidden", "true");
  }

  function isPanelClosed() {
    return (
      historyPanel.classList.contains("translate-y-full") ||
      historyPanel.classList.contains("sm:translate-x-full")
    );
  }

  // Safe recursive-descent BODMAS parser matching upstream's allowed charset
  // (upstream rejects '%' in its calculate() allowlist regex and returns 'Err').
  function tokenize(source) {
    const tokens = [];
    let i = 0;
    while (i < source.length) {
      const ch = source[i];
      if (/\s/.test(ch)) { i++; continue; }
      if (source.startsWith("sqrt", i)) {
        let j = i + 4;
        while (j < source.length && /\s/.test(source[j])) j++;
        if (source[j] !== "(") return null;
        tokens.push({ type: "sqrt" });
        i = j;
        continue;
      }
      if (source.startsWith("**", i)) {
        tokens.push({ type: "op", value: "^" });
        i += 2;
        continue;
      }
      if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "^") {
        tokens.push({ type: "op", value: ch });
        i++;
        continue;
      }
      if (ch === "(" || ch === ")") {
        tokens.push({ type: ch });
        i++;
        continue;
      }
      if ((ch >= "0" && ch <= "9") || ch === ".") {
        let j = i;
        let seenDot = false;
        let seenDigit = false;
        while (j < source.length) {
          const c = source[j];
          if (c >= "0" && c <= "9") { seenDigit = true; j++; }
          else if (c === "." && !seenDot) { seenDot = true; j++; }
          else break;
        }
        if (!seenDigit) return null;
        tokens.push({ type: "num", value: Number(source.slice(i, j)) });
        i = j;
        continue;
      }
      return null;
    }
    return tokens;
  }

  function evaluateExpression(raw) {
    const tokens = tokenize(String(raw ?? ""));
    if (!tokens || tokens.length === 0) return "Err";
    let pos = 0;
    const peek = () => tokens[pos];
    const consume = () => tokens[pos++];

    function parseAddSub() {
      let left = parseMulDiv();
      while (peek()?.type === "op" && (peek().value === "+" || peek().value === "-")) {
        const op = consume().value;
        const right = parseMulDiv();
        left = op === "+" ? left + right : left - right;
      }
      return left;
    }

    function parseMulDiv() {
      let left = parsePower();
      while (peek()?.type === "op" && (peek().value === "*" || peek().value === "/")) {
        const op = consume().value;
        const right = parsePower();
        left = op === "*" ? left * right : left / right;
      }
      return left;
    }

    function parsePower() {
      const tok = peek();
      if (tok?.type === "op" && (tok.value === "+" || tok.value === "-")) {
        const op = consume().value;
        const base = parsePrimary();
        if (peek()?.type === "op" && peek().value === "^") {
          // Match JS '**' syntax rule: unparenthesized unary base before '**' is invalid -> 'Err'
          throw new Error("Unary operand before exponentiation");
        }
        return op === "-" ? -base : base;
      }
      const base = parsePrimary();
      if (peek()?.type === "op" && peek().value === "^") {
        consume();
        const exp = parsePower();
        return base ** exp;
      }
      return base;
    }

    function parsePrimary() {
      const tok = peek();
      if (!tok) throw new Error("Unexpected end");
      if (tok.type === "num") {
        consume();
        return tok.value;
      }
      if (tok.type === "sqrt") {
        consume();
        if (consume()?.type !== "(") throw new Error("Expected (");
        const inner = parseAddSub();
        if (consume()?.type !== ")") throw new Error("Expected )");
        return Math.sqrt(inner);
      }
      if (tok.type === "(") {
        consume();
        const inner = parseAddSub();
        if (consume()?.type !== ")") throw new Error("Expected )");
        return inner;
      }
      throw new Error("Unexpected token");
    }

    try {
      const value = parseAddSub();
      if (pos !== tokens.length) return "Err";
      if (typeof value !== "number" || Number.isNaN(value) || !Number.isFinite(value)) {
        return "Err";
      }
      return Number.isInteger(value) ? value : parseFloat(value.toFixed(6));
    } catch {
      return "Err";
    }
  }

  function submitEvaluation() {
    const expr = screen.value;
    const res = evaluateExpression(expr);
    if (typeof res === "number" && !Number.isNaN(res)) {
      pushHistory(expr, res);
      screen.value = Number.isInteger(res) ? String(res) : res.toFixed(2);
    } else {
      screen.value = "Err";
    }
  }

  let initialTheme = "light";
  try { initialTheme = localStorage.getItem(THEME_KEY) || "light"; } catch { /* ignore */ }
  setTheme(initialTheme);

  themeToggle.addEventListener("click", () => {
    setTheme(document.documentElement.classList.contains("dark") ? "light" : "dark");
  });

  historyBtn.addEventListener("click", openPanel);
  closeHistory.addEventListener("click", closePanel);
  clearHistory.addEventListener("click", () => {
    try { localStorage.removeItem(HISTORY_KEY); } catch { /* ignore */ }
    renderHistory();
  });

  for (const btn of buttons) {
    btn.addEventListener("click", () => {
      const val = btn.value;
      if (val === "=") submitEvaluation();
      else if (val === "C") screen.value = "";
      else if (val === "⌫") screen.value = screen.value.slice(0, -1);
      else if (val === "sqrt") screen.value += "sqrt(";
      else screen.value += val;
    });
  }

  document.addEventListener("keydown", (event) => {
    if (/[0-9+\-*/%.()]/.test(event.key)) {
      screen.value += event.key;
      return;
    }
    if (event.key === "Enter" || event.key === "=") {
      submitEvaluation();
      event.preventDefault();
      return;
    }
    if (event.key === "Backspace") {
      screen.value = screen.value.slice(0, -1);
      event.preventDefault();
      return;
    }
    if (event.key === "^") {
      screen.value += "^";
      event.preventDefault();
      return;
    }
    const lower = event.key.toLowerCase();
    if (lower === "s") {
      screen.value += "sqrt(";
      event.preventDefault();
    } else if (lower === "d") {
      setTheme(document.documentElement.classList.contains("dark") ? "light" : "dark");
      event.preventDefault();
    } else if (lower === "h") {
      if (isPanelClosed()) openPanel();
      else closePanel();
      event.preventDefault();
    } else if (lower === "c") {
      screen.value = "";
      event.preventDefault();
    }
  });
})();
