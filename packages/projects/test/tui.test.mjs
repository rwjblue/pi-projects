import assert from "node:assert/strict";
import test from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { browseProjects } from "../project-screen.ts";
import { browseHandoffs, confirmHandoff } from "../handoffs-ui.ts";

const ESC = "\x1b", ENTER = "\r", TAB = "\t", BACKTAB = "\x1b[Z";
const DOWN = "\x1b[B", RIGHT = "\x1b[C", LEFT = "\x1b[D", UP = "\x1b[A", PGDN = "\x1b[6~", END = "\x1b[F";

function terminal(t, { rows = 20, cols = 80, bindings = {} } = {}) {
  const tui = { terminal: { rows, columns: cols }, requestRender() {} };
  const keys = new KeybindingsManager(TUI_KEYBINDINGS, bindings);
  let component, action, closed = false, dispose, options;
  const ctx = {
    mode: "tui", hasUI: true,
    ui: {
      custom(factory, config) {
        options = config;
        assert.equal(options.overlay, true);
        return new Promise((resolve) => {
          component = factory(tui, { fg: (_color, text) => text }, keys, (result) => {
            assert.equal(closed, false, "done called once");
            closed = true;
            action = result;
            resolve(result);
          });
          component.focused = true;
        });
      },
      notify() {},
    },
  };
  t.after(() => dispose?.());
  return {
    ctx, tui,
    onClose: (close) => { dispose = close; },
    close: () => dispose?.(),
    get options() { return options; },
    render() {
      const requested = options.overlayOptions?.width;
      const width = Math.min(tui.terminal.columns, typeof requested === "number" ? requested : Infinity);
      const lines = component.render(width);
      assert.ok(lines.length <= tui.terminal.rows, "frame fits the terminal height");
      assert.ok(lines.every((line) => visibleWidth(line) <= width), "frame fits the terminal width");
      return lines.map((line) => stripTerminalSequences(line).trimEnd()).join("\n");
    },
    input(key) { component.handleInput(key); },
    press(...keys) {
      for (const key of keys) {
        component.handleInput(key);
        if (!closed) this.render();
      }
      return closed ? action : undefined;
    },
    get closed() { return closed; },
  };
}

const chat = (id, title, state, extra = {}) => ({
  id, title, state, updated: 1, project: "release", parent: "coord", cwd: "/checkouts/release",
  attached: true, live: true, block: id, path: "/transcripts/" + id, note: null, reportId: null, reportNote: null,
  reportState: null, task: null, unreadHandoffs: 0, ...extra,
});
const plan = { id: "entry", project: "release", title: "Preview first", body: "Use the preview channel.",
  kind: "design", status: "accepted", task: "task", revision: 2, format: "markdown", updated: 1 };
const mockup = { ...plan, id: "html", title: "Terminal mockup", status: "published", kind: "report",
  revision: 1, format: "html", body: "<h1>Terminal mockup</h1>", fallback: "Mockup as text." };
const card = (id, label, title, status, extra = {}) => ({ id, label, project: "release", title, outcome: "Finish safely",
  nextAction: "Check the rollout", owner: "Coordinator", status, updated: 1, rank: 1, ...extra });
const defaultSnapshot = () => ({
  projects: [{ name: "docs", coordinator: "docs-coord" }, { name: "release", coordinator: "coord" },
    { name: "old", coordinator: "old-coord", archivedAt: 1 }],
  rows: [
    chat("worker-a", "Staging audit", "needs-you", { note: "Which channel?", reportState: "needs-you", task: "task" }),
    chat("worker-b", "Build running", "working", { task: "plan" }),
    chat("worker-c", "Lint readout", "ready", { note: "Checks pass", reportNote: "Checks pass", reportId: "report" }),
    chat("coord", "Coordinator", "idle", { parent: null }),
    chat("docs-coord", "Support", "idle", { project: "docs", parent: null }),
    chat("outside", "Not a project", "needs-you", { project: null }),
    chat("old-coord", "Old archive", "needs-you", { project: "old" }),
  ],
  tasks: [card("plan", "RE-1", "Verify docs", "planned"), card("task", "RE-2", "Verify rollout", "in-flight"),
    card("block", "RE-3", "Pick a channel", "blocked", { blocker: "Needed a decision" }),
    card("done", "RE-4", "Shipped early", "done", { verification: "Tests pass" })],
  library: [plan, mockup],
});
const boards = (tab, scope) => ({ place: { tab, ...(scope ? { scope } : {}) } });
function board(ui, { snapshot = defaultSnapshot, view = boards("Workers"), rex = true, read, canEdit = project => project === "release" } = {}) {
  void browseProjects(ui.ctx, { snapshot: () => ({ board: snapshot() }), self: "coord", view, rex, read: read ?? (ref => ref.kind === "entry"
    ? { entry: ref.id === "html" ? mockup : ref.revision === 1 ? { ...plan, revision: 1, body: "Earlier plan" } : plan,
      revisions: ref.id === "entry" ? [plan, { ...plan, revision: 1, status: "draft" }] : [mockup] } : {}),
    canEdit, handoffs: true, onClose: ui.onClose });
  return ui.render();
}

