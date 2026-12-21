/**
 * What a backup holds, table by table, in restore (foreign-key) order.
 *
 * Rows are exported generically as `to_jsonb(row)` (so vectors, tsvectors and timestamps travel as their text form) and
 * restored with `jsonb_populate_recordset`, intersected with the columns this deployment has, so a backup taken on an
 * older schema restores into a newer one.
 */
import type { BackupOptions } from "../../../shared/src/index";
import { lmsg } from "../i18n";

export interface RefSpec {
  col: string;
  table: string;
  /**
   * required: NOT NULL FK → a row whose parent is missing is skipped.
   * cascade: nullable FK (ON DELETE CASCADE) → null is fine, a missing parent skips the row.
   * setnull: nullable FK (ON DELETE SET NULL) → a missing parent becomes null.
   */
  kind: "required" | "cascade" | "setnull";
}

export interface SecretColSpec {
  col: string;
  /** AAD the live ciphertext is bound to (see the route / service that writes it). */
  aad: (row: Record<string, unknown>) => string;
  /** Masked preview column cleared together with the secret when secrets are left out. */
  preview?: string;
}

export interface TableSpec {
  name: string;
  pk: string;
  pkType: "uuid" | "text";
  refs?: RefSpec[];
  /** Columns never exported (transient state, rebuilt data); they get their defaults on restore. */
  omit?: string[];
  /** Extra export filter (SQL on alias `t`). */
  where?: string;
  secrets?: SecretColSpec[];
  /** The whole table is secret material: present only when secrets are included. */
  secretTable?: boolean;
  /** Included only when this returns true. */
  when?: (o: BackupOptions) => boolean;
}

/** Settings that describe this deployment rather than the user's data: never exported, kept on replace. */
export const DEPLOYMENT_SETTINGS = ["s3_cors_origins", "cron_last_tick"];

