/**
 * Skills with progressive disclosure: the system prompt lists only name + description of the skills available
 * to the conversation; skill_load [read] returns the full SKILL.md (and, on request, any bundled file);
 * skill_write [write] lets the model create or update a skill (permission-gated, targets `skills/{name}/{path}`).
 */
import { asc, eq } from "drizzle-orm";
import type { Database } from "../db/client";
import { projects, skills } from "../db/schema";
import type { Tool, ToolContext } from "../agent/tools";
import { isTextMime } from "../storage/files";
import { decodeUtf8Window } from "../storage/files";
import { parseSkillMd } from "../skills/frontmatter";
import { SKILL_MD, SkillConflict, SkillStore, type SkillRow } from "../skills/store";
import { englishBuiltinDescription, ensureBuiltinSkills, servedSkillFile } from "../skills/builtin";
import { LocalizedError, lmsg, pt, pz, SKILL_LOCALE, type Locale } from "../i18n";

const MAX_CHARS = 40_000;
const enc = new TextEncoder();

async function storeOf(ctx: ToolContext): Promise<SkillStore> {
  if (!ctx.storage) throw new LocalizedError(lmsg("prompt.tools.skills.objectStorageIsNotConfigured"));
  const store = new SkillStore(ctx.database, ctx.storage.s3);
  await ensureBuiltinSkills(store);
  return store;
}

/** How bundled scripts can be run (M11a). */
export const SCRIPT_NOTE =
  pz("prompt.tools.skills.attachedFilesCanBeRead");

async function findAvailable(store: SkillStore, ctx: ToolContext, name: string): Promise<SkillRow> {
  const all = await store.available(ctx.projectId);
  const r = all.find((s) => s.name === name) ?? all.find((s) => s.name.toLowerCase() === name.toLowerCase());
  if (!r) throw new LocalizedError(lmsg("prompt.tools.skills.noUsableSkillAvailable", { name, all: all.map((s) => s.name).join(pt(ctx.locale, "prompt.common.sep")) || pt(ctx.locale, "prompt.common.none") }));
  return r;
}

function windowText(bytes: Uint8Array, offset: number): { text: string; nextOffset: number | null; totalBytes: number } {
  const start = Math.max(0, Math.min(offset, bytes.length));
  const slice = bytes.subarray(start, start + MAX_CHARS * 3);
  const last = start + slice.length >= bytes.length;
  const w = decodeUtf8Window(slice, last);
  let text = w.text;
  let used = w.used;
  if (text.length > MAX_CHARS) {
    text = text.slice(0, MAX_CHARS);
    used = w.skipped + enc.encode(text).length;
  }
  const next = start + used;
  return { text, nextOffset: next < bytes.length ? next : null, totalBytes: bytes.length };
}

export const skillLoadTool: Tool = {
  name: "skill_load",
  description:
    pz("prompt.tools.skills.loadASkillSFull"),
  risk: "read",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: pz("prompt.tools.skills.skillName") },
      path: { type: "string", description: pz("prompt.tools.skills.pathOfTheAttachedFile") },
      offset: { type: "integer", minimum: 0, description: pz("prompt.tools.skills.byteOffsetToContinueReading") },
    },
    required: ["name"],
  },
  targets: () => ({}),
  async execute(args, ctx) {
    const store = await storeOf(ctx);
    const r = await findAvailable(store, ctx, String(args?.name ?? "").trim());
    const path = typeof args?.path === "string" && args.path.trim() ? args.path.trim().replace(/^\.\//, "") : SKILL_MD;
    const offset = Number.isInteger(args?.offset) ? args.offset : 0;
    const meta = r.files.find((f) => f.path === path);
    if (!meta) throw new LocalizedError(lmsg("prompt.tools.skills.skillHasNoFileFiles", { name: r.name, path, path3: r.files.map((f) => f.path).join(pt(ctx.locale, "prompt.common.sep")) }));
    if (!isTextMime(meta.mime, path)) return { name: r.name, path, mime: meta.mime, size: meta.size, note: pt(ctx.locale, "prompt.tools.skills.thisIsABinaryFile") };
    const bytes = servedSkillFile(r, path, await store.readFile(r, path));
    const w = windowText(bytes, offset);
    if (path !== SKILL_MD) return { name: r.name, path, content: w.text, nextOffset: w.nextOffset, totalBytes: w.totalBytes };
    const body = offset === 0 ? parseSkillMd(w.text).body : w.text;
    return {
      name: r.name,
      description: englishBuiltinDescription(r.name, r.description),
      instructions: body,
      nextOffset: w.nextOffset,
      files: r.files.filter((f) => f.path !== SKILL_MD).map((f) => ({ path: f.path, size: f.size })),
      note: SCRIPT_NOTE,
    };
  },
};