test("24×6 always keeps a blocker and a running row, even in a long queue", t => {
  const ui = terminal(t, { rows: 6, cols: 24, bindings: { "tui.select.down": ["m"] } });
  const fixture = defaultSnapshot();
  fixture.rows.push(...Array.from({ length: 30 }, (_, i) => chat("wait" + i, "Wait " + i, "needs-you", { updated: i + 2 })));
  const frame = board(ui, { snapshot: () => fixture });
  assert.match(frame, /B32 W1/);
  assert.match(frame, /Question/);
  assert.match(frame, /RE-1 Running/);
  assert.match(frame, /Enter Details/);
  assert.match(frame, /; Actions.*\? Keys/);
  ui.press("m", "m", "m", "m");
  assert.match(ui.render(), /Running/);
});

test("Tasks shows four lanes wide, one lane at 80, stable numbers and folded Done", t => {
  const ui = terminal(t, { cols: 120 });
  const wide = board(ui, { view: boards("Tasks", "release") });
  assert.match(wide, /Planned.*In Progress.*Blocked.*Done/);
  assert.match(wide, /RE-1.*! RE-2.*RE-3/);
  assert.doesNotMatch(wide, /Shipped early/);
  ui.tui.terminal.columns = 80;
  assert.match(ui.render(), /RE-1 Verify docs/);
  assert.doesNotMatch(ui.render(), /Verify rollout/);
  ui.press(RIGHT, RIGHT, RIGHT);
  assert.doesNotMatch(ui.render(), /Shipped early/);
  ui.press(ENTER);
  assert.match(ui.render(), /RE-4 Shipped early/);
});

test("the wide Done lane advertises the remapped expand key", t => {
  const ui = terminal(t, { cols: 120, bindings: { "tui.select.confirm": ["a"] } });
  board(ui, { view: boards("Tasks", "release") });
  ui.press(RIGHT, RIGHT, RIGHT, ENTER);
  const folded = ui.render();
  assert.match(folded, /> a Expand/);
  assert.doesNotMatch(folded, /Enter to expand|Shipped early/);
  ui.press("a");
  assert.match(ui.render(), /RE-4 Shipped early/);
});

test("a wide pane with only one body row shows its action target, not just lane captions", t => {
  const ui = terminal(t, { rows: 4, cols: 120 });
  const fixture = defaultSnapshot();
  fixture.tasks.splice(1, 0, card("second", "RE-5", "Plan a follow-up", "planned", { rank: 2 }));
  const wide = board(ui, { view: boards("Tasks", "release"), snapshot: () => fixture });
  assert.match(wide, /Planned.*In Progress.*Blocked.*Done/);
  ui.tui.terminal.rows = 3;
  ui.input(ENTER);
  ui.input("\x1b[1;2B");
  assert.equal(ui.closed, false, "resize invalidates the old action target until paint");
  const short = ui.render();
  assert.match(short, /> RE-1 Verify docs/);
  assert.doesNotMatch(short, /Planned.*In Progress/);
  assert.deepEqual(ui.press("\x1b[1;2B"), { kind: "reorder-task", expected: 1, rank: 1, direction: 1,
    ref: { kind: "task", project: "release", id: "plan" } });
});

test("task move targets the visible UUID and metadata without opening a chat", t => {
  const ui = terminal(t);
  board(ui, { view: boards("Tasks", "release") });
  assert.deepEqual(ui.press("\x1b[1;2C"), { kind: "move-task", expected: 1, lane: "in-flight",
    ref: { kind: "task", project: "release", id: "plan" } });
});

