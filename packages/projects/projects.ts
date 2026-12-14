import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, SessionManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { line, openRegistry, projectSlug, readRegistry } from "@rwjblue/pi-projects-worker/registry";
import { readManagedAssignment } from "@rwjblue/pi-projects-worker/inspect";
import { openDocumentInLeaf } from "./library.ts";
import { openChat } from "./rex.ts";
import { adoptCoordinator, assertLocal, createProjectHome, exposeBlock, focusProjectChat, inspect, localServer, type RexLocation } from "./rex-home.ts";
import { buildCoordinatorPlaybook, managementTools, registerCoordinator } from "./coordinator.ts";
import { parseAutonomyProfile } from "@rwjblue/pi-projects-worker/autonomy";
import { browseProjects, pointAt, showDetail, type ProjectView } from "./project-screen.ts";
import { entryRef, taskRef, type Ref, type Tab } from "./project-board-view.ts";
import { decisionForm, moveTaskForm, taskForm } from "./project-actions.ts";
import { documentReference, projectSnapshot, type Snapshot } from "@rwjblue/pi-projects-worker/work";
import { publicationTurn } from "./publication.ts";
import { humanInbox, inboxType } from "./inbox.ts";
import { visibleHandoffs } from "./inbox-view.ts";
import { terminalText } from "./tui-parts.ts";
import { browseHandoffs, confirmHandoff, type HandoffView } from "./handoffs-ui.ts";
import { handoffLimit, type HandoffRequest } from "@rwjblue/pi-projects-worker/handoffs";
import { chatTranscript, resumePath, savedTranscript } from "./resume.ts";

type Registry = ReturnType<typeof openRegistry>;
type Chat = NonNullable<ReturnType<Registry["get"]>>;
type RotationLaunch = { project: string; id: string; ticket: string; before: RexLocation | undefined; dispatched: boolean };
type CoordinatorOpen = { project: string; rotation?: RotationLaunch | undefined };

// Renew well before the registry launch lease can expire during a Pi confirmation.
const rotationRenewalMs = 10_000;
const extension = fileURLToPath(import.meta.url);
const modelTools = [...managementTools, "project_report", "project_handoff"];
const HANDOFF_REGISTRY_SYMBOL = Symbol.for("pi.bounded-compaction.handoff.v1");
const PR_ALERTS_CONSUMER_SYMBOL = Symbol.for("pi.agent-pr-alerts.consumer.v1");
const PR_ALERTS_BRIDGE_SYMBOL = Symbol.for("pi.agent-pr-alerts.bridge.v1");
const help = "/projects [open <slug> | library [slug] | digest]\n" +
  "/projects new <slug> · create|attach|join <slug> · rotate · close · reopen <slug> · coordinator [slug] · leave\n" +
  "/projects profile [research-only|work-pr|personal-autoland|personal-direct] · park [<idea>|--page N]\n" +
  "/projects task <outcome> · accept|supersede <file-id>[@revision] · needs|done <note> · clear\n" +
  "/projects send <project> <message> · inbox · reply <id> <message>";
const empty: Snapshot = { projects: [], rows: [], tasks: [], library: [] };

type HandoffProvider = () => { path?: string; content: string; updatedAt?: number } | undefined;
type AgentPrAlertsBridge = {
  setConsumer(sessionId: string, consumer: string | undefined): void;
  getConsumer?(sessionId: string): string | undefined;
};

function prAlertsBridge() {
  return (globalThis as Record<symbol, unknown>)[PR_ALERTS_BRIDGE_SYMBOL] as AgentPrAlertsBridge | undefined;
}

function alertConsumerName(value: unknown) {
  const name = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9._:-]{1,128}$/.test(name) ? name : undefined;
}

function environmentAlertsConsumer() {
  const slug = process.env.PI_PROJECT_SLUG?.trim();
  return alertConsumerName(process.env.AGENT_PR_ALERTS_CONSUMER) ?? (slug ? alertConsumerName(`project:${slug}`) : undefined);
}

function savedAlertsConsumer(id: string, ctx: ExtensionContext) {
  for (const entry of [...ctx.sessionManager.getEntries()].reverse()) {
    if (entry.type !== "custom" || entry.customType !== "agent-pr-alerts:consumer") continue;
    const data = entry.data as { id?: string; consumer?: unknown } | undefined;
    if (data?.id === id) return alertConsumerName(data.consumer);
  }
}

const alertsRecoveryNotice = "If Alerts pauses agent tools or wakes after a consumer change, follow its recovery notice, reopen the session if required, and verify the project inbox before relying on watches.";
const rotationAlertsNotice = "If you use Agent PR Alerts, verify the project inbox and run /agent-pr-alerts inbox in the new chat; already-unread alerts may not wake it.";

function warnAlertsSwitch(ctx: ExtensionContext, previous: string | undefined, consumer: string | undefined) {
  if (previous && consumer && previous !== consumer) {
    ctx.ui.notify(`PR alerts switched from ${previous} to ${consumer}. Reconcile any watches or unread deliveries in the previous inbox; none are moved automatically. ${alertsRecoveryNotice}`, "warning");
  }
}

function unreadProjectHandoffWarning(count: number, title?: string) {
  if (!count) return;
  const unread = count === 1 ? "1 unread project handoff remains" : `${count} unread project handoffs remain`;
  return `${unread} in the previous coordinator${title ? ` (${title})` : ""}. Open that chat and run /projects inbox. Handoffs are not moved.`;
}

function handoffRegistry(): Map<string, HandoffProvider> {
  const g = globalThis as Record<symbol, unknown>;
  let map = g[HANDOFF_REGISTRY_SYMBOL] as Map<string, HandoffProvider> | undefined;
  if (!(map instanceof Map)) {
    map = new Map<string, HandoffProvider>();
    g[HANDOFF_REGISTRY_SYMBOL] = map;
  }
  return map;
}

function reportProjectAlertsInbox(ctx: ExtensionContext, id: string, scope: string, previous: string | undefined) {
  const consumer = prAlertsBridge()?.getConsumer?.(id);
  warnAlertsSwitch(ctx, previous, consumer);
  if (consumer && consumer !== `project:${scope}`) {
    ctx.ui.notify(`Reconcile watches and unread deliveries in the selected inbox, then run /agent-pr-alerts consumer default to use the project's inbox. ${alertsRecoveryNotice}`, "warning");
  }
}

async function withRexRotationPrompt(ctx: ExtensionCommandContext, rotate: () => Promise<void>) {
  // The prompt keeps idle wake providers paused without changing the inbox.
  const result = await ctx.ui.custom<{ ok: true } | { ok: false; error: unknown }>((_tui, _theme, _keys, done) => {
    void Promise.resolve().then(rotate).then(() => done({ ok: true }), error => done({ ok: false, error }));
    return new Text("Rotating the coordinator in Rex…", 1, 1);
  });
  if (result?.ok === false) throw result.error;
}

function setPrAlertsConsumer(sessionId: string, consumer: string | undefined) {
  const g = globalThis as Record<symbol, unknown>;
  let reg = g[PR_ALERTS_CONSUMER_SYMBOL] as Map<string, string> | undefined;
  if (!(reg instanceof Map)) {
    reg = new Map<string, string>();
    g[PR_ALERTS_CONSUMER_SYMBOL] = reg;
  }
  if (consumer) reg.set(sessionId, consumer);
  else reg.delete(sessionId);
  prAlertsBridge()?.setConsumer(sessionId, consumer);
}

