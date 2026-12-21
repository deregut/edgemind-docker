/**
 * A2A server: this deployment as an agent any A2A client can use (another EdgeMind's 主控臺, or any other A2A agent).
 * Off until the owner turns it on in 設定 → A2A.
 *
 *   GET  /.well-known/agent-card.json      (rewritten by each platform to /api/a2a/agent-card.json; public)
 *   POST /api/a2a                          JSON-RPC binding, v1.0 (SendMessage, GetTask, ListTasks, CancelTask) and
 *                                          v0.3 (message/send, tasks/get, tasks/cancel)
 *   /api/a2a/rest/…                        HTTP+JSON binding, v1.0: POST message:send, GET tasks, GET tasks/{id},
 *                                          POST tasks/{id}:cancel
 *
 * Model: a Task is one run, its contextId the conversation. Every skill on the card is one project (plus `general`).
 * A run waiting for a tool approval or an ask_user answer is TASK_STATE_INPUT_REQUIRED; the client answers with a
 * message on the same task (text, or the structured data of the approvals extension, see docs/a2a.md).
 * Authentication: `Authorization: Bearer em_…` (設定 → A2A; only the SHA-256 is stored). A token only ever sees the
 * conversations A2A opened (conversations.origin = 'a2a'), never the owner's own chats.
 * Not offered (declared false on the card, answered with the errors the spec requires): streaming, push
 * notifications, extended card.
 */
import type { Context, Hono, MiddlewareHandler } from "hono";
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { ApprovalDecision, RunStatus } from "../../../shared/src/index";
import { TERMINAL_RUN_STATUSES } from "../../../shared/src/index";
import type { Ctx, HonoEnv } from "../context";
import { apiTokens, conversations, projects, runs, settings, toolApprovals } from "../db/schema";
import { BadInput } from "../lib/errors";
import { randomToken, timingSafeEqual } from "../lib/crypto";
import { getRun } from "../agent/store";
import { runFinalText, stopLocalRun } from "../console/runners";
import { APP_VERSION } from "../version";
import type { ChatApi } from "../routes/chat";
import {
  A2AError, APPROVALS_EXTENSION, ERR, httpStatusOf, INTERRUPTED_STATES, normMessage, normState, parseVersion,
  task03, TERMINAL_STATES, textOf, type A2AVersion, type Message, type Task, type TaskState,
} from "./protocol";
import { errorText, lmsg, type Locale, messageOf, requestLocale, t, tr, tz } from "../i18n";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
/** conversations.origin of the conversations A2A opened ('agent-api': the ones the EdgeMind Agent API opened). */
export const A2A_ORIGIN = "a2a";
/** Origins a token may see: A2A's own and the EdgeMind Agent API's (routes/agent-api.ts), shared by both servers. */
export const VISIBLE_ORIGINS = [A2A_ORIGIN, "agent-api"];
export const TOKEN_PREFIX = "em_";
export const A2A_SETTINGS_KEY = "a2a_server";
export const GENERAL_SKILL = "general";
const DOCS_URL = "https://github.com/scupro/edgemind/blob/main/docs/a2a.md";
/** A blocking SendMessage waits at most this long, then answers with the task still working (platform time caps). */
export const BLOCK_MS = 20_000;
const MAX_TEXT = 50_000;

export interface A2AServerSettings {
  enabled: boolean;
  name: string;
  description: string;
  /** Project of messages that name no skill; null = a conversation outside any project. */
  defaultProjectId: string | null;
  /** Projects offered as skills; null = every project that is not archived. */
  projectIds: string[] | null;
  /** The legacy EdgeMind Agent API (/api/agent-api/v1, routes/agent-api.ts): on unless turned off, independent of `enabled`. */
  agentApiEnabled: boolean;
}
const DEFAULTS: A2AServerSettings = { enabled: false, name: "EdgeMind", description: tz("a2a.edgemindPersonalAiAgent"), defaultProjectId: null, projectIds: null, agentApiEnabled: true };

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function loadA2ASettings(c: Ctx): Promise<A2AServerSettings> {
  const [row] = await c.get("database").db.select().from(settings).where(eq(settings.key, A2A_SETTINGS_KEY)).limit(1);
  const v = (row?.value ?? {}) as Partial<A2AServerSettings>;
  return {
    enabled: v.enabled === true,
    name: typeof v.name === "string" && v.name.trim() ? v.name : DEFAULTS.name,
    // unset (or the stored zh-TW default) ⇒ the default description in the request's language
    description: typeof v.description === "string" && v.description.trim() && v.description !== DEFAULTS.description ? v.description : tr(c, "a2a.edgemindPersonalAiAgent"),
    defaultProjectId: typeof v.defaultProjectId === "string" ? v.defaultProjectId : null,
    projectIds: Array.isArray(v.projectIds) ? v.projectIds.filter((x) => typeof x === "string") : null,
    agentApiEnabled: v.agentApiEnabled !== false,
  };
}

