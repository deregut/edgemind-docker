/**
 * Provider-independent request normalization driven by model capability flags:
 *  - no vision  → image parts become a short text note
 *  - file parts → extracted text inlined; PDFs kept only with `pdf` capability; images → image parts
 *  - no tools   → tools dropped and past tool_call/tool_result parts flattened to text
 *  - reasoning parts from another protocol (signatures would be rejected) are dropped
 *  - no reasoning capability → request.reasoning removed
 */
import type { ChatRequest, LlmProtocol, Message, ModelCapabilities, Part } from "../../../shared/src/index";
import { resultToString } from "./types";
import { pt, type Locale } from "../i18n";

const TEXT_MIME = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|toml|x-sh|sql|csv))/;

export function decodeBase64Text(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function normalizePart(p: Part, caps: ModelCapabilities, protocol: LlmProtocol, locale?: Locale): Part[] {
  switch (p.type) {
    case "image":
      if (caps.vision === false) return [{ type: "text", text: pt(locale, "prompt.llm.prepare.imageNotSentThisModel") }];
      return [p];
    case "file": {
      if (p.text !== undefined) return [{ type: "text", text: pt(locale, "prompt.llm.prepare.file", { name: p.name, text: p.text }) }];
      if (p.mime.startsWith("image/") && (p.data || p.url)) {
        return normalizePart({ type: "image", mime: p.mime, data: p.data, url: p.url }, caps, protocol, locale);
      }
      if (p.data && TEXT_MIME.test(p.mime)) return [{ type: "text", text: pt(locale, "prompt.llm.prepare.file", { name: p.name, text: decodeBase64Text(p.data) }) }];
      if (p.mime === "application/pdf" && p.data && caps.pdf) return [p];
      return [{ type: "text", text: pt(locale, "prompt.llm.prepare.attachmentItsContentWasNot", { name: p.name, mime: p.mime }) }];
    }
    case "reasoning": {
      const owner = p.providerMeta?.protocol;
      if (owner && owner !== protocol) return [];
      return [p];
    }
    default:
      return [p];
  }
}

function flattenTools(m: Message, locale?: Locale): Message {
  const parts: Part[] = m.parts.map((p): Part => {
    if (p.type === "tool_call") return { type: "text", text: pt(locale, "prompt.llm.prepare.calledTool", { name: p.name, args: resultToString(p.args) }) };
    if (p.type === "tool_result") return { type: "text", text: pt(locale, "prompt.llm.prepare.toolResult", { name: p.name, isError: p.isError ? pt(locale, "prompt.common.error2") : "", result: resultToString(p.result) }) };
    return p;
  });
  return { role: m.role === "tool" ? "user" : m.role, parts };
}

/** `locale`: language of the placeholder text injected for the model (absent = zh-TW, the text earlier versions sent). */
export function prepareRequest(req: ChatRequest, caps: ModelCapabilities, protocol: LlmProtocol, locale?: Locale): ChatRequest {
  let messages = req.messages.map((m) => ({ role: m.role, parts: m.parts.flatMap((p) => normalizePart(p, caps, protocol, locale)) }));
  const out: ChatRequest = { ...req, messages };
  if (caps.tools === false) {
    delete out.tools;
    delete out.toolChoice;
    delete out.parallelToolCalls;
    messages = messages.map((m) => flattenTools(m, locale));
    out.messages = messages;
  }
  if (!out.tools?.length) {
    delete out.tools;
    delete out.toolChoice;
    delete out.parallelToolCalls;
  }
  if (!caps.reasoning) delete out.reasoning;
  // Drop messages that became empty (e.g. only foreign reasoning).
  out.messages = out.messages.filter((m) => m.parts.length > 0);
  return out;
}

/** Effort → token budget for budget-based thinking (Anthropic / Gemini). */
export function effortBudget(effort: string | undefined, explicit?: number): number {
  if (explicit && explicit > 0) return explicit;
  switch (effort) {
    case "minimal":
      return 1024;
    case "low":
      return 2048;
    case "high":
      return 24576;
    default:
      return 8192;
  }
}
