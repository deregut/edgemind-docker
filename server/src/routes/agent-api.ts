/**
 * EdgeMind Agent API (legacy; A2A in ../a2a/server.ts is the recommended protocol): lets a 主控臺 on another EdgeMind
 * deployment use this one as a remote agent. Kept alongside A2A so older 主控臺 keep working.
 * On unless the owner turns it off in 設定 → A2A (`agentApiEnabled`, independent of A2A itself); 404 when off.
 * Authentication: `Authorization: Bearer em_…`, the same tokens as A2A (api_tokens; only the SHA-256 is stored).
 * The API only ever sees conversations a token opened (conversations.origin 'agent-api' or 'a2a', see VISIBLE_ORIGINS):
 * a token can start and continue those, read their runs and decide their approvals, never touch the owner's own chats.
 *
 *   GET  /api/agent-api/v1/info                         { app, version, projects }
 *   POST /api/agent-api/v1/runs                         { prompt, title?, projectId?, conversationId? } → { runId, conversationId } | 409 busy
 *   GET  /api/agent-api/v1/runs/:id                     { status, finalText, error, pendingApprovals }
 *   POST /api/agent-api/v1/runs/:id/stop
 *   GET  /api/agent-api/v1/approvals                    pending approvals / questions of API runs
 *   POST /api/agent-api/v1/runs/:id/approvals           { toolCallId, decision } | { toolCallId, answer }
 *
 * Token management (owner, cookie-authenticated): GET|POST /api/settings/agent-api/tokens, DELETE /api/settings/agent-api/tokens/:id
 * (aliases of /api/settings/a2a/tokens, kept for older frontends).
 */
import type { Hono, MiddlewareHandler } from "hono";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { ApprovalDecision, RunStatus } from "../../../shared/src/index";
import { TERMINAL_RUN_STATUSES } from "../../../shared/src/index";
import type { HonoEnv } from "../context";
import { conversations, projects, runs, toolApprovals } from "../db/schema";
import { BadInput } from "../lib/errors";
import { getRun } from "../agent/store";
import { runFinalText, stopLocalRun } from "../console/runners";
import { APP_VERSION } from "../version";
import type { ChatApi } from "./chat";
import { createToken, listTokens, loadA2ASettings, revokeToken, tokenFromHeader, VISIBLE_ORIGINS } from "../a2a/server";
import { lmsg, tr } from "../i18n";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
/** conversations.origin of the conversations this API opens. */
export const API_ORIGIN = "agent-api";

