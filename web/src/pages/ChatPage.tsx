import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Download, FolderOpen, Loader2, Play, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import {
  PERMISSION_MODES, PERMISSION_MODE_LABELS,
  type AgentEvent, type ApprovalDecision, type Part, type PendingApprovalDTO, type PermissionMode, type StoredMessageDTO,
} from "@edgemind/shared";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Composer } from "@/components/chat/Composer";
import { AssistantTurn, UserMessage, type LiveState } from "@/components/chat/Messages";
import { onClientToolDone, runClientTool, type ClientToolOutcome } from "@/lib/clientTools";
import { api, ApiError } from "@/lib/api";
import { download, postChat, streamRun, StreamIdleError } from "@/lib/stream";
import { latestLeaf, pathTo, toTurns } from "@/lib/tree";
import { modelLabel, useWorkspace } from "@/lib/workspace";
import { makeAttach } from "@/lib/attach";
import { getLocale, localeHeaders, t, translateText } from "@/i18n";
import { storedText } from "../i18n/stored";

interface ConvMeta {
  id: string;
  title: string | null;
  projectId: string | null;
  modelId: string | null;
  permissionMode: PermissionMode | null;
}

interface MessagesResponse {
  conversation: ConvMeta & { activeLeafId: string | null };
  messages: StoredMessageDTO[];
  activeRun: ActiveRunDTO | null;
}

interface ActiveRunDTO {
  id: string;
  status: string;
  mode: "stream" | "background";
  approvals: PendingApprovalDTO[];
  lastSeq: number;
  /** No segment is executing it and only a `continue` from this page will move it on (paused between segments / stale). */
  resumable?: boolean;
}

type Effort = "" | "low" | "medium" | "high";

/** Step-log polling interval (background mode shows the step's live text at this pace). */
const POLL_MS = 1000;

const emptyLive = (runId: string | null, mode: LiveState["mode"]): LiveState => ({
  runId, mode, text: "", reasoning: "", reasoningOpen: false, calls: [], results: {}, approvals: [], status: "running",
});

