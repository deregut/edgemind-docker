import { errorText, lmsg, type Locale, LocalizedError, Msg } from "../i18n";
/**
 * A2A (Agent2Agent) protocol, the parts EdgeMind speaks: data model, wire dialects, error codes.
 *
 * Internally everything is the v1.0 model (ProtoJSON: camelCase fields, SCREAMING_SNAKE enums, Part / response
 * payloads discriminated by member name). v0.3 peers use another JSON shape (lower-case states and roles, `kind`
 * discriminators, method names like `message/send`), converted at the edge by `toV03` / `fromV03`.
 *
 * Spec: https://a2a-protocol.org/v1.0.0/specification (v1.0.1) and https://a2a-protocol.org/v0.3.0/specification
 */

export type A2AVersion = "1.0" | "0.3";
export type Binding = "JSONRPC" | "HTTP+JSON";
export const SUPPORTED_VERSIONS: A2AVersion[] = ["1.0", "0.3"];

export type TaskState =
  | "TASK_STATE_SUBMITTED" | "TASK_STATE_WORKING" | "TASK_STATE_COMPLETED" | "TASK_STATE_FAILED" | "TASK_STATE_CANCELED"
  | "TASK_STATE_INPUT_REQUIRED" | "TASK_STATE_REJECTED" | "TASK_STATE_AUTH_REQUIRED" | "TASK_STATE_UNSPECIFIED";
export const TERMINAL_STATES: TaskState[] = ["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"];
export const INTERRUPTED_STATES: TaskState[] = ["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"];

export interface Part {
  text?: string;
  raw?: string;
  url?: string;
  data?: unknown;
  metadata?: Record<string, unknown>;
  filename?: string;
  mediaType?: string;
}
export interface Message {
  messageId: string;
  contextId?: string;
  taskId?: string;
  role: "ROLE_USER" | "ROLE_AGENT";
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
  referenceTaskIds?: string[];
}
export interface Artifact { artifactId: string; name?: string; description?: string; parts: Part[]; metadata?: Record<string, unknown> }
export interface TaskStatus { state: TaskState; message?: Message; timestamp?: string }
export interface Task { id: string; contextId?: string; status: TaskStatus; artifacts?: Artifact[]; history?: Message[]; metadata?: Record<string, unknown> }
/** SendMessage's result: exactly one of them. */
export type SendResult = { task: Task } | { message: Message };

/** EdgeMind's optional extension: tool approvals of an input-required task as structured data, decided by data. */
export const APPROVALS_EXTENSION = "https://github.com/scupro/edgemind/blob/main/docs/a2a.md#approvals-v1";

// ---------------------------------------------------------------- errors (spec §3.3.2, §5.4)

export const ERR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  taskNotFound: -32001,
  taskNotCancelable: -32002,
  pushNotSupported: -32003,
  unsupported: -32004,
  contentType: -32005,
  invalidAgentResponse: -32006,
  extendedCardNotConfigured: -32007,
  extensionRequired: -32008,
  versionNotSupported: -32009,
} as const;

const ERROR_REASON: Record<number, string> = {
  [ERR.taskNotFound]: "TASK_NOT_FOUND",
  [ERR.taskNotCancelable]: "TASK_NOT_CANCELABLE",
  [ERR.pushNotSupported]: "PUSH_NOTIFICATION_NOT_SUPPORTED",
  [ERR.unsupported]: "UNSUPPORTED_OPERATION",
  [ERR.contentType]: "CONTENT_TYPE_NOT_SUPPORTED",
  [ERR.invalidAgentResponse]: "INVALID_AGENT_RESPONSE",
  [ERR.extendedCardNotConfigured]: "EXTENDED_AGENT_CARD_NOT_CONFIGURED",
  [ERR.extensionRequired]: "EXTENSION_SUPPORT_REQUIRED",
  [ERR.versionNotSupported]: "VERSION_NOT_SUPPORTED",
};

/** HTTP status of an A2A error in the HTTP+JSON binding (§5.4). */
export function httpStatusOf(code: number): number {
  if (code === ERR.taskNotFound) return 404;
  if (code === ERR.invalidAgentResponse || code === ERR.internal) return 500;
  if (code === ERR.methodNotFound) return 404;
  return 400;
}

