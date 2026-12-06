import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import {
  collapseSystemMessages, contentText, createAssistantMessageEventStream, createProvider, getCurrentSystemPrompt,
  getCurrentTools, type Api, type AssistantMessage, type JsonObject, type Model, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { destination, MANAGED_PROVIDER, type Destination } from "./managed-authority.ts";

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const maxBody = 2 * 1024 * 1024;
const api = "openai-completions";
export type SendFence = { begin(advertised: readonly string[]): void; returned(): void; interrupted(): void };

export function pinnedModel(target: Destination): Model<typeof api> {
  return { id: target.model, name: target.model, provider: MANAGED_PROVIDER, api, baseUrl: target.url,
    reasoning: false, input: ["text"], contextWindow: 32_000, maxTokens: 4096, cost };
}
function toRequest(context: TranscriptContext, model: string) {
  const messageList: unknown[] = [];
  const system = getCurrentSystemPrompt(context.messages);
  if (system) messageList.push({ role: "system", content: system });
  for (const m of collapseSystemMessages(context).messages) {
    if (m.role === "system") continue;
    if (m.role === "user") messageList.push({ role: "user", content: contentText(m.content) });
    if (m.role === "toolResult") messageList.push({ role: "tool", tool_call_id: m.toolCallId, content: contentText(m.content) });
    if (m.role === "assistant" && !["error", "aborted"].includes(m.stopReason)) {
      const calls = m.content.filter(b => b.type === "toolCall").map(b => ({ id: b.id, type: "function",
        function: { name: b.name, arguments: JSON.stringify(b.arguments) } }));
      messageList.push({ role: "assistant", content: contentText(m.content) || null, ...(calls.length ? { tool_calls: calls } : {}) });
    }
  }
  const tools = getCurrentTools(context.messages).map(t => ({ type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters } }));
  return { advertised: tools.map(tool => tool.function.name),
    body: JSON.stringify({ model, messages: messageList, max_tokens: 4096, stream: false, ...(tools.length ? { tools } : {}) }) };
}
function post(url: URL, key: string | undefined, body: string, fence: Pick<SendFence, "returned"> & { begin(): void }, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    // This and request() are the only network handoff. No redirects, global
    // proxy dispatcher, credential lookups, retries, or model-level overrides.
    fence.begin();
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, { agent: false, rejectUnauthorized: true, method: "POST", signal,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
        ...(key ? { Authorization: `Bearer ${key}` } : {}) } }, res => {
      let size = 0;
      const parts: Buffer[] = [];
      res.on("error", () => reject(new Error("The pinned model response was interrupted.")));
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBody) res.destroy(new Error("Model response exceeded the bound."));
        else parts.push(chunk);
      });
      res.on("end", () => {
        try { fence.returned(); } catch (err) { reject(err); return; }
        if (res.statusCode !== 200) reject(new Error(`The pinned endpoint returned HTTP ${res.statusCode}. No redirect or retry was attempted.`));
        else resolve(Buffer.concat(parts).toString());
      });
    });
    req.on("error", () => reject(new Error("No complete response from the pinned endpoint. The request may already have been sent.")));
    req.end(body);
  });
}

type Completion = { choices?: { finish_reason?: string; message?: { content?: unknown; tool_calls?: {
  id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown };
}[] } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };

