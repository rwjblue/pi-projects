use pi_projects::autonomy::{
    resolve_effective_autonomy, resolve_repo_ceiling, worker_authority_preamble,
};
use pi_projects::model::{AutonomyProfile, LanePreset};
use std::fs;
use std::process::Command;
use tempfile::TempDir;

#[test]
fn repo_autonomy_ceiling_defaults_and_overrides() {
    let root = TempDir::new().unwrap();

    // Plain git repo without AGENTS.md -> safe default work-pr
    let plain = root.path().join("plain");
    fs::create_dir_all(plain.join(".git")).unwrap();
    let plain_res = resolve_effective_autonomy(AutonomyProfile::PersonalAutoland, &plain, &[]);
    assert_eq!(plain_res.ceiling, AutonomyProfile::WorkPr);
    assert_eq!(plain_res.effective, AutonomyProfile::WorkPr);
    assert!(plain_res.clamped);

    let personal = root.path().join("personal");
    fs::create_dir_all(personal.join(".jj").join("repo")).unwrap();
    let instructions = personal.join("AGENTS.md");
    fs::write(&instructions, "# Personal\ncommit-message-default: auto\n").unwrap();
    let c = resolve_repo_ceiling(&personal);
    assert_eq!(c.ceiling, AutonomyProfile::WorkPr);
    assert_eq!(c.source, "safe default");

    fs::write(
        personal.join("AGENTS.override.md"),
        "pi-autonomy-ceiling: personal-direct\n",
    )
    .unwrap();
    assert_eq!(
        resolve_repo_ceiling(&personal).ceiling,
        AutonomyProfile::WorkPr,
        "an additional cap cannot raise the default"
    );

    fs::write(
        &instructions,
        "# Personal\npi-autonomy-ceiling: personal-autoland\ncommit-message-default: auto\n",
    )
    .unwrap();
    let pers_res = resolve_effective_autonomy(AutonomyProfile::PersonalAutoland, &personal, &[]);
    assert_eq!(pers_res.ceiling, AutonomyProfile::PersonalAutoland);
    assert_eq!(pers_res.effective, AutonomyProfile::PersonalAutoland);
    assert!(!pers_res.clamped);

    // AGENTS.local.md explicit ceiling overrides AGENTS.md downward to work-pr
    fs::write(
        personal.join("AGENTS.local.md"),
        "pi-autonomy-ceiling: work-pr\n",
    )
    .unwrap();
    let nested = personal.join("packages").join("sub");
    fs::create_dir_all(&nested).unwrap();
    let clamped_res = resolve_effective_autonomy(AutonomyProfile::PersonalAutoland, &nested, &[]);
    assert_eq!(clamped_res.ceiling, AutonomyProfile::WorkPr);
    assert_eq!(clamped_res.effective, AutonomyProfile::WorkPr);
    assert!(clamped_res.clamped);
    assert!(clamped_res.source.ends_with("AGENTS.local.md"));

    fs::write(
        nested.join("AGENTS.md"),
        "pi-autonomy-ceiling: personal-direct\n",
    )
    .unwrap();
    assert_eq!(
        resolve_repo_ceiling(&nested).ceiling,
        AutonomyProfile::WorkPr
    );
    fs::write(
        nested.join("AGENTS.md"),
        "pi-autonomy-ceiling: research-only\n",
    )
    .unwrap();
    assert_eq!(
        resolve_repo_ceiling(&nested).ceiling,
        AutonomyProfile::ResearchOnly
    );

    // Invalid ceilings fail closed to research-only
    for value in ["research-only # regulated repo", "", "unknown-profile"] {
        fs::write(
            plain.join("AGENTS.local.md"),
            format!("pi-autonomy-ceiling: {value}\n"),
        )
        .unwrap();
        assert_eq!(
            resolve_repo_ceiling(&plain).ceiling,
            AutonomyProfile::ResearchOnly,
            "failed for value: {value:?}"
        );
    }
}

