import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@zivatron/core": path.resolve(__dirname, "../core/src/index.ts"),
      "@zivatron/server": path.resolve(__dirname, "../server/src/index.ts")
    }
  },
  test: {
    name: "web",
    environment: "jsdom",
    globals: true,
    testTimeout: 15000,
    setupFiles: ["./test/setup.ts"],
    include: ["test/**/*.test.{ts,tsx}"]
  }
});
