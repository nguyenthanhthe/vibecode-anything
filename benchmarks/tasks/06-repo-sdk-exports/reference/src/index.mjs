import { clamp } from "./helpers.mjs";

export const SDK_VERSION = "1.0.0";

export function createClient(options = {}) {
  return new MetricsClient(options);
}

export class MetricsClient {
  constructor(options = {}) {
    this.timeoutMs = clamp(options.timeoutMs ?? 5000, 100, 60000);
  }

  ping() {
    return { ok: true, version: SDK_VERSION, timeoutMs: this.timeoutMs };
  }
}

export { clamp } from "./helpers.mjs";
export default createClient;
