/**
 * M10: automatic memory + conversation compaction.
 *  - Auto recall: every model step gets the top-K memories relevant to the latest user turn (vector with a
 *    similarity floor, keyword fallback), cached per segment so a multi-step run embeds the query once.
 *  - Auto extraction: after a run completes, a helper model reads the last exchange plus related existing
 *    memories and returns JSON ops (add / update / none); source = "auto".
 *  - Compaction: when the prompt nears the context window, older turns of the active branch are summarized
 *    into conversations.summary (summaryUpTo = last covered message); assembleContext then sends the summary
 *    instead of those turns. The cut always lands before a user message so tool calls stay paired.
 */
import { recordLlmUsage, spendStatus } from "../usage";
import { eq } from "drizzle-orm";
import { DEFAULT_MEMORY_SETTINGS, type MemorySettingsDTO, type Message, type Part } from "../../../shared/src/index";
import type { Database } from "../db/client";
import { conversations, memories, runs } from "../db/schema";
import { getSetting } from "../lib/settings";
import { collect, resolveModel, streamChat, type ResolvedModel } from "../llm";
import { loadBranch, type MessageRow } from "../agent/context";
import { embedFields, searchMemories, type MemorySearchCtx } from "../tools/memory";
import { LocalizedError, deploymentLocale, lmsg, pt, type Locale } from "../i18n";

type Fetch = typeof fetch;

export async function getMemorySettings(database: Database): Promise<MemorySettingsDTO> {
  const v = (await getSetting<Partial<MemorySettingsDTO>>(database, "memory_settings")) ?? {};
  const emb = (await getSetting<string>(database, "embedding_model_id")) ?? null;
  return {
    ...DEFAULT_MEMORY_SETTINGS,
    ...v,
    embeddingModelId: emb || null,
    compaction: { ...DEFAULT_MEMORY_SETTINGS.compaction, ...(v.compaction ?? {}) },
  };
}

export function normalizeMemorySettings(body: any): Partial<MemorySettingsDTO> {
  const out: Partial<MemorySettingsDTO> = {};
  const num = (v: unknown, min: number, max: number, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d);
  const D = DEFAULT_MEMORY_SETTINGS;
  out.autoRecall = body?.autoRecall !== undefined ? !!body.autoRecall : D.autoRecall;
  out.recallK = Math.round(num(body?.recallK, 1, 20, D.recallK));
  out.minScore = num(body?.minScore, 0, 1, D.minScore);
  out.autoExtract = body?.autoExtract !== undefined ? !!body.autoExtract : D.autoExtract;
  out.helperModelId = typeof body?.helperModelId === "string" && body.helperModelId ? body.helperModelId : null;
  const c = body?.compaction ?? {};
  out.compaction = {
    enabled: c.enabled !== undefined ? !!c.enabled : D.compaction.enabled,
    threshold: num(c.threshold, 0.3, 0.95, D.compaction.threshold),
    defaultContextTokens: Math.round(num(c.defaultContextTokens, 4000, 10_000_000, D.compaction.defaultContextTokens)),
    keepRecentRatio: num(c.keepRecentRatio, 0.05, 0.6, D.compaction.keepRecentRatio),
  };
  return out;
}

// ---------------- auto recall ----------------

