/**
 * subagent [read]: delegates a self-contained research task to a fresh, isolated context with the run's model.
 * The sub-agent only gets read-only, non-interactive tools (never itself), runs at most `maxSteps` model steps inside
 * the current segment and returns just its final text, keeping the parent's context small.
 */
import { AssistantBuilder, streamChat } from "../llm";
import type { Message, Part } from "../../../shared/src/index";
import { ToolDeferred, type Tool } from "../agent/tools";
import { assertSpendAllowed, recordLlmUsage } from "../usage";
import { DEFAULT_LOCALE, LocalizedError, errorText, lmsg, localizeStatic, pt, pz, type Locale } from "../i18n";

const MAX_STEPS_CAP = 8;
const MIN_MS = 15_000;
const SYSTEM = pz("prompt.tools.subagent.youAreASubAgent");

export const subagentTool: Tool = {
  name: "subagent",
  description: pz("prompt.tools.subagent.dispatchASubAgentFor"),
  parameters: {
    type: "object",
    properties: {
      task: { type: "string", description: pz("prompt.tools.subagent.completeSelfContainedTaskDescription") },
      maxSteps: { type: "integer", description: pz("prompt.tools.subagent.maximumModelSteps18") },
    },
    required: ["task"],
  },
  risk: "read",
  nonIdempotent: true,
  async execute(args, ctx) {
    const task = typeof args?.task === "string" ? args.task.trim() : "";
    if (!task) throw new LocalizedError(lmsg("prompt.tools.subagent.taskCanTBeEmpty"));
    if (!ctx.model || !ctx.registry) throw new LocalizedError(lmsg("prompt.tools.subagent.theSubAgentCouldnT"));
    if (ctx.deadline !== undefined && ctx.deadline - Date.now() < MIN_MS) throw new ToolDeferred();
    const maxSteps = Math.min(MAX_STEPS_CAP, Math.max(1, Number(args?.maxSteps) || 5));
    const reg = ctx.registry;
    const allowed = (t: Tool) => t.risk === "read" && !t.interactive && !t.clientSide && !t.needsAgents && t.name !== "subagent" && (!t.projectOnly || !!ctx.projectId);
    const defs = reg.defs(allowed, ctx.locale);
    const messages: Message[] = [{ role: "user", parts: [{ type: "text", text: task }] }];
    let final = "";
    for (let step = 1; step <= maxSteps; step++) {
      if (ctx.signal.aborted) throw new LocalizedError(lmsg("prompt.common.aborted"));
      if (ctx.deadline !== undefined && ctx.deadline - Date.now() < 5_000) throw new ToolDeferred();
      const last = step === maxSteps;
      await assertSpendAllowed(ctx.database); // throws SpendCapError → tool error with the cap message
      const b = new AssistantBuilder();
      for await (const ev of streamChat(ctx.model.cfg, { model: ctx.model.model, system: ctx.locale ? localizeStatic(ctx.locale, SYSTEM) : SYSTEM, messages, tools: last ? [] : defs }, { signal: ctx.signal, locale: ctx.locale })) b.push(ev);
      if (b.error) {
        if (b.error.code === "aborted") throw new ToolDeferred();
        throw new LocalizedError(lmsg("prompt.tools.subagent.subAgentModelError", { message: b.error.message }));
      }
      if (b.usage) {
        await recordLlmUsage(ctx.database, { providerId: ctx.model.providerId, model: ctx.model.model, modelRowId: ctx.model.modelRowId, runId: ctx.runId, conversationId: ctx.conversationId, usage: b.usage });
      }
      const msg = b.message();
      messages.push(msg);
      const calls = msg.parts.filter((p): p is Extract<Part, { type: "tool_call" }> => p.type === "tool_call");
      final = msg.parts.filter((p) => p.type === "text").map((p: any) => p.text).join("").trim();
      if (!calls.length) return { result: final || pt(ctx.locale, "prompt.tools.subagent.theSubAgentProducedNo"), steps: step };
      const results: Part[] = [];
      for (const c of calls) {
        const tool = reg.get(c.name);
        let result: unknown, isError = false;
        if (!tool || !allowed(tool)) { result = pt(ctx.locale, "prompt.tools.subagent.theSubAgentMayNot", { name: c.name }); isError = true; }
        else {
          try { result = await tool.execute(c.args, { ...ctx, callId: `${ctx.callId}:${c.id}` }); }
          catch (e) {
            if (e instanceof ToolDeferred) throw e;
            if (ctx.signal.aborted) throw new ToolDeferred();
            result = pt(ctx.locale, "prompt.common.toolFailed", { error: errorText(ctx.locale ?? DEFAULT_LOCALE, e) }); isError = true;
          }
        }
        const text = JSON.stringify(result);
        results.push({ type: "tool_result", callId: c.id, name: c.name, result: text.length > 20_000 ? text.slice(0, 20_000) + pt(ctx.locale, "prompt.tools.subagent.truncated") : result, ...(isError ? { isError: true } : {}) });
      }
      messages.push({ role: "tool", parts: results });
    }
    return { result: final || pt(ctx.locale, "prompt.tools.subagent.theSubAgentReachedIts"), steps: maxSteps };
  },
};