/**
 * The api_tokens row of a Bearer header (em_…), touching last_used_at at most once a minute; null when missing,
 * malformed, unknown or revoked. Shared by the A2A server and the EdgeMind Agent API: one token works on both.
 */
export async function tokenFromHeader(c: Ctx, header: string | undefined): Promise<typeof apiTokens.$inferSelect | null> {
  const given = /^Bearer\s+(\S+)$/i.exec(header ?? "")?.[1];
  if (!given || !given.startsWith(TOKEN_PREFIX)) return null;
  const hash = await sha256Hex(given);
  const [t] = await c.get("database").db.select().from(apiTokens).where(and(eq(apiTokens.tokenHash, hash), isNull(apiTokens.revokedAt))).limit(1);
  if (!t || !timingSafeEqual(t.tokenHash, hash)) return null;
  if (!t.lastUsedAt || Date.now() - t.lastUsedAt.getTime() > 60_000) {
    await c.get("database").db.update(apiTokens).set({ lastUsedAt: new Date() }).where(eq(apiTokens.id, t.id));
  }
  return t;
}

// ------------------------------------------------ token management (owner, cookie-authenticated), shared by both APIs

export async function listTokens(c: Context<HonoEnv>) {
  const rows = await c.get("database").db.select().from(apiTokens).where(isNull(apiTokens.revokedAt)).orderBy(desc(apiTokens.createdAt));
  return c.json({ tokens: rows.map((t) => ({ id: t.id, name: t.name, preview: t.preview, lastUsedAt: t.lastUsedAt?.toISOString() ?? null, createdAt: t.createdAt.toISOString() })) });
}

export async function createToken(c: Context<HonoEnv>, defaultName = tr(c, "a2a.a2aClient")) {
  const body = await c.req.json().catch(() => ({}));
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : defaultName;
  const token = `${TOKEN_PREFIX}${randomToken(32)}`;
  const [row] = await c.get("database").db.insert(apiTokens).values({ name, tokenHash: await sha256Hex(token), preview: `${TOKEN_PREFIX}…${token.slice(-4)}` }).returning();
  // the only time the token is ever shown
  return c.json({ id: row.id, name: row.name, preview: row.preview, token, createdAt: row.createdAt.toISOString() }, 201);
}

export async function revokeToken(c: Context<HonoEnv>) {
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json({ error: "not_found" }, 404);
  await c.get("database").db.update(apiTokens).set({ revokedAt: new Date() }).where(eq(apiTokens.id, id));
  return c.json({ ok: true });
}

/** Projects offered as skills. */
async function skillProjects(c: Ctx, s: A2AServerSettings) {
  const all = await c.get("database").db.select({ id: projects.id, name: projects.name, description: projects.description }).from(projects).where(eq(projects.archived, false)).orderBy(projects.name);
  return s.projectIds ? all.filter((p) => s.projectIds!.includes(p.id)) : all;
}

export function endpoints(origin: string) {
  return { rpc: `${origin}/api/a2a`, rest: `${origin}/api/a2a/rest`, card: `${origin}/.well-known/agent-card.json`, agentApi: `${origin}/api/agent-api/v1` };
}

/** The Agent Card: v1.0 fields, plus the v0.3 ones (url, preferredTransport, protocolVersion, security) so 0.3 clients can use it too. */
export async function buildCard(c: Ctx, origin: string, s: A2AServerSettings) {
  const e = endpoints(origin);
  const ps = await skillProjects(c, s);
  const skills = [
    { id: GENERAL_SKILL, name: tr(c, "a2a.normal"), description: s.defaultProjectId ? tr(c, "a2a.generalTasksHandledByThe") : tr(c, "a2a.generalTasksNotInAny"), tags: ["general"], inputModes: ["text/plain"], outputModes: ["text/plain"] },
    ...ps.map((p) => ({ id: p.id, name: p.name, description: (p.description ?? "").trim() || tr(c, "a2a.edgemindProject", { name: p.name }), tags: ["project"], inputModes: ["text/plain"], outputModes: ["text/plain"] })),
  ];
  return {
    name: s.name,
    description: s.description,
    version: APP_VERSION,
    documentationUrl: DOCS_URL,
    supportedInterfaces: [
      { url: e.rpc, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url: e.rest, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" },
      { url: e.rpc, protocolBinding: "JSONRPC", protocolVersion: "0.3" },
    ],
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
      extensions: [{ uri: APPROVALS_EXTENSION, description: tr(c, "a2a.toolCallsThatNeedApproval"), required: false }],
    },
    // one object read by both dialects: v1.0 reads httpAuthSecurityScheme, v0.3 reads type / scheme
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer", description: tr(c, "a2a.aTokenGeneratedInSettings") }, type: "http", scheme: "bearer" } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    security: [{ bearer: [] }],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills,
    // v0.3
    protocolVersion: "0.3.0",
    url: e.rpc,
    preferredTransport: "JSONRPC",
    additionalInterfaces: [{ url: e.rpc, transport: "JSONRPC" }],
  };
}

