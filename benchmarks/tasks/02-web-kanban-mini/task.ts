import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * 02 — local kanban web app (3 columns, add/list flow, HTML landmarks).
 * Uses the native fetch fallback (Playwright forced off) so preparation is
 * deterministic in CI and on machines without browsers.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const id = "02-web-kanban-mini";
export const title = "Web: 3-column kanban with landmarks + REST API";
export const domain = "web";
export const deps = { playwright: null };

export function ingestOptions({ url }: { url?: string } = {}) {
  if (!url) throw new Error("02-web-kanban-mini needs a live url");
  return {
    domain: "web",
    source: url,
    name: id,
    routes: ["/", "/board"]
  };
}

export function target({ url }: { url?: string } = {}): string {
  if (!url) throw new Error("02-web-kanban-mini needs a live url");
  return url;
}

/** Start the reference server, hand the caller a URL, then always shut it down. */
export async function withReference(
  { dir = HERE }: { dir?: string } = {},
  fn: (ctx: { url: string }) => Promise<unknown>
): Promise<unknown> {
  const serverPath = path.join(dir, "server.ts");
  const child = spawn(process.execPath, [serverPath], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => (stderr += d));

  const url = await new Promise<string>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error(`kanban server did not start in time: ${stderr}`)), 10000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const match = /LISTENING (\d+)/.exec(buffer);
      if (match) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`kanban server exited early (${code}): ${stderr}`));
    });
  });

  try {
    return await fn({ url });
  } finally {
    child.kill();
  }
}

export function prepare(): void {
  // Nothing to generate: server.ts serves the reference directly.
}
