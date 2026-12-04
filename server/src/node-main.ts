/**
 * Node / Docker entry (Hugging Face Docker Space): `node dist/node-main.mjs` (bundled by scripts/build-node.mjs) or
 * `npx tsx server/src/node-main.ts` from the repo root.
 *
 *   PORT                          listen port (default 7860, the HF Space app_port)
 *   HOST                          listen address (default 0.0.0.0)
 *   EDGEMIND_STATIC_DIR           built SPA (default: web/dist next to the bundle / repo root)
 *   EDGEMIND_TICK_INTERVAL_SEC    in-process scheduler tick (default 60; 0 = off)
 *   + the usual DATABASE_URL, S3_*, ENCRYPTION_KEY, JWT_SECRET, and the EDGEMIND_* knobs read by platform/node.ts.
 */
import { serve } from "@hono/node-server";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createNodeServer } from "./platform/node";

const here = dirname(fileURLToPath(import.meta.url));
const staticDir =
  process.env.EDGEMIND_STATIC_DIR ??
  [resolve(here, "../web/dist"), resolve(here, "../../web/dist"), resolve(process.cwd(), "web/dist")].find((d) => existsSync(resolve(d, "index.html"))) ??
  null;
const port = Number(process.env.PORT) || 7860;
const host = process.env.HOST || "0.0.0.0";

const server = createNodeServer({ staticDir });
if (!staticDir) console.warn("[edgemind] web/dist not found: serving the API only (set EDGEMIND_STATIC_DIR)");

const http = serve({ fetch: server.fetch, port, hostname: host }, (i) => {
  console.log(`[edgemind] node platform listening on http://${host}:${i.port} (static: ${staticDir ?? "none"}; local_exec: ${server.platform.features?.localExec ? "on" : "off"}; stdio MCP: ${server.platform.features?.stdioMcp ? "on" : "off"})`);
});

// In-process scheduler: the same dispatcher external crons call. Idle ticks only read the S3 hint (Neon stays asleep).
const tickSec = Number(process.env.EDGEMIND_TICK_INTERVAL_SEC ?? 60);
let ticking = false;
const timer = tickSec > 0
  ? setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try {
      const res = await server.tick(`http://127.0.0.1:${port}`);
      if (res.status >= 400) console.warn("[edgemind] scheduler tick", res.status, (await res.text().catch(() => "")).slice(0, 300));
      else await res.body?.cancel().catch(() => {});
    } catch (e) {
      console.error("[edgemind] scheduler tick failed", e);
    } finally {
      ticking = false;
    }
  }, Math.max(10, tickSec) * 1000)
  : null;

const shutdown = (sig: string) => {
  console.log(`[edgemind] ${sig}: shutting down`);
  if (timer) clearInterval(timer);
  server.close();
  http.close();
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
