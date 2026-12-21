import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Bot, Check, ExternalLink, Inbox, ListTodo, Loader2, MessagesSquare, Pencil, Plus, RefreshCw, RotateCcw, Send, Square, Trash2, X, LayoutDashboard } from "lucide-react";
import { toast } from "sonner";
import {
  AGENT_TASK_TERMINAL, GROUP_MODE_LABELS, PERMISSION_MODES, PERMISSION_MODE_LABELS,
  type AgentDTO, type AgentTaskDTO, type ConsoleOverviewDTO, type GroupChatDTO, type GroupMode, type GroupStateDTO, type InboxItemDTO,
} from "@edgemind/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Markdown } from "@/components/chat/Parts";
import { api } from "@/lib/api";
import { modelLabel, useWorkspace } from "@/lib/workspace";
import { getLocale, t, translateText } from "@/i18n";

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(getLocale(), { hour12: false }) : "—");
const TASK_STATUS: Record<string, { label: string; variant: "default" | "secondary" | "destructive" | "outline" }> = {
  queued: { label: t("console.queued"), variant: "secondary" },
  running: { label: t("common.running"), variant: "default" },
  waiting_approval: { label: t("common.awaitingApproval"), variant: "outline" },
  done: { label: t("common.done"), variant: "secondary" },
  failed: { label: t("common.failed"), variant: "destructive" },
  cancelled: { label: t("common.cancelled"), variant: "secondary" },
};
const STATE: Record<string, { label: string; dot: string }> = {
  idle: { label: t("console.idle"), dot: "bg-muted-foreground/40" },
  busy: { label: t("console.working"), dot: "bg-emerald-500 animate-pulse" },
  waiting_approval: { label: t("common.awaitingApproval"), dot: "bg-amber-500" },
};
/** Remote agents: any A2A agent (another EdgeMind deployment included), or another EdgeMind through its legacy Agent API. */
const REMOTE_ENABLED = true;
type RemoteProtocolChoice = "auto" | "a2a" | "edgemind";
const PROTOCOL_LABEL: Record<RemoteProtocolChoice, string> = { auto: t("console.auto"), a2a: "A2A", edgemind: "EdgeMind Agent API" };
interface DiscoverDTO {
  cardUrl: string;
  card: { name: string; description: string; version: string; provider: string | null; skills: { id: string; name: string; description: string }[]; streaming: boolean };
  interface: { url: string; binding: string; version: string };
  auth: { type: "none" | "bearer" | "apiKey"; name?: string; in?: string };
  authNote: string | null;
}
const AUTH_LABEL: Record<string, string> = { none: t("console.noAuthentication"), bearer: "Bearer token", apiKey: "API Key" };
const TextArea = (p: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...p} className={`w-full rounded-md border bg-background px-3 py-2 text-sm ${p.className ?? ""}`} />;

/** Agents are needed by every tab: one shared loader. */
function useAgents() {
  const [agents, setAgents] = useState<AgentDTO[]>([]);
  const load = useCallback(() => api<{ agents: AgentDTO[] }>("/agents").then((r) => setAgents(r.agents)).catch((e) => toast.error(e.message)), []);
  useEffect(() => { load(); }, [load]);
  return { agents, reload: load };
}

export function ConsolePage() {
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") ?? "overview";
  const { agents, reload } = useAgents();
  return (
    <div className="mx-auto w-full max-w-6xl space-y-4 p-4 md:p-6">
      <div className="flex items-center justify-between gap-2">
        <h1 className="flex items-center gap-2 text-xl font-semibold"><LayoutDashboard className="h-5 w-5" /> {t("common.console")}</h1>
      </div>
      <p className="text-sm text-muted-foreground">
        {t("console.manageSeveralAgentsInOne")}
      </p>
      <Tabs value={tab} onValueChange={(v) => setParams((p) => { p.set("tab", v); return p; }, { replace: true })}>
        <TabsList>
          <TabsTrigger value="overview"><LayoutDashboard className="mr-1 h-4 w-4" />{t("console.overview")}</TabsTrigger>
          <TabsTrigger value="tasks"><ListTodo className="mr-1 h-4 w-4" />{t("console.tasks")}</TabsTrigger>
          <TabsTrigger value="groups"><MessagesSquare className="mr-1 h-4 w-4" />{t("console.groups")}</TabsTrigger>
          <TabsTrigger value="agents"><Bot className="mr-1 h-4 w-4" />Agent</TabsTrigger>
        </TabsList>
        <TabsContent value="overview"><OverviewTab agents={agents} /></TabsContent>
        <TabsContent value="tasks"><TasksTab agents={agents} /></TabsContent>
        <TabsContent value="groups"><GroupsTab agents={agents} /></TabsContent>
        <TabsContent value="agents"><AgentsTab agents={agents} reload={reload} /></TabsContent>
      </Tabs>
    </div>
  );
}

const AgentChip = ({ a }: { a: AgentDTO | undefined }) => (a ? <span className="inline-flex items-center gap-1"><span>{a.avatar}</span><span className="font-medium">{a.name}</span></span> : <span className="text-muted-foreground">{t("console.deleted")}</span>);

// ------------------------------------------------------------------ overview

