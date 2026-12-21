/**
 * stdio MCP transport — Node / Docker platform only (installed by platform/node.ts via setStdioMcpLauncher).
 * The server is a child process speaking newline-delimited JSON-RPC 2.0 on stdin / stdout (MCP stdio transport).
 *
 * One long-lived process per configured server (keyed by server id + command / args / env), initialized once and
 * reused by every run; restarted when its configuration changes or it exits; reaped after IDLE_MS without use.
 * The child's environment is a minimal allowlist (PATH, HOME, LANG) plus the env the user configured for that server:
 * nothing from the EdgeMind process (DATABASE_URL, ENCRYPTION_KEY, JWT_SECRET, S3_*) is inherited.
 * Server→client requests: ping → {}, anything else → "method not found" (same as the HTTP client).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpError, MCP_PROTOCOL_VERSION, SUPPORTED_VERSIONS, type McpInitResult, type McpSession, type McpToolInfo } from "./client";
import type { StdioLauncher, StdioSpec } from "./service";
import { lmsg, type Msg } from "../i18n";

const IDLE_MS = 10 * 60_000;
const CLIENT_INFO = { name: "EdgeMind", version: "0.1.0" };
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export interface StdioOptions {
  /** HOME / working directory root for MCP processes. Default $TMPDIR/edgemind-mcp. */
  rootDir?: string;
}

class StdioProcess {
  private child: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, { resolve(v: any): void; reject(e: unknown): void }>();
  private buf = "";
  private stderrTail = "";
  private initP: Promise<McpInitResult> | null = null;
  exited = false;
  lastUsed = Date.now();
  protocolVersion: string | null = null;

  constructor(readonly key: string, spec: StdioSpec, home: string) {
    mkdirSync(home, { recursive: true });
    const env: Record<string, string> = { PATH: SYSTEM_PATH, HOME: home, LANG: "C.UTF-8", ...spec.env };
    this.child = spawn(spec.command, spec.args, { cwd: home, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (d: string) => this.onData(d));
    this.child.stderr!.setEncoding("utf8");
    this.child.stderr!.on("data", (d: string) => {
      this.stderrTail = (this.stderrTail + d).slice(-4000);
    });
    this.child.stdin!.on("error", () => {});
    const fail = (why: Msg) => {
      if (this.exited) return;
      this.exited = true;
      const tail = this.stderrTail.trim().split("\n").slice(-5).join("\n");
      const err = new McpError(tail ? lmsg("mcp.stdioProcessFailedWithOutput", { why, tail: tail.slice(-800) }) : lmsg("mcp.stdioProcessFailed", { why }));
      for (const w of this.pending.values()) w.reject(err);
      this.pending.clear();
    };
    this.child.on("error", (e) => fail(lmsg("mcp.stdioCouldntStart", { command: spec.command, e: e.message })));
    this.child.on("exit", (code, sig) => fail(lmsg("mcp.stdioExited", { how: sig ?? `exit ${code}` })));
  }

  private onData(d: string) {
    this.buf += d;
    if (this.buf.length > 64 * 1024 * 1024) {
      this.kill();
      return;
    }
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m: any;
      try {
        m = JSON.parse(line);
      } catch {
        continue; // servers sometimes log to stdout; ignore non-JSON lines
      }
      for (const msg of Array.isArray(m) ? m : [m]) this.onMessage(msg);
    }
  }

