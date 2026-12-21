/**
 * local_exec [dangerous] — Node / Docker platform only (registered by platform/node.ts, never on serverless):
 * runs python / node / bash as a subprocess of the EdgeMind server.
 *
 * NOT an isolation boundary: the child runs as the same uid on the same disk as the server. What it does do:
 *  - environment cleared to a minimal allowlist (PATH, HOME=per-run workdir, LANG, pip / npm locations). Nothing from
 *    process.env is inherited, so DATABASE_URL, ENCRYPTION_KEY, JWT_SECRET and S3_* are never visible to the child;
 *  - a fresh temporary working directory per call (deleted afterwards), project files copied in on request,
 *    new / changed files saved back to the project (same caps as code_run python);
 *  - wall-clock timeout and abort → SIGKILL of the whole process group (detached spawn);
 *  - output cap (raw capture ≤ 1 MB per stream, model-facing text ≤ CODE_OUTPUT_CAP, full text saved as a project file);
 *  - memory limit: a watchdog sums the RSS of the process group (/proc) and kills it above the limit
 *    (an address-space ulimit would break node / chromium, which reserve huge virtual ranges).
 * `pip install` goes to a per-instance user base (PYTHONUSERBASE, PIP_USER=1) shared by later calls until the
 * container restarts; `npm install -g` to a per-instance prefix likewise.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { CODE_OUTPUT_CAP } from "../../../shared/src/index";
import { ToolDeferred, type Tool, type ToolContext } from "../agent/tools";
import { cap, resolveMounts } from "./code";
import { LocalizedError, lmsg, pt, pz, type Locale } from "../i18n";
import { normalizePath, type FileRow } from "../storage/files";

export const LOCAL_EXEC_LANGUAGES = ["python", "node", "bash"] as const;
export type LocalExecLanguage = (typeof LOCAL_EXEC_LANGUAGES)[number];

export interface LocalExecConfig {
  /** Per-instance directory: run workdirs, pip user base, npm prefix, caches. Default: $TMPDIR/edgemind-exec. */
  rootDir?: string;
  defaultTimeoutSec?: number;
  maxTimeoutSec?: number;
  /** RSS limit of the whole process group. Default 2048 MB. */
  memoryMb?: number;
  /** Raw bytes captured per stream before the rest is dropped. Default 1 MiB. */
  maxCaptureBytes?: number;
  /** Executables (tests). */
  python?: string;
  node?: string;
  bash?: string;
}

const MAX_SAVE_FILES = 50;
const MAX_SAVE_TOTAL = 20 * 1024 * 1024;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Directories in the workdir that are tool state, never project output. */
const SKIP_DIRS = new Set([".tmp", ".cache", ".local", ".npm", ".config", "node_modules", "__pycache__", ".git", ".ipynb_checkpoints", ".edgemind"]);
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export function resolveLocalExecConfig(cfg: LocalExecConfig = {}): Required<LocalExecConfig> {
  return {
    rootDir: cfg.rootDir ?? join(tmpdir(), "edgemind-exec"),
    defaultTimeoutSec: cfg.defaultTimeoutSec ?? 60,
    maxTimeoutSec: cfg.maxTimeoutSec ?? 900,
    memoryMb: cfg.memoryMb ?? 2048,
    maxCaptureBytes: cfg.maxCaptureBytes ?? 1024 * 1024,
    python: cfg.python ?? "python3",
    node: cfg.node ?? "node",
    bash: cfg.bash ?? "bash",
  };
}

/** The child's whole environment. Built from scratch: nothing from process.env is inherited. */
export function buildChildEnv(cfg: Required<LocalExecConfig>, workdir: string): Record<string, string> {
  const pyBase = join(cfg.rootDir, "python-user");
  const npmPrefix = join(cfg.rootDir, "npm-global");
  return {
    PATH: `${join(pyBase, "bin")}:${join(npmPrefix, "bin")}:${SYSTEM_PATH}`,
    HOME: workdir,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TMPDIR: join(workdir, ".tmp"),
    PYTHONUSERBASE: pyBase,
    PYTHONUNBUFFERED: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PIP_USER: "1",
    PIP_BREAK_SYSTEM_PACKAGES: "1",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PIP_CACHE_DIR: join(cfg.rootDir, "cache", "pip"),
    NPM_CONFIG_PREFIX: npmPrefix,
    NPM_CONFIG_CACHE: join(cfg.rootDir, "cache", "npm"),
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    NODE_PATH: join(npmPrefix, "lib", "node_modules"),
    MPLBACKEND: "Agg",
  };
}

