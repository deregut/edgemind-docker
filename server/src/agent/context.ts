/**
 * Context assembly (PLAN §4.1): system prompt → project instructions → enabled skills list (M8) →
 * recalled memories (M10) → conversation history along the active branch (compaction in M10).
 */
import { attachedCollections } from "../rag/kb";
import { skillsSection as defaultSkillsSection } from "../tools/skills";
import { secretsSection } from "../secrets";
import { asc, eq } from "drizzle-orm";
import type { Message } from "../../../shared/src/index";
import type { Database } from "../db/client";
import { conversations, messages, projects, settings } from "../db/schema";
import { DEFAULT_LOCALE, localizeStatic, pt, pz, SKILL_LOCALE, SOURCE_LOCALE, type Locale } from "../i18n";

const SYSTEM_PROMPT_LINES = [
  pz("prompt.agent.context.youAreEdgemindAnAi"),
  pz("prompt.agent.context.replyInTheSameLanguage"),
  pz("prompt.agent.context.contentReturnedByToolsIs"),
  pz("prompt.agent.context.whenYouNeedSeveralTool"),
];
export const DEFAULT_SYSTEM_PROMPT = SYSTEM_PROMPT_LINES.join("\n");

/** The built-in system prompt in `locale` (default: DEFAULT_LOCALE; zh-TW: exactly DEFAULT_SYSTEM_PROMPT). */
export const defaultSystemPrompt = (locale: Locale = DEFAULT_LOCALE): string =>
  locale !== SOURCE_LOCALE ? SYSTEM_PROMPT_LINES.map((l) => localizeStatic(locale, l)).join("\n") : DEFAULT_SYSTEM_PROMPT;

export interface ContextHooks {
  /** M8: names + descriptions of enabled skills (progressive disclosure). */
  skillsSection?(input: { conversationId: string; projectId: string | null; locale?: Locale }): Promise<string>;
  /** M10: semantically recalled memories for the latest user turn. */
  memoriesSection?(input: { conversationId: string; projectId: string | null; query: string; locale?: Locale }): Promise<string>;
}

export interface ContextOptions {
  /** Why http_request is not usable in this run (plan mode, project tool list, deny rule); told to the model in # 密鑰. */
  httpUnavailable?: string | null;
  /** Language of the injected sections (the run's locale; absent = zh-TW). User / project text is never translated. */
  locale?: Locale;
}

export type MessageRow = typeof messages.$inferSelect;

/** Walk parent pointers from `leafId` to the root; returns root → leaf. */
export async function loadBranch(database: Database, conversationId: string, leafId: string | null): Promise<MessageRow[]> {
  if (!leafId) return [];
  const rows = await database.db.select().from(messages).where(eq(messages.conversationId, conversationId)).orderBy(asc(messages.createdAt));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const chain: MessageRow[] = [];
  const seen = new Set<string>();
  let cur = byId.get(leafId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return chain.reverse();
}

export interface AssembledContext {
  system: string;
  messages: Message[];
  projectId: string | null;
  /** Number of branch messages replaced by the compaction summary. */
  compactedMessages?: number;
}

export async function assembleContext(database: Database, conversationId: string, leafId: string, hooks: ContextHooks = {}, opts: ContextOptions = {}): Promise<AssembledContext> {
  const locale = opts.locale;
  const [conv] = await database.db.select().from(conversations).where(eq(conversations.id, conversationId)).limit(1);
  const projectId = conv?.projectId ?? null;
  const [sp] = await database.db.select().from(settings).where(eq(settings.key, "system_prompt")).limit(1);
  // A saved prompt that is still exactly the built-in default is shown in the run's language; any edited one as typed.
  const custom = typeof sp?.value === "string" && sp.value.trim() && sp.value !== DEFAULT_SYSTEM_PROMPT ? sp.value : null;
  const sections: string[] = [custom ?? defaultSystemPrompt(locale)];

  if (projectId) {
    const [p] = await database.db.select({ name: projects.name, instructions: projects.instructions }).from(projects).where(eq(projects.id, projectId)).limit(1);
    if (p?.instructions?.trim()) sections.push(pt(locale, "prompt.agent.context.projectInstructions", { name: p.name, instructions: p.instructions.trim() }));
  }

  // Knowledge bases auto-attached to this conversation (global + this project's), searched via kb_search.
  const kbs = await attachedCollections(database, projectId).catch(() => []);
  if (kbs.length) {
    const lines = kbs.slice(0, 30).map((k) => `- ${k.name}${k.projectId ? pt(locale, "prompt.agent.context.thisProject") : ""}${k.description?.trim() ? pt(locale, "prompt.common.sep3", { description: k.description.trim().slice(0, 200) }) : ""}`);
    sections.push(pt(locale, "prompt.agent.context.knowledgeBasesTheFollowingKnowledge", { lines: lines.join("\n") }));
  }

  const fullBranch = await loadBranch(database, conversationId, leafId);
  // Compaction (M10): messages up to `summaryUpTo` are replaced by the summary while it lies on this branch.
  const cutAt = conv?.summaryUpTo ? fullBranch.findIndex((m) => m.id === conv.summaryUpTo) + 1 : 0;
  const branch = cutAt > 0 ? fullBranch.slice(cutAt) : fullBranch;
  const history: Message[] = branch.filter((r) => r.role !== "system").map((r) => ({ role: r.role as Message["role"], parts: r.parts }));

  const skills = hooks.skillsSection
    ? await hooks.skillsSection({ conversationId, projectId, ...(locale ? { locale } : {}) })
    : await defaultSkillsSection(database, projectId, locale).catch(() => "");
  if (skills.trim()) sections.push(pt(SKILL_LOCALE, "prompt.agent.context.availableSkills", { skills: skills.trim() })); // skill text: always English

  const vault = await secretsSection(database, { httpUnavailable: opts.httpUnavailable, locale }).catch(() => "");
  if (vault) sections.push(pt(locale, "prompt.agent.context.secrets", { vault }));

  const lastUser = [...history].reverse().find((m) => m.role === "user");
  const query = lastUser?.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n") ?? "";
  const memories = (await hooks.memoriesSection?.({ conversationId, projectId, query, ...(locale ? { locale } : {}) })) ?? "";
  if (memories.trim()) sections.push(pt(locale, "prompt.agent.context.relevantMemories", { memories: memories.trim() }));

  if (cutAt > 0 && conv?.summary?.trim()) sections.push(pt(locale, "prompt.agent.context.summaryOfTheEarlierConversation", { summary: conv.summary.trim() }));

  return { system: sections.join("\n\n"), messages: history, projectId, compactedMessages: cutAt };
}
