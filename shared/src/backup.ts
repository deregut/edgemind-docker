/**
 * Full backup / restore (設定 → 備份與還原).
 *
 * Serverless functions cannot build or receive a multi-GB zip (Netlify: 6 MB buffered body / 60 s, Vercel: 4.5 MB
 * body), so the BROWSER assembles and reads the archive: the server only ever handles small, idempotent pages
 * (≤ ~2 MB of rows per request) and hands out presigned S3 URLs for file objects. The orchestration below is
 * transport-agnostic so the web UI and the server tests run the exact same code.
 *
 * Archive layout (zip):
 *   manifest.json                     BackupManifest (format, versions, options, counts, KDF params)
 *   data/<table>/00001.json           one JSON array of rows per server page, in restore order
 *   objects/<s3 key>                  raw file objects (current files, file versions, skill folders)
 *   conversations/<title>-<id8>.md    optional Markdown of every conversation (active branch), for reading only
 */

export const BACKUP_FORMAT = "edgemind-backup";
export const BACKUP_FORMAT_VERSION = 1;
/** Text the user must type to confirm a replace-mode restore (wipes current data first). */
export const BACKUP_REPLACE_CONFIRM = "清除並還原";
/**
 * The confirmation phrase in each UI language. The server always accepts the zh-TW phrase (older clients, scripts)
 * and also the one of the request's language.
 */
export const BACKUP_REPLACE_CONFIRM_BY_LOCALE: Readonly<Record<string, string>> = { "zh-TW": BACKUP_REPLACE_CONFIRM, en: "ERASE AND RESTORE" };
export const BACKUP_MIN_PASSPHRASE = 8;
/** Max JSON bytes of rows sent in one import request (Vercel caps request bodies at 4.5 MB). */
export const BACKUP_IMPORT_BATCH_BYTES = 1_500_000;
/** Largest object the function proxy carries when the browser cannot reach S3 directly (CORS). */
export const BACKUP_PROXY_MAX_BYTES = 4 * 1024 * 1024;

export interface BackupOptions {
  /** Project files, attachments, KB source files (objects + `files` rows). */
  includeFiles: boolean;
  /** Earlier versions of files (`file_versions` + their objects). Ignored when includeFiles is false. */
  includeFileVersions: boolean;
  /** API keys, secrets vault, MCP auth, cron / GitHub tokens — re-encrypted with the backup passphrase. */
  includeSecrets: boolean;
  /** Usage log (cost history). */
  includeUsage: boolean;
  /** Also write every conversation as Markdown under conversations/. */
  includeMarkdown: boolean;
}

export interface BackupKdf {
  kdf: "PBKDF2-SHA256";
  iterations: number;
  /** base64 */
  salt: string;
  cipher: "AES-256-GCM";
  /** Encryption of a fixed string: lets a restore reject a wrong passphrase before touching any data. */
  check: string;
}

export interface BackupTableInfo {
  name: string;
  rows: number;
  pages: string[];
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  appVersion: string;
  /** Database schema at export time: the last applied migration tag and how many there were. */
  schema: { lastMigration: string; migrations: number };
  createdAt: string;
  options: BackupOptions;
  /** null = the backup holds no secrets (excluded). */
  secrets: BackupKdf | null;
  /** Tables in restore order. */
  tables: BackupTableInfo[];
  objects: { count: number; bytes: number; missing: string[] };
  markdown: number;
  /** What is never in a backup, for humans reading the manifest. */
  excluded: string[];
  warnings: string[];
}

export interface BackupExportStartResponse {
  manifest: Omit<BackupManifest, "tables" | "objects" | "markdown">;
  tables: { name: string; rows: number }[];
}

export interface BackupObjectRef {
  key: string;
  size: number;
  /** Presigned GET URL (browser downloads straight from S3). */
  url: string;
}

export interface BackupExportPageResponse {
  rows: Record<string, unknown>[];
  next: string | null;
  objects?: BackupObjectRef[];
  warnings?: string[];
}

export type BackupImportMode = "merge" | "replace";

export interface BackupCheckResponse {
  ok: boolean;
  issues: string[];
  warnings: string[];
  /** Current row counts on this deployment, for the preview. */
  current: Record<string, number>;
}

export interface BackupImportBeginResponse {
  importId: string;
}

export interface BackupImportRowsResponse {
  inserted: number;
  skipped: number;
  warnings?: string[];
}

export interface BackupImportFinishResponse {
  /** Old objects still to delete (replace mode); call again until 0. */
  remaining: number;
  /** Knowledge-base collections whose vectors must be rebuilt. */
  reindex: string[];
}

export interface BackupProgress {
  phase: "start" | "rows" | "objects" | "markdown" | "finish" | "done";
  label: string;
  done: number;
  total: number;
}

