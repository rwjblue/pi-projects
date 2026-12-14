use crate::model::{
    AutonomyProfile, EffectiveAutonomy, LanePreset, RepoCeiling, is_valid_lock_name,
};
use anyhow::{Result, bail};
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use std::collections::HashSet;
use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

const PI_CONTEXT_FILES: [&str; 4] = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const LOCAL_SETTING_FILES: [&str; 2] = ["AGENTS.local.md", "CLAUDE.local.md"];
const OVERRIDE_FILE: &str = "AGENTS.override.md";

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParsedCeiling {
    Profile(AutonomyProfile),
    InvalidOrConflict,
}

fn canonical_path(path: &Path) -> Option<PathBuf> {
    fs::canonicalize(path).ok()
}

fn normalize_absolute(path: &Path) -> PathBuf {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

fn home_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .and_then(|p| canonical_path(&p).or(Some(p)))
}

fn git_cli_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    #[cfg(windows)]
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    s.into_owned()
}

fn is_bare_git_directory(dir: &Path) -> Option<bool> {
    let cli_dir = git_cli_path(dir);
    let mut cmd = Command::new("git");
    for (k, _) in env::vars_os() {
        let key = k.to_string_lossy();
        if key.len() >= 4 && key[..4].eq_ignore_ascii_case("GIT_") {
            cmd.env_remove(&k);
        }
    }
    cmd.current_dir(&cli_dir);
    cmd.env("GIT_CONFIG_NOSYSTEM", "1");
    cmd.env("GIT_CONFIG_GLOBAL", "");
    cmd.arg(format!("--git-dir={cli_dir}"))
        .arg("rev-parse")
        .arg("--is-bare-repository");
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    match String::from_utf8_lossy(&output.stdout).trim() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

fn resolve_linked_git_root(root: &Path) -> Result<Option<PathBuf>, String> {
    let dot_git = root.join(".git");
    let meta = match fs::metadata(&dot_git) {
        Ok(m) => m,
        Err(_) => return Ok(None),
    };
    if !meta.is_file() {
        return Ok(None);
    }
    let content = fs::read_to_string(&dot_git)
        .map_err(|_| format!("{} could not be verified", dot_git.display()))?;
    let trimmed = content.trim();
    let rest = if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("gitdir:") {
        trimmed[7..].trim()
    } else {
        return Err(format!("{} could not be verified", dot_git.display()));
    };
    if rest.is_empty() {
        return Err(format!("{} could not be verified", dot_git.display()));
    }

    let gitdir_raw = {
        let p = Path::new(rest);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            root.join(p)
        }
    };
    let gitdir = canonical_path(&gitdir_raw)
        .ok_or_else(|| format!("{} could not be verified", dot_git.display()))?;

    let commondir_path = gitdir.join("commondir");
    let common_raw = if commondir_path.is_file() {
        let rel = fs::read_to_string(&commondir_path)
            .map_err(|_| format!("{} could not be verified", dot_git.display()))?;
        let rel = rel.trim();
        let p = Path::new(rel);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            gitdir.join(p)
        }
    } else {
        gitdir.clone()
    };
    let common = canonical_path(&common_raw)
        .ok_or_else(|| format!("{} could not be verified", dot_git.display()))?;

    let backlink_file = gitdir.join("gitdir");
    let backlink_text = fs::read_to_string(&backlink_file)
        .map_err(|_| format!("{} could not be verified", dot_git.display()))?;
    let backlink_trimmed = backlink_text.trim();
    let backlink_raw = {
        let p = Path::new(backlink_trimmed);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            gitdir.join(p)
        }
    };
    let backlink = canonical_path(&backlink_raw);
    let expected_dot_git = canonical_path(&dot_git);
    if backlink.is_none() || backlink != expected_dot_git {
        return Err(format!("{} could not be verified", dot_git.display()));
    }

    if is_bare_git_directory(&common) == Some(true) {
        return Ok(None);
    }

    if common.file_name().and_then(|n| n.to_str()) == Some(".git") {
        return Ok(common.parent().and_then(canonical_path));
    }

    Err(format!("{} could not be verified", dot_git.display()))
}