/** Sum of RSS (bytes) of every process whose process group is `pgid` (Linux /proc). null when /proc is unavailable. */
export function groupRssBytes(pgid: number): number | null {
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((d) => /^\d+$/.test(d));
  } catch {
    return null;
  }
  let pages = 0;
  for (const pid of pids) {
    try {
      const st = readFileSync(`/proc/${pid}/stat`, "utf8");
      const f = st.slice(st.lastIndexOf(")") + 2).split(" "); // f[0] = state (field 3)
      if (Number(f[2]) !== pgid) continue; // field 5: pgrp
      pages += Number(f[21]) || 0; // field 24: rss (pages)
    } catch {
      /* process exited meanwhile */
    }
  }
  return pages * 4096;
}

export interface ExecResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutDropped: boolean;
  stderrDropped: boolean;
  timedOut: boolean;
  memoryExceeded: boolean;
  aborted: boolean;
  durationMs: number;
}

/** Spawn `argv` in its own process group with exactly `env`; kill the group on timeout / memory / abort / exit. */
export function execProcess(
  argv: string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number; memoryBytes: number; maxCaptureBytes: number; signal?: AbortSignal; stdin?: string; locale?: Locale },
): Promise<ExecResult> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: opts.cwd, env: opts.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const out = { buf: [] as Buffer[], n: 0, dropped: false };
    const err = { buf: [] as Buffer[], n: 0, dropped: false };
    const take = (s: typeof out) => (b: Buffer) => {
      if (s.n >= opts.maxCaptureBytes) return void (s.dropped = true);
      const room = opts.maxCaptureBytes - s.n;
      if (b.length > room) {
        s.buf.push(b.subarray(0, room));
        s.n += room;
        s.dropped = true;
      } else {
        s.buf.push(b);
        s.n += b.length;
      }
    };
    child.stdout!.on("data", take(out));
    child.stderr!.on("data", take(err));
    child.stdin!.on("error", () => {});
    child.stdin!.end(opts.stdin ?? "");
    let timedOut = false;
    let memoryExceeded = false;
    let aborted = false;
    let spawnError: Error | null = null;
    const killGroup = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, opts.timeoutMs);
    const mem = setInterval(() => {
      if (!child.pid) return;
      const rss = groupRssBytes(child.pid);
      if (rss !== null && rss > opts.memoryBytes) {
        memoryExceeded = true;
        killGroup();
      }
    }, 250);
    const onAbort = () => {
      aborted = true;
      killGroup();
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => {
      spawnError = e;
    });
    // A background grandchild holding stdout open would keep "close" from firing: end the group shortly after exit.
    child.on("exit", () => setTimeout(killGroup, 300).unref());
    child.on("close", (code, sig) => {
      clearTimeout(timer);
      clearInterval(mem);
      opts.signal?.removeEventListener("abort", onAbort);
      killGroup(); // leftover background children of the script die with the call
      const stderr = Buffer.concat(err.buf).toString("utf8");
      resolve({
        exitCode: code,
        signal: sig,
        stdout: Buffer.concat(out.buf).toString("utf8"),
        stderr: spawnError ? `${stderr}${stderr ? "\n" : ""}${pt(opts.locale, "prompt.tools.localExec.couldntStart", { cmd: argv[0], e: (spawnError as Error).message })}` : stderr,
        stdoutDropped: out.dropped,
        stderrDropped: err.dropped,
        timedOut,
        memoryExceeded,
        aborted,
        durationMs: Date.now() - t0,
      });
    });
  });
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function walk(root: string, dir = root, out: string[] = []): Promise<string[]> {
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const abs = join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      await walk(root, abs, out);
    } else if (e.isFile()) out.push(relative(root, abs).split(sep).join("/"));
    if (out.length > 5000) break;
  }
  return out;
}

function clampTimeout(v: unknown, def: number, max: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? v : def;
  return Math.min(max, Math.max(1, n));
}

