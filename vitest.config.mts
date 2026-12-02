import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));

// Unit tests. Default environment is Node; webview tests opt into a DOM with
// a `// @vitest-environment happy-dom` docblock at the top of the file.
// Host modules that import `vscode` get the minimal stub in test/mocks/vscode.ts.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@shared": path.join(root, "src/shared"),
      vscode: path.join(root, "test/mocks/vscode.ts"),
    },
  },
  test: {
    include: ["src/**/*.test.{ts,tsx}", "test/unit/**/*.test.ts"],
    environment: "node",
    restoreMocks: true,
    testTimeout: 10_000,
  },
});