/** Origin the outside world reaches this deployment at (the card's URLs). */
function publicOrigin(c: Context<HonoEnv>): string {
  const u = new URL(c.req.url);
  const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const host = c.req.header("x-forwarded-host")?.split(",")[0]?.trim();
  return `${proto && /^https?$/.test(proto) ? proto : u.protocol.replace(":", "")}://${host || u.host}`;
}

// ---------------------------------------------------------------- run ⇄ task

function stateOf(status: RunStatus): TaskState {
  switch (status) {
    case "pending": return "TASK_STATE_SUBMITTED";
    case "running": case "paused": case "stopping": return "TASK_STATE_WORKING";
    case "waiting_approval": return "TASK_STATE_INPUT_REQUIRED";
    case "completed": return "TASK_STATE_COMPLETED";
    case "failed": return "TASK_STATE_FAILED";
    case "stopped": return "TASK_STATE_CANCELED";
    default: return "TASK_STATE_WORKING";
  }
}
const RUN_STATUSES_OF: Partial<Record<TaskState, RunStatus[]>> = {
  TASK_STATE_SUBMITTED: ["pending"], TASK_STATE_WORKING: ["running", "paused", "stopping"], TASK_STATE_INPUT_REQUIRED: ["waiting_approval"],
  TASK_STATE_COMPLETED: ["completed"], TASK_STATE_FAILED: ["failed"], TASK_STATE_CANCELED: ["stopped"],
};

type RunRow = NonNullable<Awaited<ReturnType<typeof getRun>>>;
type ApprovalRow = typeof toolApprovals.$inferSelect;

const agentMsg = (task: { id: string; contextId: string }, parts: Message["parts"], extensions?: string[]): Message => ({
  messageId: crypto.randomUUID(), role: "ROLE_AGENT", taskId: task.id, contextId: task.contextId, parts, ...(extensions ? { extensions } : {}),
});

async function pendingOf(c: Ctx, runId: string): Promise<ApprovalRow[]> {
  return c.get("database").db.select().from(toolApprovals)
    .where(and(eq(toolApprovals.runId, runId), eq(toolApprovals.status, "pending"), sql`${toolApprovals.kind} <> 'client'`)).orderBy(toolApprovals.createdAt);
}

function describeApprovals(list: ApprovalRow[], locale: Locale): string {
  const lines = list.map((a) => {
    if (a.kind === "question") {
      const q = (a.args as { question?: string; choices?: string[] } | null) ?? {};
      return t(locale, "a2a.question", { question: q.question ?? "", choices: q.choices?.length ? t(locale, "a2a.choices", { choices: q.choices.join(" / ") }) : "" });
    }
    const args = JSON.stringify(a.args ?? {});
    return t(locale, "a2a.approvalNeededForToolCall", { toolName: a.toolName, args: args.length > 300 ? `${args.slice(0, 300)}…` : args });
  });
  const hasApproval = list.some((a) => a.kind !== "question");
  return [...lines, hasApproval ? t(locale, "a2a.replyApproveAllowOnceApprove") : t(locale, "a2a.replyWithTheAnswer")].join("\n");
}

export async function taskOf(c: Ctx, run: RunRow): Promise<Task> {
  const status = run.status as RunStatus;
  const ids = { id: run.id, contextId: run.conversationId };
  const task: Task = { ...ids, status: { state: stateOf(status), timestamp: run.updatedAt.toISOString() } };
  if (status === "waiting_approval") {
    const list = await pendingOf(c, run.id);
    task.status.message = agentMsg(ids, [
      { text: describeApprovals(list, requestLocale(c)) },
      {
        data: { approvals: list.map((a) => ({ toolCallId: a.toolCallId, toolName: a.toolName, kind: a.kind === "question" ? "question" : "approval", args: a.args ?? {} })) },
        mediaType: "application/json", metadata: { extension: APPROVALS_EXTENSION },
      },
    ], [APPROVALS_EXTENSION]);
  } else if (status === "completed") {
    const text = (await runFinalText(c.get("database"), run.id)) ?? "";
    task.artifacts = [{ artifactId: `${run.id}-result`, name: "result", parts: [{ text }] }];
  } else if (status === "failed" || status === "stopped") {
    task.status.message = agentMsg(ids, [{ text: run.error || (status === "stopped" ? tr(c, "common.cancelled") : tr(c, "common.runFailed")) }]);
  }
  return task;
}

// ---------------------------------------------------------------- operations