fn resolve_linked_jj_root(root: &Path) -> Result<Option<PathBuf>, String> {
    let jj_repo = root.join(".jj").join("repo");
    let meta = match fs::metadata(&jj_repo) {
        Ok(m) => m,
        Err(_) => return Ok(None),
    };
    if !meta.is_file() {
        return Ok(None);
    }
    let pointer = fs::read_to_string(&jj_repo)
        .map_err(|_| format!("{} could not be verified", jj_repo.display()))?;
    let pointer = pointer.trim();
    if pointer.is_empty() {
        return Err(format!("{} could not be verified", jj_repo.display()));
    }
    let target_raw = {
        let p = Path::new(pointer);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            root.join(".jj").join(p)
        }
    };
    let target = canonical_path(&target_raw)
        .ok_or_else(|| format!("{} could not be verified", jj_repo.display()))?;
    if !target.is_dir() {
        return Err(format!("{} could not be verified", jj_repo.display()));
    }
    let parent_jj = target
        .parent()
        .ok_or_else(|| format!("{} could not be verified", jj_repo.display()))?;
    if target.file_name().and_then(|n| n.to_str()) == Some("repo")
        && parent_jj.file_name().and_then(|n| n.to_str()) == Some(".jj")
        && parent_jj.join("working_copy").is_dir()
    {
        return Ok(parent_jj.parent().and_then(canonical_path));
    }
    Err(format!("{} could not be verified", jj_repo.display()))
}

fn primary_checkouts(root: &Path) -> Result<Vec<PathBuf>, String> {
    let mut out = Vec::new();
    if let Some(g) = resolve_linked_git_root(root)?
        && g != root
    {
        out.push(g);
    }
    if let Some(j) = resolve_linked_jj_root(root)?
        && j != root
        && !out.contains(&j)
    {
        out.push(j);
    }
    Ok(out)
}

fn blank_preserving_newlines(s: &str) -> String {
    s.chars()
        .map(|c| if c == '\n' { '\n' } else { ' ' })
        .collect()
}

fn find_closing_tag_ci(haystack: &str, tag: &str) -> Option<usize> {
    let bytes = haystack.as_bytes();
    let tag_bytes = tag.as_bytes();
    let mut i = 0;
    while i + 2 + tag_bytes.len() < bytes.len() {
        if bytes[i] == b'<'
            && bytes[i + 1] == b'/'
            && bytes[i + 2..i + 2 + tag_bytes.len()].eq_ignore_ascii_case(tag_bytes)
        {
            let mut j = i + 2 + tag_bytes.len();
            while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'>' {
                return Some(j + 1);
            }
        }
        i += 1;
    }
    None
}

/// Pass 1: Using CommonMark tokenization so Markdown code spans/blocks and
/// escaped `<` are never treated as HTML, mask real `<!-- ... -->`, `<pre>...</pre>`,
/// and `<code>...</code>` regions with spaces (preserving newlines).
fn mask_html_examples(source: &str) -> String {
    // Build a view with only real HTML regions preserved and all non-HTML/code blanked.
    let mut markup_bytes = vec![b' '; source.len()];
    for (idx, b) in source.bytes().enumerate() {
        if b == b'\n' {
            markup_bytes[idx] = b'\n';
        }
    }

    for (event, range) in Parser::new_ext(source, Options::empty()).into_offset_iter() {
        if matches!(event, Event::Html(_) | Event::InlineHtml(_)) && range.end <= source.len() {
            markup_bytes[range.start..range.end]
                .copy_from_slice(&source.as_bytes()[range.start..range.end]);
        }
    }
    let markup_source = String::from_utf8_lossy(&markup_bytes);

    let mut out = String::with_capacity(source.len());
    let mut from = 0usize;
    let mut i = 0usize;
    let bytes = markup_source.as_bytes();

    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        if markup_source[i..].starts_with("<!--") {
            let stop = source[i + 4..]
                .find("-->")
                .map(|rel| i + 4 + rel + 3)
                .unwrap_or(source.len());
            out.push_str(&source[from..i]);
            out.push_str(&blank_preserving_newlines(&source[i..stop]));
            from = stop;
            i = stop;
            continue;
        }
        // Check opening <pre ...> or <code ...>
        let mut j = i + 1;
        let is_closing = j < bytes.len() && bytes[j] == b'/';
        if is_closing {
            i += 1;
            continue;
        }
        let name_start = j;
        while j < bytes.len()
            && (bytes[j].is_ascii_alphanumeric() || matches!(bytes[j], b':' | b'-' | b'_'))
        {
            j += 1;
        }
        let tag_name = &markup_source[name_start..j];
        let valid_boundary =
            j == bytes.len() || matches!(bytes[j], b' ' | b'\t' | b'/' | b'>' | b'\n');
        // Advance to closing '>' respecting quotes
        let mut in_quote: Option<u8> = None;
        while j < bytes.len() {
            let b = bytes[j];
            if let Some(q) = in_quote {
                if b == q {
                    in_quote = None;
                }
            } else if b == b'"' || b == b'\'' {
                in_quote = Some(b);
            } else if b == b'>' {
                break;
            }
            j += 1;
        }
        let tag_end = if j < bytes.len() && bytes[j] == b'>' {
            j + 1
        } else {
            j
        };
        let self_closing = tag_end >= 2 && bytes[tag_end - 2] == b'/';
        if valid_boundary
            && !self_closing
            && (tag_name.eq_ignore_ascii_case("pre") || tag_name.eq_ignore_ascii_case("code"))
        {
            let tag_lower = tag_name.to_ascii_lowercase();
            let stop = find_closing_tag_ci(&source[tag_end..], &tag_lower)
                .map(|rel| tag_end + rel)
                .unwrap_or(source.len());
            out.push_str(&source[from..i]);
            out.push_str(&blank_preserving_newlines(&source[i..stop]));
            from = stop;
            i = stop;
            continue;
        }
        i = tag_end.max(i + 1);
    }

    out.push_str(&source[from..]);
    out
}

