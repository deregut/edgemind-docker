/**
 * Skills: Agent Skills folders (SKILL.md + scripts / references / assets) stored on S3 under `skills/{id}/`,
 * with a manifest + parsed front matter in the `skills` table. Sources: zip upload, online editor,
 * GitHub import, or the model itself (skill_write).
 */
import { asc, eq } from "drizzle-orm";
import { unzipSync, zipSync } from "fflate";
import { SKILL_DESCRIPTION_MAX, SKILL_NAME_RE, type SkillDTO, type SkillFileDTO, type SkillSource } from "../../../shared/src/index";
import type { Database } from "../db/client";
import { projects, skills } from "../db/schema";
import { BadInput } from "../lib/errors";
import type { S3 } from "../storage/s3";
import { guessMime, normalizePath } from "../storage/files";
import { parseSkillMd, setFrontmatterFields } from "./frontmatter";
import { lmsg, LocalizedError, type Msg, tz } from "../i18n";

export type SkillRow = typeof skills.$inferSelect;
export type SkillFiles = Map<string, Uint8Array>;

export const SKILL_MD = "SKILL.md";
export const MAX_SKILL_FILES = 200;
export const MAX_SKILL_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_SKILL_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_SKILLS_PER_IMPORT = 30;

export class SkillConflict extends LocalizedError {}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toSkillDTO(r: SkillRow): SkillDTO {
  return {
    id: r.id, name: r.name, description: r.description, source: r.source as SkillSource, sourceUrl: r.sourceUrl, enabled: r.enabled,
    files: r.files ?? [], createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
  };
}

/** Lowercase-hyphen slug that satisfies SKILL_NAME_RE ("" when nothing usable remains). */
export function slugifySkillName(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 64).replace(/-$/, "");
}

const IGNORED = (p: string) => p.split("/").some((s) => s === "__MACOSX" || s === ".git" || s === ".DS_Store" || s === "Thumbs.db");

/** Validate a SKILL.md. strict: reject problems; lenient (imports): repair the name/description and rewrite the file. */
export function checkSkillMd(text: string, opts: { strict: boolean; fallbackName?: string }): { name: string; description: string; frontmatter: Record<string, unknown>; text: string; fixed: Msg[] } {
  const parsed = parseSkillMd(text);
  const fm = parsed.frontmatter;
  const fixed: Msg[] = [];
  let name = typeof fm.name === "string" ? fm.name.trim() : "";
  let description = typeof fm.description === "string" ? fm.description.trim() : "";
  if (opts.strict) {
    if (!parsed.hasFrontmatter) throw new BadInput(lmsg("skills.skillMdMustDeclareName"));
    if (!SKILL_NAME_RE.test(name)) throw new BadInput(lmsg("skills.nameMayOnlyUseLowercase"));
    if (!description) throw new BadInput(lmsg("skills.descriptionCantBeEmptySay"));
    if (description.length > SKILL_DESCRIPTION_MAX) throw new BadInput(lmsg("skills.descriptionCanBeAtMost", { n: SKILL_DESCRIPTION_MAX }));
    return { name, description, frontmatter: fm, text, fixed };
  }
  if (!SKILL_NAME_RE.test(name)) {
    const slug = slugifySkillName(name) || slugifySkillName(opts.fallbackName ?? "") || "skill";
    fixed.push(lmsg("skills.nameChangedTo", { from: name || lmsg("skills.blank"), to: slug }));
    name = slug;
  }
  if (!description) {
    const line = parsed.body.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#") && !l.startsWith("```"));
    description = (line ?? name).slice(0, SKILL_DESCRIPTION_MAX);
    fixed.push(lmsg("skills.descriptionWasMissingUsedThe"));
  } else if (description.length > SKILL_DESCRIPTION_MAX) {
    description = description.slice(0, SKILL_DESCRIPTION_MAX);
    fixed.push(lmsg("skills.descriptionWasOverCharactersAnd", { n: SKILL_DESCRIPTION_MAX }));
  }
  const out = fixed.length ? setFrontmatterFields(text, { name, description }) : text;
  return { name, description, frontmatter: { ...parseSkillMd(out).frontmatter }, text: out, fixed };
}

/** Directories (with trailing slash, "" = root) that contain a SKILL.md, outermost only. */
export function skillDirs(paths: string[]): string[] {
  const dirs = paths
    .filter((p) => p.split("/").pop()?.toLowerCase() === "skill.md")
    .map((p) => p.slice(0, p.length - "SKILL.md".length))
    .sort((a, b) => a.length - b.length);
  const out: string[] = [];
  for (const d of dirs) if (!out.some((o) => d.startsWith(o))) out.push(d);
  return out;
}

/** Files of one skill dir, relative to it (SKILL.md normalized to that exact name). */
export function filesUnder(all: SkillFiles, dir: string): SkillFiles {
  const out: SkillFiles = new Map();
  for (const [p, data] of all) {
    if (!p.startsWith(dir) || IGNORED(p)) continue;
    let rel = p.slice(dir.length);
    if (rel.toLowerCase() === "skill.md") rel = SKILL_MD;
    out.set(rel, data);
  }
  return out;
}