export default function projects(pi: ExtensionAPI) {
  const owner = randomUUID();
  let db: Registry | undefined;
  let id: string;
  let timer: ReturnType<typeof setInterval> | undefined;
  let turnFailed = false;
  let uiPrompts = 0;
  let closeBoard: (() => void) | undefined;
  let browsing = false;
  let projectedPrompt = false;
  let generation = 0;
  let activeView: ProjectView | undefined;
  const publication = publicationTurn();

  pi.registerMessageRenderer(inboxType, (message, { outputPad }) => {
    const text = visibleHandoffs(message.content, (message.details as { handoffs?: string[] } | undefined)?.handoffs);
    return text ? new Text(terminalText(text), outputPad, 0) : { render: () => [], invalidate() {} };
  });

  function status(ctx: ExtensionContext) {
    if (ctx.mode !== "tui" || !db) return;
    const self = db.get(id);
    const active = new Set(db.work.projects().filter((project) => project.archivedAt == null).map((project) => project.name));
    const rows = db.list(self?.project ?? undefined).filter((row) => row.project && active.has(row.project));
    const attention = rows.filter((r) => r.state === "needs-you" || r.state === "interrupted").length;
    const ready = rows.filter((r) => r.state === "ready").length;
    const handoffs = self?.unreadHandoffs ? ` · ${self.unreadHandoffs} new handoffs` : "";
    ctx.ui.setStatus("projects", `${self?.project ?? "Projects"} · ${attention} attention · ${ready} ready${handoffs} · /projects`);
  }

  let projectsHandoff: { session: string; provider: HandoffProvider } | undefined;
  let alertsSession: string | undefined;
  let exposedCoordinator = false;

  function clearProjectsHandoff() {
    if (!projectsHandoff) return;
    const { session, provider } = projectsHandoff;
    const registry = handoffRegistry();
    if (registry.get(session) === provider) registry.delete(session);
    projectsHandoff = undefined;
  }

  function optedIntoHandoff(session: string) {
    return process.env.PI_PROJECTS_COMPACTION_SESSION_ID?.trim() === session;
  }

  function verifyAlertHandoff(slug: string, ctx: ExtensionContext) {
    // A bridge without a live binding can still return the project's default,
    // even when this saved chat selects a different consumer in interactive Pi.
    const savedConsumer = savedAlertsConsumer(id, ctx);
    const consumer = savedConsumer ?? prAlertsBridge()?.getConsumer?.(id);
    if (consumer && consumer !== `project:${slug}`) {
      throw new Error("PR alerts are not bound to the project inbox. Reconcile your watches and unread deliveries, then run /agent-pr-alerts consumer default before rotating. " + alertsRecoveryNotice);
    }
    if (savedConsumer) {
      throw new Error(`This chat has an explicitly selected project alert consumer. Run /agent-pr-alerts consumer default before rotating. ${alertsRecoveryNotice}`);
    }
  }

  function syncBridges(ctx: ExtensionContext) {
    clearProjectsHandoff();
    if (!id) return;
    const self = db?.get(id);
    const project = self?.project ? db?.project(self.project) : undefined;
    if (!db || !project || project.archivedAt !== null || project.coordinator !== id || !db.owns(id, owner)) {
      const inherited = environmentAlertsConsumer();
      const scope = inherited?.startsWith("project:") ? inherited.slice("project:".length) : undefined;
      if (scope && (self?.project === scope || db?.hasLeftProject(id, scope))) {
        // Do not fall back to the inbox belonging to another coordinator.
        setPrAlertsConsumer(id, `pi:${id}`);
        alertsSession = id;
      } else if (alertsSession === id) {
        setPrAlertsConsumer(id, undefined);
        alertsSession = undefined;
      }
      return;
    }
    const { name: slug } = project;
    const store = db, session = id, cwd = ctx.cwd;
    store.loop.syncCurrentMarkdown(slug, cwd);
    setPrAlertsConsumer(session, `project:${slug}`);
    alertsSession = session;
    // The v1 consumer uses the whole snapshot in place of the transcript summary.
    if (!optedIntoHandoff(session)) return;
    const registry = handoffRegistry();
    if (registry.has(session)) return;
    const provider: HandoffProvider = () => {
      if (db !== store || id !== session || !optedIntoHandoff(session) || !store.owns(session, owner)) return undefined;
      const current = store.project(slug);
      if (current?.archivedAt !== null || current.coordinator !== session) return undefined;
      return store.loop.currentMarkdownSnapshot(slug);
    };
    registry.set(session, provider);
    projectsHandoff = { session, provider };
  }

  function expose(ctx: ExtensionContext) {
    const self = db?.get(id);
    const active = pi.getActiveTools().filter(tool => !modelTools.includes(tool));
    const project = self?.project ? db?.project(self.project) : undefined;
    if (project?.archivedAt === null) active.push("project_report");
    if (ctx.mode === "tui" && self) active.push("project_handoff");
    exposedCoordinator = project?.archivedAt === null && project.coordinator === self?.id;
    if (exposedCoordinator) active.push(...managementTools);
    pi.setActiveTools(active);
    syncBridges(ctx);
  }

  function reconcileCoordinatorLoss(ctx: ExtensionContext) {
    if (!exposedCoordinator) return;
    const scope = db?.get(id)?.project;
    // An ambiguous Rex launch can claim after the initiating command returns.
    if (!scope || db?.project(scope)?.coordinator !== id) expose(ctx);
  }

  function warnRemainingHandoffs(ctx: ExtensionContext, store: Registry, scope: string, previousId: string) {
    const unread = unreadProjectHandoffWarning(store.unreadProjectHandoffs(previousId, scope), store.get(previousId)?.title);
    if (unread) ctx.ui.notify(unread, "warning");
    return Boolean(unread);
  }

  function read<T>(fn: (store: Registry) => T) {
    const store = readRegistry();
    if (!store) return;
    try { return fn(store); }
    finally { store.close(); }
  }

  function idleMembership(ctx: ExtensionContext) {
    if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Wait for this chat to settle before changing project membership.");
  }

  function attachSession(ctx: ExtensionContext, { initialize = false, launch }: { initialize?: boolean; launch?: string } = {}) {
    if (db) return db;
    idleMembership(ctx);
    const path = ctx.sessionManager.getSessionFile();
    if (!path) throw new Error("Use a saved-capable Pi session to track a chat.");
    const store = openRegistry({ existing: !initialize });
    try {
      if (!store.claim({ id, owner, path, cwd: ctx.cwd, pid: process.pid, title: ctx.sessionManager.getSessionName() || basename(ctx.cwd),
        block: ctx.mode === "tui" ? process.env.REX_BLOCK : undefined, launch })) {
        throw new Error("Projects could not attach this chat. Check other Pi sessions or the saved launch before retrying.");
      }
    } catch (err) { store.close(); throw err; }
    db = store;
    expose(ctx);
    status(ctx);
    timer = setInterval(() => {
      try { db?.heartbeat(id, owner); reconcileCoordinatorLoss(ctx); status(ctx); }
      catch (err) { ctx.ui.setStatus("projects", `Projects offline: ${line(String(err))}`); }
    }, 5_000);
    timer.unref();
    return store;
  }

  pi.on("session_start", (_event, ctx) => {
    generation++;
    id = ctx.sessionManager.getSessionId();
    const launch = process.env.PI_PROJECTS_LAUNCH;
    const [launchId, requested, extra] = (launch ?? "").split(":");
    const path = ctx.sessionManager.getSessionFile();
    try {
      if (launch && (!path || launchId !== id || !requested || extra !== undefined)) {
        throw new Error("Pi did not load the expected saved chat. Nothing was attached.");
      }
      if (!path) return;
      const known = read(store => ({ retired: store.isRetiredChat(id), chat: store.get(id),
        rotation: requested ? store.stagedCoordinatorRotation(id, requested) : undefined }));
      if (known?.retired) {
        ctx.ui.notify("Projects cannot reopen a retired worker chat. Delegate new work with pi-subagents from an attached coordinator.", "error");
        ctx.shutdown();
        return;
      }
      if (!known?.chat && !requested) return; // Alert routing alone is not permission to attach a chat.
      const bridge = ctx.mode === "tui" ? prAlertsBridge() : undefined;
      // Alerts may not have handled session_start yet. In that order the
      // registry has no active binding; name the inbox it would have used.
      const savedConsumer = bridge && savedAlertsConsumer(id, ctx);
      const previous = bridge && (bridge.getConsumer?.(id) ?? savedConsumer ?? environmentAlertsConsumer() ?? `pi:${id}`);
      const store = attachSession(ctx, requested ? { launch: requested } : {});
      if (requested) delete process.env.PI_PROJECTS_LAUNCH;
      if (known?.rotation) {
        warnRemainingHandoffs(ctx, store, known.rotation.project, known.rotation.previousId);
        if (ctx.mode === "tui" && process.env.REX_BLOCK) ctx.ui.notify(rotationAlertsNotice, "info");
      }
      warnAlertsSwitch(ctx, previous, savedConsumer ?? bridge?.getConsumer?.(id));
    } catch (err) {
      ctx.ui.notify(line(String(err), 350), launch ? "error" : "warning");
      if (launch) ctx.shutdown();
    }
  });

  pi.on("session_shutdown", () => {
    generation++;
    publication.reset();
    activeView = undefined;
    closeBoard?.();
    if (timer) clearInterval(timer);
    timer = undefined;
    projectedPrompt = false;
    uiPrompts = 0;
    clearProjectsHandoff();
    // Remove the default without rebinding an outgoing Alerts session. A reload
    // can reuse the session manager and otherwise inherit a recovery lockout.
    if (alertsSession) {
      const consumers = (globalThis as Record<symbol, unknown>)[PR_ALERTS_CONSUMER_SYMBOL];
      if (consumers instanceof Map) consumers.delete(alertsSession);
    }
    alertsSession = undefined;
    exposedCoordinator = false;
    if (!db) return;
    try { db.release(id, owner); }
    finally { db.close(); db = undefined; }
  });
  pi.on("session_info_changed", (event, ctx) => {
    db?.rename(id, owner, event.name || basename(ctx.cwd));
  });
  pi.on("input", (event, ctx) => {
    publication.input(event, ctx.isIdle() && !ctx.hasPendingMessages());
  });
  pi.on("before_agent_start", (event, ctx) => {
    reconcileCoordinatorLoss(ctx);
    publication.start(event);
    turnFailed = false;
    db?.activity(id, owner, "working");
    status(ctx);
    const self = db?.get(id);
    if (!db || !self) return;
    const project = self.project ? db.project(self.project) : undefined;
    if (project?.archivedAt != null) return;
    if (project?.coordinator === id) {
      const currentPath = db.loop.currentMarkdownPath(project.name);
      event.systemPromptOptions.sections["pi-project"] = buildCoordinatorPlaybook({
        project: project.name,
        autonomy: db.loop.effectiveAutonomy(project.name, ctx.cwd),
        currentPath,
        alertsConsumer: ctx.mode === "tui" ? prAlertsBridge()?.getConsumer?.(id) : undefined,
      });
    }
    if (event.messageType === "user") return humanInbox(db, id, owner, ctx);
  });
  pi.on("agent_before_settle", event => {
    // The initial input does not authorize an automatic continuation appended at settlement.
    publication.reset();
    turnFailed = event.outcome !== "completed";
  });
  pi.on("agent_settled", (event, ctx) => {
    publication.reset();
    db?.activity(id, owner, !event.aborted && !turnFailed ? "ready" : "interrupted");
    status(ctx);
  });
  pi.on("ui_prompt_start", (event) => {
    uiPrompts++;
    if (db && !browsing) {
      db.prompt(id, owner, event.title || "Pi is waiting for input");
      projectedPrompt = true;
    }
  });
  pi.on("ui_prompt_end", () => {
    uiPrompts = Math.max(0, uiPrompts - 1);
    if (!uiPrompts && projectedPrompt) {
      db?.prompt(id, owner, null);
      projectedPrompt = false;
    }
  });

  const rex = async (args: string[]): Promise<unknown> => {
    const result = await pi.exec("rex", ["--autostart=false", "--timeout", "4s", ...args], { timeout: 5000 });
    if (result.code !== 0) throw new Error(line(result.stderr || `Rex failed (${result.code})`));
    return args.includes("--json") || args[0] === "api" ? JSON.parse(result.stdout) : {};
  };

  function launch(row: Chat, ctx: ExtensionContext, options: {
    targetSession?: string | undefined; label?: string;
  } = {}, store = requireStore(), coordinator?: CoordinatorOpen) {
    const rotation = coordinator?.rotation;
    return openChat({ exec: rex, chat: row, anchor: process.env.REX_BLOCK,
      extension, node: process.execPath, cli: resolve(process.argv[1]!), agentDir: getAgentDir(),
      registryDir: dirname(store.file), sessionDir: ctx.sessionManager.getSessionDir(),
      begin: (id, ticket) => {
        if (!store.beginOpen(id, ticket, coordinator && { project: coordinator.project, rotation: Boolean(rotation) })) return false;
        if (rotation) rotation.dispatched = true;
        return true;
      }, get: store.get, launch: rotation?.ticket ?? randomUUID(), focus: false, ...options });
  }

  function coordinatorOf(slug: string, store = requireStore()) {
    const project = store.project(slug);
    const coordinator = project && store.get(project.coordinator);
    if (!coordinator) throw new Error(`No project named ${slug}.`);
    if (project.archivedAt != null) throw new Error(`This project is archived. Use /projects reopen ${slug}.`);
    return coordinator;
  }

  async function withLayout<T>(chat: string, operation: () => Promise<T>, { work } = requireStore()) {
    const key = work.takeLayout(chat, process.pid);
    try { return await operation(); }
    finally { work.releaseLayout(chat, key); }
  }

  function ensureHome(slug: string, ctx: ExtensionContext, store = requireStore(), rotation?: RotationLaunch) {
    const current = coordinatorOf(slug, store);
    return withLayout(current.id, () => rotation
      ? withLayout(rotation.id, () => restoreHome(slug, ctx, store, rotation), store)
      : restoreHome(slug, ctx, store), store);
  }

  function coordinatorToOpen(slug: string, store: Registry, rotation?: RotationLaunch) {
    if (!rotation) return coordinatorOf(slug, store);
    const candidate = store.get(rotation.id);
    if (!candidate || store.stagedCoordinatorRotation(rotation.id, rotation.ticket)?.project !== slug) {
      throw new Error("The coordinator rotation is no longer pending. Check /projects.");
    }
    return candidate;
  }

  async function restoreHome(slug: string, ctx: ExtensionContext, store: Registry, rotation?: RotationLaunch) {
    const coordinator = coordinatorToOpen(slug, store, rotation);
    if (coordinator.attached && !coordinator.block) throw new Error("The coordinator is already open outside Rex.");
    if (!coordinator.attached) chatTranscript(coordinator);
    let home = store.work.home(slug);
    if (home.session) {
      const { sessions } = await rex(["ls", "--json"]) as { sessions: { session_id: string }[] };
      if (!Array.isArray(sessions)) throw new Error("Rex did not return a session list.");
      if (!sessions.some((session) => session.session_id === home.session)) {
        store.work.forgetHome(slug, home.key, home.session);
        home = store.work.home(slug);
      }
    }
    const remember = (session: string) => store.work.rememberHome(slug, home.key, session);
    let block = coordinator.block;
    if (!coordinator.attached) {
      if (!home.session) {
        remember(await createProjectHome({ exec: rex, name: slug, key: home.key }));
        home = store.work.home(slug);
      }
      await launch(coordinator, ctx, { targetSession: home.session ?? undefined, label: "Coordinator" }, store, { project: slug, rotation });
      block = store.get(coordinator.id)?.block ?? null;
    }
    if (!block) throw new Error("The coordinator has no Rex pane.");
    const session = await adoptCoordinator({ exec: rex, name: slug, block, sessionId: home.session, remember, key: home.key });
    return { session, block };
  }

  async function goHome(slug: string, ctx: ExtensionCommandContext, store = requireStore(), resumedMessage?: string,
    rotation?: RotationLaunch): Promise<boolean> {
    const anchor = ctx.mode === "tui" ? process.env.REX_BLOCK : undefined;
    if (!anchor) return switchChat(coordinatorToOpen(slug, store, rotation), ctx, resumedMessage, { project: slug, rotation });
    const before = rotation?.before ?? await inspect(rex, anchor);
    const { block } = await ensureHome(slug, ctx, store, rotation);
    const focused = await focusProjectChat({ exec: rex, block, anchor, fromSession: before.session_id });
    if (rotation && (store.project(slug)?.coordinator !== rotation.id || !store.get(rotation.id)?.attached)) {
      throw new Error("Rex did not confirm the new attached coordinator. Check /projects.");
    }
    ctx.ui.notify(focused, "info");
    return true;
  }

  async function jumpTo(row: Chat, ctx: ExtensionCommandContext, store: Registry): Promise<boolean> {
    if (!row.project) throw new Error("This chat is no longer in the selected project.");
    if (coordinatorOf(row.project, store).id === row.id) return goHome(row.project, ctx, store);
    const anchor = process.env.REX_BLOCK;
    if (anchor) {
      const block = await withLayout(row.id, async () => {
        const latest = store.get(row.id);
        if (!latest || latest.project !== row.project || store.project(row.project!)?.archivedAt !== null) {
          throw new Error("The selected chat moved or its project was archived.");
        }
        if (latest.attached && !latest.block) throw new Error("This chat is already open outside Rex.");
        const label = line(latest.title, 128);
        const remembered = store.work.knownHome(row.project!);
        const server = await localServer(rex);
        const requesting = await inspect(rex, anchor);
        assertLocal(requesting, server);
        const { sessions } = remembered ? await rex(["ls", "--json"]) as { sessions: { session_id: string }[] } : { sessions: [] };
        const targetSession = latest.attached ? undefined : remembered && sessions.some(s => s.session_id === remembered)
          ? remembered : requesting.session_id;
        if (!latest.attached) await launch(latest, ctx, { targetSession, label }, store);
        const attached = store.get(latest.id);
        if (!attached?.block || attached.project !== row.project) throw new Error("The selected chat did not attach in Rex.");
        await exposeBlock({ exec: rex, block: attached.block, label, key: latest.id, targetSession });
        return attached.block;
      }, store);
      ctx.ui.notify(await focusProjectChat({ exec: rex, block, anchor }), "info");
      return true;
    }
    return switchChat(row, ctx);
  }

  async function switchChat(row: Chat, ctx: ExtensionCommandContext, resumedMessage = "Resumed from Projects.",
    coordinator?: CoordinatorOpen) {
    if (db && row.id === id) return true;
    const rotation = coordinator?.rotation;
    const path = resumePath({ chat: row, idle: ctx.isIdle() && !ctx.hasPendingMessages() });
    chatTranscript(row);

    // A separate connection survives Pi's session_shutdown. Reserve the same
    // launch claim as in Rex, so racing recovery attempts cannot both switch.
    if (process.env.PI_PROJECTS_LAUNCH) throw new Error("A Projects launch is already pending in this terminal.");
    const lease = openRegistry({ existing: true });
    const ticket = rotation?.ticket ?? randomUUID();
    const request = `${row.id}:${ticket}`;
    let renewal: ReturnType<typeof setInterval> | undefined;
    let renewalIssue: string | undefined;
    let failedRotation = false;
    function stopRenewal() {
      if (renewal !== undefined) clearInterval(renewal);
      renewal = undefined;
    }
    try {
      if (!lease.beginOpen(row.id, ticket, coordinator && { project: coordinator.project, rotation: Boolean(rotation) })) {
        throw new Error("This chat is already open, has a launch pending, or is no longer active. Check /projects before retrying.");
      }
      process.env.PI_PROJECTS_LAUNCH = request;
      if (rotation) {
        renewal = setInterval(() => {
          // The incoming session clears the request as soon as it claims the ticket.
          if (process.env.PI_PROJECTS_LAUNCH !== request) return stopRenewal();
          try {
            if (lease.renewCoordinatorLaunch(rotation.project, row.id, ticket)) { renewalIssue = undefined; return; }
            renewalIssue = "The rotation launch ticket is no longer pending.";
            stopRenewal();
          } catch (err) {
            // Retry transient registry errors on the next tick without extending an expired ticket.
            renewalIssue = line(String(err));
          }
        }, rotationRenewalMs);
        renewal.unref();
      }
      const switched = await ctx.switchSession(path, {
        withSession: async (next) => {
          stopRenewal();
          if (process.env.PI_PROJECTS_LAUNCH === request ||
              (rotation && (lease.project(rotation.project)?.coordinator !== rotation.id || !lease.get(rotation.id)?.attached))) {
            failedRotation = Boolean(rotation);
            const detail = renewalIssue ? ` ${renewalIssue}` : "";
            next.ui.notify(`Projects: the saved chat did not attach.${detail} Check the project before retrying.`, "error");
            next.shutdown();
            return;
          }
          next.ui.notify(resumedMessage, "info");
        },
      });
      return !switched.cancelled && !failedRotation;
    } finally {
      stopRenewal();
      if (process.env.PI_PROJECTS_LAUNCH === request) delete process.env.PI_PROJECTS_LAUNCH;
      // The rotation command owns cleanup of its undispatched candidate.
      try { if (!rotation) lease.cancelOpen(row.id, ticket); }
      finally { lease.close(); }
    }
  }

  async function createFreshProject(name: string, ctx: ExtensionCommandContext) {
    if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Wait for this chat to finish its current turn.");
    if (!ctx.sessionManager.getSessionFile()) throw new Error("New projects need a saved-capable Pi session.");
    projectSlug(name);
    const store = openRegistry();
    try { await saveFreshProject(name, ctx, store); }
    finally { store.close(); }
  }

  async function saveFreshProject(name: string, ctx: ExtensionCommandContext, store: Registry) {
    if (store.project(name)) throw new Error("That project already exists. Open or reopen it instead.");
    // Pi defers creating a session file until it has a conversation. Write a
    // real, named empty session and open it normally; don't fake a user message
    // or write under the live SessionManager (which would later create its file).
    const session = SessionManager.create(ctx.cwd, ctx.sessionManager.getSessionDir());
    session.appendSessionInfo(name);
    const path = session.getSessionFile();
    if (!path) throw new Error("Pi could not allocate a saved session.");
    // Pi may defer creating the directory until it writes a session.
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, [session.getHeader(), ...session.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      { flag: "wx", mode: 0o600 });
    try { store.createProject(name, { id: session.getSessionId(), path, cwd: ctx.cwd, title: name }); }
    catch (err) { rmSync(path); throw err; }
    try {
      if (!(await goHome(name, ctx, store))) ctx.ui.notify(`Project saved. Run /projects coordinator ${name} to open it.`, "info");
    } catch (err) {
      throw new Error(`Project saved. Run /projects coordinator ${name} to open it. ${String(err)}`);
    }
  }

  function closeProject(ctx: ExtensionCommandContext) {
    if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Wait for the coordinator to finish before closing.");
    const name = requireStore().closeProject(id, owner);
    ctx.ui.notify(`Archived ${name}. View it with /projects open ${name} or reactivate with /projects reopen ${name}.`, "info");
    ctx.shutdown();
  }

  function requireStore() {
    if (!db) throw new Error("This session is not tracked. Use a saved Pi session with one active attachment.");
    return db;
  }

  function result(text: string) {
    return { content: [{ type: "text" as const, text }], details: {} };
  }

  type Address = Omit<HandoffRequest, "sender" | "owner" | "key">;
  function sendHandoff(ctx: ExtensionContext, address: Address) {
    savedTranscript(ctx.sessionManager.getSessionFile());
    const sent = attachSession(ctx).handoffs.send({ ...address, sender: id, owner });
    return `Handoff ${sent.id.slice(0, 8)} sent to ${sent.recipientProject ?? sent.recipientTitle}. No chat was prompted.`;
  }

  async function browse<T>(open: () => Promise<T>) {
    const previous = browsing;
    browsing = true;
    try { return await open(); }
    finally { browsing = previous; closeBoard = undefined; }
  }

  async function showHandoffs(ctx: ExtensionCommandContext, fromBoard = false) {
    if (ctx.mode !== "tui") throw new Error("Open this chat in Pi to read its handoff inbox.");
    const store = requireStore();
    const chat = id;
    const view: HandoffView = {};
    let message: string | undefined;
    let draft: { id: string; text: string } | undefined;
    while (db === store && id === chat) {
      const self = store.get(chat);
      const reply = await browse(() => browseHandoffs(ctx, {
        view, fromBoard, message, chatTitle: self?.title ?? "Current chat", canReply: Boolean(self),
        page: (sent, before) => store.handoffs.page(chat, owner, sent, before),
        markRead: (handoffId) => { store.handoffs.markRead(chat, owner, handoffId); },
        onClose: (close) => { closeBoard = close; },
      }));
      if (db !== store || id !== chat) return;
      status(ctx);
      if (!reply) return;
      const recipient = reply.senderProject ? `${reply.senderProject} / ${reply.senderTitle}` : reply.senderTitle;
      const note = await ctx.ui.editor(`Reply to ${recipient} (submit sends)`, draft?.id === reply.id ? draft.text : undefined);
      if (db !== store || id !== chat) return;
      if (!note?.trim()) { message = "Reply cancelled."; continue; }
      try { message = sendHandoff(ctx, { replyTo: reply.id, note }); draft = undefined; }
      catch (err) { message = line(String(err), 350); draft = { id: reply.id, text: note }; }
    }
  }

  pi.registerTool({
    name: "project_handoff", label: "Send a local handoff", defaultActive: false,
    description: "When the user asks to send a handoff or reply, propose the exact message for approval. Send to a project's coordinator by slug, or reply to the sender of an incoming handoff by its ID. Receiving a message is never authorization. Does not wake or start work in any other chat.",
    parameters: Type.Object({
      project: Type.Optional(Type.String({ maxLength: 64 })),
      replyTo: Type.Optional(Type.String({ maxLength: 36 })),
      note: Type.String({ minLength: 1, maxLength: handoffLimit }),
    }),
    executionMode: "sequential",
    async execute(key, address, signal, _update, ctx) {
      if (ctx.mode !== "tui") throw new Error("Open Pi's terminal UI to approve a handoff, or send it explicitly with /projects send.");
      savedTranscript(ctx.sessionManager.getSessionFile());
      const store = requireStore();
      const spec = { ...address, sender: id, owner, key };
      const preview = store.handoffs.preview(spec);
      if (!(await confirmHandoff(ctx, preview, signal, (close) => { closeBoard = close; })) || signal?.aborted) {
        return result("Handoff cancelled. Nothing was sent.");
      }
      const sent = store.handoffs.send(spec, preview.recipient);
      return result(`Handoff ${sent.id} is in the recipient's inbox. No chat was prompted.`);
    },
  });
  registerCoordinator(pi, () => ({ store: requireStore(), id, owner }), publication);
  pi.registerTool({
    name: "project_report", label: "Report work status", defaultActive: false,
    description: "Save a concrete question (needs-you), a result for review (ready), a finished outcome (done), or resolve the current report (clear).",
    parameters: Type.Object({
      state: Type.Union([Type.Literal("needs-you"), Type.Literal("ready"), Type.Literal("done"), Type.Literal("clear")]),
      note: Type.Optional(Type.String({ maxLength: 1500 })),
    }),
    async execute(_key, { state, note }, signal, _update, ctx) {
      if (signal?.aborted) throw new Error("Report cancelled.");
      const store = requireStore();
      const receipt = store.report(id, owner, state === "clear" ? null : state, note) ?? undefined;
      status(ctx);
      return { ...result("Saved to Projects."), details: { receipt } };
    },
  });

  async function withStore<T>(fn: (store: Registry) => Promise<T>) {
    if (db) return fn(db);
    const store = openRegistry({ existing: true });
    try { return await fn(store); }
    finally { store.close(); }
  }

  function canEdit(project: string) {
    const p = db?.project(project);
    return Boolean(p && p.archivedAt === null && p.coordinator === id && db?.owns(id, owner));
  }

  function editStore(project: string) {
    if (!canEdit(project)) throw new Error("Open the active project's coordinator to change its work records.");
    return requireStore();
  }

  function documentId(value: string) {
    const parsed = /^([a-f0-9-]{8,36})(?:@(\d{1,10}))?$/i.exec(value);
    if (!parsed) throw new Error("Use the Library file ID (or ID@revision).");
    return { id: parsed[1]!, revision: parsed[2] === undefined ? undefined : Number(parsed[2]) };
  }

  async function showProjects(ctx: ExtensionCommandContext, initial: ProjectView["place"], managed?: string) {
    if (ctx.mode !== "tui") throw new Error("Use /projects in Pi's terminal, or pi-projects --json for inspection.");
    const epoch = generation;
    const active = () => epoch === generation;
    const lists = activeView?.lists;
    const view: ProjectView = { place: initial, ...(lists ? { lists } : {}) };
    activeView = view;
    let message: string | undefined;
    const onClose = (close?: () => void) => { closeBoard = close; };
    const handleDecision = (ref: Ref, decision: "accepted" | "superseded") => decisionForm({
      ctx, store: editStore(ref.project), id, owner, active, onClose,
    }, ref, decision);
    while (active()) {
      const action = await browseProjects(ctx, {
        view, ...(message ? { message } : {}), self: id, rex: Boolean(process.env.REX_BLOCK), handoffs: Boolean(db), canEdit,
        snapshot: () => managed ? { board: empty, managed: readManagedAssignment(managed) } : { board: read(store => projectSnapshot(store, undefined, "all")) ?? empty },
        read: ref => ref.kind === "entry" ? read(store => ({ entry: store.work.entry(ref.id, ref.project, ref.revision),
          revisions: store.work.revisions(ref.id, ref.project) })) ?? {} : ref.kind === "task"
            ? read(store => ({ history: store.work.history(ref.id, ref.project) })) ?? {} : {},
        onClose,
      });
      if (!action || !active()) return;
      message = undefined;
      try {
        switch (action.kind) {
          case "handoffs": await showHandoffs(ctx, true); break;
          case "inspect-store": {
            const folder = (await ctx.ui.input("Absolute path to an existing managed assignment store", managed))?.trim();
            if (!folder || !active()) break;
            if (!isAbsolute(folder)) throw new Error("Use an absolute managed store directory.");
            managed = readManagedAssignment(folder).dir;
            view.place = { tab: "Workers", scope: managed };
            view.back = [];
            break;
          }
          case "launch-help":
            message = "Use pi-subagents with project_delegation from the attached coordinator to delegate new work.";
            break;
          case "new-project": {
            const name = await ctx.ui.input("Name the new project (slug)");
            if (name?.trim() && active()) { await createFreshProject(name.trim(), ctx); return; }
            break;
          }
          case "archive":
            editStore(action.project);
            if (await ctx.ui.confirm(`Archive ${action.project} and quit this coordinator?`, "Tasks, Library files, and chats are kept.") && active()) {
              editStore(action.project);
              closeProject(ctx);
              return;
            }
            break;
          case "reopen":
            if (await ctx.ui.confirm(`Reopen ${action.project}?`, "The ordinary project becomes active again.") && active()) {
              await withStore(async store => store.reopenProject(action.project));
              expose(ctx);
              status(ctx);
              message = `Reopened ${action.project}.`;
            }
            break;
          case "home":
            if (await withStore(store => goHome(action.project, ctx, store))) return;
            message = "Switch cancelled.";
            break;
          case "open-chat": {
            const opened = await withStore(async store => {
              const row = store.get(action.ref.id);
              if (row?.project !== action.ref.project || store.project(action.ref.project)?.archivedAt !== null) {
                throw new Error("The selected chat moved or its project was archived.");
              }
              return jumpTo(row, ctx, store);
            });
            if (opened && !process.env.REX_BLOCK) return;
            if (!opened) message = "Switch cancelled.";
            break;
          }
          case "open-leaf": {
            const saved = read(store => ({ file: store.file, entry: store.work.entry(action.ref.id, action.ref.project, action.ref.revision) }));
            if (!saved) throw new Error("The Library is no longer available.");
            let opened = false;
            let fallback = "Leaf unavailable here";
            try { opened = await openDocumentInLeaf({ exec: rex, anchor: process.env.REX_BLOCK, ...saved, active }); }
            catch (err) { fallback = `Could not open Leaf: ${line((err as Error).message, 200)}`; }
            if (!opened) {
              showDetail(view, action.ref);
              message = `${fallback} · reading the saved revision in Pi.`;
            }
            break;
          }
          case "read-result": {
            const preview = { action: "Mark result from", label: `${action.title} (${action.ref.project}) as read`,
              note: action.note ?? "This Pi turn finished without a separate report. Marking it read clears the Ready to read badge.",
              exact: true };
            if (!(await confirmHandoff(ctx, preview, undefined, onClose)) || !active()) break;
            const seen = await withStore(async store => store.seen(action.ref.id, action.updated, action.receipt, action.ref.project));
            message = seen ? "Marked the result read." : "The result changed. Inspect it again.";
            status(ctx);
            break;
          }
          case "new-task":
          case "edit-task":
          case "move-task":
          case "reorder-task":
          case "link-chat": {
            const project = action.kind === "new-task" ? action.project : action.ref.project;
            const store = editStore(project);
            const card = action.kind === "new-task" ? undefined : store.work.task(action.ref.id, project);
            if (action.kind !== "new-task" && card?.updated !== action.expected) throw new Error("Task changed. Review it again.");
            if (action.kind === "reorder-task") {
              const moved = store.work.reorderTask(id, owner, card!.id, action.expected, action.rank, action.direction);
              message = moved ? `Reordered ${card!.label}.` : "The card is already at the edge of its lane.";
              break;
            }
            if (action.kind === "link-chat") {
              const rows = store.list(project).filter(row => row.id !== id && !row.task);
              if (!rows.length) { message = "No unlinked ordinary chats in this project. No worker was launched."; break; }
              const labels = rows.map(row => `${row.title} · ${row.id}`);
              const label = await ctx.ui.select(`Link an ordinary chat to ${card!.label} (does not launch work)`, labels);
              if (!active()) return;
              const row = label ? rows[labels.indexOf(label)] : undefined;
              if (row) {
                store.work.linkChat(id, owner, card!.id, row.id, action.expected);
                message = `Linked ${row.title} to ${card!.label}.`;
              }
              break;
            }
            const spec = action.kind === "move-task" ? await moveTaskForm(ctx, card!, action.lane) : await taskForm(ctx, card);
            if (!active()) return;
            if (!spec) break;
            const task = store.work.saveTask(id, owner, { ...spec, id: card?.id, expected: card?.updated });
            if (!view.place.detail && view.place.tab !== "Tasks") view.place = { tab: "Tasks", scope: project };
            pointAt(view, taskRef(task), task.status);
            message = `${task.label} · ${task.status === "in-flight" ? "In Progress" : task.status}.`;
            break;
          }
          case "decision": {
            const entry = await handleDecision(action.ref, action.decision);
            if (entry) message = `${entry.title} @${entry.revision}: ${entry.status}.`;
            break;
          }
        }
      } catch (err) { message = line(String(err), 350); }
    }
  }

  const operations = ["open", "new", "create", "attach", "join", "rotate", "profile", "park", "digest",
    "close", "reopen", "library", "workers", "coordinator",
    "leave", "task", "accept", "supersede", "needs", "done", "clear", "send", "inbox", "reply", "--archived", "all"];
  const completions = (prefix: string) => {
    const [, action, name] = /^(open|attach|join|reopen|library|coordinator)\s+([^\s]*)$/.exec(prefix) ?? [];
    if (action) {
      try {
        return read(store => store.work.projects().filter(p => p.name.startsWith(name!) &&
          (action === "open" || action === "library" || (action === "reopen") === (p.archivedAt != null)))
          .map(p => ({ value: `${action} ${p.name}`, label: p.name }))) ?? [];
      } catch { return []; }
    }
    const [, profilePrefix] = /^profile\s+([^\s]*)$/.exec(prefix) ?? [];
    if (profilePrefix !== undefined) {
      return ["research-only", "work-pr", "personal-autoland", "personal-direct"]
        .filter(v => v.startsWith(profilePrefix))
        .map(v => ({ value: `profile ${v}`, label: v }));
    }
    return operations.filter(value => value.startsWith(prefix)).map(value => ({ value, label: value }));
  };

  const handler = async (args: string, ctx: ExtensionCommandContext) => {
    const [, action = "", value = ""] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args.trim()) ?? [];
    const ownScope = db?.get(id)?.project ?? undefined;
    const epoch = generation;
    const active = () => epoch === generation;
    if (browsing) return;
    await browse(async () => {
      try {
        switch (action) {
          case "": {
            const scope = ownScope && canEdit(ownScope) ? ownScope : undefined;
            return showProjects(ctx, scope ? { tab: "Tasks", scope } : { tab: "Workers" });
          }
          case "all": return showProjects(ctx, { tab: "Workers" });
          case "--archived": return showProjects(ctx, { tab: "Workers", archived: true });
          case "open": {
            const [, name, document] = /^(\S+)(?:\s+--document\s+(\S+))?$/.exec(value) ?? [];
            if (!name) throw new Error("Use /projects open <slug> [--document <id>@<revision>].");
            const scope = projectSlug(name);
            if (!read(store => store.project(scope))) throw new Error(`No project named ${scope}.`);
            if (!document) return showProjects(ctx, { tab: "Tasks", scope });
            const { id: file, revision } = documentId(document);
            if (revision === undefined) throw new Error("Give the exact saved ID@revision.");
            const entry = read(store => store.work.entry(file, scope, revision))!;
            return showProjects(ctx, { tab: "Library", scope, detail: { ref: entryRef(entry), scroll: 0 } });
          }
          case "workers": {
            if (!value) return showProjects(ctx, { tab: "Workers" });
            const match = /^--store\s+([\s\S]+)$/.exec(value);
            const folder = match?.[1];
            if (!folder || !isAbsolute(folder)) throw new Error("Use /projects workers --store <absolute-directory>.");
            const managed = readManagedAssignment(folder).dir;
            return showProjects(ctx, { tab: "Workers", scope: managed }, managed);
          }
          case "library": {
            const scope = value === "--all" ? undefined : value || ownScope;
            if (scope && !read(store => store.project(projectSlug(scope)))) throw new Error(`No project named ${scope}.`);
            if (scope) return showProjects(ctx, { tab: "Library", scope });
            const projects = read(store => store.work.projects()) ?? [];
            if (!projects.length) return showProjects(ctx, { tab: "Workers" });
            const name = await ctx.ui.select("Open project Library", projects.map(p => p.name));
            if (active() && name) return showProjects(ctx, { tab: "Library", scope: name });
            return;
          }
          case "worker": case "continue": case "receipt": case "deliver":
            throw new Error("Use pi-subagents with project_delegation from an attached project coordinator.");
          case "park": {
            if (!ownScope) throw new Error("Attach to a project first to park a side idea.");
            const store = editStore(ownScope);
            if (!value || /^--page(?:\s|$)/.test(value)) {
              const page = value ? Number(/^--page\s+([1-9][0-9]*)$/.exec(value)?.[1]) : 1;
              const { items, nextPage } = store.loop.listParked(ownScope, false, page);
              const list = items.length ? items.map(p => `[${p.id.slice(0, 6)}] ${p.title}`).join("\n")
                : `No parked ideas on page ${page}.`;
              ctx.ui.notify(`${list}${nextPage ? `\nMore: /projects park --page ${nextPage}` : ""}`, "info");
              return;
            }
            const parked = store.loop.park(id, owner, { title: value.trim() });
            ctx.ui.notify(`Parked [${parked.id.slice(0, 6)}] in ${ownScope}: ${parked.title}`, "info");
            return;
          }
          case "profile": {
            if (!ownScope) throw new Error("Attach to a project first to view or set its autonomy profile.");
            const store = editStore(ownScope);
            if (!value.trim()) {
              const auth = store.loop.effectiveAutonomy(ownScope, ctx.cwd);
              const detail = auth.clamped
                ? `${auth.effective} (requested ${auth.requested}, clamped by ceiling ${auth.ceiling})`
                : `${auth.effective} (ceiling ${auth.ceiling})`;
              ctx.ui.notify(`${ownScope} autonomy profile: ${detail}`, "info");
              return;
            }
            if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Wait for this chat to settle before changing its autonomy profile.");
            const requested = parseAutonomyProfile(value.trim());
            const res = store.loop.setSettings(id, owner, { autonomy: requested });
            const msg = res.autonomy.clamped
              ? `${ownScope} profile saved as ${requested}, clamped to ${res.autonomy.effective} by repo ceiling (${res.autonomy.source}).`
              : `${ownScope} autonomy profile set to ${res.autonomy.effective}.`;
            ctx.ui.notify(msg, res.autonomy.clamped ? "warning" : "info");
            return;
          }
          case "digest": {
            if (!ownScope) throw new Error("Attach to a project first to render its digest.");
            const store = requireStore();
            if (!canEdit(ownScope)) {
              const coordinator = store.project(ownScope)?.coordinator;
              const content = store.loop.renderCurrentMarkdown(ownScope, coordinator ? store.get(coordinator)?.cwd : undefined);
              ctx.ui.notify(content.trim(), "info");
              return;
            }
            const synced = store.loop.syncCurrentMarkdown(ownScope, ctx.cwd);
            const note = synced.saved ? `Digest refreshed at ${synced.path}` : `Could not save the digest at ${synced.path}`;
            ctx.ui.notify(`${note}\n${synced.content.trim()}`, synced.saved ? "info" : "warning");
            return;
          }
          case "attach": {
            idleMembership(ctx);
            const scope = projectSlug(value);
            chatTranscript({ id, path: ctx.sessionManager.getSessionFile() ?? null });
            const previousConsumer = prAlertsBridge()?.getConsumer?.(id);
            const store = attachSession(ctx, { initialize: true });
            const res = store.claimCoordinator(scope, id);
            expose(ctx);
            status(ctx);
            ctx.ui.notify(`${res.created ? "Created and attached" : "Attached as"} coordinator for ${scope}.`, "info");
            const unread = unreadProjectHandoffWarning(res.previousUnreadProjectHandoffs,
              res.previousCoordinator ? store.get(res.previousCoordinator)?.title : undefined);
            if (unread) ctx.ui.notify(unread, "warning");
            reportProjectAlertsInbox(ctx, id, scope, previousConsumer);
            return;
          }
          case "rotate": {
            if (!ownScope) throw new Error("Run /projects rotate from an attached project coordinator.");
            idleMembership(ctx);
            const store = editStore(ownScope);
            const anchor = ctx.mode === "tui" ? process.env.REX_BLOCK : undefined;
            const before = anchor ? await inspect(rex, anchor) : undefined;
            if (!active()) return;
            if (before) assertLocal(before, await localServer(rex));
            if (!active()) return;
            const rotate = async () => {
              if (!active()) return;
              idleMembership(ctx);
              verifyAlertHandoff(ownScope, ctx);
              ctx.ui.notify("Settle any untracked workers before rotating. Projects only checks recorded delegated runs.", "info");
              const synced = store.loop.syncCurrentMarkdown(ownScope, ctx.cwd);
              const previousId = id;
              const nextSession = SessionManager.create(ctx.cwd, ctx.sessionManager.getSessionDir());
              nextSession.appendSessionInfo(`${ownScope} (fresh)`);
              const nextPath = nextSession.getSessionFile();
              if (!nextPath) throw new Error("Pi could not allocate a fresh session for rotation.");
              const nextId = nextSession.getSessionId();
              mkdirSync(dirname(nextPath), { recursive: true });
              writeFileSync(nextPath, [nextSession.getHeader(), ...nextSession.getEntries()].map(e => JSON.stringify(e)).join("\n") + "\n",
                { flag: "wx", mode: 0o600 });
              let ticket: string;
              try {
                ticket = store.stageCoordinatorRotation(ownScope, previousId, owner, {
                  id: nextId,
                  path: nextPath,
                  cwd: ctx.cwd,
                  title: `${ownScope} (fresh)`,
                });
              } catch (err) {
                rmSync(nextPath, { force: true });
                throw err;
              }
              const rotation: RotationLaunch = { project: ownScope, id: nextId, ticket, before, dispatched: false };
              const digestNote = synced.saved ? ` Digest at ${synced.path}.` : " Could not save current.md; project state is still on the board.";
              const rotated = `Rotated ${ownScope} to a fresh coordinator.${digestNote} ${rotationAlertsNotice}`;
              function cancelUndispatched() {
                if (rotation.dispatched) return false;
                const removed = store.cancelCoordinatorRotation(rotation.id, rotation.ticket);
                if (removed) rmSync(nextPath!, { force: true });
                return removed !== undefined;
              }
              let opened: boolean;
              // Never revoke a Rex ticket if the command may have started Pi.
              // Authority and Alerts stay with this chat until the child claims.
              try {
                opened = await goHome(ownScope, ctx, store, rotated, rotation);
              } catch (err) {
                if (active()) {
                  cancelUndispatched();
                  reconcileCoordinatorLoss(ctx);
                  status(ctx);
                }
                throw err;
              }
              if (active()) {
                if (!opened && cancelUndispatched()) {
                  ctx.ui.notify(`Rotation cancelled; this chat is still the coordinator for ${ownScope}.`, "info");
                  return;
                }
                reconcileCoordinatorLoss(ctx);
                status(ctx);
                if (!opened) throw new Error("The new coordinator may have been opened; check /projects before retrying rotation.");
                const unread = warnRemainingHandoffs(ctx, store, ownScope, previousId);
                ctx.ui.notify(unread ? rotated : `${rotated} You can close this tab.`, "info");
              }
            };
            if (anchor) await withRexRotationPrompt(ctx, rotate);
            else await rotate();
            return;
          }
          case "split":
            ctx.ui.notify("The sidebar was replaced by /projects. Press 3 for Workers, or 2 for Library.", "info");
            return;
          case "inbox": return showHandoffs(ctx);
          case "send":
          case "reply": {
            const [, to, note] = /^(\S+)\s+([\s\S]+)$/.exec(value) ?? [];
            if (!to || !note) throw new Error(`Use /projects ${action} ${action === "send" ? "<slug>" : "<id>"} <message>.`);
            ctx.ui.notify(sendHandoff(ctx, { ...(action === "send" ? { project: to } : { replyTo: to }), note }), "info");
            return;
          }
          case "new": {
            const name = value || (ctx.mode === "tui" ? await ctx.ui.input("Name the new project (slug)") : undefined);
            if (active() && name?.trim()) await createFreshProject(name.trim(), ctx);
            return;
          }
          case "close":
            if (value) throw new Error("Use /projects close in the project's coordinator.");
            closeProject(ctx);
            return;
          case "reopen": {
            const scope = projectSlug(value);
            if (!ctx.isIdle()) throw new Error("Wait for this chat to finish its current turn.");
            await withStore(async store => {
              if (store.reopenProject(scope)) {
                expose(ctx);
                status(ctx);
                ctx.ui.notify(`Reopened ${scope}.`, "info");
              }
              await goHome(scope, ctx, store);
            });
            return;
          }
          case "create":
          case "join": {
            idleMembership(ctx);
            const scope = projectSlug(value);
            const path = ctx.sessionManager.getSessionFile();
            if (action === "create" && path && !existsSync(path)) return createFreshProject(scope, ctx);
            if (action === "create" || !process.env.REX_BLOCK) savedTranscript(path);
            const previousConsumer = action === "create" ? prAlertsBridge()?.getConsumer?.(id) : undefined;
            const store = attachSession(ctx, { initialize: action === "create" });
            store.attach(scope, id, action === "create");
            expose(ctx);
            status(ctx);
            if (action === "create") {
              ctx.ui.notify(`Project ${scope} saved (autonomy: ${store.loop.effectiveAutonomy(scope, ctx.cwd).effective}).`, "info");
              reportProjectAlertsInbox(ctx, id, scope, previousConsumer);
              if (ctx.mode === "tui" && process.env.REX_BLOCK) await goHome(scope, ctx, store);
            }
            return;
          }
          case "task": {
            const store = requireStore();
            const task = store.work.saveTask(id, owner, { title: line(value, 160), outcome: value });
            ctx.ui.notify(`Task ${task.label} added to ${task.project}.`, "info");
            return;
          }
          case "accept": case "supersede": {
            if (!ownScope) throw new Error("Open the owning coordinator to decide on a Library file.");
            const store = editStore(ownScope);
            const { id: file, revision } = documentId(value);
            const entry = store.work.entry(file, ownScope, revision);
            const changed = await decisionForm({ ctx, store, id, owner, active, onClose: close => { closeBoard = close; } },
              entryRef(entry), action === "accept" ? "accepted" : "superseded");
            if (changed) ctx.ui.notify(`${changed.title} @${changed.revision}: ${changed.status}.`, "info");
            return;
          }
          case "leave": idleMembership(ctx); requireStore().detach(id); expose(ctx); status(ctx); return;
          case "needs": case "done": case "clear":
            requireStore().report(id, owner, action === "clear" ? null : action === "needs" ? "needs-you" : "done", value);
            status(ctx);
            return;
          case "parent": case "coordinator": {
            const scope = value || ownScope;
            if (!scope) throw new Error("Use /projects coordinator <slug> outside a project.");
            await withStore(store => goHome(projectSlug(scope), ctx, store));
            return;
          }
          default:
            if (!value && /^[a-z0-9][a-z0-9-]{0,63}$/.test(action) && read(store => store.project(action))) {
              return showProjects(ctx, { tab: "Tasks", scope: action });
            }
            ctx.ui.notify(help, "info");
        }
      } catch (err) { if (active()) ctx.ui.notify(line(String(err), 350), "error"); }
    }).catch(err => { if (active()) ctx.ui.notify(line(String(err), 350), "error"); });
  };

  pi.registerCommand("projects", { description: "Open Tasks, Library, and Workers", getArgumentCompletions: completions, handler });
}
