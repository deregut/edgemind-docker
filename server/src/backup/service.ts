/**
 * Backup / restore engine. Every public function does a bounded amount of work so it fits one serverless request;
 * the browser (shared/src/backup.ts) drives the loop and assembles / reads the zip.
 */
import {
  BACKUP_FORMAT, BACKUP_FORMAT_VERSION, BACKUP_MIN_PASSPHRASE, BACKUP_REPLACE_CONFIRM, BACKUP_REPLACE_CONFIRM_BY_LOCALE,
  type BackupCheckResponse, type BackupExportPageResponse, type BackupExportStartResponse, type BackupImportFinishResponse,
  type BackupImportRowsResponse, type BackupKdf, type BackupManifest, type BackupObjectRef, type BackupOptions, type ScheduleSpec,
} from "../../../shared/src/index";
import type { Database } from "../db/client";
import { MIGRATIONS } from "../db/migrations.generated";
import { decryptSecret, encryptSecret } from "../lib/crypto";
import { BadInput } from "../lib/errors";
import type { S3 } from "../storage/s3";
import { APP_VERSION } from "../version";
import { nextRun } from "../scheduler/cron";
import { writeSchedulerHint } from "../scheduler/hint";
import { backupDecrypt, backupEncrypt, newKdf, openKdf } from "./crypto";
import { DEPLOYMENT_SETTINGS, EXCLUDED, RUN_STATE_TABLES, SECRET_SETTINGS, TABLE_BY_NAME, TABLES, tablesFor, type TableSpec } from "./tables";
import { DEFAULT_LOCALE, lmsg, render, t, type Locale, type Msg } from "../i18n";

type Row = Record<string, unknown>;

/** Rows fetched per query and the JSON budget of one export page (Vercel caps responses at 4.5 MB). */
const PAGE_ROWS = 500;
const PAGE_BYTES = 2_000_000;
const MAX_IMPORT_ROWS = 5000;
const PURGE_PER_CALL = 300;
const JOB_PREFIX = "system/backup-restore/";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const utf8 = new TextEncoder();
const bkAad = (aad: string) => `edgemind-backup:${aad}`;
const lastMigration = () => MIGRATIONS[MIGRATIONS.length - 1]?.tag ?? "";

export function parseOptions(b: any): BackupOptions {
  return {
    includeFiles: b?.includeFiles !== false,
    includeFileVersions: b?.includeFileVersions !== false && b?.includeFiles !== false,
    includeSecrets: b?.includeSecrets !== false,
    includeUsage: b?.includeUsage === true,
    includeMarkdown: b?.includeMarkdown !== false,
  };
}

// ---------------------------------------------------------------- columns

const columnCache = new WeakMap<Database, Map<string, Set<string>>>();

async function columnsOf(database: Database, table: string): Promise<Set<string>> {
  let m = columnCache.get(database);
  if (!m) columnCache.set(database, (m = new Map()));
  let cols = m.get(table);
  if (!cols) {
    const rows = await database.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1",
      [table],
    );
    cols = new Set(rows.map((r) => r.column_name));
    m.set(table, cols);
  }
  return cols;
}

// ---------------------------------------------------------------- export