export function createLocalExecTool(config: LocalExecConfig = {}): Tool {
  const cfg = resolveLocalExecConfig(config);
  return {
    name: "local_exec",
    description: pz("prompt.tools.localExec.description", {
      defaultTimeoutSec: cfg.defaultTimeoutSec, maxTimeoutSec: cfg.maxTimeoutSec, memoryMb: cfg.memoryMb, outputCap: CODE_OUTPUT_CAP.toLocaleString("en-US"),
    }),
    risk: "dangerous",
    nonIdempotent: true,
    parameters: {
      type: "object",
      properties: {
        language: { type: "string", enum: [...LOCAL_EXEC_LANGUAGES], description: pz("prompt.tools.localExec.language") },
        code: { type: "string", description: pz("prompt.tools.localExec.code") },
        files: { type: "array", items: { type: "string" }, description: pz("prompt.tools.localExec.files") },
        timeoutSec: { type: "number", minimum: 1, maximum: cfg.maxTimeoutSec, description: pz("prompt.tools.localExec.timeoutSec") },
        stdin: { type: "string", description: pz("prompt.tools.localExec.stdin") },
      },
      required: ["language", "code"],
    },
    targets: (args: any) => (Array.isArray(args?.files) ? { paths: args.files.filter((p: unknown) => typeof p === "string") } : {}),
    async execute(args, ctx) {
      return runLocal(cfg, args, ctx);
    },
  };
}

