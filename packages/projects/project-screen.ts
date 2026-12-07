import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, wrapTextWithAnsi, type KeyId } from "@earendil-works/pi-tui";
import { documentReference, entryFilename, type Entry, type EntryInfo, type Snapshot, type Task } from "@rwjblue/pi-projects-worker/work";
import type { Chat } from "@rwjblue/pi-projects-worker/registry";
import type { ManagedAssignmentView } from "@rwjblue/pi-projects-worker/inspect";
import { entryRef, fit, fitHints, folders, grouped, groupHeader, lanes, libraryItems, listWindow, managedItems,
  matches, queues, refKey, renderRow, sameRecord, tabs, taskItems, taskRef, workerItems, workerWindow,
  type Item, type Ref, type Tab } from "./project-board-view.ts";
import { clamp, fillScreen, fullScreen, move, selector, singleLine, terminalText } from "./tui-parts.ts";

type Detail = { ref: Ref; scroll: number };
type Section = { tab: Tab; scope?: string; archived?: boolean; blockerList?: ListState; detail?: Detail };
type ListState = { cursor?: string | undefined; index: number; anchor: string | undefined; lane: number; folds: Set<string>;
  query: string; preview: number; reveal?: string };
export type ProjectView = { place: Section; lists?: Map<string, ListState>; back?: Section[] };
export type ProjectAction =
  | { kind: "new-project" | "handoffs" | "inspect-store" | "launch-help" }
  | { kind: "home" | "archive" | "reopen"; project: string }
  | { kind: "new-task"; project: string }
  | { kind: "open-chat" | "open-leaf"; ref: Ref }
  | { kind: "read-result"; ref: Ref; updated: number; receipt: string | null; title: string; note: string | null }
  | { kind: "edit-task" | "link-chat"; ref: Ref; expected: number }
  | { kind: "move-task"; ref: Ref; expected: number; lane?: Task["status"] }
  | { kind: "reorder-task"; ref: Ref; expected: number; rank: number; direction: -1 | 1 }
  | { kind: "decision"; ref: Ref; decision: "accepted" | "superseded" };

type History = { at: number; actor: string | null; kind: string; note: string; chat: string | null; document: string | null; revision: number | null };
type Body = { entry?: Entry; history?: History[]; revisions?: EntryInfo[] };
type Data = { board: Snapshot; managed?: ManagedAssignmentView };
const emptyBoard: Snapshot = { rows: [], tasks: [], projects: [], library: [] };

function position(list: Item[], state: ListState) {
  const at = list.findIndex(i => i.key === state.cursor);
  if (at >= 0) return at;
  return state.cursor ? clamp(state.index, list.length - 1) : Math.max(0, list.findIndex(i => i.ref));
}

function freshList(tab: Tab): ListState {
  const folds = new Set(tab === "Library" ? ["superseded"] : ["done", "idle"]);
  return { index: 0, lane: 0, anchor: undefined, folds, query: "", preview: 0 };
}

function listFor(view: ProjectView) {
  const place = view.place;
  if (place.blockerList) return place.blockerList;
  const lists = view.lists ??= new Map();
  const key = JSON.stringify([place.tab, place.scope, place.archived]);
  let list = lists.get(key);
  if (!list) lists.set(key, list = freshList(place.tab));
  return list;
}
export function pointAt(view: ProjectView, ref: Ref, lane?: Task["status"]) {
  const list = listFor(view);
  list.cursor = refKey(ref);
  if (lane) {
    list.lane = lanes.findIndex(l => l.key === lane);
    list.reveal = list.cursor;
  }
}
export function showDetail(view: ProjectView, ref: Ref) {
  if (view.place.detail && sameRecord(view.place.detail.ref, ref)) return;
  (view.back ??= []).push(view.place);
  view.place = { ...view.place, detail: { ref, scroll: 0 } };
}

type Options = {
  view: ProjectView; snapshot: () => Data; read: (ref: Ref) => Body;
  canEdit: (project: string) => boolean; handoffs: boolean; rex: boolean;
  self?: string; message?: string | undefined; onClose: (close?: () => void) => void;
};
type Choice = { label: string; choose: () => void };
type Menu = { title: string; choices: Choice[]; at: number; filter?: Input };

