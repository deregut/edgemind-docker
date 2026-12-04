/**
 * Node / Docker adapter (e.g. a Hugging Face Docker Space): ONE long-lived Node process on ONE port serving both the
 * built SPA (web/dist, SPA fallback to index.html) and /api. Entry: server/src/node-main.ts.
 *
 * Differences from the serverless targets:
 *  - No platform wall-clock cap: streamed segments and background runs execute in this process (the default in-process
 *    driver of routes/chat.ts) with generous budgets; the run / lease / heartbeat machinery is unchanged.
 *  - Scheduler: an in-process interval calls the existing dispatcher (POST /api/cron/tick, internal HMAC token). A
 *    sleeping host (HF Space idle) runs nothing, so an external cron should also hit /api/cron/tick to wake it.
 *  - local_exec tool (python / node / bash subprocess) and stdio MCP servers, both opt-out via env.
 * Database: Neon HTTP driver for *.neon.tech URLs (or EDGEMIND_DB_DRIVER=neon), node-postgres otherwise.
 */
import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { createApp } from "../app";
import type { AppDeps, Platform } from "../context";
import { createNeonDatabase, type Database } from "../db/client";
import { createPgDatabase } from "../db/pg";
import { ENV_KEYS, OPTIONAL_ENV_KEYS } from "../env";
import { builtinRegistry } from "../agent/tools";
import { codeRunTool } from "../tools/code";
import { useNodeQuickJS } from "../sandbox/quickjs-node";
import { cronInternalToken } from "../routes/schedules";
import { createLocalExecTool, type LocalExecConfig } from "../tools/local-exec";
import { setStdioMcpLauncher } from "../mcp/service";
import { createStdioLauncher } from "../mcp/stdio";

export interface NodeServerOptions {
  /** Process environment to read (default process.env). Only ENV_KEYS / OPTIONAL_ENV_KEYS reach the app. */
  env?: Record<string, string | undefined>;
  /** Built SPA directory (web/dist). null = API only. */
  staticDir?: string | null;
  /** Overrides (tests): database factory, outbound fetch, S3 fetch, agent tuning. */
  deps?: Partial<AppDeps>;
}

const flag = (v: string | undefined, def: boolean) => (v === undefined || v === "" ? def : !/^(0|false|no|off)$/i.test(v.trim()));
const num = (v: string | undefined, def: number) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : def);

export function nodeDatabase(env: Record<string, string | undefined>) {
  return (url: string): Database => {
    const driver = (env.EDGEMIND_DB_DRIVER ?? "").toLowerCase();
    return driver === "neon" || (driver !== "pg" && /\.neon\.tech(:|\/|$)/.test(new URL(url).host + "/")) ? createNeonDatabase(url) : createPgDatabase(url);
  };
}

/** Platform hooks for a long-lived Node process (no wall-clock cap, in-process background runs). */
export function nodePlatform(env: Record<string, string | undefined> = process.env): Platform {
  return {
    name: "node",
    // A streamed segment ends (page continues it) after this; nothing aborts in-flight work.
    segment: { softMs: num(env.EDGEMIND_SEGMENT_SOFT_SEC, 30 * 60) * 1000 },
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
        description: `${codeRunTool.description}本伺服器（Node／Docker 部署）另有 local_exec 工具：伺服器端完整的 python／node／bash（可 pip install、背景模式與排程可用）；需要第三方套件、shell 工具或在背景執行時請改用 local_exec。`,
        clientUnavailable: "Python（Pyodide）需要開啟中的瀏覽器分頁，這次是背景模式。請改用 local_exec（language=python），在伺服器端執行。",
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
    if (path === "/api" || path.startsWith("/api/")) return app.fetch(fixProto(req), appEnv);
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