fn parse_policy_line(line: &str) -> Option<Result<AutonomyProfile, ()>> {
    let trimmed = line.trim();
    let lower = trimmed.to_ascii_lowercase();
    let prefix_len = if lower.starts_with("pi-autonomy-ceiling") {
        "pi-autonomy-ceiling".len()
    } else if lower.starts_with("autonomy-ceiling") {
        "autonomy-ceiling".len()
    } else {
        return None;
    };
    let rest = trimmed[prefix_len..].trim_start();
    let after_colon = rest.strip_prefix(':')?;
    let val = after_colon.trim();
    if val.is_empty() {
        return Some(Err(()));
    }
    match val.parse::<AutonomyProfile>() {
        Ok(p) => Some(Ok(p)),
        Err(_) => Some(Err(())),
    }
}

/// Parses unindented top-level Markdown prose for `pi-autonomy-ceiling:` or
/// `autonomy-ceiling:` declarations while ignoring code blocks, inline code,
/// quotes, lists, emphasis continuations, HTML comments, `<pre>`/`<code>`, and
/// link reference definitions.
fn parse_ceiling_from_markdown(raw: &str) -> Option<ParsedCeiling> {
    let normalized = raw
        .strip_prefix('\u{FEFF}')
        .unwrap_or(raw)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let text = mask_html_examples(&normalized);

    let parser = Parser::new_ext(&text, Options::empty());
    let mut block_depth: usize = 0;
    let mut inline_depth: usize = 0;
    let mut in_top_paragraph = false;

    let mut para_lines: Vec<String> = Vec::new();
    let mut cur_line = String::new();
    let mut found: Option<AutonomyProfile> = None;

    let mut process_paragraph = |lines: &mut Vec<String>| -> Option<ParsedCeiling> {
        for l in lines.drain(..) {
            if let Some(res) = parse_policy_line(&l) {
                match res {
                    Ok(profile) => match found {
                        None => found = Some(profile),
                        Some(prev) if prev != profile => {
                            return Some(ParsedCeiling::InvalidOrConflict);
                        }
                        Some(_) => {}
                    },
                    Err(()) => return Some(ParsedCeiling::InvalidOrConflict),
                }
            }
        }
        None
    };

    for event in parser {
        match event {
            Event::Start(tag) => match tag {
                Tag::Paragraph => {
                    if block_depth == 0 {
                        in_top_paragraph = true;
                        cur_line.clear();
                        para_lines.clear();
                    }
                }
                Tag::BlockQuote(_)
                | Tag::CodeBlock(_)
                | Tag::List(_)
                | Tag::Item
                | Tag::Heading { .. }
                | Tag::HtmlBlock
                | Tag::Table(_)
                | Tag::FootnoteDefinition(_)
                | Tag::MetadataBlock(_) => {
                    block_depth += 1;
                }
                Tag::Emphasis
                | Tag::Strong
                | Tag::Strikethrough
                | Tag::Link { .. }
                | Tag::Image { .. }
                | Tag::Superscript
                | Tag::Subscript => {
                    inline_depth += 1;
                }
                _ => {}
            },
            Event::End(tag_end) => match tag_end {
                TagEnd::Paragraph => {
                    if in_top_paragraph {
                        if !cur_line.is_empty() {
                            para_lines.push(std::mem::take(&mut cur_line));
                        }
                        if let Some(err) = process_paragraph(&mut para_lines) {
                            return Some(err);
                        }
                        in_top_paragraph = false;
                    }
                }
                TagEnd::BlockQuote(_)
                | TagEnd::CodeBlock
                | TagEnd::List(_)
                | TagEnd::Item
                | TagEnd::Heading(_)
                | TagEnd::HtmlBlock
                | TagEnd::Table
                | TagEnd::FootnoteDefinition
                | TagEnd::MetadataBlock(_) => {
                    block_depth = block_depth.saturating_sub(1);
                }
                TagEnd::Emphasis
                | TagEnd::Strong
                | TagEnd::Strikethrough
                | TagEnd::Link
                | TagEnd::Image
                | TagEnd::Superscript
                | TagEnd::Subscript => {
                    inline_depth = inline_depth.saturating_sub(1);
                }
                _ => {}
            },
            Event::Text(t) => {
                if in_top_paragraph && inline_depth == 0 {
                    let mut parts = t.split('\n');
                    if let Some(first) = parts.next() {
                        cur_line.push_str(first);
                    }
                    for part in parts {
                        para_lines.push(std::mem::take(&mut cur_line));
                        cur_line.push_str(part);
                    }
                } else if in_top_paragraph {
                    let newlines = t.matches('\n').count();
                    if newlines > 0 {
                        para_lines.push(std::mem::take(&mut cur_line));
                        for _ in 1..newlines {
                            para_lines.push(String::new());
                        }
                    } else if !cur_line.is_empty() {
                        cur_line.push_str(" <markup>");
                    }
                }
            }
            Event::Code(c) => {
                if in_top_paragraph {
                    let newlines = c.matches('\n').count();
                    if newlines > 0 {
                        if !cur_line.is_empty() {
                            cur_line.push_str(" `code`");
                        }
                        para_lines.push(std::mem::take(&mut cur_line));
                        for _ in 1..newlines {
                            para_lines.push(String::new());
                        }
                    } else if !cur_line.is_empty() {
                        cur_line.push_str(" `code`");
                    }
                }
            }
            Event::InlineHtml(h) => {
                if in_top_paragraph {
                    let newlines = h.matches('\n').count();
                    if newlines > 0 {
                        if !cur_line.is_empty() {
                            cur_line.push_str(" <html>");
                        }
                        para_lines.push(std::mem::take(&mut cur_line));
                        for _ in 1..newlines {
                            para_lines.push(String::new());
                        }
                    } else if !cur_line.is_empty() {
                        cur_line.push_str(" <html>");
                    }
                }
            }
            Event::SoftBreak | Event::HardBreak if in_top_paragraph => {
                para_lines.push(std::mem::take(&mut cur_line));
            }
            _ => {}
        }
    }

    found.map(ParsedCeiling::Profile)
}

