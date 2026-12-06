import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { obj, str, type Schema } from "@earendil-works/pi-schema";
import {
  configure, createRegistry, defineDoc, defineExtension, defineSignal, defineTask, defineTool,
  GenerationTask, Harness, hook, hookTask, LiveDoc,
  type Conversation, type LiveState, type SubmissionId, type TaskId, type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { canonical, digest, workspace, text } from "./durable-protocol.ts";
import { MANAGED_POLICY, nativeTools, subset, type NativeTool } from "./managed-authority.ts";
import { managedTools, runManagedTool, UncertainManagedEffect } from "./managed-tools.ts";
import type { CommandReceipt, Handback, Question, WorkerCommand, WorkerScope, WorkerView } from "./protocol-types.ts";

type State = {
  rev: number; scope: WorkerScope | null; run: { id: string; submission: SubmissionId } | null;
  question: Question | null; commands: Record<string, CommandReceipt>; handback: Handback | null;
};
type WorkerOptions = {
  models: Models;
  effectBoundary?: ((tool: string) => void | Promise<void>) | undefined;
  managed: {
    check(): void;
    begin(task: string, tool: NativeTool, detail: string): void;
    complete(task: string): void;
    interrupted(reason: string): void;
    stream(...args: Parameters<Models["streamSimple"]>): ReturnType<Models["streamSimple"]>;
  };
  now?: () => number;
};

const State = defineDoc<State>({
  kind: "projects.managed-worker", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ rev: 0, scope: null, run: null, question: null, commands: {}, handback: null }),
  checkpointWhen: () => false,
});
const Decision = defineSignal({ name: "projects.managed-answer", version: 1, schema: obj({ command: str() }) });
const result = (message: string): ToolExecutionResult => ({ output: [{ type: "text", text: message }] });
const terminal = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const isRun = (live: LiveState, s: State) => s.run && live.run?.inputs[0] === s.run.submission;

