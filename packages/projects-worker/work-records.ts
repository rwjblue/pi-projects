import type { Statement } from "./storage.ts";

export const recordsSchema = `
  CREATE TABLE IF NOT EXISTS task_sequences (
    project TEXT PRIMARY KEY REFERENCES projects(name), prefix TEXT UNIQUE NOT NULL, next INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS task_cards (
    task TEXT PRIMARY KEY REFERENCES project_tasks(id), label TEXT UNIQUE NOT NULL, rank INTEGER NOT NULL, blocker TEXT
  );
  CREATE TABLE IF NOT EXISTS task_history (
    sequence INTEGER PRIMARY KEY, task TEXT NOT NULL REFERENCES project_tasks(id), at INTEGER NOT NULL,
    actor TEXT, kind TEXT NOT NULL, note TEXT NOT NULL, chat TEXT REFERENCES chats(id),
    document TEXT REFERENCES project_library(id), revision INTEGER, receipt TEXT
  );
  CREATE INDEX IF NOT EXISTS task_history_by_task ON task_history(task, sequence);
  CREATE TABLE IF NOT EXISTS library_revisions (
    entry TEXT NOT NULL REFERENCES project_library(id), revision INTEGER NOT NULL, title TEXT NOT NULL,
    kind TEXT NOT NULL, task TEXT REFERENCES project_tasks(id), source TEXT, at INTEGER NOT NULL,
    format TEXT NOT NULL, body TEXT NOT NULL, fallback TEXT, actor TEXT,
    PRIMARY KEY (entry, revision)
  );
`;

export const artifactFormats = ["markdown", "text", "html"] as const;
export type ArtifactFormat = typeof artifactFormats[number];
export type TaskEvent = {
  sequence: number; at: number; actor: string | null; kind: string; note: string;
  chat: string | null; document: string | null; revision: number | null; receipt: string | null;
};

export function allocateCard(sql: Statement, project: string, task: string, rank: number) {
  if (!sql("SELECT 1 FROM task_sequences WHERE project=?").get(project)) {
    const parts = project.split("-").filter(Boolean);
    const base = (parts.length > 1 ? parts.map(part => part[0]).join("") : project.slice(0, 2)).slice(0, 6).toUpperCase();
    let prefix = base, suffix = 2;
    while (sql("SELECT 1 FROM task_sequences WHERE prefix=?").get(prefix)) prefix = `${base}${suffix++}`;
    sql("INSERT INTO task_sequences VALUES(?,?,1)").run(project, prefix);
  }
  const { prefix, next } = sql<{ prefix: string; next: number }>("SELECT prefix,next FROM task_sequences WHERE project=?").get(project)!;
  sql("UPDATE task_sequences SET next=next+1 WHERE project=?").run(project);
  sql("INSERT INTO task_cards(task,label,rank) VALUES(?,?,?)").run(task, `${prefix}-${next}`, rank);
}

// The old registry only has a current snapshot, not creation or edit history.
// Called only in the format migration, inside the writer transaction.
export function importWork(sql: Statement) {
  for (const { id, project, updated } of sql<{ id: string; project: string; updated: number }>(
    "SELECT id,project,updated FROM project_tasks ORDER BY project,id").all()) {
    allocateCard(sql, project, id, updated * -1);
    sql("INSERT INTO task_history(task,at,kind,note) VALUES(?,?,'import','Imported task snapshot; earlier history was not recorded.')")
      .run(id, updated);
  }
  sql(`INSERT INTO library_revisions(entry,revision,title,kind,task,source,at,format,body)
    SELECT id,1,title,kind,task,source,updated,'markdown',body FROM project_library`).run();
}

// Leaf opens this as a local document, not a page in its WebKit browser.
// Use an allowlist of inert, attribute-free markup rather than trying to
// remove active tags from arbitrary HTML. The original is never sent to a browser.
const staticTags = new Set("html head title body main article section header footer figure figcaption div span p h1 h2 h3 h4 h5 h6 ul ol li dl dt dd blockquote pre code b strong i em s del ins small sub sup kbd samp var mark abbr cite q table caption thead tbody tfoot tr th td br hr details summary time".split(" "));
export function checkStaticHtml(body: string) {
  for (const match of body.matchAll(/<([^<>]*)>|</g)) {
    const tag = match[1]?.trim();
    if (tag && /^!doctype html$/i.test(tag)) continue;
    const name = tag?.match(/^\/?([a-z][a-z0-9]*)\s*\/?$/i)?.[1];
    if (!name || !staticTags.has(name.toLowerCase())) {
      throw new Error("Use static HTML with text and standard formatting tags only (no attributes, scripts, forms, or external assets). Escape literal '<' as &lt;.");
    }
  }
}