export const TABLES: TableSpec[] = [
  { name: "settings", pk: "key", pkType: "text", where: `t.key NOT IN (${DEPLOYMENT_SETTINGS.map((k) => `'${k}'`).join(", ")})` },
  { name: "providers", pk: "id", pkType: "uuid", secrets: [{ col: "api_key_enc", aad: (r) => `provider:${r.id}:apiKey`, preview: "api_key_preview" }] },
  { name: "models", pk: "id", pkType: "uuid", refs: [{ col: "provider_id", table: "providers", kind: "required" }] },
  { name: "projects", pk: "id", pkType: "uuid", refs: [{ col: "default_model_id", table: "models", kind: "setnull" }] },
  {
    name: "conversations", pk: "id", pkType: "uuid",
    refs: [{ col: "project_id", table: "projects", kind: "setnull" }, { col: "model_id", table: "models", kind: "setnull" }],
  },
  { name: "messages", pk: "id", pkType: "uuid", refs: [{ col: "conversation_id", table: "conversations", kind: "required" }] },
  {
    name: "files", pk: "id", pkType: "uuid", when: (o) => o.includeFiles, omit: ["upload_id"], where: "t.status <> 'pending'",
    refs: [{ col: "project_id", table: "projects", kind: "cascade" }, { col: "conversation_id", table: "conversations", kind: "setnull" }],
  },
  {
    name: "file_versions", pk: "id", pkType: "uuid", when: (o) => o.includeFiles && o.includeFileVersions,
    refs: [{ col: "file_id", table: "files", kind: "required" }],
  },
  {
    name: "kb_collections", pk: "id", pkType: "uuid", omit: ["index_lease_until"],
    refs: [
      { col: "project_id", table: "projects", kind: "cascade" },
      { col: "embedding_provider_id", table: "providers", kind: "setnull" },
      { col: "rerank_provider_id", table: "providers", kind: "setnull" },
    ],
  },
  {
    name: "kb_documents", pk: "id", pkType: "uuid",
    refs: [{ col: "collection_id", table: "kb_collections", kind: "required" }, { col: "file_id", table: "files", kind: "setnull" }],
  },
  {
    // Vectors are not exported: they are large and tied to the embedding provider; the restore re-embeds (reindex).
    name: "kb_chunks", pk: "id", pkType: "uuid", omit: ["embedding", "embedding_dim", "embedding_model"],
    refs: [
      { col: "collection_id", table: "kb_collections", kind: "required" },
      { col: "document_id", table: "kb_documents", kind: "cascade" },
      { col: "file_id", table: "files", kind: "setnull" },
    ],
  },
  {
    name: "memories", pk: "id", pkType: "uuid",
    refs: [{ col: "project_id", table: "projects", kind: "cascade" }, { col: "conversation_id", table: "conversations", kind: "cascade" }],
  },
  { name: "skills", pk: "id", pkType: "uuid" },
  { name: "mcp_servers", pk: "id", pkType: "uuid", omit: ["session_id", "oauth_state"], secrets: [{ col: "auth_enc", aad: (r) => `mcp:${r.id}` }] },
  { name: "mcp_tools", pk: "id", pkType: "uuid", refs: [{ col: "server_id", table: "mcp_servers", kind: "required" }] },
  { name: "tool_policies", pk: "id", pkType: "uuid" },
  { name: "secrets", pk: "id", pkType: "uuid", secretTable: true, secrets: [{ col: "value_enc", aad: (r) => `secret:${r.id}` }] },
  { name: "scheduled_tasks", pk: "id", pkType: "uuid", omit: ["lease_until"], refs: [{ col: "project_id", table: "projects", kind: "setnull" }] },
  { name: "scheduled_task_runs", pk: "id", pkType: "uuid", refs: [{ col: "task_id", table: "scheduled_tasks", kind: "required" }] },
  { name: "usage_logs", pk: "id", pkType: "uuid", when: (o) => o.includeUsage },
  // 主控臺: agents, their tasks and group chats (the group round in progress is run state, not data)
  {
    name: "agents", pk: "id", pkType: "uuid",
    refs: [{ col: "project_id", table: "projects", kind: "setnull" }, { col: "model_id", table: "models", kind: "setnull" }],
    secrets: [{ col: "remote_token_enc", aad: (r) => `agent:${r.id}:token`, preview: "remote_token_preview" }],
  },
  { name: "agent_tasks", pk: "id", pkType: "uuid", omit: ["lease_until"], refs: [{ col: "agent_id", table: "agents", kind: "required" }] },
  { name: "group_chats", pk: "id", pkType: "uuid" },
  { name: "group_messages", pk: "id", pkType: "uuid", refs: [{ col: "group_id", table: "group_chats", kind: "required" }] },
  {
    name: "group_sessions", pk: "id", pkType: "uuid",
    refs: [{ col: "group_id", table: "group_chats", kind: "required" }, { col: "agent_id", table: "agents", kind: "required" }],
  },
];

export const TABLE_BY_NAME = new Map(TABLES.map((t) => [t.name, t]));

/** Tables wiped by a replace-mode restore besides the ones above (they reference conversations and hold run state). */
export const RUN_STATE_TABLES = ["tool_approvals", "run_steps", "runs", "group_turns"];

/** Never part of a backup. */
export const EXCLUDED = [
  lmsg("backup.usersPasswordHash"),
  lmsg("backup.sessionsLoginAttemptsSignIn"),
  lmsg("backup.runsRunStepsToolApprovals"),
  lmsg("backup.auditLogsAuditLog"),
  lmsg("backup.apiTokensA2aEdgemindAgent"),
  lmsg("backup.kbChunksEmbeddingVectorsRe"),
  lmsg("backup.mcpServersSessionIdOauth"),
  lmsg("backup.settingsDeploymentSpecific", { keys: DEPLOYMENT_SETTINGS.join("、") }),
];

/** Settings holding encrypted values, and the AAD each is bound to. */
export const SECRET_SETTINGS: Record<string, { field: "secret_enc" | "value"; aad: string }> = {
  cron_token: { field: "secret_enc", aad: "cron_token" },
  github_token_enc: { field: "value", aad: "github_token" },
};

export function tablesFor(o: BackupOptions): TableSpec[] {
  return TABLES.filter((t) => (!t.when || t.when(o)) && (!t.secretTable || o.includeSecrets));
}
