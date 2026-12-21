/**
 * 主控臺 tools: let an agent see the other agents and hand them work.
 *   agent_list     [read]   the console's agents (name, role)
 *   agent_delegate [write]  queue tasks for other agents; when the whole batch has finished, the results come back to
 *                           this conversation as a new turn (【主控臺回報】), so the agent can end its turn right away
 *   agent_tasks    [read]   status / results of the tasks this conversation delegated
 * Unlike `subagent` (synchronous, read-only, same model), a delegated task runs as the target agent itself: its project,
 * model, tools, permissions and approvals, in the background, for as long as it needs.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import type { Tool } from "../agent/tools";
import { agents, agentTasks } from "../db/schema";
import type { Database } from "../db/client";
import { LocalizedError, lmsg, pt, pz, type Locale } from "../i18n";

/** Delegation chains deeper than this are refused (a task delegating a task delegating a task …). */
export const MAX_DELEGATION_DEPTH = 3;
const MAX_BATCH = 10;

async function depthOf(database: Database, taskId: string | null): Promise<number> {
  let depth = 0;
  let id = taskId;
  while (id && depth <= MAX_DELEGATION_DEPTH + 1) {
    const [t] = await database.db.select({ parent: agentTasks.parentTaskId }).from(agentTasks).where(eq(agentTasks.id, id)).limit(1);
    if (!t) break;
    depth++;
    id = t.parent;
  }
  return depth;
}

export const agentListTool: Tool = {
  name: "agent_list",
  needsAgents: true,
  description: pz("prompt.tools.agents.listTheAgentsInThe"),
  parameters: { type: "object", properties: {} },
  risk: "read",
  async execute(_args, ctx) {
    const rows = await ctx.database.db.select().from(agents).orderBy(agents.name);
    return { agents: rows.map((a) => ({ name: a.name, role: a.description, kind: a.kind, enabled: a.enabled, tags: a.tags })) };
  },
};