export function mountAgentApi(app: Hono<HonoEnv>, chat: ChatApi) {
  // ---------------------------------------------------------------- owner: token management

  app.get("/settings/agent-api/tokens", (c) => listTokens(c));
  app.post("/settings/agent-api/tokens", (c) => createToken(c, tr(c, "agentApi.console")));
  app.delete("/settings/agent-api/tokens/:id", (c) => revokeToken(c));

  // ---------------------------------------------------------------- Bearer-authenticated API

  const bearer: MiddlewareHandler<HonoEnv> = async (c, next) => {
    if (!(await loadA2ASettings(c)).agentApiEnabled) return c.json({ error: "not_found", message: tr(c, "agentApi.thisDeploymentHasntEnabledThe") }, 404);
    const header = c.req.header("authorization");
    if (!/^Bearer\s+\S+$/i.test(header ?? "")) return c.json({ error: "unauthorized", message: tr(c, "agentApi.missingAgentApiToken") }, 401);
    if (!(await tokenFromHeader(c, header))) return c.json({ error: "unauthorized", message: tr(c, "agentApi.theAgentApiTokenIs") }, 401);
    return next();
  };
  app.use("/agent-api/*", bearer);

  /** A run the API may see: one in a conversation the API opened. */
  async function apiRun(c: Parameters<MiddlewareHandler<HonoEnv>>[0], id: string) {
    if (!isUuid(id)) return undefined;
    const database = c.get("database");
    const run = await getRun(database, id);
    if (!run) return undefined;
    const [conv] = await database.db.select({ origin: conversations.origin }).from(conversations).where(eq(conversations.id, run.conversationId)).limit(1);
    return conv && VISIBLE_ORIGINS.includes(conv.origin ?? "") ? run : undefined;
  }

  app.get("/agent-api/v1/info", async (c) => {
    const ps = await c.get("database").db.select({ id: projects.id, name: projects.name }).from(projects).where(eq(projects.archived, false)).orderBy(projects.name);
    return c.json({ app: "EdgeMind", version: APP_VERSION, apiVersion: 1, projects: ps });
  });

  app.post("/agent-api/v1/runs", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = c.get("database").db;
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) throw new BadInput(lmsg("agentApi.promptCantBeEmpty"));
    if (prompt.length > 50_000) throw new BadInput(lmsg("agentApi.promptIsTooLong"));
    if (body.conversationId !== undefined && body.conversationId !== null) {
      if (!isUuid(body.conversationId)) throw new BadInput(lmsg("common.conversationidIsMalformed"));
      const [conv] = await db.select().from(conversations).where(eq(conversations.id, body.conversationId)).limit(1);
      if (!conv || !VISIBLE_ORIGINS.includes(conv.origin ?? "")) return c.json({ error: "not_found", message: tr(c, "common.conversationNotFound") }, 404);
      const r = await chat.startTurn(c, { conversationId: conv.id, prompt });
      if ("busy" in r) return c.json({ error: "run_active", message: tr(c, "agentApi.thisConversationStillHasA"), runId: r.runId }, 409);
      return c.json(r, 201);
    }
    let projectId: string | null = null;
    if (body.projectId) {
      if (!isUuid(body.projectId)) throw new BadInput(lmsg("common.projectidIsMalformed"));
      const [p] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, body.projectId)).limit(1);
      if (!p) throw new BadInput(lmsg("common.projectNotFound"));
      projectId = p.id;
    }
    const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 80) : tr(c, "agentApi.remoteConsole");
    const r = await chat.startConversationRun(c, { prompt, title, projectId, modelId: null, permissionMode: null, origin: API_ORIGIN });
    return c.json(r, 201);
  });

  app.get("/agent-api/v1/runs/:id", async (c) => {
    const run = await apiRun(c, c.req.param("id"));
    if (!run) return c.json({ error: "not_found", message: tr(c, "common.runNotFound") }, 404);
    const status = run.status as RunStatus;
    const db = c.get("database").db;
    const pending = (await db.select({ id: toolApprovals.id }).from(toolApprovals).where(and(eq(toolApprovals.runId, run.id), eq(toolApprovals.status, "pending")))).length;
    const done = TERMINAL_RUN_STATUSES.includes(status);
    return c.json({ id: run.id, conversationId: run.conversationId, status, finalText: done ? await runFinalText(c.get("database"), run.id) : null, error: run.error, pendingApprovals: pending });
  });

  app.post("/agent-api/v1/runs/:id/stop", async (c) => {
    const run = await apiRun(c, c.req.param("id"));
    if (!run) return c.json({ error: "not_found", message: tr(c, "common.runNotFound") }, 404);
    await stopLocalRun(c.get("database"), run.id);
    const fresh = await getRun(c.get("database"), run.id);
    return c.json({ status: fresh?.status ?? "stopping" });
  });

  app.get("/agent-api/v1/approvals", async (c) => {
    const db = c.get("database").db;
    const rows = await db.select({ a: toolApprovals, title: conversations.title }).from(toolApprovals)
      .innerJoin(conversations, eq(conversations.id, toolApprovals.conversationId))
      .where(and(eq(toolApprovals.status, "pending"), inArray(conversations.origin, VISIBLE_ORIGINS)))
      .orderBy(desc(toolApprovals.createdAt)).limit(100);
    // only runs still waiting (a stale pending row of a closed run is not actionable)
    const live = rows.length ? new Set((await db.select({ id: runs.id }).from(runs).where(and(inArray(runs.id, rows.map((r) => r.a.runId)), eq(runs.status, "waiting_approval")))).map((r) => r.id)) : new Set<string>();
    return c.json({
      approvals: rows.filter((r) => live.has(r.a.runId)).map(({ a, title }) => ({
        id: a.id, runId: a.runId, conversationId: a.conversationId, conversationTitle: title, toolCallId: a.toolCallId, toolName: a.toolName, args: a.args, kind: a.kind, createdAt: a.createdAt.toISOString(),
      })),
    });
  });

  app.post("/agent-api/v1/runs/:id/approvals", async (c) => {
    const run = await apiRun(c, c.req.param("id"));
    if (!run) return c.json({ error: "not_found", message: tr(c, "common.runNotFound") }, 404);
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.toolCallId !== "string") throw new BadInput(lmsg("common.toolcallidIsMissing"));
    if (typeof body.answer === "string") {
      if (!body.answer.trim()) throw new BadInput(lmsg("common.enterAnAnswer"));
      return chat.decide(c, run.id, body.toolCallId, "allow_once", body.answer.trim().slice(0, 20_000));
    }
    const decision = body.decision as ApprovalDecision;
    if (!["allow_once", "allow_conversation", "deny"].includes(decision)) throw new BadInput(lmsg("common.decisionMustBeAllowOnce"));
    return chat.decide(c, run.id, body.toolCallId, decision);
  });
}
