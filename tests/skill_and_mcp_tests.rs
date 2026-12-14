use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use tempfile::TempDir;

fn projects_bin() -> &'static str {
    env!("CARGO_BIN_EXE_projects")
}

struct McpClient {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl McpClient {
    fn spawn(state_dir: &Path, cwd: &Path, read_only: bool) -> Self {
        let mut cmd = Command::new(projects_bin());
        cmd.arg("--dir")
            .arg(state_dir)
            .arg("--cwd")
            .arg(cwd)
            .arg("mcp");
        if read_only {
            cmd.arg("--read-only");
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn projects mcp");
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Self {
            child,
            stdin,
            stdout,
            next_id: 1,
        }
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        writeln!(self.stdin, "{}", serde_json::to_string(&msg).unwrap()).unwrap();
        self.stdin.flush().unwrap();

        let mut line = String::new();
        let n = self.stdout.read_line(&mut line).unwrap();
        assert!(
            n > 0,
            "MCP server closed stdout unexpectedly while waiting for {method}"
        );
        let resp: Value = serde_json::from_str(&line)
            .unwrap_or_else(|e| panic!("invalid JSON-RPC response line `{line}`: {e}"));
        assert_eq!(resp["id"], id);
        resp
    }

    fn notify(&mut self, method: &str, params: Value) {
        let msg = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        writeln!(self.stdin, "{}", serde_json::to_string(&msg).unwrap()).unwrap();
        self.stdin.flush().unwrap();
    }

    fn initialize(&mut self) -> Value {
        let resp = self.request(
            "initialize",
            json!({
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "test-client", "version": "0.1.0" }
            }),
        );
        assert!(resp.get("error").is_none(), "initialize failed: {resp}");
        self.notify("notifications/initialized", json!({}));
        resp["result"].clone()
    }

    fn call_tool(&mut self, name: &str, arguments: Value) -> Value {
        let resp = self.request(
            "tools/call",
            json!({
                "name": name,
                "arguments": arguments,
            }),
        );
        assert!(
            resp.get("error").is_none(),
            "unexpected JSON-RPC protocol error calling {name}: {resp}"
        );
        resp["result"].clone()
    }

    fn call_tool_json(&mut self, name: &str, arguments: Value) -> Value {
        let res = self.call_tool(name, arguments);
        assert_ne!(
            res.get("isError").and_then(Value::as_bool),
            Some(true),
            "tool {name} returned error: {res}"
        );
        let text = res["content"][0]["text"].as_str().unwrap();
        serde_json::from_str(text).unwrap()
    }
}

impl Drop for McpClient {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn skill_show_succeeds_with_unusable_home_and_zero_side_effects() {
    let bad_home = TempDir::new().unwrap();
    let nonexistent = bad_home.path().join("does-not-exist-home");

    let output = Command::new(projects_bin())
        .arg("skill")
        .arg("show")
        .env("HOME", &nonexistent)
        .env("USERPROFILE", &nonexistent)
        .env_remove("PI_PROJECTS_DIR")
        .env_remove("PROJECTS_DIR")
        .env_remove("XDG_STATE_HOME")
        .env_remove("LOCALAPPDATA")
        .output()
        .unwrap();