interface OpCtx { c: Context<HonoEnv>; version: A2AVersion; chat: ChatApi; settings: A2AServerSettings }

async function visibleRun(c: Ctx, id: unknown): Promise<RunRow | undefined> {
  if (!isUuid(id)) return undefined;
  const database = c.get("database");
  const run = await getRun(database, id);
  if (!run) return undefined;
  const [conv] = await database.db.select({ origin: conversations.origin }).from(conversations).where(eq(conversations.id, run.conversationId)).limit(1);
  return conv && VISIBLE_ORIGINS.includes(conv.origin ?? "") ? run : undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait (bounded) until the run is terminal or interrupted. */
async function settle(c: Ctx, runId: string, ms: number): Promise<RunRow> {
  const deadline = Date.now() + ms;
  let run = (await getRun(c.get("database"), runId))!;
  while (Date.now() < deadline) {
    const st = stateOf(run.status as RunStatus);
    if (TERMINAL_STATES.includes(st) || INTERRUPTED_STATES.includes(st)) break;
    await sleep(400);
    run = (await getRun(c.get("database"), runId))!;
  }
  return run;
}

const YES = /^(approve|approved|allow|allow_once|yes|y|ok|okay|允許|同意|批准|核准|好|可以)\b/i;
const ALWAYS = /^(approve_conversation|allow_conversation|always|本對話都允許|都允許|總是允許)/i;
const NO = /^(deny|denied|reject|no|n|拒絕|不允許|不要|不行|否)\b/i;
function decisionOf(raw: unknown): ApprovalDecision | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (ALWAYS.test(s)) return "allow_conversation";
  if (YES.test(s)) return "allow_once";
  if (NO.test(s)) return "deny";
  return null;
}

/** A message on an input-required task: decide its pending approvals / answer its questions. */
async function answerTask(o: OpCtx, run: RunRow, msg: Message) {
  const pending = await pendingOf(o.c, run.id);
  if (!pending.length) throw new A2AError(ERR.unsupported, lmsg("a2a.thisTaskHasNoPending"));
  const decide = async (a: ApprovalRow, decision: ApprovalDecision, answer?: string) => {
    const res = await o.chat.decide(o.c, run.id, a.toolCallId, decision, a.kind === "question" ? answer : undefined);
    if (res.status >= 400) {
      const b = (await res.json().catch(() => ({}))) as { message?: string };
      throw new A2AError(res.status === 404 ? ERR.taskNotFound : ERR.invalidParams, b.message ?? lmsg("a2a.couldntProcessTheRequestHttp", { status: res.status }));
    }
  };
  // structured answers (approvals extension): { approvals: [{ toolCallId, decision?, answer? }] } or one such object
  const data = msg.parts.flatMap((p) => (p.data && typeof p.data === "object" ? [p.data as Record<string, unknown>] : []));
  const items = data.flatMap((d) => (Array.isArray(d.approvals) ? d.approvals : d.toolCallId ? [d] : [])) as Record<string, unknown>[];
  if (items.length) {
    for (const it of items) {
      const a = pending.find((p) => p.toolCallId === it.toolCallId);
      if (!a) throw new A2AError(ERR.invalidParams, lmsg("a2a.noPendingToolcallid", { toolCallId: String(it.toolCallId) }));
      if (a.kind === "question") {
        const ans = typeof it.answer === "string" ? it.answer.trim() : "";
        if (ans) await decide(a, "allow_once", ans.slice(0, 20_000));
        else if (decisionOf(it.decision) === "deny") await decide(a, "deny");
        else throw new A2AError(ERR.invalidParams, lmsg("a2a.aQuestionNeedsAnAnswer"));
      } else {
        const d = decisionOf(it.decision);
        if (!d) throw new A2AError(ERR.invalidParams, lmsg("a2a.decisionMustBeApproveApprove"));
        await decide(a, d);
      }
    }
    return;
  }
  const text = textOf(msg.parts);
  if (!text) throw new A2AError(ERR.invalidParams, lmsg("a2a.replyWithText"));
  const questions = pending.filter((a) => a.kind === "question");
  const approvals = pending.filter((a) => a.kind !== "question");
  if (approvals.length) {
    const d = decisionOf(text);
    if (!d) throw new A2AError(ERR.invalidParams, lmsg("a2a.thisTaskIsWaitingFor"));
    for (const a of approvals) await decide(a, d);
    return;
  }
  // questions: the text answers the first one still open
  await decide(questions[0], "allow_once", text.slice(0, 20_000));
}

