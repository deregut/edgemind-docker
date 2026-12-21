import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// Unit tests for browser-side modules that don't need a DOM (e.g. src/i18n).
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: { include: ["src/**/*.test.ts"], environment: "node" },
});