    assert!(
        output.status.success(),
        "skill show failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, pi_projects::skill::GUIDE);
    assert!(
        !nonexistent.exists(),
        "skill show must not create HOME or state directories"
    );
}

#[test]
fn skill_install_is_atomic_idempotent_and_preserves_foreign_files() {
    let root = TempDir::new().unwrap();
    let skills_root = root.path().join("skills");

    // 1. Fresh install
    let first = Command::new(projects_bin())
        .args(["skill", "install", "--dir", skills_root.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(
        first.status.success(),
        "first install failed: {}",
        String::from_utf8_lossy(&first.stderr)
    );
    let stdout1 = String::from_utf8_lossy(&first.stdout);
    assert!(stdout1.contains("Installed skill:"));

    let installed = skills_root.join("projects").join("SKILL.md");
    assert_eq!(fs::read(&installed).unwrap(), pi_projects::skill::STUB);

    // 2. Idempotent repeat install
    let second = Command::new(projects_bin())
        .args(["skill", "install", "--dir", skills_root.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(second.status.success());
    assert!(String::from_utf8_lossy(&second.stdout).contains("Skill already installed:"));

    // 3. Refuses to overwrite foreign file
    let foreign_root = root.path().join("foreign-skills");
    fs::create_dir_all(foreign_root.join("projects")).unwrap();
    let foreign_file = foreign_root.join("projects").join("SKILL.md");
    fs::write(&foreign_file, "custom user skill content\n").unwrap();

    let third = Command::new(projects_bin())
        .args(["skill", "install", "--dir", foreign_root.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(!third.status.success());
    assert!(
        String::from_utf8_lossy(&third.stderr).contains("refusing to overwrite"),
        "stderr: {}",
        String::from_utf8_lossy(&third.stderr)
    );
    assert_eq!(
        fs::read_to_string(&foreign_file).unwrap(),
        "custom user skill content\n"
    );

    // 4. Default HOME installs into both .agents/skills and .claude/skills when .claude exists
    let fake_home = root.path().join("fake-home");
    fs::create_dir_all(fake_home.join(".claude")).unwrap();
    let fourth = Command::new(projects_bin())
        .args(["skill", "install"])
        .env("HOME", &fake_home)
        .env("USERPROFILE", &fake_home)
        .output()
        .unwrap();
    assert!(
        fourth.status.success(),
        "default home install failed: {}",
        String::from_utf8_lossy(&fourth.stderr)
    );
    assert_eq!(
        fs::read(
            fake_home
                .join(".agents")
                .join("skills")
                .join("projects")
                .join("SKILL.md")
        )
        .unwrap(),
        pi_projects::skill::STUB
    );
    assert_eq!(
        fs::read(
            fake_home
                .join(".claude")
                .join("skills")
                .join("projects")
                .join("SKILL.md")
        )
        .unwrap(),
        pi_projects::skill::STUB
    );
}

#[test]
fn mcp_discovery_creates_zero_state_on_disk() {
    let root = TempDir::new().unwrap();
    let state_dir = root.path().join("fresh-state-dir");
    let repo_dir = root.path().join("repo");
    fs::create_dir_all(repo_dir.join(".git")).unwrap();

    let mut client = McpClient::spawn(&state_dir, &repo_dir, false);
    let init = client.initialize();
    assert_eq!(init["serverInfo"]["name"], "projects");
    assert!(
        init["instructions"]
            .as_str()
            .unwrap()
            .contains("churnWarning")
    );

    let tools = client.request("tools/list", json!({}))["result"]["tools"]
        .as_array()
        .unwrap()
        .clone();
    let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    for expected in [
        "project_list",
        "project_overview",
        "project_digest",
        "project_profile",
        "project_delegation",
        "project_library",
        "project_task",
        "project_park",
    ] {
        assert!(
            names.contains(&expected),
            "missing tool {expected} in {names:?}"
        );
    }

    let resources = client.request("resources/list", json!({}))["result"]["resources"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(resources.len(), 1);
    assert_eq!(resources[0]["uri"], "projects://projects");

    let templates =
        client.request("resources/templates/list", json!({}))["result"]["resourceTemplates"]
            .as_array()
            .unwrap()
            .clone();
    assert_eq!(templates[0]["uriTemplate"], "projects://{slug}/current.md");

    let list_res = client.call_tool_json("project_list", json!({}));
    assert_eq!(list_res["projects"].as_array().unwrap().len(), 0);

    // State dir must STILL NOT exist on disk after discovery + read-only list!
    assert!(
        !state_dir.exists(),
        "MCP discovery must not create SQLite files or state directories"
    );
}

#[test]
fn mcp_full_read_write_loop_ceiling_clamping_and_read_only_enforcement() {
    let root = TempDir::new().unwrap();
    let state_dir = root.path().join("state");
    let plain_repo = root.path().join("plain-repo");
    fs::create_dir_all(plain_repo.join(".git")).unwrap();

    // Seed project via CLI
    let seed = Command::new(projects_bin())
        .args([
            "--dir",
            state_dir.to_str().unwrap(),
            "--cwd",
            plain_repo.to_str().unwrap(),
            "project",
            "new",
            "demo-proj",
        ])
        .output()
        .unwrap();
    assert!(seed.status.success());

    // 1. Writable MCP session
    {
        let mut client = McpClient::spawn(&state_dir, &plain_repo, false);
        client.initialize();

        let listed = client.call_tool_json("project_list", json!({}));
        assert_eq!(listed["projects"][0]["name"], "demo-proj");

        // Repo-ceiling clamping: plain git repo defaults to work-pr; requesting personal-autoland clamps!
        let prof = client.call_tool_json(
            "project_profile",
            json!({
                "project": "demo-proj",
                "autonomy": "personal-autoland"
            }),
        );
        assert_eq!(prof["autonomy"]["requested"], "personal-autoland");
        assert_eq!(prof["autonomy"]["ceiling"], "work-pr");
        assert_eq!(prof["autonomy"]["effective"], "work-pr");
        assert_eq!(prof["autonomy"]["clamped"], true);

        // Task create
        let task = client.call_tool_json(
            "project_task",
            json!({
                "project": "demo-proj",
                "title": "Build MCP bridge",
                "outcome": "Expose unified stdio MCP tools",
                "status": "in-flight",
                "nextAction": "Test read-only mode"
            }),
        );
        assert_eq!(task["label"], "DP-1");

        // Park idea
        let parked = client.call_tool_json(
            "project_park",
            json!({
                "project": "demo-proj",
                "action": "add",
                "title": "Add Streamable HTTP later",
                "note": "Keep handler transport-agnostic"
            }),
        );
        assert_eq!(parked["title"], "Add Streamable HTTP later");

        // Record 2 delegated runs + verify churnWarning on brief
        client.call_tool_json(
            "project_delegation",
            json!({
                "project": "demo-proj",
                "action": "record",
                "runId": "mcp-run-1",
                "task": "DP-1",
                "lane": "fast",
                "status": "completed"
            }),
        );
        client.call_tool_json(
            "project_delegation",
            json!({
                "project": "demo-proj",
                "action": "record",
                "runId": "mcp-run-2",
                "task": "DP-1",
                "lane": "heavy",
                "status": "failed"
            }),
        );
        let brief = client.call_tool_json(
            "project_delegation",
            json!({
                "project": "demo-proj",
                "action": "brief",
                "task": "DP-1",
                "lane": "fast"
            }),
        );
        assert_eq!(brief["autonomy"]["effective"], "work-pr");
        assert_eq!(brief["timeoutMs"], 15 * 60_000);
        assert_eq!(brief["attemptCount"], 2);
        assert!(
            brief["churnWarning"]
                .as_str()
                .unwrap()
                .contains("Churn alert")
        );

        // Save library draft
        let doc = client.call_tool_json(
            "project_library",
            json!({
                "project": "demo-proj",
                "action": "save",
                "title": "MCP Design Notes",
                "kind": "design",
                "task": "DP-1",
                "body": "# MCP\nDetails."
            }),
        );
        assert_eq!(doc["title"], "MCP Design Notes");

        // Concurrent CLI write while MCP server is alive (SQLite WAL)
        let cli_task = Command::new(projects_bin())
            .args([
                "--dir",
                state_dir.to_str().unwrap(),
                "--cwd",
                plain_repo.to_str().unwrap(),
                "--json",
                "task",
                "add",
                "--project",
                "demo-proj",
                "--title",
                "Concurrent CLI task",
                "--outcome",
                "Verify WAL coexistence",
            ])
            .output()
            .unwrap();
        assert!(cli_task.status.success());

        // Digest + read resources
        let digest = client.call_tool_json("project_digest", json!({ "project": "demo-proj" }));
        assert!(
            digest["content"]
                .as_str()
                .unwrap()
                .contains("DP-1 — Build MCP bridge")
        );
        assert!(
            digest["content"]
                .as_str()
                .unwrap()
                .contains("Concurrent CLI task")
        );

        let res_md = client.request(
            "resources/read",
            json!({ "uri": "projects://demo-proj/current.md" }),
        );
        let md_text = res_md["result"]["contents"][0]["text"].as_str().unwrap();
        assert!(md_text.contains("# Project: demo-proj"));
        assert!(md_text.contains("Add Streamable HTTP later"));
    }

    // 2. Read-only MCP session
    {
        let mut ro = McpClient::spawn(&state_dir, &plain_repo, true);
        ro.initialize();

        let tools = ro.request("tools/list", json!({}))["result"]["tools"]
            .as_array()
            .unwrap()
            .clone();
        let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert!(
            !names.contains(&"project_task"),
            "read-only must omit project_task"
        );
        assert!(
            !names.contains(&"project_park"),
            "read-only must omit project_park"
        );
        assert!(names.contains(&"project_list"));
        assert!(names.contains(&"project_overview"));

        // Handcrafted write tool calls must all be rejected with isError: true
        for (tool, args) in [
            (
                "project_task",
                json!({ "project": "demo-proj", "title": "Nope", "outcome": "Nope" }),
            ),
            (
                "project_park",
                json!({ "project": "demo-proj", "action": "add", "title": "Nope" }),
            ),
            (
                "project_delegation",
                json!({ "project": "demo-proj", "action": "record", "runId": "r-ro" }),
            ),
            (
                "project_profile",
                json!({ "project": "demo-proj", "autonomy": "research-only" }),
            ),
            (
                "project_library",
                json!({ "project": "demo-proj", "action": "save", "title": "No", "kind": "design", "body": "x" }),
            ),
        ] {
            let res = ro.call_tool(tool, args);
            assert_eq!(
                res.get("isError").and_then(Value::as_bool),
                Some(true),
                "expected read-only rejection for {tool}, got {res}"
            );
        }

        // Read tools still succeed cleanly
        let overview = ro.call_tool_json("project_overview", json!({ "project": "demo-proj" }));
        assert_eq!(overview["project"], "demo-proj");
        assert_eq!(overview["tasks"].as_array().unwrap().len(), 2);
    }
}