test("Find commits with zero matches and typing remapped letters cannot open anything", t => {
  const ui = terminal(t, { bindings: { "tui.select.down": ["j"], "tui.select.confirm": ["a"] } });
  board(ui);
  ui.press("/", ..."zzzaj", ENTER);
  assert.match(ui.render(), /Find: zzzaj/);
  assert.match(ui.render(), /No matches/);
  ui.press("b");
  assert.match(ui.render(), /Which channel|Staging audit/);
  ui.press(ESC);
  assert.match(ui.render(), /Find: zzzaj/);
});

test("blocker jumps ignore even a filter from a previous jump and Esc restores it", t => {
  const ui = terminal(t);
  board(ui, { view: boards("Tasks", "release") });
  ui.press("b", "/", ..."lint", ENTER);
  assert.match(ui.render(), /Find: lint/);
  assert.match(ui.render(), /> Lint readout/);
  ui.press("b");
  assert.match(ui.render(), /> ! RE-2 Staging audit/);
  assert.doesNotMatch(ui.render(), /Find: lint/);
  ui.press(ESC);
  assert.match(ui.render(), /Find: lint/);
  assert.match(ui.render(), /> Lint readout/);
  ui.press(ESC);
  assert.match(ui.render(), /RE-1 Verify docs/);
});

test("batched keys preserve text and movement without taking an action on an unpainted row", t => {
  const ui = terminal(t);
  board(ui);
  ui.input("/");
  for (const char of "Build running") ui.input(char);
  ui.input(ENTER);
  assert.match(ui.render(), /Find: Build running/);
  assert.match(ui.render(), /RE-1 Build running/);
});

test("batched arrows accumulate, but Enter cannot activate a not-yet-painted target", t => {
  const ui = terminal(t);
  board(ui);
  ui.input(DOWN);
  ui.input(DOWN);
  ui.input(ENTER);
  assert.match(ui.render(), /> − Working/);
  assert.doesNotMatch(ui.render(), /Ordinary chat ·/);
  ui.press(DOWN, ENTER);
  assert.match(ui.render(), /Ordinary chat · Build running/);
});

test("batched movement uses the destination lane while actions still need a paint", t => {
  const ui = terminal(t, { cols: 120 });
  const fixture = defaultSnapshot();
  fixture.tasks.splice(2, 0, card("second", "RE-5", "Rollout follow-up", "in-flight", { rank: 2 }));
  board(ui, { view: boards("Tasks", "release"), snapshot: () => fixture });
  ui.input(RIGHT);
  ui.input(DOWN);
  ui.input(ENTER);
  ui.input("\x1b[1;2C");
  assert.equal(ui.closed, false);
  const frame = ui.render();
  assert.match(frame, /> RE-5 Rollout follow-up/);
  assert.doesNotMatch(frame, /Work history/);
  ui.press(ENTER);
  assert.match(ui.render(), /RE-5 · Rollout follow-up/);
});

test("Find selects a matching lane and includes folded Done at narrow widths", t => {
  const ui = terminal(t, { cols: 80 });
  board(ui, { view: boards("Tasks", "release") });
  ui.press("/", ..."shipped", ENTER);
  assert.match(ui.render(), /RE-4 Shipped early/);
  assert.doesNotMatch(ui.render(), /No matches/);
});

test("Actions can reach every lane if Pi remaps both arrows", t => {
  const ui = terminal(t, { bindings: { "tui.select.up": ["left"], "tui.select.down": ["right"] } });
  board(ui, { view: boards("Tasks", "release"), canEdit: () => false });
  ui.press("m", RIGHT, RIGHT, RIGHT, ENTER);
  assert.match(ui.render(), /Task lanes/);
  ui.press(RIGHT, RIGHT, ENTER);
  assert.match(ui.render(), /RE-3 Pick a channel/);
});

test("switching tabs preserves the filter; selecting a project is searchable and reversible", t => {
  const ui = terminal(t);
  board(ui);
  ui.press("1");
  assert.match(ui.render(), /Project for Tasks/);
  ui.press(..."release", ENTER);
  assert.match(ui.render(), /RE-1 Verify docs/);
  ui.press("/", ..."docs", ENTER, "2", "1");
  assert.match(ui.render(), /Find: docs/);
  ui.press("s", ..."old", ENTER);
  assert.match(ui.render(), /old · archived/);
  ui.press(ESC);
  assert.match(ui.render(), /Find: docs/);
});