  private onMessage(m: any) {
    if (m && typeof m.id === "number" && this.pending.has(m.id) && (m.result !== undefined || m.error)) {
      const w = this.pending.get(m.id)!;
      this.pending.delete(m.id);
      if (m.error) w.reject(new McpError(lmsg("mcp.mcpError", { code: m.error.code, e: m.error.message }), undefined, m.error.code));
      else w.resolve(m.result);
      return;
    }
    if (m?.method && m.id !== undefined && m.id !== null) {
      this.write(m.method === "ping" ? { jsonrpc: "2.0", id: m.id, result: {} } : { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not supported by EdgeMind" } });
    }
  }

  private write(msg: unknown) {
    if (this.exited) throw new McpError(lmsg("mcp.stdioProcessExited"));
    this.child.stdin!.write(`${JSON.stringify(msg)}\n`);
  }

  rpc(method: string, params: unknown, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<any> {
    this.lastUsed = Date.now();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(t);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      const t = setTimeout(() => {
        this.pending.delete(id);
        done();
        reject(new McpError(lmsg("mcp.stdioRequestTimedOut", { method })));
      }, opts.timeoutMs ?? 45_000);
      const onAbort = () => {
        this.pending.delete(id);
        done();
        // tell the server we gave up (MCP cancellation notification)
        try {
          this.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "aborted" } });
        } catch {
          /* gone */
        }
        reject(opts.signal?.reason ?? new McpError(lmsg("mcp.stdioAborted")));
      };
      if (opts.signal?.aborted) return onAbort();
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (v) => {
          done();
          resolve(v);
        },
        reject: (e) => {
          done();
          reject(e);
        },
      });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (e) {
        this.pending.delete(id);
        done();
        reject(e);
      }
    });
  }

  init(opts: { timeoutMs?: number; signal?: AbortSignal }): Promise<McpInitResult> {
    this.initP ??= (async () => {
      const r = await this.rpc("initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }, opts);
      const v = typeof r?.protocolVersion === "string" ? r.protocolVersion : MCP_PROTOCOL_VERSION;
      if (!SUPPORTED_VERSIONS.includes(v)) throw new McpError(lmsg("mcp.unsupportedMcpProtocolVersion", { v }));
      this.protocolVersion = v;
      this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
      return { protocolVersion: v, serverInfo: r?.serverInfo, capabilities: r?.capabilities, instructions: typeof r?.instructions === "string" ? r.instructions : undefined };
    })();
    this.initP.catch(() => this.kill());
    return this.initP;
  }

  kill() {
    if (this.child.pid) {
      try {
        process.kill(-this.child.pid, "SIGKILL");
      } catch {
        try {
          this.child.kill("SIGKILL");
        } catch {
          /* gone */
        }
      }
    }
  }
}

/** Process pool + launcher, installed with setStdioMcpLauncher(createStdioLauncher()). */
export function createStdioLauncher(opts: StdioOptions = {}): StdioLauncher & { size(): number } {
  const root = opts.rootDir ?? join(tmpdir(), "edgemind-mcp");
  const procs = new Map<string, StdioProcess>();
  const keyOf = (s: StdioSpec) => createHash("sha256").update(JSON.stringify([s.command, s.args, Object.entries(s.env).sort()])).digest("hex");
  const reaper = setInterval(() => {
    for (const [id, p] of procs) if (p.exited || Date.now() - p.lastUsed > IDLE_MS) {
      p.kill();
      procs.delete(id);
    }
  }, 60_000);
  reaper.unref?.();

  const get = (spec: StdioSpec): StdioProcess => {
    const key = keyOf(spec);
    const cur = procs.get(spec.id);
    if (cur && !cur.exited && cur.key === key) return cur;
    cur?.kill();
    const p = new StdioProcess(key, spec, join(root, spec.id.replace(/[^a-zA-Z0-9-]/g, "")));
    procs.set(spec.id, p);
    return p;
  };

  return {
    open(spec, o = {}): McpSession {
      const proc = get(spec);
      const session: McpSession = {
        sessionId: null,
        protocolVersion: proc.protocolVersion,
        async initialize() {
          const r = await proc.init(o);
          session.protocolVersion = r.protocolVersion;
          return r;
        },
        async request(method, params = {}) {
          await session.initialize();
          return proc.rpc(method, params, o);
        },
        async listTools(maxPages = 20) {
          const out: McpToolInfo[] = [];
          let cursor: string | undefined;
          for (let i = 0; i < maxPages; i++) {
            const r = await session.request("tools/list", cursor ? { cursor } : {});
            out.push(...((r?.tools ?? []) as McpToolInfo[]));
            cursor = r?.nextCursor;
            if (!cursor) break;
          }
          return out;
        },
        async initAndList() {
          const init = await session.initialize();
          return { init, tools: await session.listTools() };
        },
        callTool(name, args) {
          return session.request("tools/call", { name, arguments: args ?? {} });
        },
      };
      return session;
    },
    dispose(id) {
      procs.get(id)?.kill();
      procs.delete(id);
    },
    disposeAll() {
      for (const p of procs.values()) p.kill();
      procs.clear();
    },
    size: () => [...procs.values()].filter((p) => !p.exited).length,
  };
}