function OverviewTab({ agents }: { agents: AgentDTO[] }) {
  const [o, setO] = useState<ConsoleOverviewDTO | null>(null);
  const load = useCallback(() => api<ConsoleOverviewDTO>("/console/overview").then(setO).catch((e) => toast.error(e.message)), []);
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);
  if (!o) return <Loader2 className="h-4 w-4 animate-spin" />;
  const byId = new Map(o.agents.map((a) => [a.id, a]));
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        {[[t("console.queued"), o.counts.queued], [t("common.running"), o.counts.running], [t("common.awaitingApproval"), o.counts.waitingApproval], [t("console.doneToday"), o.counts.doneToday], [t("console.failedToday"), o.counts.failedToday]].map(([k, v]) => (
          <Card key={k as string}><CardContent className="p-3"><div className="text-xs text-muted-foreground">{k}</div><div className="text-2xl font-semibold">{v}</div></CardContent></Card>
        ))}
      </div>

      {!o.agents.length ? (
        <Card><CardContent className="p-6 text-sm text-muted-foreground">{t("console.noAgentsYetAddOne")}</CardContent></Card>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {o.agents.map((a) => (
            <Card key={a.id} className={a.enabled ? "" : "opacity-60"}>
              <CardHeader className="p-4 pb-2">
                <CardTitle className="flex items-center gap-2 text-base">
                  <span className="text-xl">{a.avatar}</span>{a.name}
                  {a.kind === "remote" && <Badge variant="outline">{t("console.remote")}</Badge>}
                  <span className="ml-auto flex items-center gap-1.5 text-xs font-normal text-muted-foreground"><span className={`h-2 w-2 rounded-full ${STATE[a.state].dot}`} />{a.enabled ? STATE[a.state].label : t("common.disabled")}</span>
                </CardTitle>
                <CardDescription className="line-clamp-2">{a.description || t("console.noRoleDescription")}</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-wrap gap-x-4 gap-y-1 p-4 pt-0 text-xs text-muted-foreground">
                <span>{t("console.running", { runningTasks: a.runningTasks })}</span>
                <span>{t("console.queued2", { queuedTasks: a.queuedTasks })}</span>
                {a.pendingApprovals > 0 && <span className="text-amber-600">{t("console.pendingApproval", { pendingApprovals: a.pendingApprovals })}</span>}
                <span>{t("console.today", { v: a.costToday.toFixed(4) })}</span>
                <span>{t("console.lastActive", { v: fmt(a.lastActivityAt) })}</span>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <Card>
        <CardHeader className="p-4 pb-2"><CardTitle className="flex items-center gap-2 text-base"><Inbox className="h-4 w-4" />{t("console.approvalInbox")}<Badge variant="secondary">{o.inbox.length}</Badge></CardTitle>
          <CardDescription>{t("console.toolCallsAndQuestionsWaiting")}</CardDescription></CardHeader>
        <CardContent className="p-0">
          {!o.inbox.length ? <p className="px-4 pb-4 text-sm text-muted-foreground">{t("console.nothingPending")}</p> : (
            <ul className="divide-y">{o.inbox.map((i) => <InboxRow key={i.id} item={i} agent={i.agentId ? byId.get(i.agentId) ?? agents.find((a) => a.id === i.agentId) : undefined} onDone={load} />)}</ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="p-4 pb-2"><CardTitle className="text-base">{t("console.recentActivity")}</CardTitle></CardHeader>
        <CardContent className="p-0">
          {!o.activity.length ? <p className="px-4 pb-4 text-sm text-muted-foreground">{t("console.noActivityYet")}</p> : (
            <ul className="divide-y text-sm">
              {o.activity.map((a, i) => (
                <li key={i} className="flex items-center gap-2 px-4 py-2">
                  <span className="w-36 shrink-0 text-xs text-muted-foreground">{fmt(a.at)}</span>
                  <AgentChip a={a.agentId ? byId.get(a.agentId) : undefined} />
                  <span className="min-w-0 flex-1 truncate">{a.text}</span>
                  {a.link && <Link to={a.link} className="text-xs underline">{t("console.open")}</Link>}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function InboxRow({ item, agent, onDone }: { item: InboxItemDTO; agent?: AgentDTO; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState("");
  // Background runs (tasks, group turns) resume by themselves; an ordinary chat's run is continued from its page.
  const inline = item.source !== "chat";
  async function decide(decision: "allow_once" | "allow_conversation" | "deny") {
    setBusy(true);
    try {
      if (item.remote) await api(`/console/remote-approvals`, { method: "POST", body: { agentId: item.agentId, runId: item.runId, toolCallId: item.toolCallId, decision } });
      else await api(`/runs/${item.runId}/approvals`, { method: "POST", body: { toolCallId: item.toolCallId, decision } });
      onDone();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function reply() {
    if (!answer.trim()) return;
    setBusy(true);
    try {
      if (item.remote) await api(`/console/remote-approvals`, { method: "POST", body: { agentId: item.agentId, runId: item.runId, toolCallId: item.toolCallId, answer } });
      else await api(`/runs/${item.runId}/answers`, { method: "POST", body: { toolCallId: item.toolCallId, answer } });
      onDone();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const args = typeof item.args === "object" && item.args && "question" in (item.args as any) ? String((item.args as any).question) : JSON.stringify(item.args)?.slice(0, 300);
  return (
    <li className="space-y-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {agent ? <AgentChip a={agent} /> : <span className="text-muted-foreground">{t("console.regularConversation")}</span>}
        <Badge variant="outline">{item.kind === "question" ? t("console.question") : item.toolName}</Badge>
        {item.kind !== "question" && <Badge variant={item.risk === "dangerous" ? "destructive" : "secondary"}>{item.risk}</Badge>}
        <span className="text-xs text-muted-foreground">{item.source === "task" ? t("console.tasks") : item.source === "group" ? t("console.groups") : ""} · {fmt(item.createdAt)}</span>
        {item.remote ? <span className="ml-auto text-xs text-muted-foreground">{t("console.remoteA2a")}</span> : <Link className="ml-auto text-xs underline" to={`/c/${item.conversationId}`}>{item.conversationTitle ?? t("common.openConversation")}</Link>}
      </div>
      <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">{args}</pre>
      {item.kind === "client" ? (
        <p className="text-xs text-muted-foreground">{t("console.browserSideToolOpenThe")}</p>
      ) : !inline ? (
        <p className="text-xs text-muted-foreground">{t("console.thisRunBelongsToA")}</p>
      ) : item.kind === "question" ? (
        <div className="flex gap-2">
          <Input value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder={t("console.typeAnAnswer")} disabled={busy} />
          <Button size="sm" onClick={reply} disabled={busy || !answer.trim()}><Send /> {t("common.answer")}</Button>
          <Button size="sm" variant="outline" onClick={() => decide("deny")} disabled={busy}>{t("common.skip")}</Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => decide("allow_once")} disabled={busy}><Check /> {t("console.allowOnce")}</Button>
          <Button size="sm" variant="outline" onClick={() => decide("allow_conversation")} disabled={busy}>{t("console.alwaysAllowInThisConversation")}</Button>
          <Button size="sm" variant="outline" className="text-destructive" onClick={() => decide("deny")} disabled={busy}><X /> {t("common.deny")}</Button>
        </div>
      )}
    </li>
  );
}

// ------------------------------------------------------------------ tasks

function TasksTab({ agents }: { agents: AgentDTO[] }) {
  const [tasks, setTasks] = useState<AgentTaskDTO[] | null>(null);
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const byId = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const load = useCallback(() => api<{ tasks: AgentTaskDTO[] }>(`/agent-tasks${filter ? `?status=${filter}` : ""}`).then((r) => setTasks(r.tasks)).catch((e) => toast.error(e.message)), [filter]);
  useEffect(() => {
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [load]);
  const titleOf = (id: string) => tasks?.find((t) => t.id === id)?.title ?? id.slice(0, 8);
  async function act(task: AgentTaskDTO, action: "cancel" | "retry" | "delete") {
    try {
      if (action === "delete") {
        if (!window.confirm(t("console.deleteTask", { title: task.title }))) return;
        await api(`/agent-tasks/${task.id}`, { method: "DELETE" });
      } else await api(`/agent-tasks/${task.id}/${action}`, { method: "POST", body: {} });
      load();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect className="w-44" value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="">{t("console.allStatuses")}</option>
          <option value="queued,running,waiting_approval">{t("console.inProgress")}</option>
          <option value="waiting_approval">{t("common.awaitingApproval")}</option>
          <option value="done">{t("common.done")}</option>
          <option value="failed,cancelled">{t("console.failedCancelled")}</option>
        </NativeSelect>
        <Button size="sm" variant="ghost" onClick={load}><RefreshCw /> {t("common.refresh")}</Button>
        <Button size="sm" className="ml-auto" onClick={() => setOpen(true)} disabled={!agents.length}><Plus /> {t("console.dispatchTask")}</Button>
      </div>
      <Card>
        <CardContent className="p-0">
          {!tasks ? <div className="p-6"><Loader2 className="h-4 w-4 animate-spin" /></div> : !tasks.length ? (
            <p className="p-6 text-sm text-muted-foreground">{t("console.noTasksUseDispatchTask")}</p>
          ) : (
            <ul className="divide-y">
              {tasks.map((task) => (
                <li key={task.id} className="space-y-2 p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={TASK_STATUS[task.status].variant}>{TASK_STATUS[task.status].label}</Badge>
                    <button className="min-w-0 flex-1 truncate text-left font-medium hover:underline" onClick={() => setExpanded(expanded === task.id ? null : task.id)}>{task.title}</button>
                    <AgentChip a={byId.get(task.agentId)} />
                    {task.origin === "agent" && <Badge variant="outline">{t("console.dispatchedByAgent")}</Badge>}
                    {task.conversationId && <Link to={`/c/${task.conversationId}`} title={t("console.openRunConversation")} className="text-muted-foreground hover:text-foreground"><ExternalLink className="h-4 w-4" /></Link>}
                    {!AGENT_TASK_TERMINAL.includes(task.status) && <Button size="sm" variant="ghost" onClick={() => act(task, "cancel")}><Square /> {t("common.cancel")}</Button>}
                    {(task.status === "failed" || task.status === "cancelled") && <Button size="sm" variant="ghost" onClick={() => act(task, "retry")}><RotateCcw /> {t("common.retry")}</Button>}
                    {AGENT_TASK_TERMINAL.includes(task.status) && <Button size="icon" variant="ghost" className="text-destructive" aria-label={t("common.delete")} onClick={() => act(task, "delete")}><Trash2 /></Button>}
                  </div>
                  <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
                    <span>{t("console.created", { v: fmt(task.createdAt) })}</span>
                    {task.startedAt && <span>{t("console.started", { v: fmt(task.startedAt) })}</span>}
                    {task.finishedAt && <span>{t("console.finished", { v: fmt(task.finishedAt) })}</span>}
                    {task.dependsOn.length > 0 && <span>{t("console.waitingFor", { v: task.dependsOn.map(titleOf).join(t("common.listSeparator")) })}</span>}
                    {task.error && <span className="text-destructive">{translateText(task.error)}</span>}
                  </div>
                  {expanded === task.id && (
                    <div className="space-y-2 rounded-md border p-3 text-sm">
                      <div className="text-xs font-medium text-muted-foreground">{t("console.task")}</div>
                      <div className="whitespace-pre-wrap">{task.prompt}</div>
                      {task.result && <><div className="text-xs font-medium text-muted-foreground">{t("common.result")}</div><Markdown text={task.result} /></>}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      <TaskDialog open={open} onOpenChange={setOpen} agents={agents} tasks={tasks ?? []} onSaved={load} />
    </div>
  );
}

function TaskDialog({ open, onOpenChange, agents, tasks, onSaved }: { open: boolean; onOpenChange: (v: boolean) => void; agents: AgentDTO[]; tasks: AgentTaskDTO[]; onSaved: () => void }) {
  const [agentId, setAgentId] = useState("");
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [deps, setDeps] = useState<string[]>([]);
  const [priority, setPriority] = useState(0);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (open) { setAgentId(agents.find((a) => a.enabled)?.id ?? ""); setTitle(""); setPrompt(""); setDeps([]); setPriority(0); }
  }, [open, agents]);
  const candidates = tasks.filter((t) => t.status !== "failed" && t.status !== "cancelled").slice(0, 30);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await api("/agent-tasks", { method: "POST", body: { agentId, title, prompt, dependsOn: deps, priority } });
      toast.success(t("console.dispatched"));
      onOpenChange(false);
      onSaved();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <form onSubmit={submit} className="space-y-3">
          <DialogHeader><DialogTitle>{t("console.dispatchTask")}</DialogTitle><DialogDescription>{t("console.theTaskRunsInThe")}</DialogDescription></DialogHeader>
          <div className="space-y-1"><Label>Agent</Label>
            <NativeSelect value={agentId} onChange={(e) => setAgentId(e.target.value)} required>
              {agents.map((a) => <option key={a.id} value={a.id} disabled={!a.enabled}>{a.avatar} {a.name}{a.enabled ? "" : t("console.disabled")}</option>)}
            </NativeSelect></div>
          <div className="space-y-1"><Label>{t("console.title")}</Label><Input aria-label={t("console.title")} value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={200} /></div>
          <div className="space-y-1"><Label>{t("console.taskMustBeSelfContained")}</Label><TextArea aria-label={t("console.task")} rows={6} value={prompt} onChange={(e) => setPrompt(e.target.value)} required /></div>
          {candidates.length > 0 && (
            <div className="space-y-1"><Label>{t("console.startAfterTheseTasksFinish")}</Label>
              <div className="max-h-32 space-y-1 overflow-auto rounded-md border p-2 text-sm">
                {candidates.map((t) => (
                  <label key={t.id} className="flex items-center gap-2">
                    <input type="checkbox" checked={deps.includes(t.id)} onChange={(e) => setDeps((d) => (e.target.checked ? [...d, t.id] : d.filter((x) => x !== t.id)))} />
                    <span className="truncate">{t.title}</span><span className="text-xs text-muted-foreground">{TASK_STATUS[t.status].label}</span>
                  </label>
                ))}
              </div></div>
          )}
          <div className="space-y-1"><Label>{t("console.priorityHigherRunsFirst")}</Label><Input type="number" value={priority} onChange={(e) => setPriority(Number(e.target.value) || 0)} min={-100} max={100} /></div>
          <DialogFooter><Button type="submit" disabled={saving || !agentId}>{saving && <Loader2 className="animate-spin" />}{t("console.dispatch")}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------------ groups

function GroupsTab({ agents }: { agents: AgentDTO[] }) {
  const [params, setParams] = useSearchParams();
  const [groups, setGroups] = useState<GroupChatDTO[] | null>(null);
  const [editing, setEditing] = useState<GroupChatDTO | null>(null);
  const [open, setOpen] = useState(false);
  const selected = params.get("group");
  const load = useCallback(() => api<{ groups: GroupChatDTO[] }>("/groups").then((r) => setGroups(r.groups)).catch((e) => toast.error(e.message)), []);
  useEffect(() => { load(); }, [load]);
  const select = (id: string | null) => setParams((p) => { if (id) p.set("group", id); else p.delete("group"); return p; }, { replace: true });
  const current = groups?.find((g) => g.id === selected) ?? null;
  return (
    <div className="grid gap-3 md:grid-cols-[240px_1fr]">
      <Card className="h-fit">
        <CardContent className="space-y-1 p-2">
          <Button size="sm" className="w-full" onClick={() => { setEditing(null); setOpen(true); }} disabled={!agents.length}><Plus /> {t("console.newGroup")}</Button>
          {!groups ? <Loader2 className="m-2 h-4 w-4 animate-spin" /> : !groups.length ? <p className="p-2 text-xs text-muted-foreground">{t("console.noGroupsYet")}</p> : groups.map((g) => (
            <button key={g.id} onClick={() => select(g.id)} className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent ${g.id === selected ? "bg-accent" : ""}`}>
              <MessagesSquare className="h-4 w-4 shrink-0" /><span className="min-w-0 flex-1 truncate">{g.title}</span>
              {g.active && <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-500" />}
            </button>
          ))}
        </CardContent>
      </Card>
      {current ? (
        <GroupView key={current.id} group={current} agents={agents} onEdit={() => { setEditing(current); setOpen(true); }} onDeleted={() => { select(null); load(); }} onChanged={load} />
      ) : (
        <Card><CardContent className="p-6 text-sm text-muted-foreground">{t("console.pickAGroupOrCreate")}</CardContent></Card>
      )}
      <GroupDialog open={open} onOpenChange={setOpen} group={editing} agents={agents} onSaved={(g) => { load(); select(g.id); }} />
    </div>
  );
}

function GroupView({ group, agents, onEdit, onDeleted, onChanged }: { group: GroupChatDTO; agents: AgentDTO[]; onEdit: () => void; onDeleted: () => void; onChanged: () => void }) {
  const [st, setSt] = useState<GroupStateDTO | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const byId = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const members = group.memberIds.map((id) => byId.get(id)).filter(Boolean) as AgentDTO[];
  const active = st?.turn?.status === "active";
  const load = useCallback(() => api<GroupStateDTO>(`/groups/${group.id}`).then(setSt).catch((e) => toast.error(e.message)), [group.id]);
  useEffect(() => {
    load();
    const t = setInterval(load, active ? 2000 : 8000);
    return () => clearInterval(t);
  }, [load, active]);
  const count = st?.messages.length ?? 0;
  useEffect(() => { bottom.current?.scrollIntoView({ behavior: "smooth" }); }, [count]);
  useEffect(() => { if (st && st.group.active !== group.active) onChanged(); }, [st?.group.active]); // eslint-disable-line react-hooks/exhaustive-deps

  async function send(e?: FormEvent) {
    e?.preventDefault();
    if (!text.trim()) return;
    setSending(true);
    try {
      setSt(await api<GroupStateDTO>(`/groups/${group.id}/messages`, { method: "POST", body: { text } }));
      setText("");
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSending(false);
    }
  }
  async function stop() {
    try { setSt(await api<GroupStateDTO>(`/groups/${group.id}/stop`, { method: "POST", body: {} })); } catch (e) { toast.error((e as Error).message); }
  }
  async function remove() {
    if (!window.confirm(t("console.deleteGroupGroupMessagesAre", { title: group.title }))) return;
    try { await api(`/groups/${group.id}`, { method: "DELETE" }); onDeleted(); } catch (e) { toast.error((e as Error).message); }
  }
  const speaking = st?.turn?.status === "active" ? st.turn.currentAgentId : null;
  return (
    <Card className="flex min-h-[60vh] flex-col">
      <CardHeader className="flex-row items-center gap-2 space-y-0 border-b p-3">
        <div className="min-w-0 flex-1">
          <CardTitle className="truncate text-base">{group.title}</CardTitle>
          <CardDescription className="truncate text-xs">{t("console.upToTurnsPerRound", { v: members.map((m) => `${m.avatar}${m.name}`).join(t("common.listSeparator")), v2: translateText(GROUP_MODE_LABELS[group.mode]), maxTurns: group.maxTurns })}</CardDescription>
        </div>
        {active && <Button size="sm" variant="outline" onClick={stop}><Square /> {t("common.stop")}</Button>}
        <Button size="icon" variant="ghost" aria-label={t("common.edit")} onClick={onEdit}><Pencil /></Button>
        <Button size="icon" variant="ghost" aria-label={t("common.delete")} className="text-destructive" onClick={remove}><Trash2 /></Button>
      </CardHeader>
      <CardContent className="flex-1 space-y-3 overflow-auto p-3" style={{ maxHeight: "60vh" }}>
        {!st ? <Loader2 className="h-4 w-4 animate-spin" /> : !st.messages.length ? <p className="text-sm text-muted-foreground">{t("console.sendTheFirstMessageUse")}</p> : st.messages.map((m) => {
          const a = m.agentId ? byId.get(m.agentId) : undefined;
          if (m.senderType === "system") return <div key={m.id} className="text-center text-xs text-muted-foreground">{m.text}</div>;
          const mine = m.senderType === "user";
          return (
            <div key={m.id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
              <div className={`max-w-[85%] rounded-lg px-3 py-2 text-sm ${mine ? "bg-primary text-primary-foreground" : "bg-muted"}`}>
                {!mine && (
                  <div className="mb-1 flex items-center gap-2 text-xs font-medium">
                    <AgentChip a={a} />
                    {m.conversationId && <Link to={`/c/${m.conversationId}`} className="text-muted-foreground underline">{t("console.trace")}</Link>}
                  </div>
                )}
                {mine ? <div className="whitespace-pre-wrap">{m.text}</div> : <Markdown text={m.text} />}
              </div>
            </div>
          );
        })}
        {speaking && <div className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" /><AgentChip a={byId.get(speaking)} /> {t("console.replying", { v: st?.turn?.turnsUsed, v2: st?.turn?.maxTurns })}</div>}
        {st?.turn?.status === "failed" && <div className="text-xs text-destructive">{t("console.roundInterrupted", { error: st.turn.error })}</div>}
        <div ref={bottom} />
      </CardContent>
      <form onSubmit={send} className="space-y-2 border-t p-3">
        <div className="flex flex-wrap gap-1">
          {members.map((m) => <Button key={m.id} type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => setText((t) => `${t}${t && !t.endsWith(" ") ? " " : ""}@${m.name} `)}>@{m.name}</Button>)}
        </div>
        <div className="flex gap-2">
          <TextArea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={t("console.typeAMessageEnterTo")} disabled={sending}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} />
          <Button type="submit" disabled={sending || !text.trim()}>{sending ? <Loader2 className="animate-spin" /> : <Send />}</Button>
        </div>
      </form>
    </Card>
  );
}

function GroupDialog({ open, onOpenChange, group, agents, onSaved }: { open: boolean; onOpenChange: (v: boolean) => void; group: GroupChatDTO | null; agents: AgentDTO[]; onSaved: (g: GroupChatDTO) => void }) {
  const [title, setTitle] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [mode, setMode] = useState<GroupMode>("mention");
  const [maxTurns, setMaxTurns] = useState(4);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!open) return;
    setTitle(group?.title ?? "");
    setMembers(group?.memberIds ?? []);
    setMode(group?.mode ?? "mention");
    setMaxTurns(group?.maxTurns ?? 4);
  }, [open, group]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const body = { title, memberIds: members, mode, maxTurns };
      const g = group ? await api<GroupChatDTO>(`/groups/${group.id}`, { method: "PATCH", body }) : await api<GroupChatDTO>("/groups", { method: "POST", body });
      onOpenChange(false);
      onSaved(g);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <form onSubmit={submit} className="space-y-3">
          <DialogHeader><DialogTitle>{group ? t("console.editGroup") : t("console.newGroup")}</DialogTitle>
            <DialogDescription>{t("console.eachMemberRepliesInIts")}</DialogDescription></DialogHeader>
          <div className="space-y-1"><Label>{t("common.name")}</Label><Input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={100} /></div>
          <div className="space-y-1"><Label>{t("console.membersOrderSpeakingOrder")}</Label>
            <div className="max-h-40 space-y-1 overflow-auto rounded-md border p-2 text-sm">
              {agents.map((a) => (
                <label key={a.id} className="flex items-center gap-2">
                  <input type="checkbox" checked={members.includes(a.id)} onChange={(e) => setMembers((m) => (e.target.checked ? [...m, a.id] : m.filter((x) => x !== a.id)))} />
                  <span>{a.avatar} {a.name}</span><span className="truncate text-xs text-muted-foreground">{a.description}</span>
                </label>
              ))}
            </div></div>
          <div className="space-y-1"><Label>{t("console.speakingMode")}</Label>
            <NativeSelect value={mode} onChange={(e) => setMode(e.target.value as GroupMode)}>
              {(Object.keys(GROUP_MODE_LABELS) as GroupMode[]).map((m) => <option key={m} value={m}>{translateText(GROUP_MODE_LABELS[m])}</option>)}
            </NativeSelect></div>
          <div className="space-y-1"><Label>{t("console.maxAgentTurnsPerMessage")}</Label><Input type="number" min={1} max={20} value={maxTurns} onChange={(e) => setMaxTurns(Number(e.target.value) || 1)} /></div>
          <DialogFooter><Button type="submit" disabled={saving || !members.length}>{saving && <Loader2 className="animate-spin" />}{t("common.save")}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------------ agents

function AgentsTab({ agents, reload }: { agents: AgentDTO[]; reload: () => void }) {
  const [editing, setEditing] = useState<AgentDTO | null>(null);
  const [open, setOpen] = useState(false);
  const { projects } = useWorkspace();
  async function toggle(a: AgentDTO, enabled: boolean) {
    try { await api(`/agents/${a.id}`, { method: "PATCH", body: { enabled } }); reload(); } catch (e) { toast.error((e as Error).message); }
  }
  async function remove(a: AgentDTO) {
    if (!window.confirm(t("console.deleteAgentItsTaskHistory", { name: a.name }))) return;
    try { await api(`/agents/${a.id}`, { method: "DELETE" }); reload(); } catch (e) { toast.error((e as Error).message); }
  }
  return (
    <div className="space-y-3">
      <div className="flex justify-end"><Button size="sm" onClick={() => { setEditing(null); setOpen(true); }}><Plus /> {t("console.newAgent")}</Button></div>
      <Card>
        <CardContent className="p-0">
          {!agents.length ? <p className="p-6 text-sm text-muted-foreground">{t("console.noAgentsYetFirstCreate")}</p> : (
            <ul className="divide-y">
              {agents.map((a) => (
                <li key={a.id} className="flex flex-wrap items-center gap-3 p-4">
                  <Switch checked={a.enabled} onCheckedChange={(v) => toggle(a, v)} aria-label={t("common.enabled")} />
                  <span className="text-2xl">{a.avatar}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{a.name}</span>
                      <Badge variant="outline">{a.kind === "remote" ? t("console.remote") : t("console.local")}</Badge>
                      {a.kind === "local" && <Badge variant="secondary">{a.projectId ? projects.find((p) => p.id === a.projectId)?.name ?? t("common.project") : t("console.noProject")}</Badge>}
                      {a.kind === "remote" && a.remoteProtocol !== "edgemind" && a.a2aInterface && <Badge variant="secondary">A2A {a.a2aInterface.version} · {a.a2aInterface.binding}</Badge>}
                      {a.kind === "remote" && a.remoteProtocol === "edgemind" && <Badge variant="secondary">EdgeMind Agent API</Badge>}
                      {a.kind === "remote" && <span className="truncate text-xs text-muted-foreground">{a.a2aCard?.name ? `${a.a2aCard.name} · ` : ""}{a.remoteUrl}</span>}
                      {a.tags.map((t) => <Badge key={t} variant="secondary">{t}</Badge>)}
                    </div>
                    <div className="text-xs text-muted-foreground">{a.description || t("console.noRoleDescription")}</div>
                  </div>
                  <Button variant="ghost" size="icon" aria-label={t("common.edit")} onClick={() => { setEditing(a); setOpen(true); }}><Pencil /></Button>
                  <Button variant="ghost" size="icon" aria-label={t("common.delete")} className="text-destructive" onClick={() => remove(a)}><Trash2 /></Button>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      <AgentDialog open={open} onOpenChange={setOpen} agent={editing} onSaved={reload} />
    </div>
  );
}

function AgentDialog({ open, onOpenChange, agent, onSaved }: { open: boolean; onOpenChange: (v: boolean) => void; agent: AgentDTO | null; onSaved: () => void }) {
  const { projects, models } = useWorkspace();
  const [f, setF] = useState({ name: "", avatar: "🤖", description: "", kind: "local" as "local" | "remote", projectId: "", modelId: "", permissionMode: "", maxConcurrent: 1, instructions: "", tags: "", remoteUrl: "", remoteToken: "", a2aSkill: "", remoteProtocol: "auto" as RemoteProtocolChoice, remoteProjectId: "" });
  const [found, setFound] = useState<DiscoverDTO | null>(null);
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));
  useEffect(() => {
    if (!open) return;
    setF({
      name: agent?.name ?? "", avatar: agent?.avatar ?? "🤖", description: agent?.description ?? "", kind: agent?.kind ?? "local", projectId: agent?.projectId ?? "",
      modelId: agent?.modelId ?? "", permissionMode: agent?.permissionMode ?? "", maxConcurrent: agent?.maxConcurrent ?? 1, instructions: agent?.instructions ?? "",
      tags: agent?.tags.join(", ") ?? "", remoteUrl: agent?.remoteUrl ?? "", remoteToken: "", a2aSkill: agent?.a2aSkill ?? "",
      remoteProtocol: agent?.remoteProtocol ?? "auto", remoteProjectId: agent?.remoteProjectId ?? "",
    });
    setFound(null);
  }, [open, agent]);
  async function readCard() {
    setReading(true);
    try {
      setFound(await api<DiscoverDTO>("/console/a2a/discover", { method: "POST", body: { url: f.remoteUrl, token: f.remoteToken || undefined } }));
    } catch (err) {
      setFound(null);
      toast.error((err as Error).message);
    } finally {
      setReading(false);
    }
  }
  const legacy = f.remoteProtocol === "edgemind";
  const skills = legacy ? [] : found?.card.skills ?? agent?.a2aCard?.skills ?? [];
  // the EdgeMind Agent API always takes a token; "auto" may end up there, so keep the field
  const authType = legacy ? "bearer" : found?.auth.type ?? (f.remoteProtocol === "a2a" ? agent?.remoteAuthType : null) ?? null;
  async function submit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        name: f.name, avatar: f.avatar, description: f.description, instructions: f.instructions, maxConcurrent: f.maxConcurrent,
        tags: f.tags.split(/[,，]/).map((t) => t.trim()).filter(Boolean),
      };
      if (!agent) body.kind = f.kind;
      if (f.kind === "local") Object.assign(body, { projectId: f.projectId || null, modelId: f.modelId || null, permissionMode: f.permissionMode || null });
      else Object.assign(body, {
        remoteUrl: f.remoteUrl, remoteProtocol: f.remoteProtocol, ...(f.remoteToken ? { remoteToken: f.remoteToken } : {}),
        ...(legacy ? { remoteProjectId: f.remoteProjectId.trim() || null } : { a2aSkill: f.a2aSkill || null }),
      });
      if (agent) await api(`/agents/${agent.id}`, { method: "PATCH", body });
      else await api("/agents", { method: "POST", body });
      onOpenChange(false);
      onSaved();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-auto">
        <form onSubmit={submit} className="space-y-3">
          <DialogHeader><DialogTitle>{agent ? t("console.editAgent") : t("console.newAgent")}</DialogTitle>
            <DialogDescription>{t("console.aLocalAgentRunsAs")}</DialogDescription></DialogHeader>
          <div className="grid grid-cols-[72px_1fr] gap-2">
            <div className="space-y-1"><Label>{t("console.icon")}</Label><Input value={f.avatar} onChange={(e) => set({ avatar: e.target.value })} maxLength={8} /></div>
            <div className="space-y-1"><Label>{t("console.nameMentionWithNameIn")}</Label><Input value={f.name} onChange={(e) => set({ name: e.target.value })} required maxLength={40} /></div>
          </div>
          <div className="space-y-1"><Label>{t("console.roleDescriptionVisibleToOther")}</Label><Input value={f.description} onChange={(e) => set({ description: e.target.value })} maxLength={500} placeholder={t("console.eGLooksThingsUp")} /></div>
          {!agent && REMOTE_ENABLED && (
            <div className="space-y-1"><Label>{t("console.type")}</Label>
              <NativeSelect aria-label={t("console.type")} value={f.kind} onChange={(e) => set({ kind: e.target.value as "local" | "remote" })}>
                <option value="local">{t("console.localAProjectInThis")}</option>
                <option value="remote">{t("console.remoteAnA2aAgentOr")}</option>
              </NativeSelect></div>
          )}
          {f.kind === "local" ? (
            <>
              <div className="space-y-1"><Label>{t("console.projectUsesItsInstructionsDefault")}</Label>
                <NativeSelect value={f.projectId} onChange={(e) => set({ projectId: e.target.value })}>
                  <option value="">{t("console.noProject2")}</option>
                  {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </NativeSelect></div>
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1"><Label>{t("common.model")}</Label>
                  <NativeSelect value={f.modelId} onChange={(e) => set({ modelId: e.target.value })}>
                    <option value="">{t("console.followProjectGlobalDefault")}</option>
                    {models.map((m) => <option key={m.id} value={m.id}>{t("common.withDetail", { text: modelLabel(m), detail: m.providerName })}</option>)}
                  </NativeSelect></div>
                <div className="space-y-1"><Label>{t("common.permissionMode")}</Label>
                  <NativeSelect value={f.permissionMode} onChange={(e) => set({ permissionMode: e.target.value })}>
                    <option value="">{t("console.followProjectGlobal")}</option>
                    {PERMISSION_MODES.map((m) => <option key={m} value={m}>{translateText(PERMISSION_MODE_LABELS[m])}</option>)}
                  </NativeSelect></div>
              </div>
            </>
          ) : (
            <>
              <div className="space-y-1"><Label>{t("common.protocol")}</Label>
                <NativeSelect aria-label={t("common.protocol")} value={f.remoteProtocol} onChange={(e) => { set({ remoteProtocol: e.target.value as RemoteProtocolChoice }); setFound(null); }}>
                  {(["auto", "a2a", "edgemind"] as const).map((p) => <option key={p} value={p}>{PROTOCOL_LABEL[p]}</option>)}
                </NativeSelect>
                <p className="text-xs text-muted-foreground">
                  {f.remoteProtocol === "auto" ? t("console.readsTheRemoteAgentCard") : legacy ? t("console.legacyProtocolOnlyForAnother") : t("console.standardA2aProtocol10")}
                </p></div>
              <div className="space-y-1"><Label>{legacy ? t("console.remoteUrlTheOtherSites") : t("console.agentUrlSiteUrlOr")}</Label>
                <div className="flex gap-2">
                  <Input value={f.remoteUrl} onChange={(e) => { set({ remoteUrl: e.target.value }); setFound(null); }} placeholder={legacy ? "https://other-edgemind.netlify.app" : "https://agent.example.com"} required />
                  {!legacy && <Button type="button" variant="outline" onClick={readCard} disabled={reading || !f.remoteUrl.trim()}>{reading && <Loader2 className="animate-spin" />}{t("console.read")}</Button>}
                </div></div>
              {!legacy && found && (
                <div className="space-y-1 rounded-md border p-2 text-xs">
                  <div className="font-medium">{found.card.name} <span className="text-muted-foreground">v{found.card.version}{found.card.provider ? ` · ${found.card.provider}` : ""}</span></div>
                  {found.card.description && <div className="text-muted-foreground">{found.card.description}</div>}
                  <div>A2A {found.interface.version} · {found.interface.binding} · {AUTH_LABEL[found.auth.type]}{found.auth.type === "apiKey" && found.auth.name ? t("common.withDetail", { text: "", detail: found.auth.name }) : ""}</div>
                  {found.authNote && <div className="text-amber-600">{found.authNote}</div>}
                </div>
              )}
              {authType !== "none" && (
                <div className="space-y-1"><Label>{authType === "apiKey" ? "API Key" : "Token"}{agent?.remoteTokenPreview ? t("console.currentlyLeaveEmptyToKeep", { remoteTokenPreview: agent.remoteTokenPreview }) : ""}</Label>
                  <Input type="password" value={f.remoteToken} onChange={(e) => set({ remoteToken: e.target.value })} placeholder={t("console.credentialFromTheOtherSide")} autoComplete="off" required={legacy && !agent?.remoteTokenPreview} /></div>
              )}
              {legacy && (
                <div className="space-y-1"><Label>{t("console.remoteProjectIdOptional")}</Label><Input value={f.remoteProjectId} onChange={(e) => set({ remoteProjectId: e.target.value })} /></div>
              )}
              {skills.length > 0 && (
                <div className="space-y-1"><Label>Skill</Label>
                  <NativeSelect value={f.a2aSkill} onChange={(e) => set({ a2aSkill: e.target.value })}>
                    <option value="">{t("console.decidedByTheRemoteSide")}</option>
                    {skills.map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}
                  </NativeSelect></div>
              )}
            </>
          )}
          <div className="space-y-1"><Label>{t("console.extraRoleInstructionsPrependedTo")}</Label><TextArea rows={3} value={f.instructions} onChange={(e) => set({ instructions: e.target.value })} /></div>
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1"><Label>{t("console.concurrentTasks")}</Label><Input type="number" min={1} max={10} value={f.maxConcurrent} onChange={(e) => set({ maxConcurrent: Number(e.target.value) || 1 })} /></div>
            <div className="space-y-1"><Label>{t("console.tagsCommaSeparated")}</Label><Input value={f.tags} onChange={(e) => set({ tags: e.target.value })} /></div>
          </div>
          <DialogFooter><Button type="submit" disabled={saving}>{saving && <Loader2 className="animate-spin" />}{t("common.save")}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