fn policy(candidates: &[PathBuf], first_existing: bool) -> Result<Option<RepoCeiling>, String> {
    for candidate in candidates {
        let meta = match fs::metadata(candidate) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                return Err(format!("{} could not be read", candidate.display()));
            }
        };
        if !meta.is_file() {
            continue;
        }
        let canon = canonical_path(candidate).unwrap_or_else(|| candidate.clone());
        let text = fs::read_to_string(candidate)
            .map_err(|_| format!("{} could not be read", canon.display()))?;
        match parse_ceiling_from_markdown(&text) {
            Some(ParsedCeiling::Profile(ceiling)) => {
                return Ok(Some(RepoCeiling {
                    ceiling,
                    source: canon.display().to_string(),
                }));
            }
            Some(ParsedCeiling::InvalidOrConflict) => {
                return Ok(Some(RepoCeiling {
                    ceiling: AutonomyProfile::ResearchOnly,
                    source: format!(
                        "{} (invalid or conflicting autonomy ceiling)",
                        canon.display()
                    ),
                }));
            }
            None => {
                if first_existing {
                    return Ok(None);
                }
            }
        }
    }
    Ok(None)
}

fn pi_context_policy(dir: &Path) -> Result<Option<RepoCeiling>, String> {
    let files: Vec<PathBuf> = PI_CONTEXT_FILES.iter().map(|n| dir.join(n)).collect();
    policy(&files, true)
}

