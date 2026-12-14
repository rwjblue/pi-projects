use crate::db::{ActorAuth, Registry, allocate_card};
use crate::model::{
    ActiveDigestTask, ArtifactFormat, ChatState, DigestTask, DigestTaskBucket, DigestTasks, Entry,
    EntryInfo, EntryKind, EntryStatus, Snapshot, Task, TaskEvent, TaskStatus, Visibility,
    collapse_spaces, field,
};
use anyhow::{Result, bail};
use rusqlite::{OptionalExtension, params};
use std::collections::HashSet;
use std::path::Path;
use uuid::Uuid;

const CARDS_SELECT: &str =
    "SELECT t.id, t.project, t.title, t.outcome, t.status, t.owner, t.next_action, t.verification, t.updated, c.label, c.rank, c.blocker
     FROM project_tasks t JOIN task_cards c ON c.task=t.id";

const HEAD_COND: &str = "v.revision=(SELECT MAX(revision) FROM library_revisions WHERE entry=e.id)";

const DOC_INFO_COLS: &str =
    "e.id, e.project, v.task, v.title, v.kind, CASE WHEN v.revision=(SELECT MAX(revision) FROM library_revisions WHERE entry=e.id) THEN e.status ELSE 'draft' END AS status,
     v.source, v.at AS updated, v.revision, v.format, v.actor";

const STATIC_HTML_TAGS: &[&str] = &[
    "html",
    "head",
    "title",
    "body",
    "main",
    "article",
    "section",
    "header",
    "footer",
    "figure",
    "figcaption",
    "div",
    "span",
    "p",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "ul",
    "ol",
    "li",
    "dl",
    "dt",
    "dd",
    "blockquote",
    "pre",
    "code",
    "b",
    "strong",
    "i",
    "em",
    "s",
    "del",
    "ins",
    "small",
    "sub",
    "sup",
    "kbd",
    "samp",
    "var",
    "mark",
    "abbr",
    "cite",
    "q",
    "table",
    "caption",
    "thead",
    "tbody",
    "tfoot",
    "tr",
    "th",
    "td",
    "br",
    "hr",
    "details",
    "summary",
    "time",
];

#[derive(Debug, Default, Clone)]
pub struct TaskDraft {
    pub id: Option<String>,
    pub title: Option<String>,
    pub outcome: Option<String>,
    pub status: Option<TaskStatus>,
    pub owner: Option<String>,
    pub next_action: Option<String>,
    pub verification: Option<String>,
    pub blocker: Option<String>,
    pub expected: Option<i64>,
    pub placement: Option<String>,
}

#[derive(Debug, Default, Clone)]
pub struct EntryDraft {
    pub id: Option<String>,
    pub title: Option<String>,
    pub kind: Option<EntryKind>,
    pub body: Option<String>,
    pub task: Option<Option<String>>,
    pub source: Option<Option<String>>,
    pub format: Option<ArtifactFormat>,
    pub fallback: Option<String>,
}

pub fn check_static_html(body: &str) -> Result<()> {
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            let rest = &body[i + 1..];
            let Some(close) = rest.find('>') else {
                bail!(
                    "Use static HTML with text and standard formatting tags only (no attributes, scripts, forms, or external assets). Escape literal '<' as &lt;."
                );
            };
            let inside = &rest[..close];
            if inside.contains('<') {
                bail!(
                    "Use static HTML with text and standard formatting tags only (no attributes, scripts, forms, or external assets). Escape literal '<' as &lt;."
                );
            }
            let tag = inside.trim();
            if tag.eq_ignore_ascii_case("!doctype html") {
                i += 1 + close + 1;
                continue;
            }
            let stripped = tag.strip_prefix('/').unwrap_or(tag);
            let stripped = stripped.strip_suffix('/').unwrap_or(stripped).trim_end();
            let valid_name = !stripped.is_empty()
                && stripped.as_bytes()[0].is_ascii_alphabetic()
                && stripped
                    .as_bytes()
                    .iter()
                    .all(|b| b.is_ascii_alphanumeric())
                && STATIC_HTML_TAGS.contains(&stripped.to_ascii_lowercase().as_str());
            if !valid_name {
                bail!(
                    "Use static HTML with text and standard formatting tags only (no attributes, scripts, forms, or external assets). Escape literal '<' as &lt;."
                );
            }
            i += 1 + close + 1;
        } else {
            i += 1;
        }
    }
    Ok(())
}