export interface BackupTransport {
  /** JSON POST to /api{path}. */
  post<T>(path: string, body: unknown): Promise<T>;
  /** GET bytes from a presigned URL; null on 404. Throws on network / CORS failure. */
  download(url: string): Promise<Uint8Array | null>;
  /** GET bytes through the function proxy (fallback); null on 404. */
  downloadViaProxy(key: string): Promise<Uint8Array | null>;
  /** PUT bytes to a presigned URL. Throws on network / CORS failure. */
  upload(url: string, data: Uint8Array, headers: Record<string, string>): Promise<void>;
  /** PUT bytes through the function proxy (fallback, ≤ BACKUP_PROXY_MAX_BYTES). */
  uploadViaProxy(importId: string, key: string, data: Uint8Array, contentType: string): Promise<void>;
}

export interface ArchiveWriter {
  add(path: string, data: Uint8Array, compress: boolean): void | Promise<void>;
}

export interface ArchiveReader {
  list(): string[];
  read(path: string): Uint8Array | Promise<Uint8Array>;
}

export interface ExportResult {
  manifest: BackupManifest;
}

export interface ImportResult {
  inserted: Record<string, number>;
  skipped: Record<string, number>;
  objects: { uploaded: number; skipped: number; failed: string[] };
  reindex: string[];
  warnings: string[];
}

const te = new TextEncoder();
const td = new TextDecoder();
const pad = (n: number) => String(n).padStart(5, "0");

async function retry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      // 4xx (validation, wrong passphrase…) won't get better by retrying
      const status = (e as { status?: number }).status;
      if (typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429) throw e;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  }
  throw last;
}

/** File name used for a conversation without a usable title (zh-TW default; the web UI passes its own language's word). */
export const DEFAULT_UNTITLED_FILE_NAME = "對話";

/** Characters that are unsafe in file names on common systems. */
export function safeFileName(s: string, max = 60, fallback = DEFAULT_UNTITLED_FILE_NAME): string {
  const t = s.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/\s+/g, " ").trim().slice(0, max);
  return t || fallback;
}

async function mapLimit<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

/**
 * Export everything into `out`. The passphrase (when secrets are included) goes to the server with each page request
 * over HTTPS so it can re-encrypt secrets; it is never written to the archive or stored.
 */
export async function runBackupExport(
  t: BackupTransport,
  opts: BackupOptions & { passphrase?: string; untitledName?: string },
  out: ArchiveWriter,
  onProgress: (p: BackupProgress) => void = () => {},
): Promise<ExportResult> {
  const { passphrase, untitledName = DEFAULT_UNTITLED_FILE_NAME, ...options } = opts;
  const start = await retry(() => t.post<BackupExportStartResponse>("/backup/export/start", { ...options, passphrase }));
  const kdf = start.manifest.secrets;
  const total = start.tables.reduce((n, x) => n + x.rows, 0);
  const tables: BackupTableInfo[] = [];
  const warnings = [...start.manifest.warnings];
  const objects = { count: 0, bytes: 0, missing: [] as string[] };
  const convs: { id: string; title: string | null }[] = [];
  let done = 0;
  for (const tb of start.tables) {
    const info: BackupTableInfo = { name: tb.name, rows: 0, pages: [] };
    let after: string | null = null;
    do {
      const page: BackupExportPageResponse = await retry(() => t.post<BackupExportPageResponse>("/backup/export/page", { ...options, table: tb.name, after, passphrase, kdf }));
      if (page.rows.length) {
        const path = `data/${tb.name}/${pad(info.pages.length + 1)}.json`;
        await out.add(path, te.encode(JSON.stringify(page.rows)), true);
        info.pages.push(path);
        info.rows += page.rows.length;
        done += page.rows.length;
        if (tb.name === "conversations") for (const r of page.rows) convs.push({ id: String(r.id), title: (r.title as string | null) ?? null });
      }
      if (page.warnings) warnings.push(...page.warnings);
      onProgress({ phase: "rows", label: tb.name, done: Math.min(done, total), total });
      if (page.objects?.length) {
        await mapLimit(page.objects, 4, async (o) => {
          let data: Uint8Array | null;
          try {
            data = await retry(() => t.download(o.url), 2);
          } catch {
            data = await retry(() => t.downloadViaProxy(o.key));
          }
          if (!data) {
            objects.missing.push(o.key);
            return;
          }
          await out.add(`objects/${o.key}`, data, false);
          objects.count++;
          objects.bytes += data.length;
          onProgress({ phase: "objects", label: o.key, done: objects.count, total: objects.count + objects.missing.length });
        });
      }
      after = page.next;
    } while (after);
    tables.push(info);
  }

  let markdown = 0;
  if (options.includeMarkdown && convs.length) {
    const used = new Set<string>();
    for (let i = 0; i < convs.length; i += 25) {
      const ids = convs.slice(i, i + 25).map((c) => c.id);
      const r = await retry(() => t.post<{ items: { id: string; title: string; markdown: string }[] }>("/backup/export/markdown", { ids }));
      for (const it of r.items) {
        let name = `conversations/${safeFileName(it.title, 60, untitledName)}-${it.id.slice(0, 8)}.md`;
        for (let n = 2; used.has(name); n++) name = `conversations/${safeFileName(it.title, 60, untitledName)}-${it.id.slice(0, 8)}-${n}.md`;
        used.add(name);
        await out.add(name, te.encode(it.markdown), true);
        markdown++;
      }
      onProgress({ phase: "markdown", label: "Markdown", done: Math.min(i + 25, convs.length), total: convs.length });
    }
  }

  if (objects.missing.length) warnings.push(`有 ${objects.missing.length} 個檔案在物件儲存中找不到，未包含在備份中`);
  const manifest: BackupManifest = { ...start.manifest, tables, objects, markdown, warnings };
  await out.add("manifest.json", te.encode(JSON.stringify(manifest, null, 2)), true);
  onProgress({ phase: "done", label: "完成", done: total, total });
  return { manifest };
}