export const agentDelegateTool: Tool = {
  name: "agent_delegate",
  needsAgents: true,
  description:
    pz("prompt.tools.agents.dispatchTasksToOtherAgents"),
  parameters: {
    type: "object",
    properties: {
      tasks: {
        type: "array",
        description: pz("prompt.tools.agents.tasksToDispatchAtMost"),
        items: {
          type: "object",
          properties: {
            agent: { type: "string", description: pz("prompt.tools.agents.agentNameAsListedBy") },
            title: { type: "string", description: pz("prompt.tools.agents.shortTitle") },
            task: { type: "string", description: pz("prompt.tools.agents.completeSelfContainedTaskDescription") },
            after: { type: "array", items: { type: "integer" }, description: pz("prompt.tools.agents.numbersOfTheTasksIn") },
            priority: { type: "integer", description: pz("prompt.tools.agents.priorityHigherNumbersGoFirst") },
          },
          required: ["agent", "title", "task"],
        },
      },
    },
    required: ["tasks"],
  },
  risk: "write",
  nonIdempotent: true,
  async execute(args, ctx) {
    const list = Array.isArray(args?.tasks) ? args.tasks : [];
    if (!list.length) throw new LocalizedError(lmsg("prompt.tools.agents.tasksCanTBeEmpty"));
    if (list.length > MAX_BATCH) throw new LocalizedError(lmsg("prompt.tools.agents.atMostTasksCanBe", { MAX_BATCH }));
    const db = ctx.database.db;
    // Is this conversation itself a delegated task? Then the new tasks are its children (depth-limited).
    const [self] = await db.select({ id: agentTasks.id }).from(agentTasks).where(eq(agentTasks.conversationId, ctx.conversationId)).orderBy(desc(agentTasks.createdAt)).limit(1);
    const parentTaskId = self?.id ?? null;
    if ((await depthOf(ctx.database, parentTaskId)) >= MAX_DELEGATION_DEPTH) throw new LocalizedError(lmsg("prompt.tools.agents.dispatchDepthLimitReachedLevels", { MAX_DELEGATION_DEPTH }));
    const all = await db.select().from(agents);
    const byName = new Map(all.map((a) => [a.name.trim().toLowerCase(), a]));
    const resolved = list.map((t: any, i: number) => {
      const name = typeof t?.agent === "string" ? t.agent.trim().replace(/^@/, "") : "";
      const agent = byName.get(name.toLowerCase());
      if (!agent) throw new LocalizedError(lmsg("prompt.tools.agents.taskAgentNotFoundAvailable", { p0: i + 1, name, Agent: all.map((a) => a.name).join(pt(ctx.locale, "prompt.common.sep")) || pt(ctx.locale, "prompt.tools.agents.noAgentsCreatedYet") }));
      if (!agent.enabled) throw new LocalizedError(lmsg("prompt.tools.agents.agentIsDisabled", { name: agent.name }));
      const title = typeof t?.title === "string" && t.title.trim() ? t.title.trim().slice(0, 200) : "";
      const task = typeof t?.task === "string" ? t.task.trim() : "";
      if (!title || !task) throw new LocalizedError(lmsg("prompt.tools.agents.taskIsMissingTitleOr", { p0: i + 1 }));
      if (task.length > 20_000) throw new LocalizedError(lmsg("prompt.tools.agents.taskSDescriptionIsToo", { p0: i + 1 }));
      const after = (Array.isArray(t?.after) ? t.after : []).map(Number).filter((n: number) => Number.isInteger(n));
      for (const n of after) if (n < 1 || n > list.length || n === i + 1) throw new LocalizedError(lmsg("prompt.tools.agents.taskSAfterNumberIs", { p0: i + 1, p1: n }));
      for (const n of after) if (n > i + 1) throw new LocalizedError(lmsg("prompt.tools.agents.taskCanOnlyWaitFor", { p0: i + 1 }));
      return { agent, title, task, after, priority: Number.isInteger(t?.priority) ? Math.max(-100, Math.min(100, t.priority)) : 0 };
    });
    const ids: string[] = [];
    for (const r of resolved) {
      const [row] = await db.insert(agentTasks).values({
        title: r.title, prompt: r.task, agentId: r.agent.id, priority: r.priority, dependsOn: r.after.map((n: number) => ids[n - 1]),
        parentTaskId, origin: "agent", createdByRunId: ctx.runId, createdByConversationId: ctx.conversationId, notifyParent: true,
      }).returning({ id: agentTasks.id });
      ids.push(row.id);
    }
    return {
      queued: resolved.map((r: { title: string; agent: { name: string } }, i: number) => ({ id: ids[i], title: r.title, agent: r.agent.name })),
      note: pt(ctx.locale, "prompt.tools.agents.queuedItStartsAfterThis"),
    };
  },
};

export const agentTasksTool: Tool = {
  name: "agent_tasks",
  needsAgents: true,
  description: pz("prompt.tools.agents.checkTheStatusAndResults"),
  parameters: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, description: pz("prompt.tools.agents.taskIdOmitAllTasks") } } },
  risk: "read",
  async execute(args, ctx) {
    const db = ctx.database.db;
    const ids = (Array.isArray(args?.ids) ? args.ids : []).filter((x: unknown) => typeof x === "string" && /^[0-9a-f-]{36}$/i.test(x as string));
    const rows = await db.select().from(agentTasks)
      .where(ids.length ? and(eq(agentTasks.createdByConversationId, ctx.conversationId), inArray(agentTasks.id, ids)) : eq(agentTasks.createdByConversationId, ctx.conversationId))
      .orderBy(desc(agentTasks.createdAt)).limit(30);
    const names = new Map((await db.select({ id: agents.id, name: agents.name }).from(agents)).map((a) => [a.id, a.name]));
    return {
      tasks: rows.map((t) => ({
        id: t.id, title: t.title, agent: names.get(t.agentId) ?? null, status: t.status,
        result: t.result ? (t.result.length > 6000 ? pt(ctx.locale, "prompt.tools.agents.truncated", { result: t.result.slice(0, 6000) }) : t.result) : null, error: t.error,
      })),
    };
  },
};

export const agentTools = [agentListTool, agentDelegateTool, agentTasksTool];
