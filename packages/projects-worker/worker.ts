import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context, type Context } from "@earendil-works/chord/context";
import type { JsonRepresentation, JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import {
  configure, createRegistry, defineDoc, defineExtension, defineSignal, defineTask, defineTool,
  GenerationTask, Harness, hook, hookTask, LiveDoc,
  type Conversation, type EntryId, type HarnessOptions, type JsonObject, type LiveState, type SubmissionId, type TaskId,
  type ToolExecutionApi, type ToolExecutionResult, type ToolPark, type ToolRegistration, type Tx,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { canonical, digest, workspace, POLICY, RESEARCH_POLICY, researchTarget, text, validateAuthorization, validateResearch } from "./durable-protocol.ts";

import type {
  CommandReceipt, Effect, Handback, Question, ResearchTarget, WorkerCommand, WorkerScope, WorkerView,
} from "./protocol-types.ts";

type WorkerState = {
  rev: number; scope: JsonRepresentation<WorkerScope> | null; run: { id: string; submission: SubmissionId } | null;
  question: Question | null; effect: Effect | null; stop: string | null;
  commands: Record<string, CommandReceipt>; handbacks: Record<string, Handback>;
};
type WorkerOptions = {
  models: Models & { hasConfiguredAuth?: (provider: string) => boolean };
  effectBoundary?: ((tool: string) => void | Promise<void>) | undefined;
  checkApproved?: (id: string) => void;
  checkFull?: (tool: string) => void;
  checkResearch?: (scope: WorkerScope) => ResearchTarget | undefined;
  now?: () => number;
  onReport?: HarnessOptions["onReport"];
};

const State = defineDoc<WorkerState>({
  kind: "projects.worker", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ rev: 0, scope: null, run: null, question: null, effect: null, stop: null, commands: {}, handbacks: {} }),
  checkpointWhen: () => false,
});
const Decision = defineSignal({ name: "projects.decision", version: 1, schema: obj({ command: str() }) });
const result = (message: string): ToolExecutionResult => ({ output: [{ type: "text", text: message }] });
const bump = (s: WorkerState) => { s.rev += 1; };
const terminal = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const abort = { status: "terminal", outcome: { status: "aborted" } } as const;
const isRun = (live: LiveState, s: WorkerState) => s.run && live.run?.inputs[0] === s.run.submission;
async function finishEffect(s: WorkerState, tx: Tx) {
  if (!s.effect) return;
  const record = await tx.task(s.effect.task);
  if (record?.state.status === "terminal" && record.state.outcome.status === "completed") {
    s.effect = null;
    bump(s);
  }
}
const requireWorkspace = (scope: WorkerScope) => {
  if (canonical(workspace(scope.cwd)) !== canonical(scope.workspace)) throw new Error("The approved checkout has changed.");
};

// Do not put steering into Durable's inbox: its final boundary can promote a
// native steer to another run. Only the current generation's post-tool task
// can place it. A plain final answer never executes this task.
const SteerBoundary = defineTask<{ generation: TaskId }, { phase: "apply" }, null>({
  name: "projects.steer-boundary", version: 1, initial: () => ({ phase: "apply" }),
  phases: {
    apply: (task, api, ctx) => api.commit(async (tx) => {
      const s = await tx.doc(State, task.conversationId);
      const live = await tx.doc(LiveDoc, task.conversationId);
      if (!isRun(live, s) || s.stop || live.run!.taskId !== task.input.generation) return terminal;
      for (const c of Object.values(s.commands)) {
        if (c.kind !== "steer" || c.state !== "queued" || c.run !== s.run!.id) continue;
        await tx.appendEntry(task.conversationId, { kind: "projects.steer", model: [{ role: "user", content: c.text!, timestamp: api.now() }] });
        c.state = "applied";
        delete c.text;
        bump(s);
      }
      return terminal;
    }, ctx),
  },
  abort: (_task, api, ctx) => api.commit(() => abort, ctx),
});

