/**
 * 主控臺 orchestrator: moves dispatched tasks and group chats forward.
 *
 * Serverless has no long-lived process, so everything is a resumable state machine in the database, advanced by
 * `advance()` — called when any run finishes (ChatApi.onRunFinished), on every cron tick, and while a console page is
 * open (its polling). Every step claims rows with a short lease (`FOR UPDATE SKIP LOCKED`), so concurrent callers
 * never start the same task or the same group turn twice, and a crashed caller only delays work by the lease.
 *
 *  tasks:  queued → (dependencies done, agent has capacity) → running ⇄ waiting_approval → done | failed | cancelled
 *          A batch created by one run's delegate_task calls is reported back to that run's conversation as a new turn
 *          once every task of the batch has finished.
 *  groups: one active `group_turns` row per group holds the speaker queue. Each agent answers in its own private
 *          thread (its project's instructions, tools, memory) fed with the group messages it has not seen yet; its
 *          final text is posted to the group, and @mentions of other members queue them, bounded by maxTurns.
 */
import { and, asc, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { AGENT_TASK_TERMINAL } from "../../../shared/src/index";
import type { Ctx } from "../context";
import type { Database } from "../db/client";
import { agents, agentTasks, groupChats, groupMessages, groupSessions, groupTurns, settings } from "../db/schema";
import { AssistantBuilder, streamChat, type Fetch } from "../llm";
import { helperModel } from "../memory";
import { recordLlmUsage } from "../usage";
import { isTerminal, localRunner, type AgentRow, type Runner, type RunState } from "./runners";
import type { ChatApi } from "../routes/chat";
import { deploymentLocale, errorText, lmsg, LocalizedError, requestLocale, tr, pt, type Locale } from "../i18n";

export const TASK_LEASE_SEC = 60;
export const TURN_LEASE_SEC = 90;
const MAX_TASKS_PER_TICK = 20;
const MAX_TURNS_PER_TICK = 20;
/** Characters of a dependency's / child's result handed on. */
const RESULT_CAP = 8_000;
/** Group messages shown to an agent per turn. */
const GROUP_WINDOW = 30;
export const PASS = "PASS";

type TaskRow = typeof agentTasks.$inferSelect;
type TurnRow = typeof groupTurns.$inferSelect;
type GroupRow = typeof groupChats.$inferSelect;

const cap = (s: string, n = RESULT_CAP, locale?: Locale) => (s.length > n ? pt(locale, "prompt.console.orchestrator.truncated", { p0: s.slice(0, n) }) : s);

export interface OrchestratorDeps {
  chat: ChatApi;
  fetch?: Fetch;
  /** Runner for remote agents (A2A client); local agents always use the ChatApi runner. */
  remote?: Runner;
}

export class Orchestrator {
  private local: Runner;
  constructor(private deps: OrchestratorDeps) {
    this.local = localRunner(deps.chat);
  }

  runnerFor(agent: AgentRow): Runner {
    if (agent.kind === "remote") {
      if (!this.deps.remote) throw new LocalizedError(lmsg("console.thisDeploymentDoesntSupportRemote"));
      return this.deps.remote;
    }
    return this.local;
  }

  private running: Promise<void> | null = null;
  private dirty = false;

  /**
   * Advance everything that can move. Calls overlapping in one isolate coalesce: a call while a pass runs marks it
   * dirty and the pass repeats once it ends (a run finishing during a pass is never missed). Never throws.
   */
  advance(c: Ctx): Promise<void> {
    if (this.running) {
      this.dirty = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        for (let pass = 0; pass < 10; pass++) {
          this.dirty = false;
          await this.pass(c);
          if (!this.dirty) break;
        }
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private async pass(c: Ctx): Promise<void> {
    for (const step of [() => this.syncTasks(c), () => this.notifyParents(c), () => this.dispatchTasks(c), () => this.advanceGroups(c)]) {
      try {
        await step();
      } catch (e) {
        console.error("[edgemind] console advance step failed", e);
      }
    }
  }

  // ---------------------------------------------------------------- tasks

  /** Mirror the state of running tasks' runs; finished runs become done / failed with their result. */
  async syncTasks(c: Ctx): Promise<void> {
    // background work: the deployment language (zh-TW unless one was chosen in Settings)
    const locale = await deploymentLocale(c.get("database"));
    const database = c.get("database");
    const db = database.db;
    const rows = await db.select().from(agentTasks).where(inArray(agentTasks.status, ["running", "waiting_approval"])).limit(200);
    for (const t of rows) {
      const runId = this.taskRunId(t);
      if (!runId) continue;
      const [agent] = await db.select().from(agents).where(eq(agents.id, t.agentId)).limit(1);
      if (!agent) continue;
      let st: RunState;
      try {
        st = await this.runnerFor(agent).state(c, agent, runId);
      } catch (e) {
        // Remote deployment unreachable: keep waiting (the next pass retries), but show why.
        await db.update(agentTasks).set({ error: tr(c, "console.couldntGetTheRunStatus", { error: e }), updatedAt: new Date() }).where(eq(agentTasks.id, t.id));
        continue;
      }
      const guard = and(eq(agentTasks.id, t.id), inArray(agentTasks.status, ["running", "waiting_approval"]));
      if (isTerminal(st.status)) {
        const ok = st.status === "completed";
        await db.update(agentTasks).set({
          status: ok ? "done" : "failed",
          result: st.finalText ?? (ok ? pt(locale, "prompt.console.orchestrator.noTextResult") : null),
          error: ok ? null : st.status === "stopped" ? tr(c, "console.theRunWasStopped") : (st.error ?? tr(c, "common.runFailed")),
          finishedAt: new Date(), updatedAt: new Date(),
        }).where(guard);
      } else {
        const next = st.status === "waiting_approval" ? "waiting_approval" : "running";
        if (next !== t.status || t.error) await db.update(agentTasks).set({ status: next, error: null, updatedAt: new Date() }).where(guard);
      }
    }
  }

  taskRunId(t: TaskRow): string | null {
    return (t as TaskRow & { remoteRunId?: string | null }).remoteRunId ?? t.runId;
  }

  /** Start queued tasks whose dependencies are done, within each agent's concurrency cap. */
  async dispatchTasks(c: Ctx): Promise<void> {
    // background work: the deployment language (zh-TW unless one was chosen in Settings)
    const locale = await deploymentLocale(c.get("database"));
    const database = c.get("database");
    const db = database.db;
    const claimed = await database.query<{ id: string }>(
      `UPDATE agent_tasks SET lease_until = now() + interval '${TASK_LEASE_SEC} seconds'
        WHERE id IN (
          SELECT id FROM agent_tasks
           WHERE status = 'queued' AND (lease_until IS NULL OR lease_until < now())
           ORDER BY priority DESC, created_at
           LIMIT ${MAX_TASKS_PER_TICK}
           FOR UPDATE SKIP LOCKED)
        RETURNING id`,
    );
    for (const { id } of claimed) {
      const [t] = await db.select().from(agentTasks).where(eq(agentTasks.id, id)).limit(1);
      if (!t || t.status !== "queued") continue;
      const release = () => db.update(agentTasks).set({ leaseUntil: null }).where(eq(agentTasks.id, id));
      const fail = (error: string) => db.update(agentTasks).set({ status: "failed", error, leaseUntil: null, finishedAt: new Date(), updatedAt: new Date() }).where(and(eq(agentTasks.id, id), eq(agentTasks.status, "queued")));
      try {
        // dependencies
        const deps = t.dependsOn.length ? await db.select().from(agentTasks).where(inArray(agentTasks.id, t.dependsOn)) : [];
        const broken = deps.filter((d) => d.status === "failed" || d.status === "cancelled");
        if (broken.length || deps.length < t.dependsOn.length) {
          await fail(tr(c, "console.prerequisiteTasksDidntComplete", { title: broken.map((d) => d.title).join(pt(locale, "prompt.common.sep")) || tr(c, "console.prerequisiteTasksWereDeleted") }));
          continue;
        }
        if (deps.some((d) => d.status !== "done")) {
          await release();
          continue;
        }
        const [agent] = await db.select().from(agents).where(eq(agents.id, t.agentId)).limit(1);
        if (!agent) {
          await fail(tr(c, "console.theAssignedAgentWasntFound"));
          continue;
        }
        if (!agent.enabled) {
          await release();
          continue;
        }
        const [{ n }] = await database.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM agent_tasks WHERE agent_id = $1 AND status IN ('running', 'waiting_approval')`, [agent.id],
        );
        if (Number(n) >= Math.max(1, agent.maxConcurrent)) {
          await release();
          continue;
        }
        const prompt = taskPrompt(agent, t, deps, locale);
        const r = await this.runnerFor(agent).start(c, agent, { prompt, title: tr(c, "console.task", { title: t.title }), origin: "console-task" });
        if ("busy" in r) {
          await release();
          continue;
        }
        const ids = agent.kind === "remote"
          ? { remoteRunId: r.runId, remoteConversationId: r.conversationId }
          : { runId: r.runId, conversationId: r.conversationId };
        await db.update(agentTasks).set({ status: "running", ...ids, startedAt: new Date(), leaseUntil: null, error: null, updatedAt: new Date() } as Partial<TaskRow>)
          .where(and(eq(agentTasks.id, id), eq(agentTasks.status, "queued")));
      } catch (e) {
        await fail(tr(c, "console.couldntStart", { error: e }));
      }
    }
  }

  /** Report finished delegate_task batches back to the conversation that created them (as its next turn). */
  async notifyParents(c: Ctx): Promise<void> {
    // background work: the deployment language (zh-TW unless one was chosen in Settings)
    const locale = await deploymentLocale(c.get("database"));
    const database = c.get("database");
    const db = database.db;
    const batches = await database.query<{ created_by_run_id: string }>(
      `SELECT created_by_run_id FROM agent_tasks
        WHERE notify_parent AND notified_at IS NULL AND created_by_run_id IS NOT NULL
        GROUP BY created_by_run_id
       HAVING bool_and(status IN ('done', 'failed', 'cancelled'))
        LIMIT 20`,
    );
    for (const { created_by_run_id: runId } of batches) {
      // claim the whole batch (only if it is still complete and nobody else claimed it)
      const claimed = await database.query<{ id: string }>(
        `UPDATE agent_tasks SET notified_at = now()
          WHERE created_by_run_id = $1 AND notify_parent AND notified_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM agent_tasks x WHERE x.created_by_run_id = $1 AND x.status NOT IN ('done', 'failed', 'cancelled'))
          RETURNING id`,
        [runId],
      );
      if (!claimed.length) continue;
      const tasks = await db.select().from(agentTasks).where(inArray(agentTasks.id, claimed.map((r) => r.id))).orderBy(asc(agentTasks.createdAt));
      const convId = tasks[0].createdByConversationId;
      const unclaim = () => db.update(agentTasks).set({ notifiedAt: null }).where(inArray(agentTasks.id, tasks.map((t) => t.id)));
      if (!convId) continue;
      const names = await agentNames(database, tasks.map((t) => t.agentId));
      const report = [
        pt(locale, "prompt.console.orchestrator.consoleReportAllTasksYou", { tasks: tasks.length }),
        ...tasks.map((t, i) => [
          pt(locale, "prompt.console.orchestrator.sep", { p0: i + 1, title: t.title, Agent: names.get(t.agentId) ?? "Agent", cancelled: t.status === "done" ? pt(locale, "prompt.console.orchestrator.done") : t.status === "cancelled" ? pt(locale, "prompt.console.orchestrator.cancelled") : pt(locale, "prompt.console.orchestrator.failed") }),
          t.status === "done" ? cap(t.result ?? "", undefined, locale) : pt(locale, "prompt.common.error", { error: t.error ?? pt(locale, "prompt.common.unknown") }),
        ].join("\n")),
        pt(locale, "prompt.console.orchestrator.continueYourOriginalWorkBased"),
      ].join("\n");
      try {
        const r = await this.deps.chat.startTurn(c, { conversationId: convId, prompt: report });
        if ("busy" in r) await unclaim(); // the coordinator is still talking: report on a later pass
      } catch (e) {
        console.error("[edgemind] console report failed", e);
        // conversation deleted: nothing to report to (keep notified so it does not retry forever)
      }
    }
  }

  // ---------------------------------------------------------------- groups

  async advanceGroups(c: Ctx): Promise<void> {
    const database = c.get("database");
    const claimed = await database.query<{ id: string }>(
      `UPDATE group_turns SET lease_until = now() + interval '${TURN_LEASE_SEC} seconds'
        WHERE id IN (
          SELECT id FROM group_turns
           WHERE status = 'active' AND (lease_until IS NULL OR lease_until < now())
           ORDER BY updated_at
           LIMIT ${MAX_TURNS_PER_TICK}
           FOR UPDATE SKIP LOCKED)
        RETURNING id`,
    );
    for (const { id } of claimed) {
      try {
        await this.advanceTurn(c, id);
      } catch (e) {
        await database.db.update(groupTurns).set({ status: "failed", error: errorText(requestLocale(c), e), leaseUntil: null, updatedAt: new Date() }).where(eq(groupTurns.id, id));
      }
    }
  }

  private async advanceTurn(c: Ctx, turnId: string): Promise<void> {
    const database = c.get("database");
    const db = database.db;
    for (let guard = 0; guard < 4; guard++) {
      const [turn] = await db.select().from(groupTurns).where(eq(groupTurns.id, turnId)).limit(1);
      if (!turn || turn.status !== "active") return;
      const [group] = await db.select().from(groupChats).where(eq(groupChats.id, turn.groupId)).limit(1);
      if (!group) return;
      const members = await db.select().from(agents).where(inArray(agents.id, group.memberIds.length ? group.memberIds : ["00000000-0000-0000-0000-000000000000"]));

      // 1. the agent speaking now
      if (turn.currentRunId && turn.currentAgentId) {
        const agent = members.find((a) => a.id === turn.currentAgentId) ?? (await db.select().from(agents).where(eq(agents.id, turn.currentAgentId)).limit(1))[0];
        if (!agent) {
          // the speaking agent was deleted: move on to the next one
          await db.update(groupTurns).set({ currentAgentId: null, currentRunId: null, currentStartedAt: null, updatedAt: new Date() }).where(eq(groupTurns.id, turn.id));
          continue;
        }
        const st = await this.runnerFor(agent).state(c, agent, turn.currentRunId);
        if (!isTerminal(st.status)) break; // still working / waiting for an approval
        const queue = [...turn.queue];
        if (st.status === "completed" && st.finalText && !isPass(st.finalText)) {
          const sess = await this.session(database, group.id, agent.id);
          await db.insert(groupMessages).values({
            groupId: group.id, senderType: "agent", agentId: agent.id, text: st.finalText, runId: agent.kind === "local" ? turn.currentRunId : null,
            conversationId: agent.kind === "local" ? sess.conversationId : null,
          });
          for (const m of mentionedMembers(st.finalText, members)) if (m.id !== agent.id && !queue.includes(m.id)) queue.push(m.id);
        } else if (st.status !== "completed") {
          await db.insert(groupMessages).values({ groupId: group.id, senderType: "system", agentId: agent.id, text: tr(c, "console.didntFinishReplying", { name: agent.name, error: st.status === "stopped" ? tr(c, "console.stopped") : st.error ?? tr(c, "common.runFailed") }) });
        }
        await db.update(groupTurns).set({ queue, currentAgentId: null, currentRunId: null, currentStartedAt: null, updatedAt: new Date() }).where(eq(groupTurns.id, turn.id));
        continue;
      }

      // 2. pick the next speaker
      const queue = [...turn.queue];
      let nextId: string | undefined;
      if (turn.turnsUsed < turn.maxTurns) {
        while (queue.length && !nextId) {
          const id = queue.shift()!;
          if (members.some((m) => m.id === id && m.enabled)) nextId = id;
        }
        if (!nextId && group.mode === "moderator") nextId = (await this.moderatorPick(c, group, members, turn)) ?? undefined;
      }
      if (!nextId) {
        await db.update(groupTurns).set({ status: "done", queue: [], leaseUntil: null, updatedAt: new Date() }).where(eq(groupTurns.id, turn.id));
        return;
      }
      const agent = members.find((m) => m.id === nextId)!;
      const started = await this.startSpeaker(c, group, members, agent);
      if (!started) {
        // its private thread is still busy (e.g. an earlier turn): try again on a later pass
        await db.update(groupTurns).set({ updatedAt: new Date() }).where(eq(groupTurns.id, turn.id));
        break;
      }
      await db.update(groupTurns).set({
        queue, turnsUsed: turn.turnsUsed + 1, currentAgentId: agent.id, currentRunId: started.runId, currentStartedAt: started.cutoff, updatedAt: new Date(),
      }).where(eq(groupTurns.id, turn.id));
      break;
    }
    await db.update(groupTurns).set({ leaseUntil: null }).where(eq(groupTurns.id, turnId));
  }

  async session(database: Database, groupId: string, agentId: string) {
    await database.db.insert(groupSessions).values({ groupId, agentId }).onConflictDoNothing();
    const [s] = await database.db.select().from(groupSessions).where(and(eq(groupSessions.groupId, groupId), eq(groupSessions.agentId, agentId))).limit(1);
    return s;
  }

  /** Feed the agent what it has not seen and start its turn. Null when its thread is busy. */
  private async startSpeaker(c: Ctx, group: GroupRow, members: AgentRow[], agent: AgentRow): Promise<{ runId: string; cutoff: Date } | null> {
    // background work: the deployment language (zh-TW unless one was chosen in Settings)
    const locale = await deploymentLocale(c.get("database"));
    const database = c.get("database");
    const db = database.db;
    const sess = await this.session(database, group.id, agent.id);
    const [{ now }] = await database.query<{ now: Date | string }>(`SELECT now() AS now`);
    const cutoff = new Date(now);
    const conds = [eq(groupMessages.groupId, group.id), ne(sql`coalesce(${groupMessages.agentId}::text, '')`, agent.id)];
    if (sess.seenUntil) conds.push(gt(groupMessages.createdAt, sess.seenUntil));
    const unseen = (await db.select().from(groupMessages).where(and(...conds)).orderBy(desc(groupMessages.createdAt)).limit(GROUP_WINDOW)).reverse();
    const names = new Map(members.map((m) => [m.id, m.name]));
    const prompt = groupPrompt(group, members, agent, unseen.map((m) => ({ who: m.senderType === "user" ? pt(locale, "prompt.common.user") : m.senderType === "system" ? pt(locale, "prompt.console.orchestrator.system") : names.get(m.agentId ?? "") ?? "Agent", text: m.text })), !sess.conversationId, locale);
    const r = await this.runnerFor(agent).start(c, agent, {
      prompt, title: tr(c, "console.group", { title: group.title, name: agent.name }), conversationId: sess.conversationId, origin: "console-group",
    });
    if ("busy" in r) return null;
    await db.update(groupSessions).set({ conversationId: r.conversationId, seenUntil: cutoff }).where(eq(groupSessions.id, sess.id));
    return { runId: r.runId, cutoff };
  }

  /** Moderator mode: the helper model names the next speaker, or ends the round. */
  private async moderatorPick(c: Ctx, group: GroupRow, members: AgentRow[], turn: TurnRow): Promise<string | null> {
    // background work: the deployment language (zh-TW unless one was chosen in Settings)
    const locale = await deploymentLocale(c.get("database"));
    const database = c.get("database");
    const [def] = await database.db.select().from(settings).where(eq(settings.key, "default_model_id")).limit(1);
    const model = await helperModel(database, c.get("encKey"), this.deps.fetch, typeof def?.value === "string" ? def.value : null);
    const enabled = members.filter((m) => m.enabled);
    if (!model || !enabled.length) return null;
    const recent = (await database.db.select().from(groupMessages).where(eq(groupMessages.groupId, group.id)).orderBy(desc(groupMessages.createdAt)).limit(12)).reverse();
    const names = new Map(members.map((m) => [m.id, m.name]));
    const transcript = recent.map((m) => `[${m.senderType === "user" ? pt(locale, "prompt.common.user") : names.get(m.agentId ?? "") ?? pt(locale, "prompt.console.orchestrator.system")}] ${cap(m.text, 1500, locale)}`).join("\n");
    const roster = enabled.map((m) => pt(locale, "prompt.common.sep2", { name: m.name, description: m.description || pt(locale, "prompt.console.orchestrator.noDescription") })).join("\n");
    const system = pt(locale, "prompt.console.orchestrator.youAreTheModeratorOf");
    const user = pt(locale, "prompt.console.orchestrator.membersOfGroupThisRound", { title: group.title, roster, turnsUsed: turn.turnsUsed, maxTurns: turn.maxTurns, transcript });
    const b = new AssistantBuilder();
    for await (const ev of streamChat(model.cfg, { model: model.model, system, messages: [{ role: "user", parts: [{ type: "text", text: user }] }], maxTokens: 50 }, { locale })) b.push(ev);
    if (b.usage) await recordLlmUsage(database, { providerId: model.providerId, model: model.model, modelRowId: model.modelRowId, usage: b.usage }).catch(() => {});
    if (b.error) return null;
    const out = b.message().parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
    if (!out || /^END\b/i.test(out)) return null;
    const hit = enabled.find((m) => out === m.name) ?? enabled.find((m) => out.includes(m.name));
    return hit?.id ?? null;
  }

  /** The owner posts in a group: record it and (re)start the round. */
  async postUserMessage(c: Ctx, groupId: string, text: string): Promise<void> {
    const db = c.get("database").db;
    const [group] = await db.select().from(groupChats).where(eq(groupChats.id, groupId)).limit(1);
    if (!group) throw new LocalizedError(lmsg("console.groupNotFound"));
    const members = await db.select().from(agents).where(inArray(agents.id, group.memberIds.length ? group.memberIds : ["00000000-0000-0000-0000-000000000000"]));
    const [msg] = await db.insert(groupMessages).values({ groupId, senderType: "user", text }).returning();
    const mentioned = mentionedMembers(text, members).map((m) => m.id);
    const ordered = group.memberIds.filter((id) => members.some((m) => m.id === id && m.enabled));
    const queue = group.mode === "moderator" ? mentioned : group.mode === "round_robin" ? (mentioned.length ? [...mentioned, ...ordered.filter((i) => !mentioned.includes(i))] : ordered) : (mentioned.length ? mentioned : ordered);
    const [active] = await db.select().from(groupTurns).where(and(eq(groupTurns.groupId, groupId), eq(groupTurns.status, "active"))).limit(1);
    if (active) {
      // a new owner message redirects the round; the agent speaking now finishes its answer first
      await db.update(groupTurns).set({ queue, turnsUsed: 0, maxTurns: group.maxTurns, triggerMessageId: msg.id, error: null, updatedAt: new Date() }).where(eq(groupTurns.id, active.id));
    } else {
      await db.insert(groupTurns).values({ groupId, triggerMessageId: msg.id, queue, maxTurns: group.maxTurns });
    }
    await db.update(groupChats).set({ updatedAt: new Date() }).where(eq(groupChats.id, groupId));
  }

  /** Stop the round (and the agent answering now). */
  async stopGroup(c: Ctx, groupId: string): Promise<void> {
    const db = c.get("database").db;
    const rows = await db.update(groupTurns).set({ status: "stopped", leaseUntil: null, updatedAt: new Date() })
      .where(and(eq(groupTurns.groupId, groupId), eq(groupTurns.status, "active"))).returning();
    for (const t of rows) {
      if (!t.currentRunId || !t.currentAgentId) continue;
      const [agent] = await db.select().from(agents).where(eq(agents.id, t.currentAgentId)).limit(1);
      if (agent) await this.runnerFor(agent).stop(c, agent, t.currentRunId).catch(() => {});
    }
  }

  /** Cancel a task (stops its run when it already started). */
  async cancelTask(c: Ctx, taskId: string): Promise<TaskRow | undefined> {
    const db = c.get("database").db;
    const [t] = await db.select().from(agentTasks).where(eq(agentTasks.id, taskId)).limit(1);
    if (!t || AGENT_TASK_TERMINAL.includes(t.status as never)) return t;
    const runId = this.taskRunId(t);
    if (runId) {
      const [agent] = await db.select().from(agents).where(eq(agents.id, t.agentId)).limit(1);
      if (agent) await this.runnerFor(agent).stop(c, agent, runId).catch(() => {});
    }
    const [u] = await db.update(agentTasks).set({ status: "cancelled", finishedAt: new Date(), leaseUntil: null, updatedAt: new Date() })
      .where(and(eq(agentTasks.id, taskId), inArray(agentTasks.status, ["queued", "running", "waiting_approval"]))).returning();
    return u ?? t;
  }
}

// ---------------------------------------------------------------- prompts & helpers

export function isPass(text: string): boolean {
  return text.trim().replace(/[。.!！]$/, "").toUpperCase() === PASS;
}

/** Members @mentioned in a text, in order of appearance (longest names first so "Dev Lead" beats "Dev"). */
export function mentionedMembers(text: string, members: AgentRow[]): AgentRow[] {
  const found: { at: number; m: AgentRow }[] = [];
  const taken: [number, number][] = [];
  for (const m of [...members].sort((a, b) => b.name.length - a.name.length)) {
    const needle = `@${m.name}`;
    let i = text.indexOf(needle);
    while (i >= 0) {
      const end = i + needle.length;
      if (!taken.some(([s, e]) => i < e && end > s)) {
        taken.push([i, end]);
        if (!found.some((f) => f.m.id === m.id)) found.push({ at: i, m });
      }
      i = text.indexOf(needle, end);
    }
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.m);
}

async function agentNames(database: Database, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await database.db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, [...new Set(ids)]));
  return new Map(rows.map((r) => [r.id, r.name]));
}

function roleBlock(agent: AgentRow, locale?: Locale): string {
  return [pt(locale, "prompt.console.orchestrator.youAre", { name: agent.name, description: agent.description ? pt(locale, "prompt.common.sep3", { description: agent.description }) : "" }), agent.instructions.trim()].filter(Boolean).join("\n");
}

export function taskPrompt(agent: AgentRow, t: TaskRow, deps: TaskRow[], locale?: Locale): string {
  return [
    pt(locale, "prompt.console.orchestrator.consoleTask", { title: t.title }),
    roleBlock(agent, locale),
    ...(deps.length ? [pt(locale, "prompt.console.orchestrator.resultsOfThePrerequisiteTasks"), ...deps.map((d) => `\n### ${d.title}\n${cap(d.result ?? "", undefined, locale)}`)] : []),
    pt(locale, "prompt.console.orchestrator.task"),
    t.prompt,
    pt(locale, "prompt.console.orchestrator.whenYouAreDoneYour"),
  ].join("\n");
}

export function groupPrompt(group: GroupRow, members: AgentRow[], agent: AgentRow, unseen: { who: string; text: string }[], first: boolean, locale?: Locale): string {
  const roster = members.filter((m) => m.id !== agent.id).map((m) => `@${m.name}${m.description ? pt(locale, "prompt.common.sep4", { description: m.description }) : ""}`).join(pt(locale, "prompt.common.sep")) || pt(locale, "prompt.console.orchestrator.noOtherMembers");
  return [
    pt(locale, "prompt.console.orchestrator.groupConversation", { title: group.title }),
    ...(first ? [roleBlock(agent, locale), pt(locale, "prompt.console.orchestrator.otherMembers", { roster })] : []),
    unseen.length ? pt(locale, "prompt.console.orchestrator.newMessagesSinceYourLast", { cap: unseen.map((m) => `[${m.who}] ${cap(m.text, 4000, locale)}`).join("\n\n") }) : pt(locale, "prompt.console.orchestrator.noNewMessages"),
    pt(locale, "prompt.console.orchestrator.replyInTheGroupAs", { name: agent.name, PASS }),
  ].join("\n");
}

/** Run ids a console agent owns (task runs and group turns) — used to label approvals and usage. */
export async function consoleRunOwners(database: Database, runIds: string[]): Promise<Map<string, { agentId: string; source: "task" | "group" }>> {
  const out = new Map<string, { agentId: string; source: "task" | "group" }>();
  if (!runIds.length) return out;
  const tasks = await database.db.select({ runId: agentTasks.runId, agentId: agentTasks.agentId }).from(agentTasks).where(inArray(agentTasks.runId, runIds));
  for (const t of tasks) if (t.runId) out.set(t.runId, { agentId: t.agentId, source: "task" });
  const turns = await database.query<{ run_id: string; agent_id: string }>(
    `SELECT DISTINCT r.id AS run_id, s.agent_id FROM runs r JOIN group_sessions s ON s.conversation_id = r.conversation_id::text WHERE r.id = ANY($1::uuid[])`,
    [runIds],
  );
  for (const t of turns) if (!out.has(t.run_id)) out.set(t.run_id, { agentId: t.agent_id, source: "group" });
  return out;
}
