/** todo (the model's own task list, stored on the conversation) and ask_user (pauses the run for an answer). */
import { eq } from "drizzle-orm";
import { conversations } from "../db/schema";
import type { Tool } from "../agent/tools";
import { LocalizedError, lmsg, pz } from "../i18n";

const STATUSES = ["pending", "in_progress", "done"] as const;

export const todoTool: Tool = {
  name: "todo",
  description: pz("prompt.tools.misc.manageYourOwnTaskList"),
  risk: "read",
  parameters: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: { content: { type: "string" }, status: { type: "string", enum: [...STATUSES] } },
          required: ["content", "status"],
        },
      },
    },
  },
  targets: () => ({}),
  async execute(args, ctx) {
    const db = ctx.database.db;
    if (!Array.isArray(args?.items)) {
      const [c] = await db.select({ t: conversations.todos }).from(conversations).where(eq(conversations.id, ctx.conversationId)).limit(1);
      return { items: c?.t ?? [] };
    }
    if (args.items.length > 100) throw new LocalizedError(lmsg("prompt.tools.misc.theListCanHaveAt"));
    const items = args.items.map((i: any) => {
      const content = String(i?.content ?? "").trim().slice(0, 500);
      if (!content) throw new LocalizedError(lmsg("prompt.tools.misc.everyItemNeedsContent"));
      return { content, status: STATUSES.includes(i?.status) ? i.status : "pending" };
    });
    await db.update(conversations).set({ todos: items }).where(eq(conversations.id, ctx.conversationId));
    const done = items.filter((i: { status: string }) => i.status === "done").length;
    return { ok: true, items, progress: `${done}/${items.length}` };
  },
};

/** Executed by the agent loop itself: the run pauses (waiting_approval) until the user answers. */
export const askUserTool: Tool = {
  name: "ask_user",
  description: pz("prompt.tools.misc.askTheUserAQuestion"),
  risk: "read",
  interactive: true,
  parameters: {
    type: "object",
    properties: {
      question: { type: "string" },
      choices: { type: "array", items: { type: "string" }, maxItems: 10 },
    },
    required: ["question"],
  },
  targets: () => ({}),
  async execute() {
    throw new LocalizedError(lmsg("prompt.tools.misc.askUserIsHandledBy"));
  },
};
