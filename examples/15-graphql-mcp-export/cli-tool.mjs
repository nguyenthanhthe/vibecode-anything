#!/usr/bin/env node

const VERSION = "1.4.0";

const RELEASES = [
  { id: "rel-42", tag: "v2.4.0", name: "Equinox", channel: "stable", published: true },
  { id: "rel-41", tag: "v2.3.1", name: "Drift", channel: "stable", published: true },
  { id: "rel-43", tag: "v2.5.0-beta.1", name: "Solstice Preview", channel: "beta", published: false },
  { id: "rel-44", tag: "v2.6.0-canary.2", name: "Aurora Nightly", channel: "canary", published: false }
];

const VALID_CHANNELS = new Set(["stable", "beta", "canary"]);
const SEMVER_RE = /^v(\d+)\.(\d+)\.(\d+)(?:-([a-z]+)\.\d+)?$/;

function printRootHelp() {
  process.stdout.write(
    [
      "Usage: release-cli <command> [options]",
      "",
      "Deterministic local release inspection CLI for examples/15-graphql-mcp-export.",
      "",
      "Commands:",
      "  list   List catalog releases filtered by channel",
      "  check  Validate a semantic release tag and detect its channel",
      "",
      "Options:",
      "  --channel <name>  Filter releases by channel (stable, beta, canary)",
      "  --tag <semver>    Semantic release tag to validate (e.g. v2.4.0)",
      "  --json            Emit machine-readable JSON output",
      "  --version         Print CLI version",
      "  -h, --help        Show help",
      ""
    ].join("\n")
  );
}

function printListHelp() {
  process.stdout.write(
    [
      "Usage: release-cli list [--channel <stable|beta|canary>] [--json]",
      "",
      "Options:",
      "  --channel <name>  Channel filter (default: stable)",
      "  --json            Emit JSON payload",
      "  -h, --help        Show help",
      ""
    ].join("\n")
  );
}

function printCheckHelp() {
  process.stdout.write(
    [
      "Usage: release-cli check --tag <semver> [--json]",
      "",
      "Options:",
      "  --tag <semver>    Release tag such as v2.4.0 or v2.5.0-beta.1",
      "  --json            Emit JSON payload",
      "  -h, --help        Show help",
      ""
    ].join("\n")
  );
}

function fail(message, code = 2) {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(code);
}

function runList(rest) {
  let channel = "stable";
  let asJson = false;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--help" || token === "-h") {
      printListHelp();
      return;
    }
    if (token === "--json") {
      asJson = true;
      continue;
    }
    if (token === "--channel") {
      const next = rest[i + 1];
      if (!next || next.startsWith("-")) {
        fail("Missing value for --channel");
      }
      channel = next;
      i += 1;
      continue;
    }
    if (token.startsWith("--channel=")) {
      const value = token.slice("--channel=".length);
      if (!value) fail("Missing value for --channel");
      channel = value;
      continue;
    }
    fail(`Unknown flag for list: ${token}`);
  }

  if (!VALID_CHANNELS.has(channel)) {
    fail(`Invalid channel "${channel}"; expected stable, beta, or canary`);
  }

  const items = RELEASES.filter((r) => r.channel === channel);
  if (asJson) {
    process.stdout.write(
      JSON.stringify({ ok: true, command: "list", channel, count: items.length, items }) + "\n"
    );
    return;
  }

  for (const item of items) {
    process.stdout.write(`${item.tag}  ${item.channel}  ${item.name}\n`);
  }
}

function runCheck(rest) {
  let tag = "";
  let asJson = false;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--help" || token === "-h") {
      printCheckHelp();
      return;
    }
    if (token === "--json") {
      asJson = true;
      continue;
    }
    if (token === "--tag") {
      const next = rest[i + 1];
      if (!next || next.startsWith("-")) {
        fail("Missing value for --tag");
      }
      tag = next;
      i += 1;
      continue;
    }
    if (token.startsWith("--tag=")) {
      const value = token.slice("--tag=".length);
      if (!value) fail("Missing value for --tag");
      tag = value;
      continue;
    }
    if (token.startsWith("-")) {
      fail(`Unknown flag for check: ${token}`);
    }
    tag = token;
  }

  if (!tag) {
    fail("Missing required --tag <semver>");
  }

  const match = SEMVER_RE.exec(tag);
  if (!match) {
    fail(`Invalid semver tag "${tag}"`, 1);
  }

  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  const channel = match[4] && VALID_CHANNELS.has(match[4]) ? match[4] : "stable";

  if (asJson) {
    process.stdout.write(
      JSON.stringify({ ok: true, command: "check", tag, major, minor, patch, channel }) + "\n"
    );
    return;
  }

  process.stdout.write(`valid ${tag} (${channel})\n`);
}

const argv = process.argv.slice(2);

if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
  printRootHelp();
  process.exit(0);
}

if (argv[0] === "--version") {
  process.stdout.write(`release-cli ${VERSION}\n`);
  process.exit(0);
}

const [subcommand, ...rest] = argv;
if (subcommand === "list") {
  runList(rest);
} else if (subcommand === "check") {
  runCheck(rest);
} else if (subcommand.startsWith("-")) {
  fail(`Unknown flag: ${subcommand}`);
} else {
  fail(`Unknown subcommand: ${subcommand}`);
}