export function unzipSkills(zip: Uint8Array): { dir: string; files: SkillFiles }[] {
  let total = 0;
  let count = 0;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zip, {
      filter: (f) => {
        if (f.name.endsWith("/") || IGNORED(f.name)) return false;
        total += f.originalSize;
        count++;
        if (f.originalSize > MAX_SKILL_FILE_BYTES) throw new BadInput(lmsg("skills.aFileInTheZip", { name: f.name }));
        if (total > MAX_SKILL_TOTAL_BYTES * 2 || count > MAX_SKILL_FILES * MAX_SKILLS_PER_IMPORT) throw new BadInput(lmsg("skills.theZipIsTooLarge"));
        return true;
      },
    });
  } catch (e) {
    if (e instanceof BadInput) throw e;
    throw new BadInput(lmsg("skills.cantExtractTheZip", { e }));
  }
  const all: SkillFiles = new Map(Object.entries(entries).map(([k, v]) => [k.replace(/^\/+/, ""), v]));
  const dirs = skillDirs([...all.keys()]);
  if (!dirs.length) throw new BadInput(lmsg("skills.noSkillMdInThe"));
  if (dirs.length > MAX_SKILLS_PER_IMPORT) throw new BadInput(lmsg("skills.atMostSkillsCanBe", { n: MAX_SKILLS_PER_IMPORT }));
  return dirs.map((dir) => ({ dir, files: filesUnder(all, dir) }));
}

export class SkillStore {
  constructor(public database: Database, public s3: S3) {}

  private get db() {
    return this.database.db;
  }

  key(r: Pick<SkillRow, "s3Prefix">, path: string) {
    return `${r.s3Prefix}${path}`;
  }

  async list(): Promise<SkillRow[]> {
    return this.db.select().from(skills).orderBy(asc(skills.name));
  }

  async byId(id: string): Promise<SkillRow | undefined> {
    const [r] = await this.db.select().from(skills).where(eq(skills.id, id)).limit(1);
    return r;
  }

  async byName(name: string): Promise<SkillRow | undefined> {
    const [r] = await this.db.select().from(skills).where(eq(skills.name, name)).limit(1);
    return r;
  }

  /** Enabled skills visible to a conversation (project `enabledSkills`: null = all, else skill ids). */
  async available(projectId: string | null): Promise<SkillRow[]> {
    let allowed: string[] | null = null;
    if (projectId) {
      const [p] = await this.db.select({ s: projects.enabledSkills }).from(projects).where(eq(projects.id, projectId)).limit(1);
      allowed = Array.isArray(p?.s) ? p.s : null;
    }
    return (await this.list()).filter((r) => r.enabled && (allowed === null || allowed.includes(r.id)));
  }

  /**
   * Create or replace a whole skill folder. `strict` validates SKILL.md as-is (editor / model);
   * otherwise name/description are repaired (imports). Existing skill with the same name: replaced when
   * `overwrite`, else SkillConflict. `replaceId` replaces that skill (rename allowed).
   */
  async saveFolder(
    input: SkillFiles,
    opts: { source: SkillSource; sourceUrl?: string | null; overwrite?: boolean; strict?: boolean; fallbackName?: string; replaceId?: string },
  ): Promise<{ row: SkillRow; fixed: Msg[] }> {
    const files: SkillFiles = new Map();
    for (const [raw, data] of input) {
      if (IGNORED(raw)) continue;
      const p = normalizePath(raw);
      if (data.byteLength > MAX_SKILL_FILE_BYTES) throw new BadInput(lmsg("skills.fileTooLarge5Mb", { p }));
      files.set(p, data);
    }
    const md = files.get(SKILL_MD);
    if (!md) throw new BadInput(lmsg("skills.aSkillFolderMustContain"));
    if (files.size > MAX_SKILL_FILES) throw new BadInput(lmsg("skills.aSkillCanHaveAt", { n: MAX_SKILL_FILES }));
    const total = [...files.values()].reduce((n, d) => n + d.byteLength, 0);
    if (total > MAX_SKILL_TOTAL_BYTES) throw new BadInput(lmsg("skills.aSkillCanBeAt"));

    const checked = checkSkillMd(dec.decode(md), { strict: !!opts.strict, fallbackName: opts.fallbackName });
    files.set(SKILL_MD, enc.encode(checked.text));

    const sameName = await this.byName(checked.name);
    let target = opts.replaceId ? await this.byId(opts.replaceId) : undefined;
    if (opts.replaceId && !target) throw new BadInput(lmsg("skills.skillNotFound"));
    if (sameName && sameName.id !== target?.id) {
      if (!opts.overwrite || target) throw new SkillConflict(lmsg("skills.aSkillNamedAlreadyExists", { name: checked.name }));
      target = sameName;
    }

    const id = target?.id ?? crypto.randomUUID();
    const prefix = target?.s3Prefix ?? `skills/${id}/`;
    const manifest: SkillFileDTO[] = [];
    for (const [p, data] of [...files].sort(([a], [b]) => (a === SKILL_MD ? -1 : b === SKILL_MD ? 1 : a.localeCompare(b)))) {
      const mime = guessMime(p);
      await this.s3.put(`${prefix}${p}`, data, mime);
      manifest.push({ path: p, size: data.byteLength, mime });
    }
    if (target) {
      for (const old of target.files ?? []) if (!files.has(old.path)) await this.s3.delete(`${prefix}${old.path}`).catch(() => {});
    }
    const values = {
      name: checked.name, description: checked.description, frontmatter: checked.frontmatter, files: manifest,
      source: opts.source, sourceUrl: opts.sourceUrl ?? target?.sourceUrl ?? null, updatedAt: new Date(),
    };
    let row: SkillRow;
    if (target) [row] = await this.db.update(skills).set(values).where(eq(skills.id, id)).returning();
    else [row] = await this.db.insert(skills).values({ id, s3Prefix: prefix, ...values }).returning();
    return { row, fixed: checked.fixed };
  }