export async function openWorker(file: string, scope: WorkerScope,
  { models, effectBoundary = async () => {}, checkApproved = () => {}, checkFull, checkResearch, now = Date.now, onReport }: WorkerOptions) {
  const grant = scope.research === undefined ? undefined : validateResearch(scope.research);
  if (scope.policy !== (grant ? RESEARCH_POLICY : POLICY) || (grant && (scope.mode !== "read-only" || scope.authorization || !checkResearch ||
      !scope.target || canonical(scope.target) !== canonical(researchTarget(scope.target))))) {
    throw new Error("Unsupported worker policy or missing research authority.");
  }
  const authorization = scope.authorization && validateAuthorization(scope.authorization);
  if (authorization && scope.mode !== "normal") throw new Error("Invalid worker authorization mode.");
  const full = authorization?.mode === "full";
  let armed = false;
  let admitting: Promise<void> | undefined;
  let root: Conversation;
  let serial: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>) => {
    const p = serial.then(fn);
    serial = p.catch(() => {});
    return p;
  };
  const registry = createRegistry();
  async function decide<C extends JsonValue>(kind: Question["kind"], name: string, input: unknown, api: ToolExecutionApi<JsonValue, C>, ctx: Context):
    Promise<{ park: ToolPark<C>; decision?: never } | { decision: NonNullable<Question["decision"]>; park?: never }> {
    requireWorkspace(scope);
    const args = JSON.parse(canonical(input)) as JsonObject;
    if (kind === "question") text(args.note, 1500);
    if (Buffer.byteLength(JSON.stringify(args)) > 65536) throw new Error("Arguments are too large for exact approval.");
    const argsHash = digest(args);
    const q = await api.commit(async tx => {
      const s = await tx.doc(State, api.conversationId);
      await finishEffect(s, tx);
      if (!s.run || s.stop || s.effect) throw new Error("Worker has no authorized running scope or an effect is uncertain.");
      if (s.question?.task !== api.taskId) {
        bump(s);
        const createdAt = now();
        s.question = { id: randomUUID(), revision: s.rev, task: api.taskId, run: s.run.id,
          kind, name, args, argsHash, scopeHash: digest(scope), policy: POLICY, createdAt,
          deadline: createdAt + (kind === "permission" ? 15 * 60_000 : 7 * 24 * 60 * 60_000), decision: null };
      }
      return JSON.parse(JSON.stringify(s.question)) as Question;
    }, ctx);
    const signal = await api.readSignal(Decision, q.id, ctx);
    if (q.policy !== POLICY || q.argsHash !== argsHash || q.scopeHash !== digest(scope) || (kind === "permission" && q.deadline <= now()) || signal?.kind === "expired") {
      throw new Error("Decision expired or scope changed.");
    }
    if (!signal) return { park: { kind: "sleep", signals: [Decision.key(q.id)], until: q.deadline } };
    if (signal.value.command !== q.decision?.command || (kind === "permission" && !q.decision?.allow)) throw new Error("Not approved.");
    return { decision: q.decision! };
  }
  function requireResearchRun(s: WorkerState, live: LiveState) {
    if (!armed || !isRun(live, s) || s.stop || s.effect || canonical(s.scope) !== canonical(scope)) {
      throw new Error("No authorized active research run.");
    }
    return checkResearch!(scope);
  }
  const authorizeResearch = (api: ToolExecutionApi, ctx: Context) => api.commit(async tx => {
    const s = await tx.doc(State, api.conversationId);
    const live = await tx.doc(LiveDoc, api.conversationId);
    requireResearchRun(s, live);
  }, ctx);
  const report = defineTool({
    name: "project_report", description: "Park for a specific human decision, or save a short handback with evidence and unresolved work. Projects can bring actionable updates to the attached coordinator.",
    callers: ["model"], replay: "safe", parameters: obj({ state: str(), note: str() }),
    async execute({ state, note }, api, ctx) {
      if (grant) await authorizeResearch(api, ctx);
      const body = text(note, 1500);
      if (state === "needs-you") {
        const { park, decision } = await decide("question", "project_report", { state, note }, api, ctx);
        if (park) return park;
        return result(`Human answer in the original worker scope:\n${decision.answer}`);
      }
      if (state !== "ready" && state !== "done" && state !== "clear") throw new Error("Use needs-you, ready, done, or clear.");
      await api.commit(async (tx) => {
        const s = await tx.doc(State, api.conversationId);
        if (!Object.hasOwn(s.handbacks, api.taskId)) {
          const live = await tx.doc(LiveDoc, api.conversationId);
          if (!isRun(live, s) || s.stop) throw new Error("The reporting run is no longer current.");
          s.handbacks[api.taskId] = { id: randomUUID(), state, note: body, run: s.run!.id,
            submission: s.run!.submission, createdAt: now() };
          bump(s);
        }
      }, ctx);
      return result("Handback saved. Projects can deliver it after this run settles successfully.");
    },
  });
  const guardedEffect = <P extends object, D extends JsonValue, C extends JsonValue>(
    tool: ToolRegistration<P, D, C>,
  ) => defineTool<P, D, C>({
    // Even with full assignment authority, commit an effect marker before
    // each invocation; a restart must not repeat uncertain effects.
    ...tool, callers: ["model"], replay: "safe",
    async execute(args, api, ctx) {
      requireWorkspace(scope);
      if (!full) {
        const { park } = await decide("permission", tool.name, args, api, ctx);
        if (park) return park;
      }
      await api.commit(async tx => {
        const s = await tx.doc(State, api.conversationId);
        if (full) await finishEffect(s, tx);
        if (!s.run || s.stop || s.effect) throw new Error("Worker has no authorized running scope or an effect is uncertain.");
        const q = s.question;
        if (full) {
          if (!checkFull) throw new Error("The host has not authorized full-access effects.");
          checkFull(tool.name);
        } else {
          if (q?.task !== api.taskId || q.run !== s.run.id || q.name !== tool.name || q.scopeHash !== digest(scope) ||
              q.policy !== POLICY || q.argsHash !== digest(args) || q.deadline <= now() || q.decision?.allow !== true) {
            throw new Error("Exact authorization is missing, expired, or out of scope.");
          }
          checkApproved(q.decision!.command);
        }
        s.effect = { task: api.taskId, question: full ? randomUUID() : q!.id, name: tool.name, run: s.run.id };
        bump(s);
      }, ctx);
      ctx.abortSignal?.throwIfAborted();
      requireWorkspace(scope);
      const out = await tool.execute(args, api, ctx);
      // Tests can kill the process at the real effect/result boundary. No
      // retry or success acknowledgment is made here, even on shell errors.
      await effectBoundary(tool.name);
      return out;
    },
  });
  const writeTools = [guardedEffect(createWriteTool()), guardedEffect(createEditTool()), guardedEffect(createBashTool())]
    .filter(tool => !authorization || authorization.tools.includes(tool.name));
  const research = grant && (await import("./research.ts")).createResearch(grant, authorizeResearch);
  const installed = [...(research?.inputTools ?? [defineTool({ ...createReadTool(), callers: ["model"] })]), report,
    ...(scope.mode === "normal" ? writeTools : [])];
  if (research) registry.install(research.codemode);
  registry.install(defineExtension({ name: "projects-worker", tools: installed, tasks: [SteerBoundary], hooks: [
    hook(GenerationTask, { afterTools: (_a, _r, api) => ({ tasks: [hookTask(SteerBoundary, { generation: api.taskId })] }) }),
  ] }));
  const env = research ? undefined : new NodeExecutionEnv({ cwd: scope.cwd });
  let harness: Harness;
  // Durable can schedule as soon as root.admit commits. The model transport
  // waits for the board fence even in that window. Advisory hooks cannot be
  // used here: the harness reports hook exceptions and continues the request.
  const researchModels = grant && {
    getModel: models.getModel.bind(models), getAuth: models.getAuth.bind(models),
    streamSimple(...[model, input, options]: Parameters<Models["streamSimple"]>) {
      let op: Promise<ReturnType<Models["streamSimple"]>> | undefined;
      const request = () => op ??= (async () => {
        await admitting;
        const live = await harness.snapshot(LiveDoc, root.id, context);
        const s = await harness.snapshot(State, root.id, context);
        const approved = requireResearchRun(s!, live!);
        if (canonical(researchTarget(model)) !== canonical(approved)) throw new Error("The research model destination changed.");
        options?.signal?.throwIfAborted();
        return models.streamSimple(model, input, options);
      })();
      return { async *[Symbol.asyncIterator]() { yield* await request(); }, async result() { return (await request()).result(); } };
    },
    fetchDeferred() { throw new Error("Deferred model fetch is disabled for research."); },
    cancelDeferred() { throw new Error("Deferred model cancellation is disabled for research."); },
  };
  try {
    harness = await Harness.open(await openNodeSqliteStorage(file), {
      // Research deliberately has no general-purpose model API. The harness uses only this fenced stream path.
      models: researchModels ? researchModels as unknown as Models : models, registry, now,
      ...(onReport ? { onReport } : {}), env: () => { requireWorkspace(scope); return env; },
      settings: { compaction: { enabled: false }, retry: { enabled: false }, stream: { maxRetries: 0 }, toolExecution: "sequential" },
    }, context);
    root = await harness.root(context, { init: async (tx, id) => { (await tx.doc(State, id)).scope = scope as JsonRepresentation<WorkerScope>; } });
    if (canonical((await harness.snapshot(State, root.id, context))?.scope) !== canonical(scope)) throw new Error("Worker store binding does not match the registry.");
    // root() initialized both documents before the handle is exposed.
    const read = async () => (await harness.snapshot(State, root.id, context))!;
    const live = async () => (await harness.snapshot(LiveDoc, root.id, context))!;
    const getTask = (id: TaskId) => harness.getTask(id, context);
    const lookup = async (id: string) => (await read()).commands[id] ?? null;
    const refresh = () => root.commit(async tx => {
      const s = await tx.doc(State, root.id);
      const current = await tx.doc(LiveDoc, root.id);
      await finishEffect(s, tx);
      if (s.run && !isRun(current, s)) {
        for (const c of Object.values(s.commands)) {
          if (c.run !== s.run.id || c.state !== "queued" || c.kind !== "steer") continue;
          c.state = "expired";
          delete c.text;
          bump(s);
        }
      }
    }, context);
    const start = async (tx: Tx, s: WorkerState, id: string, body: string) => {
      const submission = await root.admit(tx, { type: "input", content: body, requestId: id, whenBusy: "reject" });
      s.run = { id, submission };
    };
    function expireQueued(s: WorkerState) {
      for (const c of Object.values(s.commands)) {
        if (c.state === "queued") { c.state = "expired"; delete c.text; }
      }
    }
    const stopRun = async (id: string) => {
      await root.abort(context); // No other logical run can enter under the host lane.
      await root.commit(async tx => {
        const s = await tx.doc(State, root.id);
        if (s.stop !== id) throw new Error("Stop intent changed.");
        s.commands[id]!.state = "applied";
        s.stop = null;
        expireQueued(s);
        bump(s);
      }, context);
      armed = false;
    };
    async function admit(command: WorkerCommand, checkScope = () => {}, beforeResearchStart?: (receipt: CommandReceipt) => Promise<void>) {
      const { id, kind, expected, data } = command;
      const hash = digest(command);
      const old = await lookup(id);
      if (old) {
        if (hash !== old.hash) throw new Error("Command ID is already bound to different intent.");
        return old;
      }
      if (kind !== "stop" && kind !== "recover") requireWorkspace(scope);
      const before = await read();
      if (grant && kind !== "stop" && !(kind === "recover" && data.action === "discard")) {
        const current = models.getModel(scope.target!.provider, scope.target!.id);
        if (!current || canonical(researchTarget(current)) !== canonical(scope.target)) throw new Error("The research model destination changed.");
      }
      if (kind === "dispatch") {
        const selected = models.getModel(data.model.provider, data.model.modelId);
        if (grant && (data.scopeHash !== digest(scope) || !beforeResearchStart || !selected ||
            canonical(researchTarget(selected)) !== canonical(scope.target))) throw new Error("No matching research dispatch.");
        if (before.rev !== 0 || before.run || !selected ||
          (models.hasConfiguredAuth && !models.hasConfiguredAuth(data.model.provider))) throw new Error("Worker model/access configuration unavailable; nothing started.");
        // Configuration does not schedule and dispatch is the only command
        // that creates this binding. Repeating after a crash is inert.
        await root.commit(tx => configure(tx, root.id, { cwd: scope.cwd, model: data.model, ...(data.thinkingLevel !== undefined ? { thinkingLevel: data.thinkingLevel } : {}),
          instructions: "Work only on the delegated brief in the approved workspace and access. Ask via project_report(needs-you); report concrete checks, results and unresolved work via project_report(ready/done). Never delegate." }), context);
      }
      const receipt = await root.commit(async tx => {
        const s = await tx.doc(State, root.id);
        const current = await tx.doc(LiveDoc, root.id);
        const active = isRun(current, s) ? s.run!.id : null;
        if (expected.rev !== s.rev || expected.run !== active) throw new Error("Worker or run changed. Refresh and approve again.");
        if (s.stop && kind !== "recover") throw new Error("Stop was admitted before disconnect. Explicit recovery is required.");
        if (s.effect && (!armed || !active) && !["stop", "recover"].includes(kind)) throw new Error("An external effect may already have happened. Recover explicitly.");
        if (active && !armed && !["answer", "decide", "stop", "recover"].includes(kind)) throw new Error("Run is paused after a host restart. Recover explicitly.");
        checkScope();
        const r: CommandReceipt = { id, worker: scope.id, kind, hash, state: "applied", run: active };
        if (kind === "dispatch" || kind === "send" || (kind === "follow-up" && !active)) {
          if (active) throw new Error("Use explicit steer or follow-up while working.");
          if (Object.values(s.commands).some(c => c.state === "queued")) throw new Error("A pending follow-up must settle or be explicitly recovered first.");
          await start(tx, s, id, text(data.text, 6000));
          r.run = id;
        } else if (kind === "steer" || kind === "follow-up") {
          if (!active) throw new Error("Original run ended. Nothing sent; use Send explicitly.");
          r.state = "queued";
          r.text = text(data.text, 6000);
        } else if (["answer", "decide"].includes(kind)) {
          const q = s.question;
          if (!active || !q || q.run !== active || q.id !== expected.question || q.revision !== expected.questionRevision ||
            q.decision || q.deadline <= now() || q.policy !== POLICY || q.scopeHash !== digest(scope) || expected.decisionHash !== digest(q)) {
            throw new Error("Decision changed or expired; nothing sent.");
          }
          const t = await tx.task(q.task);
          if (t?.state.status !== "sleeping") throw new Error("The tool is not parked at that decision.");
          if (kind === "answer" && q.kind === "question") q.decision = { command: id, answer: text(data.answer, 2000) };
          else if (kind === "decide" && q.kind === "permission" && typeof data.allow === "boolean") q.decision = { command: id, allow: data.allow };
          else throw new Error("Wrong decision kind.");
          if (await tx.signal(q.task, Decision, q.id, { command: id }) !== "delivered") throw new Error("Decision was not admitted.");
        } else if (kind === "stop") {
          if (!active) throw new Error("The original run ended; nothing stopped.");
          s.stop = id;
          r.state = "accepted";
        } else if (kind === "recover") {
          if (s.effect && data.effect !== s.effect.question) throw new Error("Acknowledge the exact uncertain effect after inspecting it.");
          if ((s.effect || s.stop) && data.action !== "discard") throw new Error("Uncertain effects or a pending Stop cannot be resumed.");
          if (data.action === "discard") {
            if (s.stop) s.commands[s.stop]!.state = "applied";
            s.stop = id;
            r.state = "accepted";
          } else if (data.action !== "resume" || armed || (!active && !Object.values(s.commands).some(c => c.state === "queued"))) {
            throw new Error("No paused work to recover.");
          } else requireWorkspace(scope);
        } else throw new Error("Unsupported worker command.");
        s.commands[id] = r;
        bump(s);
        return JSON.parse(JSON.stringify(r)) as CommandReceipt;
      }, context);
      if (receipt.state === "accepted" && ["stop", "recover"].includes(kind)) {
        await stopRun(id);
        if (kind === "recover") await root.commit(async tx => { const s = await tx.doc(State, root.id); s.effect = null; bump(s); }, context);
        return (await lookup(id))!;
      }
      // The board must have its exact receipt before the first model turn.
      // Failure here fences the transport; it never triggers a retry.
      if (grant && kind === "dispatch") await beforeResearchStart!(receipt);
      if (receipt.state !== "queued") {
        armed = true;
        harness.resume();
      }
      return receipt;
    }
    return {
      submit: (command: WorkerCommand, checkScope?: () => void, beforeResearchStart?: (receipt: CommandReceipt) => Promise<void>) => exclusive(async () => {
        const latch = grant && !["stop", "recover"].includes(command.kind) && Promise.withResolvers<void>();
        if (latch) admitting = latch.promise;
        try { return await admit(command, checkScope, beforeResearchStart); }
        finally { if (latch) { admitting = undefined; latch.resolve(); } }
      }),
      receipt: lookup,
      async inspect(): Promise<WorkerView> {
        const s = await read();
        const current = await live();
        const active = isRun(current, s) ? s.run!.id : null;
        const q = s.question;
        const parked = q && q.run === active && !q.decision && q.deadline > now() && !s.stop ? await getTask(q.task) : null;
        const question = parked?.state.status === "sleeping" && !parked.abortRequested ? q : null;
        const effect = s.effect && (!active || !armed || s.stop) ? s.effect : null;
        const followUps = Object.values(s.commands).filter(r => r.kind === "follow-up" && r.state === "queued").length;
        return { rev: s.rev, run: active, question, decisionHash: question && digest(question), effect, followUps,
          paused: Boolean(!armed && (active || followUps)), stopping: Boolean(s.stop), handbacks: Object.values(s.handbacks),
          receipts: Object.entries(s.commands).filter(([, r]) => r.kind === "steer" || r.kind === "follow-up").slice(-30)
            .map(([id, r]) => ({ id, kind: r.kind, state: r.state })),
          partial: current.generation?.message ?? null, tools: current.tools ?? [], failure: current.runFailure?.reason ?? null };
      },
      // Called only for a changed host projection. LiveDoc becoming idle
      // is not enough: an aborted/failed or superseded submission is not a result.
      async settledHandback(view: WorkerView) {
        const report = view.handbacks.at(-1);
        if (grant || view.run || view.stopping || view.effect || view.failure || !report?.submission ||
            report.createdAt === undefined || report.state === "clear") return;
        return root.commit(async tx => {
          const s = await tx.doc(State, root.id);
          const current = await tx.doc(LiveDoc, root.id);
          if (current.run || s.effect || s.stop || s.run?.id !== report.run || s.run.submission !== report.submission ||
              Object.values(s.handbacks).at(-1)?.id !== report.id) return;
          if ((await tx.submission(s.run.submission))?.status === "done") return report;
        }, context);
      },
      history: async (after = 0) => (await root.entries({ order: "ascending", minEntryId: (after + 1) as EntryId }, 30, undefined, context)).items,
      tick: () => exclusive(async () => {
        await refresh();
        if (!armed) return;
        await root.commit(async tx => {
          const s = await tx.doc(State, root.id);
          const current = await tx.doc(LiveDoc, root.id);
          if (current.run || s.stop || s.effect || current.runFailure) return;
          const next = Object.entries(s.commands).find(([, r]) => r.state === "queued" && r.kind === "follow-up");
          if (!next) return;
          const [id, r] = next;
          try { requireWorkspace(scope); checkApproved(id); }
          catch {
            r.state = "expired";
            delete r.text;
            bump(s);
            return;
          }
          await start(tx, s, id, r.text!);
          r.state = "applied";
          delete r.text;
          bump(s);
        }, context);
      }),
      close: () => exclusive(async () => {
        try { await research?.close(); }
        finally { await harness.close(context); }
      }),
    };
  } catch (err) {
    try { await research?.close(); }
    finally { await harness!?.close(context); }
    throw err;
  }
}
