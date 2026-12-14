use rusqlite::Connection;
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::thread;
use tempfile::TempDir;

fn projects_bin() -> &'static str {
    env!("CARGO_BIN_EXE_projects")
}

fn run_cli(dir: &Path, cwd: &Path, args: &[&str]) -> Value {
    let output = Command::new(projects_bin())
        .arg("--dir")
        .arg(dir)
        .arg("--cwd")
        .arg(cwd)
        .arg("--json")
        .args(args)
        .output()
        .expect("spawn projects CLI");
    assert!(
        output.status.success(),
        "projects {:?} failed:\nstdout: {}\nstderr: {}",
        args,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).expect("valid JSON stdout")
}

fn run_cli_fail(dir: &Path, cwd: &Path, args: &[&str]) -> String {
    let output = Command::new(projects_bin())
        .arg("--dir")
        .arg(dir)
        .arg("--cwd")
        .arg(cwd)
        .arg("--json")
        .args(args)
        .output()
        .expect("spawn projects CLI");
    assert!(
        !output.status.success(),
        "expected failure for projects {:?}, got stdout: {}",
        args,
        String::from_utf8_lossy(&output.stdout)
    );
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[test]
fn full_cli_lifecycle_tasks_runs_churn_parked_library_digest_and_playbook() {
    let state = TempDir::new().unwrap();
    let repo = TempDir::new().unwrap();
    fs::create_dir_all(repo.path().join(".jj").join("repo")).unwrap();
    fs::write(
        repo.path().join("AGENTS.md"),
        "pi-autonomy-ceiling: personal-autoland\n",
    )
    .unwrap();

    // 1. Create project
    let created = run_cli(state.path(), repo.path(), &["project", "new", "ft891-dsp"]);
    assert_eq!(created["name"], "ft891-dsp");

    // 2. Set autonomy profile -> personal-autoland (allowed by AGENTS.md)
    let prof = run_cli(
        state.path(),
        repo.path(),
        &[
            "profile",
            "set",
            "personal-autoland",
            "--project",
            "ft891-dsp",
        ],
    );
    assert_eq!(prof["autonomy"]["effective"], "personal-autoland");
    assert_eq!(prof["autonomy"]["clamped"], false);

    // 3. Create tasks
    let t1 = run_cli(
        state.path(),
        repo.path(),
        &[
            "task",
            "add",
            "--project",
            "ft891-dsp",
            "--title",
            "Verify SHA-256 commit parser",
            "--outcome",
            "Accept 40-char SHA-1 and 64-char SHA-256 hex strings",
            "--status",
            "in-flight",
            "--next-action",
            "Add unit tests for both lengths",
        ],
    );
    assert_eq!(t1["label"], "FD-1");
    assert_eq!(t1["status"], "in-flight");

    let _t2 = run_cli(
        state.path(),
        repo.path(),
        &[
            "task",
            "add",
            "--project",
            "ft891-dsp",
            "--title",
            "Upcoming backlog item",
            "--outcome",
            "Queued next work",
            "--status",
            "planned",
        ],
    );

    // 4. Park an idea & update it
    let parked = run_cli(
        state.path(),
        repo.path(),
        &[
            "park",
            "add",
            "--project",
            "ft891-dsp",
            "Try 32-bit DSP FFT",
            "--note",
            "Check memory budget first",
        ],
    );
    let parked_prefix = &parked["id"].as_str().unwrap()[..8];
    let updated_park = run_cli(
        state.path(),
        repo.path(),
        &[
            "park",
            "update",
            parked_prefix,
            "--project",
            "ft891-dsp",
            "--note",
            "Confirmed 64KB SRAM",
        ],
    );
    assert_eq!(updated_park["note"], "Confirmed 64KB SRAM");

    // 5. Record 2 delegated runs against FD-1 -> verify churnWarning triggers on 3rd brief
    let r1 = run_cli(
        state.path(),
        repo.path(),
        &[
            "run",
            "record",
            "--project",
            "ft891-dsp",
            "--run-id",
            "run-001",
            "--task",
            "FD-1",
            "--lane",
            "fast",
            "--pr-url",
            "https://github.com/rwjblue/pi-projects/pull/99",
            "--status",
            "running",
        ],
    );
    assert_eq!(r1["run"]["task"], "FD-1");
    assert_eq!(r1["timeoutMs"], 15 * 60_000);

    // Active run blocks closing FD-1 and blocks archiving project
    let err_done = run_cli_fail(
        state.path(),
        repo.path(),
        &[
            "task",
            "move",
            "FD-1",
            "done",
            "--project",
            "ft891-dsp",
            "--verification",
            "cargo test passed",
        ],
    );
    assert!(err_done.contains("delegated runs"));

    let err_close = run_cli_fail(
        state.path(),
        repo.path(),
        &["project", "close", "--project", "ft891-dsp"],
    );
    assert!(err_close.contains("delegated runs"));

    // Settle run-001 and add failed run-002
    run_cli(
        state.path(),
        repo.path(),
        &[
            "run",
            "record",
            "--project",
            "ft891-dsp",
            "--run-id",
            "run-001",
            "--status",
            "completed",
        ],
    );
    run_cli(
        state.path(),
        repo.path(),
        &[
            "run",
            "record",
            "--project",
            "ft891-dsp",
            "--run-id",
            "run-002",
            "--task",
            "FD-1",
            "--lane",
            "heavy",
            "--status",
            "failed",
        ],
    );

    let brief = run_cli(
        state.path(),
        repo.path(),
        &[
            "run",
            "brief",
            "--project",
            "ft891-dsp",
            "--task",
            "FD-1",
            "--lane",
            "heavy",
            "--lock",
            "cargo-check",
        ],
    );
    assert_eq!(brief["timeoutMs"], 45 * 60_000);
    assert_eq!(brief["attemptCount"], 2);
    assert!(
        brief["churnWarning"]
            .as_str()
            .unwrap()
            .contains("Churn alert: task FD-1 already has 2 recorded delegated runs")
    );
    assert!(
        brief["preamble"]
            .as_str()
            .unwrap()
            .contains("with-lock cargo-check")
    );

    // 6. Save & accept Library document + reject invalid HTML
    let bad_html = run_cli_fail(
        state.path(),
        repo.path(),
        &[
            "library",
            "save",
            "--project",
            "ft891-dsp",
            "--title",
            "Bad",
            "--kind",
            "design",
            "--format",
            "html",
            "--body",
            "<script>alert(1)</script>",
            "--fallback",
            "bad",
        ],
    );
    assert!(bad_html.contains("static HTML"));

    let doc = run_cli(
        state.path(),
        repo.path(),
        &[
            "library",
            "save",
            "--project",
            "ft891-dsp",
            "--title",
            "Architecture Plan",
            "--kind",
            "design",
            "--task",
            "FD-1",
            "--body",
            "# Plan\nDetails here.",
        ],
    );
    let doc_id = doc["id"].as_str().unwrap();
    let accepted = run_cli(
        state.path(),
        repo.path(),
        &[
            "library",
            "accept",
            &doc_id[..8],
            "--project",
            "ft891-dsp",
            "--revision",
            "1",
        ],
    );
    assert_eq!(accepted["status"], "accepted");

    // 7. Digest current.md on disk and Playbook output
    let digest = run_cli(state.path(), repo.path(), &["digest", "ft891-dsp"]);
    let md_path = digest["path"].as_str().unwrap();
    let on_disk = fs::read_to_string(md_path).unwrap();
    assert!(on_disk.contains("# Project: ft891-dsp"));
    assert!(on_disk.contains("FD-1 — Verify SHA-256 commit parser"));
    assert!(on_disk.contains("## PRs from Settled Runs"));
    assert!(on_disk.contains("https://github.com/rwjblue/pi-projects/pull/99"));
    assert!(on_disk.contains("Try 32-bit DSP FFT"));

    let playbook = run_cli(
        state.path(),
        repo.path(),
        &[
            "playbook",
            "--project",
            "ft891-dsp",
            "--alerts-consumer",
            "project:ft891-dsp",
        ],
    );
    assert!(
        playbook["playbook"]
            .as_str()
            .unwrap()
            .contains("You are the attached coordinator for project `ft891-dsp`.")
    );
    assert!(
        playbook["playbook"]
            .as_str()
            .unwrap()
            .contains("churnWarning")
    );

    // 8. Close FD-1 with verification, then archive & reopen project
    let done = run_cli(
        state.path(),
        repo.path(),
        &[
            "task",
            "move",
            "FD-1",
            "done",
            "--project",
            "ft891-dsp",
            "--verification",
            "Verified 40-char and 64-char SHA hex parsing",
        ],
    );
    assert_eq!(done["status"], "done");

    let closed = run_cli(
        state.path(),
        repo.path(),
        &["project", "close", "--project", "ft891-dsp"],
    );
    assert_eq!(closed["closed"], "ft891-dsp");

    let reopened = run_cli(
        state.path(),
        repo.path(),
        &["project", "reopen", "ft891-dsp"],
    );
    assert_eq!(reopened["reopened"], true);
}

#[test]
fn offline_prd1_to_prd2_upgrade_with_backup() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("durable-board.sqlite");
    let backup_path = dir.path().join("backup-prd1.sqlite");

    // Seed a PRD1 database matching old schema
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE projects (name TEXT PRIMARY KEY, coordinator TEXT UNIQUE NOT NULL);
            CREATE TABLE archived_projects (project TEXT PRIMARY KEY REFERENCES projects(name), archived_at INTEGER NOT NULL);
            CREATE TABLE chats (
              id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL, path TEXT,
              project TEXT REFERENCES projects(name), parent TEXT, mode TEXT, request TEXT, digest TEXT,
              report TEXT, report_id TEXT, note TEXT, prompt TEXT, activity TEXT NOT NULL DEFAULT 'idle',
              owner TEXT, pid INTEGER, block TEXT, heartbeat INTEGER,
              launch TEXT, launch_at INTEGER, updated INTEGER NOT NULL, UNIQUE(request)
            );
            CREATE TABLE project_tasks (
              id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(name), title TEXT NOT NULL,
              outcome TEXT NOT NULL, status TEXT NOT NULL, owner TEXT NOT NULL, next_action TEXT NOT NULL,
              verification TEXT, updated INTEGER NOT NULL
            );
            CREATE TABLE project_library (
              id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(name), task TEXT REFERENCES project_tasks(id),
              title TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL, source TEXT, updated INTEGER NOT NULL
            );
            INSERT INTO projects VALUES ('legacy-app', 'coord-1');
            INSERT INTO chats(id, title, cwd, project, updated) VALUES ('coord-1', 'Legacy', '/tmp', 'legacy-app', 100);
            INSERT INTO project_tasks VALUES ('11111111-1111-1111-1111-111111111111', 'legacy-app', 'Migrate DB', 'Move to PRD2', 'planned', 'Coordinator', 'Run upgrade', NULL, 200);
            INSERT INTO project_library VALUES ('22222222-2222-2222-2222-222222222222', 'legacy-app', '11111111-1111-1111-1111-111111111111', 'Old Spec', 'design', 'draft', '# Legacy Spec', NULL, 250);
            PRAGMA application_id=1347568689;
            "#,
        )
        .unwrap();
    }

    // Opening PRD1 directly fails with upgrade hint
    let err = run_cli_fail(dir.path(), dir.path(), &["status"]);
    assert!(err.contains("offline upgrade"));

    // Run offline upgrade
    let upgraded = run_cli(
        dir.path(),
        dir.path(),
        &[
            "upgrade",
            "--offline",
            "--backup",
            backup_path.to_str().unwrap(),
        ],
    );
    assert_eq!(upgraded["upgraded"], true);
    assert!(backup_path.exists());

    // Backup retains PRD1 application_id; upgraded DB is PRD2 with imported task card & library revision
    {
        let bak = Connection::open(&backup_path).unwrap();
        let bak_id: i32 = bak
            .query_row("PRAGMA application_id", [], |r| r.get(0))
            .unwrap();
        assert_eq!(bak_id, 0x5052_4431);
    }

    let tasks = run_cli(
        dir.path(),
        dir.path(),
        &["task", "list", "--project", "legacy-app"],
    );
    assert_eq!(tasks.as_array().unwrap().len(), 1);
    assert_eq!(tasks[0]["label"], "LA-1");

    let doc = run_cli(
        dir.path(),
        dir.path(),
        &["library", "show", "22222222", "--project", "legacy-app"],
    );
    assert_eq!(doc["body"], "# Legacy Spec");
    assert_eq!(doc["revision"], 1);
}