  async readFile(r: SkillRow, path: string): Promise<Uint8Array> {
    const p = normalizePath(path);
    if (!(r.files ?? []).some((f) => f.path === p)) throw new BadInput(lmsg("skills.skillHasNoFile", { name: r.name, p }));
    const res = await this.s3.get(this.key(r, p));
    if (!res) throw new BadInput(lmsg("skills.notFoundInStorage", { p }));
    return new Uint8Array(await res.arrayBuffer());
  }

  async readAll(r: SkillRow): Promise<SkillFiles> {
    const out: SkillFiles = new Map();
    for (const f of r.files ?? []) out.set(f.path, await this.readFile(r, f.path));
    return out;
  }

  /** Write one file; SKILL.md is re-validated strictly (name may change if unique). */
  async writeFile(r: SkillRow, path: string, data: Uint8Array, source?: SkillSource): Promise<SkillRow> {
    const p = normalizePath(path);
    if (data.byteLength > MAX_SKILL_FILE_BYTES) throw new BadInput(lmsg("skills.n5MbPerFile"));
    const manifest = (r.files ?? []).filter((f) => f.path !== p);
    if (manifest.length + 1 > MAX_SKILL_FILES) throw new BadInput(lmsg("skills.aSkillCanHaveAt", { n: MAX_SKILL_FILES }));
    if (manifest.reduce((n, f) => n + f.size, 0) + data.byteLength > MAX_SKILL_TOTAL_BYTES) throw new BadInput(lmsg("skills.aSkillCanBeAt"));
    const patch: Partial<typeof skills.$inferInsert> = { updatedAt: new Date() };
    if (source) patch.source = source;
    if (p === SKILL_MD) {
      const checked = checkSkillMd(dec.decode(data), { strict: true });
      const other = await this.byName(checked.name);
      if (other && other.id !== r.id) throw new SkillConflict(lmsg("skills.aSkillNamedAlreadyExists", { name: checked.name }));
      Object.assign(patch, { name: checked.name, description: checked.description, frontmatter: checked.frontmatter });
    }
    const mime = guessMime(p);
    await this.s3.put(this.key(r, p), data, mime);
    manifest.push({ path: p, size: data.byteLength, mime });
    manifest.sort((a, b) => (a.path === SKILL_MD ? -1 : b.path === SKILL_MD ? 1 : a.path.localeCompare(b.path)));
    patch.files = manifest;
    const [row] = await this.db.update(skills).set(patch).where(eq(skills.id, r.id)).returning();
    return row;
  }

  async deleteFile(r: SkillRow, path: string): Promise<SkillRow> {
    const p = normalizePath(path);
    if (p === SKILL_MD) throw new BadInput(lmsg("skills.skillMdCantBeDeleted"));
    if (!(r.files ?? []).some((f) => f.path === p)) throw new BadInput(lmsg("skills.noFile", { p }));
    await this.s3.delete(this.key(r, p)).catch(() => {});
    const [row] = await this.db.update(skills).set({ files: r.files.filter((f) => f.path !== p), updatedAt: new Date() }).where(eq(skills.id, r.id)).returning();
    return row;
  }

  async remove(r: SkillRow): Promise<void> {
    for (const f of r.files ?? []) await this.s3.delete(this.key(r, f.path)).catch(() => {});
    await this.db.delete(skills).where(eq(skills.id, r.id));
    // drop it from project allow-lists
    const ps = await this.db.select({ id: projects.id, s: projects.enabledSkills }).from(projects);
    for (const p of ps) if (Array.isArray(p.s) && p.s.includes(r.id)) await this.db.update(projects).set({ enabledSkills: p.s.filter((x) => x !== r.id) }).where(eq(projects.id, p.id));
  }

  /** `serve` maps each file's bytes as served (old zh-TW built-in texts → English); the stored files are untouched. */
  async exportZip(r: SkillRow, serve?: (r: SkillRow, path: string, data: Uint8Array) => Uint8Array): Promise<Uint8Array> {
    const files = await this.readAll(r);
    const tree: Record<string, Uint8Array> = {};
    for (const [p, d] of files) tree[`${r.name}/${p}`] = serve ? serve(r, p, d) : d;
    return zipSync(tree, { level: 6 });
  }
}
