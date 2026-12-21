/**
 * Full backup / restore (設定 → 備份與還原). The browser drives these small, idempotent steps and builds / reads the zip
 * itself (see shared/src/backup.ts), so nothing here depends on the platform's body-size or time limits.
 *
 *   POST /api/backup/export/start      { includeFiles, includeFileVersions, includeSecrets, includeUsage, includeMarkdown, passphrase? }
 *   POST /api/backup/export/page       { table, after, ...options, passphrase?, kdf? }  → rows (+ presigned object URLs)
 *   GET  /api/backup/export/object?key=                                                  → object bytes (CORS fallback)
 *   POST /api/backup/export/markdown   { ids: uuid[] ≤ 50 }                              → Markdown per conversation
 *   POST /api/backup/import/check      { manifest }                                      → compatibility + current counts
 *   POST /api/backup/import/begin      { manifest, mode: merge|replace, confirm?, passphrase?, importSecrets }
 *   POST /api/backup/import/rows       { importId, table, rows, passphrase? }
 *   POST /api/backup/import/object-url { importId, key, size }                          → presigned PUT or skip
 *   PUT  /api/backup/import/object?importId=&key=   raw body ≤ 4 MB                      (CORS fallback)
 *   POST /api/backup/import/finish     { importId }                                      → call until remaining = 0
 */
import type { Hono } from "hono";
import { eq } from "drizzle-orm";
import { BACKUP_PROXY_MAX_BYTES } from "../../../shared/src/index";
import type { AppDeps, HonoEnv } from "../context";
import { auditLogs, conversations } from "../db/schema";
import { loadBranch } from "../agent/context";
import { BadInput } from "../lib/errors";
import {
  checkManifest, exportPage, exportStart, importBegin, importFinish, importObjectProxy, importObjectTicket, importRows, isBackupObjectKey,
} from "../backup/service";
import { ensureCors, originOf, s3For } from "./files";
import { branchToMarkdown } from "./workspace";
import { lmsg, requestLocale, storedTitle, tr } from "../i18n";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function jsonBody(c: { req: { json(): Promise<unknown> } }): Promise<any> {
  const b = await c.req.json().catch(() => null);
  if (!b || typeof b !== "object") throw new BadInput(lmsg("common.malformedRequest"));
  return b;
}

export function mountBackup(app: Hono<HonoEnv>, deps: AppDeps) {
  app.post("/backup/export/start", async (c) => {
    const body = await jsonBody(c);
    const out = await exportStart(c.get("database"), body, requestLocale(c));
    // Objects are downloaded by the browser straight from S3: make sure the bucket allows this origin.
    const cors = await ensureCors(c, deps, originOf(c));
    if (cors.error) out.manifest.warnings.push(tr(c, "backup.couldntConfigureBucketCorsAutomatically", { e: cors.error }));
    await c.get("database").db.insert(auditLogs).values({ action: "backup_export", detail: { options: out.manifest.options } });
    return c.json(out);
  });

  app.post("/backup/export/page", async (c) => c.json(await exportPage(c.get("database"), s3For(c, deps), c.get("encKey"), await jsonBody(c), requestLocale(c))));

  app.get("/backup/export/object", async (c) => {
    const key = c.req.query("key") ?? "";
    if (!(await isBackupObjectKey(c.get("database"), key)).ok) return c.json({ error: "not_found" }, 404);
    const res = await s3For(c, deps).get(key);
    if (!res) return c.json({ error: "not_found" }, 404);
    return new Response(res.body, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
  });

  app.post("/backup/export/markdown", async (c) => {
    const body = await jsonBody(c);
    const ids = body.ids;
    if (!Array.isArray(ids) || ids.length > 50 || ids.some((x: unknown) => typeof x !== "string" || !UUID.test(x))) throw new BadInput(lmsg("backup.idsMustBeAtMost"));
    const database = c.get("database");
    const items: { id: string; title: string; markdown: string }[] = [];
    for (const id of ids as string[]) {
      const [conv] = await database.db.select().from(conversations).where(eq(conversations.id, id)).limit(1);
      if (!conv) continue;
      const title = conv.title != null ? storedTitle(requestLocale(c), conv.title) : tr(c, "common.conversation");
      items.push({ id, title, markdown: branchToMarkdown(title, await loadBranch(database, id, conv.activeLeafId), requestLocale(c)) });
    }
    return c.json({ items });
  });

  app.post("/backup/import/check", async (c) => c.json(await checkManifest(c.get("database"), (await jsonBody(c)).manifest, requestLocale(c))));

  app.post("/backup/import/begin", async (c) => {
    const body = await jsonBody(c);
    const out = await importBegin(c.get("database"), s3For(c, deps), body, requestLocale(c));
    await ensureCors(c, deps, originOf(c));
    return c.json(out);
  });

  app.post("/backup/import/rows", async (c) => c.json(await importRows(c.get("database"), s3For(c, deps), c.get("encKey"), await jsonBody(c), requestLocale(c))));

  app.post("/backup/import/object-url", async (c) => c.json(await importObjectTicket(c.get("database"), s3For(c, deps), await jsonBody(c), requestLocale(c))));

  app.put("/backup/import/object", async (c) => {
    const len = Number(c.req.header("content-length") ?? 0);
    if (len > BACKUP_PROXY_MAX_BYTES) throw new BadInput(lmsg("backup.theFileIsTooLarge"));
    const data = new Uint8Array(await c.req.arrayBuffer());
    if (data.length > BACKUP_PROXY_MAX_BYTES) throw new BadInput(lmsg("backup.theFileIsTooLarge2"));
    await importObjectProxy(c.get("database"), s3For(c, deps), c.req.query("importId"), c.req.query("key") ?? "", data);
    return c.json({ ok: true });
  });

  app.post("/backup/import/finish", async (c) =>
    c.json(await importFinish(c.get("database"), s3For(c, deps), c.get("encKey"), c.get("env").JWT_SECRET, await jsonBody(c))));
}
