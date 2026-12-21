/** Full backup → restore round trips (shared orchestrator + real routes + real Postgres + in-memory S3). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BACKUP_REPLACE_CONFIRM, batchRows, runBackupExport, runBackupImport,
  type ArchiveReader, type BackupOptions, type BackupTransport,
} from "../../shared/src/index";
import { createApp } from "../src/app";
import { decryptSecret, encryptSecret } from "../src/lib/crypto";
import { loadSecrets } from "../src/secrets";
import { backupDecrypt, newKdf, openKdf } from "../src/backup/crypto";
import { Harness, convOf, textReply } from "./harness";
import { createTestDatabase, testEnv, TestClient } from "./helpers";
import { S3Mock } from "./s3-mock";

const KEY_B = Buffer.alloc(32, 9).toString("base64");
const keyBytes = (b64: string) => new Uint8Array(Buffer.from(b64, "base64"));
const PASS = "correct horse battery";
const ALL: BackupOptions = { includeFiles: true, includeFileVersions: true, includeSecrets: true, includeUsage: true, includeMarkdown: true };

class Http extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** A deployment under test: its own DB, S3 and ENCRYPTION_KEY. */
class Deployment {
  s3 = new S3Mock();
  t!: Awaited<ReturnType<typeof createTestDatabase>>;
  env!: Record<string, string>;
  c!: TestClient;
  corsBroken = false;

  async setup(encKey?: string) {
    this.t = await createTestDatabase();
    this.env = { ...testEnv(this.t.url), ...(encKey ? { ENCRYPTION_KEY: encKey } : {}) };
    this.c = new TestClient(createApp({ getDatabase: () => this.t.database, s3Fetch: this.s3.fetch, platform: { name: "test" }, fetch: async () => new Response("no", { status: 404 }) }), this.env);
    await this.c.get("/status");
    expect((await this.c.post("/auth/setup", { password: "owner-password-1" })).status).toBe(200);
    return this;
  }

  q<T = any>(sql: string, p: unknown[] = []) {
    return this.t.database.query<T>(sql, p);
  }

  transport(): BackupTransport {
    const s3 = this.s3;
    return {
      post: async <T,>(path: string, body: unknown) => {
        const r = await this.c.post(path, body);
        if (r.status >= 300) throw new Http(r.status, r.body?.message ?? `HTTP ${r.status}`);
        return r.body as T;
      },
      download: async (url) => {
        if (this.corsBroken) throw new TypeError("Failed to fetch");
        const res = await s3.fetch(url);
        return res.status === 404 ? null : new Uint8Array(await res.arrayBuffer());
      },
      downloadViaProxy: async (key) => {
        const r = await this.c.req("GET", `/backup/export/object?key=${encodeURIComponent(key)}`, undefined, { bytes: true });
        return r.status === 404 ? null : (r.body as Uint8Array);
      },
      upload: async (url, data, headers) => {
        if (this.corsBroken) throw new TypeError("Failed to fetch");
        const res = await s3.fetch(new Request(url, { method: "PUT", body: data as BodyInit, headers }));
        if (!res.ok) throw new Http(res.status, "upload failed");
      },
      uploadViaProxy: async (importId, key, data) => {
        const r = await this.c.req("PUT", `/backup/import/object?importId=${importId}&key=${encodeURIComponent(key)}`, data);
        if (r.status >= 300) throw new Http(r.status, r.body?.message);
      },
    };
  }

  async exportArchive(opts: Partial<BackupOptions> & { passphrase?: string } = {}) {
    const files = new Map<string, Uint8Array>();
    const { manifest } = await runBackupExport(this.transport(), { ...ALL, passphrase: PASS, ...opts }, { add: (p, d) => void files.set(p, d) });
    return { files, manifest };
  }

  async drop() {
    await this.t?.drop();
  }
}