#[test]
fn concurrent_multiprocess_wal_writes_succeed_cleanly() {
    let state = TempDir::new().unwrap();
    let repo = TempDir::new().unwrap();
    fs::create_dir_all(repo.path().join(".git")).unwrap();

    run_cli(state.path(), repo.path(), &["project", "new", "wal-stress"]);

    let mut handles = Vec::new();
    for worker in 0..6 {
        let dir = state.path().to_path_buf();
        let cwd = repo.path().to_path_buf();
        handles.push(thread::spawn(move || {
            for i in 0..4 {
                let title = format!("Task w{worker}-{i}");
                let _ = run_cli(
                    &dir,
                    &cwd,
                    &[
                        "task",
                        "add",
                        "--project",
                        "wal-stress",
                        "--title",
                        &title,
                        "--outcome",
                        "Concurrent write verification",
                    ],
                );
                let idea = format!("Idea w{worker}-{i}");
                let _ = run_cli(
                    &dir,
                    &cwd,
                    &["park", "add", "--project", "wal-stress", &idea],
                );
            }
        }));
    }
    for h in handles {
        h.join().unwrap();
    }

    let tasks = run_cli(
        state.path(),
        repo.path(),
        &["task", "list", "--project", "wal-stress"],
    );
    assert_eq!(tasks.as_array().unwrap().len(), 24);

    let parked_p1 = run_cli(
        state.path(),
        repo.path(),
        &["park", "list", "--project", "wal-stress", "--page", "1"],
    );
    let parked_p2 = run_cli(
        state.path(),
        repo.path(),
        &["park", "list", "--project", "wal-stress", "--page", "2"],
    );
    assert_eq!(
        parked_p1["parked"].as_array().unwrap().len()
            + parked_p2["parked"].as_array().unwrap().len(),
        24
    );
}
