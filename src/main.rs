use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use pi_projects::db::{ActorAuth, OpenOptions, Registry, default_file, upgrade_registry};
use pi_projects::handoffs::HandoffRequest;
use pi_projects::loop_state::SaveRunSpec;
use pi_projects::model::{
    ArtifactFormat, AutonomyProfile, ChatState, EntryKind, EntryStatus, LanePreset, ParkedState,
    ReportState, RunCursor, RunState, TaskStatus, Visibility, document_reference,
};
use pi_projects::render::build_coordinator_playbook;
use pi_projects::work::{EntryDraft, TaskDraft};
use serde_json::{Value, json};
use std::env;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use uuid::Uuid;

#[derive(Parser, Debug)]
#[command(
    name = "projects",
    version,
    about = "Durable multi-project coordinator board, autonomy engine, and CLI"
)]
struct Cli {
    /// Path to durable-board.sqlite (overrides --dir and PI_PROJECTS_DIR)
    #[arg(long, global = true)]
    db: Option<PathBuf>,

    /// Registry directory containing durable-board.sqlite
    #[arg(long, global = true)]
    dir: Option<PathBuf>,

    /// Output structured JSON
    #[arg(long, global = true)]
    json: bool,

    /// Working directory for repo autonomy ceiling resolution
    #[arg(long, global = true)]
    cwd: Option<PathBuf>,

    /// Actor identifier recorded in task history / library revisions
    #[arg(long, global = true)]
    actor: Option<String>,

    /// Attached coordinator chat ID (for Pi coordinator lease enforcement)
    #[arg(long, global = true)]
    chat_id: Option<String>,

    /// Attached coordinator owner UUID (for Pi coordinator lease enforcement)
    #[arg(long, global = true)]
    owner: Option<String>,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Print version metadata
    Version,

    /// Render and refresh current.md for a project
    Digest {
        /// Project slug
        slug: String,
        /// Do not write current.md (read-only render)
        #[arg(long)]
        read_only: bool,
    },

    /// Inspect project snapshot (projects, chats, tasks, library)
    #[command(alias = "snapshot")]
    Status {
        #[arg(short = 'p', long)]
        project: Option<String>,
        #[arg(long, default_value = "active")]
        visibility: Visibility,
    },

    /// Render the dynamic coordinator playbook for a project
    Playbook {
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        alerts_consumer: Option<String>,
    },

    /// Offline upgrade from PRD1 to PRD2 with an owner-only SQLite backup
    Upgrade {
        #[arg(long)]
        offline: bool,
        #[arg(long)]
        backup: PathBuf,
    },

    /// Version-matched embedded agent skill commands
    Skill {
        #[command(subcommand)]
        cmd: SkillCmd,
    },

    /// Run the unified multi-project stdio MCP server
    Mcp {
        /// Expose only read-only tools and reject all mutations
        #[arg(long)]
        read_only: bool,
    },

    /// Internal JSON RPC bridge used by the thin Pi adapter
    #[command(hide = true, name = "pi-op")]
    PiOp,

    /// Project & chat lifecycle commands
    Project {
        #[command(subcommand)]
        cmd: ProjectCmd,
    },

    /// Project autonomy profile inspection and updates
    Profile {
        #[command(subcommand)]
        cmd: ProfileCmd,
    },

    /// Project tasks (Kanban board)
    Task {
        #[command(subcommand)]
        cmd: TaskCmd,
    },

    /// Parked ideas inbox
    Park {
        #[command(subcommand)]
        cmd: ParkCmd,
    },

    /// Delegated worker runs and authority briefs
    Run {
        #[command(subcommand)]
        cmd: RunCmd,
    },

    /// Project Library documents and revisions
    Library {
        #[command(subcommand)]
        cmd: LibraryCmd,
    },

    /// Cross-project handoff inbox and messaging
    Handoff {
        #[command(subcommand)]
        cmd: HandoffCmd,
    },
}

#[derive(Subcommand, Debug)]
enum SkillCmd {
    /// Print the version-matched operational agent guide to stdout without touching disk
    Show,
    /// Install the discoverable SKILL.md stub into skills directories safely
    Install {
        /// Override the target skills root directory
        #[arg(long)]
        dir: Option<PathBuf>,
    },
}