const reader = (files: Map<string, Uint8Array>): ArchiveReader => ({ list: () => [...files.keys()], read: (p) => files.get(p)! });
const archiveText = (files: Map<string, Uint8Array>) => [...files.entries()].filter(([p]) => !p.startsWith("objects/")).map(([, d]) => new TextDecoder().decode(d)).join("\n");

// ---------------------------------------------------------------- source data

const srcS3 = new S3Mock();
const h = new Harness({ deps: { s3Fetch: srcS3.fetch } });
let src: Deployment;
let projectId = "";
let fileId = "";
let convId = "";
let collectionId = "";
const SECRET_VALUE = "sk-live-super-secret-0123456789";

beforeAll(async () => {
  // The harness gives us a logged-in owner, a mock LLM provider (API key "sk-mock-123456") and a model.
  await h.setup();
  src = new Deployment();
  src.s3 = srcS3;
  src.t = h.t;
  src.env = h.env;
  src.c = h.client();
  const c = src.c;

  projectId = (await c.post("/projects", { name: "備份專案", instructions: "說正體中文" })).body.id;
  const f = await c.post(`/projects/${projectId}/files/text`, { path: "docs/readme.md", text: "第一版" });
  expect(f.status).toBe(201);
  fileId = f.body.id;
  expect((await c.req("PUT", `/files/${fileId}/content`, { text: "第二版內容" })).status).toBe(200);

  h.script.push(textReply("你好，我是助理"));
  convId = convOf((await h.chat({ content: "第一則訊息", projectId })).events);

  expect((await c.post("/secrets", { name: "MY_API_KEY", value: SECRET_VALUE, allowedDomains: ["api.example.com"] })).status).toBe(201);
  expect((await c.req("PUT", "/settings/github", { token: "ghp_backuptoken123456" })).status).toBe(200);
  expect((await c.post("/settings/cron/token", {})).status).toBe(200);
  expect((await c.post("/memories", { content: "使用者喜歡深色主題", scope: "global" })).status).toBe(201);

  // MCP server with bearer auth (encrypted with AAD mcp:{id})
  const mcpId = crypto.randomUUID();
  const authEnc = await encryptSecret(JSON.stringify({ bearer: "mcp-bearer-token-xyz" }), keyBytes(h.env.ENCRYPTION_KEY), `mcp:${mcpId}`);
  await src.q("INSERT INTO mcp_servers (id, name, url, auth_type, auth_enc, tool_prefix, session_id) VALUES ($1, 'demo', 'https://mcp.example.com', 'bearer', $2, 'demo', 'sess-1')", [mcpId, authEnc]);
  await src.q("INSERT INTO mcp_tools (server_id, name) VALUES ($1, 'echo')", [mcpId]);

  // Knowledge base with embedded chunks (vectors are rebuilt on restore, not exported)
  const [prov] = await src.q<{ id: string }>("SELECT id FROM providers LIMIT 1");
  const [col] = await src.q<{ id: string }>(
    "INSERT INTO kb_collections (name, embedding_provider_id, embedding_model, embedding_dim) VALUES ('KB', $1, 'emb-1', 3) RETURNING id", [prov.id]);
  collectionId = col.id;
  const [doc] = await src.q<{ id: string }>("INSERT INTO kb_documents (collection_id, name, status, chunk_count) VALUES ($1, 'a.md', 'ready', 1) RETURNING id", [collectionId]);
  await src.q("INSERT INTO kb_chunks (collection_id, document_id, chunk_index, content, embedding, embedding_dim, embedding_model, tsv) VALUES ($1, $2, 0, '知識庫內容', '[0.1,0.2,0.3]', 3, 'emb-1', $3::tsvector)", [collectionId, doc.id, "'知識':1 '識庫':2"]);

  await src.q("INSERT INTO scheduled_tasks (name, prompt, schedule, next_run_at) VALUES ('每日', '摘要', $1::jsonb, now() - interval '3 days')", [JSON.stringify({ type: "daily", time: "08:00", timezone: "Asia/Taipei" })]);
}, 120_000);

