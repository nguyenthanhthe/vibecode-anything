import type { DomainKey } from "./playgroundData";

export type QuickstartPresetId =
  | "brownfield-test"
  | "api-contract-mock"
  | "ai-holdout-gate"
  | "android-adb";

export interface QuickstartPreset {
  id: QuickstartPresetId;
  role: string;
  title: string;
  summary: string;
  command: string;
  domain: DomainKey;
  domainLabel: string;
  badge: string;
}

export const QUICKSTART_PRESETS: QuickstartPreset[] = [
  {
    id: "brownfield-test",
    role: "Brownfield Refactor",
    title: "Brownfield Test Suite",
    summary:
      "Wrap any existing test command once with zero flag injection, strip volatile timings, and gate regressions under --strict.",
    command:
      'vibecode-anything ingest --domain test --source "npm test" --force && vibecode-anything verify --target "npm test" --strict',
    domain: "test",
    domainLabel: "Test Runner",
    badge: "--domain test",
  },
  {
    id: "api-contract-mock",
    role: "Backend & API",
    title: "API Contract + Mock",
    summary:
      "Compile OpenAPI/YAML into a deterministic contract and boot a zero-secret, holdout-safe mock server in one loop.",
    command:
      "vibecode-anything ingest --source ./petstore.yaml --base-url http://127.0.0.1:3000 --force && vibecode-anything mock --port 4010 --dry-run --pretty",
    domain: "openapi",
    domainLabel: "REST / OpenAPI",
    badge: "OpenAPI + Mock",
  },
  {
    id: "ai-holdout-gate",
    role: "AI Agent Loop",
    title: "AI Holdout Gate",
    summary:
      "Verify lockfile SHA-256 integrity, then drive fresh-context Goldfish iterations against hidden ~/.vibecode-vault/ holdouts.",
    command:
      'vibecode-anything lock --check --pretty && vibecode-anything run --target "node ./candidate.js" --agent claude --max-iterations 5 --cache --strict',
    domain: "cli",
    domainLabel: "CLI Tool",
    badge: "Anti-Cheat + Vault",
  },
  {
    id: "android-adb",
    role: "Mobile & Emulator",
    title: "Android ADB App",
    summary:
      "Launch on emulator/device via ADB, assert pidof + zero AndroidRuntime:E crashes, and check UIAutomator + screencap parity.",
    command:
      "vibecode-anything ingest --domain android --source com.example.app/.MainActivity --device emulator-5554 --force && vibecode-anything verify --target com.example.app/.MainActivity --device emulator-5554 --strict",
    domain: "android",
    domainLabel: "Android ADB",
    badge: "--domain android",
  },
];
