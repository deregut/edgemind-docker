import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["test/**/*.test.ts"], setupFiles: ["test/setup-locale.ts"], testTimeout: 30_000, hookTimeout: 60_000, fileParallelism: true },
});
