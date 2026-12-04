#!/usr/bin/env node

const VERSION = "1.0.0";

const TOPICS = [
  {
    channel: "webhooks/invoices/acme",
    group: "billing",
    method: "POST",
    expectedStatus: 202,
    description: "Invoice payment settlement webhook"
  },
  {
    channel: "webhooks/subscriptions/updated",
    group: "lifecycle",
    method: "POST",
    expectedStatus: 200,
    description: "Subscription plan change webhook"
  },
  {
    channel: "webhooks/deliveries/health",
    group: "lifecycle",
    method: "GET",
    expectedStatus: 200,
    description: "Webhook receiver liveness probe"
  }
];

const DELIVERIES = [
  {
    eventId: "EVT-1042",
    channel: "webhooks/invoices/acme",
    status: "delivered",
    httpStatus: 202,
    latencyMs: 38
  },
  {
    eventId: "EVT-2088",
    channel: "webhooks/subscriptions/updated",
    status: "delivered",
    httpStatus: 200,
    latencyMs: 24
  }
];

const VALID_GROUPS = new Set(["billing", "lifecycle"]);
const EVENT_ID_RE = /^EVT-[0-9]{4}$/;

function printRootHelp() {
  process.stdout.write(
    [
      "Usage: hooks-cli <command> [options]",
      "",
      "Deterministic local webhook topic & delivery CLI for examples/17-docs-asyncapi-export.",
      "",
      "Commands:",
      "  topics   List registered webhook channels filtered by group",
      "  inspect  Inspect a deterministic webhook delivery record",
      "",
      "Options:",
      "  --group <name>   Filter webhook topics (billing, lifecycle)",
      "  --event <id>     Event identifier to inspect (e.g. EVT-1042)",
      "  --retries <n>    Non-negative retry count (default: 0)",
      "  --json           Emit machine-readable JSON output",
      "  --version        Print CLI version",
      "  -h, --help       Show help",
      ""
    ].join("\n")
  );
}

function printTopicsHelp() {
  process.stdout.write(
    [
      "Usage: hooks-cli topics [--group <billing|lifecycle>] [--json]",
      "",
      "Options:",
      "  --group <name>  Topic group filter (default: billing)",
      "  --json          Emit JSON payload",
      "  -h, --help      Show help",
      ""
    ].join("\n")
  );
}

function printInspectHelp() {
  process.stdout.write(
    [
      "Usage: hooks-cli inspect --event <EVT-0000> [--retries <n>] [--json]",
      "",
      "Options:",
      "  --event <id>    Event identifier (e.g. EVT-1042)",
      "  --retries <n>   Non-negative retry count (default: 0)",
      "  --json          Emit JSON payload",
      "  -h, --help      Show help",
      ""
    ].join("\n")
  );
}

function fail(message, code = 2) {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(code);
}

function runTopics(rest) {
  let group = "billing";
  let asJson = false;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--help" || token === "-h") {
      printTopicsHelp();
      return;
    }
    if (token === "--json") {
      asJson = true;
      continue;
    }
    if (token === "--group") {
      const next = rest[i + 1];
      if (!next || next.startsWith("-")) fail("Missing value for --group");
      group = next;
      i += 1;
      continue;
    }
    if (token.startsWith("--group=")) {
      const value = token.slice("--group=".length);
      if (!value) fail("Missing value for --group");
      group = value;
      continue;
    }
    fail(`Unknown flag for topics: ${token}`);
  }

  if (!VALID_GROUPS.has(group)) {
    fail(`Invalid group "${group}"; expected billing or lifecycle`);
  }

  const items = TOPICS.filter((item) => item.group === group);
  if (asJson) {
    process.stdout.write(
      JSON.stringify({ ok: true, command: "topics", group, count: items.length, items }) + "\n"
    );
    return;
  }

  for (const item of items) {
    process.stdout.write(`${item.method}  /${item.channel}  (${item.expectedStatus})  ${item.description}\n`);
  }
}

function runInspect(rest) {
  let eventId = "";
  let retries = 0;
  let asJson = false;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--help" || token === "-h") {
      printInspectHelp();
      return;
    }
    if (token === "--json") {
      asJson = true;
      continue;
    }
    if (token === "--event") {
      const next = rest[i + 1];
      if (!next || next.startsWith("-")) fail("Missing value for --event");
      eventId = next;
      i += 1;
      continue;
    }
    if (token.startsWith("--event=")) {
      const value = token.slice("--event=".length);
      if (!value) fail("Missing value for --event");
      eventId = value;
      continue;
    }
    if (token === "--retries") {
      const next = rest[i + 1];
      if (!next || !/^\d+$/.test(next)) fail("Invalid non-negative integer for --retries");
      retries = Number.parseInt(next, 10);
      i += 1;
      continue;
    }
    if (token.startsWith("--retries=")) {
      const value = token.slice("--retries=".length);
      if (!value || !/^\d+$/.test(value)) fail("Invalid non-negative integer for --retries");
      retries = Number.parseInt(value, 10);
      continue;
    }
    if (token.startsWith("-")) {
      fail(`Unknown flag for inspect: ${token}`);
    }
    eventId = token;
  }

  if (!eventId) fail("Missing required --event <EVT-0000>");
  if (!EVENT_ID_RE.test(eventId)) fail(`Invalid event "${eventId}"; expected format EVT-0000`, 1);

  const record = DELIVERIES.find((item) => item.eventId === eventId);
  if (!record) fail(`Unknown event "${eventId}"`, 1);

  if (asJson) {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        command: "inspect",
        eventId: record.eventId,
        channel: record.channel,
        status: record.status,
        httpStatus: record.httpStatus,
        retries,
        latencyMs: record.latencyMs + retries * 15
      }) + "\n"
    );
    return;
  }

  process.stdout.write(
    `${record.eventId}  /${record.channel}  ${record.status}  http=${record.httpStatus}  retries=${retries}\n`
  );
}

const argv = process.argv.slice(2);

if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
  printRootHelp();
  process.exit(0);
}

if (argv[0] === "--version") {
  process.stdout.write(`hooks-cli ${VERSION}\n`);
  process.exit(0);
}

const [subcommand, ...rest] = argv;
if (subcommand === "topics") {
  runTopics(rest);
} else if (subcommand === "inspect") {
  runInspect(rest);
} else if (subcommand.startsWith("-")) {
  fail(`Unknown flag: ${subcommand}`);
} else {
  fail(`Unknown subcommand: ${subcommand}`);
}
