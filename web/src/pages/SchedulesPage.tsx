import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { CalendarClock, Copy, History, Loader2, Pencil, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  PERMISSION_MODES, PERMISSION_MODE_LABELS,
  type CronSettingsDTO, type ScheduleSpec, type ScheduledTaskDTO, type ScheduledTaskRunDTO, type ScheduleType,
} from "@edgemind/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { modelLabel, useWorkspace } from "@/lib/workspace";
import { getLocale, t, translateText } from "@/i18n";

const STATUS: Record<string, { label: string; variant: "default" | "secondary" | "destructive" | "outline" }> = {
  pending: { label: t("schedules.pending"), variant: "secondary" },
  running: { label: t("common.running"), variant: "default" },
  paused: { label: t("common.running"), variant: "default" },
  waiting_approval: { label: t("common.awaitingApproval"), variant: "outline" },
  stopping: { label: t("schedules.stopping"), variant: "secondary" },
  completed: { label: t("common.done"), variant: "secondary" },
  failed: { label: t("common.failed"), variant: "destructive" },
  stopped: { label: t("schedules.stopped"), variant: "secondary" },
  error: { label: t("schedules.couldntStart"), variant: "destructive" },
};
const StatusBadge = ({ s }: { s: string | null }) => (s ? <Badge variant={STATUS[s]?.variant ?? "secondary"}>{STATUS[s]?.label ?? s}</Badge> : null);
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(getLocale(), { hour12: false }) : "—");
const WEEKDAYS = [t("schedules.sun"), t("schedules.mon"), t("schedules.tue"), t("schedules.wed"), t("schedules.thu"), t("schedules.fri"), t("schedules.sat")];
const localTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export function SchedulesPage() {
  const [tasks, setTasks] = useState<ScheduledTaskDTO[] | null>(null);
  const [editing, setEditing] = useState<ScheduledTaskDTO | null>(null);
  const [open, setOpen] = useState(false);
  const [historyOf, setHistoryOf] = useState<ScheduledTaskDTO | null>(null);
  const { projects } = useWorkspace();
  const load = () => api<{ tasks: ScheduledTaskDTO[] }>("/schedules").then((r) => setTasks(r.tasks)).catch((e) => toast.error(e.message));
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, []);

  async function toggle(t: ScheduledTaskDTO, enabled: boolean) {
    try {
      await api(`/schedules/${t.id}`, { method: "PATCH", body: { enabled } });
      load();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }
  async function runNow(task: ScheduledTaskDTO) {
    try {
      const r = await api<{ conversationId: string }>(`/schedules/${task.id}/run`, { method: "POST", body: {} });
      toast.success(t("schedules.runStarted"), { action: { label: t("schedules.viewConversation"), onClick: () => (window.location.href = `/c/${r.conversationId}`) } });
      load();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }
  async function remove(task: ScheduledTaskDTO) {
    if (!window.confirm(t("schedules.deleteScheduleConversationsItAlready", { name: task.name }))) return;
    try {
      await api(`/schedules/${task.id}`, { method: "DELETE" });
      load();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 p-4 md:p-6">
      <div className="flex items-center justify-between gap-2">
        <h1 className="flex items-center gap-2 text-xl font-semibold"><CalendarClock className="h-5 w-5" /> {t("common.schedules")}</h1>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }}><Plus /> {t("schedules.newSchedule")}</Button>
      </div>
      <p className="text-sm text-muted-foreground">
        {t("schedules.aScheduledTaskOpensA")}
      </p>
      <Card>
        <CardContent className="p-0">
          {!tasks ? (
            <div className="p-6"><Loader2 className="h-4 w-4 animate-spin" /></div>
          ) : !tasks.length ? (
            <p className="p-6 text-sm text-muted-foreground">{t("schedules.noSchedulesYetForExample")}</p>
          ) : (
            <ul className="divide-y">
              {tasks.map((task) => (
                <li key={task.id} className="flex flex-wrap items-center gap-3 p-4">
                  <Switch checked={task.enabled} onCheckedChange={(v) => toggle(task, v)} aria-label={t("common.enabled")} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{task.name}</span>
                      {task.permissionMode && <Badge variant={task.permissionMode === "full" ? "destructive" : "outline"}>{translateText(PERMISSION_MODE_LABELS[task.permissionMode as keyof typeof PERMISSION_MODE_LABELS]) ?? task.permissionMode}</Badge>}
                      {task.projectId && <Badge variant="secondary">{projects.find((p) => p.id === task.projectId)?.name ?? t("common.project")}</Badge>}
                    </div>
                    <div className="text-xs text-muted-foreground">{task.summary}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span>{t("schedules.next")}{task.enabled ? fmt(task.nextRunAt) : t("common.disabled")}</span>
                      <span>{t("schedules.last", { v: fmt(task.lastRunAt) })}</span>
                      <StatusBadge s={task.lastStatus} />
                      {task.lastConversationId && <Link className="underline" to={`/c/${task.lastConversationId}`}>{t("common.openConversation")}</Link>}
                      {task.lastStatus === "error" && task.lastError && <span className="text-destructive">{translateText(task.lastError)}</span>}
                    </div>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => runNow(task)}><Play /> {t("schedules.runNow")}</Button>
                  <Button variant="ghost" size="icon" aria-label={t("schedules.runHistory")} title={t("schedules.runHistory")} onClick={() => setHistoryOf(task)}><History /></Button>
                  <Button variant="ghost" size="icon" aria-label={t("common.edit")} onClick={() => { setEditing(task); setOpen(true); }}><Pencil /></Button>
                  <Button variant="ghost" size="icon" aria-label={t("common.delete")} className="text-destructive" onClick={() => remove(task)}><Trash2 /></Button>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      <DispatcherCard />
      <TaskDialog open={open} onOpenChange={setOpen} editing={editing} onSaved={() => { setOpen(false); load(); }} />
      <HistoryDialog task={historyOf} onClose={() => setHistoryOf(null)} />
    </div>
  );
}

function TaskDialog({ open, onOpenChange, editing, onSaved }: { open: boolean; onOpenChange(v: boolean): void; editing: ScheduledTaskDTO | null; onSaved(): void }) {
  const { projects, models } = useWorkspace();
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [projectId, setProjectId] = useState("");
  const [modelId, setModelId] = useState("");
  const [mode, setMode] = useState("");
  const [spec, setSpec] = useState<ScheduleSpec>({ type: "daily", time: "08:00", timezone: localTz() });
  const [preview, setPreview] = useState<string[]>([]);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(editing?.name ?? "");
    setPrompt(editing?.prompt ?? "");
    setProjectId(editing?.projectId ?? "");
    setModelId(editing?.modelId ?? "");
    setMode(editing?.permissionMode ?? "");
    setSpec(editing?.schedule ?? { type: "daily", time: "08:00", timezone: localTz() });
  }, [open, editing]);

  const specKey = JSON.stringify(spec);
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => {
      api<{ next: string[] }>("/schedules/preview", { method: "POST", body: { schedule: spec } })
        .then((r) => { setPreview(r.next); setPreviewErr(null); })
        .catch((e) => { setPreview([]); setPreviewErr(e.message); });
    }, 300);
    return () => clearTimeout(t);
  }, [specKey, open]);

  const setType = (type: ScheduleType) => {
    const tz = spec.timezone;
    const base: Record<ScheduleType, ScheduleSpec> = {
      once: { type, at: new Date(Date.now() + 3600_000 - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16), timezone: tz },
      interval: { type, everyMinutes: 60, timezone: tz },
      daily: { type, time: "08:00", timezone: tz },
      weekly: { type, time: "08:00", weekdays: [1], timezone: tz },
      cron: { type, cron: "0 9 * * 1-5", timezone: tz },
    };
    setSpec(base[type]);
  };
  const timezones = useMemo(() => {
    try {
      return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
    } catch {
      return [];
    }
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const body = { name, prompt, projectId: projectId || null, modelId: modelId || null, permissionMode: mode || null, schedule: spec };
      if (editing) await api(`/schedules/${editing.id}`, { method: "PATCH", body });
      else await api("/schedules", { method: "POST", body });
      toast.success(t("common.saved"));
      onSaved();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <form onSubmit={submit} className="space-y-3">
          <DialogHeader>
            <DialogTitle>{editing ? t("schedules.editSchedule") : t("schedules.newSchedule")}</DialogTitle>
            <DialogDescription>{t("schedules.eachRunOpensANew")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1"><Label>{t("common.name")}</Label><Input value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} /></div>
          <div className="space-y-1">
            <Label>{t("schedules.prompt")}</Label>
            <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} required rows={4} className="w-full rounded-md border bg-background px-3 py-2 text-sm" placeholder={t("schedules.eGSearchTodaysAi")} />
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label>{t("common.project")}</Label>
              <NativeSelect value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                <option value="">{t("schedules.none")}</option>
                {projects.filter((p) => !p.archived).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label>{t("common.model")}</Label>
              <NativeSelect value={modelId} onChange={(e) => setModelId(e.target.value)}>
                <option value="">{t("schedules.default")}</option>
                {models.map((m) => <option key={m.id} value={m.id}>{modelLabel(m)}</option>)}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label>{t("common.permissionMode")}</Label>
              <NativeSelect value={mode} onChange={(e) => setMode(e.target.value)}>
                <option value="">{t("schedules.followProjectGlobal")}</option>
                {PERMISSION_MODES.map((m) => <option key={m} value={m}>{translateText(PERMISSION_MODE_LABELS[m])}</option>)}
              </NativeSelect>
            </div>
          </div>
          {mode === "full" && <p className="rounded-md border border-destructive/50 p-2 text-xs text-destructive">{t("schedules.fullPermissionsEveryToolIncluding")}</p>}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>{t("schedules.frequency")}</Label>
              <NativeSelect value={spec.type} onChange={(e) => setType(e.target.value as ScheduleType)}>
                <option value="once">{t("schedules.once")}</option>
                <option value="interval">{t("schedules.fixedInterval")}</option>
                <option value="daily">{t("schedules.daily")}</option>
                <option value="weekly">{t("schedules.weekly")}</option>
                <option value="cron">{t("schedules.cronExpression")}</option>
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label>{t("schedules.timeZone")}</Label>
              <Input list="em-timezones" value={spec.timezone} onChange={(e) => setSpec({ ...spec, timezone: e.target.value })} />
              <datalist id="em-timezones">{timezones.map((z) => <option key={z} value={z} />)}</datalist>
            </div>
          </div>
          {spec.type === "once" && <div className="space-y-1"><Label>{t("schedules.dateAndTime")}</Label><Input type="datetime-local" value={spec.at ?? ""} onChange={(e) => setSpec({ ...spec, at: e.target.value.slice(0, 16) })} /></div>}
          {spec.type === "interval" && <div className="space-y-1"><Label>{t("schedules.everyNMinutesAtLeast")}</Label><Input type="number" min={5} value={spec.everyMinutes ?? 60} onChange={(e) => setSpec({ ...spec, everyMinutes: Number(e.target.value) })} /></div>}
          {(spec.type === "daily" || spec.type === "weekly") && <div className="space-y-1"><Label>{t("schedules.time")}</Label><Input type="time" value={spec.time ?? ""} onChange={(e) => setSpec({ ...spec, time: e.target.value })} /></div>}
          {spec.type === "weekly" && (
            <div className="flex flex-wrap gap-1">
              {WEEKDAYS.map((d, i) => {
                const on = spec.weekdays?.includes(i);
                return (
                  <Button key={i} type="button" size="sm" variant={on ? "default" : "outline"}
                    onClick={() => setSpec({ ...spec, weekdays: on ? spec.weekdays!.filter((x) => x !== i) : [...(spec.weekdays ?? []), i].sort() })}>
                    {d}
                  </Button>
                );
              })}
            </div>
          )}
          {spec.type === "cron" && (
            <div className="space-y-1">
              <Label>{t("schedules.cronMinuteHourDayMonth")}</Label>
              <Input className="font-mono" value={spec.cron ?? ""} onChange={(e) => setSpec({ ...spec, cron: e.target.value })} />
              <p className="text-xs text-muted-foreground">{t("schedules.eG")} <code>0 9 * * 1-5</code>{t("schedules.weekdaysAt9")}<code>*/30 * * * *</code>{t("common.listSeparator")}<code>@daily</code>{t("common.period")}</p>
            </div>
          )}
          <div className="rounded-md bg-muted p-2 text-xs">
            {previewErr ? <span className="text-destructive">{translateText(previewErr)}</span> : preview.length ? <>{t("schedules.upcoming", { v: preview.map(fmt).join(t("common.listSeparator")) })}</> : t("schedules.wontRunAgain")}
            <div className="mt-1 text-muted-foreground">{t("schedules.theActualTriggerTimeDepends")}</div>
          </div>
          <DialogFooter><Button type="submit" disabled={busy}>{busy && <Loader2 className="animate-spin" />} {t("common.save")}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function HistoryDialog({ task, onClose }: { task: ScheduledTaskDTO | null; onClose(): void }) {
  const [runs, setRuns] = useState<ScheduledTaskRunDTO[] | null>(null);
  useEffect(() => {
    setRuns(null);
    if (task) api<{ runs: ScheduledTaskRunDTO[] }>(`/schedules/${task.id}/runs`).then((r) => setRuns(r.runs)).catch((e) => toast.error(e.message));
  }, [task]);
  return (
    <Dialog open={!!task} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader><DialogTitle>{t("schedules.runHistory2", { v: task?.name })}</DialogTitle></DialogHeader>
        {!runs ? <Loader2 className="h-4 w-4 animate-spin" /> : !runs.length ? <p className="text-sm text-muted-foreground">{t("schedules.neverRunYet")}</p> : (
          <ul className="divide-y text-sm">
            {runs.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-2 py-2">
                <span className="tabular-nums">{fmt(r.createdAt)}</span>
                <Badge variant="outline">{r.trigger === "manual" ? t("schedules.manual") : t("common.schedules")}</Badge>
                <StatusBadge s={r.status} />
                {r.conversationId && <Link className="text-xs underline" to={`/c/${r.conversationId}`} onClick={onClose}>{t("common.openConversation")}</Link>}
                {r.error && <span className="w-full text-xs text-destructive">{translateText(r.error)}</span>}
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}

function DispatcherCard() {
  const [s, setS] = useState<CronSettingsDTO | null>(null);
  const load = () => api<CronSettingsDTO>("/settings/cron").then(setS).catch((e) => toast.error(e.message));
  useEffect(() => {
    load();
  }, []);
  const url = `${window.location.origin}/api/cron/tick`;
  async function regen() {
    if (s?.token && !window.confirm(t("schedules.afterRegeneratingTheOldToken"))) return;
    try {
      await api("/settings/cron/token", { method: "POST", body: {} });
      load();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }
  const copy = (text: string) => navigator.clipboard.writeText(text).then(() => toast.success(t("common.copied")));
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("schedules.schedulerTriggerSource")}</CardTitle>
        <CardDescription>
          {t("schedules.netlifyTheBuiltInScheduled")} <code>cron-worker/</code> {t("schedules.andTheDeploymentDocsOr")} <code>POST</code> {t("schedules.requestToTheUrlBelow")} <code>Authorization: Bearer &lt;token&gt;</code>{t("common.period")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        <div className="flex items-center gap-2"><code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1">{url}</code><Button size="icon" variant="ghost" aria-label={t("schedules.copyUrl")} onClick={() => copy(url)}><Copy /></Button></div>
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1">{s?.token ?? t("schedules.notGeneratedYet")}</code>
          {s?.token && <Button size="icon" variant="ghost" aria-label={t("schedules.copyToken")} onClick={() => copy(s.token!)}><Copy /></Button>}
          <Button size="sm" variant="outline" onClick={regen}><RefreshCw /> {s?.token ? t("schedules.regenerate") : t("common.generateToken")}</Button>
        </div>
        <p className="text-xs text-muted-foreground">{t("schedules.lastTrigger")}{s?.lastTickAt ? t("common.withDetail", { text: fmt(s.lastTickAt), detail: s.lastTickSource }) : t("schedules.never")}</p>
      </CardContent>
    </Card>
  );
}