test("the searchable project picker shows physical keys and allows remapped letters in its filter", t => {
  const ui = terminal(t, { bindings: { "tui.select.confirm": ["a"], "tui.select.cancel": ["q"], "tui.select.down": ["j"] } });
  board(ui);
  ui.press("1", ..."relea");
  const frame = ui.render();
  assert.match(frame, /Project for Tasks/);
  assert.match(frame, /relea/);
  assert.match(frame, /Enter Select/);
  assert.match(frame, /↑\/↓ Move · Esc Back/);
  assert.doesNotMatch(frame, /a Select|q Back|j Move/);
  ui.press(..."se", ENTER);
  assert.match(ui.render(), /RE-1 Verify docs/);
});

test("a worker Enter only opens details; related Library links are not dispatch pins", t => {
  const ui = terminal(t);
  board(ui);
  ui.press(ENTER);
  assert.match(ui.render(), /Which channel/);
  assert.match(ui.render(), /No pinned plan recorded/);
  ui.press("l", DOWN, ENTER);
  assert.match(ui.render(), /Use the preview channel/);
  assert.match(ui.render(), /entry@2/);
  ui.press(ESC);
  assert.match(ui.render(), /Which channel/);
  assert.deepEqual(ui.press("o"), { kind: "open-chat", ref: { kind: "chat", project: "release", id: "worker-a" } });
});

test("open actions match the chat's saved transcript or attached Rex pane", t => {
  for (const [rex, attached, block, path, available] of [
    [false, true, "pane", "/chat", false], [true, true, null, "/chat", false],
    [true, true, "pane", null, true], [false, false, null, "/chat", true],
    [true, false, null, "/chat", true], [true, false, null, null, false],
  ]) {
    const ui = terminal(t);
    const fixture = defaultSnapshot();
    Object.assign(fixture.rows.find(row => row.id === "worker-a"), { attached, block, path });
    Object.assign(fixture.rows.find(row => row.id === "coord"), { attached, block, path });
    const frame = board(ui, { snapshot: () => fixture, rex });
    assert.equal(/o (?:Open chat in Rex|Resume chat)/.test(frame), available);
    ui.press("m");
    assert.equal(ui.render().includes("Open Coordinator"), available);
    ui.press(ESC, ENTER);
    assert.match(ui.render(), /Ordinary chat · Staging audit/);
    assert.deepEqual(ui.press("o"), available
      ? { kind: "open-chat", ref: { kind: "chat", project: "release", id: "worker-a" } } : undefined);
  }
});

test("HTML Enter requests Leaf for the exact selected revision; highlighting does not open it", t => {
  const ui = terminal(t, { cols: 112 });
  const view = boards("Library", "release");
  board(ui, { view });
  ui.press("/", ..."mockup", ENTER);
  assert.match(ui.render(), /Enter View HTML in Leaf/);
  assert.match(ui.render(), /Mockup as text/);
  ui.press(TAB, DOWN);
  assert.deepEqual(ui.press(ENTER), { kind: "open-leaf", ref: { kind: "entry", id: "html", project: "release", revision: 1 } });
});

test("the Library reader can revisit immutable revisions", t => {
  const ui = terminal(t);
  board(ui, { view: boards("Library", "release") });
  ui.press(ENTER, "m", DOWN, DOWN, ENTER, DOWN, ENTER);
  assert.match(ui.render(), /Earlier plan/);
  assert.match(ui.render(), /entry@1/);
  ui.press(ESC);
  assert.match(ui.render(), /Use the preview channel/);
});

test("refresh never retargets a key before paint; resize invalidates old geometry", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const ui = terminal(t);
  const fixture = defaultSnapshot();
  board(ui, { snapshot: () => fixture });
  fixture.rows.unshift(chat("other", "Another question", "needs-you", { updated: 0 }));
  t.mock.timers.tick(1500);
  ui.tui.terminal.columns = 24;
  ui.input(ENTER);
  assert.doesNotMatch(ui.render(), /Question \/ input:/);
  ui.press(ENTER);
  assert.match(ui.render(), /Which\s+channel/);
  ui.close();
  assert.equal(ui.closed, true);
});

test("stale, no matches, and empty states are distinct, with no standalone or archived leak", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const ui = terminal(t);
  let fresh = true;
  const first = board(ui, { snapshot: () => { if (!fresh) throw new Error("Reader disconnected"); return defaultSnapshot(); } });
  assert.doesNotMatch(first, /Not a project|Old archive/);
  fresh = false;
  t.mock.timers.tick(1600);
  assert.match(ui.render(), /Stale.*Reader disconnected/s);
  assert.equal(ui.press("o"), undefined);
  assert.equal(ui.closed, false);
});