async function sendMessage(o: OpCtx, params: any): Promise<Task> {
  const c = o.c;
  if (!params || typeof params !== "object" || !params.message || typeof params.message !== "object") throw new A2AError(ERR.invalidParams, lmsg("a2a.messageIsMissing"));
  const msg = normMessage(params.message);
  if (!msg.parts.length) throw new A2AError(ERR.invalidParams, lmsg("a2a.messagePartsMustNotBe"));
  if (msg.parts.some((p) => p.raw !== undefined)) throw new A2AError(ERR.contentType, lmsg("a2a.sendingFileContentsDirectlyIsnt"));
  const cfg = (params.configuration ?? {}) as { returnImmediately?: boolean; blocking?: boolean };
  const blocking = o.version === "1.0" ? cfg.returnImmediately !== true : cfg.blocking === true;
  const db = c.get("database").db;

  // continue a task (an answer to its input-required state)
  if (msg.taskId) {
    const run = await visibleRun(c, msg.taskId);
    if (!run) throw new A2AError(ERR.taskNotFound, lmsg("a2a.taskNotFound"));
    if (msg.contextId && msg.contextId !== run.conversationId) throw new A2AError(ERR.invalidParams, lmsg("a2a.contextidDoesntMatchTheTask"));
    const st = stateOf(run.status as RunStatus);
    if (TERMINAL_STATES.includes(st)) throw new A2AError(ERR.unsupported, lmsg("a2a.theTaskHasEndedAnd"));
    if (st !== "TASK_STATE_INPUT_REQUIRED") throw new A2AError(ERR.unsupported, lmsg("a2a.theTaskIsStillRunning"));
    await answerTask(o, run, msg);
    return taskOf(c, blocking ? await settle(c, run.id, BLOCK_MS) : (await getRun(c.get("database"), run.id))!);
  }

  const text = [textOf(msg.parts), ...msg.parts.flatMap((p) => (p.url ? [tz("a2a.attachment", { filename: p.filename ?? "", url: p.url }).trim()] : [])),
    ...msg.parts.flatMap((p) => (p.data !== undefined ? [tz("a2a.data", { data: JSON.stringify(p.data).slice(0, 10_000) })] : []))].filter(Boolean).join("\n");
  if (!text) throw new A2AError(ERR.invalidParams, lmsg("a2a.theMessageHasNoText"));
  if (text.length > MAX_TEXT) throw new A2AError(ERR.invalidParams, lmsg("common.theMessageIsTooLong"));

  let started: { runId: string; conversationId: string };
  if (msg.contextId) {
    // a new task in an existing context (only contexts this server created)
    const [conv] = isUuid(msg.contextId) ? await db.select().from(conversations).where(eq(conversations.id, msg.contextId)).limit(1) : [];
    if (!conv || !VISIBLE_ORIGINS.includes(conv.origin ?? "")) throw new A2AError(ERR.invalidParams, lmsg("a2a.thisContextidIsntAcceptedOnly"));
    const r = await o.chat.startTurn(c, { conversationId: conv.id, prompt: text });
    if ("busy" in r) throw new A2AError(ERR.unsupported, lmsg("a2a.aTaskIsStillRunning", { runId: r.runId }));
    started = r;
  } else {
    const meta = { ...(params.metadata ?? {}), ...(msg.metadata ?? {}) } as Record<string, unknown>;
    const skill = [meta.skillId, meta.skill].find((x) => typeof x === "string" && x) as string | undefined;
    let projectId = o.settings.defaultProjectId;
    if (skill && skill !== GENERAL_SKILL) {
      const ps = await skillProjects(c, o.settings);
      if (!ps.some((p) => p.id === skill)) throw new A2AError(ERR.invalidParams, lmsg("a2a.noSuchSkill", { skill }));
      projectId = skill;
    }
    if (projectId) {
      const [p] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.id, projectId), eq(projects.archived, false))).limit(1);
      if (!p) projectId = null;
    }
    const title = `[A2A] ${text.replace(/\s+/g, " ").slice(0, 60)}`;
    started = await o.chat.startConversationRun(c, { prompt: text, title, projectId, modelId: null, permissionMode: null, origin: A2A_ORIGIN });
  }
  const run = blocking ? await settle(c, started.runId, BLOCK_MS) : (await getRun(c.get("database"), started.runId))!;
  return taskOf(c, run);
}

async function getTask(o: OpCtx, params: any): Promise<Task> {
  const run = await visibleRun(o.c, params?.id);
  if (!run) throw new A2AError(ERR.taskNotFound, lmsg("a2a.taskNotFound"));
  return taskOf(o.c, run);
}

async function cancelTask(o: OpCtx, params: any): Promise<Task> {
  const run = await visibleRun(o.c, params?.id);
  if (!run) throw new A2AError(ERR.taskNotFound, lmsg("a2a.taskNotFound"));
  if (TERMINAL_RUN_STATUSES.includes(run.status as RunStatus)) throw new A2AError(ERR.taskNotCancelable, lmsg("a2a.theTaskHasEndedAnd2"));
  await stopLocalRun(o.c.get("database"), run.id);
  return taskOf(o.c, (await getRun(o.c.get("database"), run.id))!);
}