/** Cache of recalled sections per (conversation, query) for the lifetime of one segment. */
export function memoryRecaller(ctx: Omit<MemorySearchCtx, "conversationId" | "projectId">) {
  const cache = new Map<string, string>();
  return async (input: { conversationId: string; projectId: string | null; query: string; locale?: Locale }): Promise<string> => {
    const q = input.query.trim().slice(0, 2000);
    if (!q) return "";
    const key = `${input.conversationId}|${input.locale ?? ""}|${q}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const s = await getMemorySettings(ctx.database);
    let text = "";
    if (s.autoRecall) {
      const r = await searchMemories({ ...ctx, conversationId: input.conversationId, projectId: input.projectId }, q, s.recallK, { minScore: s.minScore }).catch(() => null);
      if (r?.results.length) {
        const label = { global: pt(input.locale, "prompt.memory.index.global"), project: pt(input.locale, "prompt.memory.index.project"), conversation: pt(input.locale, "prompt.memory.index.thisConversation") } as Record<string, string>;
        text =
          pt(input.locale, "prompt.memory.index.possiblyRelevantLongTermMemories") +
          r.results.map((m) => pt(input.locale, "prompt.memory.index.id", { scope: label[m.scope] ?? m.scope, content: m.content.replace(/\s+/g, " ").slice(0, 500), id: m.id })).join("\n");
      }
    }
    cache.set(key, text);
    return text;
  };
}

// ---------------- token estimate & compaction ----------------

/** Rough token estimate: CJK ≈ 1 token/char, other text ≈ 1 token/4 chars, images ≈ 1000. */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const ch of text) if (/[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(ch)) cjk++;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

export function partTokens(p: Part): number {
  switch (p.type) {
    case "text":
    case "reasoning":
      return estimateTokens(p.text ?? "");
    case "tool_call":
      return estimateTokens(JSON.stringify(p.args ?? {})) + 10;
    case "tool_result":
      return estimateTokens(typeof p.result === "string" ? p.result : JSON.stringify(p.result ?? "")) + 10;
    case "image":
      return 1000;
    case "file":
      return 2000;
    default:
      return 50;
  }
}

export const messageTokens = (m: Pick<Message, "parts">) => m.parts.reduce((n, p) => n + partTokens(p), 4);

function renderForSummary(rows: MessageRow[], maxChars: number, locale?: Locale): string {
  const lines: string[] = [];
  for (const r of rows) {
    for (const p of r.parts) {
      if (p.type === "text" && p.text.trim()) lines.push(pt(locale, "prompt.common.sep5", { name: r.role === "user" ? pt(locale, "prompt.common.user") : pt(locale, "prompt.memory.index.assistant"), error: p.text.trim() }));
      else if (p.type === "tool_call") lines.push(pt(locale, "prompt.memory.index.assistantCalledTool", { name: p.name, args: JSON.stringify(p.args ?? {}).slice(0, 300) }));
      else if (p.type === "tool_result") {
        const t = typeof p.result === "string" ? p.result : JSON.stringify(p.result ?? "");
        lines.push(pt(locale, "prompt.memory.index.toolResult", { isError: p.isError ? pt(locale, "prompt.common.error2") : "", p1: t.slice(0, 600) }));
      }
    }
  }
  let out = lines.join("\n");
  if (out.length > maxChars) out = pt(locale, "prompt.memory.index.omitted", { maxChars: out.slice(0, maxChars / 2), maxChars2: out.slice(-maxChars / 2) });
  return out;
}

/**
 * Decide whether the active branch needs compaction and where to cut. Returns the index (exclusive) of the
 * branch prefix to summarize, always just before a user message, or null.
 */
export function compactionCut(branch: MessageRow[], coveredUntil: number, budgetTokens: number, keepTokens: number, systemTokens: number): number | null {
  const sizes = branch.map((m) => messageTokens(m));
  const live = sizes.slice(coveredUntil).reduce((a, b) => a + b, 0) + systemTokens;
  if (live <= budgetTokens) return null;
  // keep the longest recent suffix that starts at a user message and fits in keepTokens
  let kept = 0;
  let cut = -1;
  for (let i = branch.length - 1; i > coveredUntil; i--) {
    kept += sizes[i];
    if (kept > keepTokens) break;
    if (branch[i].role === "user") cut = i;
  }
  if (cut < 0) {
    // even the latest turn exceeds keepTokens: keep just that turn
    const lastUser = branch.map((m) => m.role).lastIndexOf("user");
    return lastUser > coveredUntil ? lastUser : null;
  }
  return cut;
}

export async function summarize(model: ResolvedModel, previousSummary: string | null, rows: MessageRow[], signal?: AbortSignal, locale?: Locale): Promise<string> {
  const transcript = renderForSummary(rows, 60_000, locale);
  const b = await collect(
    streamChat(
      model.cfg,
      {
        model: model.model,
        system:
          pt(locale, "prompt.memory.index.youCompressTheEarlierPart"),
        messages: [
          {
            role: "user",
            parts: [{ type: "text", text: pt(locale, "prompt.memory.index.conversationToMergeIntoThe", { previousSummary: previousSummary ? pt(locale, "prompt.memory.index.previousSummary", { previousSummary }) : "", transcript }) }],
          },
        ],
        maxTokens: 2000,
      },
      { signal, locale },
    ),
  );
  if (b.error) throw new LocalizedError(lmsg("prompt.memory.index.summarizationFailed", { message: b.error.message }));
  const text = b.message().parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
  if (!text) throw new LocalizedError(lmsg("prompt.memory.index.theSummarizationModelReturnedNothing"));
  return text.slice(0, 12_000);
}

/** Index (exclusive) of the branch prefix covered by the stored summary (0 when none / not on this branch). */
export function coveredIndex(branch: MessageRow[], summaryUpTo: string | null): number {
  if (!summaryUpTo) return 0;
  const i = branch.findIndex((m) => m.id === summaryUpTo);
  return i < 0 ? 0 : i + 1;
}

export interface CompactResult {
  compacted: boolean;
  summarizedMessages?: number;
}

/**
 * Compact the conversation's active branch if needed (or always when `force`).
 * `contextTokens` = model window; `systemTokens` = rest of the prompt (system + tools).
 */
export async function maybeCompact(
  database: Database, conversationId: string, leafId: string, model: ResolvedModel, opts: { force?: boolean; systemTokens?: number; signal?: AbortSignal; helper?: ResolvedModel | null; locale?: Locale } = {},
): Promise<CompactResult> {
  const s = await getMemorySettings(database);
  if (!s.compaction.enabled && !opts.force) return { compacted: false };
  const [conv] = await database.db.select().from(conversations).where(eq(conversations.id, conversationId)).limit(1);
  if (!conv) return { compacted: false };
  const branch = await loadBranch(database, conversationId, leafId);
  const covered = coveredIndex(branch, conv.summaryUpTo);
  const window = model.contextLength ?? s.compaction.defaultContextTokens;
  const budget = opts.force ? 0 : Math.floor(window * s.compaction.threshold);
  const keep = Math.floor(window * s.compaction.keepRecentRatio);
  const cut = compactionCut(branch, covered, budget, keep, opts.systemTokens ?? 0);
  if (cut === null || cut <= covered) return { compacted: false };
  const prev = covered > 0 ? conv.summary : null;
  const summary = await summarize(opts.helper ?? model, prev, branch.slice(covered, cut), opts.signal, opts.locale);
  await database.db.update(conversations).set({ summary, summaryUpTo: branch[cut - 1].id, summaryUpdatedAt: new Date() }).where(eq(conversations.id, conversationId));
  return { compacted: true, summarizedMessages: cut - covered };
}

export async function helperModel(database: Database, encKey: Uint8Array, fetchFn: Fetch | undefined, fallbackModelRowId: string | null): Promise<ResolvedModel | null> {
  const s = await getMemorySettings(database);
  for (const id of [s.helperModelId, fallbackModelRowId]) {
    if (!id) continue;
    try {
      return await resolveModel(database, encKey, id, fetchFn);
    } catch {
      /* try the next one */
    }
  }
  return null;
}

// ---------------- auto extraction ----------------

const textOf = (rows: MessageRow[], role: string) =>
  rows.filter((m) => m.role === role).flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : []))).join("\n").trim();

function parseOps(raw: string): { op: string; id?: string; content?: string; scope?: string }[] {
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(raw);
  const body = (m ? m[1] : raw).trim();
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end < start) return [];
  try {
    const v = JSON.parse(body.slice(start, end + 1));
    return Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : [];
  } catch {
    return [];
  }
}

export interface ExtractResult {
  added: number;
  updated: number;
  skipped?: string;
}

/** After a completed run: extract durable facts from the last exchange (user turn → final answer). */
export async function extractMemories(database: Database, encKey: Uint8Array, fetchFn: Fetch, runId: string): Promise<ExtractResult> {
  const s = await getMemorySettings(database);
  if (!s.autoExtract) return { added: 0, updated: 0, skipped: "disabled" };
  const [run] = await database.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
  if (!run || run.status !== "completed") return { added: 0, updated: 0, skipped: "not_completed" };
  const [conv] = await database.db.select().from(conversations).where(eq(conversations.id, run.conversationId)).limit(1);
  if (!conv?.activeLeafId) return { added: 0, updated: 0, skipped: "no_leaf" };
  const branch = await loadBranch(database, conv.id, conv.activeLeafId);
  const lastUser = branch.map((m) => m.role).lastIndexOf("user");
  if (lastUser < 0) return { added: 0, updated: 0, skipped: "no_user" };
  const exchange = branch.slice(lastUser);
  const userText = textOf(exchange, "user");
  if (userText.length < 8) return { added: 0, updated: 0, skipped: "too_short" };
  const assistantText = textOf(exchange, "assistant");
  const model = await helperModel(database, encKey, fetchFn, run.modelId);
  if (!model) return { added: 0, updated: 0, skipped: "no_model" };
  const spend = await spendStatus(database);
  if (spend.daily === "blocked" || spend.monthly === "blocked") return { added: 0, updated: 0, skipped: "spend_cap" };
  // the run's language (interactive turns store it; otherwise the deployment setting) — zh-TW when never chosen
  const locale: Locale = (run.checkpoint as { locale?: Locale } | null)?.locale ?? (await deploymentLocale(database));

  const ctx: MemorySearchCtx = { database, encKey, fetch: fetchFn, conversationId: conv.id, projectId: conv.projectId, runId };
  const related = await searchMemories(ctx, userText.slice(0, 1000), 8).catch(() => ({ results: [] as { id: string; scope: string; content: string }[] }));
  const existing = related.results.map((m) => `- id=${m.id} [${m.scope}] ${m.content}`).join("\n") || pt(locale, "prompt.common.none");

  const b = await collect(
    streamChat(model.cfg, {
      model: model.model,
      system:
        pt(locale, "prompt.memory.index.youExtractInformationWorthRemembering"),
      messages: [
        {
          role: "user",
          parts: [{
            type: "text",
            text: pt(locale, "prompt.memory.index.existingRelatedMemoriesUserAssistant", { existing, project: conv.projectId ? pt(locale, "prompt.memory.index.thisConversationBelongsToA") : "", userText: userText.slice(0, 4000), assistantText: assistantText.slice(0, 2000) }),
          }],
        },
      ],
      maxTokens: 600,
    }, { locale }),
  );
  if (b.usage) await recordLlmUsage(database, { providerId: model.providerId, model: model.model, modelRowId: model.modelRowId, runId, conversationId: conv.id, usage: b.usage }).catch(() => {});
  if (b.error) return { added: 0, updated: 0, skipped: `model_error: ${b.error.message}` };
  const ops = parseOps(b.message().parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""));
  const known = new Set(related.results.map((m) => m.id));
  let added = 0;
  let updated = 0;
  for (const op of ops.slice(0, 8)) {
    const content = typeof op.content === "string" ? op.content.trim().slice(0, 1000) : "";
    if (!content || /(sk-|ghp_|github_pat_|AKIA)[A-Za-z0-9_]{8,}/.test(content)) continue;
    if (op.op === "update" && typeof op.id === "string" && known.has(op.id)) {
      const { fields } = await embedFields({ database, fetch: fetchFn, encKey, runId }, content);
      await database.db.update(memories).set({ content, ...fields, updatedAt: new Date() }).where(eq(memories.id, op.id));
      updated++;
    } else if (op.op === "add" && added < 5) {
      const scope = op.scope === "project" && conv.projectId ? "project" : "global";
      const { fields } = await embedFields({ database, fetch: fetchFn, encKey, runId }, content);
      await database.db.insert(memories).values({ scope, content, source: "auto", projectId: scope === "project" ? conv.projectId : null, ...fields });
      added++;
    }
  }
  return { added, updated };
}
