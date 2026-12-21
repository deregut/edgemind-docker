/**
 * Long-running Node server (orkestr.eu, pxxl.app, Render, Fly, a VPS, Docker, a Hugging Face Docker Space …): ONE
 * process on ONE port serving the built SPA (web/dist, SPA fallback to index.html), /api, /healthz and the A2A Agent
 * Card. Entry: node/server.ts → build-out/node/server.mjs (`npm start`).
 *
 * Differences from the serverless targets:
 *  - No platform wall-clock cap: chat segments run up to EDGEMIND_SEGMENT_SECONDS (default 600) before the usual
 *    `continue` hand-off; background runs and internal jobs execute in-process with a generous budget.
 *  - Scheduler: an in-process interval calls the existing dispatcher (POST /api/cron/tick, internal HMAC token) every
 *    minute (EDGEMIND_SCHEDULER=off disables it). A sleeping host (HF Space idle) runs nothing, so an external cron
 *    should also hit /api/cron/tick to wake it.
 *  - edgemind-docker additions: the local_exec tool (python / node / bash subprocess) and stdio MCP servers, both
 *    opt-out via env (EDGEMIND_LOCAL_EXEC, EDGEMIND_STDIO_MCP); x-forwarded-proto restored behind a TLS proxy.
 * Database: Neon HTTP driver for *.neon.tech URLs (or EDGEMIND_DB_DRIVER=neon), node-postgres (TCP pool) otherwise.
 */
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp } from "../app";
import type { AppDeps, Platform } from "../context";
import { createNeonDatabase, type Database } from "../db/client";
import { createPgDatabase } from "../db/node-pg";
import { ENV_KEYS, OPTIONAL_ENV_KEYS } from "../env";
import { builtinRegistry } from "../agent/tools";
import { codeRunTool } from "../tools/code";
import { useNodeQuickJS } from "../sandbox/quickjs-node";
import { cronInternalToken } from "../routes/schedules";
import { createLocalExecTool, type LocalExecConfig } from "../tools/local-exec";
import { setStdioMcpLauncher } from "../mcp/service";
import { createStdioLauncher } from "../mcp/stdio";
import { rewriteWellKnown, WELL_KNOWN_CARD } from "../a2a/server";
import { lmsg, pz } from "../i18n";

export interface NodeServerOptions {
  /** Process environment to read (default process.env). Only ENV_KEYS / OPTIONAL_ENV_KEYS reach the app. */
  env?: Record<string, string | undefined>;
  /** Built SPA directory (web/dist). null = API only. */
  staticDir?: string | null;
  /** Overrides (tests): database factory, outbound fetch, S3 fetch, agent tuning. */
  deps?: Partial<AppDeps>;
}

export interface StartNodeServerOptions {
  port?: number;
  host?: string;
  /** Folder with the built frontend (index.html). Default: $STATIC_DIR / $EDGEMIND_STATIC_DIR or ./web/dist. */
  staticDir?: string;
  env?: Record<string, string | undefined>;
}

const flag = (v: string | undefined, def: boolean) => (v === undefined || v === "" ? def : !/^(0|false|no|off)$/i.test(v.trim()));
const num = (v: string | undefined, def: number) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : def);

export function nodeDatabase(env: Record<string, string | undefined>) {
  return (url: string): Database => {
    const driver = (env.EDGEMIND_DB_DRIVER ?? "").toLowerCase();
    return driver === "neon" || (driver !== "pg" && /\.neon\.tech(:|\/|$)/.test(new URL(url).host + "/"))
      ? createNeonDatabase(url)
      : createPgDatabase(url, { max: Number(env.PG_POOL_MAX) || 5 });
  };
}

/** Streamed segment budget: EDGEMIND_SEGMENT_SECONDS, 30–3600 s, default 600 s (EDGEMIND_SEGMENT_SOFT_SEC: old name). */
export function nodeSegmentBudget(env: Record<string, string | undefined>) {
  const s = Number(env.EDGEMIND_SEGMENT_SECONDS ?? env.EDGEMIND_SEGMENT_SOFT_SEC);
  const softMs = Number.isFinite(s) && s >= 30 ? Math.min(s, 3600) * 1000 : 600_000;
  return { softMs };
}

/** Platform hooks for a long-lived Node process (no wall-clock cap, in-process background runs). */
export function nodePlatform(env: Record<string, string | undefined> = process.env): Platform {
  return {
    name: "node",
    // A streamed segment ends (page continues it) after this; nothing aborts in-flight work.
    segment: nodeSegmentBudget(env),
    // Background runs drive in-process, chained by routes/chat.ts until they leave `paused`.
    background: { softMs: num(env.EDGEMIND_BACKGROUND_SOFT_SEC, 6 * 3600) * 1000 },
    features: { localExec: flag(env.EDGEMIND_LOCAL_EXEC, true), stdioMcp: flag(env.EDGEMIND_STDIO_MCP, true) },
  };
}

