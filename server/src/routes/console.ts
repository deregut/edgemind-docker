/**
 * 主控臺 (multi-agent console) endpoints.
 *   GET    /api/console/overview            agent cards, approvals inbox, activity, counts (also advances the console)
 *   POST   /api/console/advance             advance tasks and group chats now
 *   GET    /api/agents                      POST /api/agents   PATCH|DELETE /api/agents/:id
 *   GET    /api/agent-tasks?status=&agentId=   POST /api/agent-tasks   POST /api/agent-tasks/:id/cancel|retry   DELETE /api/agent-tasks/:id
 *   GET    /api/groups                      POST /api/groups   GET|PATCH|DELETE /api/groups/:id
 *   POST   /api/groups/:id/messages { text }   POST /api/groups/:id/stop
 * Approvals are decided with the existing POST /api/runs/:id/approvals | answers.
 */
import type { Hono } from "hono";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type {
  AgentDTO, AgentStatusDTO, AgentTaskDTO, AgentTaskStatus, ConsoleOverviewDTO, GroupChatDTO, GroupMessageDTO, GroupMode, GroupStateDTO, InboxItemDTO,
} from "../../../shared/src/index";
import { AGENT_TASK_TERMINAL } from "../../../shared/src/index";
import type { AppDeps, Ctx, HonoEnv } from "../context";
import { runInBackground } from "../context";
import { agents, agentTasks, conversations, groupChats, groupMessages, groupTurns, models, projects, toolApprovals } from "../db/schema";
import { BadInput } from "../lib/errors";
import { isPermissionMode } from "../agent/permissions";
import { builtinRegistry } from "../agent/tools";
import { mcpRisks } from "../mcp/service";
import { S3 } from "../storage/s3";
import { HINT_KEY } from "../scheduler/hint";
import { consoleRunOwners, Orchestrator, type OrchestratorDeps } from "../console/orchestrator";
import { protocolOf, type AgentRow, type Runner } from "../console/runners";
import type { ChatApi } from "./chat";
import { lmsg, tr } from "../i18n";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
const GROUP_MODES: GroupMode[] = ["mention", "round_robin", "moderator"];
const TASK_STATUSES: AgentTaskStatus[] = ["queued", "running", "waiting_approval", "done", "failed", "cancelled"];
/** Overview polling advances at most this often per isolate (the leases make extra calls harmless, only wasteful). */
const ADVANCE_THROTTLE_MS = 3_000;

type TaskRow = typeof agentTasks.$inferSelect;
type GroupRow = typeof groupChats.$inferSelect;

export function agentDTO(a: AgentRow): AgentDTO {
  return {
    id: a.id, name: a.name, description: a.description, avatar: a.avatar, kind: a.kind as AgentDTO["kind"], projectId: a.projectId,
    instructions: a.instructions, modelId: a.modelId, permissionMode: a.permissionMode, maxConcurrent: a.maxConcurrent, tags: a.tags, enabled: a.enabled,
    ...(a.kind === "remote" ? {
      remoteUrl: a.remoteUrl ?? null, remoteTokenPreview: a.remoteTokenPreview ?? null, remoteProtocol: protocolOf(a), remoteProjectId: a.remoteProjectId ?? null,
      a2aCard: (a.a2aCard as AgentDTO["a2aCard"]) ?? null, a2aInterface: (a.a2aInterface as AgentDTO["a2aInterface"]) ?? null,
      remoteAuthType: ((a.remoteAuth as { type?: string } | null)?.type as AgentDTO["remoteAuthType"]) ?? null, a2aSkill: a.a2aSkill ?? null,
    } : {}),
    createdAt: a.createdAt.toISOString(), updatedAt: a.updatedAt.toISOString(),
  };
}

export function taskDTO(t: TaskRow): AgentTaskDTO {
  const r = t as TaskRow & { remoteRunId?: string | null; remoteConversationId?: string | null };
  return {
    id: t.id, title: t.title, prompt: t.prompt, agentId: t.agentId, status: t.status as AgentTaskStatus, priority: t.priority, dependsOn: t.dependsOn,
    parentTaskId: t.parentTaskId, origin: t.origin as AgentTaskDTO["origin"], createdByConversationId: t.createdByConversationId, notifyParent: t.notifyParent,
    runId: t.runId, conversationId: t.conversationId,
    ...(r.remoteRunId !== undefined ? { remoteRunId: r.remoteRunId ?? null, remoteConversationId: r.remoteConversationId ?? null } : {}),
    result: t.result, error: t.error, startedAt: iso(t.startedAt), finishedAt: iso(t.finishedAt), createdAt: t.createdAt.toISOString(),
  };
}