fn local_setting_policy(dirs: &[&Path]) -> Result<Option<RepoCeiling>, String> {
    let mut files = Vec::new();
    for d in dirs {
        for n in LOCAL_SETTING_FILES {
            files.push(d.join(n));
        }
    }
    policy(&files, false)
}

fn override_policy(dir: &Path) -> Result<Option<RepoCeiling>, String> {
    policy(&[dir.join(OVERRIDE_FILE)], false)
}

fn restrict(ceiling: RepoCeiling, other: Option<RepoCeiling>) -> RepoCeiling {
    match other {
        Some(o) if o.ceiling.rank() < ceiling.ceiling.rank() => o,
        _ => ceiling,
    }
}

fn default_ceiling() -> RepoCeiling {
    RepoCeiling {
        ceiling: AutonomyProfile::WorkPr,
        source: "safe default".to_string(),
    }
}

fn directory_cap(
    mut ceiling: RepoCeiling,
    dir: &Path,
    ordinary: bool,
) -> Result<RepoCeiling, String> {
    if ordinary {
        let local = local_setting_policy(&[dir])?;
        let next = if local.is_some() {
            local
        } else {
            pi_context_policy(dir)?
        };
        ceiling = restrict(ceiling, next);
    }
    ceiling = restrict(ceiling, override_policy(dir)?);
    Ok(ceiling)
}

fn resolve_repo_ceiling_inner(cwd: &Path) -> Result<RepoCeiling, String> {
    let home = home_dir();
    let normalized = normalize_absolute(cwd);
    let mut dir = canonical_path(&normalized)
        .ok_or_else(|| "checkout or its repository policy could not be verified".to_string())?;
    if !dir.is_dir() {
        return Err("checkout or its repository policy could not be verified".to_string());
    }

    let mut directories: Vec<PathBuf> = Vec::new();
    let is_repo_root = loop {
        directories.push(dir.clone());
        let has_git = fs::symlink_metadata(dir.join(".git")).is_ok();
        let has_jj = fs::symlink_metadata(dir.join(".jj")).is_ok();
        let at_root = has_git || has_jj;
        let parent = dir.parent().map(Path::to_path_buf);
        if at_root
            || home.as_deref() == Some(dir.as_path())
            || parent.as_deref() == Some(dir.as_path())
            || parent.is_none()
        {
            break at_root;
        }
        dir = parent.unwrap();
    };

    let primary = primary_checkouts(&dir)?;
    let mut local_dirs: Vec<&Path> = vec![dir.as_path()];
    for p in &primary {
        local_dirs.push(p.as_path());
    }

    let mut ceiling = if is_repo_root {
        if let Some(p) = local_setting_policy(&local_dirs)? {
            p
        } else if let Some(p) = pi_context_policy(&dir)? {
            p
        } else {
            default_ceiling()
        }
    } else {
        default_ceiling()
    };

    for path in &directories {
        ceiling = directory_cap(ceiling, path, path != &dir || !is_repo_root)?;
    }

    for root in &primary {
        let inherited = if let Some(p) = local_setting_policy(&[root.as_path()])? {
            p
        } else if let Some(p) = pi_context_policy(root)? {
            p
        } else {
            default_ceiling()
        };
        ceiling = directory_cap(restrict(ceiling, Some(inherited)), root, false)?;
        for path in directories.iter().take(directories.len().saturating_sub(1)) {
            if let Ok(rel) = path.strip_prefix(&dir) {
                ceiling = directory_cap(ceiling, &root.join(rel), true)?;
            }
        }
    }

    Ok(ceiling)
}

/// Apply primary-checkout local overrides before tracked root policy, and never exceed its ceiling.
pub fn resolve_repo_ceiling(cwd: &Path) -> RepoCeiling {
    resolve_repo_ceiling_inner(cwd).unwrap_or_else(|_| RepoCeiling {
        ceiling: AutonomyProfile::ResearchOnly,
        source: "checkout or its repository policy could not be verified".to_string(),
    })
}

