import path from "node:path";
import { fileURLToPath } from "node:url";
import { render } from "./render.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const id = "04-video-modal-wizard";
export const title = "Video-to-Flow: 4-state onboarding modal";
export const domain = "video";
export const deps = {};

export function prepare({ dir = HERE }: { dir?: string } = {}): void {
  render({ dir: path.join(dir, "frames") });
}

export function ingestOptions({ dir = HERE }: { dir?: string } = {}) {
  return {
    domain: "video",
    source: path.join(dir, "frames"),
    name: id
  };
}

export function target({ dir = HERE }: { dir?: string } = {}): string {
  return path.join(dir, "frames");
}