#[test]
fn markdown_examples_ignored_and_conflicts_rejected() {
    let root = TempDir::new().unwrap();
    fs::create_dir_all(root.path().join(".git")).unwrap();
    let instructions = root.path().join("AGENTS.md");
    let example = [
        "<!--",
        "pi-autonomy-ceiling: personal-direct",
        "-->",
        "```yaml",
        "pi-autonomy-ceiling: personal-direct",
        "````",
        "  ~~~~",
        "~~~",
        "autonomy-ceiling: personal-direct",
        "  ~~~~",
        "    pi-autonomy-ceiling: personal-direct",
        "\tpi-autonomy-ceiling: personal-direct",
        "> pi-autonomy-ceiling: personal-direct",
        r#"<PRE class="example">"#,
        "pi-autonomy-ceiling: personal-direct",
        "</pre>",
        "<code>",
        "pi-autonomy-ceiling: personal-direct",
        "</code>",
        r#"<div title="format"><pre class="example">"#,
        "pi-autonomy-ceiling: personal-direct",
        "</pre></div>",
        "Example <!--",
        "pi-autonomy-ceiling: personal-direct",
        "-->",
        "",
    ]
    .join("\r\n");

    fs::write(&instructions, &example).unwrap();
    let c = resolve_repo_ceiling(root.path());
    assert_eq!(c.ceiling, AutonomyProfile::WorkPr);
    assert_eq!(c.source, "safe default");

    fs::write(
        &instructions,
        format!("{example}pi-autonomy-ceiling: personal-autoland\r\n"),
    )
    .unwrap();
    assert_eq!(
        resolve_repo_ceiling(root.path()).ceiling,
        AutonomyProfile::PersonalAutoland
    );

    fs::write(
        &instructions,
        format!(
            "{example}pi-autonomy-ceiling: personal-direct\r\nautonomy-ceiling: research-only\r\n"
        ),
    )
    .unwrap();
    let conflict = resolve_repo_ceiling(root.path());
    assert_eq!(conflict.ceiling, AutonomyProfile::ResearchOnly);
    assert!(conflict.source.contains("conflicting"));
}

#[test]
fn inline_code_and_html_comment_edge_cases() {
    let root = TempDir::new().unwrap();
    fs::create_dir_all(root.path().join(".git")).unwrap();
    let instructions = root.path().join("AGENTS.md");

    // Standalone inline code doesn't hide next declaration
    fs::write(
        &instructions,
        "```inline code```\npi-autonomy-ceiling: research-only\n",
    )
    .unwrap();
    assert_eq!(
        resolve_repo_ceiling(root.path()).ceiling,
        AutonomyProfile::ResearchOnly
    );

    // Inline code doesn't open HTML block
    for example in [
        "Use `<pre>` for formatted output.",
        r#"<span title="<pre>">Example</span>"#,
        r"Use \<pre> as literal text.",
    ] {
        fs::write(
            &instructions,
            format!("{example}\npi-autonomy-ceiling: research-only\n"),
        )
        .unwrap();
        assert_eq!(
            resolve_repo_ceiling(root.path()).ceiling,
            AutonomyProfile::ResearchOnly,
            "{example}"
        );
    }

    // Multiline inline code span doesn't declare autonomy
    fs::write(
        &instructions,
        "Example `line one\npi-autonomy-ceiling: personal-direct\nline three`\n",
    )
    .unwrap();
    assert_eq!(
        resolve_repo_ceiling(root.path()).ceiling,
        AutonomyProfile::WorkPr
    );

    // Adjacent multiline HTML comments
    fs::write(
        &instructions,
        "<!--\nEnd of one comment --> <!--\npi-autonomy-ceiling: personal-direct\n-->\n",
    )
    .unwrap();
    assert_eq!(
        resolve_repo_ceiling(root.path()).ceiling,
        AutonomyProfile::WorkPr
    );

    // Lazy continuations, emphasis, trailing inline markup
    for (name, content, expected) in [
        (
            "lazy quote",
            "> Example only\npi-autonomy-ceiling: personal-direct\n",
            AutonomyProfile::WorkPr,
        ),
        (
            "lazy list",
            "- Example only\npi-autonomy-ceiling: personal-direct\n",
            AutonomyProfile::WorkPr,
        ),
        (
            "trailing inline markup",
            "pi-autonomy-ceiling: personal-direct `example`\n",
            AutonomyProfile::ResearchOnly,
        ),
        (
            "emphasis continuation",
            "*Example\npi-autonomy-ceiling: personal-direct\nonly*\n",
            AutonomyProfile::WorkPr,
        ),
        (
            "UTF-8 BOM",
            "\u{FEFF}pi-autonomy-ceiling: research-only\r\n",
            AutonomyProfile::ResearchOnly,
        ),
    ] {
        fs::write(&instructions, content).unwrap();
        assert_eq!(
            resolve_repo_ceiling(root.path()).ceiling,
            expected,
            "{name}"
        );
    }

    // Duplicate Markdown reference definitions
    let refs = [
        "[Docs]: /first",
        r#"[docs]: /second "example title"#,
        "pi-autonomy-ceiling: personal-direct",
        r#"ends here""#,
        "",
        "> [docs]: /quoted",
        "> pi-autonomy-ceiling: personal-direct",
        "",
        "pi-autonomy-ceiling: work-pr",
        "",
        "[docs]: /last",
    ]
    .join("\n");
    fs::write(&instructions, refs).unwrap();
    let res = resolve_repo_ceiling(root.path());
    assert_eq!(res.ceiling, AutonomyProfile::WorkPr);
    assert!(res.source.ends_with("AGENTS.md"));
}