#[derive(Subcommand, Debug)]
enum ProjectCmd {
    /// List projects
    List {
        #[arg(long, default_value = "active")]
        visibility: Visibility,
    },
    /// Show a single project
    Show { slug: String },
    /// Create a new project and initial coordinator chat row
    New {
        slug: String,
        #[arg(long)]
        coordinator_id: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        path: Option<String>,
    },
    /// Attach an existing chat to a project
    Attach {
        slug: String,
        #[arg(long)]
        id: String,
        #[arg(long)]
        coordinator: bool,
    },
    /// Detach a non-coordinator chat from its project
    Detach {
        #[arg(long)]
        id: String,
    },
    /// Close (archive) a project
    Close {
        #[arg(short = 'p', long)]
        project: Option<String>,
    },
    /// Reopen an archived project
    Reopen { slug: String },
    /// Claim or refresh a chat lease
    Claim {
        #[arg(long)]
        id: String,
        #[arg(long)]
        pid: i64,
        #[arg(long)]
        path: String,
        #[arg(long)]
        title: String,
        #[arg(long)]
        block: Option<String>,
        #[arg(long)]
        launch: Option<String>,
    },
    /// Heartbeat an owned chat
    Heartbeat {
        #[arg(long)]
        id: String,
    },
    /// Release an owned chat
    Release {
        #[arg(long)]
        id: String,
    },
    /// Rename an owned chat
    Rename {
        #[arg(long)]
        id: String,
        #[arg(long)]
        title: String,
    },
    /// Update chat activity state
    Activity {
        #[arg(long)]
        id: String,
        #[arg(long)]
        state: ChatState,
    },
    /// Update or clear chat prompt state
    Prompt {
        #[arg(long)]
        id: String,
        #[arg(long)]
        title: Option<String>,
    },
    /// Record or clear a chat report
    Report {
        #[arg(long)]
        id: String,
        #[arg(long)]
        state: Option<ReportState>,
        #[arg(long)]
        note: Option<String>,
    },
    /// Mark a chat's report as seen
    Seen {
        #[arg(long)]
        id: String,
        #[arg(long)]
        updated: i64,
        #[arg(long)]
        report_id: Option<String>,
        #[arg(short = 'p', long)]
        project: Option<String>,
    },
    /// Claim coordinator role for a project
    ClaimCoordinator {
        slug: String,
        #[arg(long)]
        id: String,
    },
    /// Stage a coordinator rotation
    StageRotation {
        slug: String,
        #[arg(long)]
        next_id: String,
        #[arg(long)]
        next_path: String,
        #[arg(long)]
        next_title: String,
    },
    /// Cancel a staged coordinator rotation
    CancelRotation {
        #[arg(long)]
        id: String,
        #[arg(long)]
        ticket: String,
    },
    /// Reserve a launch ticket to open a chat
    BeginOpen {
        #[arg(long)]
        id: String,
        #[arg(long)]
        launch: String,
        #[arg(short = 'p', long)]
        project: Option<String>,
        #[arg(long)]
        rotation: bool,
    },
    /// Renew a staged coordinator rotation lease
    RenewLaunch {
        slug: String,
        #[arg(long)]
        id: String,
        #[arg(long)]
        launch: String,
    },
    /// Cancel an open launch reservation
    CancelOpen {
        #[arg(long)]
        id: String,
        #[arg(long)]
        launch: String,
    },
    /// Show a single chat row
    GetChat {
        #[arg(long)]
        id: String,
    },
    /// List chats
    ListChats {
        #[arg(short = 'p', long)]
        project: Option<String>,
    },
    /// Check if chat previously left a project
    HasLeft {
        #[arg(long)]
        id: String,
        #[arg(short = 'p', long)]
        project: String,
    },
    /// Manage Rex project home mapping
    RexHome {
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        action: String,
        #[arg(long)]
        key: Option<String>,
        #[arg(long)]
        session: Option<String>,
    },
    /// Manage Rex layout leases
    RexLayout {
        #[arg(long)]
        chat: String,
        #[arg(long)]
        action: String,
        #[arg(long)]
        pid: Option<i64>,
        #[arg(long)]
        key: Option<String>,
    },
}

#[derive(Subcommand, Debug)]
enum ProfileCmd {
    /// Show effective autonomy profile and repo ceiling
    Show {
        #[arg(short = 'p', long)]
        project: String,
    },
    /// Set project autonomy profile and optional additional repo ceiling path
    Set {
        level: AutonomyProfile,
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        repo_cwd: Option<String>,
        #[arg(long)]
        clear_repo_cwd: bool,
    },
}

#[derive(Subcommand, Debug)]
enum TaskCmd {
    /// List tasks for a project (or all projects)
    List {
        #[arg(short = 'p', long)]
        project: Option<String>,
    },
    /// Show a single task by label or ID prefix
    Show {
        id: String,
        #[arg(short = 'p', long)]
        project: String,
    },
    /// Create a new task
    Add {
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        title: String,
        #[arg(long)]
        outcome: String,
        #[arg(long, default_value = "planned")]
        status: TaskStatus,
        #[arg(long)]
        owner: Option<String>,
        #[arg(long)]
        next_action: Option<String>,
        #[arg(long)]
        blocker: Option<String>,
        #[arg(long)]
        verification: Option<String>,
        #[arg(long)]
        placement: Option<String>,
    },
    /// Update an existing task by label or ID prefix
    Update {
        id: String,
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        outcome: Option<String>,
        #[arg(long)]
        status: Option<TaskStatus>,
        #[arg(long)]
        owner: Option<String>,
        #[arg(long)]
        next_action: Option<String>,
        #[arg(long)]
        blocker: Option<String>,
        #[arg(long)]
        verification: Option<String>,
        #[arg(long)]
        expected: Option<i64>,
        #[arg(long)]
        placement: Option<String>,
    },
    /// Move a task to a new lane status
    Move {
        id: String,
        status: TaskStatus,
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        next_action: Option<String>,
        #[arg(long)]
        blocker: Option<String>,
        #[arg(long)]
        verification: Option<String>,
        #[arg(long)]
        expected: Option<i64>,
        #[arg(long)]
        placement: Option<String>,
    },
    /// Reorder a task up (-1) or down (1) within its lane
    Reorder {
        id: String,
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        expected: i64,
        #[arg(long)]
        expected_rank: i64,
        #[arg(long, allow_hyphen_values = true)]
        direction: i32,
    },
    /// Show task history events
    History {
        id: String,
        #[arg(short = 'p', long)]
        project: String,
    },
    /// Link an ordinary chat in the project to an open task
    LinkChat {
        id: String,
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        chat: String,
        #[arg(long)]
        expected: i64,
    },
}

#[derive(Subcommand, Debug)]
enum ParkCmd {
    /// List parked ideas
    List {
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        all: bool,
        #[arg(long, default_value_t = 1)]
        page: u32,
    },
    /// Park a new idea
    Add {
        #[arg(short = 'p', long)]
        project: String,
        title: String,
        #[arg(long)]
        note: Option<String>,
    },
    /// Update a parked idea by ID prefix
    Update {
        id: String,
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        status: Option<ParkedState>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long)]
        clear_note: bool,
    },
}

#[derive(Subcommand, Debug)]
enum RunCmd {
    /// Prepare a clamped worker authority brief (with churn warning when >= 2 prior runs)
    Brief {
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long, default_value = "fast")]
        lane: LanePreset,
        #[arg(long)]
        workspace: Option<PathBuf>,
        #[arg(long)]
        task: Option<String>,
        #[arg(long)]
        lock: Option<String>,
    },
    /// Record or update a delegated worker run
    Record {
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        run_id: String,
        #[arg(long)]
        task: Option<String>,
        #[arg(long)]
        clear_task: bool,
        #[arg(long)]
        agent: Option<String>,
        #[arg(long)]
        lane: Option<LanePreset>,
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long)]
        pr_url: Option<String>,
        #[arg(long)]
        status: Option<RunState>,
        #[arg(long)]
        note: Option<String>,
    },
    /// List delegated runs for a project
    List {
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        all: bool,
        #[arg(long)]
        task: Option<String>,
        #[arg(long)]
        before_updated: Option<i64>,
        #[arg(long)]
        before_run_id: Option<String>,
    },
}

