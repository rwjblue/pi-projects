use crate::db::{ActorAuth, OpenOptions, Registry, upgrade_registry};
use crate::handoffs::HandoffRequest;
use crate::loop_state::SaveRunSpec;
use crate::model::{
    ArtifactFormat, AutonomyProfile, ChatState, EntryKind, EntryStatus, LanePreset, ParkedState,
    ReportState, RunCursor, RunState, TaskStatus, Visibility,
};
use crate::render::build_coordinator_playbook;
use crate::work::{EntryDraft, TaskDraft};
use anyhow::{Context, Result, bail};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

fn obj(val: &Value) -> Result<&Map<String, Value>> {
    val.as_object()
        .context("pi-op payload must be a JSON object")
}

fn req_str<'a>(m: &'a Map<String, Value>, key: &str) -> Result<&'a str> {
    m.get(key)
        .and_then(Value::as_str)
        .with_context(|| format!("missing string field `{key}`"))
}

fn opt_str<'a>(m: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    m.get(key).and_then(Value::as_str)
}

fn opt_bool(m: &Map<String, Value>, key: &str) -> bool {
    m.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn opt_i64(m: &Map<String, Value>, key: &str) -> Option<i64> {
    m.get(key).and_then(Value::as_i64)
}

fn opt_nullable_str(m: &Map<String, Value>, key: &str) -> Result<Option<Option<String>>> {
    match m.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(s)) => Ok(Some(Some(s.clone()))),
        _ => bail!("field `{key}` must be a string or null"),
    }
}

fn open_registry(db_path: &Path, m: &Map<String, Value>, force_ro: bool) -> Result<Registry> {
    let read_only = force_ro || opt_bool(m, "readOnly");
    let existing = opt_bool(m, "existing");
    let mut opts = if read_only {
        OpenOptions::ro(db_path.to_path_buf())
    } else {
        OpenOptions::rw(db_path.to_path_buf())
    };
    if existing {
        opts.existing = true;
    }
    Registry::open(opts)
}