#[test]
fn linked_git_worktree_and_jj_workspace_respect_primary_policy() {
    for vcs in ["git", "jj"] {
        let dir = TempDir::new().unwrap();
        let primary = dir.path().join("primary");
        let linked = dir.path().join("linked");
        fs::create_dir_all(&linked).unwrap();

        let pointer = if vcs == "git" {
            let gitdir = primary.join(".git").join("worktrees").join("linked");
            fs::create_dir_all(&gitdir).unwrap();
            let ptr = gitdir.join("gitdir");
            fs::write(
                linked.join(".git"),
                format!("gitdir: {}\n", gitdir.display()),
            )
            .unwrap();
            fs::write(&ptr, format!("{}\n", linked.join(".git").display())).unwrap();
            fs::write(gitdir.join("commondir"), "../..\n").unwrap();
            ptr
        } else {
            fs::create_dir_all(primary.join(".jj").join("repo")).unwrap();
            fs::create_dir_all(primary.join(".jj").join("working_copy")).unwrap();
            fs::create_dir_all(linked.join(".jj")).unwrap();
            let ptr = linked.join(".jj").join("repo");
            fs::write(&ptr, "../../primary/.jj/repo").unwrap();
            ptr
        };

        fs::write(
            primary.join("AGENTS.md"),
            "pi-autonomy-ceiling: personal-direct\n",
        )
        .unwrap();
        fs::write(
            linked.join("AGENTS.md"),
            "pi-autonomy-ceiling: personal-direct\n",
        )
        .unwrap();
        assert_eq!(
            resolve_repo_ceiling(&linked).ceiling,
            AutonomyProfile::PersonalDirect
        );

        fs::write(
            primary.join("AGENTS.local.md"),
            "pi-autonomy-ceiling: research-only\n",
        )
        .unwrap();
        assert_eq!(
            resolve_repo_ceiling(&linked).ceiling,
            AutonomyProfile::ResearchOnly
        );

        // Linked override cannot raise primary ceiling
        fs::write(
            linked.join("CLAUDE.local.md"),
            "pi-autonomy-ceiling: personal-direct\n",
        )
        .unwrap();
        assert_eq!(
            resolve_repo_ceiling(&linked).ceiling,
            AutonomyProfile::ResearchOnly
        );

        // Broken pointer fails closed to research-only
        fs::write(&pointer, "missing").unwrap();
        let failed = resolve_repo_ceiling(&linked);
        assert_eq!(failed.ceiling, AutonomyProfile::ResearchOnly);
        assert!(failed.source.contains("could not be verified"));
    }
}