#[derive(Subcommand, Debug)]
enum LibraryCmd {
    /// List library documents
    List {
        #[arg(short = 'p', long)]
        project: Option<String>,
    },
    /// Show a library document (and optional specific revision)
    Show {
        id: String,
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        revision: Option<i64>,
    },
    /// Show revision history of a library document
    Revisions {
        id: String,
        #[arg(short = 'p', long)]
        project: String,
    },
    /// Create or revise a library draft
    Save {
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        id: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        kind: Option<EntryKind>,
        #[arg(long)]
        body: Option<String>,
        #[arg(long)]
        body_stdin: bool,
        #[arg(long)]
        format: Option<ArtifactFormat>,
        #[arg(long)]
        fallback: Option<String>,
        #[arg(long)]
        task: Option<String>,
        #[arg(long)]
        source: Option<String>,
    },
    /// Publish a requested project output (new Library file)
    Publish {
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        title: String,
        #[arg(long)]
        kind: EntryKind,
        #[arg(long)]
        body: Option<String>,
        #[arg(long)]
        body_stdin: bool,
        #[arg(long)]
        format: Option<ArtifactFormat>,
        #[arg(long)]
        fallback: Option<String>,
        #[arg(long)]
        task: Option<String>,
        #[arg(long)]
        source: Option<String>,
    },
    /// Accept a draft library revision
    Accept {
        id: String,
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        revision: i64,
        #[arg(long)]
        replaces_id: Option<String>,
        #[arg(long)]
        replaces_revision: Option<i64>,
    },
    /// Supersede an accepted library revision
    Supersede {
        id: String,
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        revision: i64,
    },
}

#[derive(Subcommand, Debug)]
enum HandoffCmd {
    /// Preview a handoff destination and normalized note
    Preview {
        #[arg(short = 'p', long)]
        project: Option<String>,
        #[arg(long)]
        reply_to: Option<String>,
        #[arg(long)]
        note: String,
    },
    /// Send a handoff to a project coordinator
    Send {
        #[arg(short = 'p', long)]
        project: String,
        #[arg(long)]
        note: String,
        #[arg(long)]
        key: Option<String>,
        #[arg(long)]
        expected_recipient: Option<String>,
    },
    /// Reply to an incoming handoff
    Reply {
        id: String,
        #[arg(long)]
        note: String,
        #[arg(long)]
        key: Option<String>,
        #[arg(long)]
        expected_recipient: Option<String>,
    },
    /// List inbox handoffs for the attached chat
    Inbox {
        #[arg(long)]
        sent: bool,
        #[arg(long)]
        before: Option<i64>,
    },
    /// List unread pending handoffs not in receipts
    Pending {
        #[arg(long)]
        receipts_json: Option<String>,
    },
    /// Mark a handoff as read
    Ack { id: String },
}

fn resolve_db_path(cli: &Cli) -> Result<PathBuf> {
    if let Some(ref db) = cli.db {
        return Ok(db.clone());
    }
    if let Some(ref dir) = cli.dir {
        return Ok(dir.join("durable-board.sqlite"));
    }
    default_file()
}

fn resolve_cwd(cli: &Cli) -> Result<PathBuf> {
    match cli.cwd {
        Some(ref p) => Ok(p.clone()),
        None => Ok(env::current_dir()?),
    }
}

fn resolve_actor_auth(cli: &Cli, project: &str, cwd: &Path) -> ActorAuth {
    if let (Some(chat_id), Some(owner)) = (cli.chat_id.as_ref(), cli.owner.as_ref()) {
        ActorAuth::Coordinator {
            chat_id: chat_id.clone(),
            owner: owner.clone(),
        }
    } else {
        let actor = cli
            .actor
            .clone()
            .unwrap_or_else(|| format!("cli:{}", std::process::id()));
        ActorAuth::Direct {
            project: project.to_string(),
            actor,
            cwd: cwd.to_string_lossy().into_owned(),
        }
    }
}

fn require_chat_owner(cli: &Cli) -> Result<(String, String)> {
    let chat_id = cli
        .chat_id
        .clone()
        .context("--chat-id is required for this command.")?;
    let owner = cli
        .owner
        .clone()
        .context("--owner is required for this command.")?;
    Ok((chat_id, owner))
}

fn read_body_arg(body: Option<String>, from_stdin: bool) -> Result<Option<String>> {
    if from_stdin {
        let mut buf = String::new();
        io::stdin().read_to_string(&mut buf)?;
        Ok(Some(buf))
    } else {
        Ok(body)
    }
}

fn print_json<T: serde::Serialize>(val: &T) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(val)?);
    Ok(())
}