function groupDTO(g: GroupRow, turn?: typeof groupTurns.$inferSelect): GroupChatDTO {
  return {
    id: g.id, title: g.title, memberIds: g.memberIds, mode: g.mode as GroupMode, maxTurns: g.maxTurns, archived: g.archived,
    createdAt: g.createdAt.toISOString(), updatedAt: g.updatedAt.toISOString(),
    active: turn?.status === "active", speakingAgentId: turn?.status === "active" ? turn.currentAgentId : null,
  };
}

const msgDTO = (m: typeof groupMessages.$inferSelect): GroupMessageDTO => ({
  id: m.id, senderType: m.senderType as GroupMessageDTO["senderType"], agentId: m.agentId, text: m.text, runId: m.runId, conversationId: m.conversationId, createdAt: m.createdAt.toISOString(),
});

export interface ConsoleHooks {
  /** Remote agents (A2A or EdgeMind Agent API client, per agent). */
  remote?: Runner;
  /** Validate (read the Agent Card, check the credential) / encrypt the remote fields of an agent body; returns the columns to write. */
  remoteFields?: (c: Ctx, body: any, existing?: AgentRow) => Promise<Record<string, unknown>>;
  /** Remote approvals for the inbox. */
  remoteInbox?: (c: Ctx, remoteAgents: AgentRow[]) => Promise<InboxItemDTO[]>;
}

