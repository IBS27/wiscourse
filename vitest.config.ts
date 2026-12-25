import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: {
    include: ["tests/**/*.test.{ts,tsx}"],
    // The default is one worker per core. Several agents share one 16-core
    // machine, and four workers use about 40% less memory for ~1 s more.
    maxWorkers: 4,
    // Tests load Convex modules on first use, so a busy machine can push a
    // healthy test past the 5s default.
    testTimeout: 30_000,
  },
});