fn run() -> Result<()> {
    let cli = Cli::parse();

    match &cli.command {
        Commands::Version => {
            if cli.json {
                print_json(&json!({
                    "name": env!("CARGO_PKG_NAME"),
                    "version": env!("CARGO_PKG_VERSION"),
                }))?;
            } else {
                println!("projects {}", env!("CARGO_PKG_VERSION"));
            }
            return Ok(());
        }
        Commands::Skill { cmd } => match cmd {
            SkillCmd::Show => {
                let mut stdout = io::stdout().lock();
                pi_projects::skill::show(&mut stdout)?;
                return Ok(());
            }
            SkillCmd::Install { dir } => {
                let mut stdout = io::stdout().lock();
                pi_projects::skill::install(dir.as_deref(), &mut stdout)?;
                return Ok(());
            }
        },
        _ => {}
    }

    let cwd = resolve_cwd(&cli)?;
    let db_path = resolve_db_path(&cli)?;

    match &cli.command {
        Commands::Upgrade { offline, backup } => {
            if !offline {
                bail!(
                    "Pass --offline after closing all attached Pi sessions and old sidecars to confirm an offline upgrade."
                );
            }
            upgrade_registry(backup, &db_path)?;
            if cli.json {
                print_json(&json!({
                    "upgraded": true,
                    "file": db_path.to_string_lossy(),
                    "backup": backup.to_string_lossy(),
                }))?;
            } else {
                println!(
                    "Upgraded {} to PRD2 (backup saved to {}).",
                    db_path.display(),
                    backup.display()
                );
            }
            return Ok(());
        }
        Commands::Mcp { read_only } => {
            let server = pi_projects::mcp::ProjectsMcpServer::new(db_path, cwd, *read_only);
            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()?;
            rt.block_on(server.serve_stdio())?;
            return Ok(());
        }
        Commands::PiOp => {
            let mut buf = String::new();
            io::stdin().read_to_string(&mut buf)?;
            let payload: Value =
                serde_json::from_str(&buf).context("invalid pi-op JSON payload")?;
            let result = pi_projects::pi_ops::dispatch(&db_path, &cwd, &payload)?;
            println!("{}", serde_json::to_string(&result)?);
            return Ok(());
        }
        _ => {}
    }

    match cli.command {
        Commands::Version
        | Commands::Upgrade { .. }
        | Commands::Skill { .. }
        | Commands::Mcp { .. }
        | Commands::PiOp => unreachable!(),

        Commands::Digest {
            ref slug,
            read_only,
        } => {
            let reg = if read_only {
                Registry::open(OpenOptions::ro(db_path))?
            } else {
                Registry::open(OpenOptions::rw(db_path))?
            };
            let synced = reg.sync_current_markdown(slug, &cwd)?;
            if cli.json {
                print_json(&synced)?;
            } else {
                print!("{}", synced.content);
            }
        }

        Commands::Status {
            ref project,
            visibility,
        } => {
            let Some(reg) = Registry::open_if_exists(db_path)? else {
                let empty = json!({ "projects": [], "rows": [], "tasks": [], "library": [] });
                if cli.json {
                    print_json(&empty)?;
                } else {
                    println!("No Projects registry exists yet.");
                }
                return Ok(());
            };
            let snap = reg.project_snapshot(project.as_deref(), visibility)?;
            if cli.json {
                print_json(&snap)?;
            } else if snap.projects.is_empty() {
                println!("No projects.");
            } else {
                for p in &snap.projects {
                    let tasks = snap.tasks.iter().filter(|t| t.project == p.name).count();
                    let active = snap
                        .tasks
                        .iter()
                        .filter(|t| {
                            t.project == p.name
                                && matches!(t.status, TaskStatus::InFlight | TaskStatus::Blocked)
                        })
                        .count();
                    let status = if p.archived_at.is_some() {
                        "archived"
                    } else {
                        "active"
                    };
                    println!(
                        "{} [{}] — {} tasks ({} active) · coordinator {}",
                        p.name, status, tasks, active, p.coordinator
                    );
                }
            }
        }

        Commands::Playbook {
            ref project,
            ref alerts_consumer,
        } => {
            let reg = Registry::open(OpenOptions::ro(db_path))?;
            let autonomy = reg.effective_autonomy(project, &cwd, &[])?;
            let current_path = reg.current_markdown_path(project)?;
            let current_path_str = current_path.to_string_lossy().into_owned();
            let playbook = build_coordinator_playbook(
                project,
                &autonomy,
                &current_path_str,
                alerts_consumer.as_deref(),
            );
            if cli.json {
                print_json(&json!({
                    "project": project,
                    "autonomy": autonomy,
                    "currentPath": current_path_str,
                    "playbook": playbook,
                }))?;
            } else {
                println!("{playbook}");
            }
        }

        Commands::Project { ref cmd } => match cmd {
            ProjectCmd::List { visibility } => {
                let Some(reg) = Registry::open_if_exists(db_path)? else {
                    if cli.json {
                        print_json(&Vec::<Value>::new())?;
                    } else {
                        println!("No projects.");
                    }
                    return Ok(());
                };
                let projects: Vec<_> = reg
                    .projects()?
                    .into_iter()
                    .filter(|p| match visibility {
                        Visibility::All => true,
                        Visibility::Active => p.archived_at.is_none(),
                        Visibility::Archived => p.archived_at.is_some(),
                    })
                    .collect();
                if cli.json {
                    print_json(&projects)?;
                } else {
                    for p in projects {
                        let tag = if p.archived_at.is_some() {
                            " (archived)"
                        } else {
                            ""
                        };
                        println!("{}{tag}", p.name);
                    }
                }
            }
            ProjectCmd::Show { slug } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let proj = reg.project(slug)?;
                if cli.json {
                    print_json(&proj)?;
                } else if let Some(p) = proj {
                    println!("{} (coordinator: {})", p.name, p.coordinator);
                } else {
                    bail!("No project named {slug}.");
                }
            }
            ProjectCmd::New {
                slug,
                coordinator_id,
                title,
                path,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let chat_id = coordinator_id
                    .clone()
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                let title_str = title
                    .clone()
                    .unwrap_or_else(|| format!("{slug} coordinator"));
                let cwd_str = cwd.to_string_lossy().into_owned();
                let created =
                    reg.create_project(slug, &chat_id, &cwd_str, path.as_deref(), &title_str)?;
                let _ = reg.sync_current_markdown(slug, &cwd);
                if cli.json {
                    print_json(&created)?;
                } else {
                    println!(
                        "Created project {} (coordinator {}).",
                        created.name, created.coordinator
                    );
                }
            }
            ProjectCmd::Attach {
                slug,
                id,
                coordinator,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                reg.attach(slug, id, *coordinator)?;
                if cli.json {
                    print_json(&json!({ "attached": true, "project": slug, "id": id }))?;
                } else {
                    println!("Attached {id} to {slug}.");
                }
            }
            ProjectCmd::Detach { id } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                reg.detach(id)?;
                if cli.json {
                    print_json(&json!({ "detached": true, "id": id }))?;
                } else {
                    println!("Detached {id}.");
                }
            }
            ProjectCmd::Close { project } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth =
                    if let (Some(cid), Some(own)) = (cli.chat_id.as_ref(), cli.owner.as_ref()) {
                        ActorAuth::Coordinator {
                            chat_id: cid.clone(),
                            owner: own.clone(),
                        }
                    } else {
                        let slug = project
                            .as_deref()
                            .context("Specify --project <slug> or --chat-id + --owner.")?;
                        resolve_actor_auth(&cli, slug, &cwd)
                    };
                let closed = reg.close_project(&auth)?;
                if cli.json {
                    print_json(&json!({ "closed": closed }))?;
                } else {
                    println!("Closed project {closed}.");
                }
            }
            ProjectCmd::Reopen { slug } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let reopened = reg.reopen_project(slug)?;
                if cli.json {
                    print_json(&json!({ "project": slug, "reopened": reopened }))?;
                } else {
                    println!(
                        "{}",
                        if reopened {
                            format!("Reopened project {slug}.")
                        } else {
                            format!("Project {slug} is already active.")
                        }
                    );
                }
            }
            ProjectCmd::Claim {
                id,
                pid,
                path,
                title,
                block,
                launch,
            } => {
                let owner = cli.owner.as_deref().context("--owner is required.")?;
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let cwd_str = cwd.to_string_lossy().into_owned();
                let claimed = reg.claim(
                    id,
                    owner,
                    *pid,
                    &cwd_str,
                    path,
                    title,
                    block.as_deref(),
                    launch.as_deref(),
                )?;
                print_json(&json!({ "claimed": claimed }))?;
            }
            ProjectCmd::Heartbeat { id } => {
                let owner = cli.owner.as_deref().context("--owner is required.")?;
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                reg.heartbeat(id, owner)?;
                print_json(&json!({ "ok": true }))?;
            }
            ProjectCmd::Release { id } => {
                let owner = cli.owner.as_deref().context("--owner is required.")?;
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                reg.release(id, owner)?;
                print_json(&json!({ "ok": true }))?;
            }
            ProjectCmd::Rename { id, title } => {
                let owner = cli.owner.as_deref().context("--owner is required.")?;
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                reg.rename(id, owner, title)?;
                print_json(&json!({ "ok": true }))?;
            }
            ProjectCmd::Activity { id, state } => {
                let owner = cli.owner.as_deref().context("--owner is required.")?;
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                reg.activity(id, owner, *state)?;
                print_json(&json!({ "ok": true }))?;
            }
            ProjectCmd::Prompt { id, title } => {
                let owner = cli.owner.as_deref().context("--owner is required.")?;
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                reg.prompt(id, owner, title.as_deref())?;
                print_json(&json!({ "ok": true }))?;
            }
            ProjectCmd::Report { id, state, note } => {
                let owner = cli.owner.as_deref().context("--owner is required.")?;
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let receipt = reg.report(id, owner, *state, note.as_deref())?;
                print_json(&json!({ "receipt": receipt }))?;
            }
            ProjectCmd::Seen {
                id,
                updated,
                report_id,
                project,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let marked = reg.seen(id, *updated, report_id.as_deref(), project.as_deref())?;
                print_json(&json!({ "seen": marked }))?;
            }
            ProjectCmd::ClaimCoordinator { slug, id } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let (created, previous, unread) = reg.claim_coordinator(slug, id)?;
                print_json(&json!({
                    "created": created,
                    "previousCoordinator": previous,
                    "previousUnreadProjectHandoffs": unread,
                }))?;
            }
            ProjectCmd::StageRotation {
                slug,
                next_id,
                next_path,
                next_title,
            } => {
                let (chat_id, owner) = require_chat_owner(&cli)?;
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let cwd_str = cwd.to_string_lossy().into_owned();
                let ticket = reg.stage_coordinator_rotation(
                    slug, &chat_id, &owner, next_id, &cwd_str, next_path, next_title,
                )?;
                print_json(&json!({ "ticket": ticket }))?;
            }
            ProjectCmd::CancelRotation { id, ticket } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let removed = reg.cancel_coordinator_rotation(id, ticket)?;
                print_json(&json!({ "removed": removed }))?;
            }
            ProjectCmd::BeginOpen {
                id,
                launch,
                project,
                rotation,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let coord = project.as_deref().map(|p| (p, *rotation));
                let ok = reg.begin_open(id, launch, coord)?;
                print_json(&json!({ "ok": ok }))?;
            }
            ProjectCmd::RenewLaunch { slug, id, launch } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let ok = reg.renew_coordinator_launch(slug, id, launch)?;
                print_json(&json!({ "ok": ok }))?;
            }
            ProjectCmd::CancelOpen { id, launch } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                reg.cancel_open(id, launch)?;
                print_json(&json!({ "ok": true }))?;
            }
            ProjectCmd::GetChat { id } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let chat = reg.get_chat(id)?;
                print_json(&chat)?;
            }
            ProjectCmd::ListChats { project } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let chats = reg.list_chats(project.as_deref())?;
                print_json(&chats)?;
            }
            ProjectCmd::HasLeft { id, project } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let left = reg.has_left_project(id, project)?;
                print_json(&json!({ "hasLeft": left }))?;
            }
            ProjectCmd::RexHome {
                project,
                action,
                key,
                session,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                match action.as_str() {
                    "known" => {
                        let s = reg.known_home(project)?;
                        print_json(&json!({ "session": s }))?;
                    }
                    "get" => {
                        let (k, s) = reg.home(project)?;
                        print_json(&json!({ "key": k, "session": s }))?;
                    }
                    "remember" => {
                        reg.remember_home(
                            project,
                            key.as_deref().context("--key is required.")?,
                            session.as_deref().context("--session is required.")?,
                        )?;
                        print_json(&json!({ "ok": true }))?;
                    }
                    "forget" => {
                        reg.forget_home(
                            project,
                            key.as_deref().context("--key is required.")?,
                            session.as_deref().context("--session is required.")?,
                        )?;
                        print_json(&json!({ "ok": true }))?;
                    }
                    _ => bail!("Unknown rex-home action: {action}"),
                }
            }
            ProjectCmd::RexLayout {
                chat,
                action,
                pid,
                key,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                match action.as_str() {
                    "take" => {
                        let k = reg.take_layout(chat, pid.context("--pid is required.")?)?;
                        print_json(&json!({ "key": k }))?;
                    }
                    "release" => {
                        reg.release_layout(chat, key.as_deref().context("--key is required.")?)?;
                        print_json(&json!({ "ok": true }))?;
                    }
                    _ => bail!("Unknown rex-layout action: {action}"),
                }
            }
        },

        Commands::Profile { ref cmd } => match cmd {
            ProfileCmd::Show { project } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let settings = reg.settings(project)?;
                let autonomy = reg.effective_autonomy(project, &cwd, &[])?;
                if cli.json {
                    print_json(&json!({
                        "project": project,
                        "settings": settings,
                        "autonomy": autonomy,
                    }))?;
                } else {
                    println!(
                        "Project {project}: effective={} (requested={}, ceiling={}, source={})",
                        autonomy.effective, autonomy.requested, autonomy.ceiling, autonomy.source
                    );
                }
            }
            ProfileCmd::Set {
                level,
                project,
                repo_cwd,
                clear_repo_cwd,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth = resolve_actor_auth(&cli, project, &cwd);
                let repo_opt = if *clear_repo_cwd {
                    Some(None)
                } else {
                    repo_cwd.as_ref().map(|r| Some(r.clone()))
                };
                let settings = reg.set_settings(&auth, Some(*level), repo_opt)?;
                let autonomy = reg.effective_autonomy(project, &cwd, &[])?;
                if cli.json {
                    print_json(&json!({
                        "settings": settings,
                        "autonomy": autonomy,
                    }))?;
                } else {
                    println!(
                        "Updated {project}: requested={} -> effective={} (ceiling={})",
                        autonomy.requested, autonomy.effective, autonomy.ceiling
                    );
                }
            }
        },

        Commands::Task { ref cmd } => match cmd {
            TaskCmd::List { project } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let tasks = reg.tasks(project.as_deref())?;
                if cli.json {
                    print_json(&tasks)?;
                } else if tasks.is_empty() {
                    println!("No tasks.");
                } else {
                    for t in tasks {
                        println!("[{}] {} — {}", t.status, t.label, t.title);
                    }
                }
            }
            TaskCmd::Show { id, project } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let task = reg.task(id, project)?;
                if cli.json {
                    print_json(&task)?;
                } else {
                    println!("{} [{}] — {}", task.label, task.status, task.title);
                    println!("Outcome: {}", task.outcome);
                    if !task.next_action.is_empty() {
                        println!("Next: {}", task.next_action);
                    }
                    if let Some(ref b) = task.blocker {
                        println!("Blocker: {b}");
                    }
                    if let Some(ref v) = task.verification {
                        println!("Verification: {v}");
                    }
                }
            }
            TaskCmd::Add {
                project,
                title,
                outcome,
                status,
                owner,
                next_action,
                blocker,
                verification,
                placement,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth = resolve_actor_auth(&cli, project, &cwd);
                let saved = reg.save_task(
                    &auth,
                    TaskDraft {
                        id: None,
                        title: Some(title.clone()),
                        outcome: Some(outcome.clone()),
                        status: Some(*status),
                        owner: owner.clone(),
                        next_action: next_action.clone(),
                        blocker: blocker.clone(),
                        verification: verification.clone(),
                        expected: None,
                        placement: placement.clone(),
                    },
                )?;
                if cli.json {
                    print_json(&saved)?;
                } else {
                    println!(
                        "Created {} [{}] — {}",
                        saved.label, saved.status, saved.title
                    );
                }
            }
            TaskCmd::Update {
                id,
                project,
                title,
                outcome,
                status,
                owner,
                next_action,
                blocker,
                verification,
                expected,
                placement,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth = resolve_actor_auth(&cli, project, &cwd);
                let saved = reg.save_task(
                    &auth,
                    TaskDraft {
                        id: Some(id.clone()),
                        title: title.clone(),
                        outcome: outcome.clone(),
                        status: *status,
                        owner: owner.clone(),
                        next_action: next_action.clone(),
                        blocker: blocker.clone(),
                        verification: verification.clone(),
                        expected: *expected,
                        placement: placement.clone(),
                    },
                )?;
                if cli.json {
                    print_json(&saved)?;
                } else {
                    println!(
                        "Updated {} [{}] — {}",
                        saved.label, saved.status, saved.title
                    );
                }
            }
            TaskCmd::Move {
                id,
                status,
                project,
                next_action,
                blocker,
                verification,
                expected,
                placement,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth = resolve_actor_auth(&cli, project, &cwd);
                let saved = reg.save_task(
                    &auth,
                    TaskDraft {
                        id: Some(id.clone()),
                        status: Some(*status),
                        next_action: next_action.clone(),
                        blocker: blocker.clone(),
                        verification: verification.clone(),
                        expected: *expected,
                        placement: placement.clone(),
                        ..Default::default()
                    },
                )?;
                if cli.json {
                    print_json(&saved)?;
                } else {
                    println!("Moved {} -> {}", saved.label, saved.status);
                }
            }
            TaskCmd::Reorder {
                id,
                project,
                expected,
                expected_rank,
                direction,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth = resolve_actor_auth(&cli, project, &cwd);
                let changed = reg.reorder_task(&auth, id, *expected, *expected_rank, *direction)?;
                print_json(&json!({ "changed": changed }))?;
            }
            TaskCmd::History { id, project } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let events = reg.history(id, project)?;
                if cli.json {
                    print_json(&events)?;
                } else {
                    for e in events {
                        println!("#{} [{}] {}", e.sequence, e.kind, e.note);
                    }
                }
            }
            TaskCmd::LinkChat {
                id,
                project,
                chat,
                expected,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth = resolve_actor_auth(&cli, project, &cwd);
                reg.link_chat(&auth, id, chat, *expected)?;
                print_json(&json!({ "linked": true }))?;
            }
        },

        Commands::Park { ref cmd } => match cmd {
            ParkCmd::List { project, all, page } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let res = reg.list_parked(project, *all, *page)?;
                if cli.json {
                    print_json(&json!({
                        "project": project,
                        "parked": res.items,
                        "nextPage": res.next_page,
                    }))?;
                } else if res.items.is_empty() {
                    println!("No parked ideas.");
                } else {
                    for p in res.items {
                        let short: String = p.id.chars().take(6).collect();
                        println!("({short}) [{}] {}", p.status, p.title);
                    }
                }
            }
            ParkCmd::Add {
                project,
                title,
                note,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth = resolve_actor_auth(&cli, project, &cwd);
                let saved = reg.park(&auth, title, note.as_deref())?;
                if cli.json {
                    print_json(&saved)?;
                } else {
                    let short: String = saved.id.chars().take(6).collect();
                    println!("Parked ({short}) {}", saved.title);
                }
            }
            ParkCmd::Update {
                id,
                project,
                status,
                title,
                note,
                clear_note,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth = resolve_actor_auth(&cli, project, &cwd);
                let note_opt = if *clear_note {
                    Some(None)
                } else {
                    note.as_deref().map(Some)
                };
                let saved = reg.update_parked(&auth, id, *status, title.as_deref(), note_opt)?;
                if cli.json {
                    print_json(&saved)?;
                } else {
                    let short: String = saved.id.chars().take(6).collect();
                    println!("Updated ({short}) [{}] {}", saved.status, saved.title);
                }
            }
        },

        Commands::Run { ref cmd } => match cmd {
            RunCmd::Brief {
                project,
                lane,
                workspace,
                task,
                lock,
            } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let brief = reg.prepare_brief(
                    project,
                    &cwd,
                    *lane,
                    workspace.as_deref(),
                    task.as_deref(),
                    lock.as_deref(),
                )?;
                if cli.json {
                    print_json(&brief)?;
                } else {
                    println!("{}", brief.preamble);
                    if let Some(ref warn) = brief.churn_warning {
                        println!("\nWARNING: {warn}");
                    }
                }
            }
            RunCmd::Record {
                project,
                run_id,
                task,
                clear_task,
                agent,
                lane,
                workspace,
                pr_url,
                status,
                note,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth = resolve_actor_auth(&cli, project, &cwd);
                let task_opt = if *clear_task {
                    Some(None)
                } else {
                    task.as_ref().map(|t| Some(t.clone()))
                };
                let saved = reg.save_run(
                    &auth,
                    SaveRunSpec {
                        run_id: run_id.clone(),
                        task: task_opt,
                        agent: agent.as_ref().map(|a| Some(a.clone())),
                        lane: *lane,
                        workspace: workspace.as_ref().map(|w| Some(w.clone())),
                        pr_url: pr_url.as_ref().map(|u| Some(u.clone())),
                        status: *status,
                        note: note.as_ref().map(|n| Some(n.clone())),
                    },
                )?;
                let target = saved
                    .workspace
                    .as_deref()
                    .map(PathBuf::from)
                    .unwrap_or_else(|| cwd.clone());
                let brief =
                    reg.prepare_brief(project, &cwd, saved.lane, Some(&target), None, None)?;
                if cli.json {
                    print_json(&json!({
                        "run": saved,
                        "autonomy": brief.autonomy,
                        "lane": brief.lane,
                        "timeoutMs": brief.timeout_ms,
                        "preamble": brief.preamble,
                    }))?;
                } else {
                    println!("Recorded run {} [{}]", saved.run_id, saved.status);
                }
            }
            RunCmd::List {
                project,
                all,
                task,
                before_updated,
                before_run_id,
            } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let cursor = match (before_updated, before_run_id.as_ref()) {
                    (Some(u), Some(r)) => Some(RunCursor {
                        updated: *u,
                        run_id: r.clone(),
                    }),
                    _ => None,
                };
                let page = reg.list_runs(project, *all, task.as_deref(), cursor.as_ref())?;
                if cli.json {
                    print_json(&json!({
                        "project": project,
                        "runs": page.items,
                        "nextBefore": page.next_before,
                    }))?;
                } else if page.items.is_empty() {
                    println!("No runs.");
                } else {
                    for r in page.items {
                        println!(
                            "[{}] {} {} task={} pr={}",
                            r.status,
                            r.lane,
                            r.run_id,
                            r.task.as_deref().unwrap_or("-"),
                            r.pr_url.as_deref().unwrap_or("-")
                        );
                    }
                }
            }
        },

        Commands::Library { ref cmd } => match cmd {
            LibraryCmd::List { project } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let entries = reg.library_index(project.as_deref())?;
                if cli.json {
                    print_json(&entries)?;
                } else if entries.is_empty() {
                    println!("No library entries.");
                } else {
                    for e in entries {
                        let short: String = e.id.chars().take(8).collect();
                        println!(
                            "{short}@{} [{} / {}] {}",
                            e.revision, e.kind, e.status, e.title
                        );
                    }
                }
            }
            LibraryCmd::Show {
                id,
                project,
                revision,
            } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let entry = reg.entry(id, project, *revision)?;
                if cli.json {
                    print_json(&entry)?;
                } else {
                    println!(
                        "# {} ({}@{} · {} · {})\n",
                        entry.info.title,
                        entry.info.id,
                        entry.info.revision,
                        entry.info.kind,
                        entry.info.status
                    );
                    println!("{}", entry.body);
                }
            }
            LibraryCmd::Revisions { id, project } => {
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let revs = reg.revisions(id, project)?;
                if cli.json {
                    print_json(&revs)?;
                } else {
                    for r in revs {
                        println!("@{} [{}] {} ({})", r.revision, r.status, r.title, r.updated);
                    }
                }
            }
            LibraryCmd::Save {
                project,
                id,
                title,
                kind,
                body,
                body_stdin,
                format,
                fallback,
                task,
                source,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth = resolve_actor_auth(&cli, project, &cwd);
                let body_val = read_body_arg(body.clone(), *body_stdin)?;
                let saved = reg.save_entry(
                    &auth,
                    EntryDraft {
                        id: id.clone(),
                        title: title.clone(),
                        kind: *kind,
                        body: body_val,
                        format: *format,
                        fallback: fallback.clone(),
                        task: task.as_ref().map(|t| Some(t.clone())),
                        source: source.as_ref().map(|s| Some(s.clone())),
                    },
                )?;
                let reference =
                    document_reference(&saved.info.project, &saved.info.id, saved.info.revision);
                if cli.json {
                    let mut val = serde_json::to_value(&saved.info)?;
                    val.as_object_mut()
                        .unwrap()
                        .insert("reference".to_string(), json!(reference));
                    print_json(&val)?;
                } else {
                    println!("{reference}");
                }
            }
            LibraryCmd::Publish {
                project,
                title,
                kind,
                body,
                body_stdin,
                format,
                fallback,
                task,
                source,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth = resolve_actor_auth(&cli, project, &cwd);
                let body_val = read_body_arg(body.clone(), *body_stdin)?;
                let saved = reg.save_entry(
                    &auth,
                    EntryDraft {
                        id: None,
                        title: Some(title.clone()),
                        kind: Some(*kind),
                        body: body_val,
                        format: *format,
                        fallback: fallback.clone(),
                        task: task.as_ref().map(|t| Some(t.clone())),
                        source: source.as_ref().map(|s| Some(s.clone())),
                    },
                )?;
                let reference =
                    document_reference(&saved.info.project, &saved.info.id, saved.info.revision);
                if cli.json {
                    let mut val = serde_json::to_value(&saved.info)?;
                    val.as_object_mut()
                        .unwrap()
                        .insert("reference".to_string(), json!(reference));
                    print_json(&val)?;
                } else {
                    println!("{reference}");
                }
            }
            LibraryCmd::Accept {
                id,
                project,
                revision,
                replaces_id,
                replaces_revision,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth = resolve_actor_auth(&cli, project, &cwd);
                let replaces = match (replaces_id.as_deref(), replaces_revision) {
                    (Some(rid), Some(rrev)) => Some((rid, *rrev)),
                    (None, None) => None,
                    _ => bail!("Provide both --replaces-id and --replaces-revision."),
                };
                let saved =
                    reg.entry_status(&auth, id, EntryStatus::Accepted, *revision, replaces)?;
                if cli.json {
                    print_json(&saved)?;
                } else {
                    println!("Accepted {}@{}", saved.info.id, saved.info.revision);
                }
            }
            LibraryCmd::Supersede {
                id,
                project,
                revision,
            } => {
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let auth = resolve_actor_auth(&cli, project, &cwd);
                let saved =
                    reg.entry_status(&auth, id, EntryStatus::Superseded, *revision, None)?;
                if cli.json {
                    print_json(&saved)?;
                } else {
                    println!("Superseded {}@{}", saved.info.id, saved.info.revision);
                }
            }
        },

        Commands::Handoff { ref cmd } => match cmd {
            HandoffCmd::Preview {
                project,
                reply_to,
                note,
            } => {
                let (chat_id, owner) = require_chat_owner(&cli)?;
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let preview = reg.handoff_preview(&HandoffRequest {
                    sender: chat_id,
                    owner,
                    project: project.clone(),
                    reply_to: reply_to.clone(),
                    note: note.clone(),
                    key: None,
                })?;
                print_json(&preview)?;
            }
            HandoffCmd::Send {
                project,
                note,
                key,
                expected_recipient,
            } => {
                let (chat_id, owner) = require_chat_owner(&cli)?;
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let sent = reg.handoff_send(
                    &HandoffRequest {
                        sender: chat_id,
                        owner,
                        project: Some(project.clone()),
                        reply_to: None,
                        note: note.clone(),
                        key: key.clone(),
                    },
                    expected_recipient.as_deref(),
                )?;
                print_json(&sent)?;
            }
            HandoffCmd::Reply {
                id,
                note,
                key,
                expected_recipient,
            } => {
                let (chat_id, owner) = require_chat_owner(&cli)?;
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let sent = reg.handoff_send(
                    &HandoffRequest {
                        sender: chat_id,
                        owner,
                        project: None,
                        reply_to: Some(id.clone()),
                        note: note.clone(),
                        key: key.clone(),
                    },
                    expected_recipient.as_deref(),
                )?;
                print_json(&sent)?;
            }
            HandoffCmd::Inbox { sent, before } => {
                let (chat_id, owner) = require_chat_owner(&cli)?;
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let page = reg.handoff_page(&chat_id, &owner, *sent, *before)?;
                print_json(&page)?;
            }
            HandoffCmd::Pending { receipts_json } => {
                let (chat_id, owner) = require_chat_owner(&cli)?;
                let receipts: Vec<String> = match receipts_json {
                    Some(j) => serde_json::from_str(j)?,
                    None => vec![],
                };
                let reg = Registry::open(OpenOptions::ro(db_path))?;
                let items = reg.handoff_pending(&chat_id, &owner, &receipts)?;
                print_json(&items)?;
            }
            HandoffCmd::Ack { id } => {
                let (chat_id, owner) = require_chat_owner(&cli)?;
                let reg = Registry::open(OpenOptions::rw(db_path))?;
                let marked = reg.handoff_mark_read(&chat_id, &owner, id)?;
                print_json(&json!({ "marked": marked }))?;
            }
        },
    }

    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("Error: {err:#}");
        std::process::exit(1);
    }
}
