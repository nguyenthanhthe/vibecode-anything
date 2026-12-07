# Programmatic TypeScript / ESM SDK Guide (`v0.6.0`)

`vibecode-anything` exports a zero-dependency ESM + TypeScript SDK alongside its 9-verb CLI and 6-tool stdio MCP server.

> [!NOTE]
> In `v0.6.0` (agent-first slimdown), legacy exporters, mock server, contract merge/lint, badge/PR/SARIF/JUnit formatters, and HTML report writers were removed. All verification reports are structured JSON (`ParityReport`, saved to `.vibecode/last-report.json`).

## Installation & Entry Points

Requires **Node.js `>=20.0.0`** (`"type": "module"`). Zero runtime dependencies.

```bash
npm install vibecode-anything
```

| Subpath | Target | Purpose |
| :--- | :--- | :--- |
| `"vibecode-anything"` (`"."`) | `./dist/index.js` + `./dist/index.d.ts` | Programmatic ESM + TypeScript SDK |
| `"vibecode-anything/cli"` (`"./cli"`) | `./dist/cli.js` | Compiled CLI entrypoint |

## End-to-End Pipeline Example

```ts
import path from "node:path";
import {
  detectDomain,
  ingest,
  makeDefaultContract,
  validateContract,
  writeContract,
  readContract,
  writeSpecFile,
  verifyContract,
  writeLastReport,
  formatPrettyReport,
  type ContractV02,
  type OracleContext
} from "vibecode-anything";

const cwd = path.resolve("./my-service");
const source = "http://127.0.0.1:4000";

// 1. Ingest live reference into visible invariants + external vault holdouts
const ingested = await ingest({
  domain: detectDomain(source),
  source,
  cwd
});

// 2. Build, validate, and persist .vibecode/contract.json + ~/.vibecode-vault/<hash>/holdouts.json
const contract: ContractV02 = makeDefaultContract({
  name: "my-service",
  domain: ingested.domain,
  source
});
contract.target.sources = ingested.sources;
contract.artifacts = ingested.artifacts;
contract.invariants = ingested.invariants;

const validation = validateContract(contract);
if (!validation.ok) {
  throw new Error(`Invalid contract: ${JSON.stringify(validation.errors)}`);
}

writeContract(contract, cwd, { force: true, replaceHoldouts: true });
const visible = readContract(cwd);
writeSpecFile(cwd, { contract: visible });

// 3. Verify candidate rebuild against visible invariants + isolated vault holdouts
const ctx: OracleContext = {
  target: "http://127.0.0.1:4001",
  cwd,
  contract: visible,
  concurrency: 4,
  strict: true,
  useCache: true
};
const report = await verifyContract(visible, ctx);
writeLastReport(report, cwd);
console.log(formatPrettyReport(report));
```

## Core Export Groups (`src/index.ts`)

- **Ingestors:** `detectDomain`, `getIngestor`, `ingest`, `listDomains`, `ingestMcp`, `ingestStream`, `parseMcpProbeSpec`, `parseStreamProbeSpec`
- **Oracles & Anti-Cheat:** `getOracle`, `verifyContract`, `verifyInvariant`, `verifyMcpProtocol`, `verifyHttpWorkflow`, `verifyHttpStream`, `verifyWsProtocol`, `verifyPerfBudget`, `verifyUiStates`, `evaluateAntiCheat`, `redactHoldoutResult`, `scoreReport`
- **Refactor Lock & Live Compare:** `lockProject`, `checkLockStatus`, `compareLiveTargets`, `VALID_COMPARE_NORMALIZE_MODES`
- **Closed-Loop Runner & Diagnostics:** `runClosedLoop`, `diagnoseReport`, `formatPrettyReport`, `buildGoldfishPrompt`, `invokeAgent`
- **Storage, Schema & Security:** `makeDefaultContract`, `validateContract`, `readContract`, `readHoldouts`, `writeContract`, `writeLastReport`, `writeSpecFile`, `parseYaml`, `redactRuntimeVarsDeep`
- **Adapters & Built-in CDP:** `loadPlaywright`, `launchBrowser`, `findSystemBrowser`, `probeAdapters`
- **CLI Spawning:** resolve the bundled CLI path via `fileURLToPath(import.meta.resolve("vibecode-anything/cli"))`.
