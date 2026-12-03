import path from "node:path";
import { fileURLToPath } from "node:url";
import { render } from "./render.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const id = "03-image-pricing-card";
export const title = "Image-to-UI: 3-tier pricing card";
export const domain = "image";
export const deps = {};

export function prepare({ dir = HERE }: { dir?: string } = {}): void {
  render({ out: path.join(dir, "reference.png") });
}

export function ingestOptions({ dir = HERE }: { dir?: string } = {}) {
  return {
    domain: "image",
    source: path.join(dir, "reference.png"),
    name: id
  };
}

export function target({ dir = HERE }: { dir?: string } = {}): string {
  return path.join(dir, "reference.png");
}