// Avoid the native inbox: Durable can promote a steer at the end of a run.
// This task can append text only within the same run at a post-tool boundary.
const SteerBoundary = defineTask<{ generation: TaskId }, { phase: "apply" }, null>({
  name: "projects.managed-steer", version: 1, initial: () => ({ phase: "apply" }),
  phases: {
    apply: (task, api, ctx) => api.commit(async tx => {
      const s = await tx.doc(State, task.conversationId);
      const live = await tx.doc(LiveDoc, task.conversationId);
      if (!isRun(live, s) || live.run!.taskId !== task.input.generation) return terminal;
      for (const c of Object.values(s.commands)) {
        if (c.kind !== "steer" || c.state !== "queued" || c.run !== s.run!.id) continue;
        await tx.appendEntry(task.conversationId, { kind: "projects.steer", model: [{ role: "user", content: c.text!, timestamp: api.now() }] });
        c.state = "applied";
        delete c.text;
        s.rev++;
      }
      return terminal;
    }, ctx),
  },
  abort: (_task, api, ctx) => api.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

export async function openWorker(file: string, scope: WorkerScope,
  { models, effectBoundary = async () => {}, managed, now = Date.now }: WorkerOptions) {
  if (scope.policy !== MANAGED_POLICY || !scope.managed || !managed) throw new Error("Unsupported worker policy or missing runtime authority.");
  const inherited = subset(scope.managed.tools, nativeTools);
  let started = false, armed = false;
  let admitting: Promise<void> | undefined;
  let root: Conversation;
  let serial: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>) => {
    const p = serial.then(fn);
    serial = p.catch(() => {});
    return p;
  };
  function liveScope(s: State, live: LiveState) {
    if (!armed || !isRun(live, s) || canonical(s.scope) !== canonical(scope)) throw new Error("No matching managed run.");
  }
  const registry = createRegistry();
  const report = defineTool({
    name: "project_report", description: "Park for a specific operator decision (needs-you), or draft a handback with checks, results and unresolved work (ready/done/clear).",
    callers: ["model"], replay: "safe", parameters: obj({ state: str(), note: str() }),
    async execute({ state, note }, api, ctx) {
      managed.check();
      const body = text(note, 1500);
      if (state === "needs-you") {
        const question = await api.commit(async tx => {
          const s = await tx.doc(State, api.conversationId);
          liveScope(s, await tx.doc(LiveDoc, api.conversationId));
          if (s.question?.task !== api.taskId) {
            s.question = { id: randomUUID(), revision: ++s.rev, task: api.taskId, run: s.run!.id,
              kind: "question", args: { note: body }, deadline: scope.managed.expires, decision: null };
          }
          return JSON.parse(JSON.stringify(s.question)) as Question;
        }, ctx);
        const signal = await api.readSignal(Decision, question.id, ctx);
        if (question.deadline <= now() || signal?.kind === "expired") throw new Error("The original assignment expired.");
        if (!signal) return { kind: "sleep", signals: [Decision.key(question.id)], until: question.deadline };
        if (!question.decision || signal.value.command !== question.decision.command) throw new Error("No matching operator answer.");
        return result(`Operator answer in the original scope:\n${question.decision.answer}`);
      }
      if (state !== "ready" && state !== "done" && state !== "clear") throw new Error("Use needs-you, ready, done, or clear.");
      await api.commit(async tx => {
        const s = await tx.doc(State, api.conversationId);
        liveScope(s, await tx.doc(LiveDoc, api.conversationId));
        s.handback = { id: randomUUID(), state, note: body, run: s.run!.id, submission: s.run!.submission, createdAt: now() };
        s.rev++;
      }, ctx);
      return result("Handback drafted. Projects can deliver it after this run settles successfully.");
    },
  });
  const tools = [...inherited.map(name => defineTool({ name, description: managedTools[name].description,
    parameters: managedTools[name].parameters as Schema<Record<string, unknown>>, callers: ["model"], replay: "unsafe",
    async execute(args, api, ctx) {
      ctx.abortSignal?.throwIfAborted();
      const marker = String(api.taskId), subject = name === "bash" ? args.command : args.path;
      managed.begin(marker, name, typeof subject === "string" ? subject.slice(0, 4096) : "Invalid argument");
      let output: string;
      try { output = await runManagedTool(name, scope.cwd, args, scope.managed.protectedPaths, ctx.abortSignal); }
      catch (err) {
        if (err instanceof UncertainManagedEffect) managed.interrupted(err.message);
        else managed.complete(marker);
        throw err;
      }
      try { await effectBoundary(name); }
      catch (err) { managed.interrupted("Tool outcome unconfirmed"); throw err; }
      managed.complete(marker);
      return result(output);
    },
  })), report];
  registry.install(defineExtension({ name: "projects-managed-worker", tools, tasks: [SteerBoundary], hooks: [
    hook(GenerationTask, { afterTools: (_a, _r, api) => ({ tasks: [hookTask(SteerBoundary, { generation: api.taskId })] }) }),
  ] }));
  let harness: Harness;
  // Durable may schedule when root.admit commits. Wait for the exact external
  // start before sending, even if the prepared run is already visible.
  const fenced = {
    getModel: models.getModel.bind(models), getAuth: models.getAuth.bind(models),
    streamSimple(...[model, input, options]: Parameters<Models["streamSimple"]>) {
      let op: Promise<ReturnType<Models["streamSimple"]>> | undefined;
      const request = () => op ??= (async () => {
        await admitting;
        const s = await harness.snapshot(State, root.id, context);
        const live = await harness.snapshot(LiveDoc, root.id, context);
        options?.signal?.throwIfAborted();
        if (!s || !live) throw new Error("No prepared worker context.");
        liveScope(s, live);
        return managed.stream(model, input, options);
      })();
      return { async *[Symbol.asyncIterator]() { yield* await request(); }, async result() { return (await request()).result(); } };
    },
    fetchDeferred() { throw new Error("Deferred model operations are disabled."); },
    cancelDeferred() { throw new Error("Deferred model operations are disabled."); },
  };
  harness = await Harness.open(await openNodeSqliteStorage(file), { models: fenced as unknown as Models, registry, now,
    settings: { compaction: { enabled: false }, retry: { enabled: false }, stream: { maxRetries: 0 }, toolExecution: "sequential" },
  }, context);
  try {
    root = await harness.root(context, { init: async (tx, id) => { (await tx.doc(State, id)).scope = scope; } });
    const read = async () => (await harness.snapshot(State, root.id, context))!;
    if (canonical((await read()).scope) !== canonical(scope)) throw new Error("Worker store binding does not match the assignment.");

    async function admit(command: WorkerCommand, checkScope: () => void, start?: (receipt: CommandReceipt) => Promise<void>) {
      const { id, kind, expected, data } = command;
      const hash = digest(command), before = await read(), old = before.commands[id];
      if (command.worker !== scope.id) throw new Error("Worker ID does not match this assignment.");
      if (old) {
        if (old.hash !== hash) throw new Error("Command ID is already bound to different intent.");
        return old; // A saved receipt is not a start grant.
      }
      if (canonical(workspace(scope.cwd)) !== canonical(scope.workspace)) throw new Error("The pinned checkout changed.");
      if (kind === "dispatch") {
        if (!start || before.rev || before.run || data.scopeHash !== digest(scope) || !models.getModel(data.model.provider, data.model.modelId)) {
          throw new Error("No matching prepared dispatch.");
        }
        await root.commit(tx => configure(tx, root.id, { cwd: scope.cwd, model: data.model, maxTurns: 24,
          instructions: `Work only on the delegated brief in the pinned checkout. Report concrete checks, results and unresolved work. Use project_report(needs-you) for a specific decision. Do not delegate or publish.\n\nThe pinned operator objective takes precedence over the coordinator brief:\n${scope.managed.objective}`,
        }), context);
      } else if (!armed || (kind !== "answer" && kind !== "steer")) throw new Error("No live run to continue; workers never resume.");
      const receipt = await root.commit(async tx => {
        const s = await tx.doc(State, root.id);
        const live = await tx.doc(LiveDoc, root.id);
        const active = isRun(live, s) ? s.run!.id : null;
        if (expected.rev !== s.rev || expected.run !== active) throw new Error("Worker or run changed.");
        checkScope();
        const r: CommandReceipt = { id, worker: scope.id, kind, hash, state: "applied", run: active };
        if (kind === "dispatch") {
          if (s.run) throw new Error("A worker can only start once.");
          const submission = await root.admit(tx, { type: "input", content: text(data.text, 6000), requestId: id, whenBusy: "reject" });
          s.run = { id, submission }; r.run = id;
        } else if (kind === "steer") {
          if (!active) throw new Error("Original run ended. Nothing sent.");
          r.state = "queued"; r.text = text(data.text, 6000);
        } else {
          const q = s.question;
          if (!active || !q || q.run !== active || q.id !== expected.question || q.revision !== expected.questionRevision ||
              q.decision || q.deadline <= now() || expected.decisionHash !== digest(q) || (await tx.task(q.task))?.state.status !== "sleeping") {
            throw new Error("Question changed or expired. Nothing sent.");
          }
          q.decision = { command: id, answer: text(data.answer, 2000) };
          if (await tx.signal(q.task, Decision, q.id, { command: id }) !== "delivered") throw new Error("Answer was not admitted.");
        }
        s.commands[id] = r; s.rev++;
        return JSON.parse(JSON.stringify(r)) as CommandReceipt;
      }, context);
      if (kind === "dispatch") {
        await start!(receipt);
        started = armed = true;
        harness.resume();
      }
      return receipt;
    }
    return {
      submit: (command: WorkerCommand, checkScope: () => void, start?: (receipt: CommandReceipt) => Promise<void>) => exclusive(async () => {
        const latch = Promise.withResolvers<void>();
        admitting = latch.promise;
        try { return await admit(command, checkScope, start); }
        finally { admitting = undefined; latch.resolve(); }
      }),
      managedAbort: () => exclusive(async () => {
        if (!started) return; // Never wake the scheduler for a merely prepared run.
        armed = false;
        await root.abort(context);
        started = false;
      }),
      managedSettlement: async () => root.commit(async tx => {
        const s = await tx.doc(State, root.id);
        const live = await tx.doc(LiveDoc, root.id);
        if (live.run || !s.run) return;
        const submission = await tx.submission(s.run.submission);
        if (submission?.status === "unanswered") return { success: false };
        if (submission?.status !== "done") return;
        if (live.runFailure) return { success: false };
        const report = s.handback;
        if (report && report.state !== "clear" && report.run === s.run.id && report.submission === s.run.submission) {
          // Durable doc handles are only valid inside the transaction.
          return { success: true, report: JSON.parse(JSON.stringify(report)) as Handback };
        }
        return { success: true };
      }, context),
      async inspect(): Promise<WorkerView> {
        const s = await read(), live = (await harness.snapshot(LiveDoc, root.id, context))!;
        const run = isRun(live, s) ? s.run!.id : null;
        const q = s.question;
        const parked = q && q.run === run && !q.decision && q.deadline > now() ? await harness.getTask(q.task, context) : null;
        const question = parked?.state.status === "sleeping" && !parked.abortRequested ? q : null;
        const steering = Object.values(s.commands).filter(r => r.kind === "steer").slice(-30)
          .map(r => ({ id: r.id, state: r.state === "queued" && r.run !== run ? "expired" as const : r.state }));
        return { rev: s.rev, run, question, decisionHash: question && digest(question), paused: !armed && Boolean(run),
          steering, failure: live.runFailure?.reason ?? null };
      },
      close: () => exclusive(() => harness.close(context)),
    };
  } catch (err) { await harness.close(context); throw err; }
}