export function browseProjects(ctx: ExtensionCommandContext, options: Options) {
  const { view, self } = options;
  return ctx.ui.custom<ProjectAction | undefined>((tui, theme, keys, done) => {
    const nav = selector(keys);
    const spare = (candidates: KeyId[]) => candidates.find(nav.free);
    const menuKey = spare(["m", ";", "f2", "ctrl+o"]);
    const helpKey = spare(["?", "f1", "ctrl+g", "ctrl+k"]);
    const keyLabel = (key: KeyId) => ({ "shift+left": "Shift+←", "shift+right": "Shift+→", "shift+up": "Shift+↑",
      "shift+down": "Shift+↓", left: "←", right: "→", tab: "Tab", "shift+tab": "Shift+Tab" })[key as string] ?? key;
    const hint = (key: KeyId | undefined, label: string) => key && nav.free(key) ? `${keyLabel(key)} ${label}` : "";
    let data: Data = { board: emptyBoard }, dirty = true, stale: string | undefined;
    let closed = false, mounted = false, focused = true, previewFocused = false;
    let timer: NodeJS.Timeout | undefined, message = options.message;
    let menu: Menu | undefined, search: Input | undefined;
    let searchStart: Pick<ListState, "cursor" | "index" | "anchor" | "lane"> | undefined;
    let painted: { height: number; columns: number; list: Item[]; taskLists: Item[][] | undefined; item?: Item;
      place: Section; detail: Detail | undefined; query: string; searching: boolean;
      lane: number; menu: Menu | undefined; choice: Choice | undefined;
      side: boolean; scrollMax: number; page: number; actions: Choice[]; links: Choice[];
      open?: ProjectAction; primary?: ProjectAction; managed: boolean } | undefined;

    function close(action?: ProjectAction) {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      options.onClose();
      if (mounted) done(action);
    }
    function refresh() {
      dirty = false;
      try { data = options.snapshot(); stale = undefined; }
      catch (error) { stale = singleLine(String(error)); }
    }
    const chat = (ref?: Ref) => ref?.kind === "chat" && data.board.rows.find(r => r.id === ref.id && r.project === ref.project) || undefined;
    const task = (ref?: Ref) => ref?.kind === "task" && data.board.tasks.find(r => r.id === ref.id && r.project === ref.project) || undefined;
    const entry = (ref?: Ref) => ref?.kind === "entry" && data.board.library.find(e => sameRecord(entryRef(e), ref)) || undefined;
    const managedRun = (ref?: Ref) => ref?.kind === "managed" && data.managed?.launch === ref.project
      && data.managed.runs.find(r => r.id === ref.id) || undefined;

    function back() {
      if (menu) { menu = undefined; return; }
      if (search) {
        search = undefined;
        if (searchStart) Object.assign(listFor(view), searchStart);
        searchStart = undefined;
        return;
      }
      const previous = view.back?.pop();
      if (previous) { view.place = previous; previewFocused = false; return; }
      if (view.place.detail) { delete view.place.detail; return; }
      close();
    }
    function pick(title: string, choices: Choice[], at = 0, filter?: Input) {
      menu = { title, choices, at, ...(filter ? { filter } : {}) };
      if (filter) filter.focused = focused;
    }
    function goTo(place: Section) {
      (view.back ??= []).push(view.place);
      view.place = place;
      previewFocused = false;
    }
    function switchProject(tab: Tab, suggested?: string) {
      const active = data.board.projects.filter(p => p.archivedAt == null), archived = data.board.projects.filter(p => p.archivedAt != null);
      const choices = [
        ...(tab === "Workers" ? [
          { id: "", label: "All active projects", choose: () => goTo({ tab }) },
          { id: "", label: "All archived projects", choose: () => goTo({ tab, archived: true }) },
        ] : []),
        ...[...active, ...archived].map(p => ({ id: p.name, label: `${p.archivedAt == null ? "Active" : "Archived"} / ${p.name}`,
          choose: () => goTo({ tab, scope: p.name }) })),
      ];
      pick(`Project for ${tab}`, choices, Math.max(0, choices.findIndex(c => c.id === suggested)), new Input());
    }
    function switchTab(tab: Tab, ref?: Ref) {
      if (tab === view.place.tab || data.managed) return;
      const { scope } = view.place;
      if (!scope && tab !== "Workers") return switchProject(tab, ref?.project);
      view.place = scope ? { scope, tab } : { ...view.place, tab };
      previewFocused = false;
    }
    function jumpBlocker() {
      const rows = data.managed ? managedItems(data.managed, "") : workerItems(data.board, undefined, "");
      const first = rows.find(i => i.group === "blocked");
      if (!first) { message = "No blockers to jump to."; return; }
      const { blockerList, detail } = view.place;
      if (blockerList && !detail && !blockerList.query) {
        blockerList.cursor = first.key;
        blockerList.preview = 0;
        previewFocused = false;
        return;
      }
      // A jump has its own list so Esc restores the previous filter even if
      // Find was used in an earlier blocker jump.
      goTo({ tab: "Workers", blockerList: { ...freshList("Workers"), cursor: first.key } });
    }
    function openDetail(ref: Ref) { showDetail(view, ref); previewFocused = false; }
    function linked(ref: Ref, body: Body): Choice[] {
      const result: Choice[] = [];
      const seen = new Set<string>();
      function link(label: string, target: Ref) {
        const key = refKey(target);
        if (seen.has(key) || sameRecord(ref, target)) return;
        seen.add(key);
        result.push({ label, choose: () => openDetail(target) });
      }
      const card = task(ref);
      const related = card?.id ?? chat(ref)?.task ?? body.entry?.task;
      if (!related) return result;
      const parent = data.board.tasks.find(t => t.id === related && t.project === ref.project);
      if (parent) link(`Task · ${parent.label} ${parent.title}`, taskRef(parent));
      const chats = data.board.rows.filter(r => r.project === ref.project && r.task === related);
      for (const r of chats) link(`Related chat · ${r.title} (not pinned)`, { kind: "chat", id: r.id, project: ref.project });
      if (card || chat(ref)) for (const e of data.board.library.filter(e => e.project === ref.project && e.task === related)) {
        link(`Related file · ${entryFilename(e)} @${e.revision}`, entryRef(e));
      }
      for (const e of body.history ?? []) {
        if (e.document && e.revision) link(`${e.kind} · ${e.note} @${e.revision}`,
          { kind: "entry", id: e.document, project: ref.project, revision: e.revision });
        if (e.chat && !chats.some(c => c.id === e.chat) && data.board.rows.some(c => c.id === e.chat && c.project === ref.project)) {
          const r = data.board.rows.find(c => c.id === e.chat)!;
          link(`${e.kind} · ${r.title}`, { kind: "chat", id: r.id, project: ref.project });
        }
      }
      return result;
    }
    const canOpenChat = (row?: Chat) => Boolean(row && (row.attached ? options.rex && row.block : row.path));
    function openAction(ref: Ref | undefined): ProjectAction | undefined {
      if (!ref) return;
      if (ref.kind === "entry") return { kind: "open-leaf", ref };
      const row = chat(ref);
      if (row && row.id !== self && canOpenChat(row) && data.board.projects.some(p => p.name === ref.project && p.archivedAt == null)) {
        return { kind: "open-chat", ref };
      }
    }
    const openLabel = (action?: ProjectAction) => action?.kind === "open-leaf" ? "View in Leaf"
      : action?.kind === "open-chat" ? options.rex ? "Open chat in Rex" : "Resume chat" : "";

    function detailLines(ref: Ref, body: Body, width: number, passive = false) {
      const lines: string[] = [];
      const field = (label: string, value: string | null | undefined) => {
        if (value) lines.push(...wrapTextWithAnsi(`${theme.fg("muted", label)} ${terminalText(value)}`, width));
      };
      const text = (value: string) => lines.push(...terminalText(value).split("\n").flatMap(line => wrapTextWithAnsi(line, width)));
      const t = task(ref), r = chat(ref), e = body.entry, worker = managedRun(ref);
      if (t) {
        field(`${t.label} ·`, t.title);
        field("Lane:", lanes.find(l => l.key === t.status)?.label);
        field("Outcome:", t.outcome);
        field("Owner:", t.owner);
        field("Blocker:", t.blocker);
        field("Next:", t.nextAction);
        field("Verification:", t.verification);
        if (!passive) {
          lines.push("", theme.fg("accent", "Work history"));
          for (const event of body.history ?? []) {
            const actor = event.actor && data.board.rows.find(r => r.project === ref.project && r.id === event.actor)?.title;
            const when = new Date(event.at).toLocaleString();
            field(`${when} · ${singleLine(actor || (event.actor ? event.actor.slice(0, 8) : "Import"))} · ${event.kind}:`, event.note);
          }
          if (!body.history?.length) lines.push("No recorded events.");
        }
      } else if (r) {
        field("Ordinary chat ·", r.title);
        field("Checkout:", r.cwd);
        field("State:", `${r.state}${r.attached ? r.live ? " · attached" : " · stale heartbeat" : " · saved"}`);
        field(r.state === "needs-you" ? "Question / input:" : "Note:", r.note);
        if (r.reportNote && r.reportNote !== r.note) field("Last explicit report:", r.reportNote);
        if (r.unreadHandoffs) field("Addressed handoffs:", String(r.unreadHandoffs));
        if (!passive) lines.push("No pinned plan recorded.");
      } else if (e) {
        field(`${e.format.toUpperCase()} @${e.revision} ·`, e.title);
        field("Status:", e.status);
        field("Source:", e.source);
        if (!passive) {
          text(documentReference(e));
          lines.push("", ...(e.format === "html" ? ["Static HTML · text fallback", ""] : []));
          text(e.format === "html" ? e.fallback ?? "No text fallback." : e.body);
        } else text((e.format === "html" ? e.fallback ?? "" : e.body).slice(0, 1000));
      } else if (worker && data.managed) {
        field("Managed worker ·", worker.title);
        field("Saved state:", worker.state);
        field("Checkout:", data.managed.cwd);
        field("Access:", worker.tools.join(", ") || "No native tools");
        field("Brief:", worker.brief);
        field("Question:", worker.blocker?.note);
        field("Report:", worker.report?.note);
        field("Closure:", worker.reason);
        if (worker.operation) field("Unsettled operation:", `${worker.operation.kind} · ${worker.operation.id}`);
        if (!passive) {
          field("Expires:", new Date(data.managed.expires).toLocaleString());
          field("Worker:", worker.id);
          lines.push("", "Saved ledger view. No pinned Library plan or interactive reattach.");
        }
      } else lines.push("This record is no longer available.");
      return lines;
    }

    const isHot = (row: Item) => view.place.tab === "Workers" && (row.group === "blocked" || row.group === "working");
    const choicesFor = (menu: Menu) => menu.choices.filter(c => matches(menu.filter?.getValue() ?? "", c.label));
    function chooseLane(lane: number) {
      const state = listFor(view);
      if (state.lane === lane) return;
      state.lane = lane;
      state.cursor = undefined;
      state.index = 0;
      state.anchor = undefined;
    }
    function beginSearch() {
      const state = listFor(view);
      searchStart = { index: state.index, anchor: state.anchor, lane: state.lane, cursor: state.cursor };
      search = new Input();
      search.setValue(state.query);
      search.focused = focused;
    }
    function keepSearch(query: string) {
      const state = listFor(view);
      state.query = query.trim();
      delete state.reveal;
      search = undefined;
      searchStart = undefined;
      if (view.place.tab === "Tasks" && state.query) {
        const hits = taskItems(data.board, view.place.scope, state.query);
        if (hits.length && !hits.some(i => i.group === lanes[state.lane]?.key)) {
          chooseLane(lanes.findIndex(l => l.key === hits[0]!.group));
        }
      }
    }
    function handle(key: string) {
      const current = painted;
      const frame = current && current.height === tui.terminal.rows && current.columns === tui.terminal.columns ? current : undefined;
      const navKey = nav.input(key);
      const input = menu?.filter ?? search;
      if (input) {
        // A batch may include the Find key, several text events, and Enter
        // before Pi renders again. Editable input doesn't target a record.
        if (matchesKey(key, "escape") || matchesKey(key, "ctrl+c")) return back();
        if (matchesKey(key, "enter")) {
          if (menu) choose();
          else keepSearch(input.getValue());
          return;
        }
        if (menu && (matchesKey(key, "up") || matchesKey(key, "down"))) {
          menu.at = clamp(menu.at + (matchesKey(key, "up") ? -1 : 1), choicesFor(menu).length - 1);
        } else {
          const before = input.getValue();
          input.handleInput(key);
          if (menu && before !== input.getValue()) menu.at = 0;
        }
        return;
      }
      function choose() {
        if (!menu || frame?.menu !== menu) return;
        const action = choicesFor(menu)[menu.at];
        if (action && action === frame.choice) { menu = undefined; action.choose(); }
      }
      if (navKey === "cancel") return back();
      if (menu) {
        if (navKey === "confirm") choose();
        else menu.at = move(navKey, menu.at, frame?.page ?? 1, choicesFor(menu).length - 1);
        return;
      }
      const place = view.place, state = listFor(view);
      if (!frame || frame.place !== place || frame.detail !== place.detail || frame.menu || frame.searching || frame.query !== state.query) return;
      const selected = frame.item;
      const ready = state.cursor === selected?.key && frame.lane === state.lane;
      const ref = place.detail?.ref ?? selected?.ref;
      const shortcut = (id: KeyId | undefined) => id && !navKey && nav.free(id) && matchesKey(key, id);
      const t = task(ref);
      if (navKey === "confirm") {
        if (!ready || place.detail) return;
        if (frame.primary) return close(frame.primary);
        if (ref) return openDetail(ref);
        if (selected?.key.startsWith("group:") && !isHot(selected)) {
          if (state.folds.has(selected.group)) state.folds.delete(selected.group);
          else { state.folds.add(selected.group); delete state.reveal; }
          painted = undefined;
        }
        return;
      }
      if (ready && shortcut(menuKey)) return pick("Actions", frame.actions);
      if (ready && shortcut(helpKey)) return pick("Keys", frame.actions);
      if (ready && shortcut("l") && frame.links.length) return pick("Links", frame.links);
      if (ready && shortcut("o") && frame.open) return close(frame.open);
      if (shortcut("b")) return jumpBlocker();
      if (shortcut("s") && !frame.managed) return switchProject(place.tab, place.scope ?? ref?.project);
      if (!frame.managed) for (const [i, tab] of tabs.entries()) if (shortcut(String(i + 1) as KeyId)) return switchTab(tab, ref);
      if (frame.side && (keys.matches(key, "tui.input.tab") || shortcut("shift+tab")) && !navKey) { previewFocused = !previewFocused; return; }
      if (place.detail || (frame.side && previewFocused)) {
        const scroll = place.detail?.scroll ?? state.preview;
        const next = move(navKey, scroll, frame.page, frame.scrollMax);
        if (place.detail) place.detail.scroll = next;
        else state.preview = next;
        return;
      }
      if (shortcut("/")) return beginSearch();
      if (place.tab === "Tasks") {
        if (shortcut("n") && place.scope && !stale && options.canEdit(place.scope)) return close({ kind: "new-task", project: place.scope });
        if (shortcut("left") || shortcut("right")) return chooseLane(clamp(state.lane + (shortcut("left") ? -1 : 1), lanes.length - 1));
        if (ready && t && !stale && options.canEdit(t.project)) {
          const left = shortcut("shift+left"), right = shortcut("shift+right");
          if (left || right) {
            const lane = lanes[state.lane + (left ? -1 : 1)]?.key;
            if (lane) return close({ kind: "move-task", ref: taskRef(t), expected: t.updated, lane });
          }
          if (!state.query && (shortcut("shift+up") || shortcut("shift+down"))) {
            return close({ kind: "reorder-task", ref: taskRef(t), expected: t.updated, rank: t.rank, direction: shortcut("shift+up") ? -1 : 1 });
          }
        }
      }
      // All task lanes come from the same snapshot. Movement can use a
      // destination lane before its selection is painted; record actions cannot.
      const list = state.lane === frame.lane ? frame.list : frame.taskLists?.[state.lane] ?? [];
      const from = position(list, state);
      const next = move(navKey, from, frame.page, list.length - 1);
      if (next !== from && list[next]) {
        state.cursor = list[next]!.key;
        state.index = next;
        state.preview = 0;
      }
    }

    timer = setInterval(() => { dirty = true; tui.requestRender(); }, 1500);
    timer.unref();
    mounted = true;
    options.onClose(() => close());
    return {
      get focused() { return focused; },
      set focused(value: boolean) { focused = value; if (search) search.focused = value; if (menu?.filter) menu.filter.focused = value; },
      invalidate() { painted = undefined; search?.invalidate(); menu?.filter?.invalidate(); },
      dispose() { close(); },
      handleInput(key: string) {
        try { handle(key); }
        catch (err) { message = singleLine(String(err)); }
        if (!closed) tui.requestRender();
      },
      render(width: number) {
        if (dirty) refresh();
        const height = Math.max(1, tui.terminal.rows);
        const compact = width < 40 || height < 9;
        const place = view.place, state = listFor(view), detail = place.detail;
        const tab = place.tab, scope = place.scope, query = search?.getValue().trim() ?? state.query;
        const all = data.board, project = all.projects.find(p => p.name === scope), managed = data.managed;
        const archived = project?.archivedAt != null;
        const isWorkers = tab === "Workers", isLibrary = tab === "Library";
        const tasks = tab === "Tasks" ? taskItems(all, scope, query, state.reveal) : [];
        const workers = isWorkers ? managed ? managedItems(managed, query) : workerItems(all, scope, query, place.archived) : [];
        const files = isLibrary ? libraryItems(all, scope, query) : [];
        const hasBlockers = workers.filter(i => i.group === "blocked").length, running = workers.filter(i => i.group === "working").length;
        const taskLists = tasks.length ? lanes.map(lane => {
          const cards = tasks.filter(i => i.group === lane.key);
          const folded = !query && state.folds.has(lane.key);
          if (!folded) return cards;
          return [groupHeader(lane.key, lane.label, cards.length, true), ...cards.filter(c => c.key === state.reveal)];
        }) : undefined;
        // A live move can change the selected task's lane. Follow its UUID.
        const relocated = tasks.find(t => t.key === state.cursor);
        if (relocated) state.lane = lanes.findIndex(l => l.key === relocated.group);
        const list = workers.length ? grouped(workers, queues, state.folds, query)
          : files.length ? grouped(files, folders, state.folds, query) : taskLists?.[state.lane] ?? [];
        const at = position(list, state);
        const selected = list[at];
        const ref = detail?.ref ?? selected?.ref;
        state.index = at;
        if (!search) state.cursor = selected?.key;
        let bodyData: Body = {};
        let readError = "";
        if (ref && (detail || width >= 94 && tab !== "Tasks") && !stale) {
          try { bodyData = options.read(ref); } catch (err) { readError = singleLine(String(err)); }
        }
        const side = !detail && !menu && !search && ref !== undefined && tab !== "Tasks" && width >= 94 && height >= 12;
        if (!side) previewFocused = false;
        const links = detail ? linked(detail.ref, bodyData) : [];
        const open = !stale ? openAction(ref) : undefined;
        const primary = !detail && isLibrary && entry(ref)?.format === "html" ? open : undefined;
        const labelled = (key: KeyId | undefined, label: string) => hint(key, label) || label;
        const actions: Choice[] = [];
        const add = (label: string, action: ProjectAction) => actions.push({ label, choose: () => close(action) });
        if (open) add(labelled("o", openLabel(open)), open);
        if (!detail && selected?.ref && !primary) actions.push({ label: nav.label("confirm", "Details"), choose: () => openDetail(selected.ref!) });
        if (links.length) actions.push({ label: labelled("l", "Links"), choose: () => pick("Links", links) });
        if (ref?.kind === "entry" && (bodyData.revisions?.length ?? 0) > 1) {
          const revisions = bodyData.revisions!.map(e => ({ label: `${entryFilename(e)} @${e.revision} · ${e.status}`,
            choose: () => openDetail(entryRef(e)) }));
          actions.push({ label: "Revision history", choose: () => pick("Revision history", revisions) });
        }
        const e = entry(ref), row = chat(ref), card = task(ref);
        if (!stale && !managed && ref) {
          const edit = options.canEdit(ref.project);
          if (card && edit) {
            add("Edit task…", { kind: "edit-task", ref, expected: card.updated });
            add("Move task…", { kind: "move-task", ref, expected: card.updated });
            if (card.status !== "done") add("Link an ordinary chat…", { kind: "link-chat", ref, expected: card.updated });
            if (!query && !detail) for (const dir of [-1, 1] as const) {
              add(labelled(dir === -1 ? "shift+up" : "shift+down", dir < 0 ? "Move up in lane" : "Move down in lane"),
                { kind: "reorder-task", ref, expected: card.updated, rank: card.rank, direction: dir });
            }
          }
          if (e && edit && (e.status === "draft" || e.status === "accepted")) {
            add(e.status === "draft" ? "Accept this revision…" : "Supersede this revision…",
              { kind: "decision", ref, decision: e.status === "draft" ? "accepted" : "superseded" });
          }
          if (row && all.projects.some(p => p.name === row.project && p.archivedAt == null) &&
              (row.state === "ready" || (row.state === "done" && row.reportState === "done"))) {
            add("Mark result read…", { kind: "read-result", ref, updated: row.updated, receipt: row.reportId, title: row.title, note: row.note });
          }
        }
        if (!stale && !managed) {
          if (project && archived) add("Reopen project…", { kind: "reopen", project: project.name });
          else if (project && options.canEdit(project.name)) {
            add(labelled("n", "New task…"), { kind: "new-task", project: project.name });
            add("Archive project…", { kind: "archive", project: project.name });
          } else {
            const target = project ?? all.projects.find(p => p.name === ref?.project);
            if (target && target.archivedAt == null && canOpenChat(all.rows.find(row => row.id === target.coordinator && row.project === target.name))) {
              add("Open Coordinator", { kind: "home", project: target.name });
            }
          }
        }
        if (!detail) actions.push({ label: labelled("/", "Find in this view"), choose: beginSearch });
        if (!detail && tab === "Tasks") actions.push({ label: "Go to lane…", choose: () => pick("Task lanes",
          lanes.map((lane, i) => ({ label: lane.label, choose: () => chooseLane(i) })), state.lane) });
        if (!managed) {
          actions.push({ label: labelled("s", "Switch project"), choose: () => switchProject(tab, scope ?? ref?.project) });
          for (const [i, target] of tabs.entries()) if (target !== tab) actions.push({ label: labelled(String(i + 1) as KeyId, target), choose: () => switchTab(target, ref) });
        }
        actions.push({ label: labelled("b", "Jump to blockers"), choose: jumpBlocker });
        if (options.handoffs && !managed) add("My handoffs", { kind: "handoffs" });
        add(managed ? "Change managed store…" : "Inspect a managed store…", { kind: "inspect-store" });
        if (!managed) {
          add("Verified launch instructions", { kind: "launch-help" });
          if (!stale) add("New project…", { kind: "new-project" });
        }

        const hints = (...parts: (string | false | undefined)[]) => fitHints(width, ...parts);
        const text = (color: "accent" | "dim" | "muted" | "warning" | "text", value: string) => theme.fg(color, value);
        const scopeLabel = managed ? compact ? "Saved" : `Saved managed · ${singleLine(managed.dir)}` : scope ? `${scope}${archived ? " · archived" : ""}`
          : place.archived ? "All archived" : compact ? "All" : "All active projects";
        const tabLine = tabs.map((t, i) => t === tab ? `[${i + 1} ${t}]` : `${i + 1} ${t}`).join("  ");
        const counts = `B${hasBlockers} W${running}`;
        const title = compact ? `${stale ? "Stale " : ""}[${tabs.indexOf(tab) + 1} ${tab[0]}] ${scopeLabel}${isWorkers ? ` · ${counts}` : ""}`
          : `${stale ? "Stale · " : ""}Pi Projects / ${scopeLabel}${isWorkers ? ` · Blocked ${hasBlockers} · Working ${running}` : ""}`;
        const headers = [text("accent", title)];
        const footer: string[] = [];
        const openShort = open?.kind === "open-chat" && options.rex && compact ? "Rex" : openLabel(open);
        const html = primary?.kind === "open-leaf";
        const editing = Boolean(menu?.filter || search);
        const mainAction = menu ? menu.filter ? "Enter Select" : nav.label("confirm", "Select") : search ? "Enter Keep filter" : detail
          ? open && hint("o", openShort) : selected && (selected.ref || !isHot(selected)) ? nav.label("confirm", html ? "View HTML in Leaf" : selected.ref ? (isLibrary ? "Reader" : "Details") : "Toggle") : "";
        const cancel = editing ? "Esc Back" : nav.label("cancel", "Back");
        const tools = menu ? hints(menu.filter ? "↑/↓ Move" : nav.move && `${nav.move} Move`, cancel)
          : search ? cancel : hints(hint(menuKey, "Actions"), hint(helpKey, "Keys"), cancel);
        footer.push(hints(mainAction, detail && links.length > 0 && hint("l", "Links"), !detail && !menu && !search && !html && open && hint("o", openShort),
          side && nav.label("tab", previewFocused ? "List" : "Preview"), !detail && tab === "Tasks" && !menu && !search && hint("left", "→ Lane"),
          !detail && !menu && !search && !stale && tab === "Tasks" && scope && options.canEdit(scope) ? hint("n", "New") : "",
          !detail && !menu && !search && hint("/", "Find"), !detail && !menu && !search && !managed && hint("s", "Project")));
        if (height >= 5) footer.push(tools);
        else footer[0] = hints(mainAction, menu || search ? cancel : hint(menuKey, "Actions"));
        if (!compact && !menu && !detail && !managed) headers.push(text("muted", tabLine));
        if (menu) {
          if (compact) headers[0] = text("accent", menu.title);
          else headers.push(text("accent", menu.title));
          if (menu.filter) headers.push(...menu.filter.render(width));
        } else if (search) headers.push(...search.render(width));
        else if (detail && !compact) headers.push(text("muted", ref?.kind === "entry" ? "Library reader" : "Details"));
        else if (tab === "Tasks" && !detail && width < 96) headers.push(text("muted", lanes.map((l, i) => {
          const label = `${width < 60 ? l.short : l.label} ${tasks.filter(t => t.group === l.key).length}`;
          return i === state.lane ? `[${label}]` : label;
        }).join(width < 60 ? " " : " · ")));
        if (query && !search && !menu && !detail && !compact) headers.push(text("muted", `Find: ${singleLine(query)}`));
        if (!menu && !search && (stale || message || readError) && (!compact || !isWorkers || !workers.length || detail)) {
          headers.push(text("warning", stale ?? (readError || message || "")));
        }
        const bottom = footer.slice(0, Math.max(0, height - 2));
        // At narrow heights, preserve attention rows before optional chrome.
        const reserved = isWorkers && !menu && !search && !detail && hasBlockers && running ? Math.min(3, Math.max(1, height - bottom.length - 1)) : 1;
        const top = headers.slice(0, Math.max(0, height - bottom.length - reserved));
        const page = Math.max(1, height - top.length - bottom.length);
        // A lane caption is not a card. Leave room for the selected card;
        // with only one body row, render the selected lane as a list instead.
        const columnLayout = taskLists && !menu && !detail && width >= 96 && page >= 2;
        let scrollMax = 0;
        let output: string[];
        const picks = menu ? choicesFor(menu) : [];
        if (menu) {
          menu.at = clamp(menu.at, picks.length - 1);
          const start = Math.floor(menu.at / page) * page;
          output = picks.slice(start, start + page).map((c, i) => text(i + start === menu!.at ? "accent" : "text",
            `${i + start === menu!.at ? ">" : " "} ${singleLine(c.label)}`));
          if (!output.length) output.push("No choices match.");
        } else if (detail) {
          const lines = readError ? [readError] : detailLines(detail.ref, bodyData, width);
          scrollMax = Math.max(0, lines.length - page);
          detail.scroll = clamp(detail.scroll, scrollMax);
          output = lines.slice(detail.scroll, detail.scroll + page);
        } else if (columnLayout) {
          const cell = Math.floor((width - 9) / 4);
          const columns = lanes.map((l, i) => {
            const here = state.lane === i;
            const cards = taskLists[i]!;
            const folded = state.folds.has(l.key) && !query;
            const caption = `${here ? ">" : folded ? "+" : " "} ${l.label} (${tasks.filter(t => t.group === l.key).length})`;
            const window = listWindow(cards, here ? at : 0, page - 1, here ? state.anchor : undefined);
            if (here) state.anchor = window.anchor;
            const rows = window.rows.map(r => {
              const current = here && r.key === selected?.key;
              const line = r.ref ? renderRow(r, current, cell, false, false, focused)
                : current ? `${focused ? ">" : "·"} ${nav.label("confirm", "Expand") || r.label}` : "";
              return text(current ? "accent" : "text", fit(line, cell, true));
            });
            return [text(here ? "accent" : "muted", fit(caption, cell, true)), ...rows];
          });
          output = Array.from({ length: page }, (_, i) => columns.map(c => c[i] ?? " ".repeat(cell)).join(" │ "));
        } else if (list.length) {
          const right = side ? Math.min(48, Math.floor(width * 0.4)) : 0;
          const left = right ? width - right - 3 : width;
          const window = isWorkers ? workerWindow(list, at, page, state.anchor) : listWindow(list, at, page, state.anchor);
          state.anchor = window.anchor;
          output = window.rows.map(r => text(r.key === selected?.key ? "accent" : r.ref ? "text" : "muted",
            renderRow(r, r.key === selected?.key, left, isWorkers, !scope && !managed, focused && !previewFocused)));
          if (side) {
            const lines = readError ? [readError] : detailLines(ref!, bodyData, right, true);
            scrollMax = Math.max(0, lines.length - Math.max(1, page - 1));
            state.preview = clamp(state.preview, scrollMax);
            const rightLines = [text(previewFocused ? "accent" : "muted", `${previewFocused ? ">" : " "} Preview`), ...lines.slice(state.preview, state.preview + page - 1)];
            output = Array.from({ length: page }, (_, i) => `${fit(output[i] ?? "", left, true)} │ ${fit(rightLines[i] ?? "", right)}`);
          }
        } else {
          output = [query ? "No matches." : stale ? "No current snapshot." : managed ? "No saved worker runs." : !all.projects.length
            ? "No projects yet · Actions → New project" : isWorkers ? "No workers or task blockers in this scope." : isLibrary
              ? "Library is empty. Ask the coordinator for a plan or report." : tasks.length ? "No cards in this lane." : "No tasks yet · Actions → New task"];
        }
        painted = { list, taskLists, ...(selected ? { item: selected } : {}), place, detail, query, searching: Boolean(search), lane: state.lane,
          menu, choice: menu && picks[menu.at], page: columnLayout ? page - 1 : page, side, scrollMax, actions, links,
          ...(open ? { open } : {}), ...(primary ? { primary } : {}), columns: tui.terminal.columns, height, managed: Boolean(managed) };
        return fillScreen(top, output, bottom.map(line => text("dim", line)), width, page);
      },
    };
  }, fullScreen);
}