export async function exportStart(database: Database, body: any, locale: Locale = DEFAULT_LOCALE): Promise<BackupExportStartResponse> {
  const options = parseOptions(body);
  let secrets: BackupKdf | null = null;
  if (options.includeSecrets) {
    const pass = typeof body?.passphrase === "string" ? body.passphrase : "";
    if (pass.length < BACKUP_MIN_PASSPHRASE) throw new BadInput(lmsg("backup.includingSecretsNeedsABackup", { n: BACKUP_MIN_PASSPHRASE }));
    secrets = await newKdf(pass);
  }
  const tables: { name: string; rows: number }[] = [];
  for (const t of tablesFor(options)) {
    const [r] = await database.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t.name} t${t.where ? ` WHERE ${t.where}` : ""}`);
    tables.push({ name: t.name, rows: Number(r?.n ?? 0) });
  }
  const warnings: string[] = [];
  if (!options.includeSecrets) warnings.push(t(locale, "backup.thisBackupHasNoApi"));
  return {
    manifest: {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      appVersion: APP_VERSION,
      schema: { lastMigration: lastMigration(), migrations: MIGRATIONS.length },
      createdAt: new Date().toISOString(),
      options,
      secrets,
      excluded: EXCLUDED.map((m) => render(locale, m)),
      warnings,
    },
    tables,
  };
}

async function exportKey(options: BackupOptions, body: any): Promise<CryptoKey | null> {
  if (!options.includeSecrets) return null;
  const kdf = body?.kdf as BackupKdf | undefined;
  const pass = typeof body?.passphrase === "string" ? body.passphrase : "";
  const key = kdf && pass ? await openKdf(kdf, pass) : null;
  if (!key) throw new BadInput(lmsg("backup.backupPasswordMismatchStartThe"));
  return key;
}

/** Re-encrypt one secret field for the archive (null = leave it out). */
async function sealField(value: unknown, encKey: Uint8Array, bkKey: CryptoKey | null, aad: string, warn: (m: string | Msg) => void, what: string | Msg): Promise<string | null> {
  if (value === null || value === undefined || value === "") return null;
  if (!bkKey) return null;
  let plain: string;
  try {
    plain = await decryptSecret(String(value), encKey, aad);
  } catch {
    warn(lmsg("backup.cantBeDecryptedWithThe", { what }));
    return null;
  }
  return backupEncrypt(plain, bkKey, bkAad(aad));
}

async function exportRow(spec: TableSpec, row: Row, encKey: Uint8Array, bkKey: CryptoKey | null, warn: (m: string | Msg) => void): Promise<Row | null> {
  for (const c of spec.omit ?? []) delete row[c];
  if (spec.name === "settings") {
    const key = String(row.key);
    const s = SECRET_SETTINGS[key];
    if (s) {
      const sealed = await sealField(s.field === "value" ? row.value : row.secret_enc, encKey, bkKey, s.aad, warn, lmsg("backup.setting", { key }));
      if (!sealed) return null;
      if (s.field === "value") row.value = sealed;
      else row.secret_enc = sealed;
    } else if (row.secret_enc) {
      warn(lmsg("backup.settingHasAnUnknownEncrypted", { key }));
      row.secret_enc = null;
    }
    return row;
  }
  for (const s of spec.secrets ?? []) {
    const sealed = await sealField(row[s.col], encKey, bkKey, s.aad(row), warn, `${spec.name} ${String(row.name ?? row[spec.pk])}`);
    if (spec.secretTable && !sealed) return null;
    row[s.col] = sealed;
    if (!sealed && s.preview) row[s.preview] = null;
  }
  return row;
}

function objectRefs(spec: TableSpec, row: Row): { key: string; size: number }[] {
  if (spec.name === "files") return row.status === "ready" ? [{ key: String(row.s3_key), size: Number(row.size ?? 0) }] : [];
  if (spec.name === "file_versions") return [{ key: String(row.s3_key), size: Number(row.size ?? 0) }];
  if (spec.name === "skills") {
    const files = Array.isArray(row.files) ? (row.files as { path: string; size: number }[]) : [];
    return files.map((f) => ({ key: `${row.s3_prefix}${f.path}`, size: Number(f.size ?? 0) }));
  }
  return [];
}

export async function exportPage(database: Database, s3: S3, encKey: Uint8Array, body: any, locale: Locale = DEFAULT_LOCALE): Promise<BackupExportPageResponse> {
  const options = parseOptions(body);
  const spec = tablesFor(options).find((t) => t.name === body?.table);
  if (!spec) throw new BadInput(lmsg("backup.unknownOrExcludedTable"));
  const bkKey = await exportKey(options, body);
  const after = body?.after === null || body?.after === undefined ? null : String(body.after);
  if (after !== null && spec.pkType === "uuid" && !UUID.test(after)) throw new BadInput(lmsg("backup.afterIsMalformed"));
  const omit = spec.omit?.length ? ` - ARRAY[${spec.omit.map((c) => `'${c}'`).join(",")}]::text[]` : "";
  const conds = [spec.where, after !== null ? `t.${spec.pk} > $1::${spec.pkType}` : null].filter(Boolean);
  const raw = await database.query<{ r: Row }>(
    `SELECT to_jsonb(t)${omit} AS r FROM ${spec.name} t${conds.length ? ` WHERE ${conds.join(" AND ")}` : ""} ORDER BY t.${spec.pk} LIMIT ${PAGE_ROWS}`,
    after !== null ? [after] : [],
  );
  const warnings: string[] = [];
  const rows: Row[] = [];
  const objects: BackupObjectRef[] = [];
  let bytes = 0;
  let lastPk: string | null = null;
  let truncated = false;
  for (const { r } of raw) {
    const row = typeof r === "string" ? (JSON.parse(r) as Row) : r;
    const size = utf8.encode(JSON.stringify(row)).length;
    if (rows.length && bytes + size > PAGE_BYTES) {
      truncated = true;
      break;
    }
    lastPk = String(row[spec.pk]);
    const out = await exportRow(spec, row, encKey, bkKey, (m) => warnings.push(render(locale, m)));
    if (!out) continue;
    bytes += size;
    rows.push(out);
    if (options.includeFiles || spec.name === "skills") {
      for (const o of objectRefs(spec, out)) objects.push({ ...o, url: await s3.presign("GET", o.key, 6 * 3600) });
    }
  }
  const next = truncated || raw.length === PAGE_ROWS ? lastPk : null;
  return { rows, next, ...(objects.length ? { objects } : {}), ...(warnings.length ? { warnings } : {}) };
}

/** True when `key` is an object a backup may read or write: a current file, a file version or a skill folder entry. */
export async function isBackupObjectKey(database: Database, key: string): Promise<{ ok: boolean; mime: string | null }> {
  if (typeof key !== "string" || !key || key.length > 1024 || key.includes("..") || key.startsWith("/")) return { ok: false, mime: null };
  const rows = await database.query<{ mime: string | null }>(
    `SELECT mime FROM files WHERE s3_key = $1
     UNION ALL SELECT NULL FROM file_versions WHERE s3_key = $1
     UNION ALL SELECT NULL FROM skills WHERE starts_with($1, s3_prefix)
     LIMIT 1`,
    [key],
  );
  return { ok: rows.length > 0, mime: rows[0]?.mime ?? null };
}

// ---------------------------------------------------------------- import

interface RestoreJob {
  v: 1;
  mode: "merge" | "replace";
  createdAt: string;
  kdf: BackupKdf | null;
  importSecrets: boolean;
  tables: string[];
  /** Objects that belonged to the wiped data (replace mode); deleted at finish unless the backup re-uses the key. */
  purge: string[];
  finished?: boolean;
}

const jobKey = (id: string) => `${JOB_PREFIX}${id}.json`;

async function readJob(s3: S3, id: unknown): Promise<RestoreJob> {
  if (typeof id !== "string" || !UUID.test(id)) throw new BadInput(lmsg("backup.missingRestoreJobId"));
  const b = await s3.getBytes(jobKey(id));
  if (!b) throw new BadInput(lmsg("backup.restoreJobNotFoundIt"));
  return JSON.parse(new TextDecoder().decode(b)) as RestoreJob;
}

const writeJob = (s3: S3, id: string, job: RestoreJob) => s3.put(jobKey(id), JSON.stringify(job), "application/json");

/** Validate a manifest against this deployment (format, schema version, tables). */
export async function checkManifest(database: Database, manifest: any, locale: Locale = DEFAULT_LOCALE): Promise<BackupCheckResponse> {
  const issues: string[] = [];
  const warnings: string[] = [];
  const m = manifest as BackupManifest;
  if (!m || m.format !== BACKUP_FORMAT) issues.push(t(locale, "backup.thisIsntAnEdgemindBackup"));
  else {
    if (m.formatVersion !== BACKUP_FORMAT_VERSION) issues.push(t(locale, "backup.unsupportedBackupFormatVersionThis", { v: m.formatVersion, supported: BACKUP_FORMAT_VERSION }));
    const tags = MIGRATIONS.map((x) => x.tag);
    if (!m.schema?.lastMigration || !tags.includes(m.schema.lastMigration)) {
      issues.push(t(locale, "backup.theBackupComesFromA", { v: m.schema?.lastMigration ?? lmsg("backup.unknown") }));
    } else if (m.schema.lastMigration !== lastMigration()) {
      warnings.push(t(locale, "backup.theBackupComesFromAn"));
    }
    if (!Array.isArray(m.tables)) issues.push(t(locale, "backup.theManifestHasNoTable"));
    else for (const tb of m.tables) if (!TABLE_BY_NAME.has(tb?.name)) warnings.push(t(locale, "backup.unknownTableItWillBe", { t: tb?.name }));
    if (m.appVersion && m.appVersion !== APP_VERSION) warnings.push(t(locale, "backup.theBackupComesFromEdgemind", { from: m.appVersion, to: APP_VERSION }));
    if (!m.secrets) warnings.push(t(locale, "backup.thisBackupHasNoSecrets"));
    if (m.options && !m.options.includeFiles) warnings.push(t(locale, "backup.thisBackupHasNoFiles"));
  }
  const current: Record<string, number> = {};
  for (const t of TABLES) {
    const [r] = await database.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t.name} t${t.where ? ` WHERE ${t.where}` : ""}`);
    current[t.name] = Number(r?.n ?? 0);
  }
  return { ok: issues.length === 0, issues, warnings, current };
}