afterAll(async () => {
  await h.teardown();
});

describe("backup crypto", () => {
  it("rejects a wrong passphrase and binds ciphertexts to their AAD", async () => {
    const kdf = await newKdf(PASS);
    expect(await openKdf(kdf, "wrong passphrase")).toBeNull();
    const key = (await openKdf(kdf, PASS))!;
    expect(key).not.toBeNull();
    await expect(backupDecrypt(kdf.check, key, "edgemind-backup:other")).rejects.toThrow();
  });

  it("batches rows by size", () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ i, pad: "x".repeat(100) }));
    const b = batchRows(rows, 350);
    expect(b.flat()).toHaveLength(10);
    expect(b.length).toBeGreaterThan(3);
    expect(batchRows([{ big: "y".repeat(1000) }], 10)).toHaveLength(1);
  });
});

describe("export → import round trip", () => {
  it("restores everything onto a deployment with a different ENCRYPTION_KEY (replace mode)", async () => {
    const { files, manifest } = await src.exportArchive();
    expect(manifest.secrets?.kdf).toBe("PBKDF2-SHA256");
    expect(manifest.tables.map((t) => t.name)).toContain("secrets");
    const text = archiveText(files);
    // never plaintext secrets, never the password hash or sessions
    for (const s of [SECRET_VALUE, "sk-mock-123456", "ghp_backuptoken123456", "mcp-bearer-token-xyz", "pbkdf2$", "sess-1"]) expect(text).not.toContain(s);
    expect([...files.keys()].some((p) => p.startsWith("data/users") || p.startsWith("data/sessions") || p.startsWith("data/login_attempts"))).toBe(false);
    // vectors are not exported
    expect(text).not.toContain("0.1,0.2,0.3");
    // files: current + previous version, Markdown of the conversation
    expect(manifest.objects.count).toBeGreaterThanOrEqual(2);
    expect([...files.keys()].some((p) => p.startsWith("conversations/") && p.endsWith(".md"))).toBe(true);
    const md = [...files.entries()].find(([p]) => p.startsWith("conversations/"))![1];
    expect(new TextDecoder().decode(md)).toContain("第一則訊息");

    const dst = await new Deployment().setup(KEY_B);
    try {
      const pre = await dst.c.post("/backup/import/check", { manifest });
      expect(pre.body.ok).toBe(true);
      // replace needs the typed confirmation
      await expect(runBackupImport(dst.transport(), reader(files), { mode: "replace", confirm: "yes", passphrase: PASS, importSecrets: true })).rejects.toThrow(BACKUP_REPLACE_CONFIRM);
      const res = await runBackupImport(dst.transport(), reader(files), { mode: "replace", confirm: BACKUP_REPLACE_CONFIRM, passphrase: PASS, importSecrets: true });
      expect(res.objects.failed).toEqual([]);
      expect(res.reindex).toEqual([collectionId]);
      for (const t of ["conversations", "messages", "projects", "files", "file_versions", "secrets", "memories", "mcp_servers", "mcp_tools", "kb_chunks", "providers", "models", "scheduled_tasks"]) {
        const [a] = await src.q(`SELECT count(*)::int AS n FROM ${t}`);
        const [b] = await dst.q(`SELECT count(*)::int AS n FROM ${t}`);
        expect([t, b.n]).toEqual([t, a.n]);
      }
      const kB = keyBytes(KEY_B);
      // secrets re-encrypted with the target's key
      const loaded = await loadSecrets(dst.t.database, kB, ["MY_API_KEY"]);
      expect(loaded.get("MY_API_KEY")?.value).toBe(SECRET_VALUE);
      const [p] = await dst.q("SELECT id, api_key_enc FROM providers LIMIT 1");
      expect(await decryptSecret(p.api_key_enc, kB, `provider:${p.id}:apiKey`)).toBe("sk-mock-123456");
      const [gh] = await dst.q("SELECT value FROM settings WHERE key = 'github_token_enc'");
      expect(await decryptSecret(gh.value, kB, "github_token")).toBe("ghp_backuptoken123456");
      const [cron] = await dst.q("SELECT secret_enc FROM settings WHERE key = 'cron_token'");
      expect(await decryptSecret(cron.secret_enc, kB, "cron_token")).toMatch(/^emc_/);
      const [mcp] = await dst.q("SELECT id, auth_enc, session_id FROM mcp_servers");
      expect(JSON.parse(await decryptSecret(mcp.auth_enc, kB, `mcp:${mcp.id}`))).toEqual({ bearer: "mcp-bearer-token-xyz" });
      expect(mcp.session_id).toBeNull();
      // file objects + versions are back in the target bucket
      const [f] = await dst.q("SELECT s3_key, version FROM files WHERE id = $1", [fileId]);
      expect(dst.s3.text(f.s3_key)).toBe("第二版內容");
      const [v] = await dst.q("SELECT s3_key FROM file_versions WHERE file_id = $1", [fileId]);
      expect(dst.s3.text(v.s3_key)).toBe("第一版");
      // KB: chunks without vectors, collection queued for re-indexing; tsvector kept
      const [ch] = await dst.q("SELECT embedding, tsv::text AS tsv FROM kb_chunks");
      expect(ch.embedding).toBeNull();
      expect(ch.tsv).toContain("知識");
      const [kc] = await dst.q("SELECT index_status FROM kb_collections");
      expect(kc.index_status).toBe("indexing");
      // overdue scheduled task moved to the future
      const [st] = await dst.q("SELECT next_run_at FROM scheduled_tasks");
      expect(new Date(st.next_run_at).getTime()).toBeGreaterThan(Date.now());
      // the restored conversation is readable through the API, and the owner is still logged in
      const msgs = await dst.c.get(`/conversations/${convId}/messages`);
      expect(msgs.status).toBe(200);
      expect(JSON.stringify(msgs.body)).toContain("你好，我是助理");
      expect((await dst.c.get("/status")).body.authenticated).toBe(true);
      // restore job cleaned up
      expect([...dst.s3.objects.keys()].some((k) => k.startsWith("system/backup-restore/"))).toBe(false);
    } finally {
      await dst.drop();
    }
  });

  it("rejects a wrong passphrase before touching data", async () => {
    const { files } = await src.exportArchive();
    const dst = await new Deployment().setup(KEY_B);
    try {
      await dst.c.post("/projects", { name: "留著" });
      await expect(runBackupImport(dst.transport(), reader(files), { mode: "replace", confirm: BACKUP_REPLACE_CONFIRM, passphrase: "not the passphrase", importSecrets: true })).rejects.toThrow("備份密碼錯誤");
      const [n] = await dst.q("SELECT count(*)::int AS n FROM projects");
      expect(n.n).toBe(1);
    } finally {
      await dst.drop();
    }
  });

  it("can restore a secrets backup without the passphrase by skipping secrets", async () => {
    const { files } = await src.exportArchive();
    const dst = await new Deployment().setup(KEY_B);
    try {
      await runBackupImport(dst.transport(), reader(files), { mode: "replace", confirm: BACKUP_REPLACE_CONFIRM, importSecrets: false });
      expect((await dst.q("SELECT count(*)::int AS n FROM secrets"))[0].n).toBe(0);
      expect((await dst.q("SELECT api_key_enc, api_key_preview FROM providers"))[0]).toEqual({ api_key_enc: null, api_key_preview: null });
      expect((await dst.q("SELECT count(*)::int AS n FROM conversations"))[0].n).toBeGreaterThan(0);
    } finally {
      await dst.drop();
    }
  });

  it("exports without secrets: no passphrase needed, nothing secret in the archive", async () => {
    await expect(src.exportArchive({ passphrase: "short" })).rejects.toThrow("備份密碼");
    const { files, manifest } = await src.exportArchive({ includeSecrets: false, passphrase: undefined, includeFileVersions: false, includeMarkdown: false });
    expect(manifest.secrets).toBeNull();
    expect(manifest.tables.map((t) => t.name)).not.toContain("secrets");
    expect(manifest.tables.map((t) => t.name)).not.toContain("file_versions");
    expect([...files.keys()].some((p) => p.startsWith("conversations/"))).toBe(false);
    const text = archiveText(files);
    expect(text).not.toContain("github_token_enc");
    expect(text).not.toContain("cron_token");
    const dst = await new Deployment().setup(KEY_B);
    try {
      await runBackupImport(dst.transport(), reader(files), { mode: "replace", confirm: BACKUP_REPLACE_CONFIRM, importSecrets: true });
      expect((await dst.q("SELECT count(*)::int AS n FROM secrets"))[0].n).toBe(0);
      const provs = await dst.c.get("/providers?type=llm");
      expect(provs.body[0].hasApiKey).toBe(false);
      expect((await dst.q("SELECT auth_enc FROM mcp_servers"))[0].auth_enc).toBeNull();
      expect((await dst.q("SELECT count(*)::int AS n FROM file_versions"))[0].n).toBe(0);
      const [f] = await dst.q("SELECT s3_key FROM files WHERE id = $1", [fileId]);
      expect(dst.s3.text(f.s3_key)).toBe("第二版內容");
    } finally {
      await dst.drop();
    }
  });

  it("merge keeps existing data and skips existing ids; replace wipes it and purges its objects", async () => {
    const { files } = await src.exportArchive();
    const dst = await new Deployment().setup(KEY_B);
    try {
      const local = (await dst.c.post("/projects", { name: "本機專案" })).body.id;
      expect((await dst.c.post(`/projects/${local}/files/text`, { path: "local.txt", text: "本機檔案" })).status).toBe(201);
      const [lf] = await dst.q("SELECT s3_key FROM files WHERE project_id = $1", [local]);
      expect(dst.s3.text(lf.s3_key)).toBe("本機檔案");

      const first = await runBackupImport(dst.transport(), reader(files), { mode: "merge", passphrase: PASS, importSecrets: true });
      expect(first.inserted.projects).toBe(1);
      expect((await dst.q("SELECT count(*)::int AS n FROM projects"))[0].n).toBe(2);
      expect(dst.s3.text(lf.s3_key)).toBe("本機檔案");

      // the same archive again: nothing new, every row skipped, objects already there
      const again = await runBackupImport(dst.transport(), reader(files), { mode: "merge", passphrase: PASS, importSecrets: true });
      expect(Object.values(again.inserted).reduce((a, b) => a + b, 0)).toBe(0);
      expect(again.skipped.messages).toBeGreaterThan(0);
      expect(again.objects.uploaded).toBe(0);
      expect(again.objects.skipped).toBeGreaterThan(0);

      // replace: local project and its object are gone, backup data is there
      await runBackupImport(dst.transport(), reader(files), { mode: "replace", confirm: BACKUP_REPLACE_CONFIRM, passphrase: PASS, importSecrets: true });
      const names = (await dst.q("SELECT name FROM projects")).map((r: any) => r.name);
      expect(names).toEqual(["備份專案"]);
      expect(dst.s3.text(lf.s3_key)).toBeUndefined();
      const [f] = await dst.q("SELECT s3_key FROM files WHERE id = $1", [fileId]);
      expect(dst.s3.text(f.s3_key)).toBe("第二版內容");
    } finally {
      await dst.drop();
    }
  });

  it("falls back to the function proxy when the bucket has no CORS for the browser", async () => {
    src.corsBroken = true;
    let files: Map<string, Uint8Array>;
    try {
      ({ files } = await src.exportArchive({ includeMarkdown: false }));
    } finally {
      src.corsBroken = false;
    }
    expect([...files.keys()].filter((p) => p.startsWith("objects/")).length).toBeGreaterThanOrEqual(2);
    const dst = await new Deployment().setup(KEY_B);
    dst.corsBroken = true;
    try {
      const res = await runBackupImport(dst.transport(), reader(files), { mode: "replace", confirm: BACKUP_REPLACE_CONFIRM, passphrase: PASS, importSecrets: true });
      expect(res.objects.failed).toEqual([]);
      const [f] = await dst.q("SELECT s3_key FROM files WHERE id = $1", [fileId]);
      expect(dst.s3.text(f.s3_key)).toBe("第二版內容");
    } finally {
      await dst.drop();
    }
  });

  it("restores onto the same deployment (replace) without losing objects it re-uses", async () => {
    const { files } = await src.exportArchive();
    await runBackupImport(src.transport(), reader(files), { mode: "replace", confirm: BACKUP_REPLACE_CONFIRM, passphrase: PASS, importSecrets: true });
    const [f] = await src.q("SELECT s3_key FROM files WHERE id = $1", [fileId]);
    expect(srcS3.text(f.s3_key)).toBe("第二版內容");
    expect((await loadSecrets(src.t.database, keyBytes(src.env.ENCRYPTION_KEY), ["MY_API_KEY"])).get("MY_API_KEY")?.value).toBe(SECRET_VALUE);
  });

  it("pages large tables by row count and by bytes", async () => {
    await src.q("INSERT INTO tool_policies (scope, tool_name, action) SELECT 'global', 'tool_' || g, 'allow' FROM generate_series(1, 1100) g");
    const big = "長".repeat(300_000); // ~900 KB of JSON per row → several byte-limited pages
    for (let i = 0; i < 4; i++) await src.q("INSERT INTO memories (scope, content) VALUES ('global', $1)", [big]);
    try {
      const { manifest } = await src.exportArchive({ includeSecrets: false, passphrase: undefined, includeFiles: false, includeMarkdown: false });
      const tp = manifest.tables.find((t) => t.name === "tool_policies")!;
      expect(tp.rows).toBe((await src.q("SELECT count(*)::int AS n FROM tool_policies"))[0].n);
      expect(tp.pages.length).toBe(3);
      const mem = manifest.tables.find((t) => t.name === "memories")!;
      expect(mem.rows).toBe((await src.q("SELECT count(*)::int AS n FROM memories"))[0].n);
      expect(mem.pages.length).toBeGreaterThanOrEqual(2);
    } finally {
      await src.q("DELETE FROM tool_policies WHERE tool_name LIKE 'tool_%'");
      await src.q("DELETE FROM memories WHERE length(content) > 100000");
    }
  });

  it("refuses archives from a newer schema and unknown object keys", async () => {
    const { manifest } = await src.exportArchive({ includeSecrets: false, passphrase: undefined, includeMarkdown: false });
    const newer = { ...manifest, schema: { lastMigration: "9999_future", migrations: 9999 } };
    const r = await src.c.post("/backup/import/check", { manifest: newer });
    expect(r.body.ok).toBe(false);
    expect(r.body.issues[0]).toContain("較新版本");
    expect((await src.c.post("/backup/import/begin", { manifest: newer, mode: "merge" })).status).toBe(400);
    const begin = await src.c.post("/backup/import/begin", { manifest, mode: "merge" });
    expect(begin.status).toBe(200);
    const t = await src.c.post("/backup/import/object-url", { importId: begin.body.importId, key: "system/scheduler-hint.json", size: 1 });
    expect(t.body.skip).toBe(true);
    const proxied = await src.c.req("GET", `/backup/export/object?key=${encodeURIComponent("system/scheduler-hint.json")}`);
    expect(proxied.status).toBe(404);
    await src.c.post("/backup/import/finish", { importId: begin.body.importId });
  });
});