async function listTasks(o: OpCtx, params: any) {
  const p = params ?? {};
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(String(p.pageSize ?? 50), 10) || 50));
  const conds = [inArray(conversations.origin, VISIBLE_ORIGINS)];
  if (p.contextId) {
    if (!isUuid(p.contextId)) return { tasks: [], nextPageToken: "", pageSize, totalSize: 0 };
    conds.push(eq(runs.conversationId, p.contextId));
  }
  if (p.status && p.status !== "TASK_STATE_UNSPECIFIED") {
    const sts = RUN_STATUSES_OF[normState(p.status)];
    if (!sts) return { tasks: [], nextPageToken: "", pageSize, totalSize: 0 };
    conds.push(inArray(runs.status, sts));
  }
  if (p.statusTimestampAfter) {
    const t = new Date(String(p.statusTimestampAfter));
    if (Number.isNaN(t.getTime())) throw new A2AError(ERR.invalidParams, lmsg("a2a.statustimestampafterMustBeAnIso"));
    conds.push(sql`${runs.updatedAt} > ${t.toISOString()}`);
  }
  const db = o.c.get("database").db;
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(runs).innerJoin(conversations, eq(conversations.id, runs.conversationId)).where(and(...conds));
  if (p.pageToken) {
    let cur: { t: string; id: string };
    try {
      cur = JSON.parse(atob(String(p.pageToken)));
    } catch {
      throw new A2AError(ERR.invalidParams, lmsg("a2a.invalidPagetoken"));
    }
    if (!isUuid(cur.id) || Number.isNaN(new Date(cur.t).getTime())) throw new A2AError(ERR.invalidParams, lmsg("a2a.invalidPagetoken"));
    conds.push(or(lt(runs.updatedAt, new Date(cur.t)), and(eq(runs.updatedAt, new Date(cur.t)), lt(runs.id, cur.id)))!);
  }
  const rows = await db.select({ id: runs.id }).from(runs).innerJoin(conversations, eq(conversations.id, runs.conversationId))
    .where(and(...conds)).orderBy(desc(runs.updatedAt), desc(runs.id)).limit(pageSize + 1);
  const page = rows.slice(0, pageSize);
  const tasks: Task[] = [];
  for (const r of page) {
    const run = await getRun(o.c.get("database"), r.id);
    if (!run) continue;
    const t = await taskOf(o.c, run);
    if (p.includeArtifacts !== true && p.includeArtifacts !== "true") delete t.artifacts;
    tasks.push(t);
  }
  const last = page[page.length - 1];
  const lastRun = last ? await getRun(o.c.get("database"), last.id) : undefined;
  const nextPageToken = rows.length > pageSize && lastRun ? btoa(JSON.stringify({ t: lastRun.updatedAt.toISOString(), id: lastRun.id })) : "";
  return { tasks, nextPageToken, pageSize, totalSize: n };
}

// ---------------------------------------------------------------- JSON-RPC

const METHODS_10 = new Set(["SendMessage", "SendStreamingMessage", "GetTask", "ListTasks", "CancelTask", "SubscribeToTask",
  "CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig", "ListTaskPushNotificationConfigs", "DeleteTaskPushNotificationConfig", "GetExtendedAgentCard"]);
const METHODS_03 = new Set(["message/send", "message/stream", "tasks/get", "tasks/cancel", "tasks/resubscribe", "tasks/pushNotificationConfig/set",
  "tasks/pushNotificationConfig/get", "tasks/pushNotificationConfig/list", "tasks/pushNotificationConfig/delete", "agent/getAuthenticatedExtendedCard"]);

async function rpcDispatch(o: OpCtx, method: string, params: any): Promise<unknown> {
  const v03 = o.version === "0.3";
  const out = (t: Task) => (v03 ? task03(t) : t);
  switch (method) {
    case "SendMessage": case "message/send": {
      const t = await sendMessage(o, params);
      return v03 ? task03(t) : { task: t };
    }
    case "GetTask": case "tasks/get": return out(await getTask(o, params));
    case "CancelTask": case "tasks/cancel": return out(await cancelTask(o, params));
    case "ListTasks": return listTasks(o, params);
    case "SendStreamingMessage": case "message/stream": case "SubscribeToTask": case "tasks/resubscribe":
      throw new A2AError(ERR.unsupported, lmsg("a2a.thisAgentDoesntSupportStreaming"));
    case "GetExtendedAgentCard": case "agent/getAuthenticatedExtendedCard":
      throw new A2AError(ERR.unsupported, lmsg("a2a.thisAgentHasNoExtended"));
    default:
      if (method.toLowerCase().includes("pushnotification")) throw new A2AError(ERR.pushNotSupported, lmsg("a2a.thisAgentDoesntSupportPush"));
      throw new A2AError(ERR.methodNotFound, `Method not found: ${method}`);
  }
}

