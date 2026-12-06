import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { extname } from "node:path";
import type { ResearchGrant } from "./protocol-types.ts";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { obj, str } from "@earendil-works/pi-schema";
import { text } from "./durable-protocol.ts";

const TIME_MS = 5000;
let running = 0;

// Keep the deadline server-owned, even if factory options change. No VM
// storage ever crosses this conversation boundary in either direction.
class ResearchSandbox extends CodemodeSandbox {
  override start(...[code, options]: Parameters<CodemodeSandbox["start"]>) {
    return super.start(code, { ...options, store: {}, timeoutMs: Math.min(TIME_MS, options.timeoutMs ?? TIME_MS) });
  }
}

export function createResearch(grant: ResearchGrant, authorize: (api: ToolExecutionApi, ctx: Context) => Promise<void>) {
  const workerUrl = new URL(`./research-vm${extname(new URL(import.meta.url).pathname)}`, import.meta.url);
  const sandbox = new ResearchSandbox({ memoryLimitBytes: 16 * 1024 * 1024, workerUrl,
    acquireWorker() {
      if (running >= 2) throw new Error("Research script capacity reached; try later.");
      running++;
      return () => { running--; };
    } });
  const base = createCodemodeExtension({ sandbox, models: false });
  const codemode = base.tools![0]!;
  const inputs = new Map(grant.inputs.map(row => [row.id, row.text]));
  return {
    // A resumed script could receive journaled nested results without a
    // fresh authorization check. Interrupt it instead of replaying it.
    codemode: defineExtension({ ...base, tools: [defineTool({ ...codemode, replay: "unsafe",
      description: `Run bounded JavaScript over the approved text inputs only. Input IDs: ${[...inputs.keys()].join(", ")}. Call tools.research_text({id}). No filesystem, networking, model tools, or persistent script store.`,
      async execute({ code }, api, ctx) {
        await authorize(api, ctx);
        const { callable } = await api.agent(ctx);
        if (callable.length !== 1 || callable[0]!.name !== "research_text") throw new Error("Unexpected research tool registry.");
        if (Buffer.byteLength(text(code, 8192)) > 8192) throw new Error("Research script exceeds its source byte limit.");
        return codemode.execute({ code: `// @options: {"timeout_ms":${TIME_MS},"max_output_tokens":2048}\n${code}` }, api, ctx);
      },
    })] }),
    inputTools: [defineTool({
      name: "research_text", description: "Read a captured input by approved ID, never a file path.",
      parameters: obj({ id: str() }), callers: ["tools"], replay: "safe",
      async execute(args, api, ctx) {
        await authorize(api, ctx);
        const content = Object.keys(args).length === 1 && inputs.get(args.id);
        if (typeof content !== "string") throw new Error("Unknown approved research input.");
        return { output: [{ type: "text", text: content }] };
      },
    })],
    close: () => sandbox.close(),
  };
}