/** Parse and shape-check manifest.json from an archive (version compatibility is checked by the server). */
export async function readBackupManifest(r: ArchiveReader): Promise<BackupManifest> {
  if (!r.list().includes("manifest.json")) throw new Error("這不是 EdgeMind 備份檔（缺少 manifest.json）");
  let m: BackupManifest;
  try {
    m = JSON.parse(td.decode(await r.read("manifest.json")));
  } catch {
    throw new Error("manifest.json 格式錯誤");
  }
  if (m?.format !== BACKUP_FORMAT || !Array.isArray(m.tables)) throw new Error("這不是 EdgeMind 備份檔（manifest 格式不符）");
  return m;
}

/** Split rows into request-sized batches by serialized size (a single oversized row goes alone). */
export function batchRows(rows: unknown[], maxBytes = BACKUP_IMPORT_BATCH_BYTES): unknown[][] {
  const out: unknown[][] = [];
  let cur: unknown[] = [];
  let size = 0;
  for (const r of rows) {
    const n = te.encode(JSON.stringify(r)).length;
    if (cur.length && size + n > maxBytes) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(r);
    size += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * Restore an archive. Every request is idempotent (rows insert with ON CONFLICT DO NOTHING, objects are re-PUT), so
 * an interrupted restore can be completed by running it again in merge mode.
 */
export async function runBackupImport(
  t: BackupTransport,
  r: ArchiveReader,
  opts: { mode: BackupImportMode; confirm?: string; passphrase?: string; importSecrets: boolean },
  onProgress: (p: BackupProgress) => void = () => {},
): Promise<ImportResult> {
  const manifest = await readBackupManifest(r);
  const { importId } = await t.post<BackupImportBeginResponse>("/backup/import/begin", { manifest, ...opts });
  const res: ImportResult = { inserted: {}, skipped: {}, objects: { uploaded: 0, skipped: 0, failed: [] }, reindex: [], warnings: [] };
  const total = manifest.tables.reduce((n, x) => n + x.rows, 0);
  let done = 0;
  for (const tb of manifest.tables) {
    res.inserted[tb.name] = 0;
    res.skipped[tb.name] = 0;
    for (const path of tb.pages) {
      const rows = JSON.parse(td.decode(await r.read(path))) as unknown[];
      for (const batch of batchRows(rows)) {
        const out = await retry(() => t.post<BackupImportRowsResponse>("/backup/import/rows", { importId, table: tb.name, rows: batch, passphrase: opts.passphrase }));
        res.inserted[tb.name] += out.inserted;
        res.skipped[tb.name] += out.skipped;
        if (out.warnings) res.warnings.push(...out.warnings);
        done += batch.length;
        onProgress({ phase: "rows", label: tb.name, done, total });
      }
    }
  }

  const objectPaths = r.list().filter((p) => p.startsWith("objects/") && !p.endsWith("/"));
  let n = 0;
  await mapLimit(objectPaths, 4, async (path) => {
    const key = path.slice("objects/".length);
    const data = await r.read(path);
    try {
      const ticket = await retry(() => t.post<{ skip?: boolean; reason?: string; url?: string; headers?: Record<string, string> }>("/backup/import/object-url", { importId, key, size: data.length }));
      if (ticket.skip) {
        res.objects.skipped++;
      } else {
        try {
          await retry(() => t.upload(ticket.url!, data, ticket.headers ?? {}), 2);
        } catch (e) {
          if (data.length > BACKUP_PROXY_MAX_BYTES) throw e;
          await retry(() => t.uploadViaProxy(importId, key, data, ticket.headers?.["content-type"] ?? "application/octet-stream"));
        }
        res.objects.uploaded++;
      }
    } catch (e) {
      res.objects.failed.push(`${key}：${(e as Error).message}`);
    }
    onProgress({ phase: "objects", label: key, done: ++n, total: objectPaths.length });
  });

  for (let i = 0; i < 1000; i++) {
    onProgress({ phase: "finish", label: "整理中", done: i, total: i + 1 });
    const f = await retry(() => t.post<BackupImportFinishResponse>("/backup/import/finish", { importId }));
    res.reindex = f.reindex;
    if (f.remaining === 0) break;
  }
  if (res.objects.failed.length) res.warnings.push(`有 ${res.objects.failed.length} 個檔案上傳失敗`);
  onProgress({ phase: "done", label: "完成", done: total, total });
  return res;
}
