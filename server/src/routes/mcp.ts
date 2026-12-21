/**
 * MCP API (remote servers everywhere; stdio servers — command + args + env — only on the Node / Docker platform):
 *   GET    /api/mcp/servers                      list (auth status, tool counts; never secrets)
 *   POST   /api/mcp/servers                      McpServerInput → create + try to sync tools
 *   PATCH  /api/mcp/servers/:id                  McpServerInput (secrets replaced only when given)
 *   DELETE /api/mcp/servers/:id
 *   POST   /api/mcp/servers/:id/sync             initialize + tools/list
 *   GET    /api/mcp/servers/:id/tools
 *   PATCH  /api/mcp/tools/:id                    { enabled?, riskLevel? }
 *   POST   /api/mcp/servers/:id/oauth/start      → { authorizeUrl }  (browser navigates there)
 *   GET    /api/mcp/oauth/callback?code&state     public; single-use state; redirects to /settings?tab=mcp
 *   POST   /api/mcp/servers/:id/oauth/logout     forget tokens
 */
import type { Hono } from "hono";
import { and, asc, eq, sql } from "drizzle-orm";
import { RISK_LEVELS, type McpServerDTO, type McpServerInput, type McpSyncResponse, type McpToolDTO, type RiskLevel } from "../../../shared/src/index";
import type { AppDeps, Ctx, HonoEnv } from "../context";
import { mcpServers, mcpTools, projects } from "../db/schema";
import { BadInput } from "../lib/errors";
import { McpAuthRequired } from "../mcp/client";
import { exchangeCode, startAuthorization } from "../mcp/oauth";
import {
  authStatus, disposeStdioMcp, loadAuth, mcpToolName, saveAuth, stdioMcpAvailable, STDIO_UNAVAILABLE, syncServer, uniquePrefix,
  type McpAuth, type McpServerRow, type McpToolRow,
} from "../mcp/service";
import { errorText, lmsg, messageOf, requestLocale, tr } from "../i18n";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSPORTS = ["streamable_http", "sse", "stdio"];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,100}$/;
const AUTH_TYPES = ["none", "bearer", "headers", "oauth"];
const FORBIDDEN_HEADERS = /^(host|content-length|content-type|accept|connection|transfer-encoding|mcp-session-id|mcp-protocol-version|cookie)$/i;

export function toToolDTO(server: Pick<McpServerRow, "toolPrefix">, t: McpToolRow): McpToolDTO {
  return {
    id: t.id, serverId: t.serverId, name: t.name, qualifiedName: mcpToolName(server.toolPrefix ?? "server", t.name), title: t.title, description: t.description,
    inputSchema: t.inputSchema, annotations: t.annotations ?? null, enabled: t.enabled, riskLevel: t.riskLevel as RiskLevel, riskCustomized: t.riskCustomized,
  };
}

async function toServerDTO(c: Ctx, r: McpServerRow): Promise<McpServerDTO> {
  const auth = await loadAuth(r, c.get("encKey"));
  const [n] = await c.get("database").db
    .select({ total: sql<number>`count(*)::int`, on: sql<number>`count(*) filter (where ${mcpTools.enabled})::int` })
    .from(mcpTools).where(eq(mcpTools.serverId, r.id));
  return {
    id: r.id, name: r.name, url: r.url, transport: r.transport as McpServerDTO["transport"],
    stdio: r.transport === "stdio" && r.stdio ? { command: r.stdio.command, args: r.stdio.args ?? [] } : null,
    envNames: r.transport === "stdio" ? Object.keys(auth.env ?? {}) : [],
    authType: r.authType as McpServerDTO["authType"],
    authStatus: authStatus(r, auth), headerNames: Object.keys(auth.headers ?? {}), oauthClientId: auth.oauth?.clientId ?? null, oauthScope: auth.oauth?.scope ?? null,
    enabled: r.enabled, toolPrefix: r.toolPrefix ?? "", serverInfo: r.serverInfo ?? null, instructions: r.instructions, lastError: r.lastError,
    lastSyncedAt: r.lastSyncedAt?.toISOString() ?? null, toolCount: Number(n?.total ?? 0), enabledToolCount: Number(n?.on ?? 0), createdAt: r.createdAt.toISOString(),
  };
}

