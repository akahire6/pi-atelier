import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = path.dirname(fileURLToPath(import.meta.url));

// Webview bundles. Two entries share chunks:
//   chat     -> the chat panel (sidebar view and editor tab)
//   settings -> the management UI (models / MCP / web search / permissions)
// The extension host reads dist/webview/.vite/manifest.json to locate the emitted files.
export default defineConfig({
  root,
  base: "./",
  plugins: [react()],
  resolve: {
    alias: { "@shared": path.join(root, "src/shared") },
  },
  build: {
    outDir: "dist/webview",
    emptyOutDir: true,
    manifest: true,
    modulePreload: false,
    // Never inline assets as data: URLs: the webview CSP (font-src / img-src = cspSource) blocks data: fonts.
    assetsInlineLimit: 0,
    sourcemap: false,
    target: "chrome130",
    rollupOptions: {
      input: {
        chat: path.join(root, "src/webview/chat/main.tsx"),
        settings: path.join(root, "src/webview/settings/main.tsx"),
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
  server: {
    port: 5199,
    strictPort: false,
  },
});