pub fn dispatch(db_path: &Path, default_cwd: &Path, payload: &Value) -> Result<Value> {
    let m = obj(payload)?;
    let op = req_str(m, "op")?;
    let cwd = opt_str(m, "cwd")
        .map(PathBuf::from)
        .unwrap_or_else(|| default_cwd.to_path_buf());

    match op {
        "openInit" => {
            let reg = open_registry(db_path, m, false)?;
            Ok(json!({ "file": reg.file.to_string_lossy() }))
        }
        "openIfExists" => {
            let reg = Registry::open_if_exists(db_path.to_path_buf())?;
            Ok(json!({
                "exists": reg.is_some(),
                "file": db_path.to_string_lossy(),
            }))
        }
        "upgrade" => {
            let backup = PathBuf::from(req_str(m, "backup")?);
            upgrade_registry(&backup, db_path)?;
            Ok(json!({ "upgraded": true }))
        }
        "get" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(serde_json::to_value(reg.get_chat(req_str(m, "id")?)?)?)
        }
        "list" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(serde_json::to_value(
                reg.list_chats(opt_str(m, "project"))?,
            )?)
        }
        "owns" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(json!(reg.owns(req_str(m, "id")?, req_str(m, "owner")?)?))
        }
        "isRetiredChat" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(json!(reg.is_retired_chat(req_str(m, "id")?)?))
        }
        "hasLeftProject" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(json!(reg.has_left_project(
                req_str(m, "id")?,
                req_str(m, "project")?
            )?))
        }
        "project" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(serde_json::to_value(reg.project(req_str(m, "name")?)?)?)
        }
        "projects" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(serde_json::to_value(reg.projects()?)?)
        }
        "claim" => {
            let reg = open_registry(db_path, m, false)?;
            let pid = m
                .get("pid")
                .and_then(Value::as_i64)
                .context("missing integer field `pid`")?;
            let ok = reg.claim(
                req_str(m, "id")?,
                req_str(m, "owner")?,
                pid,
                req_str(m, "cwd")?,
                req_str(m, "path")?,
                req_str(m, "title")?,
                opt_str(m, "block"),
                opt_str(m, "launch"),
            )?;
            Ok(json!(ok))
        }
        "heartbeat" => {
            let reg = open_registry(db_path, m, false)?;
            reg.heartbeat(req_str(m, "id")?, req_str(m, "owner")?)?;
            Ok(json!(true))
        }
        "release" => {
            let reg = open_registry(db_path, m, false)?;
            reg.release(req_str(m, "id")?, req_str(m, "owner")?)?;
            Ok(json!(true))
        }
        "rename" => {
            let reg = open_registry(db_path, m, false)?;
            reg.rename(
                req_str(m, "id")?,
                req_str(m, "owner")?,
                req_str(m, "title")?,
            )?;
            Ok(json!(true))
        }
        "activity" => {
            let reg = open_registry(db_path, m, false)?;
            let state: ChatState = req_str(m, "state")?.parse()?;
            reg.activity(req_str(m, "id")?, req_str(m, "owner")?, state)?;
            Ok(json!(true))
        }
        "prompt" => {
            let reg = open_registry(db_path, m, false)?;
            reg.prompt(req_str(m, "id")?, req_str(m, "owner")?, opt_str(m, "note"))?;
            Ok(json!(true))
        }
        "report" => {
            let reg = open_registry(db_path, m, false)?;
            let state = match m.get("state") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.parse::<ReportState>()?),
                _ => bail!("invalid report state"),
            };
            let receipt = reg.report(
                req_str(m, "id")?,
                req_str(m, "owner")?,
                state,
                opt_str(m, "note"),
            )?;
            Ok(serde_json::to_value(receipt)?)
        }
        "seen" => {
            let reg = open_registry(db_path, m, false)?;
            let updated = opt_i64(m, "updated").context("missing integer field `updated`")?;
            let ok = reg.seen(
                req_str(m, "id")?,
                updated,
                opt_str(m, "receipt"),
                opt_str(m, "project"),
            )?;
            Ok(json!(ok))
        }
        "beginOpen" => {
            let reg = open_registry(db_path, m, false)?;
            let coord = match m.get("coordinator") {
                None | Some(Value::Null) => None,
                Some(Value::Object(c)) => Some((req_str(c, "project")?, opt_bool(c, "rotation"))),
                _ => bail!("coordinator must be an object or null"),
            };
            let ok = reg.begin_open(req_str(m, "id")?, req_str(m, "ticket")?, coord)?;
            Ok(json!(ok))
        }
        "cancelOpen" => {
            let reg = open_registry(db_path, m, false)?;
            reg.cancel_open(req_str(m, "id")?, req_str(m, "ticket")?)?;
            Ok(json!(true))
        }
        "createProject" => {
            let reg = open_registry(db_path, m, false)?;
            let chat = obj(m.get("chat").context("missing `chat` object")?)?;
            reg.create_project(
                req_str(m, "name")?,
                req_str(chat, "id")?,
                req_str(chat, "cwd")?,
                opt_str(chat, "path"),
                req_str(chat, "title")?,
            )?;
            Ok(json!(true))
        }
        "attach" => {
            let reg = open_registry(db_path, m, false)?;
            reg.attach(
                req_str(m, "name")?,
                req_str(m, "id")?,
                opt_bool(m, "create"),
            )?;
            Ok(json!(true))
        }
        "detach" => {
            let reg = open_registry(db_path, m, false)?;
            reg.detach(req_str(m, "id")?)?;
            Ok(json!(true))
        }
        "claimCoordinator" => {
            let reg = open_registry(db_path, m, false)?;
            let (created, previous_coordinator, previous_unread) =
                reg.claim_coordinator(req_str(m, "name")?, req_str(m, "id")?)?;
            Ok(json!({
                "created": created,
                "previousCoordinator": previous_coordinator,
                "previousUnreadProjectHandoffs": previous_unread,
            }))
        }
        "closeProject" => {
            let reg = open_registry(db_path, m, false)?;
            let auth = ActorAuth::Coordinator {
                chat_id: req_str(m, "id")?.to_string(),
                owner: req_str(m, "owner")?.to_string(),
            };
            let name = reg.close_project(&auth)?;
            Ok(json!(name))
        }
        "reopenProject" => {
            let reg = open_registry(db_path, m, false)?;
            Ok(json!(reg.reopen_project(req_str(m, "name")?)?))
        }
        "stageCoordinatorRotation" => {
            let reg = open_registry(db_path, m, false)?;
            let next = obj(m.get("next").context("missing `next` object")?)?;
            let ticket = reg.stage_coordinator_rotation(
                req_str(m, "project")?,
                req_str(m, "previousId")?,
                req_str(m, "owner")?,
                req_str(next, "id")?,
                req_str(next, "cwd")?,
                req_str(next, "path")?,
                req_str(next, "title")?,
            )?;
            Ok(json!(ticket))
        }
        "stagedCoordinatorRotation" => {
            let reg = open_registry(db_path, m, true)?;
            let row = reg.chat_row(req_str(m, "id")?)?;
            let res = reg.staged_rotation(row.as_ref(), req_str(m, "ticket")?)?;
            Ok(match res {
                Some((project, previous_id)) => json!({
                    "project": project,
                    "previousId": previous_id,
                }),
                None => Value::Null,
            })
        }
        "renewCoordinatorLaunch" => {
            let reg = open_registry(db_path, m, false)?;
            let ok = reg.renew_coordinator_launch(
                req_str(m, "project")?,
                req_str(m, "id")?,
                req_str(m, "ticket")?,
            )?;
            Ok(json!(ok))
        }
        "cancelCoordinatorRotation" => {
            let reg = open_registry(db_path, m, false)?;
            let res = reg.cancel_coordinator_rotation(req_str(m, "id")?, req_str(m, "ticket")?)?;
            Ok(serde_json::to_value(res)?)
        }
        "unreadProjectHandoffs" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(json!(reg.unread_project_handoffs(
                req_str(m, "id")?,
                req_str(m, "project")?
            )?))
        }

        // Work ops
        "snapshot" => {
            let reg = open_registry(db_path, m, true)?;
            let vis = opt_str(m, "visibility")
                .map(|s| s.parse::<Visibility>())
                .transpose()?
                .unwrap_or(Visibility::All);
            let snap = reg.project_snapshot(opt_str(m, "project"), vis)?;
            Ok(serde_json::to_value(snap)?)
        }
        "tasks" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(serde_json::to_value(reg.tasks(opt_str(m, "project"))?)?)
        }
        "task" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(serde_json::to_value(
                reg.task(req_str(m, "id")?, req_str(m, "project")?)?,
            )?)
        }
        "saveTask" => {
            let reg = open_registry(db_path, m, false)?;
            let auth = ActorAuth::Coordinator {
                chat_id: req_str(m, "chat")?.to_string(),
                owner: req_str(m, "owner")?.to_string(),
            };
            let spec = obj(m.get("spec").context("missing `spec` object")?)?;
            let status = opt_str(spec, "status")
                .map(|s| s.parse::<TaskStatus>())
                .transpose()?;
            let task = reg.save_task(
                &auth,
                TaskDraft {
                    id: opt_str(spec, "id").map(str::to_string),
                    title: opt_str(spec, "title").map(str::to_string),
                    outcome: opt_str(spec, "outcome").map(str::to_string),
                    status,
                    owner: opt_str(spec, "owner").map(str::to_string),
                    next_action: opt_str(spec, "nextAction").map(str::to_string),
                    verification: opt_str(spec, "verification").map(str::to_string),
                    blocker: opt_str(spec, "blocker").map(str::to_string),
                    expected: opt_i64(spec, "expected"),
                    placement: opt_str(spec, "placement").map(str::to_string),
                },
            )?;
            Ok(serde_json::to_value(task)?)
        }
        "reorderTask" => {
            let reg = open_registry(db_path, m, false)?;
            let auth = ActorAuth::Coordinator {
                chat_id: req_str(m, "chat")?.to_string(),
                owner: req_str(m, "owner")?.to_string(),
            };
            let expected = opt_i64(m, "expected").context("missing `expected`")?;
            let rank = opt_i64(m, "rank").context("missing `rank`")?;
            let direction = opt_i64(m, "direction").context("missing `direction`")? as i32;
            let moved = reg.reorder_task(&auth, req_str(m, "id")?, expected, rank, direction)?;
            Ok(json!(moved))
        }
        "linkChat" => {
            let reg = open_registry(db_path, m, false)?;
            let auth = ActorAuth::Coordinator {
                chat_id: req_str(m, "chat")?.to_string(),
                owner: req_str(m, "owner")?.to_string(),
            };
            let expected = opt_i64(m, "expected").context("missing `expected`")?;
            reg.link_chat(
                &auth,
                req_str(m, "taskId")?,
                req_str(m, "targetChat")?,
                expected,
            )?;
            Ok(json!(true))
        }
        "history" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(serde_json::to_value(
                reg.history(req_str(m, "id")?, req_str(m, "project")?)?,
            )?)
        }
        "libraryIndex" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(serde_json::to_value(
                reg.library_index(opt_str(m, "project"))?,
            )?)
        }
        "entry" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(serde_json::to_value(reg.entry(
                req_str(m, "id")?,
                req_str(m, "project")?,
                opt_i64(m, "revision"),
            )?)?)
        }
        "revisions" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(serde_json::to_value(
                reg.revisions(req_str(m, "id")?, req_str(m, "project")?)?,
            )?)
        }
        "saveEntry" => {
            let reg = open_registry(db_path, m, false)?;
            let auth = ActorAuth::Coordinator {
                chat_id: req_str(m, "chat")?.to_string(),
                owner: req_str(m, "owner")?.to_string(),
            };
            let spec = obj(m.get("spec").context("missing `spec` object")?)?;
            let kind = opt_str(spec, "kind")
                .map(|s| s.parse::<EntryKind>())
                .transpose()?;
            let format = opt_str(spec, "format")
                .map(|s| s.parse::<ArtifactFormat>())
                .transpose()?;
            let saved = reg.save_entry(
                &auth,
                EntryDraft {
                    id: opt_str(spec, "id").map(str::to_string),
                    title: opt_str(spec, "title").map(str::to_string),
                    kind,
                    body: opt_str(spec, "body").map(str::to_string),
                    task: opt_nullable_str(spec, "task")?,
                    source: opt_nullable_str(spec, "source")?,
                    format,
                    fallback: opt_str(spec, "fallback").map(str::to_string),
                },
            )?;
            Ok(serde_json::to_value(saved)?)
        }
        "entryStatus" => {
            let reg = open_registry(db_path, m, false)?;
            let auth = ActorAuth::Coordinator {
                chat_id: req_str(m, "chat")?.to_string(),
                owner: req_str(m, "owner")?.to_string(),
            };
            let status: EntryStatus = req_str(m, "status")?.parse()?;
            let revision = opt_i64(m, "revision").context("missing `revision`")?;
            let replaces = match m.get("replaces") {
                None | Some(Value::Null) => None,
                Some(Value::Object(r)) => Some((
                    req_str(r, "id")?,
                    opt_i64(r, "revision").context("missing `replaces.revision`")?,
                )),
                _ => bail!("replaces must be an object or null"),
            };
            let updated = reg.entry_status(&auth, req_str(m, "id")?, status, revision, replaces)?;
            Ok(serde_json::to_value(updated)?)
        }
        "home" => {
            let reg = open_registry(db_path, m, false)?;
            let (key, session) = reg.home(req_str(m, "project")?)?;
            Ok(json!({ "key": key, "session": session }))
        }
        "knownHome" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(serde_json::to_value(
                reg.known_home(req_str(m, "project")?)?,
            )?)
        }
        "rememberHome" => {
            let reg = open_registry(db_path, m, false)?;
            reg.remember_home(
                req_str(m, "project")?,
                req_str(m, "key")?,
                req_str(m, "session")?,
            )?;
            Ok(json!(true))
        }
        "forgetHome" => {
            let reg = open_registry(db_path, m, false)?;
            reg.forget_home(
                req_str(m, "project")?,
                req_str(m, "key")?,
                req_str(m, "session")?,
            )?;
            Ok(json!(true))
        }
        "takeLayout" => {
            let reg = open_registry(db_path, m, false)?;
            let pid = opt_i64(m, "pid").context("missing `pid`")?;
            Ok(json!(reg.take_layout(req_str(m, "chat")?, pid)?))
        }
        "releaseLayout" => {
            let reg = open_registry(db_path, m, false)?;
            reg.release_layout(req_str(m, "chat")?, req_str(m, "key")?)?;
            Ok(json!(true))
        }

        // Loop ops
        "settings" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(serde_json::to_value(reg.settings(req_str(m, "project")?)?)?)
        }
        "setSettings" => {
            let reg = open_registry(db_path, m, false)?;
            let auth = ActorAuth::Coordinator {
                chat_id: req_str(m, "chat")?.to_string(),
                owner: req_str(m, "owner")?.to_string(),
            };
            let autonomy = opt_str(m, "autonomy")
                .map(|s| s.parse::<AutonomyProfile>())
                .transpose()?;
            let repo_cwd = opt_nullable_str(m, "repoCwd")?;
            let settings = reg.set_settings(&auth, autonomy, repo_cwd)?;
            let project = settings.project.clone();
            let coord_cwd = reg
                .get_chat(req_str(m, "chat")?)?
                .map(|c| PathBuf::from(c.cwd))
                .unwrap_or_else(|| cwd.clone());
            let effective = reg.effective_autonomy(&project, &coord_cwd, &[])?;
            Ok(json!({ "settings": settings, "autonomy": effective }))
        }
        "effectiveAutonomy" => {
            let reg = open_registry(db_path, m, true)?;
            let extras: Vec<PathBuf> = m
                .get("extraCwds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(PathBuf::from)
                        .collect()
                })
                .unwrap_or_default();
            let extra_refs: Vec<&Path> = extras.iter().map(PathBuf::as_path).collect();
            let eff = reg.effective_autonomy(req_str(m, "project")?, &cwd, &extra_refs)?;
            Ok(serde_json::to_value(eff)?)
        }
        "prepareBrief" => {
            let reg = open_registry(db_path, m, true)?;
            let lane = opt_str(m, "lane")
                .map(|s| s.parse::<LanePreset>())
                .transpose()?
                .unwrap_or(LanePreset::Fast);
            let workspace = opt_str(m, "workspace").map(PathBuf::from);
            let brief = reg.prepare_brief(
                req_str(m, "project")?,
                &cwd,
                lane,
                workspace.as_deref(),
                opt_str(m, "task"),
                opt_str(m, "lockName"),
            )?;
            Ok(serde_json::to_value(brief)?)
        }
        "saveRun" => {
            let reg = open_registry(db_path, m, false)?;
            let auth = ActorAuth::Coordinator {
                chat_id: req_str(m, "chat")?.to_string(),
                owner: req_str(m, "owner")?.to_string(),
            };
            let spec = obj(m.get("spec").context("missing `spec` object")?)?;
            let lane = opt_str(spec, "lane")
                .map(|s| s.parse::<LanePreset>())
                .transpose()?;
            let status = opt_str(spec, "status")
                .map(|s| s.parse::<RunState>())
                .transpose()?;
            let run = reg.save_run(
                &auth,
                SaveRunSpec {
                    run_id: req_str(spec, "runId")?.to_string(),
                    task: opt_nullable_str(spec, "task")?,
                    agent: opt_nullable_str(spec, "agent")?,
                    lane,
                    workspace: opt_nullable_str(spec, "workspace")?,
                    pr_url: opt_nullable_str(spec, "prUrl")?,
                    status,
                    note: opt_nullable_str(spec, "note")?,
                },
            )?;
            Ok(serde_json::to_value(run)?)
        }
        "listRuns" => {
            let reg = open_registry(db_path, m, true)?;
            let before = match m.get("before") {
                None | Some(Value::Null) => None,
                Some(Value::Object(b)) => Some(RunCursor {
                    updated: opt_i64(b, "updated").context("missing `before.updated`")?,
                    run_id: req_str(b, "runId")?.to_string(),
                }),
                _ => bail!("before must be an object or null"),
            };
            let page = reg.list_runs(
                req_str(m, "project")?,
                opt_bool(m, "includeAll"),
                opt_str(m, "task"),
                before.as_ref(),
            )?;
            Ok(serde_json::to_value(page)?)
        }
        "countRuns" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(json!(
                reg.count_runs(req_str(m, "project")?, req_str(m, "task")?)?
            ))
        }
        "park" => {
            let reg = open_registry(db_path, m, false)?;
            let auth = ActorAuth::Coordinator {
                chat_id: req_str(m, "chat")?.to_string(),
                owner: req_str(m, "owner")?.to_string(),
            };
            let idea = reg.park(&auth, req_str(m, "title")?, opt_str(m, "note"))?;
            Ok(serde_json::to_value(idea)?)
        }
        "listParked" => {
            let reg = open_registry(db_path, m, true)?;
            let page = opt_i64(m, "page").unwrap_or(1).max(1) as u32;
            let res = reg.list_parked(req_str(m, "project")?, opt_bool(m, "includeAll"), page)?;
            Ok(serde_json::to_value(res)?)
        }
        "updateParked" => {
            let reg = open_registry(db_path, m, false)?;
            let auth = ActorAuth::Coordinator {
                chat_id: req_str(m, "chat")?.to_string(),
                owner: req_str(m, "owner")?.to_string(),
            };
            let status = opt_str(m, "status")
                .map(|s| s.parse::<ParkedState>())
                .transpose()?;
            let note = match m.get("note") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(Value::String(s)) => Some(Some(s.as_str())),
                _ => bail!("note must be a string or null"),
            };
            let idea =
                reg.update_parked(&auth, req_str(m, "id")?, status, opt_str(m, "title"), note)?;
            Ok(serde_json::to_value(idea)?)
        }
        "currentMarkdownPath" => {
            let reg = open_registry(db_path, m, true)?;
            let path = reg.current_markdown_path(req_str(m, "project")?)?;
            Ok(json!(path.to_string_lossy()))
        }
        "syncCurrentMarkdown" => {
            let reg = open_registry(db_path, m, false)?;
            let synced = reg.sync_current_markdown(req_str(m, "project")?, &cwd)?;
            Ok(serde_json::to_value(synced)?)
        }
        "renderCurrentMarkdown" => {
            let reg = open_registry(db_path, m, true)?;
            let content = reg.render_current_markdown_for(req_str(m, "project")?, &cwd)?;
            Ok(json!(content))
        }
        "playbook" => {
            let reg = open_registry(db_path, m, true)?;
            let project = req_str(m, "project")?;
            let autonomy = reg.effective_autonomy(project, &cwd, &[])?;
            let current_path = reg.current_markdown_path(project)?;
            let current_path_str = current_path.to_string_lossy().into_owned();
            let playbook = build_coordinator_playbook(
                project,
                &autonomy,
                &current_path_str,
                opt_str(m, "alertsConsumer"),
            );
            Ok(json!({
                "project": project,
                "autonomy": autonomy,
                "currentPath": current_path_str,
                "playbook": playbook,
            }))
        }

        // Handoffs
        "handoffPreview" => {
            let reg = open_registry(db_path, m, true)?;
            let req = HandoffRequest {
                sender: req_str(m, "sender")?.to_string(),
                owner: req_str(m, "owner")?.to_string(),
                project: opt_str(m, "project").map(str::to_string),
                reply_to: opt_str(m, "replyTo").map(str::to_string),
                note: req_str(m, "note")?.to_string(),
                key: opt_str(m, "key").map(str::to_string),
            };
            Ok(serde_json::to_value(reg.handoff_preview(&req)?)?)
        }
        "handoffSend" => {
            let reg = open_registry(db_path, m, false)?;
            let req = HandoffRequest {
                sender: req_str(m, "sender")?.to_string(),
                owner: req_str(m, "owner")?.to_string(),
                project: opt_str(m, "project").map(str::to_string),
                reply_to: opt_str(m, "replyTo").map(str::to_string),
                note: req_str(m, "note")?.to_string(),
                key: opt_str(m, "key").map(str::to_string),
            };
            Ok(serde_json::to_value(
                reg.handoff_send(&req, opt_str(m, "expectedRecipient"))?,
            )?)
        }
        "handoffPending" => {
            let reg = open_registry(db_path, m, true)?;
            let seen: Vec<String> = m
                .get("seen")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            Ok(serde_json::to_value(reg.handoff_pending(
                req_str(m, "id")?,
                req_str(m, "owner")?,
                &seen,
            )?)?)
        }
        "handoffPage" => {
            let reg = open_registry(db_path, m, true)?;
            Ok(serde_json::to_value(reg.handoff_page(
                req_str(m, "id")?,
                req_str(m, "owner")?,
                opt_bool(m, "sent"),
                opt_i64(m, "before"),
            )?)?)
        }
        "handoffMarkRead" => {
            let reg = open_registry(db_path, m, false)?;
            Ok(json!(reg.handoff_mark_read(
                req_str(m, "id")?,
                req_str(m, "owner")?,
                req_str(m, "handoffId")?,
            )?))
        }

        other => bail!("unknown pi-op: {other}"),
    }
}
