/**
 * How the console starts and watches an agent's run. Local agents run in this deployment (ChatApi: background runs
 * in a project); remote agents (see ./remote.ts) are A2A agents (any implementation, another EdgeMind included) or
 * other EdgeMind deployments through their legacy Agent API (./remote-legacy.ts).
 */
import { and, desc, eq } from "drizzle-orm";
import type { RunStatus } from "../../../shared/src/index";
import { TERMINAL_RUN_STATUSES } from "../../../shared/src/index";
import type { Ctx } from "../context";
import type { Database } from "../db/client";
import { agents, messages, toolApprovals } from "../db/schema";
import { abortLocalRun, closeStoppedRun } from "../agent/loop";
import { getRun, transition, STALE_LEASE_MS } from "../agent/store";
import type { ChatApi } from "../routes/chat";
import { tr } from "../i18n";

export type AgentRow = typeof agents.$inferSelect;

/** How a remote agent is reached: A2A (./remote.ts) or the legacy EdgeMind Agent API (./remote-legacy.ts). */
export type RemoteProtocol = "a2a" | "edgemind";
/** The protocol of a remote agent; rows without one (saved before the column) are A2A only if A2A was set up for them. */
export const protocolOf = (a: Pick<AgentRow, "remoteProtocol" | "a2aInterface">): RemoteProtocol =>
  a.remoteProtocol === "a2a" || a.remoteProtocol === "edgemind" ? a.remoteProtocol : a.a2aInterface ? "a2a" : "edgemind";

export interface StartArgs {
  prompt: string;
  /** Title of a new conversation. */
  title: string;
  /** Continue this conversation (local id, or the remote deployment's) instead of opening a new one. */
  conversationId?: string | null;
  /** conversations.origin of a new local conversation. */
  origin: "console-task" | "console-group";
}

export type StartResult = { runId: string; conversationId: string } | { busy: true };

export interface RunState {
  status: RunStatus | "missing";
  /** Text of the run's last assistant message (the deliverable), once it finished. */
  finalText: string | null;
  error: string | null;
  pendingApprovals: number;
}

export interface Runner {
  start(c: Ctx, agent: AgentRow, args: StartArgs): Promise<StartResult>;
  state(c: Ctx, agent: AgentRow, runId: string): Promise<RunState>;
  stop(c: Ctx, agent: AgentRow, runId: string): Promise<void>;
}

export const isTerminal = (s: RunState["status"]) => s === "missing" || TERMINAL_RUN_STATUSES.includes(s as RunStatus);

/** Text parts of the run's last assistant message. */
export async function runFinalText(database: Database, runId: string): Promise<string | null> {
  const rows = await database.db.select({ parts: messages.parts }).from(messages)
    .where(and(eq(messages.runId, runId), eq(messages.role, "assistant"))).orderBy(desc(messages.createdAt)).limit(5);
  for (const r of rows) {
    const t = r.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
    if (t) return t;
  }
  return null;
}

/** Stop a local run the way POST /runs/:id/stop does (idle runs close at once, a running one is asked to stop). */
export async function stopLocalRun(database: Database, runId: string): Promise<void> {
  const run = await getRun(database, runId);
  if (!run) return;
  const status = run.status as RunStatus;
  if (TERMINAL_RUN_STATUSES.includes(status)) return;
  if (status === "pending" || status === "paused" || status === "waiting_approval") {
    if (await transition(database, runId, [status], { status: "stopping" })) await closeStoppedRun(database, run);
    return;
  }
  if (status === "stopping" && Date.now() - run.updatedAt.getTime() > STALE_LEASE_MS) {
    await closeStoppedRun(database, run);
    return;
  }
  await transition(database, runId, ["running"], { status: "stopping" });
  abortLocalRun(runId);
}

export function localRunner(chat: ChatApi): Runner {
  return {
    async start(c, agent, a) {
      if (a.conversationId) {
        const r = await chat.startTurn(c, { conversationId: a.conversationId, prompt: a.prompt, modelId: agent.modelId });
        return "busy" in r ? { busy: true } : r;
      }
      return chat.startConversationRun(c, {
        prompt: a.prompt, title: a.title, projectId: agent.projectId, modelId: agent.modelId, permissionMode: agent.permissionMode, origin: a.origin,
      });
    },
    async state(c, _agent, runId) {
      const database = c.get("database");
      const run = await getRun(database, runId);
      if (!run) return { status: "missing", finalText: null, error: tr(c, "common.runNotFound"), pendingApprovals: 0 };
      const status = run.status as RunStatus;
      const pending = status === "waiting_approval"
        ? (await database.db.select({ id: toolApprovals.id }).from(toolApprovals).where(and(eq(toolApprovals.runId, runId), eq(toolApprovals.status, "pending")))).length
        : 0;
      const done = TERMINAL_RUN_STATUSES.includes(status);
      return { status, finalText: done ? await runFinalText(database, runId) : null, error: run.error, pendingApprovals: pending };
    },
    async stop(c, _agent, runId) {
      await stopLocalRun(c.get("database"), runId);
    },
  };
}