test("an explicit read-result action carries the exact receipt and offered text", t => {
  const ui = terminal(t);
  board(ui);
  ui.press("/", ..."lint", ENTER, ENTER, "m", DOWN);
  assert.match(ui.render(), /> Mark result read/);
  assert.deepEqual(ui.press(ENTER), { kind: "read-result", ref: { kind: "chat", id: "worker-c", project: "release" },
    updated: 1, receipt: "report", title: "Lint readout", note: "Checks pass" });
});

test("a finished ordinary turn offers acknowledgement without a report or new receipt", t => {
  for (const reportId of [null, "old-report"]) {
    const ui = terminal(t);
    const fixture = defaultSnapshot();
    const ready = fixture.rows.find(row => row.id === "worker-c");
    Object.assign(ready, { updated: 9, reportId, reportNote: reportId ? "Historical note" : null, note: null });
    board(ui, { snapshot: () => fixture });
    ui.press("/", ..."lint", ENTER, ENTER, "m", DOWN);
    assert.match(ui.render(), /> Mark result read/);
    assert.deepEqual(ui.press(ENTER), { kind: "read-result", ref: { kind: "chat", project: "release", id: "worker-c" },
      updated: 9, receipt: reportId, title: "Lint readout", note: null });
  }
});

test("a Done handback offers acknowledgment only while its report is unread", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const ui = terminal(t);
  const fixture = defaultSnapshot();
  const finished = chat("finished", "Finished check", "done", { note: "Checked", reportNote: "Checked", reportId: "done-report", reportState: "done" });
  fixture.rows.push(finished);
  board(ui, { snapshot: () => fixture });
  ui.press("/", ..."Finished check", ENTER, ENTER, "m");
  assert.match(ui.render(), /Mark result read/);
  ui.press(ESC);
  finished.reportState = "ready"; // Acknowledgment preserves the ID and note in the registry.
  finished.updated++;
  t.mock.timers.tick(1500);
  ui.render();
  ui.press("m");
  assert.doesNotMatch(ui.render(), /Mark result read/);
  ui.press(ESC);
  assert.match(ui.render(), /Note: Checked/);
});

const handoff = {
  id: "message-a", senderTitle: "Release", senderProject: "release", recipientTitle: "Docs",
  read: null, sentAt: 1, note: "Top line\n" + Array(30).fill("Middle line").join("\n") + "\nLast line",
};

test("handoff reading and reply use Pi navigation and preserve the message", (t) => {
  const ui = terminal(t, { rows: 6, bindings: { "tui.select.confirm": "x", "tui.select.pageDown": "d" } });
  const marked = [], view = {};
  const options = { view, chatTitle: "Docs", canReply: true, page: () => ({ rows: [handoff], older: null }),
    markRead: (id) => marked.push(id) };
  void browseHandoffs(ui.ctx, { ...options, onClose: ui.onClose });
  assert.match(ui.render(), /Inbox/);
  ui.press("x", "d");
  assert.deepEqual(marked, [handoff.id]);
  assert.doesNotMatch(ui.render(), /Top line/);
  ui.press(END);
  assert.match(ui.render(), /Last line/);
  assert.equal(ui.press("r").id, handoff.id);
  const resumed = terminal(t);
  void browseHandoffs(resumed.ctx, { ...options, onClose: resumed.onClose });
  assert.match(resumed.render(), /Last line/);
});

test("short inbox shows how to reach older and newer pages", (t) => {
  const ui = terminal(t, { rows: 6, cols: 24 });
  const older = { ...handoff, id: "older" };
  void browseHandoffs(ui.ctx, { view: {}, chatTitle: "Docs", canReply: false, onClose: ui.onClose,
    page: (_sent, before) => before === null ? { rows: [handoff], older: 42 } : { rows: [older], older: null },
    markRead() {} });
  assert.match(ui.render(), /Page 1 →/);
  ui.press(RIGHT);
  assert.match(ui.render(), /Page 2 ←/);
});

test("a confirmation supports paging but cannot approve until the end was displayed", (t) => {
  const ui = terminal(t, { rows: 5, cols: 28 });
  void confirmHandoff(ui.ctx, { label: "Release", note: handoff.note }, undefined, ui.onClose);
  assert.match(ui.render(), /Release/);
  ui.press("y", PGDN);
  assert.equal(ui.closed, false);
  assert.doesNotMatch(ui.render(), /Top line/);
  ui.input(END);
  ui.input("y");
  assert.equal(ui.closed, false, "no confirmation before the final preview frame");
  assert.match(ui.render(), /Last line/);
  assert.equal(ui.press("y"), true);
});
