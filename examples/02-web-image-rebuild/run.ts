#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createServer as createReferenceServer } from "./reference-app.ts";
import { createServer as createBrokenServer } from "./broken-app.ts";
import { createServer as createFixedServer } from "./fixed-app.ts";
import { writeCardPngs } from "./render-card.ts";

interface CliJson {
  ok?: boolean;
  invariants?: number;
  status?: string;
  failures?: string[];
  compositeScore?: number;
  gate?: { passed?: boolean; status?: string; reasons?: string[] };
  hard?: { failed?: number; passed?: number; evaluated?: number; parity?: number };
  soft?: { failed?: number };
  metrics?: { ssim: number; diffRatio: number };
  diff?: { diffPng?: string };
  results?: Array<{ id: string; diff?: { diffPng?: string } }>;
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliJson | null;
}

const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

function listen(server: Server): Promise<{ server: Server; url: string }> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP AddressInfo from HTTP server"));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

// Must use async spawn (never spawnSync) because the ephemeral HTTP servers run in this process.
function runVibecode(args: string[], cwd: string): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => {
      let json: CliJson | null = null;
      try {
        json = stdout.trim() ? (JSON.parse(stdout) as CliJson) : null;
      } catch {
        json = null;
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibecode-ex02-"));
const webDir = path.join(workDir, "web");
const imgDir = path.join(workDir, "image");
fs.mkdirSync(webDir, { recursive: true });
fs.mkdirSync(imgDir, { recursive: true });

try {
  // Part A: Web differential verification (native HTTP fallback, zero Playwright required)
  const refApp = await listen(createReferenceServer());
  const brokenApp = await listen(createBrokenServer());
  const fixedApp = await listen(createFixedServer());

  try {
    const webIngest = await runVibecode(
      [
        "ingest",
        "--domain",
        "web",
        "--source",
        refApp.url,
        "--route",
        "/",
        "--route",
        "/pricing",
        "--name",
        "statuspulse-web",
        "--force"
      ],
      webDir
    );
    assert.equal(webIngest.status, 0, `web ingest failed: ${webIngest.stderr}`);
    assert.equal(webIngest.json?.ok, true);
    assert.ok((webIngest.json?.invariants ?? 0) >= 2);
    console.log(`A1. web ingest -> ok (${webIngest.json?.invariants} invariants)`);

    const webBroken = await runVibecode(["verify", "--target", brokenApp.url], webDir);
    assert.equal(webBroken.status, 1, `expected broken web exit 1, got ${webBroken.status}`);
    assert.equal(webBroken.json?.gate?.passed, false);
    assert.ok((webBroken.json?.hard?.failed ?? 0) >= 2);
    console.log(
      `A2. web verify broken -> exit ${webBroken.status} (gate=${webBroken.json?.gate?.status}, hardFailed=${webBroken.json?.hard?.failed})`
    );

    const webDiff = await runVibecode(["diff", "--invariant", "inv-web-pricing"], webDir);
    assert.equal(webDiff.status, 0, `web diff failed: ${webDiff.stderr}`);
    assert.equal(webDiff.json?.status, "fail");
    assert.ok((webDiff.json?.failures?.length ?? 0) >= 1);
    console.log(`A3. web diff inv-web-pricing -> ${(webDiff.json?.failures ?? []).join("; ")}`);

    const webFixed = await runVibecode(["verify", "--target", fixedApp.url], webDir);
    assert.equal(webFixed.status, 0, `expected fixed web exit 0, got ${webFixed.status}\n${webFixed.stderr}`);
    assert.equal(webFixed.json?.gate?.passed, true);
    assert.equal(webFixed.json?.hard?.parity, 1);
    console.log(
      `A4. web verify fixed -> exit ${webFixed.status} (gate=${webFixed.json?.gate?.status}, hard=${webFixed.json?.hard?.passed}/${webFixed.json?.hard?.evaluated})`
    );
  } finally {
    await Promise.all([closeServer(refApp.server), closeServer(brokenApp.server), closeServer(fixedApp.server)]);
  }

  // Part B: Image differential verification (pure-Node PNG, zero sharp required)
  const cards = writeCardPngs(path.join(imgDir, "cards"));

  const imgIngest = await runVibecode(
    ["ingest", "--domain", "image", "--source", cards.reference, "--name", "pricing-card", "--force"],
    imgDir
  );
  assert.equal(imgIngest.status, 0, `image ingest failed: ${imgIngest.stderr}`);
  assert.equal(imgIngest.json?.ok, true);
  assert.equal(imgIngest.json?.invariants, 3);
  console.log(`B1. image ingest -> ok (${imgIngest.json?.invariants} invariants)`);

  // Default mode: hard dimensions pass (360x240), soft perceptual mismatches warn (exit 0)
  const imgBrokenSoft = await runVibecode(["verify", "--target", cards.broken], imgDir);
  assert.equal(imgBrokenSoft.status, 0, `expected soft-warn exit 0, got ${imgBrokenSoft.status}`);
  assert.equal(imgBrokenSoft.json?.gate?.passed, true);
  assert.equal(imgBrokenSoft.json?.gate?.status, "pass_with_warnings");
  assert.equal(imgBrokenSoft.json?.hard?.failed, 0);
  assert.ok((imgBrokenSoft.json?.soft?.failed ?? 0) >= 2, `expected >= 2 soft failures, got ${imgBrokenSoft.json?.soft?.failed}`);
  const perceptualSoft = (imgBrokenSoft.json?.results ?? []).find((r) => r.id === "inv-img-perceptual");
  const softDiffPng = perceptualSoft?.diff?.diffPng;
  assert.ok(softDiffPng, "expected diffPng path for perceptual mismatch");
  assert.ok(fs.existsSync(path.join(imgDir, softDiffPng)), "expected diff PNG file on disk");
  console.log(
    `B2. image verify broken (default) -> exit ${imgBrokenSoft.status} (gate=${imgBrokenSoft.json?.gate?.status}, softFailed=${imgBrokenSoft.json?.soft?.failed}, diffPng=${softDiffPng})`
  );

  // --strict mode: soft mismatches fail the gate (exit 1)
  const imgBrokenStrict = await runVibecode(["verify", "--target", cards.broken, "--strict"], imgDir);
  assert.equal(imgBrokenStrict.status, 1, `expected --strict exit 1, got ${imgBrokenStrict.status}`);
  assert.equal(imgBrokenStrict.json?.gate?.passed, false);
  assert.equal(imgBrokenStrict.json?.gate?.status, "fail");
  console.log(
    `B3. image verify broken --strict -> exit ${imgBrokenStrict.status} (gate=${imgBrokenStrict.json?.gate?.status}, reasons=${(imgBrokenStrict.json?.gate?.reasons ?? []).join("; ")})`
  );

  const imgDiff = await runVibecode(["diff", "--invariant", "inv-img-perceptual"], imgDir);
  assert.equal(imgDiff.status, 0, `image diff failed: ${imgDiff.stderr}`);
  assert.ok((imgDiff.json?.metrics?.ssim ?? 1) < 0.85);
  assert.ok(imgDiff.json?.diff?.diffPng);
  console.log(
    `B4. image diff inv-img-perceptual -> ssim=${imgDiff.json?.metrics?.ssim.toFixed(4)} diffRatio=${imgDiff.json?.metrics?.diffRatio.toFixed(4)} diffPng=${imgDiff.json?.diff?.diffPng}`
  );

  // Fixed card passes even under --strict
  const imgFixedStrict = await runVibecode(["verify", "--target", cards.fixed, "--strict"], imgDir);
  assert.equal(imgFixedStrict.status, 0, `expected fixed --strict exit 0, got ${imgFixedStrict.status}`);
  assert.equal(imgFixedStrict.json?.gate?.passed, true);
  assert.equal(imgFixedStrict.json?.gate?.status, "pass");
  assert.equal(imgFixedStrict.json?.soft?.failed, 0);
  console.log(
    `B5. image verify fixed --strict -> exit ${imgFixedStrict.status} (gate=${imgFixedStrict.json?.gate?.status}, compositeScore=${imgFixedStrict.json?.compositeScore?.toFixed(3)})`
  );
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
