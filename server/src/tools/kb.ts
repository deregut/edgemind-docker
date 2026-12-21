/**
 * kb_search [read]: hybrid (vector + full-text, RRF, optional rerank) retrieval over the knowledge bases
 * attached to this conversation: global collections + the project's own collections (auto-attached).
 * Returns numbered citations [n] with source file, collection, location and score; output is length-capped.
 */
import { attachedCollections, searchCollections } from "../rag/kb";
import type { Tool } from "../agent/tools";
import { LocalizedError, lmsg, pt, pz, type Locale } from "../i18n";

const MAX_CHUNK_CHARS = 1500;
const MAX_TOTAL_CHARS = 12_000;

function locationOf(meta: Record<string, unknown> | null, locale?: Locale): string | undefined {
  if (!meta) return undefined;
  const parts: string[] = [];
  if (typeof meta.page === "number") parts.push(pt(locale, "prompt.tools.kb.page", { page: meta.page }));
  if (Array.isArray(meta.headings) && meta.headings.length) parts.push(meta.headings.join(" > "));
  if (Array.isArray(meta.lines)) parts.push(pt(locale, "prompt.tools.kb.lines", { lines: meta.lines[0], lines2: meta.lines[1] }));
  if (Array.isArray(meta.rows)) parts.push(pt(locale, "prompt.tools.kb.rows", { rows: meta.rows[0], rows2: meta.rows[1] }));
  return parts.length ? parts.join(pt(locale, "prompt.tools.kb.sep")) : undefined;
}

export const kbSearchTool: Tool = {
  name: "kb_search",
  description:
    pz("prompt.tools.kb.retrieveRelevantPassagesFromThe"),
  risk: "read",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: pz("prompt.tools.kb.questionOrKeywordsToRetrieve") },
      collections: { type: "array", items: { type: "string" }, description: pz("prompt.tools.kb.knowledgeBaseNamesOrIds") },
      top_k: { type: "integer", minimum: 1, maximum: 20, description: pz("prompt.tools.kb.numberOfPassagesToReturn") },
    },
    required: ["query"],
  },
  async execute(args, ctx) {
    const query = String(args?.query ?? "").trim().slice(0, 2000);
    if (!query) throw new LocalizedError(lmsg("prompt.common.queryCanTBeEmpty"));
    const topK = Math.min(20, Math.max(1, Number.isInteger(args?.top_k) ? args.top_k : 6));
    let cols = await attachedCollections(ctx.database, ctx.projectId);
    if (!cols.length) return { results: [], note: pt(ctx.locale, "prompt.tools.kb.noKnowledgeBaseIsAvailable") };
    if (Array.isArray(args?.collections) && args.collections.length) {
      const want = new Set(args.collections.map((x: unknown) => String(x).trim().toLowerCase()));
      const picked = cols.filter((c) => want.has(c.id.toLowerCase()) || want.has(c.name.toLowerCase()));
      if (!picked.length) return { results: [], note: pt(ctx.locale, "prompt.tools.kb.theSpecifiedKnowledgeBasesWere", { cols: cols.map((c) => c.name).join(pt(ctx.locale, "prompt.common.sep")) }) };
      cols = picked;
    }
    const r = await searchCollections({ database: ctx.database, encKey: ctx.encKey, fetch: ctx.fetch, ai: ctx.ai }, cols, query, { topK, ...(ctx.locale ? { locale: ctx.locale } : {}) });
    let used = 0;
    const results: Record<string, unknown>[] = [];
    for (const [i, h] of r.hits.entries()) {
      if (used >= MAX_TOTAL_CHARS) break;
      const room = Math.min(MAX_CHUNK_CHARS, MAX_TOTAL_CHARS - used);
      const text = h.content.length > room ? `${h.content.slice(0, room)}…` : h.content;
      used += text.length;
      const loc = locationOf(h.metadata, ctx.locale);
      results.push({ ref: `[${i + 1}]`, source: h.source, collection: h.collection, ...(loc ? { location: loc } : {}), chunk: h.chunkIndex, score: h.score, content: text });
    }
    return {
      query,
      mode: r.modes.join("+") || "none",
      results,
      ...(results.length < r.hits.length ? { truncated: true } : {}),
      ...(r.notes.length ? { notes: r.notes } : {}),
      ...(results.length ? { citation: pt(ctx.locale, "prompt.tools.kb.whenAnsweringMarkCitationsWith") } : { note: pt(ctx.locale, "prompt.tools.kb.noRelevantPassagesFound") }),
    };
  },
};