export class A2AError extends LocalizedError {
  constructor(public code: number, message: string | Msg, public httpStatus?: number) {
    super(message);
  }
  /** JSON-RPC error object; `data` carries a google.rpc.ErrorInfo for the A2A-specific codes. */
  toJsonRpc(locale?: Locale) {
    const reason = ERROR_REASON[this.code];
    return { code: this.code, message: locale ? errorText(locale, this) : this.message, ...(reason ? { data: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "a2a-protocol.org" }] } : {}) };
  }
}

// ---------------------------------------------------------------- v0.3 ⇄ v1.0

const STATE_03: Record<string, TaskState> = {
  submitted: "TASK_STATE_SUBMITTED", working: "TASK_STATE_WORKING", completed: "TASK_STATE_COMPLETED", failed: "TASK_STATE_FAILED",
  canceled: "TASK_STATE_CANCELED", cancelled: "TASK_STATE_CANCELED", "input-required": "TASK_STATE_INPUT_REQUIRED", rejected: "TASK_STATE_REJECTED",
  "auth-required": "TASK_STATE_AUTH_REQUIRED", unknown: "TASK_STATE_UNSPECIFIED",
};
const STATE_10_TO_03 = Object.fromEntries(Object.entries(STATE_03).filter(([k]) => k !== "cancelled").map(([k, v]) => [v, k])) as Record<TaskState, string>;

/** A state in either dialect (and the lower-case short form some peers emit) → v1.0. */
export function normState(s: unknown): TaskState {
  if (typeof s !== "string") return "TASK_STATE_UNSPECIFIED";
  if (s.startsWith("TASK_STATE_")) return s as TaskState;
  return STATE_03[s.toLowerCase()] ?? (STATE_03[s.toLowerCase().replace(/_/g, "-")] ?? "TASK_STATE_UNSPECIFIED");
}
function normRole(r: unknown): Message["role"] {
  return typeof r === "string" && /agent/i.test(r) ? "ROLE_AGENT" : "ROLE_USER";
}

/** Part in either dialect → v1.0. */
export function normPart(p: any): Part {
  if (!p || typeof p !== "object") return { text: String(p ?? "") };
  const meta = p.metadata && typeof p.metadata === "object" ? { metadata: p.metadata } : {};
  if (p.kind === "text" || (p.kind === undefined && typeof p.text === "string")) return { text: String(p.text ?? ""), ...meta };
  if (p.kind === "data" || (p.kind === undefined && "data" in p)) return { data: p.data, ...meta, ...(p.mediaType ? { mediaType: p.mediaType } : {}) };
  if (p.kind === "file") {
    const f = p.file ?? {};
    const common = { ...meta, ...(f.name ? { filename: f.name } : {}), ...(f.mimeType ? { mediaType: f.mimeType } : {}) };
    return typeof f.bytes === "string" ? { raw: f.bytes, ...common } : { url: String(f.uri ?? ""), ...common };
  }
  if (typeof p.raw === "string") return { raw: p.raw, ...meta, ...(p.filename ? { filename: p.filename } : {}), ...(p.mediaType ? { mediaType: p.mediaType } : {}) };
  if (typeof p.url === "string") return { url: p.url, ...meta, ...(p.filename ? { filename: p.filename } : {}), ...(p.mediaType ? { mediaType: p.mediaType } : {}) };
  return { text: "", ...meta };
}

export function normMessage(m: any): Message {
  const o = m && typeof m === "object" ? m : {};
  return {
    messageId: typeof o.messageId === "string" ? o.messageId : "",
    ...(typeof o.contextId === "string" && o.contextId ? { contextId: o.contextId } : {}),
    ...(typeof o.taskId === "string" && o.taskId ? { taskId: o.taskId } : {}),
    role: normRole(o.role),
    parts: Array.isArray(o.parts) ? o.parts.map(normPart) : [],
    ...(o.metadata && typeof o.metadata === "object" ? { metadata: o.metadata } : {}),
    ...(Array.isArray(o.extensions) ? { extensions: o.extensions.filter((x: unknown) => typeof x === "string") } : {}),
    ...(Array.isArray(o.referenceTaskIds) ? { referenceTaskIds: o.referenceTaskIds.filter((x: unknown) => typeof x === "string") } : {}),
  };
}

