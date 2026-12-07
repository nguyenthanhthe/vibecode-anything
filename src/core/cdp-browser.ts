import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  PlaywrightBrowserLike,
  PlaywrightContextLike,
  PlaywrightContextOptions,
  PlaywrightLaunchOptions,
  PlaywrightLike,
  PlaywrightPageLike,
  PlaywrightResponseLike
} from "./types.js";

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

interface PendingReq {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const KEY_DEFS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Space: { code: "Space", keyCode: 32, text: " " },
  " ": { code: "Space", keyCode: 32, text: " " },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 }
};

class CdpConnection {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, PendingReq>();
  private listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private closed = false;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      let msg: CdpMessage;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)) as CdpMessage;
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || `CDP error ${msg.error.code ?? ""}`));
        } else {
          entry.resolve(msg.result || {});
        }
        return;
      }
      if (msg.method) {
        const key = `${msg.sessionId || ""}:${msg.method}`;
        const set = this.listeners.get(key);
        if (set) {
          for (const fn of set) {
            try { fn(msg.params || {}); } catch { /* ignore listener error */ }
          }
        }
      }
    });
    const failAll = (reason: string): void => {
      if (this.closed) return;
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(reason));
      }
      this.pending.clear();
    };
    ws.addEventListener("close", () => failAll("CDP connection closed"));
    ws.addEventListener("error", () => failAll("CDP WebSocket error"));
  }

  on(sessionId: string | undefined, method: string, fn: (params: Record<string, unknown>) => void): () => void {
    const key = `${sessionId || ""}:${method}`;
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
      if (set && set.size === 0) this.listeners.delete(key);
    };
  }

  send(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = 35_000
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("CDP connection is closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      const frame: Record<string, unknown> = { id, method };
      if (params !== undefined) frame.params = params;
      if (sessionId) frame.sessionId = sessionId;
      try {
        this.ws.send(JSON.stringify(frame));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

function killChildTree(child: ChildProcess): void {
  const pid = child.pid;
  try { child.stderr?.removeAllListeners(); child.stderr?.destroy(); } catch { /* ignore */ }
  try { child.kill("SIGTERM"); } catch { /* ignore */ }
  try { child.unref(); } catch { /* ignore */ }
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
      killer.unref();
    } catch { /* ignore */ }
  } else {
    const t = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, 300);
    t.unref?.();
  }
}

async function killChildTreeAsync(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  try { child.stderr?.removeAllListeners(); child.stderr?.destroy(); } catch { /* ignore */ }
  try { child.kill("SIGTERM"); } catch { /* ignore */ }
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    await new Promise<void>((resolve) => {
      let settled = false;
      let killer: ChildProcess | null = null;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(() => {
        try { killer?.kill(); killer?.unref(); } catch { /* ignore */ }
        done();
      }, 2000);
      timer.unref?.();
      try {
        killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true
        });
        killer.once("close", () => { clearTimeout(timer); done(); });
        killer.once("error", () => { clearTimeout(timer); done(); });
      } catch {
        clearTimeout(timer);
        done();
      }
    });
  } else if (child.exitCode === null) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        resolve();
      }, 300);
      timer.unref?.();
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  }
  try { child.unref(); } catch { /* ignore */ }
}

async function removeUserDataDirWithRetry(dir: string): Promise<void> {
  // Keep backoff timers ref'd: browser.close() runs after ws/child teardown, so an unref'd
  // timer would let the Node event loop exit 0 mid-await before main() sets exitCode or flushes output.
  const delays = [0, 50, 100, 200, 350];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, delays[i]));
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 });
      if (!fs.existsSync(dir)) return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") return;
      if (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY" && i === delays.length - 1) return;
    }
  }
}