export function pinnedTransport(target: Destination, key: string | undefined) {
  const fixed = destination(target.url, target.model);
  if (key !== undefined && !/^[\x21-\x7e]{1,4096}$/.test(key)) throw new Error("Expected a literal model API key, not an auth helper.");
  if (key?.startsWith("!")) throw new Error("Executable API-key configuration is not supported.");
  const url = new URL(fixed.url);
  return (selected: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions | undefined, fence: SendFence) => {
    const events = createAssistantMessageEventStream();
    const message: AssistantMessage = { role: "assistant", api, provider: MANAGED_PROVIDER, model: fixed.model,
      content: [], stopReason: "stop", timestamp: Date.now(), usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } } };
    void (async () => {
      try {
        if (selected.id !== fixed.model || selected.provider !== MANAGED_PROVIDER || selected.api !== api || selected.baseUrl !== fixed.url) {
          throw new Error("Model destination changed; no send admitted.");
        }
        const { body, advertised } = toRequest(context, fixed.model);
        if (Buffer.byteLength(body) > maxBody) throw new Error("Managed model context exceeds the request bound.");
        const timeout = AbortSignal.timeout(120_000);
        const signal = options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
        events.push({ type: "start", partial: message });
        let admitted = false, returned = false;
        let response: string;
        try {
          response = await post(url, key, body, {
            begin() { fence.begin(advertised); admitted = true; },
            returned() { fence.returned(); returned = true; },
          }, signal);
        } catch (err) {
          if (admitted && !returned) fence.interrupted();
          throw err;
        }
        const payload = JSON.parse(response) as Completion;
        const output = payload.choices?.[0], reply = output?.message;
        if (!reply || !["stop", "length", "tool_calls"].includes(output.finish_reason ?? "")) throw new Error("Unexpected Chat Completions reply.");
        const calls = reply.tool_calls ?? [];
        if (!Array.isArray(calls) || calls.length > 16) throw new Error("Unexpected tool calls in the model reply.");
        const ids = new Set<string>();
        const parsed = calls.map(call => {
          const { id, function: fn } = call;
          if (call.type !== "function" || typeof id !== "string" || !/^[\w-]{1,128}$/.test(id) || ids.has(id) ||
              typeof fn?.name !== "string" || !/^[\w-]{1,64}$/.test(fn.name) || typeof fn.arguments !== "string") {
            throw new Error("Malformed model tool call.");
          }
          ids.add(id);
          const args = JSON.parse(fn.arguments) as JsonObject;
          if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Expected JSON object tool arguments.");
          return { type: "toolCall" as const, id, name: fn.name, arguments: args };
        });
        // Validate the entire reply before publishing tool calls to either runtime.
        if (Boolean(parsed.length) !== (output.finish_reason === "tool_calls")) throw new Error("Model did not finish its tool calls.");
        if (typeof reply.content === "string" && reply.content) {
          const content = { type: "text" as const, text: "" };
          message.content.push(content);
          events.push({ type: "text_start", contentIndex: 0, partial: message });
          content.text = reply.content;
          events.push({ type: "text_delta", contentIndex: 0, delta: content.text, partial: message });
          events.push({ type: "text_end", contentIndex: 0, content: content.text, partial: message });
        }
        for (const call of parsed) {
          const contentIndex = message.content.length;
          message.content.push(call);
          events.push({ type: "toolcall_start", contentIndex, partial: message });
          events.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: message });
        }
        const safeCount = (n?: number) => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? Math.min(n, 1_000_000) : 0;
        message.usage.input = safeCount(payload.usage?.prompt_tokens);
        message.usage.output = safeCount(payload.usage?.completion_tokens);
        message.usage.totalTokens = message.usage.input + message.usage.output;
        message.stopReason = parsed.length ? "toolUse" : output.finish_reason === "length" ? "length" : "stop";
        events.push({ type: "done", reason: message.stopReason, message });
      } catch (err) {
        message.content = [];
        message.stopReason = options?.signal?.aborted ? "aborted" : "error";
        message.errorMessage = err instanceof SyntaxError ? "Invalid Chat Completions JSON." : (err as Error).message;
        events.push({ type: "error", reason: message.stopReason, error: message });
      } finally { events.end(); }
    })();
    return events;
  };
}

export function managedProvider(target: Destination, stream: ReturnType<typeof pinnedTransport>, fence: () => SendFence) {
  const run = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => stream(model, context, options, fence());
  return createProvider({ id: MANAGED_PROVIDER, baseUrl: target.url, models: [pinnedModel(target)],
    // The pinned transport owns the literal credential. Pi cannot resolve or
    // override either the credential or its destination from a profile.
    auth: { apiKey: { name: "Managed destination", resolve: async () => ({ auth: { apiKey: "pinned-transport" } }) } },
    api: { stream: run, streamSimple: run } });
}