// ---------------------------------------------------------------- mount

export function mountA2AServer(app: Hono<HonoEnv>, chat: ChatApi) {
  // ------------------------------------------------ owner (cookie-authenticated): settings and tokens

  app.get("/settings/a2a", async (c) => {
    const s = await loadA2ASettings(c);
    return c.json({ ...s, endpoints: endpoints(publicOrigin(c)) });
  });

  app.put("/settings/a2a", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const cur = await loadA2ASettings(c);
    const next: A2AServerSettings = { ...cur };
    if (body.enabled !== undefined) next.enabled = body.enabled === true;
    if (body.agentApiEnabled !== undefined) next.agentApiEnabled = body.agentApiEnabled === true;
    if (body.name !== undefined) next.name = String(body.name).trim().slice(0, 80) || DEFAULTS.name;
    if (body.description !== undefined) next.description = String(body.description).trim().slice(0, 500) || DEFAULTS.description;
    if (body.defaultProjectId !== undefined) {
      if (body.defaultProjectId !== null && !isUuid(body.defaultProjectId)) throw new BadInput(lmsg("a2a.theDefaultProjectIdIs"));
      next.defaultProjectId = body.defaultProjectId;
    }
    if (body.projectIds !== undefined) {
      if (body.projectIds !== null && (!Array.isArray(body.projectIds) || !body.projectIds.every(isUuid))) throw new BadInput(lmsg("a2a.projectidsMustBeAnArray"));
      next.projectIds = body.projectIds;
    }
    await c.get("database").db.insert(settings).values({ key: A2A_SETTINGS_KEY, value: next })
      .onConflictDoUpdate({ target: settings.key, set: { value: next, updatedAt: new Date() } });
    return c.json({ ...next, endpoints: endpoints(publicOrigin(c)) });
  });

  app.get("/settings/a2a/tokens", (c) => listTokens(c));
  app.post("/settings/a2a/tokens", (c) => createToken(c));
  app.delete("/settings/a2a/tokens/:id", (c) => revokeToken(c));

  // ------------------------------------------------ public card, Bearer-authenticated protocol

  const disabled = (c: Context<HonoEnv>) => c.json({ error: "not_found", message: tr(c, "a2a.thisDeploymentHasntEnabledA2a") }, 404);

  app.get("/a2a/agent-card.json", async (c) => {
    const s = await loadA2ASettings(c);
    if (!s.enabled) return disabled(c);
    const card = await buildCard(c, publicOrigin(c), s);
    const body = JSON.stringify(card);
    const etag = `"${(await sha256Hex(body)).slice(0, 32)}"`;
    if (c.req.header("if-none-match") === etag) return c.body(null, 304, { etag, "cache-control": "public, max-age=300" });
    return c.body(body, 200, { "content-type": "application/json", etag, "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
  });

  const auth: MiddlewareHandler<HonoEnv> = async (c, next) => {
    if (c.req.path.endsWith("/a2a/agent-card.json")) return next();
    const s = await loadA2ASettings(c);
    if (!s.enabled) return disabled(c);
    c.set("a2aSettings", s);
    const challenge = { "www-authenticate": 'Bearer realm="a2a"' };
    const fail = (message: string) => (c.req.path.includes("/a2a/rest")
      ? c.json({ error: { code: 401, status: "UNAUTHENTICATED", message } }, 401, challenge)
      : c.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }, 401, challenge));
    const header = c.req.header("authorization");
    const given = /^Bearer\s+(\S+)$/i.exec(header ?? "")?.[1];
    if (!given || !given.startsWith(TOKEN_PREFIX)) return fail(tr(c, "a2a.aBearerTokenIsRequired"));
    if (!(await tokenFromHeader(c, header))) return fail(tr(c, "a2a.theTokenIsInvalidOr"));
    return next();
  };
  app.use("/a2a", auth);
  app.use("/a2a/*", auth);

  const opCtx = (c: Context<HonoEnv>, version: A2AVersion): OpCtx => ({ c, version, chat, settings: c.get("a2aSettings") });

  app.post("/a2a", async (c) => {
    let req: any;
    try {
      req = JSON.parse(await c.req.text());
    } catch {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: ERR.parse, message: "Invalid JSON payload" } });
    }
    if (Array.isArray(req)) return c.json({ jsonrpc: "2.0", id: null, error: { code: ERR.invalidRequest, message: tr(c, "a2a.batchRequestsArentSupported") } });
    const id = req && (typeof req.id === "string" || typeof req.id === "number") ? req.id : null;
    if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") return c.json({ jsonrpc: "2.0", id, error: { code: ERR.invalidRequest, message: "Request payload validation error" } });
    const header = c.req.header("a2a-version") ?? c.req.query("A2A-Version");
    let version: A2AVersion | null;
    if (header) {
      version = parseVersion(header);
      if (!version) return c.json({ jsonrpc: "2.0", id, error: new A2AError(ERR.versionNotSupported, lmsg("a2a.a2aIsntSupported10", { header })).toJsonRpc(requestLocale(c)) });
      const known = version === "1.0" ? METHODS_10 : METHODS_03;
      if (!known.has(req.method)) return c.json({ jsonrpc: "2.0", id, error: { code: ERR.methodNotFound, message: `Method not found in A2A ${version}: ${req.method}` } });
    } else {
      // no header means 0.3 (§3.6.2); a v1.0 method name without the header is accepted as v1.0
      version = METHODS_10.has(req.method) ? "1.0" : "0.3";
    }
    try {
      const result = await rpcDispatch(opCtx(c, version), req.method, req.params ?? {});
      return c.json({ jsonrpc: "2.0", id, result });
    } catch (e) {
      if (e instanceof A2AError) return c.json({ jsonrpc: "2.0", id, error: e.toJsonRpc(requestLocale(c)) });
      if (e instanceof BadInput) return c.json({ jsonrpc: "2.0", id, error: { code: ERR.invalidParams, message: errorText(requestLocale(c), e) } });
      console.error("[edgemind] a2a", e);
      return c.json({ jsonrpc: "2.0", id, error: { code: ERR.internal, message: "Internal error" } });
    }
  });

  // HTTP+JSON binding (v1.0). Paths carry `:` verbs (message:send, tasks/{id}:cancel), routed by hand.
  app.all("/a2a/rest/*", async (c) => {
    const ct = { "content-type": "application/a2a+json" };
    const err = (e: A2AError) => {
      const status = e.httpStatus ?? httpStatusOf(e.code);
      const j = e.toJsonRpc(requestLocale(c));
      return c.body(JSON.stringify({ error: { code: status, status: status === 404 ? "NOT_FOUND" : status === 500 ? "INTERNAL" : "FAILED_PRECONDITION", message: j.message, ...(j.data ? { details: j.data } : {}) } }), status as 400, ct);
    };
    const ok = (body: unknown) => c.body(JSON.stringify(body), 200, ct);
    const header = c.req.header("a2a-version") ?? c.req.query("A2A-Version");
    if (header && parseVersion(header) !== "1.0") return err(new A2AError(ERR.versionNotSupported, lmsg("a2a.thisInterfaceOnlySupportsA2a", { header })));
    const path = decodeURIComponent(new URL(c.req.url).pathname.replace(/^.*\/a2a\/rest/, ""));
    const method = c.req.method;
    const o = opCtx(c, "1.0");
    try {
      if (method === "POST" && path === "/message:send") {
        const body = await c.req.json().catch(() => null);
        if (!body) throw new A2AError(ERR.invalidParams, "Invalid JSON payload");
        return ok({ task: await sendMessage(o, body) });
      }
      if (method === "POST" && (path === "/message:stream" || /^\/tasks\/[^/]+:subscribe$/.test(path))) throw new A2AError(ERR.unsupported, lmsg("a2a.thisAgentDoesntSupportStreaming2"));
      if (method === "GET" && path === "/extendedAgentCard") throw new A2AError(ERR.unsupported, lmsg("a2a.thisAgentHasNoExtended"));
      if (/^\/tasks\/[^/]+\/pushNotificationConfigs/.test(path)) throw new A2AError(ERR.pushNotSupported, lmsg("a2a.thisAgentDoesntSupportPush"));
      if (method === "GET" && path === "/tasks") {
        const q = c.req.query();
        return ok(await listTasks(o, q));
      }
      let m = /^\/tasks\/([^/:]+)$/.exec(path);
      if (method === "GET" && m) return ok(await getTask(o, { id: m[1] }));
      m = /^\/tasks\/([^/:]+):cancel$/.exec(path);
      if (method === "POST" && m) return ok(await cancelTask(o, { id: m[1] }));
      throw new A2AError(ERR.methodNotFound, lmsg("a2a.notFound", { method, path }), 404);
    } catch (e) {
      if (e instanceof A2AError) return err(e);
      if (e instanceof BadInput) return err(new A2AError(ERR.invalidParams, messageOf(e)));
      console.error("[edgemind] a2a rest", e);
      return err(new A2AError(ERR.internal, "Internal error", 500));
    }
  });
}

/** The well-known card path every platform rewrites to the API (see platform/*.ts). */
export const WELL_KNOWN_CARD = ["/.well-known/agent-card.json", "/.well-known/agent.json"];
export function rewriteWellKnown(req: Request): Request {
  const u = new URL(req.url);
  if (!WELL_KNOWN_CARD.includes(u.pathname)) return req;
  u.pathname = "/api/a2a/agent-card.json";
  return new Request(u.toString(), req);
}