async function allObjectKeys(database: Database): Promise<string[]> {
  const rows = await database.query<{ k: string }>(
    `SELECT s3_key AS k FROM files WHERE upload_id IS NULL
     UNION SELECT s3_key FROM file_versions
     UNION SELECT s3_prefix || (f->>'path') FROM skills, jsonb_array_elements(files) f`,
  );
  return rows.map((r) => r.k);
}

export async function importBegin(database: Database, s3: S3, body: any, locale: Locale = DEFAULT_LOCALE): Promise<{ importId: string }> {
  const check = await checkManifest(database, body?.manifest, locale);
  if (!check.ok) throw new BadInput(check.issues.join("；"));
  const m = body.manifest as BackupManifest;
  const mode = body?.mode === "replace" ? "replace" : body?.mode === "merge" ? "merge" : null;
  if (!mode) throw new BadInput(lmsg("backup.chooseARestoreModeMerge"));
  const phrase = BACKUP_REPLACE_CONFIRM_BY_LOCALE[locale] ?? BACKUP_REPLACE_CONFIRM;
  // zh-TW's phrase is always accepted (older clients / scripts); so is the phrase of the request's language
  if (mode === "replace" && body?.confirm !== BACKUP_REPLACE_CONFIRM && body?.confirm !== phrase) throw new BadInput(lmsg("backup.replaceModeNeedsTypedTo", { text: phrase }));
  const importSecrets = !!m.secrets && body?.importSecrets !== false;
  if (importSecrets) {
    const pass = typeof body?.passphrase === "string" ? body.passphrase : "";
    if (!pass) throw new BadInput(lmsg("backup.thisBackupContainsSecretsEnter"));
    if (!(await openKdf(m.secrets!, pass))) throw new BadInput(lmsg("backup.wrongBackupPassword"));
  }
  const importId = crypto.randomUUID();
  const tables = m.tables.map((t) => t.name).filter((n) => TABLE_BY_NAME.has(n));
  const job: RestoreJob = { v: 1, mode, createdAt: new Date().toISOString(), kdf: importSecrets ? m.secrets : null, importSecrets, tables, purge: [] };
  if (mode === "replace") {
    job.purge = await allObjectKeys(database);
    await writeJob(s3, importId, job); // before the wipe: the purge list must survive it
    const wipe = TABLES.filter((t) => t.name !== "settings" && (t.name !== "usage_logs" || tables.includes("usage_logs"))).map((t) => t.name);
    await database.execTransaction([
      `TRUNCATE TABLE ${[...RUN_STATE_TABLES, ...wipe].join(", ")} CASCADE`,
      `DELETE FROM settings WHERE key NOT IN (${DEPLOYMENT_SETTINGS.map((k) => `'${k}'`).join(", ")})`,
    ]);
  } else {
    await writeJob(s3, importId, job);
  }
  return { importId };
}