export function mountConsole(app: Hono<HonoEnv>, chat: ChatApi, deps: AppDeps, hooks: ConsoleHooks = {}): Orchestrator {
  const odeps: OrchestratorDeps = { chat, fetch: deps.fetch, remote: hooks.remote };
  const orch = new Orchestrator(odeps);
  const registry = deps.tools ?? builtinRegistry();
  let lastAdvance = 0;

  // Any run finishing (a task, a group turn, a coordinator's turn) can unblock console work.
  chat.onRunFinished((c) => orch.advance(c));

  const advanceSoon = (c: Ctx) => {
    if (Date.now() - lastAdvance < ADVANCE_THROTTLE_MS) return;
    lastAdvance = Date.now();
    runInBackground(c, orch.advance(c));
  };

  /** New console work: make the next dispatcher tick read the database (the idle-tick hint would skip it). */
  const wakeDispatcher = (c: Ctx) => runInBackground(c, new S3(c.get("env"), deps.s3Fetch).delete(HINT_KEY).catch(() => {}));

  // ---------------------------------------------------------------- overview

  app.get("/console/overview", async (c) => {
    advanceSoon(c);
    const database = c.get("database");
    const db = database.db;
    const all = await db.select().from(agents).orderBy(agents.name);
    const counts = await database.query<{ agent_id: string; status: string; n: number; last: Date | string }>(
      `SELECT agent_id, status, count(*)::int AS n, max(updated_at) AS last FROM agent_tasks GROUP BY agent_id, status`,
    );
    const cost = await database.query<{ agent_id: string; cost: number }>(
      `SELECT x.agent_id, coalesce(sum(u.cost_usd), 0)::float8 AS cost
         FROM (SELECT agent_id, run_id FROM agent_tasks WHERE run_id IS NOT NULL
               UNION SELECT s.agent_id, r.id FROM group_sessions s JOIN runs r ON r.conversation_id::text = s.conversation_id) x
         JOIN usage_logs u ON u.run_id = x.run_id AND u.created_at >= date_trunc('day', now())
        GROUP BY x.agent_id`,
    );
    const lastMsg = await database.query<{ agent_id: string; last: Date | string }>(`SELECT agent_id, max(created_at) AS last FROM group_messages WHERE agent_id IS NOT NULL GROUP BY agent_id`);
    const speaking = new Set((await db.select({ a: groupTurns.currentAgentId }).from(groupTurns).where(eq(groupTurns.status, "active"))).map((r) => r.a).filter(Boolean) as string[]);

    // approvals inbox (local runs)
    const pending = await db.select({ a: toolApprovals, title: conversations.title }).from(toolApprovals)
      .innerJoin(conversations, eq(conversations.id, toolApprovals.conversationId))
      .where(eq(toolApprovals.status, "pending")).orderBy(desc(toolApprovals.createdAt)).limit(100);
    const owners = await consoleRunOwners(database, [...new Set(pending.map((p) => p.a.runId))]);
    const mcp = await mcpRisks(database).catch(() => new Map<string, string>());
    const inbox: InboxItemDTO[] = pending.map(({ a, title }) => {
      const o = owners.get(a.runId);
      return {
        id: a.id, runId: a.runId, conversationId: a.conversationId, conversationTitle: title, toolCallId: a.toolCallId, toolName: a.toolName, args: a.args,
        kind: a.kind as InboxItemDTO["kind"], risk: registry.get(a.toolName)?.risk ?? mcp.get(a.toolName) ?? "unknown", createdAt: a.createdAt.toISOString(),
        agentId: o?.agentId ?? null, source: o?.source ?? "chat",
      };
    });
    const remoteAgents = all.filter((a) => a.kind === "remote" && a.enabled);
    if (hooks.remoteInbox && remoteAgents.length) inbox.push(...(await hooks.remoteInbox(c, remoteAgents).catch(() => [])));
    const approvalsBy = new Map<string, number>();
    for (const i of inbox) if (i.agentId) approvalsBy.set(i.agentId, (approvalsBy.get(i.agentId) ?? 0) + 1);

    const cards: AgentStatusDTO[] = all.map((a) => {
      const mine = counts.filter((r) => r.agent_id === a.id);
      const n = (s: string) => Number(mine.find((r) => r.status === s)?.n ?? 0);
      const running = n("running") + n("waiting_approval");
      const approvals = approvalsBy.get(a.id) ?? 0;
      const lasts = [...mine.map((r) => new Date(r.last).getTime()), ...lastMsg.filter((r) => r.agent_id === a.id).map((r) => new Date(r.last).getTime())];
      return {
        ...agentDTO(a),
        state: approvals ? "waiting_approval" : running || speaking.has(a.id) ? "busy" : "idle",
        runningTasks: running, queuedTasks: n("queued"), pendingApprovals: approvals,
        costToday: Number(cost.find((r) => r.agent_id === a.id)?.cost ?? 0),
        lastActivityAt: lasts.length ? new Date(Math.max(...lasts)).toISOString() : null,
      };
    });

    // activity feed
    const recentTasks = await db.select().from(agentTasks).orderBy(desc(agentTasks.updatedAt)).limit(15);
    const recentMsgs = await db.select({ m: groupMessages, g: groupChats.title }).from(groupMessages).innerJoin(groupChats, eq(groupChats.id, groupMessages.groupId))
      .where(sql`${groupMessages.senderType} <> 'user'`).orderBy(desc(groupMessages.createdAt)).limit(15);
    const STATUS_TEXT: Record<string, string> = { queued: tr(c, "console.queued"), running: tr(c, "console.running"), waiting_approval: tr(c, "console.awaitingApproval"), done: tr(c, "console.done"), failed: tr(c, "console.failed"), cancelled: tr(c, "common.cancelled") };
    const activity: ConsoleOverviewDTO["activity"] = [
      ...recentTasks.map((t) => ({ at: t.updatedAt.toISOString(), agentId: t.agentId, kind: "task" as const, text: tr(c, "console.task2", { title: t.title, status: STATUS_TEXT[t.status] ?? t.status }), link: t.conversationId ? `/c/${t.conversationId}` : null })),
      ...recentMsgs.map(({ m, g }) => ({ at: m.createdAt.toISOString(), agentId: m.agentId, kind: "group" as const, text: tr(c, "console.in", { group: g, text: m.text.slice(0, 80) }), link: `/console?tab=groups&group=${m.groupId}` })),
    ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20);

    const [tot] = await database.query<{ queued: number; running: number; waiting: number; done_today: number; failed_today: number }>(
      `SELECT count(*) FILTER (WHERE status = 'queued')::int AS queued,
              count(*) FILTER (WHERE status = 'running')::int AS running,
              count(*) FILTER (WHERE status = 'waiting_approval')::int AS waiting,
              count(*) FILTER (WHERE status = 'done' AND finished_at >= date_trunc('day', now()))::int AS done_today,
              count(*) FILTER (WHERE status = 'failed' AND finished_at >= date_trunc('day', now()))::int AS failed_today
         FROM agent_tasks`,
    );
    const body: ConsoleOverviewDTO = {
      agents: cards, inbox, activity,
      counts: { queued: Number(tot.queued), running: Number(tot.running), waitingApproval: Number(tot.waiting), doneToday: Number(tot.done_today), failedToday: Number(tot.failed_today) },
    };
    return c.json(body);
  });

  app.post("/console/advance", async (c) => {
    lastAdvance = Date.now();
    await orch.advance(c);
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- agents

  async function parseAgent(c: Ctx, body: any, existing?: AgentRow): Promise<Partial<typeof agents.$inferInsert>> {
    const db = c.get("database").db;
    const out: Partial<typeof agents.$inferInsert> & Record<string, unknown> = {};
    if (body.name !== undefined || !existing) {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name) throw new BadInput(lmsg("console.enterAnAgentName"));
      if (name.length > 40) throw new BadInput(lmsg("console.namesCanBeAtMost"));
      if (/[@\n\r\t]/.test(name)) throw new BadInput(lmsg("console.namesCantContainOrLine"));
      const [dup] = await db.select({ id: agents.id }).from(agents).where(sql`lower(${agents.name}) = lower(${name})`).limit(1);
      if (dup && dup.id !== existing?.id) throw new BadInput(lmsg("console.anAgentWithThatName"));
      out.name = name;
    }
    if (body.description !== undefined) out.description = String(body.description ?? "").slice(0, 500);
    if (body.avatar !== undefined) out.avatar = String(body.avatar ?? "").trim().slice(0, 8) || "🤖";
    if (body.instructions !== undefined) out.instructions = String(body.instructions ?? "").slice(0, 20_000);
    const kind = body.kind ?? existing?.kind ?? "local";
    if (kind !== "local" && kind !== "remote") throw new BadInput(lmsg("console.kindMustBeLocalOr"));
    if (existing && body.kind !== undefined && body.kind !== existing.kind) throw new BadInput(lmsg("console.theAgentTypeCantBe"));
    out.kind = kind;
    if (kind === "remote") {
      if (!hooks.remoteFields) throw new BadInput(lmsg("console.thisDeploymentDoesntSupportRemote"));
      // (re)verify the connection only when it is created or its connection settings change, not on every toggle
      if (!existing || body.remoteUrl !== undefined || body.remoteToken !== undefined || body.a2aSkill !== undefined
        || body.remoteProtocol !== undefined || body.remoteProjectId !== undefined) {
        Object.assign(out, await hooks.remoteFields(c, body, existing));
      }
    }
    if (kind === "local" && body.projectId !== undefined) {
      if (body.projectId === null || body.projectId === "") out.projectId = null;
      else {
        if (!isUuid(body.projectId)) throw new BadInput(lmsg("common.projectidIsMalformed"));
        const [p] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, body.projectId)).limit(1);
        if (!p) throw new BadInput(lmsg("common.projectNotFound"));
        out.projectId = p.id;
      }
    }
    if (kind === "local" && body.modelId !== undefined) {
      if (body.modelId === null || body.modelId === "") out.modelId = null;
      else {
        if (!isUuid(body.modelId)) throw new BadInput(lmsg("common.modelidIsMalformed"));
        const [m] = await db.select({ id: models.id }).from(models).where(eq(models.id, body.modelId)).limit(1);
        if (!m) throw new BadInput(lmsg("common.theSelectedModelWasntFound"));
        out.modelId = m.id;
      }
    }
    if (kind === "local" && body.permissionMode !== undefined) {
      if (body.permissionMode !== null && body.permissionMode !== "" && !isPermissionMode(body.permissionMode)) throw new BadInput(lmsg("common.unknownPermissionMode"));
      out.permissionMode = body.permissionMode || null;
    }
    if (body.maxConcurrent !== undefined) {
      const n = Number(body.maxConcurrent);
      if (!Number.isInteger(n) || n < 1 || n > 10) throw new BadInput(lmsg("console.concurrencyMustBe110"));
      out.maxConcurrent = n;
    }
    if (body.tags !== undefined) {
      if (!Array.isArray(body.tags)) throw new BadInput(lmsg("console.tagsMustBeAnArray"));
      out.tags = [...new Set(body.tags.map((t: unknown) => String(t).trim()).filter(Boolean).map((t: string) => t.slice(0, 30)))].slice(0, 20) as string[];
    }
    if (body.enabled !== undefined) out.enabled = body.enabled === true;
    out.updatedAt = new Date();
    return out;
  }

  const findAgent = async (c: Ctx) => {
    const id = c.req.param("id");
    if (!isUuid(id)) return undefined;
    const [a] = await c.get("database").db.select().from(agents).where(eq(agents.id, id)).limit(1);
    return a;
  };

  app.get("/agents", async (c) => {
    const rows = await c.get("database").db.select().from(agents).orderBy(agents.name);
    return c.json({ agents: rows.map(agentDTO) });
  });

  app.post("/agents", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const values = await parseAgent(c, body);
    const [row] = await c.get("database").db.insert(agents).values(values as typeof agents.$inferInsert).returning();
    return c.json(agentDTO(row), 201);
  });

  app.patch("/agents/:id", async (c) => {
    const a = await findAgent(c);
    if (!a) return c.json({ error: "not_found", message: tr(c, "console.agentNotFound") }, 404);
    const values = await parseAgent(c, await c.req.json().catch(() => ({})), a);
    const [row] = await c.get("database").db.update(agents).set(values).where(eq(agents.id, a.id)).returning();
    return c.json(agentDTO(row));
  });

  app.delete("/agents/:id", async (c) => {
    const a = await findAgent(c);
    if (!a) return c.json({ error: "not_found", message: tr(c, "console.agentNotFound") }, 404);
    const db = c.get("database").db;
    const busy = await db.select({ id: agentTasks.id }).from(agentTasks).where(and(eq(agentTasks.agentId, a.id), inArray(agentTasks.status, ["running", "waiting_approval"]))).limit(1);
    if (busy.length) throw new BadInput(lmsg("console.thisAgentStillHasRunning"));
    await db.delete(agents).where(eq(agents.id, a.id)); // its tasks and group sessions cascade; its conversations stay
    const groups = await db.select().from(groupChats);
    for (const g of groups) if (g.memberIds.includes(a.id)) await db.update(groupChats).set({ memberIds: g.memberIds.filter((x) => x !== a.id) }).where(eq(groupChats.id, g.id));
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- tasks

  app.get("/agent-tasks", async (c) => {
    const status = c.req.query("status");
    const agentId = c.req.query("agentId");
    const conds: SQL[] = [];
    if (status) {
      const list = status.split(",").filter((s): s is AgentTaskStatus => TASK_STATUSES.includes(s as AgentTaskStatus));
      if (list.length) conds.push(inArray(agentTasks.status, list));
    }
    if (isUuid(agentId)) conds.push(eq(agentTasks.agentId, agentId));
    const limit = Math.min(500, Math.max(1, Number(c.req.query("limit") ?? 200) || 200));
    const rows = await c.get("database").db.select().from(agentTasks).where(conds.length ? and(...conds) : undefined).orderBy(desc(agentTasks.createdAt)).limit(limit);
    return c.json({ tasks: rows.map(taskDTO) });
  });

  app.post("/agent-tasks", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = c.get("database").db;
    if (!isUuid(body.agentId)) throw new BadInput(lmsg("console.chooseAnAgent"));
    const [agent] = await db.select().from(agents).where(eq(agents.id, body.agentId)).limit(1);
    if (!agent) throw new BadInput(lmsg("console.agentNotFound"));
    const title = typeof body.title === "string" ? body.title.trim().slice(0, 200) : "";
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!title) throw new BadInput(lmsg("console.enterATaskTitle"));
    if (!prompt) throw new BadInput(lmsg("console.enterTheTask"));
    if (prompt.length > 20_000) throw new BadInput(lmsg("console.theTaskIsTooLong"));
    const dependsOn: string[] = Array.isArray(body.dependsOn) ? [...new Set(body.dependsOn.filter(isUuid) as string[])] : [];
    if (dependsOn.length) {
      const found = await db.select({ id: agentTasks.id }).from(agentTasks).where(inArray(agentTasks.id, dependsOn));
      if (found.length !== dependsOn.length) throw new BadInput(lmsg("console.somePrerequisiteTasksWerentFound"));
    }
    const priority = Number.isInteger(body.priority) ? Math.max(-100, Math.min(100, body.priority)) : 0;
    const [row] = await db.insert(agentTasks).values({ title, prompt, agentId: agent.id, dependsOn, priority, origin: "user" }).returning();
    wakeDispatcher(c);
    lastAdvance = Date.now();
    runInBackground(c, orch.advance(c));
    return c.json(taskDTO(row), 201);
  });

  const findTask = async (c: Ctx) => {
    const id = c.req.param("id");
    if (!isUuid(id)) return undefined;
    const [t] = await c.get("database").db.select().from(agentTasks).where(eq(agentTasks.id, id)).limit(1);
    return t;
  };

  app.post("/agent-tasks/:id/cancel", async (c) => {
    const t = await findTask(c);
    if (!t) return c.json({ error: "not_found", message: tr(c, "console.taskNotFound") }, 404);
    const u = await orch.cancelTask(c, t.id);
    return c.json(taskDTO(u ?? t));
  });

  app.post("/agent-tasks/:id/retry", async (c) => {
    const t = await findTask(c);
    if (!t) return c.json({ error: "not_found", message: tr(c, "console.taskNotFound") }, 404);
    if (!AGENT_TASK_TERMINAL.includes(t.status as AgentTaskStatus) || t.status === "done") throw new BadInput(lmsg("console.onlyFailedOrCancelledTasks"));
    const [row] = await c.get("database").db.insert(agentTasks).values({
      title: t.title, prompt: t.prompt, agentId: t.agentId, priority: t.priority, dependsOn: t.dependsOn, parentTaskId: t.parentTaskId, origin: "user",
    }).returning();
    wakeDispatcher(c);
    runInBackground(c, orch.advance(c));
    return c.json(taskDTO(row), 201);
  });

  app.delete("/agent-tasks/:id", async (c) => {
    const t = await findTask(c);
    if (!t) return c.json({ error: "not_found", message: tr(c, "console.taskNotFound") }, 404);
    if (!AGENT_TASK_TERMINAL.includes(t.status as AgentTaskStatus)) throw new BadInput(lmsg("console.cancelTheTaskBeforeDeleting"));
    await c.get("database").db.delete(agentTasks).where(eq(agentTasks.id, t.id));
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- groups

  async function parseGroup(c: Ctx, body: any, existing?: GroupRow): Promise<Partial<typeof groupChats.$inferInsert>> {
    const out: Partial<typeof groupChats.$inferInsert> = {};
    if (body.title !== undefined || !existing) {
      const title = typeof body.title === "string" ? body.title.trim().slice(0, 100) : "";
      if (!title) throw new BadInput(lmsg("console.enterAGroupName"));
      out.title = title;
    }
    if (body.memberIds !== undefined || !existing) {
      const ids: string[] = Array.isArray(body.memberIds) ? [...new Set(body.memberIds.filter(isUuid) as string[])] : [];
      if (!ids.length) throw new BadInput(lmsg("console.chooseAtLeastOneMember"));
      if (ids.length > 12) throw new BadInput(lmsg("console.groupsCanHaveAtMost"));
      const found = await c.get("database").db.select({ id: agents.id }).from(agents).where(inArray(agents.id, ids));
      if (found.length !== ids.length) throw new BadInput(lmsg("console.someMembersWerentFound"));
      out.memberIds = ids;
    }
    if (body.mode !== undefined) {
      if (!GROUP_MODES.includes(body.mode)) throw new BadInput(lmsg("console.unknownSpeakingMode"));
      out.mode = body.mode;
    }
    if (body.maxTurns !== undefined) {
      const n = Number(body.maxTurns);
      if (!Number.isInteger(n) || n < 1 || n > 20) throw new BadInput(lmsg("console.thePerRoundTurnLimit"));
      out.maxTurns = n;
    }
    if (body.archived !== undefined) out.archived = body.archived === true;
    out.updatedAt = new Date();
    return out;
  }

  const findGroup = async (c: Ctx) => {
    const id = c.req.param("id");
    if (!isUuid(id)) return undefined;
    const [g] = await c.get("database").db.select().from(groupChats).where(eq(groupChats.id, id)).limit(1);
    return g;
  };

  async function groupState(c: Ctx, g: GroupRow): Promise<GroupStateDTO> {
    const db = c.get("database").db;
    const msgs = (await db.select().from(groupMessages).where(eq(groupMessages.groupId, g.id)).orderBy(desc(groupMessages.createdAt)).limit(200)).reverse();
    const [turn] = await db.select().from(groupTurns).where(eq(groupTurns.groupId, g.id)).orderBy(desc(groupTurns.createdAt)).limit(1);
    return {
      group: groupDTO(g, turn),
      messages: msgs.map(msgDTO),
      turn: turn ? { id: turn.id, status: turn.status, queue: turn.queue, turnsUsed: turn.turnsUsed, maxTurns: turn.maxTurns, currentAgentId: turn.currentAgentId, currentRunId: turn.currentRunId, error: turn.error } : null,
    };
  }

  app.get("/groups", async (c) => {
    const db = c.get("database").db;
    const rows = await db.select().from(groupChats).orderBy(desc(groupChats.updatedAt));
    const active = await db.select().from(groupTurns).where(eq(groupTurns.status, "active"));
    return c.json({ groups: rows.map((g) => groupDTO(g, active.find((t) => t.groupId === g.id))) });
  });

  app.post("/groups", async (c) => {
    const values = await parseGroup(c, await c.req.json().catch(() => ({})));
    const [row] = await c.get("database").db.insert(groupChats).values(values as typeof groupChats.$inferInsert).returning();
    return c.json(groupDTO(row), 201);
  });

  app.get("/groups/:id", async (c) => {
    const g = await findGroup(c);
    if (!g) return c.json({ error: "not_found", message: tr(c, "console.groupNotFound") }, 404);
    advanceSoon(c);
    return c.json(await groupState(c, g));
  });

  app.patch("/groups/:id", async (c) => {
    const g = await findGroup(c);
    if (!g) return c.json({ error: "not_found", message: tr(c, "console.groupNotFound") }, 404);
    const values = await parseGroup(c, await c.req.json().catch(() => ({})), g);
    const [row] = await c.get("database").db.update(groupChats).set(values).where(eq(groupChats.id, g.id)).returning();
    return c.json(groupDTO(row));
  });

  app.delete("/groups/:id", async (c) => {
    const g = await findGroup(c);
    if (!g) return c.json({ error: "not_found", message: tr(c, "console.groupNotFound") }, 404);
    await orch.stopGroup(c, g.id);
    await c.get("database").db.delete(groupChats).where(eq(groupChats.id, g.id)); // messages, sessions, turns cascade; agents' threads stay
    return c.json({ ok: true });
  });

  app.post("/groups/:id/messages", async (c) => {
    const g = await findGroup(c);
    if (!g) return c.json({ error: "not_found", message: tr(c, "console.groupNotFound") }, 404);
    const body = await c.req.json().catch(() => ({}));
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) throw new BadInput(lmsg("common.theMessageCantBeEmpty"));
    if (text.length > 20_000) throw new BadInput(lmsg("common.theMessageIsTooLong"));
    if (g.archived) throw new BadInput(lmsg("console.theGroupIsArchived"));
    await orch.postUserMessage(c, g.id, text);
    wakeDispatcher(c);
    lastAdvance = Date.now();
    runInBackground(c, orch.advance(c));
    const [fresh] = await c.get("database").db.select().from(groupChats).where(eq(groupChats.id, g.id)).limit(1);
    return c.json(await groupState(c, fresh), 201);
  });

  app.post("/groups/:id/stop", async (c) => {
    const g = await findGroup(c);
    if (!g) return c.json({ error: "not_found", message: tr(c, "console.groupNotFound") }, 404);
    await orch.stopGroup(c, g.id);
    return c.json(await groupState(c, g));
  });

  return orch;
}
