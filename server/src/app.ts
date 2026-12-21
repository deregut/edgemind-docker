import { Hono } from "hono";
import type { StatusResponse } from "../../shared/src/index";
import type { AppDeps, HonoEnv } from "./context";
import { decodeKey32, localizeEnvIssues, validateEnv, type EnvValidation } from "./env";
import { migrate } from "./db/migrate";
import type { Database } from "./db/client";
import { APP_VERSION } from "./version";
import { BadInput } from "./lib/errors";
import { deploymentLocale, errorText, headerLocale, lastSeenDeploymentLocale, render, requestLocale } from "./i18n";
import { mountLocale } from "./routes/locale";
import { mountAuth, isAuthenticated, ensureCsrfCookie } from "./routes/auth";
import { mountProviders } from "./routes/providers";
import { mountChat } from "./routes/chat";
import { mountPermissions } from "./routes/permissions";
import { mountWorkspace } from "./routes/workspace";
import { mountFiles } from "./routes/files";
import { mountKb } from "./routes/kb";
import { mountSkills } from "./routes/skills";
import { mountMcp } from "./routes/mcp";
import { mountMemory } from "./routes/memory";
import { mountSecrets } from "./routes/secrets";
import { mountSchedules } from "./routes/schedules";
import { mountUsage } from "./routes/usage";
import { mountBackup } from "./routes/backup";
import { mountConsole } from "./routes/console";
import { mountAgentApi } from "./routes/agent-api";
import { mountA2AServer } from "./a2a/server";
import { mountRemoteAgents } from "./console/remote";
import { idleTick } from "./scheduler/hint";

/** Migrations run at most once per isolate per database URL. */
const migrated = new Map<string, Promise<void>>();

export function ensureMigrated(database: Database, url: string): Promise<void> {
  let p = migrated.get(url);
  if (!p) {
    p = migrate(database).then(() => undefined);
    p.catch(() => migrated.delete(url));
    migrated.set(url, p);
  }
  return p;
}