export function normTask(t: any): Task {
  const o = t && typeof t === "object" ? t : {};
  const st = o.status && typeof o.status === "object" ? o.status : {};
  return {
    id: String(o.id ?? ""),
    ...(typeof o.contextId === "string" ? { contextId: o.contextId } : {}),
    status: { state: normState(st.state), ...(st.message ? { message: normMessage(st.message) } : {}), ...(typeof st.timestamp === "string" ? { timestamp: st.timestamp } : {}) },
    ...(Array.isArray(o.artifacts) ? { artifacts: o.artifacts.map((a: any) => ({ artifactId: String(a?.artifactId ?? ""), ...(a?.name ? { name: a.name } : {}), parts: Array.isArray(a?.parts) ? a.parts.map(normPart) : [] })) } : {}),
    ...(Array.isArray(o.history) ? { history: o.history.map(normMessage) } : {}),
    ...(o.metadata && typeof o.metadata === "object" ? { metadata: o.metadata } : {}),
  };
}

/** A SendMessage result in either dialect → v1.0 (`{task}` / `{message}`, or a bare object with `kind`). */
export function normSendResult(r: any): SendResult {
  if (r && typeof r === "object") {
    if (r.task) return { task: normTask(r.task) };
    if (r.message) return { message: normMessage(r.message) };
    if (r.kind === "message" || (r.messageId && r.parts && !r.status)) return { message: normMessage(r) };
    if (r.kind === "task" || r.status) return { task: normTask(r) };
  }
  throw new A2AError(ERR.invalidAgentResponse, lmsg("a2a.theAgentsSendmessageResponseIs"));
}

function part03(p: Part): Record<string, unknown> {
  const meta = p.metadata ? { metadata: p.metadata } : {};
  if (p.text !== undefined) return { kind: "text", text: p.text, ...meta };
  if (p.data !== undefined) return { kind: "data", data: p.data, ...meta };
  if (p.raw !== undefined) return { kind: "file", file: { bytes: p.raw, ...(p.filename ? { name: p.filename } : {}), ...(p.mediaType ? { mimeType: p.mediaType } : {}) }, ...meta };
  return { kind: "file", file: { uri: p.url ?? "", ...(p.filename ? { name: p.filename } : {}), ...(p.mediaType ? { mimeType: p.mediaType } : {}) }, ...meta };
}
export function message03(m: Message): Record<string, unknown> {
  return {
    kind: "message", messageId: m.messageId, role: m.role === "ROLE_AGENT" ? "agent" : "user", parts: m.parts.map(part03),
    ...(m.contextId ? { contextId: m.contextId } : {}), ...(m.taskId ? { taskId: m.taskId } : {}),
    ...(m.metadata ? { metadata: m.metadata } : {}), ...(m.extensions ? { extensions: m.extensions } : {}), ...(m.referenceTaskIds ? { referenceTaskIds: m.referenceTaskIds } : {}),
  };
}
export function task03(t: Task): Record<string, unknown> {
  return {
    kind: "task", id: t.id, contextId: t.contextId ?? "",
    status: { state: STATE_10_TO_03[t.status.state] ?? "unknown", ...(t.status.message ? { message: message03(t.status.message) } : {}), ...(t.status.timestamp ? { timestamp: t.status.timestamp } : {}) },
    ...(t.artifacts ? { artifacts: t.artifacts.map((a) => ({ artifactId: a.artifactId, ...(a.name ? { name: a.name } : {}), parts: a.parts.map(part03) })) } : {}),
    ...(t.history ? { history: t.history.map(message03) } : {}),
    ...(t.metadata ? { metadata: t.metadata } : {}),
  };
}

// ---------------------------------------------------------------- helpers

export const textOf = (parts: Part[] | undefined) => (parts ?? []).flatMap((p) => (typeof p.text === "string" ? [p.text] : [])).join("\n").trim();

/** The deliverable of a finished task: its artifacts' text, else the status message, else the last agent message. */
export function resultText(t: Task): string {
  const fromArtifacts = (t.artifacts ?? []).map((a) => textOf(a.parts)).filter(Boolean).join("\n\n");
  if (fromArtifacts) return fromArtifacts;
  const fromStatus = textOf(t.status.message?.parts);
  if (fromStatus) return fromStatus;
  const agentMsgs = (t.history ?? []).filter((m) => m.role === "ROLE_AGENT");
  return textOf(agentMsgs[agentMsgs.length - 1]?.parts);
}

/** `A2A-Version` header value → a version we speak; empty means 0.3 (§3.6.2). */
export function parseVersion(raw: string | null | undefined): A2AVersion | null {
  const v = (raw ?? "").trim();
  if (!v) return "0.3";
  const m = /^(\d+)\.(\d+)/.exec(v);
  if (!m) return null;
  const mm = `${Number(m[1])}.${Number(m[2])}`;
  return mm === "1.0" ? "1.0" : mm === "0.3" ? "0.3" : null;
}
