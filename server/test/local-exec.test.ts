/** local_exec (Node / Docker platform): env scrubbing, timeout + process-group kill, output cap, memory limit, file round trip. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODE_OUTPUT_CAP } from "../../shared/src/index";
import { buildChildEnv, createLocalExecTool, resolveLocalExecConfig } from "../src/tools/local-exec";
import type { ToolContext } from "../src/agent/tools";

const root = mkdtempSync(join(tmpdir(), "em-exec-test-"));
const tool = createLocalExecTool({ rootDir: root, defaultTimeoutSec: 20, maxTimeoutSec: 60 });

/** In-memory stand-in for FileStore (only what local_exec uses). */
class MemStore {
  files = new Map<string, { id: string; path: string; size: number; mime: string; version: number; data: Uint8Array }>();
  writes: string[] = [];
  private n = 0;
  put(path: string, text: string) {
    const data = new TextEncoder().encode(text);
    this.files.set(path, { id: `f${++this.n}`, path, size: data.length, mime: "text/plain", version: 1, data });
  }
  async get(_pid: string, path: string) {
    const f = this.files.get(path);
    if (!f) throw new Error(`not found: ${path}`);
    return f;
  }
  async list(_pid: string, dir: string) {
    return [...this.files.values()].filter((f) => !dir || f.path.startsWith(`${dir}/`));
  }
  async readBytes(r: { path: string }) {
    return this.files.get(r.path)!.data;
  }
  async write(_pid: string, path: string, data: Uint8Array) {
    this.writes.push(path);
    const prev = this.files.get(path);
    const row = { id: prev?.id ?? `f${++this.n}`, path, size: data.length, mime: "application/octet-stream", version: (prev?.version ?? 0) + 1, data };
    this.files.set(path, row);
    return row;
  }
}

const ctx = (extra: Partial<ToolContext> = {}): ToolContext =>
  ({ runId: "r", conversationId: "c", projectId: null, signal: new AbortController().signal, callId: "call_1", ...extra }) as ToolContext;

const SECRETS = {
  DATABASE_URL: "postgres://user:SUPERSECRETDB@db.example/x",
  ENCRYPTION_KEY: "ENCKEY-SHOULD-NOT-LEAK",
  JWT_SECRET: "JWT-SHOULD-NOT-LEAK-0123456789-abcdefgh",
  S3_SECRET_ACCESS_KEY: "S3SECRET-SHOULD-NOT-LEAK",
  S3_ACCESS_KEY_ID: "S3ID-SHOULD-NOT-LEAK",
};
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const [k, v] of Object.entries(SECRETS)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("local_exec", () => {
  it("child environment is a minimal allowlist: server secrets are never visible", async () => {
    const r: any = await tool.execute({ language: "bash", code: "env; echo \"---\"; cat /proc/self/environ | tr '\\0' '\\n' | wc -l" }, ctx());
    expect(r.ok).toBe(true);
    for (const v of Object.values(SECRETS)) expect(r.stdout).not.toContain(v);
    for (const k of Object.keys(SECRETS)) expect(r.stdout).not.toMatch(new RegExp(`^${k}=`, "m"));
    const py: any = await tool.execute({ language: "python", code: "import os, json; print(json.dumps(sorted(os.environ.keys())))" }, ctx());
    expect(py.ok).toBe(true);
    const keys: string[] = JSON.parse(py.stdout.trim());
    const allowed = Object.keys(buildChildEnv(resolveLocalExecConfig({ rootDir: root }), "/w"));
    // python itself may add LC_CTYPE; everything else must come from the allowlist
    expect(keys.filter((k) => !allowed.includes(k) && k !== "LC_CTYPE")).toEqual([]);
    const node: any = await tool.execute({ language: "node", code: "console.log(Object.keys(process.env).includes('JWT_SECRET'), process.env.HOME === process.cwd())" }, ctx());
    expect(node.stdout.trim()).toBe("false true");
  });

  it("timeout kills the whole process group (background children too)", async () => {
    const pidFile = join(root, `bg-${Date.now()}.pid`);
    const t0 = Date.now();
    const r: any = await tool.execute({ language: "bash", code: `sleep 60 & echo $! > ${pidFile}; sleep 60`, timeoutSec: 1 }, ctx());
    expect(Date.now() - t0).toBeLessThan(8000);
    expect(r.ok).toBe(false);
    expect(r.errorKind).toBe("timeout");
    expect(r.note).toMatch(/逾時/);
    const pid = Number(readFileSync(pidFile, "utf8"));
    await new Promise((res) => setTimeout(res, 300));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  it("caps output; non-zero exit is reported; abort signal stops the run", async () => {
    const r: any = await tool.execute({ language: "python", code: "import sys\nprint('x' * 3_000_000)\nsys.stderr.write('warn\\n')\nsys.exit(3)" }, ctx());
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(3);
    expect(r.truncated).toBe(true);
    expect(r.stdout.length).toBeLessThan(CODE_OUTPUT_CAP + 200);
    expect(r.stderr.trim()).toBe("warn");
    expect(r.notes.join(" ")).toMatch(/截斷|捨棄/);

    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("stopped")), 300);
    const a: any = await tool.execute({ language: "bash", code: "sleep 30" }, ctx({ signal: ac.signal }));
    expect(a.errorKind).toBe("aborted");
  });

  it("memory limit kills the process group", async () => {
    const small = createLocalExecTool({ rootDir: root, memoryMb: 100 });
    const r: any = await small.execute({ language: "python", code: "import time\nb = b'x' * (400 * 1024 * 1024)\ntime.sleep(10)\nprint('survived')", timeoutSec: 20 }, ctx());
    expect(r.ok).toBe(false);
    expect(r.errorKind).toBe("memory");
    expect(r.stdout).not.toContain("survived");
  });

  it("copies project files in and saves new / changed files back (unchanged mounts are not re-saved)", async () => {
    const store = new MemStore();
    store.put("data/in.csv", "a,b\n1,2\n");
    store.put("data/keep.txt", "same");
    const r: any = await tool.execute(
      {
        language: "python",
        code: "import pathlib, csv\nrows = list(csv.reader(open('data/in.csv')))\npathlib.Path('out').mkdir()\npathlib.Path('out/sum.txt').write_text(str(sum(int(x) for x in rows[1])))\npathlib.Path('.cache').mkdir()\npathlib.Path('.cache/junk').write_text('x')\nprint(pathlib.Path('data/keep.txt').read_text())",
        files: ["data/"],
      },
      ctx({ projectId: "p1", storage: store as any }),
    );
    expect(r.ok).toBe(true);
    expect(r.stdout.trim()).toBe("same");
    expect(store.writes).toEqual(["out/sum.txt"]);
    expect(new TextDecoder().decode(store.files.get("out/sum.txt")!.data)).toBe("3");
    expect(r.savedFiles.map((f: any) => f.path)).toEqual(["out/sum.txt"]);
    // the per-run workdir is gone afterwards
    expect(existsSync(join(root, "runs")) ? (await import("node:fs")).readdirSync(join(root, "runs")) : []).toEqual([]);
  });

  it("pip / npm locations are per instance and outside the run directory", () => {
    const cfg = resolveLocalExecConfig({ rootDir: root });
    const env = buildChildEnv(cfg, "/w/run-1");
    expect(env.HOME).toBe("/w/run-1");
    expect(env.PYTHONUSERBASE.startsWith(root)).toBe(true);
    expect(env.PIP_USER).toBe("1");
    expect(env.PATH.split(":")[0]).toBe(join(root, "python-user", "bin"));
  });
});