export function createApp(deps: AppDeps) {
  const app = new Hono<HonoEnv>().basePath("/api");

  // Same codes and shape as always; only `message` is rendered in the request's language (zh-TW unless one was chosen).
  app.onError((err, c) => {
    if (err instanceof BadInput) return c.json({ error: "bad_request", message: errorText(requestLocale(c), err) }, 400);
    console.error("[edgemind]", err);
    return c.json({ error: "internal_error", message: errorText(requestLocale(c), err) }, 500);
  });

  // The platform's wall-clock cap (Netlify: 60 s) counts from the request, not from runSegment: auth, migrations,
  // skill installs and run creation all happen first. Record it before any of that so segment budgets can subtract it.
  app.use("*", async (c, next) => {
    c.set("reqStart", Date.now());
    await next();
  });

  // API answers are per-user live data: never let a browser / CDN cache serve a stale list (e.g. 設定 → 密鑰 after a save).
  app.use("*", async (c, next) => {
    await next();
    try {
      if (!c.res.headers.has("cache-control")) c.res.headers.set("cache-control", "no-store");
    } catch {
      /* immutable headers (proxied response): leave as is */
    }
  });

  const envCache = new WeakMap<object, EnvValidation>();
  const checkEnv = (raw: Record<string, unknown>) => {
    let v = envCache.get(raw);
    if (!v) {
      v = validateEnv(raw);
      envCache.set(raw, v);
    }
    return v;
  };

  // Status: always reachable; drives the SPA's env-error / setup / login screens.
  app.get("/status", async (c) => {
    const v = checkEnv(c.env ?? {});
    const body: StatusResponse = {
      env: { ok: v.ok, issues: localizeEnvIssues(v.issues, requestLocale(c)) },
      db: { ok: false },
      setupRequired: false,
      authenticated: false,
      version: APP_VERSION,
      platform: deps.platform?.name ?? "unknown",
      features: { localExec: !!deps.platform?.features?.localExec, stdioMcp: !!deps.platform?.features?.stdioMcp },
    };
    if (!v.ok || !v.env) return c.json(body);
    const database = deps.getDatabase(v.env);
    try {
      await ensureMigrated(database, v.env.DATABASE_URL);
      const rows = await database.query<{ n: number }>("SELECT count(*)::int AS n FROM users");
      body.db = { ok: true, migrated: true };
      body.setupRequired = rows[0].n === 0;
      body.authenticated = !body.setupRequired && (await isAuthenticated(c, v.env, database));
    } catch (e) {
      body.db = { ok: false, error: (e as Error).message };
    }
    ensureCsrfCookie(c);
    return c.json(body);
  });

  // Dispatcher ticks with nothing due are answered from object storage, before the database middleware below (which
  // runs migrations and would wake Neon). Anything else (a task due, no / stale hint) falls through to the real tick.
  app.post("/cron/tick", async (c, next) => {
    const v = checkEnv(c.env ?? {});
    if (!v.ok || !v.env) return next();
    const internal = c.req.header("x-edgemind-cron") ?? null;
    // ?token= wins over Authorization: behind a private Hugging Face Space the Authorization header carries the HF token.
    const given = c.req.query("token") ?? /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1] ?? null;
    const source = c.req.header("x-edgemind-cron-source")?.slice(0, 40) || (internal ? "netlify-scheduled" : "external");
    const r = await idleTick(v.env, { internal, given, source }, deps.s3Fetch).catch((e) => {
      console.error("[edgemind] idle tick check failed", e);
      return null;
    });
    if (r?.kind === "unauthorized") return c.json({ error: "unauthorized", ...(r.message ? { message: render(headerLocale(c) ?? lastSeenDeploymentLocale() ?? requestLocale(c), r.message) } : {}) }, 401);
    if (r?.kind === "idle") return c.json(r.body);
    return next();
  });

  // Everything else needs a valid env + migrated DB.
  app.use("*", async (c, next) => {
    const v = checkEnv(c.env ?? {});
    if (!v.ok || !v.env) return c.json({ error: "env_invalid", issues: localizeEnvIssues(v.issues, requestLocale(c)) }, 503);
    const database = deps.getDatabase(v.env);
    await ensureMigrated(database, v.env.DATABASE_URL);
    c.set("env", v.env);
    c.set("database", database);
    c.set("encKey", decodeKey32(v.env.ENCRYPTION_KEY)!);
    // UI language of this request: the web UI's header, else the deployment setting (absent ⇒ zh-TW, as before).
    c.set("locale", headerLocale(c) ?? (await deploymentLocale(database)));
    await next();
  });

  app.get("/health", (c) => c.json({ ok: true, platform: deps.platform?.name ?? "unknown" }));


  mountAuth(app);
  mountLocale(app);
  mountProviders(app, deps);
  const chatApi = mountChat(app, deps);
  mountPermissions(app, deps);
  mountWorkspace(app, deps);
  mountFiles(app, deps);
  mountKb(app, deps);
  mountSkills(app, deps);
  mountMcp(app, deps);
  mountMemory(app, deps);
  mountSecrets(app);
  mountAgentApi(app, chatApi); // legacy EdgeMind Agent API, kept alongside A2A
  mountA2AServer(app, chatApi);
  const orchestrator = mountConsole(app, chatApi, deps, mountRemoteAgents(app, deps));
  // Every dispatcher tick that reaches the database also advances 主控臺 tasks and group chats (safety net for runs
  // whose completion hook was lost, and the only driver for remote agents, which have no completion callback).
  mountSchedules(app, chatApi, deps, { onTick: (c) => orchestrator.advance(c) });
  mountUsage(app);
  mountBackup(app, deps);

  app.notFound((c) => c.json({ error: "not_found" }, 404));
  return app;
}

export type App = ReturnType<typeof createApp>;