async function openField(value: unknown, encKey: Uint8Array, bkKey: CryptoKey | null, aad: string, warn: (m: string | Msg) => void, what: string | Msg): Promise<string | null> {
  if (value === null || value === undefined || value === "") return null;
  if (!bkKey) return null;
  try {
    return await encryptSecret(await backupDecrypt(String(value), bkKey, bkAad(aad)), encKey, aad);
  } catch {
    warn(lmsg("backup.theSecretForCantBe", { what }));
    return null;
  }
}

async function importRow(spec: TableSpec, row: Row, cols: Set<string>, encKey: Uint8Array, bkKey: CryptoKey | null, warn: (m: string | Msg) => void): Promise<Row | null> {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) if (cols.has(k) && !spec.omit?.includes(k)) out[k] = v;
  if (spec.name === "settings") {
    const key = String(out.key);
    if (DEPLOYMENT_SETTINGS.includes(key)) return null;
    const s = SECRET_SETTINGS[key];
    if (s) {
      const v = await openField(s.field === "value" ? out.value : out.secret_enc, encKey, bkKey, s.aad, warn, lmsg("backup.setting", { key }));
      if (!v) return null;
      if (s.field === "value") out.value = v;
      else out.secret_enc = v;
    } else out.secret_enc = null;
    return out;
  }
  for (const s of spec.secrets ?? []) {
    const v = await openField(out[s.col], encKey, bkKey, s.aad(out), warn, `${spec.name} ${String(out.name ?? out[spec.pk])}`);
    if (spec.secretTable && !v) return null;
    out[s.col] = v;
    if (!v && s.preview) out[s.preview] = null;
  }
  return out;
}