async function runLocal(cfg: Required<LocalExecConfig>, args: any, ctx: ToolContext) {
  const language = String(args?.language ?? "") as LocalExecLanguage;
  if (!LOCAL_EXEC_LANGUAGES.includes(language)) throw new LocalizedError(lmsg("prompt.tools.localExec.languageMustBe"));
  const code = String(args?.code ?? "");
  if (!code.trim()) throw new LocalizedError(lmsg("prompt.tools.code.codeCanTBeEmpty"));
  if (code.length > 200_000) throw new LocalizedError(lmsg("prompt.tools.code.codeTooLongLimit200"));
  const timeoutMs = clampTimeout(args?.timeoutSec, cfg.defaultTimeoutSec, cfg.maxTimeoutSec) * 1000;
  if (ctx.deadline !== undefined && ctx.deadline - Date.now() - 1500 < timeoutMs) throw new ToolDeferred();

  await mkdir(join(cfg.rootDir, "runs"), { recursive: true });
  const workdir = await mkdtemp(join(cfg.rootDir, "runs", "run-"));
  const scriptDir = join(cfg.rootDir, "scripts");
  const ext = language === "python" ? "py" : language === "node" ? "mjs" : "sh";
  const script = join(scriptDir, `${randomUUID()}.${ext}`);
  try {
    await mkdir(join(workdir, ".tmp"), { recursive: true });
    await mkdir(scriptDir, { recursive: true });
    await writeFile(script, code);

    // Copy requested project files in (remember their hashes: only new / changed files go back).
    const mounted = new Map<string, string>();
    if (Array.isArray(args?.files) && args.files.length) {
      if (!ctx.projectId || !ctx.storage) throw new LocalizedError(lmsg("prompt.tools.localExec.filesOnlyInProjects"));
      for (const r of await resolveMounts(ctx.storage, ctx.projectId, args.files) as FileRow[]) {
        const bytes = await ctx.storage.readBytes(r);
        const abs = join(workdir, ...r.path.split("/"));
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, bytes);
        mounted.set(r.path, sha(bytes));
      }
    }

    const argv = language === "python"
      ? [cfg.python, "-u", script]
      : language === "node"
        ? [cfg.node, `--max-old-space-size=${Math.max(64, Math.floor(cfg.memoryMb * 0.75))}`, script]
        : [cfg.bash, "--noprofile", "--norc", script];
    const r = await execProcess(argv, {
      cwd: workdir, env: buildChildEnv(cfg, workdir), timeoutMs, memoryBytes: cfg.memoryMb * 1024 * 1024,
      maxCaptureBytes: cfg.maxCaptureBytes, signal: ctx.signal, locale: ctx.locale, stdin: typeof args?.stdin === "string" ? args.stdin.slice(0, 1_000_000) : undefined,
    });

    // Save new / changed files back to the project.
    const saved: { path: string; size: number; version: number; fileId: string }[] = [];
    const notSaved: { path: string; reason: string }[] = [];
    const changed: string[] = [];
    for (const p of await walk(workdir)) {
      let norm: string;
      try {
        norm = normalizePath(p);
      } catch {
        continue;
      }
      const s = await stat(join(workdir, p)).catch(() => null);
      if (!s) continue;
      if (s.size > MAX_FILE_BYTES) {
        changed.push(norm);
        notSaved.push({ path: norm, reason: pt(ctx.locale, "prompt.tools.localExec.overPerFileLimit", { mb: MAX_FILE_BYTES / 1024 / 1024 }) });
        continue;
      }
      const bytes = new Uint8Array(await readFile(join(workdir, p)));
      if (mounted.get(norm) === sha(bytes)) continue;
      changed.push(norm);
      if (!ctx.projectId || !ctx.storage) {
        notSaved.push({ path: norm, reason: pt(ctx.locale, "prompt.tools.localExec.notInProject") });
        continue;
      }
      if (saved.length >= MAX_SAVE_FILES) {
        notSaved.push({ path: norm, reason: pt(ctx.locale, "prompt.tools.localExec.atMostFilesSaved", { n: MAX_SAVE_FILES }) });
        continue;
      }
      const total = saved.reduce((n, f) => n + f.size, 0) + bytes.length;
      if (total > MAX_SAVE_TOTAL) {
        notSaved.push({ path: norm, reason: pt(ctx.locale, "prompt.tools.localExec.totalOverLimit", { mb: MAX_SAVE_TOTAL / 1024 / 1024 }) });
        continue;
      }
      try {
        const row = await ctx.storage.write(ctx.projectId, norm, bytes, undefined, ctx.conversationId);
        saved.push({ path: row.path, size: row.size, version: row.version, fileId: row.id });
      } catch (e) {
        notSaved.push({ path: norm, reason: (e as Error).message });
      }
    }

    const so = cap(r.stdout, undefined, ctx.locale);
    const se = cap(r.stderr, undefined, ctx.locale);
    const truncated = so.truncated || se.truncated || r.stdoutDropped || r.stderrDropped;
    const notes: string[] = [];
    let fullOutput: { path: string; fileId: string } | null = null;
    if (truncated) {
      if (ctx.projectId && ctx.storage) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const path = `code_run_outputs/${stamp}-${(ctx.callId ?? "call").replace(/[^a-zA-Z0-9_-]/g, "").slice(-12) || "call"}.txt`;
        const text = `===== stdout =====\n${r.stdout}\n\n===== stderr =====\n${r.stderr}`;
        fullOutput = await ctx.storage.write(ctx.projectId, path, new TextEncoder().encode(text.slice(0, MAX_FILE_BYTES)), "text/plain; charset=utf-8", ctx.conversationId)
          .then((row) => ({ path: row.path, fileId: row.id }))
          .catch(() => null);
      }
      if (!fullOutput) notes.push(pt(ctx.locale, "prompt.tools.localExec.outputTruncatedNotSaved"));
      if (r.stdoutDropped || r.stderrDropped) notes.push(pt(ctx.locale, "prompt.tools.localExec.outputOverCapture", { kb: Math.round(cfg.maxCaptureBytes / 1024) }));
    }
    const ok = r.exitCode === 0 && !r.timedOut && !r.memoryExceeded && !r.aborted;
    const errorKind = r.timedOut ? "timeout" : r.memoryExceeded ? "memory" : r.aborted ? "aborted" : undefined;
    return {
      ok,
      language,
      exitCode: r.exitCode,
      ...(r.signal ? { signal: r.signal } : {}),
      durationMs: r.durationMs,
      stdout: so.text,
      stderr: se.text,
      ...(errorKind ? { errorKind } : {}),
      ...(r.timedOut ? { note: pt(ctx.locale, "prompt.tools.localExec.timedOut", { sec: timeoutMs / 1000 }) } : {}),
      ...(r.memoryExceeded ? { note: pt(ctx.locale, "prompt.tools.localExec.memoryExceeded", { mb: cfg.memoryMb }) } : {}),
      ...(saved.length ? { savedFiles: saved } : {}),
      ...(notSaved.length ? { notSaved } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(fullOutput ? { fullOutput } : {}),
      ...(notes.length ? { notes } : {}),
    };
  } finally {
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
    await rm(script, { force: true }).catch(() => {});
  }
}
