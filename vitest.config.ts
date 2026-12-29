import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    maxWorkers: 6,
    projects: [
      "packages/core/vitest.config.ts",
      "packages/server/vitest.config.ts",
      "packages/web/vitest.config.ts"
    ]
  }
});
