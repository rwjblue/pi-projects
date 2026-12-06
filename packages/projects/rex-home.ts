import { createHash } from "node:crypto";

export type RexExec = (args: string[]) => Promise<unknown>;
type RexServer = { endpoint: string; host_id: string; principal?: { uid?: number } };
export type RexPane = { block_id: string; label: string; flavor: string; host_id: string };
export type RexLocation = {
  session_id: string;
  block: RexPane & ({ placement: "placed"; window_id: string } | { placement: "detached"; window_id?: null });
};
type Layout = { block_id?: string | null; split?: { before: Layout; after: Layout } | null } | null;
type RexWindow = {
  window_id: string; label: string; layers: { kind: string; layout: Layout; blocks: RexPane[] | null }[];
  focused_block_id?: string;
};
type RexSnapshot = { session_id: string; revision: number; label?: string; active_window_id?: string; windows: RexWindow[] };
type RexClient = {
  client_id: string; info?: { kind: string }; connection_state: string; session_ids?: string[];
  principal?: { kind: string; transport: string; uid: number };
};

const coordinatorLabel = "Coordinator";
const shell = "com.superlogical.terminal.shell";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isId = (id: unknown, kind: string): id is string => typeof id === "string" && id.startsWith(`${kind}:`) && uuid.test(id.slice(kind.length + 1));

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function digest(...parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function leaseKey(key: string) {
  check(typeof key === "string" && key.length, "A persistent Rex operation key is required.");
  return key;
}

function labelFor(value: string) {
  const label = typeof value === "string" ? value.trim() : "";
  check(label && [...label].length <= 128 && !/\p{Cc}/u.test(label), "Invalid Rex label.");
  return label;
}

// exec is the projects Rex relay: parsed JSON, nonzero status rejects, and
// --autostart=false. Never pick a different server or use inherited REX_SESSION.
async function api<Result = unknown>(exec: RexExec, method: string, args: object = {}, session?: string): Promise<Result> {
  return await exec(["api", "call", ...(session ? ["-s", session] : []), method, JSON.stringify(args)]) as Result;
}

async function localServer(exec: RexExec) {
  const server = await exec(["whoami", "--json"]) as RexServer;
  check(typeof server?.endpoint === "string" && server.endpoint.startsWith("unix://") &&
    typeof server.host_id === "string" && server.host_id,
    "Project layout requires a local Rex server.");
  return server;
}

async function inspect(exec: RexExec, block: string) {
  check(isId(block, "block"), "A full Rex pane ID is required.");
  const result = await exec(["block", "inspect", "-s", block, "--json", "--", block]) as RexLocation;
  check(result?.block?.block_id === block && isId(result.session_id, "session") && (
    (result.block.placement === "placed" && isId(result.block.window_id, "window")) ||
    (result.block.placement === "detached" && result.block.window_id == null)
  ), "Rex did not confirm the pane location.");
  return result;
}

async function view(exec: RexExec, session: string) {
  const result = await api<RexSnapshot>(exec, "session.view", {}, session);
  check(result?.session_id === session && Number.isSafeInteger(result.revision) && result.revision >= 0 &&
    (result.windows == null || Array.isArray(result.windows)), "Rex did not confirm the session layout.");
  const windows = result.windows ?? [];
  check(windows.every(window => isId(window?.window_id, "window")) &&
    new Set(windows.map(window => window.window_id)).size === windows.length, "Invalid Rex tab IDs.");
  return { ...result, windows };
}

function leaves(node: Layout): string[] {
  if (node === null) return [];
  if (isId(node?.block_id, "block") && node.split == null) return [node.block_id];
  check(node?.split && node.block_id == null && node.split.before && node.split.after, "Invalid Rex layout tree.");
  return [...leaves(node.split.before), ...leaves(node.split.after)];
}

// Count every layer, including minimized floating panes, before treating a tab
// as eligible for transfer or treating a temporary anchor as safe to remove.
function panes(window: RexWindow | undefined) {
  check(Array.isArray(window?.layers) && window.layers[0]?.kind === "tiled", "Rex did not confirm the tab layers.");
  const all = window.layers.flatMap(layer => {
    const ids = leaves(layer?.layout);
    const blocks = layer?.blocks === null ? [] : layer?.blocks;
    check(Array.isArray(blocks) && ids.length === blocks.length &&
      ids.every((id, i) => id === blocks[i]?.block_id), "Rex did not confirm the tab's pane list.");
    return blocks;
  });
  check(new Set(all.map(pane => pane.block_id)).size === all.length, "Duplicate Rex pane IDs.");
  return all;
}

function located(snapshot: RexSnapshot, current: RexLocation) {
  check(snapshot.session_id === current.session_id, "The Rex pane changed sessions.");
  const window = snapshot.windows.find(w => w.window_id === current.block.window_id);
  check(panes(window).some(pane => pane.block_id === current.block.block_id), "The Rex pane changed tabs.");
  return window!;
}

function exactly(window: RexWindow, ...ids: string[]) {
  const blocks = panes(window);
  return window.layers.length === 1 && blocks.length === ids.length &&
    ids.every(id => blocks.some(block => block.block_id === id));
}

export { api, inspect, isId, localServer, located, panes, view };

export function assertLocal(current: RexLocation, server: RexServer) {
  check(current.block.host_id === server.host_id, "Project layout cannot take over a remote Rex pane.");
}

// Rex has no existing-block new_window API. Use a placeholder that runs no
// interactive shell and exits immediately, with its terminal left open. Tag
// it by operation so a retry can resume after creation or movement timed out.
async function ownTab({ exec, current, snapshot, label, key, server, isolatePlaced }: {
  exec: RexExec; current: RexLocation; snapshot: RexSnapshot; label: string; key: string; server: RexServer; isolatePlaced: boolean;
}) {
  const session = current.session_id;
  const block = current.block.block_id;
  const marker = `Pi projects anchor ${digest(key, session, block, isolatePlaced)}`;
  const placed = current.block.placement === "placed" ? located(snapshot, current) : null;
  const matches = snapshot.windows.flatMap(window => panes(window)
    .filter(pane => pane.label === marker)
    .map(pane => ({ window, pane })));
  check(matches.length <= 1, "Multiple Rex project anchors match; inspect the tabs before retrying.");
  let expected: { window: Pick<RexWindow, "window_id">; pane: Pick<RexPane, "block_id"> } | undefined = matches[0];
  if (placed && expected?.window.window_id !== placed.window_id &&
      (!isolatePlaced || exactly(placed, block))) return current;

  if (!expected) {
    // A new layout revision lets the same chat be exposed again after re-parking,
    // even while Rex still caches the previous new_window response.
    const created = await api<{ window_id?: string; block_ids?: string[] }>(exec, "session.new_window", {
      window_label: label, focus: false, idempotency_key: digest(marker, snapshot.revision),
      layout: { block: { flavor: shell, label: marker,
        options: { shell: "none", command: ["/usr/bin/true"], exit: { on_completion: false } } } },
    }, session);
    const anchor = created?.block_ids?.[0];
    check(isId(created?.window_id, "window") && Array.isArray(created.block_ids) &&
      created.block_ids.length === 1 && isId(anchor, "block") && anchor !== block,
    "Rex did not return the project anchor IDs.");
    expected = { window: { window_id: created.window_id }, pane: { block_id: anchor } };
  }
  const windowId = expected.window.window_id;
  const anchor = expected.pane.block_id;
  check(anchor !== block, "A project chat cannot be its own Rex anchor.");

  async function anchorLayout() {
    const fresh = await view(exec, session);
    const window = fresh.windows.find(w => w.window_id === windowId);
    const pane = panes(window).find(p => p.block_id === anchor);
    check(pane?.label === marker && pane.flavor === shell && pane.host_id === server.host_id,
      "Rex did not confirm ownership of the temporary project anchor.");
    check(window!.label === label, "The temporary Rex tab was renamed; inspect it before retrying.");
    return window!;
  }

  const tab = await anchorLayout();
  if (!exactly(tab, anchor, block)) {
    check(exactly(tab, anchor), "The temporary Rex tab contains unrelated panes; refusing to rearrange it.");
    const before = await inspect(exec, block);
    check(before.session_id === session && before.block.placement === current.block.placement &&
      before.block.window_id === current.block.window_id, "The Rex pane moved while preparing its tab.");
    assertLocal(before, server);
    await api(exec, "session.move_block", { block_id: block, anchor_block_id: anchor }, session);
  }
  const moved = await inspect(exec, block);
  check(moved.session_id === session && moved.block.window_id === windowId &&
    exactly(await anchorLayout(), anchor, block), "Rex did not confirm the move; leaving the temporary anchor in place.");
  const closed = await api<{ block_id: string }>(exec, "block.close", { block_id: anchor, keep_last: true }, session);
  check(closed?.block_id === anchor, "Rex did not confirm removal of the temporary anchor.");
  const exposed = await inspect(exec, block);
  const result = located(await view(exec, session), exposed);
  check(result.window_id === windowId && result.label === label && exactly(result, block),
    "Rex did not confirm the named one-pane project tab.");
  return exposed;
}

type HomeOptions = { exec: RexExec; name: string; key: string };
export async function createProjectHome({ exec, name, key }: HomeOptions) {
  await localServer(exec);
  const created = await api<{ session_id: string }>(exec, "session.create", {
    label: labelFor(name), idempotency_key: digest("project home", leaseKey(key)),
  });
  check(isId(created?.session_id, "session"), "Rex did not return a home session ID.");
  return created.session_id;
}

export async function adoptCoordinator({ exec, name, block, sessionId, remember, key }: HomeOptions & {
  block: string; sessionId?: string | null; remember?: (session: string) => void | Promise<void>;
}) {
  const operationKey = leaseKey(key);
  const server = await localServer(exec);
  let current = await inspect(exec, block);
  assertLocal(current, server);
  if (sessionId != null) check(isId(sessionId, "session"), "A full Rex home session ID is required.");

  // Reuse only the persisted ID, never a name match. A failed inspection of a
  // remembered home is not evidence it was deleted (e.g. Rex may be offline).
  let home = sessionId;
  if (!home) {
    check(typeof remember === "function", "A Rex home persistence callback is required.");
    home = await createProjectHome({ exec, name, key: operationKey });
    await remember(home);
  }
  const inHome = current.session_id === home;
  const source = await view(exec, current.session_id);
  current = await ownTab({ exec, current, snapshot: source, label: coordinatorLabel,
    key: operationKey, server, isolatePlaced: !inHome });

  if (current.session_id !== home) {
    const target = await view(exec, home);
    const window = located(await view(exec, current.session_id), current);
    check(exactly(window, block), "The coordinator tab now contains unrelated panes; refusing to transfer it.");
    await api(exec, "session.transfer_window", { window_id: window.window_id, to_session_id: home,
      focus: false, ...(target.windows.length ? { before_window_id: target.windows[0]!.window_id } : {}) }, current.session_id);
    const transferred = await inspect(exec, block);
    check(transferred.session_id === home && transferred.block.window_id === window.window_id,
      "Rex did not confirm the coordinator transfer.");
    current = transferred;
  }

  const fresh = await view(exec, home);
  const tab = located(fresh, current);
  const windowId = tab.window_id;
  if (tab.label !== coordinatorLabel) {
    await api(exec, "session.set_window_label", { window_id: windowId, label: coordinatorLabel }, home);
  }
  if (fresh.windows[0]?.window_id !== windowId) {
    await api(exec, "session.move_window", { window_id: windowId, before_window_id: fresh.windows[0]!.window_id }, home);
  }
  const done = await view(exec, home);
  check(done.windows[0]?.window_id === windowId && done.windows[0].label === coordinatorLabel &&
    panes(done.windows[0]).some((pane) => pane.block_id === block),
  "Rex did not confirm Coordinator as the first tab of the project session.");
  return home;
}

export async function exposeBlock({ exec, block, label, key, targetSession }:
  { exec: RexExec; block: string; label: string; key: string; targetSession?: string | undefined }) {
  const server = await localServer(exec);
  const current = await inspect(exec, block);
  assertLocal(current, server);
  const snapshot = await view(exec, current.session_id);
  const name = labelFor(label);
  const migrating = Boolean(targetSession && targetSession !== current.session_id);
  let exposed = await ownTab({ exec, current, snapshot, label: name,
    key: leaseKey(key), server, isolatePlaced: migrating });
  if (migrating && targetSession) {
    await view(exec, targetSession);
    const tab = located(await view(exec, exposed.session_id), exposed);
    check(exactly(tab, block), "The worker tab contains unrelated panes; refusing to transfer it.");
    await api(exec, "session.transfer_window", { window_id: tab.window_id, to_session_id: targetSession, focus: false }, exposed.session_id);
    exposed = await inspect(exec, block);
    check(exposed.session_id === targetSession && exposed.block.window_id === tab.window_id, "Rex did not confirm the worker transfer.");
    if (tab.label !== name) await api(exec, "session.set_window_label", { window_id: tab.window_id, label: name }, exposed.session_id);
  }
  return exposed;
}

export async function focusProjectChat({ exec, block, anchor, fromSession }:
  { exec: RexExec; block: string; anchor?: string | undefined; fromSession?: string | undefined }) {
  const server = await localServer(exec);
  const target = await inspect(exec, block);
  assertLocal(target, server);
  check(target.block.placement === "placed", "Expose the parked chat before focusing it.");
  // An absent or stale dashboard anchor gives no evidence of the current app.
  const origin = isId(fromSession, "session") ? { session_id: fromSession }
    : anchor === block ? target : anchor ? await inspect(exec, anchor).catch(() => null) : null;
  const session = target.session_id;
  const window = target.block.window_id;
  await api(exec, "session.focus_block", { block_id: block }, session);
  const focused = await view(exec, session);
  check(focused.active_window_id === window && located(focused, target).focused_block_id === block,
    "Rex did not confirm focus of the project pane.");
  if (origin?.session_id === session) return "Focused the chat in this Rex session.";

  const where = focused.label ? `Rex session ${JSON.stringify(focused.label)} (${session})` : `Rex session ${session}`;
  const fallback = (reason: string) => `Focused the chat in ${where}. Switch to that session in the Rex app to continue. ${reason}`;
  try {
    const { clients } = await exec(["client", "ls", "--json"]) as { clients: RexClient[] };
    check(Array.isArray(clients), "Rex did not return a client list.");
    const apps = clients.filter(client => client.info?.kind === "app" && client.connection_state !== "lost");
    const attached = origin ? apps.filter(client => client.session_ids?.includes(origin.session_id)) : [];
    const candidates = (attached.length ? attached : apps).filter(client =>
      isId(client.client_id, "client") && client.principal?.kind === "peer" && client.principal.transport === "unix" &&
      Number.isInteger(server.principal?.uid) && client.principal.uid === server.principal!.uid);
    if (candidates.length !== 1) return fallback(candidates.length ? "Multiple Rex apps match." :
      apps.length ? "No unambiguous local Rex app is available." : "No Rex app is connected.");
    const client = candidates[0]!;
    const { actions } = await exec(["-C", client.client_id, "actions", "--json"]) as { actions?: { name: string }[] };
    if (!Array.isArray(actions) || !actions.some(action => action.name === "session.select")) {
      return fallback("The Rex app does not offer session selection.");
    }
    await exec(["-C", client.client_id, "do", "session.select", `session_id=${session}`, `window_id=${window}`, "--json"]);
    // A client action may return null; the server has no view of the app's
    // selected session. Report the acknowledgment, not observed app state.
    return `Focused the chat in ${where}. The Rex app accepted the request to show it.`;
  } catch (err) {
    return fallback(`App selection could not be confirmed: ${(err as Error).message}`);
  }
}