pub fn resolve_effective_autonomy(
    requested: AutonomyProfile,
    cwd: &Path,
    additional_cwds: &[&Path],
) -> EffectiveAutonomy {
    let mut seen = HashSet::new();
    let mut cap = resolve_repo_ceiling(cwd);
    seen.insert(canonical_path(cwd).unwrap_or_else(|| normalize_absolute(cwd)));

    for other in additional_cwds {
        let key = canonical_path(other).unwrap_or_else(|| normalize_absolute(other));
        if seen.insert(key) {
            let check = resolve_repo_ceiling(other);
            if check.ceiling.rank() < cap.ceiling.rank() {
                cap = check;
            }
        }
    }

    let clamped = requested.rank() > cap.ceiling.rank();
    let effective = if clamped { cap.ceiling } else { requested };
    EffectiveAutonomy {
        requested,
        ceiling: cap.ceiling,
        effective,
        clamped,
        source: cap.source,
    }
}

pub fn worker_authority_preamble(
    project: &str,
    profile: AutonomyProfile,
    lane: LanePreset,
    repo_cwd: Option<&str>,
    lock_name: Option<&str>,
) -> Result<String> {
    if let Some(lock) = lock_name
        && !is_valid_lock_name(lock)
    {
        bail!(
            "Use a lock name that starts with a letter or digit and contains only letters, digits, dots, underscores, colons, or dashes."
        );
    }

    let timeout_minutes = lane.timeout_ms() / 60_000;
    let lock_line = match lock_name {
        Some(lock) => format!(
            "- Serialize shared build/test/deploy steps with `with-lock {lock} <cmd>` (or the host's equivalent mutex) to prevent overlapping heavy runs."
        ),
        None => "- Serialize overlapping heavy build/test/deploy steps if multiple workers share a checkout or toolchain cache.".to_string(),
    };

    let authority_rule = match profile {
        AutonomyProfile::ResearchOnly => {
            "Research and inspect only. Do NOT modify files, create commits, push branches, or open/merge PRs."
        }
        AutonomyProfile::WorkPr => {
            "Work in an isolated jj workspace or Git worktree from the target repo's configured default remote and branch. Verify cleanly, commit, push, and open a **draft** PR targeting the repo's configured default branch. NEVER merge or land the PR. Get human approval before opening an external upstream PR."
        }
        AutonomyProfile::PersonalAutoland => {
            "Work in an isolated jj workspace or Git worktree from the target repo's configured default remote and branch. Commit, push, open a PR targeting that branch, and squash-merge only after green CI and a clean exact-head review — never on external upstream repos."
        }
        AutonomyProfile::PersonalDirect => {
            "Work in an isolated checkout or workspace; run the target repo's required verification checks before pushing directly to trunk, and never force-push or publish a release without explicit human approval."
        }
    };

    let mut lines = vec![
        format!("Project worker authority ({project}):"),
        format!(
            "- Effective autonomy profile: `{}` (lane: `{}`, recommended {timeout_minutes}m timeout).",
            profile.as_str(),
            lane.as_str()
        ),
        format!("- Authority: {authority_rule}"),
        lock_line,
        "- Respect the target repo's `AGENTS.md` (commit style, verification commands, branch/remote, and PR base ref).".to_string(),
        "- Human-gated (NEVER do without explicit approval): release tags, npm/crates/GitHub releases, Fastmail sending, or external upstream PRs.".to_string(),
        "- If 1Password SSH signing fails or times out while unattended, stop retrying signing/pushing immediately (do not loop) and report `signing-required` with the exact uncommitted/unpushed state.".to_string(),
    ];

    if profile != AutonomyProfile::ResearchOnly {
        lines.push("- Anti-churn: Official checks only, push early — run the repo's documented verification commands once, then push and let CI judge. Do not invent bespoke verification harnesses or run recursive local self-review loops.".to_string());
        lines.push("- Review cap: fix genuine P1/P2 findings for at most 2 push-and-review fix rounds; stop and report remaining findings instead of looping.".to_string());
        lines.push("- Scope tripwire: stay strictly within the assigned task; report unrelated issues or follow-up ideas back to the coordinator rather than expanding scope.".to_string());
    }

    if let Some(cwd) = repo_cwd {
        lines.push(format!("- Target checkout: `{cwd}`."));
    }

    Ok(lines.join("\n"))
}
