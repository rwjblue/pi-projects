use crate::autonomy::{resolve_effective_autonomy, worker_authority_preamble};
use crate::db::{ActorAuth, Registry};
use crate::model::{
    AutonomyProfile, EffectiveAutonomy, LanePreset, ParkedIdea, ParkedPage, ParkedState,
    ProjectRun, ProjectSettings, RunCursor, RunPage, RunState, clean_line,
    is_unicode_control_or_format, is_valid_pr_url, validate_project_slug,
};
use anyhow::{Result, bail};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use std::path::Path;
use uuid::Uuid;

const RUNS_PAGE_SIZE: usize = 20;
const PARKED_PAGE_SIZE: usize = 30;

#[derive(Debug, Default, Clone)]
pub struct SaveRunSpec {
    pub run_id: String,
    pub task: Option<Option<String>>,
    pub agent: Option<Option<String>>,
    pub lane: Option<LanePreset>,
    pub workspace: Option<Option<String>>,
    pub pr_url: Option<Option<String>>,
    pub status: Option<RunState>,
    pub note: Option<Option<String>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationBrief {
    pub project: String,
    pub autonomy: EffectiveAutonomy,
    pub lane: LanePreset,
    pub timeout_ms: u64,
    pub preamble: String,
    pub pr_consumer: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub churn_warning: Option<String>,
}

fn map_run(r: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectRun> {
    let lane_str: String = r.get(4)?;
    let status_str: String = r.get(7)?;
    Ok(ProjectRun {
        run_id: r.get(0)?,
        project: r.get(1)?,
        task: r.get(2)?,
        agent: r.get(3)?,
        lane: lane_str.parse::<LanePreset>().unwrap_or(LanePreset::Fast),
        workspace: r.get(5)?,
        pr_url: r.get(6)?,
        status: status_str.parse::<RunState>().unwrap_or(RunState::Running),
        note: r.get(8)?,
        updated: r.get(9)?,
    })
}

fn map_parked(r: &rusqlite::Row<'_>) -> rusqlite::Result<ParkedIdea> {
    let status_str: String = r.get(4)?;
    Ok(ParkedIdea {
        id: r.get(0)?,
        project: r.get(1)?,
        title: r.get(2)?,
        note: r.get(3)?,
        status: status_str
            .parse::<ParkedState>()
            .unwrap_or(ParkedState::Open),
        created: r.get(5)?,
        updated: r.get(6)?,
    })
}

impl Registry {
    fn has_table(&self, name: &str) -> Result<bool> {
        if !self.read_only {
            return Ok(true);
        }
        Ok(self
            .conn
            .query_row(
                "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
                params![name],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .is_some())
    }

    pub fn settings(&self, project: &str) -> Result<ProjectSettings> {
        validate_project_slug(project)?;
        if !self.has_table("project_settings")? {
            return Ok(ProjectSettings {
                project: project.to_string(),
                autonomy: AutonomyProfile::WorkPr,
                repo_cwd: None,
                updated: 0,
            });
        }
        let row: Option<ProjectSettings> = self
            .conn
            .query_row(
                "SELECT project, autonomy, repo_cwd, updated FROM project_settings WHERE project=?",
                params![project],
                |r| {
                    let auto_str: String = r.get(1)?;
                    Ok(ProjectSettings {
                        project: r.get(0)?,
                        autonomy: auto_str
                            .parse::<AutonomyProfile>()
                            .unwrap_or(AutonomyProfile::WorkPr),
                        repo_cwd: r.get(2)?,
                        updated: r.get(3)?,
                    })
                },
            )
            .optional()?;
        Ok(row.unwrap_or(ProjectSettings {
            project: project.to_string(),
            autonomy: AutonomyProfile::WorkPr,
            repo_cwd: None,
            updated: 0,
        }))
    }

    pub fn effective_autonomy(
        &self,
        project: &str,
        cwd: &Path,
        additional_cwds: &[&Path],
    ) -> Result<EffectiveAutonomy> {
        let s = self.settings(project)?;
        let mut extras: Vec<&Path> = additional_cwds.to_vec();
        let saved_repo = s.repo_cwd.as_deref().map(Path::new);
        if let Some(p) = saved_repo {
            extras.push(p);
        }
        Ok(resolve_effective_autonomy(s.autonomy, cwd, &extras))
    }

    pub fn set_settings(
        &self,
        auth: &ActorAuth,
        autonomy: Option<AutonomyProfile>,
        repo_cwd: Option<Option<String>>,
    ) -> Result<ProjectSettings> {
        let (saved, cwd) = self.tx(|reg| {
            let actor = reg.authorize(auth)?;
            let current = reg.settings(&actor.project)?;
            let next_autonomy = autonomy.unwrap_or(current.autonomy);
            let next_repo_cwd = match repo_cwd {
                None => current.repo_cwd,
                Some(None) => None,
                Some(Some(ref raw)) => {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        None
                    } else {
                        if trimmed.chars().any(is_unicode_control_or_format) {
                            bail!("Use a repository path without control characters.");
                        }
                        if trimmed.chars().count() > 500 {
                            bail!("Repository path is too long.");
                        }
                        let p = Path::new(trimmed);
                        let abs = if p.is_absolute() {
                            p.to_path_buf()
                        } else {
                            Path::new(&actor.cwd).join(p)
                        };
                        Some(abs.to_string_lossy().into_owned())
                    }
                }
            };
            let ts = reg.now();
            reg.conn.execute(
                "INSERT INTO project_settings(project, autonomy, repo_cwd, updated) VALUES(?, ?, ?, ?)
                 ON CONFLICT(project) DO UPDATE SET autonomy=excluded.autonomy, repo_cwd=excluded.repo_cwd, updated=excluded.updated",
                params![actor.project, next_autonomy.as_str(), next_repo_cwd, ts],
            )?;
            Ok((reg.settings(&actor.project)?, actor.cwd))
        })?;
        let _ = self.sync_current_markdown(&saved.project, Path::new(&cwd));
        Ok(saved)
    }

    pub fn has_active_runs(&self, project: &str) -> Result<bool> {
        if !self.has_table("project_runs")? {
            return Ok(false);
        }
        Ok(self
            .conn
            .query_row(
                "SELECT 1 FROM project_runs WHERE project=? AND status IN ('running','waiting','blocked') LIMIT 1",
                params![project],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .is_some())
    }

    pub fn count_runs(&self, project: &str, task_ref: &str) -> Result<i64> {
        validate_project_slug(project)?;
        if !self.has_table("project_runs")? {
            return Ok(0);
        }
        let cleaned = clean_line(Some(task_ref), 64);
        if cleaned.is_empty() {
            return Ok(0);
        }
        if let Ok(resolved) = self.task(&cleaned, project) {
            return Ok(self.conn.query_row(
                "SELECT COUNT(*) FROM project_runs WHERE project=? AND task IN (?, ?)",
                params![project, resolved.label, resolved.id],
                |r| r.get(0),
            )?);
        }
        Ok(self.conn.query_row(
            "SELECT COUNT(*) FROM project_runs WHERE project=? AND task=?",
            params![project, cleaned],
            |r| r.get(0),
        )?)
    }

    pub fn list_runs(
        &self,
        project: &str,
        include_all: bool,
        task_ref: Option<&str>,
        before: Option<&RunCursor>,
    ) -> Result<RunPage> {
        validate_project_slug(project)?;
        if !self.has_table("project_runs")? {
            return Ok(RunPage {
                items: vec![],
                next_before: None,
            });
        }
        let mut clauses: Vec<String> = vec!["project=?".to_string()];
        let mut args: Vec<rusqlite::types::Value> = vec![project.to_string().into()];

        if !include_all {
            clauses.push("status IN ('running','waiting','blocked')".to_string());
        }
        if let Some(t) = task_ref {
            let cleaned = clean_line(Some(t), 64);
            if !cleaned.is_empty() {
                if let Ok(resolved) = self.task(&cleaned, project) {
                    clauses.push("task IN (?, ?)".to_string());
                    args.push(resolved.label.into());
                    args.push(resolved.id.into());
                } else {
                    clauses.push("task=?".to_string());
                    args.push(cleaned.into());
                }
            }
        }
        if let Some(cur) = before {
            clauses.push("(updated < ? OR (updated = ? AND run_id < ?))".to_string());
            args.push(cur.updated.into());
            args.push(cur.updated.into());
            args.push(cur.run_id.clone().into());
        }

        let sql = format!(
            "SELECT run_id, project, task, agent, lane, workspace, pr_url, status, note, updated
             FROM project_runs WHERE {} ORDER BY updated DESC, run_id DESC LIMIT ?",
            clauses.join(" AND ")
        );
        args.push(((RUNS_PAGE_SIZE + 1) as i64).into());

        let mut stmt = self.conn.prepare(&sql)?;
        let mut rows: Vec<ProjectRun> = stmt
            .query_map(rusqlite::params_from_iter(args.iter()), map_run)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let has_more = rows.len() > RUNS_PAGE_SIZE;
        rows.truncate(RUNS_PAGE_SIZE);
        let next_before = if has_more {
            rows.last().map(|last| RunCursor {
                updated: last.updated,
                run_id: last.run_id.clone(),
            })
        } else {
            None
        };
        Ok(RunPage {
            items: rows,
            next_before,
        })
    }

    pub fn settled_pr_runs(&self, project: &str, limit: usize) -> Result<Vec<ProjectRun>> {
        if !self.has_table("project_runs")? {
            return Ok(vec![]);
        }
        let mut stmt = self.conn.prepare(
            "SELECT run_id, project, task, agent, lane, workspace, pr_url, status, note, updated
             FROM project_runs
             WHERE project=? AND pr_url IS NOT NULL AND status NOT IN ('running','waiting','blocked')
             ORDER BY updated DESC, run_id DESC LIMIT ?",
        )?;
        let rows = stmt
            .query_map(params![project, limit as i64], map_run)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn save_run(&self, auth: &ActorAuth, spec: SaveRunSpec) -> Result<ProjectRun> {
        let (saved, cwd) = self.tx(|reg| {
            let actor = reg.authorize(auth)?;
            let run_id = clean_line(Some(&spec.run_id), 120);
            if run_id.is_empty() {
                bail!("runId is required.");
            }
            let existing: Option<ProjectRun> = reg
                .conn
                .query_row(
                    "SELECT run_id, project, task, agent, lane, workspace, pr_url, status, note, updated
                     FROM project_runs WHERE run_id=?",
                    params![run_id],
                    map_run,
                )
                .optional()?;
            if let Some(ref ex) = existing
                && ex.project != actor.project
            {
                bail!("That run ID belongs to another project.");
            }
            let lane = spec
                .lane
                .or_else(|| existing.as_ref().map(|e| e.lane))
                .unwrap_or(LanePreset::Fast);
            let status = spec
                .status
                .or_else(|| existing.as_ref().map(|e| e.status))
                .unwrap_or(RunState::Running);

            let task = match spec.task {
                Some(None) => None,
                None => existing.as_ref().and_then(|e| e.task.clone()),
                Some(Some(ref raw)) => {
                    let cleaned = clean_line(Some(raw), 64);
                    if cleaned.is_empty() {
                        None
                    } else {
                        let card = reg.task(&cleaned, &actor.project)?;
                        if status.is_active() && card.status == crate::model::TaskStatus::Done {
                            bail!("Reopen the done task before attaching an active delegated run.");
                        }
                        Some(card.label)
                    }
                }
            };
            if let Some(ref task_label) = task
                && status.is_active()
                && let Ok(card) = reg.task(task_label, &actor.project)
                && card.status == crate::model::TaskStatus::Done
            {
                bail!("Reopen the done task before attaching an active delegated run.");
            }

            let agent = match spec.agent {
                Some(None) => None,
                None => existing.as_ref().and_then(|e| e.agent.clone()),
                Some(Some(ref raw)) => {
                    let cleaned = clean_line(Some(raw), 120);
                    if cleaned.is_empty() { None } else { Some(cleaned) }
                }
            };

            let workspace = match spec.workspace {
                Some(None) => None,
                None => existing.as_ref().and_then(|e| e.workspace.clone()),
                Some(Some(ref raw)) => {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        None
                    } else {
                        if trimmed.chars().any(is_unicode_control_or_format) {
                            bail!("Use a workspace path without control characters.");
                        }
                        if trimmed.chars().count() > 500 {
                            bail!("Workspace path is too long.");
                        }
                        let p = Path::new(trimmed);
                        let abs = if p.is_absolute() {
                            p.to_path_buf()
                        } else {
                            Path::new(&actor.cwd).join(p)
                        };
                        Some(abs.to_string_lossy().into_owned())
                    }
                }
            };

            let pr_url = match spec.pr_url {
                Some(None) => None,
                None => existing.as_ref().and_then(|e| e.pr_url.clone()),
                Some(Some(ref raw)) => {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        None
                    } else {
                        if !is_valid_pr_url(trimmed) {
                            bail!("PR URL must be an https:// URL.");
                        }
                        Some(trimmed.to_string())
                    }
                }
            };

            let note = match spec.note {
                Some(None) => None,
                None => existing.as_ref().and_then(|e| e.note.clone()),
                Some(Some(ref raw)) => {
                    let cleaned = clean_line(Some(raw), 500);
                    if cleaned.is_empty() { None } else { Some(cleaned) }
                }
            };

            let ts = reg.now();
            let updated = existing
                .as_ref()
                .map(|e| (e.updated + 1).max(ts))
                .unwrap_or(ts);

            reg.conn.execute(
                "INSERT INTO project_runs(run_id, project, task, agent, lane, workspace, pr_url, status, note, updated)
                 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(run_id) DO UPDATE SET
                   task=excluded.task, agent=excluded.agent, lane=excluded.lane,
                   workspace=excluded.workspace, pr_url=excluded.pr_url,
                   status=excluded.status, note=excluded.note, updated=excluded.updated",
                params![
                    run_id,
                    actor.project,
                    task,
                    agent,
                    lane.as_str(),
                    workspace,
                    pr_url,
                    status.as_str(),
                    note,
                    updated
                ],
            )?;

            let saved = reg.conn.query_row(
                "SELECT run_id, project, task, agent, lane, workspace, pr_url, status, note, updated
                 FROM project_runs WHERE run_id=?",
                params![run_id],
                map_run,
            )?;
            Ok((saved, actor.cwd))
        })?;
        let _ = self.sync_current_markdown(&saved.project, Path::new(&cwd));
        Ok(saved)
    }

    pub fn prepare_brief(
        &self,
        project: &str,
        cwd: &Path,
        lane: LanePreset,
        workspace: Option<&Path>,
        task: Option<&str>,
        lock_name: Option<&str>,
    ) -> Result<DelegationBrief> {
        validate_project_slug(project)?;
        let target = match workspace {
            Some(ws) if ws.is_absolute() => ws.to_path_buf(),
            Some(ws) => cwd.join(ws),
            None => cwd.to_path_buf(),
        };
        let autonomy = self.effective_autonomy(project, cwd, &[target.as_path()])?;
        let target_str = target.to_string_lossy().into_owned();
        let preamble = worker_authority_preamble(
            project,
            autonomy.effective,
            lane,
            Some(&target_str),
            lock_name,
        )?;
        let attempt_count = match task {
            Some(t) if !t.trim().is_empty() => Some(self.count_runs(project, t)?),
            _ => None,
        };
        let churn_warning = match (task, attempt_count) {
            (Some(t), Some(count)) if count >= 2 => Some(format!(
                "Churn alert: task {t} already has {count} recorded delegated runs. Narrow the scope, do not revive a high-context worker, or escalate to the operator before launching another run."
            )),
            _ => None,
        };
        Ok(DelegationBrief {
            project: project.to_string(),
            autonomy,
            lane,
            timeout_ms: lane.timeout_ms(),
            preamble,
            pr_consumer: format!("project:{project}"),
            attempt_count,
            churn_warning,
        })
    }

    pub fn list_parked(&self, project: &str, include_all: bool, page: u32) -> Result<ParkedPage> {
        validate_project_slug(project)?;
        if !self.has_table("project_parked")? {
            return Ok(ParkedPage {
                items: vec![],
                next_page: None,
            });
        }
        let page_num = page.max(1);
        let offset = ((page_num - 1) as usize) * PARKED_PAGE_SIZE;
        let sql = if include_all {
            "SELECT id, project, title, note, status, created, updated
             FROM project_parked WHERE project=? ORDER BY updated DESC, id DESC LIMIT ? OFFSET ?"
        } else {
            "SELECT id, project, title, note, status, created, updated
             FROM project_parked WHERE project=? AND status='open' ORDER BY updated DESC, id DESC LIMIT ? OFFSET ?"
        };
        let mut stmt = self.conn.prepare(sql)?;
        let mut rows: Vec<ParkedIdea> = stmt
            .query_map(
                params![project, (PARKED_PAGE_SIZE + 1) as i64, offset as i64],
                map_parked,
            )?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let has_more = rows.len() > PARKED_PAGE_SIZE;
        rows.truncate(PARKED_PAGE_SIZE);
        Ok(ParkedPage {
            items: rows,
            next_page: if has_more { Some(page_num + 1) } else { None },
        })
    }

    pub fn park(&self, auth: &ActorAuth, title: &str, note: Option<&str>) -> Result<ParkedIdea> {
        let (saved, cwd) = self.tx(|reg| {
            let actor = reg.authorize(auth)?;
            let cleaned_title = clean_line(Some(title), 180);
            if cleaned_title.is_empty() {
                bail!("Provide a short title to park.");
            }
            let cleaned_note = note
                .map(|n| clean_line(Some(n), 1000))
                .filter(|s| !s.is_empty());
            let id = Uuid::new_v4().to_string();
            let ts = reg.now();
            reg.conn.execute(
                "INSERT INTO project_parked(id, project, title, note, status, created, updated)
                 VALUES(?, ?, ?, ?, 'open', ?, ?)",
                params![id, actor.project, cleaned_title, cleaned_note, ts, ts],
            )?;
            let saved = reg.conn.query_row(
                "SELECT id, project, title, note, status, created, updated FROM project_parked WHERE id=?",
                params![id],
                map_parked,
            )?;
            Ok((saved, actor.cwd))
        })?;
        let _ = self.sync_current_markdown(&saved.project, Path::new(&cwd));
        Ok(saved)
    }

    pub fn update_parked(
        &self,
        auth: &ActorAuth,
        id_prefix: &str,
        status: Option<ParkedState>,
        title: Option<&str>,
        note: Option<Option<&str>>,
    ) -> Result<ParkedIdea> {
        let (saved, cwd) = self.tx(|reg| {
            let actor = reg.authorize(auth)?;
            let prefix = id_prefix.trim().to_ascii_lowercase();
            if !(4..=36).contains(&prefix.len())
                || !prefix.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
            {
                bail!("Use a parked idea ID prefix (4+ hex chars).");
            }
            let mut stmt = reg.conn.prepare(
                "SELECT id, project, title, note, status, created, updated
                 FROM project_parked WHERE project=? AND substr(id, 1, ?)=? LIMIT 2",
            )?;
            let matches: Vec<ParkedIdea> = stmt
                .query_map(params![actor.project, prefix.len() as i64, prefix], map_parked)?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            drop(stmt);
            if matches.len() != 1 {
                bail!("No single parked idea matches that ID in this project.");
            }
            let existing = matches.into_iter().next().unwrap();
            let next_status = status.unwrap_or(existing.status);
            let next_title = match title {
                Some(t) => {
                    let c = clean_line(Some(t), 180);
                    if c.is_empty() {
                        bail!("Title cannot be empty.");
                    }
                    c
                }
                None => existing.title.clone(),
            };
            let next_note = match note {
                None => existing.note.clone(),
                Some(None) => None,
                Some(Some(n)) => {
                    let c = clean_line(Some(n), 1000);
                    if c.is_empty() { None } else { Some(c) }
                }
            };
            let ts = (existing.updated + 1).max(reg.now());
            reg.conn.execute(
                "UPDATE project_parked SET title=?, note=?, status=?, updated=? WHERE id=?",
                params![next_title, next_note, next_status.as_str(), ts, existing.id],
            )?;
            let saved = reg.conn.query_row(
                "SELECT id, project, title, note, status, created, updated FROM project_parked WHERE id=?",
                params![existing.id],
                map_parked,
            )?;
            Ok((saved, actor.cwd))
        })?;
        let _ = self.sync_current_markdown(&saved.project, Path::new(&cwd));
        Ok(saved)
    }
}
