import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Registry } from "@rwjblue/pi-projects-worker/registry";
import { entryFilename, type Entry, type Task, type TaskDraft } from "@rwjblue/pi-projects-worker/work";
import { lanes, type Ref } from "./project-board-view.ts";
import { confirmHandoff } from "./handoffs-ui.ts";

type Command = { ctx: ExtensionCommandContext; store: Registry; id: string; owner: string; active: () => boolean;
  onClose: (close?: () => void) => void };
type TaskForm = Pick<Task, "title" | "outcome" | "owner" | "nextAction" | "blocker">;

export async function taskForm(ctx: ExtensionCommandContext, current?: Task): Promise<TaskForm | undefined> {
  const title = await ctx.ui.input("Task title", current?.title);
  if (!title?.trim()) return;
  const outcome = await ctx.ui.editor("What outcome should this task produce?", current?.outcome);
  if (!outcome?.trim()) return;
  const owner = await ctx.ui.input("Owner (assigning does not launch work)", current?.owner ?? "Coordinator");
  if (!owner?.trim()) return;
  let nextAction = "", blocker = null;
  if (current?.status === "blocked") {
    blocker = await ctx.ui.input("Blocker", current.blocker ?? undefined) ?? null;
    if (!blocker?.trim()) return;
  }
  if (current?.status !== "done") {
    const next = await ctx.ui.input(blocker ? "Unblock action" : "Next action", current?.nextAction);
    if (!next?.trim()) return;
    nextAction = next;
  }
  return { title, outcome, owner, nextAction, blocker };
}

export async function moveTaskForm(ctx: ExtensionCommandContext, card: Task, target?: Task["status"]): Promise<TaskDraft | undefined> {
  const choices = lanes.filter(l => l.key !== card.status);
  const label = target ? choices.find(l => l.key === target)?.label : await ctx.ui.select(`Move ${card.label} to lane`, choices.map(l => l.label));
  const lane = choices.find(l => l.label === label);
  if (!lane) return;
  const place = await ctx.ui.select(`Place ${card.label} in ${lane.label}`, ["Bottom", "Top"]);
  if (place !== "Top" && place !== "Bottom") return;
  const spec: TaskDraft = { id: card.id, expected: card.updated, status: lane.key, placement: place === "Top" ? "top" : "bottom" };
  if (lane.key === "blocked") {
    const reason = await ctx.ui.input("Blocker reason");
    const next = reason?.trim() && await ctx.ui.input("Unblock action", card.nextAction || undefined);
    if (!reason?.trim() || !next) return;
    Object.assign(spec, { blocker: reason, nextAction: next });
  } else if (lane.key === "done") {
    const verification = await ctx.ui.editor("Verification (for example, a change ID or check output)");
    if (!verification?.trim()) return;
    spec.verification = verification;
  } else if (card.status === "done") {
    const nextAction = await ctx.ui.input("Next action for the reopened task");
    if (!nextAction?.trim()) return;
    spec.nextAction = nextAction;
  }
  if (!(await ctx.ui.confirm(`Move ${card.label} to ${lane.label}?`, `${place} of lane. Moving a task does not start any work.`))) return;
  return spec;
}

export async function decisionForm({ ctx, store, id, owner, active, onClose }: Command, ref: Ref, decision: "accepted" | "superseded") {
  if (ctx.mode !== "tui") throw new Error("Open the Pi terminal UI to review and confirm a Library revision.");
  const entry = store.work.entry(ref.id, ref.project, ref.revision);
  if (store.work.entry(ref.id, ref.project).revision !== entry.revision) throw new Error("That is not the current revision. Review the latest file first.");
  let replaces: Entry | undefined;
  if (decision === "accepted") {
    const old = store.work.libraryIndex(ref.project).filter(e => e.status === "accepted" && e.id !== ref.id);
    if (old.length) {
      const other = old.map(e => `${entryFilename(e)} @${e.revision} (${e.id})`);
      const pick = await ctx.ui.select("Accept as another plan, or replace an accepted revision?", ["Do not replace a plan", ...other]);
      if (!active() || pick === undefined) return;
      const chosen = old[other.indexOf(pick)];
      if (chosen) replaces = store.work.entry(chosen.id, ref.project, chosen.revision);
    }
  }
  const file = `${entryFilename(entry)} @${entry.revision} (${entry.id})`;
  // Review the saved revision, not whatever text is currently in the model's
  // context. For HTML show its actual source, not only the fallback.
  const note = `${replaces ? `Replaces ${entryFilename(replaces)} @${replaces.revision} (${replaces.id})\n\n` : ""}${entry.body}`;
  if (!(await confirmHandoff(ctx, { action: decision === "accepted" ? "Accept" : "Supersede", label: file, note, exact: true }, undefined, onClose)) || !active()) return;
  return store.work.entryStatus(id, owner, entry.id, decision, entry.revision, replaces && { id: replaces.id, revision: replaces.revision });
}
