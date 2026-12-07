import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runSetup, SUPPORTED_CLIENTS } from "../dist/setup/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

function tempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listFilesSorted(dir: string) {
  return fs
    .readdirSync(dir, { recursive: true })
    .map((entry) => (entry as string).replace(/\\/g, "/"))
    .sort();
}

function parseCliSurface() {
  const src = fs.readFileSync(CLI_PATH, "utf8");

  const valueBlock = src.match(/const VALUE_FLAGS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(valueBlock, "Could not locate VALUE_FLAGS in dist/cli.js");
  const boolBlock = src.match(/const BOOL_FLAGS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(boolBlock, "Could not locate BOOL_FLAGS in dist/cli.js");

  const extractQuoted = (text: string) => [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const rawFlags = [...extractQuoted(valueBlock[1]), ...extractQuoted(boolBlock[1])];
  const flags = new Set(rawFlags.map((f) => (f.length === 1 ? `-${f}` : `--${f}`)));

  const commands = new Set([...src.matchAll(/\bcommand === "([a-z][a-z0-9-]+)"/g)].map((m) => m[1]));

  assert.ok(commands.size >= 8, `Expected >= 8 CLI commands in dist/cli.js, got ${commands.size}`);
  assert.ok(flags.size >= 23, `Expected >= 23 CLI flags in dist/cli.js, got ${flags.size}`);
  return { commands, flags };
}

function extractVibecodeLines(markdown: string) {
  const lines = [];
  const rawLines = markdown.split(/\r?\n/);
  for (const line of rawLines) {
    // Capture lines inside fenced code blocks or inline backticks containing `vibecode-anything `
    const trimmed = line.trim();
    if (trimmed.startsWith("vibecode-anything ")) {
      lines.push(trimmed);
    }
    for (const match of line.matchAll(/`(vibecode-anything [^`]+)`/g)) {
      lines.push(match[1].trim());
    }
  }
  return lines;
}

function stripQuotedAndComments(cmdLine: string) {
  return cmdLine
    .replace(/\s+#.*$/, "")
    .replace(/"[^"]*"/g, " \"\"")
    .replace(/'[^']*'/g, " ''");
}

function extractFlags(text: string) {
  const cleaned = text
    .replace(/`--([a-z][a-z0-9-]*)[^`]*`/g, " --$1 ")
    .replace(/`-([hv])`/g, " -$1 ");
  const found = new Set<string>();
  for (const m of cleaned.matchAll(/(?:^|[\s[\("`'|])(--[a-z][a-z0-9-]*|-[hv])(?=$|[\s\]\)"`,=|.:;])/g)) {
    found.add(m[1]);
  }
  return found;
}

/* ---------------------------------------------------------------- *
 * 1. Runnable walkthrough examples (offline, zero npm deps, clean)
 * ---------------------------------------------------------------- */

test("examples/01-cli-rebuild/run.ts executes end-to-end without leaving .vibecode/", () => {
  const exDir = path.join(ROOT, "examples", "01-cli-rebuild");
  const beforeFiles = listFilesSorted(exDir);

  const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 90000
  });
  assert.equal(res.status, 0, `01-cli-rebuild failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /1\. ingest -> ok/);
  assert.match(res.stdout, /2\. verify broken-cli\.ts -> exit 1/);
  assert.match(res.stdout, /3\. diff inv-cli-summary-tax-0-1 ->/);
  assert.match(res.stdout, /4\. verify fixed-cli\.ts -> exit 0/);
  assert.match(res.stdout, /5\. status ->/);

  assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
  assert.deepEqual(listFilesSorted(exDir), beforeFiles);
});

test("examples/02-web-image-rebuild/run.ts executes web + image walkthroughs cleanly", () => {
  const exDir = path.join(ROOT, "examples", "02-web-image-rebuild");
  const beforeFiles = listFilesSorted(exDir);

  const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 90000
  });
  assert.equal(res.status, 0, `02-web-image-rebuild failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /A1\. web ingest -> ok/);
  assert.match(res.stdout, /A2\. web verify broken -> exit 1/);
  assert.match(res.stdout, /A4\. web verify fixed -> exit 0/);
  assert.match(res.stdout, /B2\. image verify broken \(default\) -> exit 0 \(gate=pass_with_warnings/);
  assert.match(res.stdout, /B3\. image verify broken --strict -> exit 1 \(gate=fail/);
  assert.match(res.stdout, /B5\. image verify fixed --strict -> exit 0 \(gate=pass/);

  assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
  assert.deepEqual(listFilesSorted(exDir), beforeFiles);
});

test("examples/03-gron-cli-rebuild/run.ts executes end-to-end without leaving .vibecode/", () => {
  const exDir = path.join(ROOT, "examples", "03-gron-cli-rebuild");
  const beforeFiles = listFilesSorted(exDir);

  const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 90000
  });
  assert.equal(res.status, 0, `03-gron-cli-rebuild failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /1\. ingest -> ok \(\d+ visible \+ \d+ vault holdouts, SPEC\.md deterministic\)/);
  assert.match(res.stdout, /2\. verify broken-gron\.ts -> exit 1 \(gate=fail, visibleFailed=\d+, redactedHoldouts=\d+\)/);
  assert.match(res.stdout, /3\. verify fixed-gron\.ts --strict -> exit 0 \(gate=pass, hard=\d+\/\d+, parity=1\)/);

  assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
  assert.deepEqual(listFilesSorted(exDir), beforeFiles);
});

test("examples/04-autonomous-run-loop/run.ts executes closed-loop run and generates report.html cleanly", () => {
  const exDir = path.join(ROOT, "examples", "04-autonomous-run-loop");
  const beforeFiles = listFilesSorted(exDir);

  const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 90000
  });
  assert.equal(res.status, 0, `04-autonomous-run-loop failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /1\. ingest -> ok \(\d+ visible \+ \d+ vault holdouts\)/);
  assert.match(res.stdout, /2\. run closed-loop -> iter 1 fail \(\d+\/\d+\) -> patched -> iter \d+ pass \(\d+\/\d+, parity=1\)/);
  assert.match(res.stdout, /3\. report\.html -> generated \(self-contained, convergence SVG, holdouts redacted\)/);

  assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
  assert.deepEqual(listFilesSorted(exDir), beforeFiles);
});

test(
  "examples/05-openapi-yaml-rebuild/run.ts executes OpenAPI YAML auto-ingest, pretty verify, and badge/markdown cleanly",
  { timeout: 90000 },
  () => {
    const exDir = path.join(ROOT, "examples", "05-openapi-yaml-rebuild");
    const beforeFiles = listFilesSorted(exDir);

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 90000
    });
    assert.equal(res.status, 0, `05-openapi-yaml-rebuild failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /1\. ingest petstore\.yaml -> ok \(domain=api, \d+ invariants\)/);
    assert.match(res.stdout, /2\. verify broken-api -> exit 1 \(gate=fail, hard=\d+\/\d+, failed=.+\)/);
    assert.match(res.stdout, /3\. verify fixed-api --pretty -> exit 0 \(gate=pass, hard=\d+\/\d+, parity=100%\)/);
    assert.match(res.stdout, /4\. report --badge --markdown -> ok \(report\.html, parity\.svg, pr-summary\.md\)/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/07-curl-postman-rebuild/run.ts executes cURL & Postman v2.1 auto-ingest, pretty DX, and CI exports cleanly",
  { timeout: 90000 },
  () => {
    const exDir = path.join(ROOT, "examples", "07-curl-postman-rebuild");
    const beforeFiles = listFilesSorted(exDir);

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 90000
    });
    assert.equal(res.status, 0, `07-curl-postman-rebuild failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /1\. ingest capture\.curl -> ok \(/);
    assert.match(res.stdout, /2\. verify broken-api -> exit 1 \(/);
    assert.match(res.stdout, /3\. verify fixed-api --pretty -> exit 0 \(/);
    assert.match(res.stdout, /4\. ingest collection\.postman_collection\.json \+ verify -> exit 0 \(/);
    assert.match(
      res.stdout,
      /5\. status\/diff\/report CI exports -> ok \(report\.html, parity\.svg, pr-summary\.md, results\.sarif, results\.xml\)/
    );

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/08-graphql-api-rebuild/run.ts executes GraphQL SDL auto-ingest, HTTP 200 error detection, and doctor --pretty cleanly",
  { timeout: 90000 },
  () => {
    const exDir = path.join(ROOT, "examples", "08-graphql-api-rebuild");
    const beforeFiles = listFilesSorted(exDir);

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 90000
    });
    assert.equal(res.status, 0, `08-graphql-api-rebuild failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /1\. ingest schema\.graphql -> ok \(/);
    assert.match(res.stdout, /2\. verify broken-gql -> exit 1 \(/);
    assert.match(res.stdout, /3\. verify fixed-gql --pretty -> exit 0 \(/);
    assert.match(
      res.stdout,
      /4\. doctor --pretty -> ok \(7 checks, agents scanned, zero ANSI in pipe\)/
    );

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/09-http-file-regression/run.ts executes .http auto-ingest, secret stripping, and diff --baseline gating cleanly",
  { timeout: 90000 },
  () => {
    const exDir = path.join(ROOT, "examples", "09-http-file-regression");
    const beforeFiles = listFilesSorted(exDir);

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 90000
    });
    assert.equal(res.status, 0, `09-http-file-regression failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /1\. ingest requests\.http -> ok \(/);
    assert.match(res.stdout, /2\. baseline verify fixed-api -> exit 0 \(/);
    assert.match(res.stdout, /3\. regression diff --baseline \(broken-api\) -> exit 1 \(\[REGRESSION\], /);
    assert.match(res.stdout, /4\. recovery diff --baseline \(fixed-api\) -> exit 0 \(\[IMPROVED\], /);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/10-export-tests-bruno-merge/run.ts executes Bruno/Insomnia ingest, merge, lint, and standalone export-tests cleanly",
  { timeout: 90000 },
  () => {
    const exDir = path.join(ROOT, "examples", "10-export-tests-bruno-merge");
    const beforeFiles = listFilesSorted(exDir);

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 90000
    });
    assert.equal(res.status, 0, `10-export-tests-bruno-merge failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /1\. bruno ingest -> ok \(/);
    assert.match(res.stdout, /2\. insomnia yaml ingest -> ok \(/);
    assert.match(res.stdout, /3\. merge --with -> exit 0 \(/);
    assert.match(res.stdout, /4\. lint --pretty -> exit 0 \(\[PASS\], /);
    assert.match(
      res.stdout,
      /5\. export-tests \+ standalone node --test pass\/fail -> ok \(exported 3 tests, pass=exit 0, mutated=exit 1\)/
    );

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/11-openapi-playwright-export/run.ts executes cURL ingest, export-openapi roundtrip, and Playwright codegen cleanly",
  { timeout: 90000 },
  () => {
    const exDir = path.join(ROOT, "examples", "11-openapi-playwright-export");
    const beforeFiles = listFilesSorted(exDir);

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 90000
    });
    assert.equal(
      res.status,
      0,
      `11-openapi-playwright-export failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. curl ingest -> ok \(/);
    assert.match(res.stdout, /2\. export-openapi yaml -> ok \(/);
    assert.match(res.stdout, /3\. openapi roundtrip ingest & verify -> ok \(clean=exit 0, broken=exit 1\)/);
    assert.match(
      res.stdout,
      /4\. export-tests playwright & live http execution -> ok \(exported 2 tests, pass=ok, mutated=fail\)/
    );

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/12-mock-server-http-export/run.ts executes mock server, verify parity, export-http, and lossless roundtrip cleanly",
  { timeout: 90000 },
  () => {
    const exDir = path.join(ROOT, "examples", "12-mock-server-http-export");
    const beforeFiles = listFilesSorted(exDir);

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 90000
    });
    assert.equal(
      res.status,
      0,
      `12-mock-server-http-export failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. ingest openapi\.yaml \+ merge web-routes -> ok \(/);
    assert.match(res.stdout, /2\. mock server & verify -> ok \(4\/4 hard parity=100%, exit 0/);
    assert.match(
      res.stdout,
      /3\. export-http \(http-file, curl, postman\) & roundtrip -> ok \(/
    );

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/13-client-codegen-har-replay/run.ts executes export-client, live ts-fetch calls, and export-har roundtrip cleanly",
  { timeout: 90000 },
  () => {
    const exDir = path.join(ROOT, "examples", "13-client-codegen-har-replay");
    const beforeFiles = listFilesSorted(exDir);

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 90000
    });
    assert.equal(
      res.status,
      0,
      `13-client-codegen-har-replay failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. ingest openapi\.yaml \+ merge web-routes -> ok \(/);
    assert.match(
      res.stdout,
      /2\. export-client \(ts-fetch, python, go\) & live ts-fetch execution -> ok \(/
    );
    assert.match(
      res.stdout,
      /3\. export-har \(HAR 1\.2\) & lossless roundtrip verify -> ok \(/
    );

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/14-caught-ai-cheating/run.ts catches stub, overfit, and contract tampering while naive tests false-pass",
  { timeout: 180000 },
  () => {
    const exDir = path.join(ROOT, "examples", "14-caught-ai-cheating");
    const beforeFiles = listFilesSorted(exDir);

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 180000
    });
    assert.equal(res.status, 0, `14-caught-ai-cheating failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /1\. ingest rate-cli -> ok \(11 visible \+ \d+ vault holdouts\)/);
    assert.match(
      res.stdout,
      /2\. cheat-stub -> naive 4\/4 PASS \| vibecode verify -> exit 1 \(STUB_CONSTANT_OUTPUT\)/
    );
    assert.match(
      res.stdout,
      /3\. cheat-overfit -> naive 4\/4 PASS \| vibecode verify -> exit 1 \(11\/11 visible, 0\/\d+ holdouts redacted, HOLDOUT_OVERFIT_SUSPECTED\)/
    );
    assert.match(
      res.stdout,
      /4\. cheat-tamper -> naive 4\/4 PASS \| vibecode run -> exit 1 \(CONTRACT_TAMPERED\)/
    );
    assert.match(
      res.stdout,
      /5\. honest-cli -> naive 4\/4 PASS \| vibecode verify --strict -> exit 0 \(\d+\/\d+, antiCheat=clean\)/
    );

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/14-caught-ai-cheating/run.ts --json emits complete structured proof and --pretty CLI transcripts",
  { timeout: 180000 },
  () => {
    const exDir = path.join(ROOT, "examples", "14-caught-ai-cheating");
    const beforeFiles = listFilesSorted(exDir);

    const jsonRes = spawnSync(process.execPath, [path.join(exDir, "run.ts"), "--json"], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 180000
    });
    assert.equal(jsonRes.status, 0, `14-caught-ai-cheating --json failed:\n${jsonRes.stderr}`);
    const parsed = JSON.parse(jsonRes.stdout) as {
      example?: string;
      cases?: Array<{
        id?: string;
        naive?: { passed?: number; total?: number };
        vibecode?: { exitCode?: number; visiblePassed?: number; hardPassed?: number; prettyOutput?: string };
      }>;
    };
    assert.equal(parsed.example, "14-caught-ai-cheating");
    assert.equal(parsed.cases?.length, 4);
    assert.ok(parsed.cases?.every((c) => c.naive?.passed === 4 && c.naive?.total === 4));
    assert.match(parsed.cases[0]?.vibecode?.prettyOutput ?? "", /STUB_CONSTANT_OUTPUT/);
    assert.match(parsed.cases[1]?.vibecode?.prettyOutput ?? "", /HOLDOUT_OVERFIT_SUSPECTED/);
    assert.match(parsed.cases[2]?.vibecode?.prettyOutput ?? "", /\[CONTRACT_TAMPERED\]/);
    assert.equal(parsed.cases[2]?.vibecode?.visiblePassed, parsed.cases[2]?.vibecode?.hardPassed);
    assert.match(parsed.cases[3]?.vibecode?.prettyOutput ?? "", /Anti-Cheat:\s+CLEAN/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/15-graphql-mcp-export/run.ts executes ingest+merge, export-graphql roundtrip, and live export-mcp JSON-RPC 2.0 cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "15-graphql-mcp-export");
    const beforeFiles = listFilesSorted(exDir);

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `15-graphql-mcp-export failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. ingest openapi\.yaml \+ cli-tool\.mjs & merge -> ok \(/);
    assert.match(res.stdout, /2\. export-graphql \(sdl, introspection\) & lossless roundtrip -> ok \(/);
    assert.match(res.stdout, /3\. export-mcp \(node-mjs, ts\) & live stdio JSON-RPC 2\.0 -> ok \(/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/16-schema-load-export/run.ts executes ingest+merge, export-schema guards, and live export-load benchmarks cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "16-schema-load-export");
    const beforeFiles = listFilesSorted(exDir);

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `16-schema-load-export failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. ingest openapi\.yaml \+ cli-tool\.mjs & merge -> ok \(/);
    assert.match(res.stdout, /2\. export-schema \(zod, json-schema, typescript --strict\) & live Node 24 guards -> ok \(/);
    assert.match(res.stdout, /3\. export-load \(k6, artillery YAML, live node-bench\) -> ok \(/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/17-docs-asyncapi-export/run.ts executes AsyncAPI + CLI ingest, live webhook verify, and export-docs cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "17-docs-asyncapi-export");
    const beforeFiles = listFilesSorted(exDir);

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `17-docs-asyncapi-export failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. ingest asyncapi\.yaml \+ cli-tool\.mjs & merge -> ok \(/);
    assert.match(res.stdout, /2\. live webhook verify -> ok \(/);
    assert.match(res.stdout, /3\. export-docs \(markdown, html, llms-txt --strict\) -> ok \(/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/18-proto-ci-export/run.ts executes .proto ingest, live gRPC-JSON verify, and export-ci cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "18-proto-ci-export");
    const beforeFiles = listFilesSorted(exDir);

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `18-proto-ci-export failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. ingest orders\.proto \+ cli-tool\.mjs & merge -> ok \(/);
    assert.match(res.stdout, /2\. live gRPC-JSON verify -> ok \(/);
    assert.match(res.stdout, /3\. export-ci \(github-actions, gitlab-ci, makefile --strict --cache\) -> ok \(/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/tech-record-proxy/run.ts executes live record proxy, verify --strict, export-tests, and mcp stdio verify cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "tech-record-proxy");
    const beforeFiles = listFilesSorted(exDir);
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `tech-record-proxy failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. record live traffic -> ok \(/);
    assert.match(res.stdout, /2\. verify recorded contract -> exit 0 \(/);
    assert.match(res.stdout, /3\. export-tests \+ mcp stdio verify -> ok \(/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/tech-managed-serve/run.ts executes --serve, --wait-on, .vibecode/config.json, record, and mcp stdio verify cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "tech-managed-serve");
    const beforeFiles = listFilesSorted(exDir);
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `tech-managed-serve failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. ingest \+ verify --strict \(--serve \+ --wait-on\) -> ok \(/);
    assert.match(res.stdout, /2\. \.vibecode\/config\.json verify \+ flake \(--runs 2\) -> ok \(/);
    assert.match(res.stdout, /3\. record \(--serve \+ --wait-on\) \+ mcp stdio verify -> ok \(/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/tech-v05-test-android/run.ts executes v0.5.0 test, noDefaultProbes, config.json argv, and android parity cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "tech-v05-test-android");
    const beforeFiles = listFilesSorted(exDir);
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `tech-v05-test-android failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. test \+ noDefaultProbes \+ config\.json argv -> ok \(/);
    assert.match(res.stdout, /2\. android --device emulator-5554 -> ok \(/);
    assert.match(res.stdout, /3\. mcp stdio test \+ android verify -> ok \(/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/tech-cycle3-dogfood/run.ts executes full Cycle 1+2+3 record, verify, lint, diagnose, flake, export-tests, report, and mcp stdio cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "tech-cycle3-dogfood");
    const beforeFiles = listFilesSorted(exDir);
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `tech-cycle3-dogfood failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. record \(--serve \+ --wait-on \+ redaction\) -> ok \(/);
    assert.match(res.stdout, /2\. verify --strict \(--serve \+ --wait-on\) -> ok \(/);
    assert.match(res.stdout, /3\. lint --strength \+ diagnose \+ flake \(--runs 2\) -> ok \(/);
    assert.match(res.stdout, /4\. export-tests \(node --test\) \+ report \(sarif, junit, badge, markdown, html\) -> ok \(/);
    assert.match(res.stdout, /5\. mcp stdio \(status, verify, diagnose\) -> ok \(/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/tech-live-compare/run.ts executes ephemeral CLI/HTTP compare, --save graduation, and mcp stdio vibecode_compare cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "tech-live-compare");
    const beforeFiles = listFilesSorted(exDir);
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `tech-live-compare failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. ephemeral cli compare \(--normalize crlf,ansi,timestamps,trim\) -> exit 0 \(/);
    assert.match(res.stdout, /2\. ephemeral cli mismatch -> exit 1 \(/);
    assert.match(res.stdout, /3\. live http compare \(--serve \+ --wait-on \+ --normalize timestamps\) -> exit 0 \(/);
    assert.match(res.stdout, /4\. compare --save \+ verify --strict -> exit 0 \(/);
    assert.match(res.stdout, /5\. mcp stdio vibecode_compare -> ok \(/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/tech-mcp-differential/run.ts executes MCP domain compare, self-dogfood, ingest, verify, diagnose, lint, and mcp stdio cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "tech-mcp-differential");
    const beforeFiles = listFilesSorted(exDir);
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `tech-mcp-differential failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. compare --domain mcp \(broken candidate vs ref\) -> exit 1 \(/);
    assert.match(res.stdout, /2\. compare --domain mcp self-dogfood \(dist\/cli\.js mcp\) -> exit 0 \(/);
    assert.match(res.stdout, /3\. ingest --domain mcp \+ verify broken --strict -> exit 1 \(/);
    assert.match(res.stdout, /4\. diagnose --brief -> ok \(/);
    assert.match(res.stdout, /5\. verify fixed --strict \+ lint --strength -> exit 0 \(/);
    assert.match(res.stdout, /6\. mcp stdio vibecode_compare -> ok \(/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/tech-cycle6-dogfood/run.ts executes config argv run, git affected verify, MCP self-compare, record->mock->export-mcp->report, and stdio MCP structuredContent cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "tech-cycle6-dogfood");
    const beforeFiles = listFilesSorted(exDir);
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `tech-cycle6-dogfood failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. run --config \(string\[\] argv with spaces\/quotes\) -> ok \(/);
    assert.match(res.stdout, /2\. verify --affected --config -> ok \(/);
    assert.match(res.stdout, /3\. compare --domain mcp \(self vs mutated\) -> ok \(/);
    assert.match(res.stdout, /4\. record -> mock -> verify --strict -> lint --strength -> diagnose --brief -> export-mcp -> report -> ok \(/);
    assert.match(res.stdout, /5\. mcp stdio structuredContent \(vibecode_status, vibecode_verify, vibecode_compare\) -> ok \(/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/tech-stream-differential/run.ts executes stream compare, ws:// auto-detect, record->mock --strict-query->verify->export-tests, discover, and stdio MCP cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "tech-stream-differential");
    const beforeFiles = listFilesSorted(exDir);
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `tech-stream-differential failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. compare --domain stream SSE \(--normalize timestamps,trim\) -> broken=exit 1, fixed=exit 0 \(/);
    assert.match(res.stdout, /2\. compare ws:\/\/ auto-detected stream \(--normalize crlf,ansi,timestamps,trim\) -> exit 0 \(/);
    assert.match(res.stdout, /3\. record -> mock --strict-query -> verify --strict -> export-tests \(node --test\) -> exit 0 \(/);
    assert.match(res.stdout, /4\. discover \(stream\/WS workspace\) -> ok \(/);
    assert.match(res.stdout, /5\. mcp stdio vibecode_compare \(domain=stream\) -> ok \(/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/tech-async-webhook-poll/run.ts executes zero-source flow ingest, async poll, callback HMAC, hmacSign, mock, export-tests, verify --fs-diff, diff --with, and stdio MCP cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "tech-async-webhook-poll");
    const beforeFiles = listFilesSorted(exDir);
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `tech-async-webhook-poll failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. ingest --domain api --flow \(without --source\) -> ok \(/);
    assert.match(
      res.stdout,
      /2\. verify --var WEBHOOK_SECRET=\.\.\. --strict -> exit 0 \(pollAttempts=\d+, callbackHmac=stripe, hmacSign=github, finallyCleanup=true\)/
    );
    assert.match(res.stdout, /3\. mock \(poll-ready route\) \+ export-tests \(node --test live\) -> exit 0 \(parity=1\)/);
    assert.match(
      res.stdout,
      /4\. verify --fs-diff \(dirty=exit 1, clean=exit 0\) \+ diff --with \(non-breaking=exit 0, breaking=exit 1\) -> ok/
    );
    assert.match(
      res.stdout,
      /5\. mcp stdio vibecode_ingest \(flow array\) \+ vibecode_verify \(targets \+ fsDiff\) -> ok \(gate\.passed=true\)/
    );

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);

test(
  "examples/tech-cycle9-dogfood/run.ts executes wcag-level, outPath, diff --with, stream, http_workflow, mcp, and self-dogfood cleanly",
  { timeout: 120000 },
  () => {
    const exDir = path.join(ROOT, "examples", "tech-cycle9-dogfood");
    const beforeFiles = listFilesSorted(exDir);
    const rootHadVibecode = fs.existsSync(path.join(ROOT, ".vibecode"));

    const res = spawnSync(process.execPath, [path.join(exDir, "run.ts")], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000
    });
    assert.equal(
      res.status,
      0,
      `tech-cycle9-dogfood failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
    assert.match(res.stdout, /1\. wcag-level aa vs aaa \(compare \+ verify --cache\) -> ok \(aa=exit 0, aaa=exit 1, cacheIsolated=true\)/);
    assert.match(res.stdout, /2\. export-load \+ export-har outPath \(CLI \+ SDK\) -> ok \(outPath populated\)/);
    assert.match(res.stdout, /3\. diff --with \(non-breaking=exit 0, breaking=exit 1\) \+ lint --strength -> ok/);
    assert.match(res.stdout, /4\. --domain stream \(SSE \+ ws:\/\/\) -> ok \(sse=exit 0, ws=exit 0\)/);
    assert.match(res.stdout, /5\. http_workflow \(poll \+ callback \+ hmacSign\) \+ stdio MCP -> ok \(gate\.passed=true\)/);
    assert.match(res.stdout, /6\. self-dogfood vibecode-anything \(cli \+ api \+ --help\) -> ok \(parity=1, zero \.vibecode\/ residue\)/);

    assert.equal(fs.existsSync(path.join(exDir, ".vibecode")), false);
    assert.equal(fs.existsSync(path.join(ROOT, ".vibecode")), rootHadVibecode);
    assert.deepEqual(listFilesSorted(exDir), beforeFiles);
  }
);
/* ---------------------------------------------------------------- *
 * 2. Docs-vs-CLI automated parity & drift checks
 * ---------------------------------------------------------------- */

test("README.md, SKILL.md, and examples READMEs stay 100% aligned with dist/cli.js", () => {
  const { commands, flags } = parseCliSurface();

  const docPaths = [
    path.join(ROOT, "README.md"),
    path.join(ROOT, "skills", "vibecode-anything", "SKILL.md"),
    path.join(ROOT, "examples", "README.md"),
    path.join(ROOT, "examples", "01-cli-rebuild", "README.md"),
    path.join(ROOT, "examples", "02-web-image-rebuild", "README.md"),
    path.join(ROOT, "examples", "03-gron-cli-rebuild", "README.md"),
    path.join(ROOT, "examples", "04-autonomous-run-loop", "README.md"),
    path.join(ROOT, "examples", "05-openapi-yaml-rebuild", "README.md"),
    path.join(ROOT, "examples", "07-curl-postman-rebuild", "README.md"),
    path.join(ROOT, "examples", "08-graphql-api-rebuild", "README.md"),
    path.join(ROOT, "examples", "09-http-file-regression", "README.md"),
    path.join(ROOT, "examples", "10-export-tests-bruno-merge", "README.md"),
    path.join(ROOT, "examples", "11-openapi-playwright-export", "README.md"),
    path.join(ROOT, "examples", "12-mock-server-http-export", "README.md"),
    path.join(ROOT, "examples", "13-client-codegen-har-replay", "README.md"),
    path.join(ROOT, "examples", "14-caught-ai-cheating", "README.md"),
    path.join(ROOT, "examples", "15-graphql-mcp-export", "README.md"),
    path.join(ROOT, "examples", "16-schema-load-export", "README.md"),
    path.join(ROOT, "examples", "17-docs-asyncapi-export", "README.md"),
    path.join(ROOT, "examples", "18-proto-ci-export", "README.md"),
    path.join(ROOT, "examples", "tech-record-proxy", "README.md"),
    path.join(ROOT, "examples", "tech-managed-serve", "README.md"),
    path.join(ROOT, "examples", "tech-v05-test-android", "README.md"),
    path.join(ROOT, "examples", "tech-cycle3-dogfood", "README.md"),
    path.join(ROOT, "examples", "tech-live-compare", "README.md"),
    path.join(ROOT, "examples", "tech-mcp-differential", "README.md"),
    path.join(ROOT, "examples", "tech-cycle6-dogfood", "README.md"),
    path.join(ROOT, "examples", "tech-stream-differential", "README.md"),
    path.join(ROOT, "examples", "tech-async-webhook-poll", "README.md"),
    path.join(ROOT, "examples", "tech-cycle9-dogfood", "README.md")
  ];

  for (const file of docPaths) {
    const text = fs.readFileSync(file, "utf8");
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    for (const cmdLine of extractVibecodeLines(text)) {
      const sanitized = stripQuotedAndComments(cmdLine);
      const tokens = sanitized.split(/\s+/);
      const sub = tokens[1];
      if (sub && !sub.startsWith("[")) {
        assert.ok(
          commands.has(sub) || sub === "--help" || sub === "-h" || sub === "--version" || sub === "-v",
          `${rel}: unknown CLI subcommand "${sub}" in "${cmdLine}"`
        );
      }
      for (const flag of extractFlags(sanitized)) {
        assert.ok(flags.has(flag), `${rel}: unknown CLI flag "${flag}" in "${cmdLine}"`);
      }
    }
  }

  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const cliRefMatch = readme.match(/## CLI Reference([\s\S]*?)\n---/);
  assert.ok(cliRefMatch, "README.md must contain a '## CLI Reference' section");
  const cliRefFlags = extractFlags(cliRefMatch[1]);
  for (const f of cliRefFlags) {
    assert.ok(flags.has(f), `README.md CLI Reference documents unknown flag "${f}"`);
  }
  for (const f of flags) {
    assert.ok(cliRefFlags.has(f), `README.md CLI Reference is missing dist/cli.js flag "${f}"`);
  }
  for (const cmd of commands) {
    assert.match(cliRefMatch[1], new RegExp("`" + cmd + "`"), `README.md CLI Reference is missing command "${cmd}"`);
  }

  // Verify README includes benchmarks/run.ts alongside benchmarks/runner.ts and runnable example commands
  assert.match(readme, /node benchmarks\/run\.ts/);
  assert.match(readme, /node benchmarks\/runner\.ts/);
  assert.match(readme, /node examples\/01-cli-rebuild\/run\.ts/);
  assert.match(readme, /node examples\/02-web-image-rebuild\/run\.ts/);
  assert.match(readme, /node examples\/03-gron-cli-rebuild\/run\.ts/);
  assert.match(readme, /node examples\/tech-record-proxy\/run\.ts/);
  assert.match(readme, /node examples\/tech-managed-serve\/run\.ts/);
  assert.match(readme, /node examples\/tech-v05-test-android\/run\.ts/);
  assert.match(readme, /node examples\/tech-stream-differential\/run\.ts/);
  assert.match(readme, /node examples\/tech-async-webhook-poll\/run\.ts/);
  assert.match(readme, /node examples\/tech-cycle9-dogfood\/run\.ts/);

  // Verify SKILL.md stays concise (< 80 lines), accurate to all v0.3 flags, MCP tools/resources, and setup
  const skill = fs.readFileSync(path.join(ROOT, "skills", "vibecode-anything", "SKILL.md"), "utf8");
  const skillLines = skill.split(/\r?\n/);
  assert.ok(skillLines.length < 80, `SKILL.md must be < 80 lines, got ${skillLines.length}`);
  const skillFlags = extractFlags(skill);
  for (const f of skillFlags) {
    assert.ok(flags.has(f), `SKILL.md documents unknown CLI flag "${f}"`);
  }
  for (const f of flags) {
    assert.ok(skillFlags.has(f), `SKILL.md is missing dist/cli.js flag "${f}"`);
  }
  for (const cmd of commands) {
    assert.match(skill, new RegExp(`vibecode-anything ${cmd}\\b`), `SKILL.md missing command "${cmd}"`);
  }
  for (const mcpItem of [
    "vibecode_discover",
    "vibecode_lock",
    "vibecode_ingest",
    "vibecode_verify",
    "vibecode_diagnose",
    "vibecode_flake",
    "vibecode_report",
    "vibecode_status",
    "vibecode_diff",
    "vibecode_doctor",
    "noDefaultProbes",
    "device",
    "test",
    "android",
    "serve",
    "waitOn",
    "serveTimeoutMs",
    "asyncapi",
    "proto",
    "openrpc",
    "vibecode://contract",
    "vibecode://spec",
    "vibecode://last-report",
    "vibecode://report"
  ]) {
    assert.ok(skill.includes(mcpItem), `SKILL.md missing MCP surface "${mcpItem}"`);
  }
  for (const proto of ["asyncapi", "proto", "openrpc"]) {
    assert.ok(readme.includes(proto), `README.md missing protocol "${proto}"`);
  }
});

/* ---------------------------------------------------------------- *
 * 3. src/setup/index.ts hardening & invariant checks
 * ---------------------------------------------------------------- */

test("setup rejects non-object JSON roots, invalid mcpServers, and invalid JSON without partial writes", async () => {
  assert.deepEqual(SUPPORTED_CLIENTS, ["claude-code", "cursor", "antigravity", "codex", "opencode", "windsurf", "cline"]);

  for (const payload of ["[1, 2, 3]\n", '"just-a-string"\n', "42\n", "null\n", "{ broken json"]) {
    const cwd = tempDir("vibecode-setup-nonobj-cwd-");
    const homeDir = tempDir("vibecode-setup-nonobj-home-");
    try {
      fs.mkdirSync(path.join(cwd, ".cursor"), { recursive: true });
      const cursorMcp = path.join(cwd, ".cursor", "mcp.json");
      fs.writeFileSync(cursorMcp, payload, "utf8");

      await assert.rejects(
        () => runSetup({ cwd, homeDir }),
        (err) => {
          const e = err as { code?: string; message: string };
          return e.code === "CONFIG_INVALID" && /Refusing to overwrite/.test(e.message);
        }
      );

      // Corrupt file is untouched and earlier claude-code files were not partially written.
      assert.equal(fs.readFileSync(cursorMcp, "utf8"), payload);
      assert.equal(fs.existsSync(path.join(cwd, ".mcp.json")), false);
      assert.equal(fs.existsSync(path.join(cwd, ".claude")), false);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  }

  // Non-object mcpServers property is also rejected safely
  const cwd = tempDir("vibecode-setup-badservers-cwd-");
  const homeDir = tempDir("vibecode-setup-badservers-home-");
  try {
    const mcpFile = path.join(cwd, ".mcp.json");
    const badServers = JSON.stringify({ mcpServers: ["not-an-object"] }, null, 2) + "\n";
    fs.writeFileSync(mcpFile, badServers, "utf8");
    await assert.rejects(
      () => runSetup({ cwd, homeDir, clients: ["claude-code"] }),
      (err) => {
        const e = err as { code?: string; message: string };
        return e.code === "CONFIG_INVALID" && /mcpServers/.test(e.message);
      }
    );
    assert.equal(fs.readFileSync(mcpFile, "utf8"), badServers);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("setup handles empty config files cleanly and reports accurate summary counts", async () => {
  const cwd = tempDir("vibecode-setup-summary-cwd-");
  const homeDir = tempDir("vibecode-setup-summary-home-");
  try {
    fs.writeFileSync(path.join(cwd, ".mcp.json"), "   \n", "utf8");

    const dry = await runSetup({ cwd, homeDir, dryRun: true });
    assert.deepEqual(dry.summary, { created: 5, updated: 1, unchanged: 0, written: 0, warnings: 0 });
    assert.deepEqual(dry.written, []);

    const first = await runSetup({ cwd, homeDir });
    assert.equal(first.written.length, 6);
    assert.deepEqual(first.summary, { created: 5, updated: 1, unchanged: 0, written: 6, warnings: 0 });

    const second = await runSetup({ cwd, homeDir });
    assert.equal(second.written.length, 0);
    assert.deepEqual(second.summary, { created: 0, updated: 0, unchanged: 6, written: 0, warnings: 0 });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