function checkUrl(v: unknown, stdioOk = false): string {
  if (typeof v !== "string") throw new BadInput(lmsg("mcp.enterTheMcpServerUrl"));
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    throw new BadInput(lmsg("common.malformedUrl"));
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new BadInput(stdioOk ? lmsg("mcp.onlyHttpUrlsUseStdio") : lmsg("mcp.onlyRemoteHttpSMcp"));
  if (u.username || u.password) throw new BadInput(lmsg("mcp.theUrlCantContainCredentials"));
  return u.toString();
}

/** Validate input; returns the row patch and the auth patch (undefined = keep). */
function parseInput(
  body: any, create: boolean, stdioOk: boolean, existing?: McpServerRow,
): { row: Partial<typeof mcpServers.$inferInsert>; auth: (a: McpAuth) => McpAuth } {
  if (!body || typeof body !== "object") throw new BadInput(lmsg("common.malformedRequest"));
  const row: Partial<typeof mcpServers.$inferInsert> = {};
  if (body.name !== undefined || create) {
    if (typeof body.name !== "string" || !body.name.trim()) throw new BadInput(lmsg("common.enterAName"));
    row.name = body.name.trim().slice(0, 80);
  }
  if (body.transport !== undefined) {
    if (!TRANSPORTS.includes(body.transport)) throw new BadInput(lmsg("mcp.transportMustBeStreamableHttpSseOrStdio"));
    row.transport = body.transport;
  }
  const transport = row.transport ?? existing?.transport ?? "streamable_http";
  const stdio = transport === "stdio";
  if (stdio) {
    if (!stdioOk) throw new BadInput(STDIO_UNAVAILABLE);
    const switching = existing?.transport !== "stdio";
    if (body.command !== undefined || create || switching) {
      if (typeof body.command !== "string" || !body.command.trim() || body.command.length > 500 || /[\r\n\0]/.test(body.command)) throw new BadInput(lmsg("mcp.enterTheCommandToRun"));
      const args = body.args === undefined ? [] : body.args;
      if (!Array.isArray(args) || args.length > 100 || args.some((a: unknown) => typeof a !== "string" || a.length > 4000 || a.includes("\0"))) throw new BadInput(lmsg("mcp.argsMustBeAStringArray"));
      row.stdio = { command: body.command.trim(), args };
      row.url = `stdio:${body.command.trim()}`.slice(0, 500);
    } else if (body.args !== undefined) {
      if (!Array.isArray(body.args) || body.args.length > 100 || body.args.some((a: unknown) => typeof a !== "string" || a.length > 4000)) throw new BadInput(lmsg("mcp.argsMustBeAStringArray"));
      row.stdio = { command: existing!.stdio?.command ?? "", args: body.args };
    }
    row.authType = "none";
    if (body.env !== undefined) {
      if (!body.env || typeof body.env !== "object" || Array.isArray(body.env)) throw new BadInput(lmsg("mcp.envMustBeAnObject"));
      for (const [k, v] of Object.entries(body.env)) {
        if (!ENV_NAME.test(k)) throw new BadInput(lmsg("mcp.environmentVariableNameNotAllowed", { k }));
        if (typeof v !== "string" || v.length > 10_000 || v.includes("\0")) throw new BadInput(lmsg("mcp.invalidValueForEnvironmentVariable", { k }));
      }
    }
  } else {
    if (body.url !== undefined || create || existing?.transport === "stdio") row.url = checkUrl(body.url, stdioOk);
    if (existing?.transport === "stdio") row.stdio = null;
  }
  if (body.authType !== undefined && !stdio) {
    if (!AUTH_TYPES.includes(body.authType)) throw new BadInput(lmsg("mcp.unknownAuthenticationType"));
    row.authType = body.authType;
  }
  if (body.enabled !== undefined) row.enabled = !!body.enabled;
  const input = body as McpServerInput;
  if (input.headers !== undefined) {
    if (!input.headers || typeof input.headers !== "object" || Array.isArray(input.headers)) throw new BadInput(lmsg("mcp.headersMustBeAnObject"));
    for (const [k, v] of Object.entries(input.headers)) {
      if (!/^[A-Za-z0-9-]{1,100}$/.test(k) || FORBIDDEN_HEADERS.test(k)) throw new BadInput(lmsg("mcp.headerNotAllowed", { k }));
      if (typeof v !== "string" || v.length > 4000 || /[\r\n]/.test(v)) throw new BadInput(lmsg("mcp.invalidValueForHeader", { k }));
    }
  }
  if (input.bearer !== undefined && (typeof input.bearer !== "string" || input.bearer.length > 4000 || /[\r\n]/.test(input.bearer))) throw new BadInput(lmsg("mcp.invalidBearerToken"));
  const auth = (a: McpAuth): McpAuth => {
    const out: McpAuth = { ...a };
    if (stdio && input.env !== undefined) out.env = input.env;
    if (!stdio) delete out.env;
    if (input.bearer !== undefined) out.bearer = input.bearer.trim() || undefined;
    if (input.headers !== undefined) out.headers = input.headers;
    if (input.oauthClientId !== undefined || input.oauthClientSecret !== undefined || input.oauthScope !== undefined) {
      const o = { ...(out.oauth ?? {}) };
      if (input.oauthClientId !== undefined) {
        const next = input.oauthClientId?.trim() || undefined;
        if (next !== o.clientId) {
          // a different client invalidates everything obtained with the old one
          delete o.tokens;
          delete o.pending;
          delete o.clientSecret;
        }
        o.clientId = next;
      }
      if (input.oauthClientSecret !== undefined) o.clientSecret = input.oauthClientSecret?.trim() || undefined;
      if (input.oauthScope !== undefined) o.scope = input.oauthScope?.trim() || undefined;
      out.oauth = o;
    }
    return out;
  };
  return { row, auth };
}

