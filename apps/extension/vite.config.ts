import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import type { UserConfig } from "vite";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * Chrome needs three differently shaped bundles, so `npm run build` runs Vite once per mode.
 * `ui` goes first: it empties `dist` and copies `public/`.
 */
const configs: Record<string, UserConfig> = {
  ui: {
    base: "./",
    plugins: [react(), tailwindcss()],
    build: {
      outDir: "dist",
      emptyOutDir: true,
      modulePreload: { polyfill: false },
      rollupOptions: { input: at("sidepanel.html") },
    },
  },
  background: singleFile("src/background/index.ts", "background.js", "es"),
  // Manifest content scripts cannot use `import`, so this one must be an IIFE.
  content: singleFile("src/content/index.ts", "content.js", "iife"),
};

function singleFile(entry: string, fileName: string, format: "es" | "iife"): UserConfig {
  return {
    publicDir: false,
    build: {
      outDir: "dist",
      emptyOutDir: false,
      lib: {
        entry: at(entry),
        formats: [format],
        name: "CharViz",
        fileName: () => fileName,
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  const config = configs[mode];
  if (!config) throw new Error(`Unknown build mode "${mode}". Run "npm run build" instead.`);
  if (!/^https?:\/\/[^/\s]+/.test(loadEnv(mode, at(".")).VITE_PROXY_URL ?? "")) {
    throw new Error("Set VITE_PROXY_URL in apps/extension/.env first. See .env.example.");
  }
  return { ...config, root: at("."), build: { ...config.build, target: "chrome116" } };
});