export async function importRows(database: Database, s3: S3, encKey: Uint8Array, body: any, locale: Locale = DEFAULT_LOCALE): Promise<BackupImportRowsResponse> {
  const job = await readJob(s3, body?.importId);
  if (job.finished) throw new BadInput(lmsg("backup.thisRestoreJobAlreadyFinished"));
  const spec = TABLE_BY_NAME.get(body?.table);
  if (!spec || !job.tables.includes(spec.name)) throw new BadInput(lmsg("backup.unknownTable"));
  const rows = body?.rows;
  if (!Array.isArray(rows) || rows.some((r) => !r || typeof r !== "object" || Array.isArray(r))) throw new BadInput(lmsg("backup.rowsMustBeAnArray"));
  if (rows.length > MAX_IMPORT_ROWS) throw new BadInput(lmsg("backup.atMostRowsAtA", { n: MAX_IMPORT_ROWS }));
  if (!rows.length) return { inserted: 0, skipped: 0 };
  if (spec.secretTable && !job.importSecrets) return { inserted: 0, skipped: rows.length };
  let bkKey: CryptoKey | null = null;
  if (job.importSecrets && job.kdf) {
    bkKey = await openKdf(job.kdf, typeof body?.passphrase === "string" ? body.passphrase : "");
    if (!bkKey) throw new BadInput(lmsg("backup.wrongBackupPassword"));
  }
  const cols = await columnsOf(database, spec.name);
  const warnings: string[] = [];
  const prepared: Row[] = [];
  for (const r of rows as Row[]) {
    if (r[spec.pk] === undefined || r[spec.pk] === null) continue;
    if (spec.pkType === "uuid" && !UUID.test(String(r[spec.pk]))) continue;
    const out = await importRow(spec, r, cols, encKey, bkKey, (m) => warnings.push(render(locale, m)));
    if (out) prepared.push(out);
  }
  if (!prepared.length) return { inserted: 0, skipped: rows.length, ...(warnings.length ? { warnings } : {}) };
  const names = [...new Set(prepared.flatMap((r) => Object.keys(r)))].filter((c) => cols.has(c));
  const q = (c: string) => `"${c.replace(/"/g, '""')}"`;
  const refs = new Map((spec.refs ?? []).map((r) => [r.col, r]));
  const exprs = names.map((c) => {
    const ref = refs.get(c);
    return ref?.kind === "setnull" ? `(SELECT x.id FROM ${ref.table} x WHERE x.id = r.${q(c)})` : `r.${q(c)}`;
  });
  const conds = (spec.refs ?? []).filter((ref) => ref.kind !== "setnull" && names.includes(ref.col)).map((ref) => {
    const exists = `EXISTS (SELECT 1 FROM ${ref.table} x WHERE x.id = r.${q(ref.col)})`;
    return ref.kind === "cascade" ? `(r.${q(ref.col)} IS NULL OR ${exists})` : exists;
  });
  const inserted = await database.query<{ one: number }>(
    `INSERT INTO ${spec.name} (${names.map(q).join(", ")})
     SELECT ${exprs.join(", ")} FROM jsonb_populate_recordset(NULL::${spec.name}, $1::jsonb) r
     ${conds.length ? `WHERE ${conds.join(" AND ")}` : ""}
     ON CONFLICT DO NOTHING RETURNING 1 AS one`,
    [JSON.stringify(prepared)],
  );
  return { inserted: inserted.length, skipped: rows.length - inserted.length, ...(warnings.length ? { warnings } : {}) };
}