export function localExecConfig(env: Record<string, string | undefined>): LocalExecConfig {
  return {
    ...(env.EDGEMIND_EXEC_DIR ? { rootDir: env.EDGEMIND_EXEC_DIR } : {}),
    defaultTimeoutSec: num(env.EDGEMIND_EXEC_TIMEOUT_SEC, 60),
    maxTimeoutSec: num(env.EDGEMIND_EXEC_MAX_TIMEOUT_SEC, 900),
    memoryMb: num(env.EDGEMIND_EXEC_MEMORY_MB, 2048),
  };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".avif": "image/avif", ".woff": "font/woff", ".woff2": "font/woff2",
  ".ttf": "font/ttf", ".otf": "font/otf", ".txt": "text/plain; charset=utf-8", ".xml": "application/xml", ".wasm": "application/wasm",
  ".zip": "application/zip", ".whl": "application/octet-stream", ".tar": "application/x-tar", ".gz": "application/gzip",
};

/** Static files from `root` (no traversal), SPA fallback to index.html for navigations. null = not handled. */
export async function serveStatic(root: string, req: Request): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "HEAD") return null;
  const url = new URL(req.url);
  let rel: string;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  if (rel.includes("\0")) return new Response("Bad Request", { status: 400 });
  const base = resolve(root);
  const send = async (abs: string, fallback: boolean): Promise<Response | null> => {
    const s = await stat(abs).catch(() => null);
    if (!s?.isFile()) return null;
    const body = req.method === "HEAD" ? null : await readFile(abs);
    const name = abs.slice(base.length);
    const cache = fallback || name.endsWith(".html") || /\/(sw|service-worker|registerSW)\.js$/.test(name) || name.endsWith(".webmanifest")
      ? "no-cache"
      : name.startsWith(`${sep}assets${sep}`) ? "public, max-age=31536000, immutable" : "public, max-age=3600";
    return new Response(body, { headers: { "content-type": MIME[extname(abs).toLowerCase()] ?? "application/octet-stream", "content-length": String(s.size), "cache-control": cache } });
  };
  const abs = resolve(join(base, rel));
  if (abs !== base && !abs.startsWith(base + sep)) return new Response("Not Found", { status: 404 });
  const direct = await send(abs === base ? join(base, "index.html") : abs, false);
  if (direct) return direct;
  const dirIndex = await send(join(abs, "index.html"), false);
  if (dirIndex) return dirIndex;
  // SPA routes (/c/123, /settings …): anything that is not a missing asset file gets index.html.
  if (extname(rel) && !rel.endsWith(".html")) return new Response("Not Found", { status: 404 });
  return send(join(base, "index.html"), true);
}

export function createNodeServer(opts: NodeServerOptions = {}) {
  const penv = opts.env ?? process.env;
  useNodeQuickJS();
  const platform = nodePlatform(penv);
  let tools = opts.deps?.tools;
  if (!tools) {
    tools = builtinRegistry();
    if (platform.features?.localExec) {
      tools.register(createLocalExecTool(localExecConfig(penv)));
      // Point the model at the server-side runtime where code_run's browser Python falls short.
      tools.register({
        ...codeRunTool,
        description: pz("prompt.tools.localExec.codeRunWithHint", { base: lmsg("prompt.tools.code.runCodeForCalculationsData"), hint: lmsg("prompt.tools.localExec.codeRunHint") }),
        clientUnavailable: pz("prompt.tools.localExec.pythonUseLocalExec"),
      });
    }
  }
  if (platform.features?.stdioMcp) setStdioMcpLauncher(createStdioLauncher(penv.EDGEMIND_MCP_DIR ? { rootDir: penv.EDGEMIND_MCP_DIR } : {}));
  const app = createApp({ getDatabase: (e) => nodeDatabase(penv)(e.DATABASE_URL), platform, ...opts.deps, tools });
  // Stable object identity: env validation is cached per object.
  const appEnv: Record<string, unknown> = Object.fromEntries([...ENV_KEYS, ...OPTIONAL_ENV_KEYS].map((k) => [k, penv[k]]));
  const staticDir = opts.staticDir === undefined ? null : opts.staticDir;

  /** Behind a TLS-terminating proxy (HF Spaces): restore https so the CSRF Origin check and Secure cookies match. */
  const fixProto = (req: Request): Request => {
    const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
    const url = new URL(req.url);
    if (proto !== "https" || url.protocol !== "http:") return req;
    url.protocol = "https:";
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    return new Request(url, { method: req.method, headers: req.headers, body: hasBody ? req.body : undefined, duplex: "half", signal: req.signal } as RequestInit);
  };

  async function fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path === "/healthz") return new Response("ok", { headers: { "content-type": "text/plain; charset=utf-8" } });
    if (path === "/api" || path.startsWith("/api/")) return app.fetch(fixProto(req), appEnv);
    if (WELL_KNOWN_CARD.includes(path) && (req.method === "GET" || req.method === "HEAD")) return app.fetch(rewriteWellKnown(fixProto(req)), appEnv); // the A2A Agent Card
    if (staticDir) {
      const r = await serveStatic(staticDir, req);
      if (r) return r;
    }
    return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  }

  /** One scheduler tick, in-process (same path as Netlify's scheduled function: internal HMAC token). */
  async function tick(origin: string): Promise<Response> {
    const secret = String(appEnv.JWT_SECRET || "unset"); // unset → 503 env_invalid before the token is checked
    const req = new Request(`${origin.replace(/\/$/, "")}/api/cron/tick`, {
      method: "POST",
      headers: { "x-edgemind-cron": await cronInternalToken(secret), "x-edgemind-cron-source": "node-interval" },
    });
    return app.fetch(req, appEnv);
  }

  return { app, platform, fetch, tick, appEnv, close: () => setStdioMcpLauncher(null) };
}

