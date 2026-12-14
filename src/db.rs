use crate::model::{Chat, ChatState, Project, ReportState, line, validate_project_slug};
use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

pub const LEASE_MS: i64 = 30_000;
pub const LAUNCH_MS: i64 = 60_000;
pub const ROTATION_TICKET_PREFIX: &str = "rotate-";
pub const PRD1: i32 = 0x5052_4431;
pub const APPLICATION_ID: i32 = 0x5052_4432;
pub const FORMAT: i32 = 1;

const NEEDS_UPGRADE: &str =
    "This Projects registry needs an offline upgrade. See projects upgrade --help.";

pub const HANDOFF_SCHEMA: &str = r#"
  CREATE TABLE IF NOT EXISTS handoffs (
    id TEXT PRIMARY KEY, sender TEXT NOT NULL REFERENCES chats(id), sender_project TEXT, sender_title TEXT NOT NULL,
    recipient TEXT NOT NULL REFERENCES chats(id), recipient_project TEXT, recipient_title TEXT NOT NULL,
    note TEXT NOT NULL, reply_to TEXT REFERENCES handoffs(id), sent_at INTEGER NOT NULL, read_at INTEGER,
    request TEXT UNIQUE
  );
  CREATE INDEX IF NOT EXISTS handoff_inbox ON handoffs(recipient);
  CREATE INDEX IF NOT EXISTS handoff_sent ON handoffs(sender);
  CREATE INDEX IF NOT EXISTS handoff_unread ON handoffs(recipient) WHERE read_at IS NULL;
"#;