fn is_valid_task_ref(id: &str) -> bool {
    let len = id.len();
    (3..=36).contains(&len) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn is_hex_prefix(id: &str, min_len: usize) -> bool {
    let len = id.len();
    (min_len..=36).contains(&len) && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

fn map_task(r: &rusqlite::Row<'_>) -> rusqlite::Result<Task> {
    let status_str: String = r.get(4)?;
    let status = status_str
        .parse::<TaskStatus>()
        .unwrap_or(TaskStatus::Planned);
    Ok(Task {
        id: r.get(0)?,
        project: r.get(1)?,
        title: r.get(2)?,
        outcome: r.get(3)?,
        status,
        owner: r.get(5)?,
        next_action: r.get(6)?,
        verification: r.get(7)?,
        updated: r.get(8)?,
        label: r.get(9)?,
        rank: r.get(10)?,
        blocker: r.get(11)?,
    })
}

fn map_entry_info(r: &rusqlite::Row<'_>) -> rusqlite::Result<EntryInfo> {
    let kind_str: String = r.get(4)?;
    let status_str: String = r.get(5)?;
    let format_str: String = r.get(9)?;
    Ok(EntryInfo {
        id: r.get(0)?,
        project: r.get(1)?,
        task: r.get(2)?,
        title: r.get(3)?,
        kind: kind_str.parse::<EntryKind>().unwrap_or(EntryKind::Summary),
        status: status_str
            .parse::<EntryStatus>()
            .unwrap_or(EntryStatus::Draft),
        source: r.get(6)?,
        updated: r.get(7)?,
        revision: r.get(8)?,
        format: format_str
            .parse::<ArtifactFormat>()
            .unwrap_or(ArtifactFormat::Markdown),
        actor: r.get(10)?,
    })
}

fn map_entry(r: &rusqlite::Row<'_>) -> rusqlite::Result<Entry> {
    let info = map_entry_info(r)?;
    Ok(Entry {
        info,
        body: r.get(11)?,
        fallback: r.get(12)?,
    })
}

impl Registry {
    pub fn tasks(&self, scope: Option<&str>) -> Result<Vec<Task>> {
        if let Some(proj) = scope {
            let sql = format!("{CARDS_SELECT} WHERE t.project=? ORDER BY c.rank, t.id");
            let mut stmt = self.conn.prepare(&sql)?;
            let out = stmt
                .query_map(params![proj], map_task)?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            Ok(out)
        } else {
            let sql = format!("{CARDS_SELECT} ORDER BY c.rank, t.id");
            let mut stmt = self.conn.prepare(&sql)?;
            let out = stmt
                .query_map([], map_task)?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            Ok(out)
        }
    }

    pub fn task(&self, id: &str, scope: &str) -> Result<Task> {
        if !is_valid_task_ref(id) {
            bail!("Use a task ID shown on the board.");
        }
        let sql = format!(
            "{CARDS_SELECT} WHERE t.project=? AND (c.label=? OR (? AND substr(t.id,1,?)=?)) LIMIT 2"
        );
        let is_hex = i64::from(is_hex_prefix(id, 8));
        let mut stmt = self.conn.prepare(&sql)?;
        let matches: Vec<Task> = stmt
            .query_map(
                params![
                    scope,
                    id.to_uppercase(),
                    is_hex,
                    id.len() as i64,
                    id.to_lowercase()
                ],
                map_task,
            )?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        if matches.len() != 1 {
            bail!("No single task matches that ID in this project.");
        }
        Ok(matches.into_iter().next().unwrap())
    }

    pub fn digest_tasks(&self, scope: &str) -> Result<DigestTasks> {
        const ACTIVE_LIMIT: usize = 10;
        const PLANNED_LIMIT: usize = 8;
        const DONE_LIMIT: usize = 5;

        let mut active_stmt = self.conn.prepare(
            "SELECT c.label, t.title, t.status, t.next_action, c.blocker
             FROM project_tasks t JOIN task_cards c ON c.task=t.id
             WHERE t.project=? AND t.status IN ('in-flight','blocked')
             ORDER BY c.rank, t.id LIMIT ?",
        )?;
        let mut active: Vec<ActiveDigestTask> = active_stmt
            .query_map(params![scope, (ACTIVE_LIMIT + 1) as i64], |r| {
                let st: String = r.get(2)?;
                Ok(ActiveDigestTask {
                    label: r.get(0)?,
                    title: r.get(1)?,
                    status: st.parse::<TaskStatus>().unwrap_or(TaskStatus::InFlight),
                    next_action: r.get(3)?,
                    blocker: r.get(4)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let active_more = active.len() > ACTIVE_LIMIT;
        active.truncate(ACTIVE_LIMIT);

        let mut planned_stmt = self.conn.prepare(
            "SELECT c.label, t.title
             FROM project_tasks t JOIN task_cards c ON c.task=t.id
             WHERE t.project=? AND t.status='planned'
             ORDER BY c.rank, t.id LIMIT ?",
        )?;
        let mut planned: Vec<DigestTask> = planned_stmt
            .query_map(params![scope, (PLANNED_LIMIT + 1) as i64], |r| {
                Ok(DigestTask {
                    label: r.get(0)?,
                    title: r.get(1)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let planned_more = planned.len() > PLANNED_LIMIT;
        planned.truncate(PLANNED_LIMIT);

        let mut done_stmt = self.conn.prepare(
            "SELECT c.label, t.title
             FROM project_tasks t JOIN task_cards c ON c.task=t.id
             LEFT JOIN task_history done ON done.sequence=(SELECT sequence FROM task_history
               WHERE task=t.id AND kind IN ('create','move','import') ORDER BY sequence DESC LIMIT 1)
             WHERE t.project=? AND t.status='done'
             ORDER BY COALESCE(done.at,t.updated) DESC, done.sequence DESC, t.id LIMIT ?",
        )?;
        let mut done: Vec<DigestTask> = done_stmt
            .query_map(params![scope, (DONE_LIMIT + 1) as i64], |r| {
                Ok(DigestTask {
                    label: r.get(0)?,
                    title: r.get(1)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let done_more = done.len() > DONE_LIMIT;
        done.truncate(DONE_LIMIT);

        Ok(DigestTasks {
            active: DigestTaskBucket {
                items: active,
                more: active_more,
            },
            planned: DigestTaskBucket {
                items: planned,
                more: planned_more,
            },
            done: DigestTaskBucket {
                items: done,
                more: done_more,
            },
        })
    }

    pub fn library_index(&self, scope: Option<&str>) -> Result<Vec<EntryInfo>> {
        if let Some(proj) = scope {
            let sql = format!(
                "SELECT {DOC_INFO_COLS} FROM project_library e JOIN library_revisions v ON v.entry=e.id
                 WHERE {HEAD_COND} AND e.project=? ORDER BY e.updated DESC, e.id"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let out = stmt
                .query_map(params![proj], map_entry_info)?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            Ok(out)
        } else {
            let sql = format!(
                "SELECT {DOC_INFO_COLS} FROM project_library e JOIN library_revisions v ON v.entry=e.id
                 WHERE {HEAD_COND} ORDER BY e.updated DESC, e.id"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let out = stmt
                .query_map([], map_entry_info)?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            Ok(out)
        }
    }

    pub fn library(&self, scope: Option<&str>) -> Result<Vec<Entry>> {
        if let Some(proj) = scope {
            let sql = format!(
                "SELECT {DOC_INFO_COLS}, v.body, v.fallback FROM project_library e JOIN library_revisions v ON v.entry=e.id
                 WHERE {HEAD_COND} AND e.project=? ORDER BY e.updated DESC, e.id"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let out = stmt
                .query_map(params![proj], map_entry)?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            Ok(out)
        } else {
            let sql = format!(
                "SELECT {DOC_INFO_COLS}, v.body, v.fallback FROM project_library e JOIN library_revisions v ON v.entry=e.id
                 WHERE {HEAD_COND} ORDER BY e.updated DESC, e.id"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let out = stmt
                .query_map([], map_entry)?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            Ok(out)
        }
    }

    pub fn entry(&self, id: &str, scope: &str, revision: Option<i64>) -> Result<Entry> {
        if !is_hex_prefix(id, 8) {
            bail!("Use a Library ID shown on the board.");
        }
        let matches: Vec<Entry> = if let Some(rev) = revision {
            let sql = format!(
                "SELECT {DOC_INFO_COLS}, v.body, v.fallback FROM project_library e JOIN library_revisions v ON v.entry=e.id
                 WHERE e.project=? AND substr(e.id,1,?)=? AND v.revision=? LIMIT 2"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            stmt.query_map(
                params![scope, id.len() as i64, id.to_lowercase(), rev],
                map_entry,
            )?
            .collect::<std::result::Result<Vec<_>, _>>()?
        } else {
            let sql = format!(
                "SELECT {DOC_INFO_COLS}, v.body, v.fallback FROM project_library e JOIN library_revisions v ON v.entry=e.id
                 WHERE e.project=? AND substr(e.id,1,?)=? AND {HEAD_COND} LIMIT 2"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            stmt.query_map(
                params![scope, id.len() as i64, id.to_lowercase()],
                map_entry,
            )?
            .collect::<std::result::Result<Vec<_>, _>>()?
        };
        if matches.len() != 1 {
            bail!("No single Library revision matches that ID in this project.");
        }
        Ok(matches.into_iter().next().unwrap())
    }

    pub fn revisions(&self, id: &str, scope: &str) -> Result<Vec<EntryInfo>> {
        let resolved = self.entry(id, scope, None)?;
        let sql = format!(
            "SELECT {DOC_INFO_COLS} FROM project_library e JOIN library_revisions v ON v.entry=e.id
             WHERE e.project=? AND e.id=? ORDER BY v.revision DESC"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let out = stmt
            .query_map(params![scope, resolved.info.id], map_entry_info)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(out)
    }

    pub fn history(&self, id: &str, scope: &str) -> Result<Vec<TaskEvent>> {
        let card = self.task(id, scope)?;
        let mut stmt = self.conn.prepare(
            "SELECT sequence, at, actor, kind, note, chat, document, revision, receipt
             FROM task_history WHERE task=? ORDER BY sequence DESC LIMIT 250",
        )?;
        let mut events: Vec<TaskEvent> = stmt
            .query_map(params![card.id], |r| {
                Ok(TaskEvent {
                    sequence: r.get(0)?,
                    at: r.get(1)?,
                    actor: r.get(2)?,
                    kind: r.get(3)?,
                    note: r.get(4)?,
                    chat: r.get(5)?,
                    document: r.get(6)?,
                    revision: r.get(7)?,
                    receipt: r.get(8)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        events.reverse();
        Ok(events)
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_event(
        &self,
        task_id: &str,
        actor: &str,
        kind: &str,
        note: &str,
        chat: Option<&str>,
        document: Option<&str>,
        revision: Option<i64>,
        receipt: Option<&str>,
    ) -> Result<()> {
        self.conn.execute(
            "INSERT INTO task_history(task,at,actor,kind,note,chat,document,revision,receipt) VALUES(?,?,?,?,?,?,?,?,?)",
            params![task_id, self.now(), actor, kind, note, chat, document, revision, receipt],
        )?;
        Ok(())
    }

    pub fn record_report(
        &self,
        chat: &str,
        id: &str,
        scope: &str,
        kind: &str,
        note: &str,
        receipt: Option<&str>,
    ) -> Result<()> {
        let card = self.task(id, scope)?;
        self.insert_event(&card.id, chat, kind, note, Some(chat), None, None, receipt)
    }

    fn lane_rank(&self, scope: &str, status: TaskStatus, placement: Option<&str>) -> Result<i64> {
        let top = placement == Some("top");
        let sql = if top {
            "SELECT COALESCE(MIN(c.rank), 0) FROM task_cards c JOIN project_tasks t ON c.task=t.id WHERE t.project=? AND t.status=?"
        } else {
            "SELECT COALESCE(MAX(c.rank), 0) FROM task_cards c JOIN project_tasks t ON c.task=t.id WHERE t.project=? AND t.status=?"
        };
        let rank: i64 = self
            .conn
            .query_row(sql, params![scope, status.as_str()], |r| r.get(0))?;
        Ok(rank + if top { -1 } else { 1 })
    }

    pub fn link_chat(
        &self,
        auth: &ActorAuth,
        id: &str,
        related: &str,
        expected: i64,
    ) -> Result<()> {
        self.tx(|reg| {
            let actor = reg.authorize(auth)?;
            let card = reg.task(id, &actor.project)?;
            if card.updated != expected {
                bail!("Task changed. Review it again before linking.");
            }
            let target = reg.chat_row(related)?;
            let Some(target) = target else {
                bail!("Link an ordinary chat in this project to an open task.");
            };
            if card.status == TaskStatus::Done
                || target.project.as_deref() != Some(actor.project.as_str())
                || actor.chat_id.as_deref() == Some(target.id.as_str())
            {
                bail!("Link an ordinary chat in this project to an open task.");
            }
            if let Some(ref existing_task) = target.task
                && existing_task != &card.id
            {
                bail!("This chat is already linked to a different task.");
            }
            let changes = reg.conn.execute(
                "INSERT INTO task_chats(chat,task) VALUES(?,?) ON CONFLICT(chat) DO UPDATE SET task=excluded.task
                 WHERE task_chats.task<>excluded.task",
                params![related, card.id],
            )?;
            if changes > 0 {
                reg.insert_event(
                    &card.id,
                    &actor.actor,
                    "link",
                    &format!("Linked chat: {}", target.title),
                    Some(related),
                    None,
                    None,
                    None,
                )?;
            }
            Ok(())
        })
    }

    pub fn reorder_task(
        &self,
        auth: &ActorAuth,
        id: &str,
        expected: i64,
        expected_rank: i64,
        direction: i32,
    ) -> Result<bool> {
        let changed = self.tx(|reg| {
            let actor = reg.authorize(auth)?;
            let card = reg.task(id, &actor.project)?;
            if card.updated != expected
                || card.rank != expected_rank
                || (direction != -1 && direction != 1)
            {
                bail!("Check the card order before moving again.");
            }
            let sql =
                format!("{CARDS_SELECT} WHERE t.project=? AND t.status=? ORDER BY c.rank, t.id");
            let mut stmt = reg.conn.prepare(&sql)?;
            let mut lane: Vec<Task> = stmt
                .query_map(params![actor.project, card.status.as_str()], map_task)?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            drop(stmt);
            let Some(from) = lane.iter().position(|t| t.id == card.id) else {
                return Ok(None);
            };
            let to = (from as isize) + (direction as isize);
            if to < 0 || (to as usize) >= lane.len() {
                return Ok(None);
            }
            lane.swap(from, to as usize);
            for (idx, item) in lane.iter().enumerate() {
                reg.conn.execute(
                    "UPDATE task_cards SET rank=? WHERE task=?",
                    params![idx as i64, item.id],
                )?;
            }
            reg.insert_event(
                &card.id,
                &actor.actor,
                "reorder",
                &format!(
                    "Moved {} in the lane.",
                    if direction < 0 { "up" } else { "down" }
                ),
                None,
                None,
                None,
                None,
            )?;
            Ok(Some(actor))
        })?;
        if let Some(actor) = changed {
            let _ = self.sync_current_markdown(&actor.project, Path::new(&actor.cwd));
            return Ok(true);
        }
        Ok(false)
    }

    pub fn save_task(&self, auth: &ActorAuth, spec: TaskDraft) -> Result<Task> {
        let (saved, cwd, changed) = self.tx(|reg| {
            let actor = reg.authorize(auth)?;
            let previous = match spec.id.as_deref() {
                Some(ref_id) => Some(reg.task(ref_id, &actor.project)?),
                None => None,
            };
            if let Some(exp) = spec.expected
                && previous.as_ref().map(|p| p.updated) != Some(exp)
            {
                bail!("Task changed. Review it again before saving.");
            }
            let id = previous
                .as_ref()
                .map(|p| p.id.clone())
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            let title = collapse_spaces(&field(
                spec.title
                    .as_deref()
                    .or_else(|| previous.as_ref().map(|p| p.title.as_str())),
                160,
                "Title",
            )?);
            let outcome = field(
                spec.outcome
                    .as_deref()
                    .or_else(|| previous.as_ref().map(|p| p.outcome.as_str())),
                3000,
                "Outcome",
            )?;
            let status = spec
                .status
                .or_else(|| previous.as_ref().map(|p| p.status))
                .unwrap_or(TaskStatus::Planned);
            let owner = collapse_spaces(&field(
                spec.owner
                    .as_deref()
                    .or_else(|| previous.as_ref().map(|p| p.owner.as_str()))
                    .or(Some("Coordinator")),
                160,
                "Owner",
            )?);
            if let Some(ref placement) = spec.placement
                && placement != "top"
                && placement != "bottom"
            {
                bail!("Choose top or bottom placement.");
            }

            let mut verification: Option<String> = None;
            if status == TaskStatus::Done
                && previous.as_ref().map(|p| p.status) != Some(TaskStatus::Done)
            {
                if let Some(ref prev) = previous {
                    let delegated: Option<i64> = reg
                        .conn
                        .query_row(
                            "SELECT 1 FROM project_runs
                             WHERE project=? AND task IN (?, ?) AND status IN ('running','waiting','blocked') LIMIT 1",
                            params![actor.project, prev.id, prev.label],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if delegated.is_some() {
                        bail!("Settle the task's delegated runs before closing it.");
                    }
                }
                let mut stmt = reg.conn.prepare(
                    "SELECT c.id FROM task_chats tc JOIN chats c ON tc.chat=c.id
                     WHERE tc.task=? AND c.project=?",
                )?;
                let links: Vec<String> = stmt
                    .query_map(params![id, actor.project], |r| r.get(0))?
                    .collect::<std::result::Result<Vec<_>, _>>()?;
                drop(stmt);
                for chat_id in links {
                    let Some(linked) = reg.chat_row(&chat_id)? else {
                        bail!(
                            "This task has a retired assignment whose disposition cannot be verified here."
                        );
                    };
                    if linked.report.as_deref() == Some("needs-you") || linked.prompt.is_some() {
                        bail!("Resolve the linked chat's question before closing the task.");
                    }
                    let view_state = reg.view_chat(&linked).state;
                    if matches!(linked.activity.as_str(), "queued" | "working" | "interrupted")
                        || linked.launch_at.is_some()
                        || matches!(
                            view_state,
                            ChatState::Queued | ChatState::Working | ChatState::Interrupted
                        )
                    {
                        bail!("Wait for assigned chats to settle before closing the task.");
                    }
                }
            }
            if status == TaskStatus::Done {
                verification = Some(field(
                    spec.verification
                        .as_deref()
                        .or_else(|| previous.as_ref().and_then(|p| p.verification.as_deref())),
                    2000,
                    "Verification",
                )?);
            }
            let transitioning = previous.as_ref().map(|p| p.status) != Some(status);
            let blocker = if status == TaskStatus::Blocked {
                Some(field(
                    spec.blocker.as_deref().or_else(|| {
                        if transitioning {
                            None
                        } else {
                            previous.as_ref().and_then(|p| p.blocker.as_deref())
                        }
                    }),
                    1000,
                    "Blocker",
                )?)
            } else {
                None
            };
            let needs_action = (status == TaskStatus::Blocked && transitioning)
                || (status != TaskStatus::Done
                    && previous.as_ref().map(|p| p.status) == Some(TaskStatus::Done));
            let next_action = if status == TaskStatus::Done {
                String::new()
            } else {
                let candidate = if needs_action {
                    spec.next_action.as_deref()
                } else {
                    spec.next_action
                        .as_deref()
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            previous
                                .as_ref()
                                .map(|p| p.next_action.as_str())
                                .filter(|s| !s.is_empty())
                        })
                        .or(Some("Decide the next step."))
                };
                field(candidate, 1000, "Next action")?
            };

            if let Some(ref prev) = previous
                && !transitioning
                && title == prev.title
                && outcome == prev.outcome
                && owner == prev.owner
                && next_action == prev.next_action
                && blocker == prev.blocker
                && verification == prev.verification
            {
                if let Some(ref placement) = spec.placement {
                    let rank = reg.lane_rank(&actor.project, status, Some(placement.as_str()))?;
                    reg.conn.execute(
                        "UPDATE task_cards SET rank=? WHERE task=?",
                        params![rank, id],
                    )?;
                    reg.insert_event(
                        &id,
                        &actor.actor,
                        "reorder",
                        &format!("Moved to {placement} of lane."),
                        None,
                        None,
                        None,
                        None,
                    )?;
                }
                return Ok((
                    reg.task(&id, &actor.project)?,
                    actor.cwd,
                    spec.placement.is_some(),
                ));
            }

            let rank = if transitioning || spec.placement.is_some() {
                reg.lane_rank(&actor.project, status, spec.placement.as_deref())?
            } else {
                previous.as_ref().unwrap().rank
            };

            reg.conn.execute(
                "INSERT INTO project_tasks(id,project,title,outcome,status,owner,next_action,verification,updated)
                 VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
                 title=excluded.title, outcome=excluded.outcome, status=excluded.status, owner=excluded.owner,
                 next_action=excluded.next_action, verification=excluded.verification, updated=MAX(project_tasks.updated+1, excluded.updated)",
                params![
                    id,
                    actor.project,
                    title,
                    outcome,
                    status.as_str(),
                    owner,
                    next_action,
                    verification,
                    reg.now()
                ],
            )?;
            if previous.is_none() {
                allocate_card(&reg.conn, &actor.project, &id, rank)?;
            }
            reg.conn.execute(
                "UPDATE task_cards SET rank=?, blocker=? WHERE task=?",
                params![rank, blocker, id],
            )?;

            let (kind, note) = match previous {
                None => ("create", format!("Created in {}.", status.as_str())),
                Some(ref prev) => {
                    let mut changes = Vec::new();
                    if title != prev.title {
                        changes.push("title".to_string());
                    }
                    if outcome != prev.outcome {
                        changes.push("outcome".to_string());
                    }
                    if owner != prev.owner {
                        changes.push(format!("owner → {owner}"));
                    }
                    if next_action != prev.next_action {
                        changes.push("next action".to_string());
                    }
                    if blocker != prev.blocker
                        && let Some(ref b) = blocker
                    {
                        changes.push(format!("blocker: {b}"));
                    }
                    if verification != prev.verification
                        && let Some(ref v) = verification
                    {
                        changes.push(format!("verification: {v}"));
                    }
                    let joined = changes.join("; ");
                    if transitioning {
                        let suffix = if joined.is_empty() {
                            String::new()
                        } else {
                            format!(" · {joined}")
                        };
                        (
                            "move",
                            format!("{} → {}{}", prev.status.as_str(), status.as_str(), suffix),
                        )
                    } else {
                        ("edit", joined)
                    }
                }
            };
            reg.insert_event(&id, &actor.actor, kind, &note, None, None, None, None)?;
            Ok((reg.task(&id, &actor.project)?, actor.cwd, true))
        })?;
        if changed {
            let _ = self.sync_current_markdown(&saved.project, Path::new(&cwd));
        }
        Ok(saved)
    }

    pub fn save_entry(&self, auth: &ActorAuth, spec: EntryDraft) -> Result<Entry> {
        self.tx(|reg| {
            let actor = reg.authorize(auth)?;
            let previous = match spec.id.as_deref() {
                Some(ref_id) => Some(reg.entry(ref_id, &actor.project, None)?),
                None => None,
            };
            if let Some(ref prev) = previous
                && prev.info.status != EntryStatus::Draft
            {
                bail!("Only a draft can be edited. Create a new document to replace it.");
            }
            let id = previous
                .as_ref()
                .map(|p| p.info.id.clone())
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            let title = collapse_spaces(&field(
                spec.title
                    .as_deref()
                    .or_else(|| previous.as_ref().map(|p| p.info.title.as_str())),
                160,
                "Title",
            )?);
            let kind = spec
                .kind
                .or_else(|| previous.as_ref().map(|p| p.info.kind))
                .ok_or_else(|| anyhow::anyhow!("Choose a summary, position, design, or report."))?;
            let format = spec
                .format
                .or_else(|| previous.as_ref().map(|p| p.info.format))
                .unwrap_or(ArtifactFormat::Markdown);
            let body = field(
                spec.body
                    .as_deref()
                    .or_else(|| previous.as_ref().map(|p| p.body.as_str())),
                64_000,
                "Document",
            )?;
            if format == ArtifactFormat::Html {
                check_static_html(&body)?;
            }
            let fallback = if format == ArtifactFormat::Html {
                Some(field(
                    spec.fallback
                        .as_deref()
                        .or_else(|| previous.as_ref().and_then(|p| p.fallback.as_deref())),
                    32_000,
                    "Text fallback",
                )?)
            } else {
                None
            };
            let source = match spec.source {
                Some(None) => None,
                None => previous.as_ref().and_then(|p| p.info.source.clone()),
                Some(Some(ref s)) => Some(collapse_spaces(&field(Some(s.as_str()), 500, "Source")?)),
            };
            let related = match spec.task {
                Some(opt) => opt,
                None => previous.as_ref().and_then(|p| p.info.task.clone()),
            };
            let task_id = match related.as_deref() {
                Some(ref_id) => Some(reg.task(ref_id, &actor.project)?.id),
                None => None,
            };
            let revision = previous.as_ref().map(|p| p.info.revision).unwrap_or(0) + 1;
            let state = if kind == EntryKind::Report {
                EntryStatus::Published
            } else {
                EntryStatus::Draft
            };
            let at = reg.now();
            reg.conn.execute(
                "INSERT INTO project_library VALUES(?,?,?,?,?,?,'',?,?) ON CONFLICT(id) DO UPDATE SET
                 task=excluded.task, title=excluded.title, kind=excluded.kind, status=excluded.status,
                 body='', source=excluded.source, updated=excluded.updated",
                params![
                    id,
                    actor.project,
                    task_id,
                    title,
                    kind.as_str(),
                    state.as_str(),
                    source,
                    at
                ],
            )?;
            reg.conn.execute(
                "INSERT INTO library_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                params![
                    id,
                    revision,
                    title,
                    kind.as_str(),
                    task_id,
                    source,
                    at,
                    format.as_str(),
                    body,
                    fallback,
                    actor.actor
                ],
            )?;
            if let Some(ref tid) = task_id {
                reg.insert_event(
                    tid,
                    &actor.actor,
                    if state == EntryStatus::Published {
                        "publish"
                    } else {
                        "draft"
                    },
                    &title,
                    None,
                    Some(&id),
                    Some(revision),
                    None,
                )?;
            }
            reg.entry(&id, &actor.project, None)
        })
    }

    pub fn entry_status(
        &self,
        auth: &ActorAuth,
        id: &str,
        status: EntryStatus,
        revision: i64,
        replaces: Option<(&str, i64)>,
    ) -> Result<Entry> {
        self.tx(|reg| {
            let actor = reg.authorize(auth)?;
            let previous = reg.entry(id, &actor.project, None)?;
            if previous.info.revision != revision {
                bail!("The Library revision changed. Review the latest version first.");
            }
            if !((status == EntryStatus::Accepted && previous.info.status == EntryStatus::Draft)
                || (status == EntryStatus::Superseded
                    && previous.info.status == EntryStatus::Accepted))
            {
                bail!("Accept a draft or supersede an accepted entry.");
            }
            if let Some((old_id, old_rev)) = replaces {
                let old = reg.entry(old_id, &actor.project, None)?;
                if status != EntryStatus::Accepted
                    || old.info.status != EntryStatus::Accepted
                    || old.info.revision != old_rev
                {
                    bail!("The revision to replace changed. Review it again.");
                }
                reg.conn.execute(
                    "UPDATE project_library SET status='superseded', updated=? WHERE id=?",
                    params![reg.now(), old.info.id],
                )?;
                if let Some(ref tid) = old.info.task {
                    reg.insert_event(
                        tid,
                        &actor.actor,
                        "superseded",
                        &old.info.title,
                        None,
                        Some(&old.info.id),
                        Some(old.info.revision),
                        None,
                    )?;
                }
            }
            reg.conn.execute(
                "UPDATE project_library SET status=?, updated=? WHERE id=?",
                params![status.as_str(), reg.now(), previous.info.id],
            )?;
            if let Some(ref tid) = previous.info.task {
                reg.insert_event(
                    tid,
                    &actor.actor,
                    status.as_str(),
                    &previous.info.title,
                    None,
                    Some(&previous.info.id),
                    Some(revision),
                    None,
                )?;
            }
            reg.entry(&previous.info.id, &actor.project, None)
        })
    }

    pub fn known_home(&self, name: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row(
                "SELECT session FROM rex_homes WHERE project=?",
                params![name],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten())
    }

    pub fn home(&self, name: &str) -> Result<(String, Option<String>)> {
        self.conn.execute(
            "INSERT INTO rex_homes(project,key) VALUES(?,?) ON CONFLICT(project) DO NOTHING",
            params![name, Uuid::new_v4().to_string()],
        )?;
        Ok(self.conn.query_row(
            "SELECT key, session FROM rex_homes WHERE project=?",
            params![name],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }

    pub fn remember_home(&self, name: &str, key: &str, session: &str) -> Result<()> {
        let changes = self.conn.execute(
            "UPDATE rex_homes SET session=? WHERE project=? AND key=? AND (session IS NULL OR session=?)",
            params![session, name, key, session],
        )?;
        if changes != 1 {
            bail!("The Rex project home changed. Reopen Projects and try again.");
        }
        Ok(())
    }

    pub fn forget_home(&self, name: &str, key: &str, session: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE rex_homes SET key=?, session=NULL WHERE project=? AND key=? AND session=?",
            params![Uuid::new_v4().to_string(), name, key, session],
        )?;
        Ok(())
    }

    pub fn take_layout(&self, chat: &str, pid: i64) -> Result<String> {
        self.tx(|reg| {
            let lease: Option<(i64, i64)> = reg
                .conn
                .query_row(
                    "SELECT started, pid FROM rex_layout_leases WHERE chat=?",
                    params![chat],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((started, lease_pid)) = lease
                && reg.now() - started < 120_000
                && reg.is_alive(lease_pid)
            {
                bail!("A Rex layout change is already in progress for this chat.");
            }
            let key = Uuid::new_v4().to_string();
            reg.conn.execute(
                "INSERT INTO rex_layout_leases VALUES(?,?,?,?) ON CONFLICT(chat) DO UPDATE SET
                 key=excluded.key, pid=excluded.pid, started=excluded.started",
                params![chat, key, pid, reg.now()],
            )?;
            Ok(key)
        })
    }

    pub fn release_layout(&self, chat: &str, key: &str) -> Result<()> {
        self.conn.execute(
            "DELETE FROM rex_layout_leases WHERE chat=? AND key=?",
            params![chat, key],
        )?;
        Ok(())
    }

    pub fn project_snapshot(
        &self,
        scope: Option<&str>,
        visibility: Visibility,
    ) -> Result<Snapshot> {
        let projects: Vec<_> = self
            .projects()?
            .into_iter()
            .filter(|p| {
                scope.map(|s| s == p.name).unwrap_or(true)
                    && match visibility {
                        Visibility::All => true,
                        Visibility::Archived => p.archived_at.is_some(),
                        Visibility::Active => p.archived_at.is_none(),
                    }
            })
            .collect();
        let visible: HashSet<&str> = projects.iter().map(|p| p.name.as_str()).collect();
        let rows = self
            .list_chats(scope)?
            .into_iter()
            .filter(|r| {
                r.project
                    .as_deref()
                    .map(|p| visible.contains(p))
                    .unwrap_or(false)
            })
            .collect();
        let tasks = self
            .tasks(scope)?
            .into_iter()
            .filter(|t| visible.contains(t.project.as_str()))
            .collect();
        let library = self
            .library_index(scope)?
            .into_iter()
            .filter(|e| visible.contains(e.project.as_str()))
            .collect();
        Ok(Snapshot {
            projects,
            rows,
            tasks,
            library,
        })
    }
}
