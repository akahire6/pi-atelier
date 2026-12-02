import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));

// End-to-end tests: a real Pi process (the pinned devDependency) talking to the
// scripted mock LLM server in test/mocks. No real model and no real ~/.pi/agent.
export default defineConfig({
  resolve: {
    alias: {
      "@shared": path.join(root, "src/shared"),
      vscode: path.join(root, "test/mocks/vscode.ts"),
    },
  },
  test: {
    include: ["test/e2e/**/*.test.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    pool: "forks",
  },
});