pub const WORK_SCHEMA: &str = r#"
  CREATE TABLE IF NOT EXISTS project_tasks (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(name), title TEXT NOT NULL,
    outcome TEXT NOT NULL, status TEXT NOT NULL, owner TEXT NOT NULL, next_action TEXT NOT NULL,
    verification TEXT, updated INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tasks_by_project ON project_tasks(project, updated);
  CREATE TABLE IF NOT EXISTS task_chats (
    chat TEXT PRIMARY KEY REFERENCES chats(id), task TEXT NOT NULL REFERENCES project_tasks(id)
  );
  CREATE INDEX IF NOT EXISTS chats_by_task ON task_chats(task);
  CREATE TABLE IF NOT EXISTS project_library (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(name), task TEXT REFERENCES project_tasks(id),
    title TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL, source TEXT, updated INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS library_by_project ON project_library(project, updated);
  CREATE TABLE IF NOT EXISTS rex_homes (
    project TEXT PRIMARY KEY REFERENCES projects(name), key TEXT NOT NULL, session TEXT UNIQUE
  );
  CREATE TABLE IF NOT EXISTS rex_layout_leases (
    chat TEXT PRIMARY KEY REFERENCES chats(id), key TEXT NOT NULL, pid INTEGER NOT NULL, started INTEGER NOT NULL
  );
"#;

pub const RECORDS_SCHEMA: &str = r#"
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
"#;

pub const LOOP_SCHEMA: &str = r#"
  CREATE TABLE IF NOT EXISTS project_settings (
    project TEXT PRIMARY KEY REFERENCES projects(name),
    autonomy TEXT NOT NULL DEFAULT 'work-pr',
    repo_cwd TEXT,
    updated INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS project_runs (
    run_id TEXT PRIMARY KEY,
    project TEXT NOT NULL REFERENCES projects(name),
    task TEXT,
    agent TEXT,
    lane TEXT NOT NULL DEFAULT 'fast',
    workspace TEXT,
    pr_url TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    note TEXT,
    updated INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS run_history_by_project ON project_runs(project, updated, run_id);
  CREATE INDEX IF NOT EXISTS active_runs_by_project ON project_runs(project, updated, run_id) WHERE status IN ('running','waiting','blocked');
  CREATE INDEX IF NOT EXISTS settled_run_prs_by_project ON project_runs(project, updated, run_id) WHERE pr_url IS NOT NULL AND NOT (status IN ('running','waiting','blocked'));
  CREATE TABLE IF NOT EXISTS project_parked (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL REFERENCES projects(name),
    title TEXT NOT NULL,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS parked_by_project ON project_parked(project, status, updated DESC);
  CREATE TRIGGER IF NOT EXISTS project_runs_guard_task_done
  BEFORE UPDATE OF status ON project_tasks
  WHEN NEW.status = 'done' AND OLD.status <> 'done' AND EXISTS (
    SELECT 1 FROM project_runs r
    LEFT JOIN task_cards c ON c.task = NEW.id
    WHERE r.project = NEW.project
      AND r.task IN (NEW.id, c.label)
      AND r.status IN ('running','waiting','blocked')
  )
  BEGIN
    SELECT RAISE(ABORT, 'Settle the task''s delegated runs before closing it.');
  END;
  CREATE TRIGGER IF NOT EXISTS project_runs_guard_archive
  BEFORE INSERT ON archived_projects
  WHEN EXISTS (
    SELECT 1 FROM project_runs
    WHERE project = NEW.project AND status IN ('running','waiting','blocked')
  )
  BEGIN
    SELECT RAISE(ABORT, 'Settle the project''s delegated runs before closing it.');
  END;
"#;

pub const CURRENT_SCHEMA_TAIL: &str = r#"
  CREATE TABLE IF NOT EXISTS former_project_memberships (
    chat TEXT NOT NULL REFERENCES chats(id), project TEXT NOT NULL REFERENCES projects(name), PRIMARY KEY (chat, project)
  );
"#;

pub const SELECT_CHATS: &str = r#"
  SELECT chats.id, chats.title, chats.cwd, chats.path, chats.project, chats.parent, chats.mode,
         chats.request, chats.digest, chats.report, chats.report_id, chats.note, chats.prompt,
         chats.activity, chats.owner, chats.pid, chats.block, chats.heartbeat, chats.launch,
         chats.launch_at, chats.updated,
         (SELECT count(*) FROM handoffs WHERE recipient=chats.id AND read_at IS NULL) AS unread_handoffs,
         (SELECT tc.task FROM task_chats tc JOIN project_tasks t ON tc.task=t.id
           WHERE tc.chat=chats.id AND t.project=chats.project) AS task
  FROM (SELECT * FROM chats WHERE mode IS NULL AND request IS NULL) AS chats
"#;

#[derive(Debug, Clone)]
pub struct ChatRow {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub path: Option<String>,
    pub project: Option<String>,
    pub parent: Option<String>,
    pub task: Option<String>,
    pub mode: Option<String>,
    pub request: Option<String>,
    pub digest: Option<String>,
    pub report: Option<String>,
    pub report_id: Option<String>,
    pub note: Option<String>,
    pub prompt: Option<String>,
    pub activity: String,
    pub owner: Option<String>,
    pub pid: Option<i64>,
    pub block: Option<String>,
    pub heartbeat: Option<i64>,
    pub launch: Option<String>,
    pub launch_at: Option<i64>,
    pub updated: i64,
    pub unread_handoffs: i64,
}

#[derive(Debug, Clone)]
pub enum ActorAuth {
    Coordinator {
        chat_id: String,
        owner: String,
    },
    Direct {
        project: String,
        actor: String,
        cwd: String,
    },
}

#[derive(Debug, Clone)]
pub struct ResolvedActor {
    pub project: String,
    pub actor: String,
    pub cwd: String,
    pub chat_id: Option<String>,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub fn default_file() -> Result<PathBuf> {
    if let Ok(override_dir) = env::var("PI_PROJECTS_DIR")
        && !override_dir.is_empty()
    {
        let p = PathBuf::from(&override_dir);
        if !p.is_absolute() {
            bail!("PI_PROJECTS_DIR must be an absolute path.");
        }
        return Ok(p.join("durable-board.sqlite"));
    }
    if let Ok(override_dir) = env::var("PROJECTS_DIR")
        && !override_dir.is_empty()
    {
        let p = PathBuf::from(&override_dir);
        if !p.is_absolute() {
            bail!("PROJECTS_DIR must be an absolute path.");
        }
        return Ok(p.join("durable-board.sqlite"));
    }
    #[cfg(windows)]
    {
        let base = env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| {
                env::var_os("USERPROFILE")
                    .map(PathBuf::from)
                    .map(|h| h.join("AppData").join("Local"))
            })
            .context("Could not determine LOCALAPPDATA or USERPROFILE.")?;
        Ok(base
            .join("pi-projects-durable")
            .join("durable-board.sqlite"))
    }
    #[cfg(not(windows))]
    {
        let base = env::var_os("XDG_STATE_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| {
                env::var_os("HOME")
                    .map(PathBuf::from)
                    .map(|h| h.join(".local").join("state"))
            })
            .context("Could not determine XDG_STATE_HOME or HOME.")?;
        Ok(base
            .join("pi-projects-durable")
            .join("durable-board.sqlite"))
    }
}

pub fn live_pid(pid: i64) -> bool {
    if pid <= 0 {
        return false;
    }
    #[cfg(unix)]
    {
        let res = unsafe { libc::kill(pid as libc::pid_t, 0) };
        if res == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
    #[cfg(windows)]
    {
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        const STILL_ACTIVE: u32 = 259;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn OpenProcess(
                dw_desired_access: u32,
                b_inherit_handle: i32,
                dw_process_id: u32,
            ) -> *mut std::ffi::c_void;
            fn GetExitCodeProcess(h_process: *mut std::ffi::c_void, lp_exit_code: *mut u32) -> i32;
            fn CloseHandle(h_object: *mut std::ffi::c_void) -> i32;
        }
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
            if handle.is_null() {
                return false;
            }
            let mut exit_code: u32 = 0;
            let ok = GetExitCodeProcess(handle, &mut exit_code);
            CloseHandle(handle);
            ok != 0 && exit_code == STILL_ACTIVE
        }
    }
}

fn managed_ledger(dir: &Path) -> PathBuf {
    dir.join("managed.sqlite")
}

fn configure_conn(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;",
    )?;
    Ok(())
}

fn app_id(conn: &Connection) -> Result<i32> {
    Ok(conn.query_row("PRAGMA application_id", [], |r| r.get(0))?)
}

fn user_version(conn: &Connection) -> Result<i32> {
    Ok(conn.query_row("PRAGMA user_version", [], |r| r.get(0))?)
}

fn verify_format(conn: &Connection) -> Result<()> {
    let format = app_id(conn)?;
    if format == PRD1 {
        bail!("{NEEDS_UPGRADE}");
    }
    if format != APPLICATION_ID || user_version(conn)? != FORMAT {
        bail!(
            "This is not a supported ordinary Projects registry. Leave unrelated databases intact."
        );
    }
    Ok(())
}

fn new_schema_sql() -> String {
    format!(
        r#"
    CREATE TABLE IF NOT EXISTS projects (name TEXT PRIMARY KEY, coordinator TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS archived_projects (
      project TEXT PRIMARY KEY REFERENCES projects(name), archived_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL, path TEXT,
      project TEXT REFERENCES projects(name), parent TEXT, mode TEXT, request TEXT, digest TEXT,
      report TEXT, report_id TEXT, note TEXT, prompt TEXT, activity TEXT NOT NULL DEFAULT 'idle',
      owner TEXT, pid INTEGER, block TEXT, heartbeat INTEGER,
      launch TEXT, launch_at INTEGER, updated INTEGER NOT NULL, UNIQUE(request)
    );
    {HANDOFF_SCHEMA}
    {WORK_SCHEMA}
    {RECORDS_SCHEMA}
    {LOOP_SCHEMA}
    {CURRENT_SCHEMA_TAIL}
    PRAGMA user_version={FORMAT};
    PRAGMA application_id={APPLICATION_ID};
"#
    )
}

fn current_schema_sql() -> String {
    format!("{LOOP_SCHEMA}\n{CURRENT_SCHEMA_TAIL}")
}

#[cfg(unix)]
fn set_mode_0600(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn set_mode_0600(_path: &Path) {}

#[cfg(unix)]
fn create_dir_private(dir: &Path) -> Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    if !dir.exists() {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder.create(dir)?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn create_dir_private(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir)?;
    Ok(())
}

fn set_wal_mode_with_retry(conn: &Connection) -> Result<()> {
    let current: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
    if current.eq_ignore_ascii_case("wal") {
        return Ok(());
    }
    let deadline = Instant::now() + Duration::from_millis(5000);
    loop {
        match conn.execute_batch("PRAGMA journal_mode=WAL;") {
            Ok(()) => return Ok(()),
            Err(rusqlite::Error::SqliteFailure(err, _))
                if err.code == rusqlite::ErrorCode::DatabaseBusy && Instant::now() < deadline =>
            {
                thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(e.into()),
        }
    }
}

fn has_current_tables(conn: &Connection) -> Result<bool> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_schema
         WHERE type='table' AND name IN ('project_settings','project_runs','project_parked','former_project_memberships')",
        [],
        |r| r.get(0),
    )?;
    Ok(count == 4)
}

pub fn allocate_card(conn: &Connection, project: &str, task: &str, rank: i64) -> Result<()> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM task_sequences WHERE project=?",
            params![project],
            |r| r.get(0),
        )
        .optional()?;
    if exists.is_none() {
        let parts: Vec<&str> = project.split('-').filter(|s| !s.is_empty()).collect();
        let base_raw: String = if parts.len() > 1 {
            parts
                .iter()
                .filter_map(|p| p.chars().next())
                .collect::<String>()
        } else {
            project.chars().take(2).collect()
        };
        let base: String = base_raw.chars().take(6).collect::<String>().to_uppercase();
        let mut prefix = base.clone();
        let mut suffix = 2u32;
        while conn
            .query_row(
                "SELECT 1 FROM task_sequences WHERE prefix=?",
                params![prefix],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .is_some()
        {
            prefix = format!("{base}{suffix}");
            suffix += 1;
        }
        conn.execute(
            "INSERT INTO task_sequences VALUES(?,?,1)",
            params![project, prefix],
        )?;
    }
    let (prefix, next): (String, i64) = conn.query_row(
        "SELECT prefix, next FROM task_sequences WHERE project=?",
        params![project],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    conn.execute(
        "UPDATE task_sequences SET next=next+1 WHERE project=?",
        params![project],
    )?;
    conn.execute(
        "INSERT INTO task_cards(task,label,rank) VALUES(?,?,?)",
        params![task, format!("{prefix}-{next}"), rank],
    )?;
    Ok(())
}

fn import_work(conn: &Connection) -> Result<()> {
    let mut stmt =
        conn.prepare("SELECT id, project, updated FROM project_tasks ORDER BY project, id")?;
    let rows: Vec<(String, String, i64)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    drop(stmt);
    for (id, project, updated) in rows {
        allocate_card(conn, &project, &id, -updated)?;
        conn.execute(
            "INSERT INTO task_history(task,at,kind,note) VALUES(?,?,'import','Imported task snapshot; earlier history was not recorded.')",
            params![id, updated],
        )?;
    }
    conn.execute(
        "INSERT INTO library_revisions(entry,revision,title,kind,task,source,at,format,body)
         SELECT id,1,title,kind,task,source,updated,'markdown',body FROM project_library",
        [],
    )?;
    Ok(())
}

/// Offline PRD1 -> PRD2 upgrade with owner-only `VACUUM INTO` backup.
pub fn upgrade_registry(backup: &Path, file: &Path) -> Result<()> {
    upgrade_registry_with_alive(backup, file, live_pid)
}

pub fn upgrade_registry_with_alive(
    backup: &Path,
    file: &Path,
    alive: fn(i64) -> bool,
) -> Result<()> {
    let file = if file.is_absolute() {
        file.to_path_buf()
    } else {
        env::current_dir()?.join(file)
    };
    let parent = file.parent().context("Registry path has no parent.")?;
    if !file.exists() || managed_ledger(parent).exists() {
        bail!("Select an existing ordinary PRD1 registry to upgrade.");
    }
    if backup.exists() {
        bail!("Backup path already exists; choose a fresh backup path.");
    }
    let conn = Connection::open(&file)?;
    configure_conn(&conn)?;

    let check_offline = |c: &Connection| -> Result<()> {
        if app_id(c)? != PRD1 {
            bail!("Only a recognized PRD1 Projects registry can be upgraded.");
        }
        let mut stmt =
            c.prepare("SELECT pid FROM chats WHERE owner IS NOT NULL AND pid IS NOT NULL")?;
        let pids: Vec<i64> = stmt
            .query_map([], |r| r.get(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        if pids.into_iter().any(|p| p > 0 && alive(p)) {
            bail!("Close attached Pi sessions and old sidecars before upgrading.");
        }
        Ok(())
    };

    check_offline(&conn)?;

    // Ensure parent dir exists for backup; VACUUM INTO requires the destination file not to exist yet,
    // so create backup with VACUUM INTO and immediately tighten permissions to 0600 + fsync.
    if let Some(bp) = backup.parent()
        && !bp.as_os_str().is_empty()
    {
        fs::create_dir_all(bp)?;
    }
    conn.execute("VACUUM INTO ?", params![backup.to_string_lossy().as_ref()])?;
    set_mode_0600(backup);
    if let Ok(f) = fs::File::open(backup) {
        let _ = f.sync_all();
    }

    conn.execute_batch("BEGIN IMMEDIATE;")?;
    let res: Result<()> = (|| {
        check_offline(&conn)?;
        conn.execute_batch(&format!(
            "{HANDOFF_SCHEMA}\n{WORK_SCHEMA}\n{RECORDS_SCHEMA}\n{LOOP_SCHEMA}\n{CURRENT_SCHEMA_TAIL}"
        ))?;
        import_work(&conn)?;
        conn.execute_batch(&format!(
            "PRAGMA user_version={FORMAT}; PRAGMA application_id={APPLICATION_ID};"
        ))?;
        Ok(())
    })();
    match res {
        Ok(()) => {
            conn.execute_batch("COMMIT;")?;
            Ok(())
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

pub struct OpenOptions {
    pub file: PathBuf,
    pub read_only: bool,
    pub existing: bool,
    pub alive: fn(i64) -> bool,
    pub now: fn() -> i64,
}

impl OpenOptions {
    pub fn rw(file: PathBuf) -> Self {
        Self {
            file,
            read_only: false,
            existing: false,
            alive: live_pid,
            now: now_ms,
        }
    }

    pub fn ro(file: PathBuf) -> Self {
        Self {
            file,
            read_only: true,
            existing: true,
            alive: live_pid,
            now: now_ms,
        }
    }
}

pub struct Registry {
    pub conn: Connection,
    pub file: PathBuf,
    pub read_only: bool,
    pub alive: fn(i64) -> bool,
    pub now: fn() -> i64,
}

impl Registry {
    pub fn open(opts: OpenOptions) -> Result<Self> {
        let file = if opts.file.is_absolute() {
            opts.file
        } else {
            env::current_dir()?.join(opts.file)
        };
        let parent = file.parent().context("Registry path has no parent.")?;
        if managed_ledger(parent).exists() {
            bail!(
                "Use pi-projects status --store for managed assignments. Ordinary Projects cannot attach to this store."
            );
        }
        if opts.existing && !file.exists() {
            bail!("No Projects registry exists.");
        }
        if !opts.read_only && !opts.existing {
            create_dir_private(parent)?;
        }

        let flags = if opts.read_only {
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX
        } else {
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
        };
        let conn = Connection::open_with_flags(&file, flags)?;
        configure_conn(&conn)?;

        if opts.read_only || opts.existing {
            verify_format(&conn)?;
            if !opts.read_only && !has_current_tables(&conn)? {
                conn.execute_batch(&current_schema_sql())?;
            }
        } else {
            let needs_init = app_id(&conn)? != APPLICATION_ID
                || user_version(&conn)? != FORMAT
                || !has_current_tables(&conn)?;
            if needs_init {
                conn.execute_batch("BEGIN IMMEDIATE;")?;
                let init_res: Result<()> = (|| {
                    let is_empty: bool = app_id(&conn)? == 0
                        && conn
                            .query_row(
                                "SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1",
                                [],
                                |r| r.get::<_, i64>(0),
                            )
                            .optional()?
                            .is_none();
                    if is_empty {
                        set_mode_0600(&file);
                        conn.execute_batch(&new_schema_sql())?;
                    }
                    verify_format(&conn)?;
                    if !has_current_tables(&conn)? {
                        conn.execute_batch(&current_schema_sql())?;
                    }
                    Ok(())
                })();
                match init_res {
                    Ok(()) => conn.execute_batch("COMMIT;")?,
                    Err(e) => {
                        let _ = conn.execute_batch("ROLLBACK;");
                        return Err(e);
                    }
                }
            }
            set_wal_mode_with_retry(&conn)?;
        }

        Ok(Self {
            conn,
            file,
            read_only: opts.read_only,
            alive: opts.alive,
            now: opts.now,
        })
    }

    pub fn open_if_exists(file: PathBuf) -> Result<Option<Self>> {
        if !file.exists() {
            return Ok(None);
        }
        Ok(Some(Self::open(OpenOptions::ro(file))?))
    }

    pub fn registry_dir(&self) -> &Path {
        self.file.parent().unwrap_or_else(|| Path::new("."))
    }

    pub fn now(&self) -> i64 {
        (self.now)()
    }

    pub fn is_alive(&self, pid: i64) -> bool {
        (self.alive)(pid)
    }

    pub fn data_version(&self) -> Result<i64> {
        Ok(self
            .conn
            .query_row("PRAGMA data_version", [], |r| r.get(0))?)
    }

    pub fn tx<T, F: FnOnce(&Self) -> Result<T>>(&self, f: F) -> Result<T> {
        self.conn.execute_batch("BEGIN IMMEDIATE;")?;
        match f(self) {
            Ok(v) => {
                self.conn.execute_batch("COMMIT;")?;
                Ok(v)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK;");
                Err(e)
            }
        }
    }

    pub fn authorize(&self, auth: &ActorAuth) -> Result<ResolvedActor> {
        match auth {
            ActorAuth::Coordinator { chat_id, owner } => {
                let chat = self.chat_row(chat_id)?.ok_or_else(|| {
                    anyhow::anyhow!(
                        "Only the project's attached coordinator can change its work records."
                    )
                })?;
                let project_name = chat.project.as_deref().ok_or_else(|| {
                    anyhow::anyhow!(
                        "Only the project's attached coordinator can change its work records."
                    )
                })?;
                let record = self.project(project_name)?.ok_or_else(|| {
                    anyhow::anyhow!(
                        "Only the project's attached coordinator can change its work records."
                    )
                })?;
                let pid = chat.pid.unwrap_or(0);
                if chat.owner.as_deref() != Some(owner.as_str())
                    || !self.is_alive(pid)
                    || record.coordinator != *chat_id
                {
                    bail!("Only the project's attached coordinator can change its work records.");
                }
                if record.archived_at.is_some() {
                    bail!("Reopen the archived project before changing its work records.");
                }
                Ok(ResolvedActor {
                    project: project_name.to_string(),
                    actor: chat_id.clone(),
                    cwd: chat.cwd,
                    chat_id: Some(chat_id.clone()),
                })
            }
            ActorAuth::Direct {
                project,
                actor,
                cwd,
            } => {
                validate_project_slug(project)?;
                let record = self
                    .project(project)?
                    .ok_or_else(|| anyhow::anyhow!("No project named {project}."))?;
                if record.archived_at.is_some() {
                    bail!("Reopen the archived project before changing its work records.");
                }
                Ok(ResolvedActor {
                    project: project.clone(),
                    actor: actor.clone(),
                    cwd: cwd.clone(),
                    chat_id: None,
                })
            }
        }
    }

    pub fn is_retired_chat(&self, id: &str) -> Result<bool> {
        Ok(self
            .conn
            .query_row(
                "SELECT 1 FROM chats WHERE id=? AND (mode IS NOT NULL OR request IS NOT NULL)",
                params![id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .is_some())
    }

    pub fn project(&self, name: &str) -> Result<Option<Project>> {
        Ok(self
            .conn
            .query_row(
                "SELECT p.name, p.coordinator, a.archived_at
                 FROM projects p LEFT JOIN archived_projects a ON a.project=p.name
                 WHERE p.name=?",
                params![name],
                |r| {
                    Ok(Project {
                        name: r.get(0)?,
                        coordinator: r.get(1)?,
                        archived_at: r.get(2)?,
                    })
                },
            )
            .optional()?)
    }

    pub fn projects(&self) -> Result<Vec<Project>> {
        let mut stmt = self.conn.prepare(
            "SELECT p.name, p.coordinator, a.archived_at
             FROM projects p LEFT JOIN archived_projects a ON a.project=p.name
             ORDER BY p.name",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok(Project {
                    name: r.get(0)?,
                    coordinator: r.get(1)?,
                    archived_at: r.get(2)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn chat_row(&self, id: &str) -> Result<Option<ChatRow>> {
        let sql = format!("{SELECT_CHATS} WHERE chats.id = ?");
        Ok(self
            .conn
            .query_row(&sql, params![id], map_chat_row)
            .optional()?)
    }

    pub fn view_chat(&self, r: &ChatRow) -> Chat {
        let attached = r.owner.is_some() && r.pid.map(|p| self.is_alive(p)).unwrap_or(false);
        let live = attached
            && r.heartbeat
                .map(|hb| self.now() - hb < LEASE_MS)
                .unwrap_or(false);
        let unconfirmed = r.activity == "queued"
            && r.launch_at
                .map(|at| self.now() - at >= LAUNCH_MS)
                .unwrap_or(false);

        let report_enum = r
            .report
            .as_deref()
            .and_then(|s| s.parse::<ReportState>().ok());
        let activity_enum = r.activity.parse::<ChatState>().unwrap_or(ChatState::Idle);

        let state = if report_enum == Some(ReportState::NeedsYou) || (live && r.prompt.is_some()) {
            ChatState::NeedsYou
        } else if activity_enum == ChatState::Working {
            if live {
                ChatState::Working
            } else {
                ChatState::Interrupted
            }
        } else if unconfirmed || activity_enum == ChatState::Interrupted {
            ChatState::Interrupted
        } else if let Some(rep) = report_enum {
            rep.to_chat_state()
        } else {
            activity_enum
        };

        let note = if report_enum == Some(ReportState::NeedsYou) {
            r.note.clone()
        } else if live && r.prompt.is_some() {
            r.prompt.clone()
        } else if unconfirmed {
            Some("Launch not confirmed. Check Rex before reopening.".to_string())
        } else if state == ChatState::Ready && report_enum.is_none() {
            None
        } else {
            r.note.clone()
        };

        let report_state = report_enum.or_else(|| {
            if r.report_id.is_some() {
                Some(ReportState::Ready)
            } else {
                None
            }
        });

        Chat {
            id: r.id.clone(),
            title: r.title.clone(),
            cwd: r.cwd.clone(),
            path: r.path.clone(),
            project: r.project.clone(),
            parent: r.parent.clone(),
            task: r.task.clone(),
            mode: r.mode.clone(),
            state,
            live,
            attached,
            block: if attached { r.block.clone() } else { None },
            note,
            updated: r.updated,
            report_id: r.report_id.clone(),
            report_state,
            report_note: r.note.clone(),
            unread_handoffs: r.unread_handoffs,
        }
    }

    pub fn get_chat(&self, id: &str) -> Result<Option<Chat>> {
        Ok(self.chat_row(id)?.map(|r| self.view_chat(&r)))
    }

    pub fn owns(&self, id: &str, owner: &str) -> Result<bool> {
        Ok(match self.chat_row(id)? {
            Some(r) => {
                r.owner.as_deref() == Some(owner)
                    && r.pid.map(|p| self.is_alive(p)).unwrap_or(false)
            }
            None => false,
        })
    }

    pub fn list_chats(&self, project: Option<&str>) -> Result<Vec<Chat>> {
        let rows: Vec<ChatRow> = if let Some(name) = project {
            let sql = format!("{SELECT_CHATS} WHERE project = ?");
            let mut stmt = self.conn.prepare(&sql)?;
            stmt.query_map(params![name], map_chat_row)?
                .collect::<std::result::Result<Vec<_>, _>>()?
        } else {
            let mut stmt = self.conn.prepare(SELECT_CHATS)?;
            stmt.query_map([], map_chat_row)?
                .collect::<std::result::Result<Vec<_>, _>>()?
        };
        let mut chats: Vec<Chat> = rows.iter().map(|r| self.view_chat(r)).collect();
        chats.sort_by(|a, b| {
            a.state
                .sort_order()
                .cmp(&b.state.sort_order())
                .then_with(|| b.updated.cmp(&a.updated))
        });
        Ok(chats)
    }

    pub fn unread_project_handoffs(&self, chat: &str, scope: &str) -> Result<i64> {
        Ok(self.conn.query_row(
            "SELECT count(*) FROM handoffs WHERE recipient=? AND recipient_project=? AND reply_to IS NULL AND read_at IS NULL",
            params![chat, scope],
            |r| r.get(0),
        )?)
    }

    pub fn launch_pending(&self, r: &ChatRow, at: i64) -> bool {
        r.launch_at.map(|t| at - t < LAUNCH_MS).unwrap_or(false)
    }

    fn intent_still_open(&self, r: &ChatRow) -> Result<bool> {
        match r.project.as_deref() {
            Some(name) => Ok(self
                .project(name)?
                .map(|p| p.archived_at.is_none())
                .unwrap_or(true)),
            None => Ok(true),
        }
    }

    pub fn staged_rotation(
        &self,
        r: Option<&ChatRow>,
        ticket: &str,
    ) -> Result<Option<(String, String)>> {
        let Some(r) = r else { return Ok(None) };
        let (Some(proj), Some(parent)) = (r.project.as_deref(), r.parent.as_deref()) else {
            return Ok(None);
        };
        if r.heartbeat.is_some()
            || r.launch.as_deref() != Some(ticket)
            || !ticket.starts_with(ROTATION_TICKET_PREFIX)
        {
            return Ok(None);
        }
        if let Some(rec) = self.project(proj)?
            && rec.archived_at.is_none()
            && rec.coordinator == parent
        {
            return Ok(Some((proj.to_string(), parent.to_string())));
        }
        Ok(None)
    }

    fn has_pending_rotation(&self, name: &str, current: &str) -> Result<bool> {
        Ok(self
            .conn
            .query_row(
                "SELECT 1 FROM chats WHERE project=? AND parent=? AND launch GLOB ? AND launch_at>? AND heartbeat IS NULL LIMIT 1",
                params![name, current, format!("{ROTATION_TICKET_PREFIX}*"), self.now() - LAUNCH_MS],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .is_some())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn claim(
        &self,
        id: &str,
        owner: &str,
        pid: i64,
        cwd: &str,
        path: &str,
        title: &str,
        block: Option<&str>,
        launch: Option<&str>,
    ) -> Result<bool> {
        self.tx(|reg| {
            if reg.is_retired_chat(id)? {
                return Ok(false);
            }
            let existing = reg.chat_row(id)?;
            let now = reg.now();
            if let Some(ticket) = launch {
                let Some(ref ex) = existing else {
                    return Ok(false);
                };
                if ex.launch.as_deref() != Some(ticket)
                    || !reg.launch_pending(ex, now)
                    || !reg.intent_still_open(ex)?
                    || (ex.path.is_some() && ex.path.as_deref() != Some(path))
                {
                    return Ok(false);
                }
            } else if let Some(ref ex) = existing
                && reg.launch_pending(ex, now)
            {
                return Ok(false);
            }
            if let Some(ref ex) = existing
                && ex.owner.is_some()
                && ex.owner.as_deref() != Some(owner)
                && ex.pid.map(|p| reg.is_alive(p)).unwrap_or(false)
            {
                return Ok(false);
            }
            let rotation = match launch {
                Some(t) if t.starts_with(ROTATION_TICKET_PREFIX) => {
                    let rot = reg.staged_rotation(existing.as_ref(), t)?;
                    if rot.is_none() {
                        return Ok(false);
                    }
                    rot
                }
                _ => None,
            };
            if let Some((ref rot_proj, _)) = rotation {
                if existing.as_ref().and_then(|e| e.task.as_ref()).is_some() {
                    bail!("The fresh chat was linked to a task during rotation. Use a different chat as coordinator.");
                }
                if reg.has_active_runs(rot_proj)? {
                    bail!("New delegated runs were recorded during rotation. Settle them before replacing the coordinator.");
                }
            }
            reg.conn.execute(
                "INSERT INTO chats(id, title, cwd, path, owner, pid, block, heartbeat, updated, launch)
                 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
                   owner=excluded.owner, pid=excluded.pid, block=excluded.block, path=excluded.path,
                   cwd=excluded.cwd, title=excluded.title, heartbeat=excluded.heartbeat, prompt=NULL,
                   launch=excluded.launch, launch_at=NULL, updated=MAX(chats.updated+1, excluded.updated),
                   activity=CASE chats.activity WHEN 'working' THEN 'interrupted' WHEN 'queued' THEN 'idle' ELSE chats.activity END",
                params![id, line(Some(title), 180), cwd, path, owner, pid, block, now, now, launch],
            )?;
            if let Some((rot_proj, prev_id)) = rotation {
                reg.conn.execute(
                    "UPDATE projects SET coordinator=? WHERE name=?",
                    params![id, rot_proj],
                )?;
                reg.conn.execute(
                    "UPDATE chats SET parent=?, updated=MAX(updated+1, ?) WHERE id=?",
                    params![id, now, prev_id],
                )?;
                reg.conn
                    .execute("UPDATE chats SET parent=NULL WHERE id=?", params![id])?;
            }
            Ok(true)
        })
    }

    pub fn heartbeat(&self, id: &str, owner: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE chats SET heartbeat=? WHERE id=? AND owner=?",
            params![self.now(), id, owner],
        )?;
        Ok(())
    }

    pub fn rename(&self, id: &str, owner: &str, title: &str) -> Result<()> {
        let now = self.now();
        self.conn.execute(
            "UPDATE chats SET title=?, updated=MAX(updated+1, ?) WHERE id=? AND owner=?",
            params![line(Some(title), 180), now, id, owner],
        )?;
        Ok(())
    }

    pub fn activity(&self, id: &str, owner: &str, state: ChatState) -> Result<()> {
        let now = self.now();
        self.conn.execute(
            "UPDATE chats SET activity=?, prompt=NULL, heartbeat=?, updated=MAX(updated+1, ?) WHERE id=? AND owner=?",
            params![state.as_str(), now, now, id, owner],
        )?;
        Ok(())
    }

    pub fn prompt(&self, id: &str, owner: &str, title: Option<&str>) -> Result<()> {
        let prompt = title.map(|t| line(Some(t), 180));
        let now = self.now();
        self.conn.execute(
            "UPDATE chats SET prompt=?, updated=MAX(updated+1, ?) WHERE id=? AND owner=? AND prompt IS NOT ?",
            params![prompt, now, id, owner, prompt],
        )?;
        Ok(())
    }

    pub fn release(&self, id: &str, owner: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE chats SET owner=NULL, pid=NULL, block=NULL, prompt=NULL,
              activity=CASE activity WHEN 'working' THEN 'interrupted' ELSE activity END, launch=NULL, updated=MAX(updated+1, ?)
             WHERE id=? AND owner=?",
            params![self.now(), id, owner],
        )?;
        Ok(())
    }

    pub fn report(
        &self,
        id: &str,
        owner: &str,
        state: Option<ReportState>,
        note: Option<&str>,
    ) -> Result<Option<String>> {
        let text = match state {
            Some(_) => {
                let cleaned = line(note, 1500);
                if cleaned.is_empty() {
                    bail!("Give the coordinator a question or result to return to.");
                }
                Some(cleaned)
            }
            None => None,
        };
        self.tx(|reg| {
            let Some(chat) = reg.chat_row(id)? else {
                return Ok(None);
            };
            if chat.owner.as_deref() != Some(owner) {
                return Ok(None);
            }
            if let Some(ref proj) = chat.project
                && reg.project(proj)?.and_then(|p| p.archived_at).is_some()
            {
                bail!("Reopen the archived project before reporting.");
            }
            let receipt = state.map(|_| Uuid::new_v4().to_string());
            let state_str = state.map(|s| s.as_str());
            let now = reg.now();
            let changes = reg.conn.execute(
                "UPDATE chats SET report=?, report_id=?, note=?, updated=MAX(updated+1, ?),
                  activity=CASE WHEN ? IS NOT NULL AND activity='interrupted' THEN 'idle' ELSE activity END
                 WHERE id=? AND owner=?",
                params![state_str, receipt, text, now, state_str, id, owner],
            )?;
            if changes == 0 {
                return Ok(None);
            }
            if let (Some(task_id), Some(proj)) = (chat.task.as_deref(), chat.project.as_deref())
                && (text.is_some() || chat.report.is_some())
            {
                reg.record_report(
                    id,
                    task_id,
                    proj,
                    state_str.unwrap_or("resolved"),
                    text.as_deref().unwrap_or("Cleared the report."),
                    receipt.as_deref().or(chat.report_id.as_deref()),
                )?;
            }
            Ok(receipt)
        })
    }

    pub fn seen(
        &self,
        id: &str,
        updated: i64,
        report_id: Option<&str>,
        expected_project: Option<&str>,
    ) -> Result<bool> {
        self.tx(|reg| {
            let Some(current) = reg.chat_row(id)? else {
                return Ok(false);
            };
            if let Some(exp) = expected_project
                && (current.project.as_deref() != Some(exp)
                    || reg.project(exp)?.and_then(|p| p.archived_at).is_some())
            {
                return Ok(false);
            }
            let view = reg.view_chat(&current);
            if current.updated != updated
                || current.report_id.as_deref() != report_id
                || (current.report.as_deref() != Some("done") && view.state != ChatState::Ready)
                || !matches!(current.activity.as_str(), "idle" | "ready" | "done")
                || (current.report.as_deref() == Some("done") && view.state != ChatState::Done)
            {
                return Ok(false);
            }
            let next_act = if current.report.as_deref() == Some("done") {
                "done"
            } else {
                "idle"
            };
            let changes = reg.conn.execute(
                "UPDATE chats SET report=NULL, activity=?, updated=MAX(updated+1, ?) WHERE id=?",
                params![next_act, reg.now(), id],
            )?;
            Ok(changes == 1)
        })
    }

    pub fn create_project(
        &self,
        name: &str,
        chat_id: &str,
        cwd: &str,
        path: Option<&str>,
        title: &str,
    ) -> Result<Project> {
        validate_project_slug(name)?;
        self.tx(|reg| {
            if reg.project(name)?.is_some() {
                bail!("That project already exists. Open or reopen it instead.");
            }
            reg.conn.execute(
                "INSERT INTO projects VALUES (?, ?)",
                params![name, chat_id],
            )?;
            reg.conn.execute(
                "INSERT INTO chats (id, title, cwd, path, project, updated) VALUES (?, ?, ?, ?, ?, ?)",
                params![chat_id, line(Some(title), 180), cwd, path, name, reg.now()],
            )?;
            Ok(Project {
                name: name.to_string(),
                coordinator: chat_id.to_string(),
                archived_at: None,
            })
        })
    }

    pub fn close_project(&self, auth: &ActorAuth) -> Result<String> {
        self.tx(|reg| {
            let (project_name, coord_id) = match auth {
                ActorAuth::Coordinator { chat_id, owner } => {
                    let chat = reg.chat_row(chat_id)?;
                    let rec = chat
                        .as_ref()
                        .and_then(|c| c.project.as_deref())
                        .and_then(|n| reg.project(n).ok().flatten());
                    let (Some(chat), Some(rec)) = (chat, rec) else {
                        bail!("Close a project from its coordinator.");
                    };
                    if rec.coordinator != *chat_id || chat.owner.as_deref() != Some(owner.as_str())
                    {
                        bail!("Close a project from its coordinator.");
                    }
                    if rec.archived_at.is_some() {
                        return Ok(rec.name);
                    }
                    (rec.name, Some(chat_id.clone()))
                }
                ActorAuth::Direct { project, .. } => {
                    validate_project_slug(project)?;
                    let rec = reg
                        .project(project)?
                        .ok_or_else(|| anyhow::anyhow!("No project named {project}."))?;
                    if rec.archived_at.is_some() {
                        return Ok(rec.name);
                    }
                    (rec.name, None)
                }
            };
            if reg.has_active_runs(&project_name)? {
                bail!("Settle the project's delegated runs before closing it.");
            }
            let others = reg.list_chats(Some(&project_name))?;
            let now = reg.now();
            for other in &others {
                if coord_id.as_deref() == Some(other.id.as_str()) {
                    continue;
                }
                if other.attached {
                    bail!("Quit the project's other chats first. /projects shows them.");
                }
                if let Some(row) = reg.chat_row(&other.id)?
                    && reg.launch_pending(&row, now)
                {
                    bail!("Quit the project's other chats first. /projects shows them.");
                }
            }
            reg.conn.execute(
                "UPDATE chats SET launch=NULL, launch_at=NULL,
                  activity=CASE activity WHEN 'queued' THEN 'interrupted' ELSE activity END,
                  updated=MAX(updated+1, ?)
                 WHERE project=? AND launch_at IS NOT NULL AND mode IS NULL AND request IS NULL",
                params![now, project_name],
            )?;
            reg.conn.execute(
                "INSERT INTO archived_projects VALUES (?, ?)",
                params![project_name, now],
            )?;
            Ok(project_name)
        })
    }

    pub fn reopen_project(&self, name: &str) -> Result<bool> {
        self.tx(|reg| {
            if reg.project(name)?.is_none() {
                bail!("No project named {name}.");
            }
            let changes = reg.conn.execute(
                "DELETE FROM archived_projects WHERE project=?",
                params![name],
            )?;
            Ok(changes == 1)
        })
    }

    pub fn attach(&self, name: &str, id: &str, coordinator: bool) -> Result<()> {
        validate_project_slug(name)?;
        self.tx(|reg| {
            let chat = reg
                .chat_row(id)?
                .ok_or_else(|| anyhow::anyhow!("This Pi session is not registered."))?;
            if let Some(ref p) = chat.project
                && p != name
            {
                bail!("Detach from the current project first.");
            }
            let existing = reg.project(name)?;
            if existing.as_ref().and_then(|e| e.archived_at).is_some() {
                bail!("Reopen the archived project before attaching chats.");
            }
            if coordinator
                && let Some(ref ex) = existing
                && ex.coordinator != id
            {
                bail!("This project already has a coordinator.");
            }
            if coordinator && existing.is_none() {
                reg.conn
                    .execute("INSERT INTO projects VALUES (?, ?)", params![name, id])?;
            }
            if !coordinator && existing.is_none() {
                bail!("Create the project in its coordinator chat first.");
            }
            let parent =
                if coordinator || existing.as_ref().map(|e| e.coordinator.as_str()) == Some(id) {
                    None
                } else {
                    existing.map(|e| e.coordinator)
                };
            reg.conn.execute(
                "UPDATE chats SET project=?, parent=?, updated=MAX(updated+1, ?) WHERE id=?",
                params![name, parent, reg.now(), id],
            )?;
            Ok(())
        })
    }

    pub fn has_left_project(&self, id: &str, scope: &str) -> Result<bool> {
        if self.read_only
            && self
                .conn
                .query_row(
                    "SELECT 1 FROM sqlite_schema WHERE name='former_project_memberships'",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .optional()?
                .is_none()
        {
            return Ok(false);
        }
        Ok(self
            .conn
            .query_row(
                "SELECT 1 FROM former_project_memberships WHERE chat=? AND project=?",
                params![id, scope],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .is_some())
    }

    pub fn detach(&self, id: &str) -> Result<()> {
        self.tx(|reg| {
            if reg
                .conn
                .query_row(
                    "SELECT 1 FROM projects WHERE coordinator=?",
                    params![id],
                    |r| r.get::<_, i64>(0),
                )
                .optional()?
                .is_some()
            {
                bail!("Cannot detach a project coordinator.");
            }
            if reg.is_retired_chat(id)? {
                bail!("Retired worker chats cannot be attached or detached.");
            }
            reg.conn.execute(
                "INSERT OR IGNORE INTO former_project_memberships (chat, project)
                 SELECT id, project FROM chats WHERE id=? AND project IS NOT NULL",
                params![id],
            )?;
            reg.conn.execute(
                "UPDATE chats SET project=NULL, parent=NULL, report=NULL, report_id=NULL, note=NULL, updated=MAX(updated+1, ?) WHERE id=?",
                params![reg.now(), id],
            )?;
            Ok(())
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn stage_coordinator_rotation(
        &self,
        name: &str,
        previous_id: &str,
        owner: &str,
        next_id: &str,
        next_cwd: &str,
        next_path: &str,
        next_title: &str,
    ) -> Result<String> {
        self.tx(|reg| {
            let record = reg.project(name)?;
            let previous = reg.chat_row(previous_id)?;
            let (Some(record), Some(previous)) = (record, previous) else {
                bail!("Rotate from the attached project coordinator.");
            };
            if record.coordinator != previous_id
                || previous.project.as_deref() != Some(name)
                || previous.owner.as_deref() != Some(owner)
            {
                bail!("Rotate from the attached project coordinator.");
            }
            if record.archived_at.is_some() {
                bail!("Reopen {name} before rotating its coordinator.");
            }
            if reg.has_pending_rotation(name, previous_id)? {
                bail!("A rotation for {name} has a launch pending. Check Rex or wait for the ticket to expire.");
            }
            if reg.has_active_runs(name)? {
                bail!("Settle the project's delegated runs before rotating. Check for untracked workers separately.");
            }
            if reg.chat_row(next_id)?.is_some() {
                bail!("The fresh coordinator session ID is already registered.");
            }
            let ticket = format!("{ROTATION_TICKET_PREFIX}{}", Uuid::new_v4());
            let at = reg.now();
            reg.conn.execute(
                "INSERT INTO chats (id, title, cwd, path, project, parent, activity, launch, launch_at, updated)
                 VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)",
                params![
                    next_id,
                    line(Some(next_title), 180),
                    next_cwd,
                    next_path,
                    name,
                    previous_id,
                    ticket,
                    at,
                    at
                ],
            )?;
            Ok(ticket)
        })
    }

    pub fn cancel_coordinator_rotation(&self, id: &str, ticket: &str) -> Result<Option<bool>> {
        self.tx(|reg| {
            let next = reg.chat_row(id)?;
            if reg.staged_rotation(next.as_ref(), ticket)?.is_none()
                || next.as_ref().and_then(|n| n.launch_at).is_none()
            {
                return Ok(None);
            }
            let referenced = reg
                .conn
                .query_row(
                    "SELECT 1 FROM handoffs WHERE recipient=? OR sender=? LIMIT 1",
                    params![id, id],
                    |r| r.get::<_, i64>(0),
                )
                .optional()?
                .is_some()
                || reg
                    .conn
                    .query_row(
                        "SELECT 1 FROM rex_layout_leases WHERE chat=?",
                        params![id],
                        |r| r.get::<_, i64>(0),
                    )
                    .optional()?
                    .is_some()
                || reg
                    .conn
                    .query_row(
                        "SELECT 1 FROM task_chats WHERE chat=?",
                        params![id],
                        |r| r.get::<_, i64>(0),
                    )
                    .optional()?
                    .is_some()
                || reg
                    .conn
                    .query_row(
                        "SELECT 1 FROM task_history WHERE chat=? LIMIT 1",
                        params![id],
                        |r| r.get::<_, i64>(0),
                    )
                    .optional()?
                    .is_some()
                || reg
                    .conn
                    .query_row(
                        "SELECT 1 FROM chats WHERE parent=? LIMIT 1",
                        params![id],
                        |r| r.get::<_, i64>(0),
                    )
                    .optional()?
                    .is_some();
            if referenced {
                reg.conn.execute(
                    "UPDATE chats SET launch=NULL, launch_at=NULL, activity='idle', updated=MAX(updated+1, ?) WHERE id=?",
                    params![reg.now(), id],
                )?;
                return Ok(Some(false));
            }
            reg.conn.execute("DELETE FROM chats WHERE id=?", params![id])?;
            Ok(Some(true))
        })
    }

    pub fn claim_coordinator(
        &self,
        name: &str,
        chat_id: &str,
    ) -> Result<(bool, Option<String>, i64)> {
        validate_project_slug(name)?;
        self.tx(|reg| {
            let chat = reg
                .chat_row(chat_id)?
                .ok_or_else(|| anyhow::anyhow!("This Pi session is not registered."))?;
            if let Some(ref p) = chat.project
                && p != name
            {
                bail!("Detach from the current project first.");
            }
            let existing = reg.project(name)?;
            if existing.as_ref().map(|e| e.coordinator.as_str()) != Some(chat_id)
                && reg
                    .conn
                    .query_row(
                        "SELECT 1 FROM task_chats tc JOIN project_tasks t ON t.id=tc.task WHERE tc.chat=? AND t.project=?",
                        params![chat_id, name],
                        |r| r.get::<_, i64>(0),
                    )
                    .optional()?
                    .is_some()
            {
                bail!("This chat is assigned to a task. Use a different saved chat as coordinator.");
            }
            let Some(existing) = existing else {
                reg.conn.execute(
                    "INSERT INTO projects VALUES (?, ?)",
                    params![name, chat_id],
                )?;
                reg.conn.execute(
                    "UPDATE chats SET project=?, parent=NULL, updated=MAX(updated+1, ?) WHERE id=?",
                    params![name, reg.now(), chat_id],
                )?;
                return Ok((true, None, 0));
            };
            if existing.archived_at.is_some() {
                bail!("Reopen {name} before attaching a coordinator.");
            }
            if existing.coordinator == chat_id {
                reg.conn.execute(
                    "UPDATE chats SET project=?, parent=NULL, updated=MAX(updated+1, ?) WHERE id=?",
                    params![name, reg.now(), chat_id],
                )?;
                return Ok((false, Some(chat_id.to_string()), 0));
            }
            let prev = reg.chat_row(&existing.coordinator)?;
            if reg.has_pending_rotation(name, &existing.coordinator)? {
                bail!("A rotation for {name} has a launch pending. Check /projects before retrying.");
            }
            if let Some(ref p) = prev {
                if reg.view_chat(p).attached {
                    bail!(
                        "Project {name} already has a live coordinator ({}). Use /projects rotate in it or quit it first.",
                        p.title
                    );
                }
                if reg.launch_pending(p, reg.now()) {
                    bail!("The coordinator for {name} has a launch pending. Check /projects before retrying.");
                }
            }
            let ts = reg.now();
            reg.conn.execute(
                "UPDATE projects SET coordinator=? WHERE name=?",
                params![chat_id, name],
            )?;
            reg.conn.execute(
                "UPDATE chats SET project=?, parent=NULL, updated=MAX(updated+1, ?) WHERE id=?",
                params![name, ts, chat_id],
            )?;
            if let Some(p) = prev {
                reg.conn.execute(
                    "UPDATE chats SET parent=?, updated=MAX(updated+1, ?) WHERE id=?",
                    params![chat_id, ts, p.id],
                )?;
            }
            let unread = reg.unread_project_handoffs(&existing.coordinator, name)?;
            Ok((false, Some(existing.coordinator), unread))
        })
    }

    pub fn begin_open(
        &self,
        id: &str,
        launch: &str,
        coordinator: Option<(&str, bool)>,
    ) -> Result<bool> {
        self.tx(|reg| {
            let Some(r) = reg.chat_row(id)? else {
                return Ok(false);
            };
            if !reg.intent_still_open(&r)?
                || (r.owner.is_some() && r.pid.map(|p| reg.is_alive(p)).unwrap_or(false))
            {
                return Ok(false);
            }
            let now = reg.now();
            if let Some((proj, true)) = coordinator {
                let staged = reg.staged_rotation(Some(&r), launch)?;
                if staged.as_ref().map(|(p, _)| p.as_str()) != Some(proj)
                    || !reg.launch_pending(&r, now)
                    || reg.has_active_runs(proj)?
                {
                    return Ok(false);
                }
            } else {
                if launch.starts_with(ROTATION_TICKET_PREFIX) || reg.launch_pending(&r, now) {
                    return Ok(false);
                }
                if let Some((proj, false)) = coordinator
                    && (r.project.as_deref() != Some(proj)
                        || reg.project(proj)?.map(|p| p.coordinator).as_deref() != Some(id))
                {
                    return Ok(false);
                }
            }
            reg.conn.execute(
                "UPDATE chats SET launch=?, launch_at=?, updated=MAX(updated+1, ?) WHERE id=?",
                params![launch, now, now, id],
            )?;
            Ok(true)
        })
    }

    pub fn renew_coordinator_launch(&self, name: &str, id: &str, launch: &str) -> Result<bool> {
        self.tx(|reg| {
            let r = reg.chat_row(id)?;
            let at = reg.now();
            let staged = reg.staged_rotation(r.as_ref(), launch)?;
            if staged.as_ref().map(|(p, _)| p.as_str()) != Some(name)
                || !r
                    .as_ref()
                    .map(|c| reg.launch_pending(c, at))
                    .unwrap_or(false)
            {
                return Ok(false);
            }
            reg.conn
                .execute("UPDATE chats SET launch_at=? WHERE id=?", params![at, id])?;
            Ok(true)
        })
    }

    pub fn cancel_open(&self, id: &str, launch: &str) -> Result<()> {
        if launch.starts_with(ROTATION_TICKET_PREFIX) {
            return Ok(());
        }
        self.conn.execute(
            "UPDATE chats SET launch=NULL, launch_at=NULL WHERE id=? AND launch=? AND launch_at IS NOT NULL",
            params![id, launch],
        )?;
        Ok(())
    }
}

fn map_chat_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ChatRow> {
    Ok(ChatRow {
        id: r.get(0)?,
        title: r.get(1)?,
        cwd: r.get(2)?,
        path: r.get(3)?,
        project: r.get(4)?,
        parent: r.get(5)?,
        mode: r.get(6)?,
        request: r.get(7)?,
        digest: r.get(8)?,
        report: r.get(9)?,
        report_id: r.get(10)?,
        note: r.get(11)?,
        prompt: r.get(12)?,
        activity: r.get(13)?,
        owner: r.get(14)?,
        pid: r.get(15)?,
        block: r.get(16)?,
        heartbeat: r.get(17)?,
        launch: r.get(18)?,
        launch_at: r.get(19)?,
        updated: r.get(20)?,
        unread_handoffs: r.get(21)?,
        task: r.get(22)?,
    })
}