/** Built SPA next to the bundle / repo root, or $STATIC_DIR / $EDGEMIND_STATIC_DIR. null = not found (API only). */
function findStaticDir(penv: Record<string, string | undefined>): string | null {
  const given = penv.STATIC_DIR ?? penv.EDGEMIND_STATIC_DIR;
  if (given) return resolve(given);
  let here = process.cwd();
  try {
    here = dirname(fileURLToPath(import.meta.url));
  } catch {
    /* bundled as CJS: fall back to cwd */
  }
  return [resolve(process.cwd(), "web/dist"), resolve(here, "../../web/dist"), resolve(here, "../web/dist")].find((d) => existsSync(join(d, "index.html"))) ?? null;
}

/**
 * Starts the HTTP server (npm start / Docker): PORT (default 3000; the Docker image sets 7860), HOST (0.0.0.0), the
 * static folder, the in-process scheduler (EDGEMIND_SCHEDULER=off or EDGEMIND_TICK_INTERVAL_SEC=0 disables it) and
 * graceful shutdown on SIGTERM / SIGINT.
 */
export function startNodeServer(opts: StartNodeServerOptions = {}) {
  const penv = opts.env ?? process.env;
  const port = opts.port ?? (Number(penv.PORT) || 3000);
  const host = opts.host ?? penv.HOST ?? "0.0.0.0";
  const staticDir = opts.staticDir ? resolve(opts.staticDir) : findStaticDir(penv);
  if (staticDir && !existsSync(join(staticDir, "index.html"))) console.warn(`[edgemind] ${staticDir}/index.html not found`);
  if (!staticDir) console.warn("[edgemind] web/dist not found: serving /api only (run `npm run build` first, or set STATIC_DIR)");
  const node = createNodeServer({ env: penv, staticDir });
  const f = node.platform.features;
  const server = serve({ fetch: node.fetch, port, hostname: host, createServer }, (i) =>
    console.log(`[edgemind] listening on http://${host}:${i.port} (static: ${staticDir ?? "none"}; local_exec: ${f?.localExec ? "on" : "off"}; stdio MCP: ${f?.stdioMcp ? "on" : "off"})`),
  );

  // Built-in scheduler: the same dispatcher Netlify's scheduled function calls. Idle ticks only read the S3 hint.
  const tickSec = Number(penv.EDGEMIND_TICK_INTERVAL_SEC ?? 60);
  const schedulerOn = (penv.EDGEMIND_SCHEDULER ?? "on").toLowerCase() !== "off" && tickSec > 0;
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      const res = await node.tick(`http://127.0.0.1:${port}`);
      if (res.status >= 400) console.warn("[edgemind] cron tick", res.status, (await res.text().catch(() => "")).slice(0, 300));
      else await res.body?.cancel().catch(() => {});
    } catch (e) {
      console.error("[edgemind] cron tick failed", e);
    } finally {
      ticking = false;
    }
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  let first: ReturnType<typeof setTimeout> | undefined;
  if (schedulerOn) {
    first = setTimeout(tick, 15_000);
    timer = setInterval(tick, Math.max(10, tickSec) * 1000);
    timer.unref?.();
    first.unref?.();
  }

  const shutdown = (sig: string) => {
    console.log(`[edgemind] ${sig}: shutting down`);
    if (timer) clearInterval(timer);
    if (first) clearTimeout(first);
    node.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
  return server;
}