export function mountMcp(app: Hono<HonoEnv>, deps: AppDeps) {
  /** stdio servers need a long-lived Node process: the platform opts in and installs the process pool. */
  const stdioOk = () => !!deps.platform?.features?.stdioMcp && stdioMcpAvailable();
  const fetchFn = (): typeof fetch => deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const load = async (c: Ctx): Promise<McpServerRow | undefined> => {
    const id = c.req.param("id") ?? "";
    if (!UUID.test(id)) throw new BadInput(lmsg("mcp.invalidId"));
    const [r] = await c.get("database").db.select().from(mcpServers).where(eq(mcpServers.id, id)).limit(1);
    return r;
  };
  const toolsOf = async (c: Ctx, r: McpServerRow) =>
    (await c.get("database").db.select().from(mcpTools).where(eq(mcpTools.serverId, r.id)).orderBy(asc(mcpTools.name))).map((t) => toToolDTO(r, t));

  async function trySync(c: Ctx, r: McpServerRow): Promise<McpSyncResponse> {
    try {
      const res = await syncServer(c.get("database"), c.get("encKey"), fetchFn(), r);
      const [fresh] = await c.get("database").db.select().from(mcpServers).where(eq(mcpServers.id, r.id));
      return { server: await toServerDTO(c, fresh), tools: res.tools.map((t) => toToolDTO(fresh, t)), added: res.added, removed: res.removed };
    } catch (e) {
      const [fresh] = await c.get("database").db.select().from(mcpServers).where(eq(mcpServers.id, r.id));
      const needsAuth = e instanceof McpAuthRequired || (fresh.authType === "oauth" && authStatus(fresh, await loadAuth(fresh, c.get("encKey"))) === "needs_auth");
      return { server: await toServerDTO(c, fresh), tools: await toolsOf(c, fresh), needsAuth, error: errorText(requestLocale(c), e) };
    }
  }

  app.get("/mcp/servers", async (c) => {
    const rows = await c.get("database").db.select().from(mcpServers).orderBy(asc(mcpServers.name));
    return c.json(await Promise.all(rows.map((r) => toServerDTO(c, r))));
  });

  app.post("/mcp/servers", async (c) => {
    const body = await c.req.json().catch(() => null);
    const { row, auth } = parseInput(body, true, stdioOk());
    const database = c.get("database");
    const [created] = await database.db
      .insert(mcpServers)
      .values({
        name: row.name!, url: row.url!, transport: row.transport ?? "streamable_http", stdio: row.stdio ?? null, authType: row.authType ?? "none",
        enabled: row.enabled ?? true, toolPrefix: await uniquePrefix(database, row.name!),
      })
      .returning();
    await saveAuth(database, created.id, auth({}), c.get("encKey"));
    const [fresh] = await database.db.select().from(mcpServers).where(eq(mcpServers.id, created.id));
    if (fresh.authType === "oauth" && authStatus(fresh, await loadAuth(fresh, c.get("encKey"))) === "needs_auth")
      return c.json({ server: await toServerDTO(c, fresh), tools: [], needsAuth: true } satisfies McpSyncResponse, 201);
    return c.json(await trySync(c, fresh), 201);
  });

  app.patch("/mcp/servers/:id", async (c) => {
    const r = await load(c);
    if (!r) return c.json({ error: "not_found" }, 404);
    const body = await c.req.json().catch(() => null);
    const { row, auth } = parseInput(body, false, stdioOk(), r);
    const database = c.get("database");
    const patch: Partial<typeof mcpServers.$inferInsert> = { ...row, updatedAt: new Date() };
    if (row.name && row.name !== r.name) patch.toolPrefix = await uniquePrefix(database, row.name, r.id);
    if ((row.url && row.url !== r.url) || (row.transport && row.transport !== r.transport)) Object.assign(patch, { sessionId: null, protocolVersion: null });
    disposeStdioMcp(r.id); // a reconfigured / disabled stdio server restarts on next use
    await database.db.update(mcpServers).set(patch).where(eq(mcpServers.id, r.id));
    const [cur] = await database.db.select().from(mcpServers).where(eq(mcpServers.id, r.id));
    let a = auth(await loadAuth(cur, c.get("encKey")));
    if (row.url && row.url !== r.url && a.oauth) a = { ...a, oauth: { clientId: a.oauth.clientId, clientSecret: a.oauth.clientSecret, scope: a.oauth.scope } };
    await saveAuth(database, r.id, a, c.get("encKey"));
    const [fresh] = await database.db.select().from(mcpServers).where(eq(mcpServers.id, r.id));
    return c.json(await toServerDTO(c, fresh));
  });

  app.delete("/mcp/servers/:id", async (c) => {
    const r = await load(c);
    if (!r) return c.json({ error: "not_found" }, 404);
    const db = c.get("database").db;
    disposeStdioMcp(r.id);
    await db.delete(mcpServers).where(eq(mcpServers.id, r.id));
    const ps = await db.select({ id: projects.id, s: projects.enabledMcpServers }).from(projects);
    for (const p of ps) if (Array.isArray(p.s) && p.s.includes(r.id)) await db.update(projects).set({ enabledMcpServers: p.s.filter((x) => x !== r.id) }).where(eq(projects.id, p.id));
    return c.json({ ok: true });
  });

  app.post("/mcp/servers/:id/sync", async (c) => {
    const r = await load(c);
    if (!r) return c.json({ error: "not_found" }, 404);
    return c.json(await trySync(c, r));
  });

  app.get("/mcp/servers/:id/tools", async (c) => {
    const r = await load(c);
    if (!r) return c.json({ error: "not_found" }, 404);
    return c.json(await toolsOf(c, r));
  });

  app.patch("/mcp/tools/:id", async (c) => {
    const id = c.req.param("id");
    if (!UUID.test(id)) throw new BadInput(lmsg("mcp.invalidId"));
    const body = await c.req.json().catch(() => null);
    const patch: Partial<typeof mcpTools.$inferInsert> = {};
    if (body?.enabled !== undefined) patch.enabled = !!body.enabled;
    if (body?.riskLevel !== undefined) {
      if (!(RISK_LEVELS as readonly string[]).includes(body.riskLevel)) throw new BadInput(lmsg("mcp.unknownRiskLevel"));
      patch.riskLevel = body.riskLevel;
      patch.riskCustomized = true;
    }
    if (!Object.keys(patch).length) throw new BadInput(lmsg("common.nothingToUpdate"));
    const db = c.get("database").db;
    const [t] = await db.update(mcpTools).set(patch).where(eq(mcpTools.id, id)).returning();
    if (!t) return c.json({ error: "not_found" }, 404);
    const [s] = await db.select().from(mcpServers).where(eq(mcpServers.id, t.serverId));
    return c.json(toToolDTO(s, t));
  });

  app.post("/mcp/servers/:id/oauth/start", async (c) => {
    const r = await load(c);
    if (!r) return c.json({ error: "not_found" }, 404);
    if (r.authType !== "oauth") throw new BadInput(lmsg("mcp.thisServerDoesntUseOauth"));
    const auth = await loadAuth(r, c.get("encKey"));
    const redirectUri = `${new URL(c.req.url).origin}/api/mcp/oauth/callback`;
    // Probe the server for its WWW-Authenticate hint (resource_metadata); ignore failures.
    let www: string | null = null;
    try {
      const probe = await fetchFn()(r.url, {
        method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "EdgeMind", version: "0.1.0" } } }),
        signal: AbortSignal.timeout(10_000),
      });
      www = probe.headers.get("www-authenticate");
      await probe.body?.cancel().catch(() => {});
    } catch {
      /* discovery falls back to well-known URLs */
    }
    const { state, authorizeUrl } = await startAuthorization(fetchFn(), auth.oauth ?? {}, r.url, redirectUri, www).catch((e) => {
      throw new BadInput(messageOf(e));
    });
    await saveAuth(c.get("database"), r.id, { ...auth, oauth: state }, c.get("encKey"));
    await c.get("database").db.update(mcpServers).set({ oauthState: state.pending!.state }).where(eq(mcpServers.id, r.id));
    return c.json({ authorizeUrl });
  });

  app.post("/mcp/servers/:id/oauth/logout", async (c) => {
    const r = await load(c);
    if (!r) return c.json({ error: "not_found" }, 404);
    const auth = await loadAuth(r, c.get("encKey"));
    if (auth.oauth) auth.oauth = { clientId: auth.oauth.clientId, clientSecret: auth.oauth.clientSecret, scope: auth.oauth.scope };
    await saveAuth(c.get("database"), r.id, auth, c.get("encKey"));
    await c.get("database").db.update(mcpServers).set({ sessionId: null, protocolVersion: null, oauthState: null }).where(eq(mcpServers.id, r.id));
    const [fresh] = await c.get("database").db.select().from(mcpServers).where(eq(mcpServers.id, r.id));
    return c.json(await toServerDTO(c, fresh));
  });

  app.get("/mcp/oauth/callback", async (c) => {
    const back = (status: "ok" | "error", msg?: string) =>
      c.redirect(`/settings?tab=mcp&oauth=${status}${msg ? `&message=${encodeURIComponent(msg.slice(0, 200))}` : ""}`, 302);
    const state = c.req.query("state") ?? "";
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(state)) return back("error", tr(c, "mcp.theAuthorizationCallbackIsMissing"));
    const database = c.get("database");
    const [r] = await database.db.select().from(mcpServers).where(and(eq(mcpServers.oauthState, state))).limit(1);
    if (!r) return back("error", tr(c, "mcp.theAuthorizationExpiredOrWas"));
    await database.db.update(mcpServers).set({ oauthState: null }).where(eq(mcpServers.id, r.id)); // single use
    const auth = await loadAuth(r, c.get("encKey"));
    if (!auth.oauth?.pending || auth.oauth.pending.state !== state) return back("error", tr(c, "mcp.authorizationStateMismatchAuthorizeAgain"));
    const err = c.req.query("error");
    if (err) {
      auth.oauth = { ...auth.oauth, pending: undefined };
      await saveAuth(database, r.id, auth, c.get("encKey"));
      return back("error", `${err}${c.req.query("error_description") ? `：${c.req.query("error_description")}` : ""}`);
    }
    const code = c.req.query("code");
    if (!code) return back("error", tr(c, "mcp.theAuthorizationCallbackIsMissing2"));
    try {
      auth.oauth = await exchangeCode(fetchFn(), auth.oauth, code);
    } catch (e) {
      return back("error", errorText(requestLocale(c), e));
    }
    await saveAuth(database, r.id, auth, c.get("encKey"));
    await database.db.update(mcpServers).set({ sessionId: null, protocolVersion: null, lastError: null }).where(eq(mcpServers.id, r.id));
    const [fresh] = await database.db.select().from(mcpServers).where(eq(mcpServers.id, r.id));
    try {
      await syncServer(database, c.get("encKey"), fetchFn(), fresh);
    } catch {
      /* the settings page shows lastError */
    }
    return back("ok");
  });
}