export const skillWriteTool: Tool = {
  name: "skill_write",
  description:
    pz("prompt.tools.skills.createOrModifyASkill"),
  risk: "write",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: pz("prompt.tools.skills.skillNameForANew") },
      path: { type: "string", description: pz("prompt.tools.skills.filePathDefaultSkillMd") },
      content: { type: "string", description: pz("prompt.tools.skills.fullFileContentOverwritesThe") },
    },
    required: ["name", "content"],
  },
  targets: (args: any) => ({ paths: [`skills/${String(args?.name ?? "")}/${typeof args?.path === "string" && args.path ? args.path : SKILL_MD}`] }),
  async execute(args, ctx) {
    const store = await storeOf(ctx);
    const name = String(args?.name ?? "").trim();
    const path = typeof args?.path === "string" && args.path.trim() ? args.path.trim().replace(/^\.\//, "") : SKILL_MD;
    if (typeof args?.content !== "string") throw new LocalizedError(lmsg("prompt.tools.skills.contentMustBeAString"));
    const data = enc.encode(args.content);
    const existing = await store.byName(name);
    try {
      if (!existing) {
        if (path !== SKILL_MD) throw new LocalizedError(lmsg("prompt.tools.skills.skillDoesnTExistWrite", { name }));
        const parsed = parseSkillMd(args.content);
        const fm = parsed.frontmatter;
        if (parsed.hasFrontmatter && fm.name !== name) throw new LocalizedError(lmsg("prompt.tools.skills.theNameInSkillMd", { fm: String(fm.name ?? ""), name }));
        const { row } = await store.saveFolder(new Map([[SKILL_MD, data]]), { source: "model", strict: true });
        return { ok: true, created: true, name: row.name, files: row.files.map((f) => f.path), note: pt(ctx.locale, "prompt.tools.skills.theNewSkillHasBeen") };
      }
      const row = await store.writeFile(existing, path, data, "model");
      return { ok: true, created: false, name: row.name, path, files: row.files.map((f) => f.path) };
    } catch (e) {
      if (e instanceof SkillConflict) throw new Error(e.message);
      throw e;
    }
  },
};

export const skillTools: Tool[] = [skillLoadTool, skillWriteTool];

/**
 * System-prompt section: names + descriptions only (progressive disclosure). Skill text is English whatever the run
 * locale (docs/i18n.md → Skills): the section text is rendered in English, and an untouched old zh-TW built-in
 * description is replaced by the English one. User skills' descriptions are passed through as written.
 */
export async function skillsSection(database: Database, projectId: string | null, _locale?: Locale): Promise<string> {
  let allowed: string[] | null = null;
  if (projectId) {
    const [p] = await database.db.select({ s: projects.enabledSkills }).from(projects).where(eq(projects.id, projectId)).limit(1);
    allowed = Array.isArray(p?.s) ? p.s : null;
  }
  const rows = (await database.db.select({ id: skills.id, name: skills.name, description: skills.description, enabled: skills.enabled }).from(skills).orderBy(asc(skills.name)))
    .filter((r) => r.enabled && (allowed === null || allowed.includes(r.id)));
  if (!rows.length) return "";
  const lines = rows.slice(0, 100).map((r) => pt(SKILL_LOCALE, "prompt.common.sep2", { name: r.name, description: englishBuiltinDescription(r.name, r.description).replace(/\s+/g, " ").slice(0, 300) }));
  return pt(SKILL_LOCALE, "prompt.tools.skills.whenTheTaskMatchesThe", { lines: lines.join("\n") });
}