/** Presigned PUT for one archive object, or skip (merge mode: an object already there is kept). */
export async function importObjectTicket(database: Database, s3: S3, body: any, locale: Locale = DEFAULT_LOCALE): Promise<{ skip: true; reason: string } | { url: string; headers: Record<string, string> }> {
  const job = await readJob(s3, body?.importId);
  const key = String(body?.key ?? "");
  const { ok, mime } = await isBackupObjectKey(database, key);
  if (!ok) return { skip: true, reason: t(locale, "backup.noMatchingRow") };
  if (job.mode === "merge" && (await s3.head(key))) return { skip: true, reason: t(locale, "backup.alreadyExists") };
  const contentType = mime ?? "application/octet-stream";
  return { url: await s3.presign("PUT", key, 3600, {}, { "content-type": contentType }), headers: { "content-type": contentType } };
}

/** Proxy upload (fallback when the browser cannot PUT to the bucket directly). */
export async function importObjectProxy(database: Database, s3: S3, importId: unknown, key: string, data: Uint8Array): Promise<void> {
  const job = await readJob(s3, importId);
  const { ok, mime } = await isBackupObjectKey(database, key);
  if (!ok) throw new BadInput(lmsg("backup.noRowMatchesThisFile"));
  if (job.mode === "merge" && (await s3.head(key))) return;
  await s3.put(key, data, mime ?? "application/octet-stream");
}

async function readCronToken(database: Database, encKey: Uint8Array): Promise<string | null> {
  const [r] = await database.query<{ secret_enc: string | null }>("SELECT secret_enc FROM settings WHERE key = 'cron_token'");
  if (!r?.secret_enc) return null;
  return decryptSecret(r.secret_enc, encKey, "cron_token").catch(() => null);
}

export async function importFinish(database: Database, s3: S3, encKey: Uint8Array, jwtSecret: string, body: any): Promise<BackupImportFinishResponse> {
  const id = body?.importId;
  const job = await readJob(s3, id);
  if (job.purge.length) {
    const batch = job.purge.slice(0, PURGE_PER_CALL);
    const live = new Set((await database.query<{ k: string }>(
      `SELECT k FROM unnest($1::text[]) k
       WHERE EXISTS (SELECT 1 FROM files WHERE s3_key = k) OR EXISTS (SELECT 1 FROM file_versions WHERE s3_key = k)
          OR EXISTS (SELECT 1 FROM skills WHERE starts_with(k, s3_prefix))`,
      [batch],
    )).map((r) => r.k));
    for (const k of batch) if (!live.has(k)) await s3.delete(k).catch(() => {});
    job.purge = job.purge.slice(batch.length);
    if (job.purge.length) {
      await writeJob(s3, id, job);
      return { remaining: job.purge.length, reindex: [] };
    }
  }
  // Knowledge bases: vectors are not in the backup → re-embed every collection that has an embedding model.
  const reindex = (await database.query<{ id: string }>(
    `UPDATE kb_collections c SET index_status = 'indexing', index_error = NULL, index_lease_until = NULL
     WHERE c.embedding_dim IS NOT NULL AND EXISTS (SELECT 1 FROM kb_chunks k WHERE k.collection_id = c.id AND k.embedding IS NULL)
     RETURNING c.id`,
  )).map((r) => r.id);
  // Scheduled tasks: never fire a burst of overdue runs right after a restore; move them to their next slot.
  const now = Date.now();
  const tasks = await database.query<{ id: string; schedule: ScheduleSpec }>(
    "SELECT id, schedule FROM scheduled_tasks WHERE enabled AND (next_run_at IS NULL OR next_run_at < now())",
  );
  for (const t of tasks) {
    let next: number | null = null;
    try {
      next = nextRun(t.schedule, now);
    } catch {
      next = null;
    }
    await database.query("UPDATE scheduled_tasks SET next_run_at = $2, lease_until = NULL WHERE id = $1", [t.id, next ? new Date(next).toISOString() : null]);
  }
  await writeSchedulerHint(database, s3, jwtSecret, await readCronToken(database, encKey));
  await database.query("INSERT INTO audit_logs (action, detail) VALUES ('backup_import', $1::jsonb)", [JSON.stringify({ mode: job.mode, tables: job.tables, secrets: job.importSecrets })]);
  await s3.delete(jobKey(id));
  return { remaining: 0, reindex };
}
