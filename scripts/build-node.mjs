// Node / Docker target (Hugging Face Docker Space): bundles server/src/node-main.ts into dist/node-main.mjs.
// The Dockerfile runs `npm run build:node` (migrations embedded, web/dist built, then this) and starts
// `node dist/node-main.mjs`, which serves web/dist and /api on one port.
import { build } from "esbuild";

await build({
  entryPoints: { "node-main": "server/src/node-main.ts" },
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  legalComments: "none",
  logLevel: "warning",
  external: ["pg-native"],
  // CommonJS dependencies (pg …) call require(): give the ESM bundle one.
  banner: { js: "import { createRequire as __emCreateRequire } from 'node:module'; const require = __emCreateRequire(import.meta.url);" },
});
console.log("node bundle: dist/node-main.mjs");