export function ChatPage() {
  const { id: routeId } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const ws = useWorkspace();

  const [convId, setConvId] = useState<string | null>(routeId ?? null);
  const [meta, setMeta] = useState<ConvMeta | null>(null);
  const [tree, setTree] = useState<Record<string, StoredMessageDTO>>({});
  const [leafId, setLeafId] = useState<string | null>(null);
  const [live, setLive] = useState<LiveState | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [pausedRun, setPausedRun] = useState<string | null>(null);
  const [background, setBackground] = useState(() => localStorage.getItem("em:background") === "1");
  const [effort, setEffort] = useState<Effort>("");
  const [draftModel, setDraftModel] = useState<string | null>(null);
  const [draftMode, setDraftMode] = useState<PermissionMode | null>(null);

  const ownNav = useRef<string | null>(null);
  /**
   * The conversation this page shows right now (null = a new chat), updated synchronously on every route change and
   * when a new chat gets its id. Async results (messages, titles) for any other conversation are dropped, so a slow
   * response for the previous conversation can never repaint a new chat with it (and with its projectId).
   */
  const shownConv = useRef<string | null>(routeId ?? null);
  const pollRef = useRef<{ runId: string; stop: boolean } | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  /**
   * Automatic 繼續執行 after a stream dropped without its terminal event (platform time limit, flaky network): the run is
   * continued from this page up to `left` times before the button is shown. Reset on every new turn.
   */
  const autoResume = useRef<{ runId: string; left: number } | null>(null);
  const runChatRef = useRef<(body: Record<string, unknown>) => void>(() => {});
  /** Continue `runId` automatically if this page still has retries for it; false → show 繼續執行. */
  const tryAutoResume = (runId: string): boolean => {
    const a = autoResume.current;
    if (!a || a.runId !== runId || a.left <= 0) return false;
    a.left--;
    // Small backoff: never hammer the API right after a platform cut.
    setTimeout(() => runChatRef.current({ runId, action: "continue" }), (3 - a.left) * 800);
    return true;
  };

  const projectId = meta?.projectId ?? search.get("project");
  const project = ws.projects.find((p) => p.id === projectId) ?? null;
  const treeMap = useMemo(() => new Map(Object.entries(tree)), [tree]);
  const path = useMemo(() => pathTo(treeMap, leafId), [treeMap, leafId]);
  const turns = useMemo(() => toTurns(path), [path]);

  // effective model / permission mode
  // Only ids that are in the current model list: a saved choice (conversation, project or global default) can point at a
  // model that was removed or disabled since; sending it would refuse the turn, and the picker could not show it anyway.
  const effectiveModelId =
    [draftModel, meta?.modelId, project?.defaultModelId, ws.agentSettings?.defaultModelId].find((id) => !!id && ws.models.some((m) => m.id === id)) ??
    ws.models[0]?.id ?? null;
  const model = ws.models.find((m) => m.id === effectiveModelId);
  const convMode = meta ? meta.permissionMode : draftMode;

  const addMessage = useCallback((m: StoredMessageDTO) => {
    setTree((t) => ({ ...t, [m.id]: m }));
    setLeafId(m.id);
  }, []);

  // ---------------- loading ----------------

  const stopPolling = () => {
    if (pollRef.current) pollRef.current.stop = true;
    pollRef.current = null;
  };

  const load = useCallback(async (id: string) => {
    setLoading(true);
    try {
      const r = await api<MessagesResponse>(`/conversations/${id}/messages`);
      if (shownConv.current !== id) return; // the user moved on (e.g. 新對話) while this was loading
      setMeta({ id: r.conversation.id, title: r.conversation.title, projectId: r.conversation.projectId, modelId: r.conversation.modelId, permissionMode: r.conversation.permissionMode });
      setTree(Object.fromEntries(r.messages.map((m) => [m.id, m])));
      setLeafId(r.conversation.activeLeafId);
      setPausedRun(null);
      stopPolling();
      setBusy(false);
      const ar = r.activeRun;
      if (!ar) {
        setLive(null);
      } else if (ar.status === "waiting_approval") {
        // approvals / questions show their cards; browser-side items (code_run python) are started by the effect below
        setLive({ ...emptyLive(ar.id, ar.mode), approvals: ar.approvals, status: ar.status });
      } else if (ar.resumable || (ar.status === "paused" && ar.mode !== "background")) {
        // nothing is executing it: continue automatically after a dropped stream, else offer 繼續執行
        setLive(null);
        if (!tryAutoResume(ar.id)) setPausedRun(ar.id);
      } else {
        // pending / running / stopping, or a background run between invocations: follow its step log
        setLive(emptyLive(ar.id, ar.mode));
        startRunStream(ar.id, ar.lastSeq);
      }
    } catch (e) {
      if (shownConv.current !== id) return;
      if (e instanceof ApiError && e.status === 404) {
        toast.error(t("chat.conversationNotFound"));
        navigate("/");
      } else toast.error((e as Error).message);
    } finally {
      if (shownConv.current === id) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Layout effect: the reset lands before the browser paints the new route, so the composer, the model / permission
  // pickers and the project link never act on the previous conversation after 新對話 or a sidebar click.
  useLayoutEffect(() => {
    if (routeId && ownNav.current === routeId) {
      ownNav.current = null;
      return;
    }
    shownConv.current = routeId ?? null;
    stopPolling();
    setConvId(routeId ?? null);
    setDraftModel(null);
    setDraftMode(null);
    // never keep showing the previous conversation (its messages, title, project) while the next one loads
    setMeta(null);
    setTree({});
    setLeafId(null);
    setLive(null);
    setBusy(false);
    setPausedRun(null);
    setLoading(false);
    if (routeId) load(routeId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeId]);

  useEffect(() => () => stopPolling(), []);

  // Moved into / out of a project from the sidebar or the project page: follow it (breadcrumb, project defaults).
  useEffect(() => {
    if (!meta) return;
    const c = ws.conversations.find((x) => x.id === meta.id);
    if (c && c.projectId !== meta.projectId) setMeta((m) => (m && m.id === c.id ? { ...m, projectId: c.projectId } : m));
  }, [ws.conversations, meta]);

  // A new chat inside a project: its earlier conversations, newest first, to continue one instead.
  const projectConvs = useMemo(
    () => (project && !convId ? ws.conversations.filter((c) => c.projectId === project.id).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 5) : []),
    [project, convId, ws.conversations],
  );

  // auto-scroll while streaming (unless the user scrolled up)
  useEffect(() => {
    if (stickToBottom.current) bottomRef.current?.scrollIntoView({ block: "end" });
  }, [tree, live]);

  // ---------------- run lifecycle ----------------

  const finishRun = useCallback(async (id: string | null, status: string, wasNew: boolean) => {
    setBusy(false);
    if (status !== "waiting_approval") setLive((l) => (l && l.error ? { ...l, runId: null } : null));
    await ws.refreshConversations().catch(() => {});
    if (wasNew && id && status === "completed") {
      api(`/conversations/${id}/auto-title`, { method: "POST" })
        .then(() => ws.refreshConversations())
        .then(() => api<{ title: string }>(`/conversations/${id}`))
        .then((c) => setMeta((m) => (m && m.id === id ? { ...m, title: c.title } : m)))
        .catch(() => {});
    }
  }, [ws]);

  type StreamFlags = { cont: boolean; status: string; approvals: number };
  function handleEvent(e: AgentEvent, ctx: { pendingUser?: StoredMessageDTO; wasNew: boolean; flags: StreamFlags }) {
    switch (e.type) {
      case "run": {
        setLive((l) => ({ ...(l ?? emptyLive(e.runId, "stream")), runId: e.runId }));
        if (!convId) {
          setConvId(e.conversationId);
          shownConv.current = e.conversationId;
          ownNav.current = e.conversationId;
          navigate(`/c/${e.conversationId}`, { replace: true });
          setMeta({ id: e.conversationId, title: null, projectId: projectId ?? null, modelId: null, permissionMode: draftMode });
        }
        const pu = ctx.pendingUser;
        if (pu && e.userMessageId) {
          setTree((t) => {
            const n = { ...t };
            delete n[pu.id];
            n[e.userMessageId!] = { ...pu, id: e.userMessageId! };
            return n;
          });
          setLeafId(e.userMessageId);
          ctx.pendingUser = undefined;
        }
        break;
      }
      case "text-delta":
        setLive((l) => l && { ...l, text: l.text + e.text, reasoningOpen: false });
        break;
      case "reasoning-delta":
        setLive((l) => l && { ...l, reasoning: l.reasoning + e.text, reasoningOpen: true });
        break;
      case "reasoning-end":
        setLive((l) => l && { ...l, reasoningOpen: false });
        break;
      case "tool-call-start":
        setLive((l) => l && { ...l, calls: [...l.calls, { id: e.id, name: e.name, argsText: "" }] });
        break;
      case "tool-call-delta":
        setLive((l) => l && { ...l, calls: l.calls.map((c) => (c.id === e.id ? { ...c, argsText: c.argsText + e.argsDelta } : c)) });
        break;
      case "tool-call-end":
        setLive((l) => l && { ...l, calls: l.calls.map((c) => (c.id === e.id ? { ...c, args: e.args, ended: true } : c)) });
        break;
      case "message":
        addMessage(e.message);
        setLive((l) => l && { ...l, text: "", reasoning: "", reasoningOpen: false, calls: [] });
        break;
      case "tool-result":
        setLive((l) => l && { ...l, results: { ...l.results, [e.callId]: { result: e.result, isError: e.isError } } });
        break;
      case "approval-required":
        ctx.flags.approvals += e.approvals.length;
        setLive((l) => l && { ...l, approvals: [...l.approvals.filter((a) => !e.approvals.some((b) => b.id === a.id)), ...e.approvals] });
        break;
      case "continue":
        ctx.flags.cont = true;
        if (e.mode === "background") {
          // The step goes on in background mode: keep what was streamed until the background step's live text catches up.
          setLive((l) => l && { ...l, held: !!(l.text || l.reasoning), reasoningOpen: false, attempt: 0 });
          break;
        }
        // The next segment re-streams an interrupted step from its start: drop the partial text so it isn't doubled.
        setLive((l) => l && {
          ...l,
          text: "",
          reasoning: "",
          reasoningOpen: false,
          held: false,
          attempt: e.reason === "deadline" ? e.attempt ?? 0 : 0,
          calls: l.calls.filter((c) => c.ended && l.results[c.id]),
        });
        break;
      case "done":
        ctx.flags.status = e.status;
        setLive((l) => l && { ...l, status: e.status });
        break;
      case "error":
        setLive((l) => l && { ...l, error: e.error.message });
        break;
    }
  }

  /**
   * A stream ended without its terminal event (platform time limit, idle watchdog, proxy): never guess and never wipe
   * what was already shown. Re-read the run and follow it from there; the step log is the source of truth.
   */
  async function recoverRun(conv: string | null, runId: string | null) {
    setBusy(false);
    if (runId) {
      try {
        const r = await api<{ status: string; mode: string; resumable?: boolean }>(`/runs/${runId}`);
        if (!["completed", "failed", "stopped"].includes(r.status)) {
          if (r.status === "waiting_approval") {
            setLive((l) => ({ ...(l ?? emptyLive(runId, r.mode === "background" ? "background" : "stream")), runId, status: r.status }));
            return;
          }
          if (r.status === "paused" && r.mode !== "background") {
            if (autoResume.current?.runId !== runId) autoResume.current = { runId, left: 3 };
            if (!tryAutoResume(runId)) setPausedRun(runId);
            return;
          }
          // Still running (or a background run between invocations): keep the streamed text and follow the step log.
          setLive((l) => l ?? emptyLive(runId, r.mode === "background" ? "background" : "stream"));
          startRunStream(runId, 0);
          return;
        }
      } catch {
        /* fall back to a full reload below */
      }
    }
    if (conv) await load(conv);
    else setLive(null);
  }

  /** POST /api/chat, following `continue` segments until the run ends or waits for approval. */
  const runChat = useCallback(async (body: Record<string, unknown>, opts: { pendingUser?: StoredMessageDTO; wasNew?: boolean } = {}) => {
    setBusy(true);
    setPausedRun(null);
    setLive((l) => (l && l.approvals.length ? { ...l, error: undefined } : emptyLive(null, body.mode === "background" ? "background" : "stream")));
    const ctx = { pendingUser: opts.pendingUser, wasNew: !!opts.wasNew, flags: { cont: false, status: "", approvals: 0 } as StreamFlags };
    let currentConv = convId;
    let lastRunId: string | null = typeof body.runId === "string" ? body.runId : null;
    if (body.action !== "continue") autoResume.current = null; // a new turn starts with fresh retries
    try {
      let next: Record<string, unknown> | null = body;
      while (next) {
        ctx.flags = { cont: false, status: "", approvals: 0 };
        let runId: string | null = null;
        const res = await postChat(next, (e) => {
          if (e.type === "run") {
            runId = e.runId;
            lastRunId = e.runId;
            currentConv = e.conversationId;
          }
          handleEvent(e, ctx);
        });
        if (res.kind === "accepted") {
          const b = res.body;
          currentConv = b.conversationId;
          handleEvent({ type: "run", runId: b.runId, conversationId: b.conversationId, userMessageId: b.userMessageId ?? null, status: "pending" }, ctx);
          setLive((l) => ({ ...(l ?? emptyLive(b.runId, "background")), runId: b.runId, mode: "background" }));
          startRunStream(b.runId, 0, ctx.wasNew);
          return;
        }
        next = ctx.flags.cont && runId ? { runId, action: "continue" } : null;
      }
      const status = ctx.flags.status;
      if (!status || (status === "waiting_approval" && !ctx.flags.approvals)) {
        // The stream ended without its terminal `done` (connection cut, platform time limit, proxy…) or without the
        // items it waits on. Never assume "completed": the run may be waiting for this tab (e.g. code_run python), paused,
        // or still running. Re-read the real state from the server.
        setBusy(false);
        if (currentConv) {
          toast.message(t("chat.connectionLostReloadedTheRun"));
          await load(currentConv);
        } else setLive(null);
        await ws.refreshConversations().catch(() => {});
        return;
      }
      await finishRun(currentConv, status, ctx.wasNew);
    } catch (e) {
      setBusy(false);
      if (ctx.pendingUser) setTree((t) => { const n = { ...t }; delete n[ctx.pendingUser!.id]; return n; });
      if (e instanceof StreamIdleError) {
        toast.message(t("chat.connectionStalledSwitchedToThe"));
        await recoverRun(currentConv, lastRunId);
        return;
      }
      toast.error((e as Error).message);
      setLive(null);
      if (currentConv) load(currentConv);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convId, projectId, draftMode, finishRun, load]);
  runChatRef.current = runChat;

  /** Background mode / reload: poll the run's step log. */
  function startPolling(runId: string, after: number, wasNew = false) {
    stopPolling();
    const token = { runId, stop: false };
    pollRef.current = token;
    setBusy(true);
    let seq = after;
    let conv: string | null = null;
    const tick = async () => {
      if (token.stop) return;
      try {
        const r = await api<{
          status: string; mode?: string; stale?: boolean; resumable?: boolean;
          steps: { seq: number; kind: string; payload: any }[]; nextAfter: number;
          /** live text of the background step being generated (null between steps) */
          partial?: { text: string; reasoning: string } | null;
        }>(`/runs/${runId}/events?after=${seq}`);
        if (token.stop) return;
        let needApprovals = false;
        for (const s of r.steps) {
          if (s.kind === "message") {
            addMessage(s.payload.message);
            conv = s.payload.message.conversationId ?? conv;
            setLive((l) => l && { ...l, text: "", reasoning: "", reasoningOpen: false, held: false, attempt: 0, calls: [] });
          } else if (s.kind === "tool_result") {
            setLive((l) => l && { ...l, results: { ...l.results, [s.payload.callId]: { result: s.payload.result, isError: s.payload.isError } } });
          } else if (s.kind === "approval") needApprovals = true;
          else if (s.kind === "error") setLive((l) => l && { ...l, error: translateText(s.payload?.error?.message ?? s.payload?.message) ?? t("chat.runFailed") });
        }
        seq = r.nextAfter;
        const p = r.partial;
        if (p && (p.text || p.reasoning)) {
          setLive((l) => {
            if (!l) return l;
            // still behind the text streamed before the switch to background mode: keep showing that
            if (l.held && p.text.length + p.reasoning.length < l.text.length + l.reasoning.length) return l;
            return { ...l, text: p.text, reasoning: p.reasoning, reasoningOpen: !p.text && !!p.reasoning, held: false };
          });
        }
        if (needApprovals || r.status === "waiting_approval") {
          const run = await api<{ approvals: PendingApprovalDTO[] }>(`/runs/${runId}`);
          setLive((l) => l && { ...l, approvals: run.approvals });
        }
        if (["completed", "failed", "stopped"].includes(r.status)) {
          token.stop = true;
          pollRef.current = null;
          await finishRun(conv ?? convIdRef.current, r.status, wasNew);
          return;
        }
        if (r.status === "waiting_approval") {
          setBusy(false);
          setLive((l) => l && { ...l, status: r.status });
          token.stop = true;
          pollRef.current = null;
          return;
        }
        if (r.resumable) {
          // paused between segments (stream mode) or abandoned by a segment that died: continue it automatically
          // after a dropped stream (limited retries), otherwise only 繼續執行 moves it on
          token.stop = true;
          pollRef.current = null;
          setBusy(false);
          setLive((l) => (l && l.error ? { ...l, runId: null } : l));
          if (!tryAutoResume(runId)) setPausedRun(runId);
          return;
        }
        if (r.status === "stopping" && r.stale) {
          // the segment that should finish the stop is gone: let the server close it
          await api(`/runs/${runId}/stop`, { method: "POST" }).catch(() => {});
        }
      } catch {
        /* transient: retry */
      }
      setTimeout(tick, POLL_MS);
    };
    tick();
  }

  /**
   * Watch a run through GET /runs/:id/stream (a 45 s SSE tap that only reads its step log). Generation runs in the
   * background, so a platform's streaming cap can never cut an answer; the tap reconnects with the last seq it saw.
   */
  function startRunStream(runId: string, after = 0, wasNew = false) {
    stopPolling();
    const token = { runId, stop: false };
    pollRef.current = token;
    setBusy(true);
    let seq = after;
    let failures = 0;
    let conv: string | null = null;
    const ctx = { pendingUser: undefined, wasNew, flags: { cont: false, status: "", approvals: 0 } as StreamFlags };
    const loop = async (): Promise<void> => {
      while (!token.stop) {
        ctx.flags = { cont: false, status: "", approvals: 0 };
        try {
          await streamRun(runId, seq, {
            onEvent: (e) => {
              if (e.type === "run") {
                conv = e.conversationId;
              } else if (e.type === "live") {
                // the tap re-reads the generator's text: replace, never append
                setLive((l) => l && { ...l, text: e.text, reasoning: e.reasoning, reasoningOpen: !e.text && !!e.reasoning, held: false });
                return;
              } else if (e.type === "done") {
                ctx.flags.status = e.status;
              }
              handleEvent(e, ctx);
            },
            onId: (n) => {
              seq = n;
            },
          });
          failures = 0;
        } catch (e) {
          if (token.stop) return;
          if (e instanceof ApiError && e.status === 404) {
            // older server without the tap: fall back to polling
            startPolling(runId, seq, wasNew);
            return;
          }
          if (++failures >= 3) {
            startPolling(runId, seq, wasNew);
            return;
          }
        }
        if (token.stop) return;
        if (ctx.flags.status === "waiting_approval") {
          setBusy(false);
          return;
        }
        if (ctx.flags.status === "paused") {
          token.stop = true;
          pollRef.current = null;
          await recoverRun(conv ?? convIdRef.current, runId);
          return;
        }
        if (ctx.flags.status) {
          token.stop = true;
          pollRef.current = null;
          await finishRun(conv ?? convIdRef.current, ctx.flags.status, wasNew);
          return;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    };
    loop();
  }

  const convIdRef = useRef(convId);
  convIdRef.current = convId;

  // ---------------- actions ----------------

  function send(parts: Part[]) {
    const wasNew = !convId;
    const pendingUser: StoredMessageDTO = { id: `pending-${Date.now()}`, parentId: leafId, role: "user", parts, runId: null, createdAt: new Date().toISOString() };
    addMessage(pendingUser);
    stickToBottom.current = true;
    runChat(
      {
        content: parts,
        ...(convId ? { conversationId: convId } : { projectId: projectId ?? undefined, permissionMode: draftMode ?? undefined }),
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        ...(background ? { mode: "background" } : {}),
        ...(effort ? { options: { reasoning: { effort } } } : {}),
      },
      { pendingUser, wasNew },
    );
  }

  function regenerate(userMsg: StoredMessageDTO) {
    setLeafId(userMsg.id);
    runChat({
      conversationId: convId, regenerate: userMsg.id,
      ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
      ...(background ? { mode: "background" } : {}),
      ...(effort ? { options: { reasoning: { effort } } } : {}),
    });
  }

  function edit(userMsg: StoredMessageDTO, text: string) {
    const parts: Part[] = [{ type: "text", text }, ...userMsg.parts.filter((p) => p.type !== "text")];
    const pendingUser: StoredMessageDTO = { id: `pending-${Date.now()}`, parentId: userMsg.parentId, role: "user", parts, runId: null, createdAt: new Date().toISOString() };
    addMessage(pendingUser);
    runChat({
      conversationId: convId, content: parts, parentId: userMsg.parentId,
      ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
      ...(background ? { mode: "background" } : {}),
    }, { pendingUser });
  }

  async function switchBranch(siblingId: string) {
    if (!convId) return;
    const leaf = latestLeaf(treeMap, siblingId);
    setLeafId(leaf);
    await api(`/conversations/${convId}/active-leaf`, { method: "PUT", body: { leafId: leaf } }).catch((e) => toast.error(e.message));
  }

  async function stop() {
    const runId = live?.runId;
    if (!runId) return;
    try {
      const r = await api<{ status: string }>(`/runs/${runId}/stop`, { method: "POST" });
      if (r.status === "stopped" && !pollRef.current) {
        setBusy(false);
        setLive(null);
        if (convId) load(convId);
      }
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  // Client-side tools (code_run python): execute pending items in this tab, then continue the run.
  const startClientTool = useCallback((runId: string, a: PendingApprovalDTO, force = false) => {
    runClientTool(runId, a, { force }).catch((e) => toast.error((e as Error).message));
  }, []);
  useEffect(() => {
    const runId = live?.runId;
    if (!runId) return;
    for (const a of live.approvals) if (a.kind === "client") startClientTool(runId, a); // no-op when already started here
  }, [live?.runId, live?.approvals, startClientTool]);

  // Completions are broadcast (the tool may have been started by an earlier mount of this page, or before a resync).
  const liveRef = useRef(live);
  liveRef.current = live;
  const onClientDone = useRef<(runId: string, toolCallId: string, r: ClientToolOutcome) => void>(() => {});
  onClientDone.current = (runId, toolCallId, r) => {
    if (liveRef.current?.runId !== runId) return; // another conversation is open; it is resumable from its own page
    setLive((l) => l && { ...l, approvals: l.approvals.filter((x) => x.toolCallId !== toolCallId) });
    if (r.resume) runChat({ runId, action: "continue" });
    else if (r.status === "paused") startRunStream(runId, 0);
  };
  useEffect(() => onClientToolDone((runId, id, r) => onClientDone.current(runId, id, r)), []);

  async function decide(a: PendingApprovalDTO, decision: ApprovalDecision, answer?: string) {
    const runId = live?.runId;
    if (!runId) return;
    try {
      const r = answer !== undefined
        ? await api<{ status: string; remaining: PendingApprovalDTO[]; resume: boolean }>(`/runs/${runId}/answers`, { method: "POST", body: { toolCallId: a.toolCallId, answer } })
        : await api<{ status: string; remaining: PendingApprovalDTO[]; resume: boolean }>(`/runs/${runId}/approvals`, { method: "POST", body: { toolCallId: a.toolCallId, decision } });
      setLive((l) => l && { ...l, approvals: r.remaining });
      if (r.resume) runChat({ runId, action: "continue" });
      else if (r.status === "paused" || r.status === "pending" || r.status === "running") startRunStream(runId, 0);
    } catch (e) {
      toast.error((e as Error).message);
      if (convId) load(convId);
    }
  }

  async function changeModel(id: string) {
    setDraftModel(id);
    if (convId) await ws.patchConversation(convId, { modelId: id }).catch((e) => toast.error(e.message));
  }

  async function changeMode(v: string) {
    const mode = (v || null) as PermissionMode | null;
    if (!convId) return setDraftMode(mode);
    try {
      await api("/permissions/mode", { method: "PUT", body: { scope: "conversation", scopeId: convId, mode } });
      setMeta((m) => (m ? { ...m, permissionMode: mode } : m));
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function compactNow() {

    if (!convId) return;

    try {

      const r = await api<{ compacted: boolean; summarizedMessages?: number }>(`/conversations/${convId}/compact`, { method: "POST" });

      if (r.compacted) toast.success(t("chat.summarizedEarlierMessagesOnlyThe", { summarizedMessages: r.summarizedMessages }));

      else toast.message(t("chat.theConversationIsStillShort"));

    } catch (e) {

      toast.error((e as Error).message);

    }

  }


  async function exportAs(format: "md" | "json") {
    if (!convId) return;
    const res = await fetch(`/api/conversations/${convId}/export?format=${format}`, { credentials: "same-origin", headers: localeHeaders() });
    if (!res.ok) return toast.error(t("chat.exportFailed"));
    download(`${(meta?.title ?? t("chat.conversation")).replace(/[\\/:*?"<>|]/g, "_")}.${format}`, await res.blob());
  }

  const attach = useMemo(() => makeAttach(() => ({ conversationId: convIdRef.current, projectId: projectId ?? null })), [projectId]);

  // ---------------- render ----------------

  const groups = useMemo(() => {
    const g = new Map<string, typeof ws.models>();
    for (const m of ws.models) (g.get(m.providerName) ?? g.set(m.providerName, []).get(m.providerName)!).push(m);
    return [...g];
  }, [ws.models]);

  const showFullWarning = (convMode ?? project?.permissionMode) === "full";
  const caps = ws.agentSettings?.fullModeCaps;

  return (
    <div className="flex h-full flex-col">
      <header className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
        <div className="mr-auto flex min-w-0 items-center gap-2">
          {project && (
            <Link to={`/p/${project.id}`} className="flex shrink-0 items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
              <FolderOpen className="h-4 w-4" />{project.name} /
            </Link>
          )}
          <h1 className="truncate text-sm font-medium">{storedText(meta?.title) ?? t("common.newChat")}</h1>
        </div>
        <NativeSelect className="h-8 w-auto max-w-56 text-xs" value={effectiveModelId ?? ""} onChange={(e) => changeModel(e.target.value)} aria-label={t("common.model")}>
          {!ws.models.length && <option value="">{t("chat.noModelsSetUp")}</option>}
          {groups.map(([provider, ms]) => (
            <optgroup key={provider} label={provider}>
              {ms.map((m) => <option key={m.id} value={m.id}>{modelLabel(m)}</option>)}
            </optgroup>
          ))}
        </NativeSelect>
        {model?.capabilities?.reasoning && (
          <NativeSelect className="h-8 w-auto text-xs" value={effort} onChange={(e) => setEffort(e.target.value as Effort)} aria-label={t("chat.reasoningEffort")}>
            <option value="">{t("chat.reasoningDefault")}</option>
            <option value="low">{t("chat.reasoningLow")}</option>
            <option value="medium">{t("chat.reasoningMedium")}</option>
            <option value="high">{t("chat.reasoningHigh")}</option>
          </NativeSelect>
        )}
        <NativeSelect className="h-8 w-auto text-xs" value={convMode ?? ""} onChange={(e) => changeMode(e.target.value)} aria-label={t("common.permissionMode")}>
          <option value="">{t("chat.permissionsInherit")}{project?.permissionMode ? t("chat.project", { v: translateText(PERMISSION_MODE_LABELS[project.permissionMode]) }) : ""}</option>
          {PERMISSION_MODES.map((m) => <option key={m} value={m}>{t("chat.permissions", { v: translateText(PERMISSION_MODE_LABELS[m]) })}</option>)}
        </NativeSelect>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground" title={t("chat.runInBackgroundGoodFor")}>
          <Switch checked={background} onCheckedChange={(v) => { setBackground(v); localStorage.setItem("em:background", v ? "1" : "0"); }} />
          {t("chat.background")}
        </label>
        {convId && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className="h-8 w-8" title={t("chat.export")} aria-label={t("chat.export")}><Download /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => exportAs("md")}>{t("chat.exportMarkdown")}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => exportAs("json")}>{t("chat.exportJson")}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => compactNow()}>{t("chat.compactEarlierConversationSummary")}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </header>
      {showFullWarning && (
        <div className="flex items-center gap-2 border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-xs text-red-700 dark:text-red-400">
          <ShieldAlert className="h-4 w-4" />
          {t("chat.fullPermissionsEveryToolIncluding")}
          {caps && t("chat.limitsAdjustableInSettings", { v: caps.maxSteps ? t("chat.steps", { maxSteps: caps.maxSteps }) : t("chat.unlimitedSteps"), v2: caps.maxTokens ? `${caps.maxTokens.toLocaleString(getLocale())} tokens` : t("chat.unlimitedTokens"), v3: caps.maxCostUsd ? `${t("common.listSeparator")}US$${caps.maxCostUsd}` : "" })}
        </div>
      )}

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto"
        onScroll={(e) => { const el = e.currentTarget; stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
        <div className="mx-auto max-w-3xl space-y-6 px-4 py-6">
          {loading && <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>}
          {!loading && !turns.length && !busy && (
            <div className="py-16 text-center">
              <h2 className="text-2xl font-semibold">{project ? project.name : t("chat.whatWouldYouLikeTo")}</h2>
              <p className="mt-2 text-sm text-muted-foreground">
                {ws.models.length ? (project ? t("chat.startANewConversationIn") : t("chat.typeAMessageToStart")) : <>{t("chat.noLanguageModelIsSet")}<Link to="/settings" className="text-primary underline">{t("common.settings")}</Link>{t("chat.toAddAProviderAnd")}</>}
              </p>
              {projectConvs.length > 0 && (
                <div className="mx-auto mt-6 max-w-md text-left" data-testid="project-recent">
                  <div className="mb-1 px-1 text-xs font-medium text-muted-foreground">{t("chat.orContinueOneOfThis")}</div>
                  <div className="divide-y rounded-lg border">
                    {projectConvs.map((c) => (
                      <Link key={c.id} to={`/c/${c.id}`} className="flex items-center gap-2 px-3 py-2 text-sm hover:bg-accent">
                        <span className="truncate">{storedText(c.title) || t("common.untitledConversation")}</span>
                        <span className="ml-auto shrink-0 text-xs text-muted-foreground">{new Date(c.updatedAt).toLocaleDateString(getLocale())}</span>
                      </Link>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
          {turns.map((t, i) => (
            <div key={t.user?.id ?? `t${i}`} className="space-y-3">
              {t.user && <UserMessage tree={treeMap} msg={t.user} busy={busy} onEdit={(txt) => edit(t.user!, txt)} onSwitch={switchBranch} />}
              <AssistantTurn
                tree={treeMap} turn={t} live={live} isLast={i === turns.length - 1} busy={busy} tools={ws.tools}
                runActive={busy || !!live?.runId} runPaused={!!pausedRun}
                onRegenerate={() => t.user && regenerate(t.user)} onSwitch={switchBranch}
                onDecide={(a, d) => decide(a, d)} onAnswer={(a, ans) => decide(a, "allow_once", ans)}
                onStartClient={(a, force) => live?.runId && startClientTool(live.runId, a, force)}
              />
            </div>
          ))}
          {pausedRun && !busy && (
            <div className="flex items-center justify-center gap-3 rounded-lg border p-3 text-sm" data-testid="paused-run">
              {t("chat.thisTaskIsntFinishedPaused")}
              <Button size="sm" onClick={() => runChat({ runId: pausedRun, action: "continue" })}><Play /> {t("chat.continue")}</Button>
            </div>
          )}
          {live?.mode === "background" && busy && (
            <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> {t("chat.runningInTheBackgroundYou")}</div>
          )}
          <div ref={bottomRef} />
        </div>
      </div>

      <div className="mx-auto w-full max-w-3xl px-4 pb-4">
        <Composer
          key={convId ?? "new"}
          autoFocus
          disabled={!ws.models.length || (!!live?.approvals.length && !busy)}
          running={busy && !!live?.runId}
          onSend={send}
          onStop={stop}
          attach={attach}
          placeholder={live?.approvals.length ? t("chat.handleTheApprovalRequestAbove") : undefined}
        />
      </div>
    </div>
  );
}