#[test]
fn verified_bare_git_worktree_uses_checkout_policy() {
    let dir = TempDir::new().unwrap();
    let bare = dir.path().join(".git");
    let linked = dir.path().join("linked checkout");

    let run_git = |args: &[&str], stdin_data: Option<&str>| -> String {
        let mut cmd = Command::new("git");
        cmd.current_dir(dir.path());
        for (k, _) in std::env::vars_os() {
            let key = k.to_string_lossy();
            if key.len() >= 4 && key[..4].eq_ignore_ascii_case("GIT_") {
                cmd.env_remove(&k);
            }
        }
        cmd.env("GIT_CONFIG_NOSYSTEM", "1");
        cmd.env("GIT_CONFIG_GLOBAL", "");
        cmd.args(args);
        if stdin_data.is_some() {
            cmd.stdin(std::process::Stdio::piped());
        }
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::piped());
        let mut child = cmd.spawn().unwrap();
        if let Some(data) = stdin_data {
            use std::io::Write;
            child
                .stdin
                .as_mut()
                .unwrap()
                .write_all(data.as_bytes())
                .unwrap();
        }
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    };

    let bare_arg = format!("--git-dir={}", bare.display());
    run_git(
        &[
            "init",
            "-q",
            "--bare",
            "--initial-branch=main",
            bare.to_str().unwrap(),
        ],
        None,
    );
    let tree = run_git(&[&bare_arg, "mktree"], Some(""));
    let commit = run_git(
        &[
            &bare_arg,
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgSign=false",
            "commit-tree",
            &tree,
            "-m",
            "Fixture",
        ],
        None,
    );
    run_git(&[&bare_arg, "update-ref", "refs/heads/main", &commit], None);
    run_git(
        &[
            &bare_arg,
            "worktree",
            "add",
            "-q",
            linked.to_str().unwrap(),
            "main",
        ],
        None,
    );

    fs::write(
        dir.path().join("AGENTS.local.md"),
        "pi-autonomy-ceiling: research-only\n",
    )
    .unwrap();
    fs::write(
        linked.join("AGENTS.md"),
        "pi-autonomy-ceiling: personal-autoland\n",
    )
    .unwrap();
    assert_eq!(
        resolve_repo_ceiling(&linked).ceiling,
        AutonomyProfile::PersonalAutoland,
        "a bare store's parent is not a primary checkout"
    );

    // Flipping core.bare=false treats parent as normal primary checkout
    run_git(&[&bare_arg, "config", "core.bare", "false"], None);
    assert_eq!(
        resolve_repo_ceiling(&linked).ceiling,
        AutonomyProfile::ResearchOnly
    );
}

#[test]
fn worker_authority_preamble_and_lane_timeouts() {
    assert_eq!(LanePreset::Fast.timeout_ms(), 15 * 60_000);
    assert_eq!(LanePreset::Heavy.timeout_ms(), 45 * 60_000);

    let work = worker_authority_preamble(
        "work-app",
        AutonomyProfile::WorkPr,
        LanePreset::Fast,
        Some("/tmp/work-app"),
        Some("repo-check:work-app"),
    )
    .unwrap();
    assert!(work.contains("NEVER merge or land the PR"));
    assert!(work.contains("draft"));
    assert!(work.contains("15m timeout"));
    assert!(work.contains("with-lock repo-check:work-app"));
    assert!(work.contains("Official checks only, push early"));
    assert!(work.contains("at most 2 push-and-review fix rounds"));
    assert!(work.contains("Scope tripwire"));

    let heavy = worker_authority_preamble(
        "ft891-dsp",
        AutonomyProfile::PersonalAutoland,
        LanePreset::Heavy,
        None,
        Some("ghidra"),
    )
    .unwrap();
    assert!(heavy.contains("45m timeout"));
    assert!(heavy.contains("squash-merge"));
    assert!(heavy.contains("with-lock ghidra"));

    let research = worker_authority_preamble(
        "research-app",
        AutonomyProfile::ResearchOnly,
        LanePreset::Fast,
        None,
        None,
    )
    .unwrap();
    assert!(!research.contains("push-and-review fix rounds"));

    for bad in ["release build", "--help", "one;two", "line\nbreak"] {
        assert!(
            worker_authority_preamble(
                "release",
                AutonomyProfile::WorkPr,
                LanePreset::Fast,
                None,
                Some(bad)
            )
            .is_err()
        );
    }
}