async function openWebSocket(wsUrl: string, timeoutMs: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`Timed out connecting to CDP endpoint after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(ws); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Failed to connect to CDP WebSocket")); }, { once: true });
  });
}

async function spawnCdpBrowser(executablePath: string, opts: PlaywrightLaunchOptions = {}): Promise<PlaywrightBrowserLike> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-cdp-"));
  const headlessFlag = opts.headless === false ? [] : ["--headless=new"];
  const args = [
    ...headlessFlag,
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-software-rasterizer",
    "--disable-crash-reporter",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    "--disable-dev-shm-usage",
    "--metrics-recording-only",
    "--mute-audio",
    `--user-data-dir=${userDataDir}`,
    ...(Array.isArray(opts.args) ? opts.args : [])
  ];

  const child = spawn(executablePath, args, {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true
  });

  const wsUrl = await new Promise<string>((resolve, reject) => {
    let stderrBuf = "";
    const timer = setTimeout(() => {
      killChildTree(child);
      reject(new Error(`Browser did not expose DevTools endpoint within 15000ms (${stderrBuf.slice(0, 240)})`));
    }, 15_000);
    timer.unref?.();

    const onData = (chunk: Buffer | string): void => {
      stderrBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s\r\n]+)/);
      if (m && m[1]) {
        clearTimeout(timer);
        child.stderr?.off("data", onData);
        child.stderr?.resume();
        resolve(m[1]);
      }
      if (stderrBuf.length > 16_384) stderrBuf = stderrBuf.slice(-8_192);
    };
    child.stderr?.on("data", onData);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`Failed to spawn browser ${executablePath}: ${err.message}`));
    });
    child.once("exit", (code, sig) => {
      clearTimeout(timer);
      reject(new Error(`Browser exited early (code=${code}, signal=${sig}): ${stderrBuf.slice(0, 240)}`));
    });
  }).catch(async (err) => {
    await killChildTreeAsync(child);
    await removeUserDataDirWithRetry(userDataDir);
    throw err;
  });

  const ws = await openWebSocket(wsUrl, 10_000).catch(async (err) => {
    await killChildTreeAsync(child);
    await removeUserDataDirWithRetry(userDataDir);
    throw err;
  });
  const conn = new CdpConnection(ws);
  let browserClosed = false;

  const createPageInContext = async (
    browserContextId: string | undefined,
    pageOpts: PlaywrightContextOptions = {}
  ): Promise<PlaywrightPageLike> => {
    const created = await conn.send("Target.createTarget", {
      url: "about:blank",
      ...(browserContextId ? { browserContextId } : {})
    });
    const targetId = String(created.targetId || "");
    const attached = await conn.send("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = String(attached.sessionId || "");

    await Promise.all([
      conn.send("Page.enable", {}, sessionId),
      conn.send("Runtime.enable", {}, sessionId),
      conn.send("Network.enable", {}, sessionId)
    ]);

    const vp = pageOpts.viewport || { width: 1280, height: 720 };
    await conn.send(
      "Emulation.setDeviceMetricsOverride",
      { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false },
      sessionId
    );
    if (pageOpts.extraHTTPHeaders && Object.keys(pageOpts.extraHTTPHeaders).length > 0) {
      await conn.send("Network.setExtraHTTPHeaders", { headers: pageOpts.extraHTTPHeaders }, sessionId);
    }

    const eventHandlers = new Map<string, Set<(...args: unknown[]) => void>>();
    const emit = (event: string, ...a: unknown[]): void => {
      const set = eventHandlers.get(event);
      if (!set) return;
      for (const fn of set) {
        try { fn(...a); } catch { /* ignore */ }
      }
    };

    const reqMethods = new Map<string, string>();
    const reqResourceTypes = new Map<string, string>();
    const inflight = new Set<string>();
    let currentUrl = "about:blank";
    let mainFrameId = "";
    let lastMainDocResponse: PlaywrightResponseLike | null = null;
    let loadFired = false;
    let domContentLoaded = false;
    let lastNetActivity = Date.now();
    const unsubs: Array<() => void> = [];

    unsubs.push(
      conn.on(sessionId, "Network.requestWillBeSent", (p) => {
        const rid = String(p.requestId || "");
        const req = (p.request as Record<string, unknown>) || {};
        if (rid) {
          reqMethods.set(rid, String(req.method || "GET"));
          if (typeof p.type === "string") reqResourceTypes.set(rid, p.type.toLowerCase());
          inflight.add(rid);
          lastNetActivity = Date.now();
        }
      }),
      conn.on(sessionId, "Network.loadingFinished", (p) => {
        inflight.delete(String(p.requestId || ""));
        lastNetActivity = Date.now();
      }),
      conn.on(sessionId, "Network.loadingFailed", (p) => {
        inflight.delete(String(p.requestId || ""));
        lastNetActivity = Date.now();
      }),
      conn.on(sessionId, "Network.responseReceived", (p) => {
        const rid = String(p.requestId || "");
        const r = (p.response as Record<string, unknown>) || {};
        const rawHeaders = (r.headers as Record<string, unknown>) || {};
        const lowerHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawHeaders)) lowerHeaders[k.toLowerCase()] = String(v);
        const resUrl = String(r.url || "");
        const resStatus = typeof r.status === "number" ? r.status : 200;
        const method = reqMethods.get(rid) || "GET";
        const resourceType = (typeof p.type === "string" ? p.type : reqResourceTypes.get(rid) || "other").toLowerCase();
        const respObj: PlaywrightResponseLike & { request: () => { method: () => string; resourceType: () => string } } = {
          url: () => resUrl,
          status: () => resStatus,
          headers: () => lowerHeaders,
          request: () => ({ method: () => method, resourceType: () => resourceType })
        };
        if (resourceType === "document" && (!mainFrameId || p.frameId === mainFrameId)) {
          lastMainDocResponse = respObj;
          if (resUrl) currentUrl = resUrl;
        }
        emit("response", respObj);
        lastNetActivity = Date.now();
      }),
      conn.on(sessionId, "Page.frameNavigated", (p) => {
        const frame = p.frame as Record<string, unknown> | undefined;
        if (frame && !frame.parentId && typeof frame.url === "string") {
          mainFrameId = String(frame.id || mainFrameId);
          currentUrl = frame.url;
        }
      }),
      conn.on(sessionId, "Page.loadEventFired", () => { loadFired = true; lastNetActivity = Date.now(); }),
      conn.on(sessionId, "Page.domContentEventFired", () => { domContentLoaded = true; lastNetActivity = Date.now(); }),
      conn.on(sessionId, "Runtime.consoleAPICalled", (p) => {
        const ctype = String(p.type || "log");
        const argsList = Array.isArray(p.args) ? p.args : [];
        const text = argsList
          .map((a) => {
            const rec = a as Record<string, unknown>;
            if (typeof rec.value === "string") return rec.value;
            if (rec.value !== undefined) return JSON.stringify(rec.value);
            return typeof rec.description === "string" ? rec.description : "";
          })
          .join(" ");
        emit("console", { type: () => ctype, text: () => text });
      }),
      conn.on(sessionId, "Runtime.exceptionThrown", (p) => {
        const details = (p.exceptionDetails as Record<string, unknown>) || {};
        const exc = (details.exception as Record<string, unknown>) || {};
        const message = String(exc.description || details.text || "Uncaught exception");
        emit("pageerror", { message });
      }),
      conn.on(sessionId, "Page.javascriptDialogOpening", (p) => {
        const msg = String(p.message || "");
        const dtype = String(p.type || "alert");
        emit("dialog", {
          type: () => dtype,
          message: () => msg,
          accept: async () => {},
          dismiss: async () => {}
        });
        void conn.send("Page.handleJavaScriptDialog", { accept: true }, sessionId, 3000).catch(() => {});
      })
    );

    const evalExpr = async <R>(expression: string, timeoutMs = 15_000): Promise<R> => {
      const res = await conn.send(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        sessionId,
        timeoutMs
      );
      if (res.exceptionDetails) {
        const d = res.exceptionDetails as Record<string, unknown>;
        const exc = (d.exception as Record<string, unknown>) || {};
        throw new Error(String(exc.description || d.text || "Evaluation failed"));
      }
      const remote = (res.result as Record<string, unknown>) || {};
      return remote.value as R;
    };

    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

    const waitUntilCondition = async (pred: () => boolean, timeoutMs: number): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return true;
        await sleep(25);
      }
      return pred();
    };

    const waitForSelectorImpl = async (selector: string, timeoutMs = 5000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      const selJson = JSON.stringify(selector);
      while (Date.now() < deadline) {
        const found = await evalExpr<boolean>(`Boolean(document.querySelector(${selJson}))`, Math.max(1000, timeoutMs)).catch(() => false);
        if (found) return;
        await sleep(30);
      }
      throw new Error(`Timeout waiting for selector ${selector}`);
    };

    const resolveStorageState = pageOpts.storageState;
    if (typeof resolveStorageState === "string" && fs.existsSync(resolveStorageState)) {
      try {
        const st = JSON.parse(fs.readFileSync(resolveStorageState, "utf8")) as {
          cookies?: Array<Record<string, unknown>>;
        };
        if (Array.isArray(st.cookies) && st.cookies.length > 0) {
          await conn.send("Network.setCookies", { cookies: st.cookies }, sessionId).catch(() => {});
        }
      } catch { /* ignore invalid storageState */ }
    }

    let pageClosed = false;
    const page: Record<string, unknown> = {
      on(event: string, listener: (...args: unknown[]) => void) {
        let set = eventHandlers.get(event);
        if (!set) { set = new Set(); eventHandlers.set(event, set); }
        set.add(listener);
      },
      url() {
        return currentUrl;
      },
      async setViewportSize(size: { width: number; height: number }) {
        await conn.send(
          "Emulation.setDeviceMetricsOverride",
          { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false },
          sessionId
        );
      },
      async setExtraHTTPHeaders(headers: Record<string, string>) {
        await conn.send("Network.setExtraHTTPHeaders", { headers }, sessionId);
      },
      async goto(url: string, options?: { waitUntil?: string; timeout?: number }) {
        const timeoutMs = options?.timeout ?? 15_000;
        const waitUntil = options?.waitUntil ?? "load";
        loadFired = false;
        domContentLoaded = false;
        lastMainDocResponse = null;
        inflight.clear();
        lastNetActivity = Date.now();
        const nav = await conn.send("Page.navigate", { url }, sessionId, timeoutMs);
        if (typeof nav.errorText === "string" && nav.errorText) {
          throw new Error(`Navigation error: ${nav.errorText}`);
        }
        if (typeof nav.frameId === "string") mainFrameId = nav.frameId;
        if (waitUntil === "domcontentloaded") {
          const ok = await waitUntilCondition(() => domContentLoaded || loadFired, timeoutMs);
          if (!ok) throw new Error(`Timeout ${timeoutMs}ms waiting for domcontentloaded on ${url}`);
        } else if (waitUntil === "networkidle") {
          await waitUntilCondition(() => loadFired, timeoutMs);
          // Wait briefly for network idle (<= 300ms quiet window, capped so external slow CDNs don't stall tests)
          const idleBudget = Math.min(timeoutMs, 2000);
          await waitUntilCondition(() => inflight.size === 0 && Date.now() - lastNetActivity >= 150, idleBudget);
        } else if (waitUntil !== "commit") {
          const ok = await waitUntilCondition(() => loadFired, timeoutMs);
          if (!ok) throw new Error(`Timeout ${timeoutMs}ms waiting for load on ${url}`);
        }
        currentUrl = await evalExpr<string>("window.location.href", 5000).catch(() => url);
        return lastMainDocResponse;
      },
      async title() {
        return evalExpr<string>("document.title || ''", 5000);
      },
      async evaluate<R = unknown, A = unknown>(fn: string | ((arg: A) => R), arg?: A): Promise<R> {
        if (typeof fn === "string") return evalExpr<R>(fn);
        const fnSrc = fn.toString();
        const expr = arg === undefined ? `(${fnSrc})()` : `(${fnSrc})(${JSON.stringify(arg)})`;
        return evalExpr<R>(expr);
      },
      async $$eval<R = unknown, A = unknown>(selector: string, fn: (nodes: Element[], arg: A) => R, arg?: A): Promise<R> {
        const selJson = JSON.stringify(selector);
        const fnSrc = fn.toString();
        const expr =
          arg === undefined
            ? `(${fnSrc})(Array.from(document.querySelectorAll(${selJson})))`
            : `(${fnSrc})(Array.from(document.querySelectorAll(${selJson})), ${JSON.stringify(arg)})`;
        return evalExpr<R>(expr);
      },
      async $eval<R = unknown, A = unknown>(selector: string, fn: (node: Element, arg: A) => R, arg?: A): Promise<R> {
        const selJson = JSON.stringify(selector);
        const fnSrc = fn.toString();
        const expr = `(() => { const el = document.querySelector(${selJson}); if (!el) throw new Error("No element matching " + ${selJson}); return (${fnSrc})(el${arg === undefined ? "" : `, ${JSON.stringify(arg)}`}); })()`;
        return evalExpr<R>(expr);
      },
      async click(selector: string, options?: { timeout?: number }) {
        const timeoutMs = options?.timeout ?? 5000;
        await waitForSelectorImpl(selector, timeoutMs);
        const pt = await evalExpr<{ x: number; y: number; visible: boolean }>(
          `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) throw new Error("Element not found");
            el.scrollIntoView?.({ block: "center", inline: "center" });
            const r = el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2, visible: r.width > 0 && r.height > 0 };
          })()`,
          timeoutMs
        );
        if (pt.visible) {
          await conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y }, sessionId, timeoutMs);
          await conn.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 }, sessionId, timeoutMs);
          await conn.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 }, sessionId, timeoutMs);
        } else {
          await evalExpr(`document.querySelector(${JSON.stringify(selector)})?.click()`, timeoutMs);
        }
        currentUrl = await evalExpr<string>("window.location.href", 3000).catch(() => currentUrl);
      },
      async fill(selector: string, value: string, options?: { timeout?: number }) {
        const timeoutMs = options?.timeout ?? 5000;
        await waitForSelectorImpl(selector, timeoutMs);
        await evalExpr(
          `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) throw new Error("Element not found");
            el.focus?.();
            const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const desc = Object.getOwnPropertyDescriptor(proto, "value");
            if (desc?.set) desc.set.call(el, ${JSON.stringify(value)});
            else el.value = ${JSON.stringify(value)};
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          })()`,
          timeoutMs
        );
      },
      async press(selector: string, key: string, options?: { timeout?: number }) {
        const timeoutMs = options?.timeout ?? 5000;
        if (selector) {
          await waitForSelectorImpl(selector, timeoutMs);
          await evalExpr(`document.querySelector(${JSON.stringify(selector)})?.focus?.()`, timeoutMs);
        }
        const def = KEY_DEFS[key];
        const isSingle = key.length === 1;
        const code = def?.code ?? (isSingle ? (/^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : key) : key);
        const keyCode = def?.keyCode ?? (isSingle ? key.toUpperCase().charCodeAt(0) : 0);
        const text = def?.text ?? (isSingle ? key : undefined);
        await conn.send(
          "Input.dispatchKeyEvent",
          {
            type: text ? "keyDown" : "rawKeyDown",
            key,
            code,
            windowsVirtualKeyCode: keyCode,
            nativeVirtualKeyCode: keyCode,
            ...(text ? { text, unmodifiedText: text } : {})
          },
          sessionId,
          timeoutMs
        );
        await conn.send(
          "Input.dispatchKeyEvent",
          { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode },
          sessionId,
          timeoutMs
        );
      },
      async selectOption(selector: string, value: string, options?: { timeout?: number }) {
        const timeoutMs = options?.timeout ?? 5000;
        await waitForSelectorImpl(selector, timeoutMs);
        await evalExpr(
          `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) throw new Error("Select not found");
            const opt = Array.from(el.options || []).find((o) => o.value === ${JSON.stringify(value)} || o.text === ${JSON.stringify(value)});
            el.value = opt ? opt.value : ${JSON.stringify(value)};
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          })()`,
          timeoutMs
        );
      },
      async waitForSelector(selector: string, options?: { timeout?: number }) {
        await waitForSelectorImpl(selector, options?.timeout ?? 5000);
      },
      async waitForFunction<A = unknown>(fn: string | ((arg: A) => unknown), arg?: A, options?: { timeout?: number }) {
        const timeoutMs = options?.timeout ?? 5000;
        const deadline = Date.now() + timeoutMs;
        const expr =
          typeof fn === "string"
            ? fn
            : arg === undefined
              ? `(${fn.toString()})()`
              : `(${fn.toString()})(${JSON.stringify(arg)})`;
        while (Date.now() < deadline) {
          const ok = await evalExpr<unknown>(expr, Math.max(1000, timeoutMs)).catch(() => false);
          if (ok) return;
          await sleep(30);
        }
        throw new Error(`Timeout ${timeoutMs}ms waiting for function condition`);
      },
      async waitForTimeout(ms: number) {
        await sleep(ms);
      },
      async screenshot(options?: { path?: string; fullPage?: boolean }) {
        const res = await conn.send(
          "Page.captureScreenshot",
          { format: "png", ...(options?.fullPage ? { captureBeyondViewport: true } : {}) },
          sessionId,
          15_000
        );
        const buf = Buffer.from(String(res.data || ""), "base64");
        if (options?.path) {
          fs.writeFileSync(options.path, buf);
        }
        return buf;
      },
      async close() {
        if (pageClosed) return;
        pageClosed = true;
        for (const u of unsubs) u();
        unsubs.length = 0;
        eventHandlers.clear();
        if (!browserClosed && targetId) {
          await conn.send("Target.closeTarget", { targetId }, undefined, 3000).catch(() => {});
        }
      }
    };
    return page as unknown as PlaywrightPageLike;
  };

  return {
    async newContext(ctxOpts: PlaywrightContextOptions = {}): Promise<PlaywrightContextLike> {
      let browserContextId: string | undefined;
      try {
        const created = await conn.send("Target.createBrowserContext", { disposeOnDetach: true });
        if (typeof created.browserContextId === "string") browserContextId = created.browserContextId;
      } catch {
        // Fallback to default browser context if unsupported
      }
      const pages: PlaywrightPageLike[] = [];
      let ctxClosed = false;
      return {
        async newPage() {
          const p = await createPageInContext(browserContextId, ctxOpts);
          pages.push(p);
          return p;
        },
        async close() {
          if (ctxClosed) return;
          ctxClosed = true;
          for (const p of pages) {
            try { await p.close?.(); } catch { /* ignore */ }
          }
          if (!browserClosed && browserContextId) {
            await conn.send("Target.disposeBrowserContext", { browserContextId }, undefined, 3000).catch(() => {});
          }
        }
      };
    },
    async newPage(pageOpts: PlaywrightContextOptions = {}): Promise<PlaywrightPageLike> {
      return createPageInContext(undefined, pageOpts);
    },
    async close() {
      if (browserClosed) return;
      browserClosed = true;
      await conn.send("Browser.close", {}, undefined, 500).catch(() => {});
      conn.close();
      await killChildTreeAsync(child);
      await removeUserDataDirWithRetry(userDataDir);
    }
  };
}

const cdpPlaywrightCache = new Map<string, PlaywrightLike>();
const cdpPlaywrightInstances = new WeakSet<object>();

export function isCdpPlaywright(candidate: unknown): boolean {
  return Boolean(candidate && typeof candidate === "object" && cdpPlaywrightInstances.has(candidate as object));
}

export function createCdpPlaywright(defaultExecutablePath: string): PlaywrightLike {
  const resolved = path.resolve(defaultExecutablePath);
  const cacheKey = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const cached = cdpPlaywrightCache.get(cacheKey);
  if (cached) return cached;
  const instance: PlaywrightLike = {
    chromium: {
      async launch(options?: PlaywrightLaunchOptions): Promise<PlaywrightBrowserLike> {
        const exe = options?.executablePath || defaultExecutablePath;
        return spawnCdpBrowser(exe, options);
      }
    }
  };
  cdpPlaywrightInstances.add(instance);
  cdpPlaywrightCache.set(cacheKey, instance);
  return instance;
}
