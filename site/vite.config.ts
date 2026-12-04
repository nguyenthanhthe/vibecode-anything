import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SITE_URL = "https://nguyenthanhthe.github.io/vibecode-anything/";

function normalizeBasePath(raw: string | undefined): string {
  const trimmed = (raw ?? "/").trim();
  if (!trimmed || trimmed === "/") {
    return "/";
  }
  return `/${trimmed.replace(/^\/+|\/+$/g, "")}/`;
}

function normalizeSiteUrl(raw: string | undefined): string {
  const trimmed = (raw ?? DEFAULT_SITE_URL).trim() || DEFAULT_SITE_URL;
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}

function vibecodePagesPlugin(basePath: string, siteUrl: string): Plugin {
  let resolvedOutDir = path.resolve(__dirname, "dist");
  return {
    name: "vibecode-pages-meta-and-demo",
    configResolved(config) {
      resolvedOutDir = path.resolve(config.root, config.build.outDir);
    },
    transformIndexHtml(html) {
      return html
        .replace(/__VITE_SITE_URL__/g, siteUrl)
        .replace(/__VITE_BASE_PATH__/g, basePath);
    },
    closeBundle() {
      const srcDemo = path.resolve(__dirname, "../docs/demo/index.html");
      if (!fs.existsSync(srcDemo)) {
        throw new Error(`Missing visual proof demo at ${srcDemo}`);
      }
      const destDemoDir = path.join(resolvedOutDir, "demo");
      fs.mkdirSync(destDemoDir, { recursive: true });
      fs.copyFileSync(srcDemo, path.join(destDemoDir, "index.html"));
    },
  };
}

const basePath = normalizeBasePath(process.env.VITE_BASE_PATH);
const siteUrl = normalizeSiteUrl(process.env.VITE_SITE_URL);

export default defineConfig({
  base: basePath,
  define: {
    __SITE_URL__: JSON.stringify(siteUrl),
  },
  plugins: [react(), tailwindcss(), vibecodePagesPlugin(basePath, siteUrl)],
  build: {
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/three")) {
            return "three";
          }
          if (id.includes("node_modules/gsap")) {
            return "gsap";
          }
          if (id.includes("node_modules/motion") || id.includes("node_modules/framer-motion")) {
            return "motion";
          }
          if (
            id.includes("node_modules/react/") ||
            id.includes("node_modules/react-dom/") ||
            id.includes("node_modules/scheduler/")
          ) {
            return "react-vendor";
          }
          return undefined;
        },
      },
    },
  },
});
