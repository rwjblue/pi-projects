use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::str::FromStr;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AutonomyProfile {
    ResearchOnly,
    WorkPr,
    PersonalAutoland,
    PersonalDirect,
}

impl AutonomyProfile {
    pub const ALL: [Self; 4] = [
        Self::ResearchOnly,
        Self::WorkPr,
        Self::PersonalAutoland,
        Self::PersonalDirect,
    ];

    pub fn rank(self) -> u8 {
        match self {
            Self::ResearchOnly => 0,
            Self::WorkPr => 1,
            Self::PersonalAutoland => 2,
            Self::PersonalDirect => 3,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ResearchOnly => "research-only",
            Self::WorkPr => "work-pr",
            Self::PersonalAutoland => "personal-autoland",
            Self::PersonalDirect => "personal-direct",
        }
    }
}

impl fmt::Display for AutonomyProfile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for AutonomyProfile {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "research-only" => Ok(Self::ResearchOnly),
            "work-pr" => Ok(Self::WorkPr),
            "personal-autoland" => Ok(Self::PersonalAutoland),
            "personal-direct" => Ok(Self::PersonalDirect),
            _ => bail!(
                "Choose an autonomy profile: research-only, work-pr, personal-autoland, or personal-direct."
            ),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LanePreset {
    Fast,
    Heavy,
}

impl LanePreset {
    pub const FAST_TIMEOUT_MS: u64 = 15 * 60_000;
    pub const HEAVY_TIMEOUT_MS: u64 = 45 * 60_000;

    pub fn timeout_ms(self) -> u64 {
        match self {
            Self::Fast => Self::FAST_TIMEOUT_MS,
            Self::Heavy => Self::HEAVY_TIMEOUT_MS,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fast => "fast",
            Self::Heavy => "heavy",
        }
    }
}

impl fmt::Display for LanePreset {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for LanePreset {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "fast" => Ok(Self::Fast),
            "heavy" => Ok(Self::Heavy),
            _ => bail!("Invalid run lane: choose fast or heavy."),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RunState {
    Running,
    Waiting,
    Blocked,
    Completed,
    Failed,
    Stopped,
}

impl RunState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Waiting => "waiting",
            Self::Blocked => "blocked",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
        }
    }

    pub fn is_active(self) -> bool {
        matches!(self, Self::Running | Self::Waiting | Self::Blocked)
    }
}

impl fmt::Display for RunState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for RunState {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "running" => Ok(Self::Running),
            "waiting" => Ok(Self::Waiting),
            "blocked" => Ok(Self::Blocked),
            "completed" => Ok(Self::Completed),
            "failed" => Ok(Self::Failed),
            "stopped" => Ok(Self::Stopped),
            _ => bail!("Invalid run state."),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ParkedState {
    Open,
    Promoted,
    Dismissed,
}

impl ParkedState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Promoted => "promoted",
            Self::Dismissed => "dismissed",
        }
    }
}

impl fmt::Display for ParkedState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ParkedState {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "open" => Ok(Self::Open),
            "promoted" => Ok(Self::Promoted),
            "dismissed" => Ok(Self::Dismissed),
            _ => bail!("Invalid parked idea state."),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TaskStatus {
    Planned,
    InFlight,
    Blocked,
    Done,
}

impl TaskStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Planned => "planned",
            Self::InFlight => "in-flight",
            Self::Blocked => "blocked",
            Self::Done => "done",
        }
    }
}

impl fmt::Display for TaskStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for TaskStatus {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "planned" => Ok(Self::Planned),
            "in-flight" => Ok(Self::InFlight),
            "blocked" => Ok(Self::Blocked),
            "done" => Ok(Self::Done),
            _ => bail!("Invalid task status."),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EntryKind {
    Summary,
    Position,
    Design,
    Report,
}

impl EntryKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Summary => "summary",
            Self::Position => "position",
            Self::Design => "design",
            Self::Report => "report",
        }
    }
}

impl fmt::Display for EntryKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for EntryKind {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "summary" => Ok(Self::Summary),
            "position" => Ok(Self::Position),
            "design" => Ok(Self::Design),
            "report" => Ok(Self::Report),
            _ => bail!("Choose a summary, position, design, or report."),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EntryStatus {
    Draft,
    Accepted,
    Superseded,
    Published,
}

impl EntryStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Accepted => "accepted",
            Self::Superseded => "superseded",
            Self::Published => "published",
        }
    }
}

impl fmt::Display for EntryStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for EntryStatus {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "draft" => Ok(Self::Draft),
            "accepted" => Ok(Self::Accepted),
            "superseded" => Ok(Self::Superseded),
            "published" => Ok(Self::Published),
            _ => bail!("Invalid entry status."),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ArtifactFormat {
    Markdown,
    Text,
    Html,
}

impl ArtifactFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Markdown => "markdown",
            Self::Text => "text",
            Self::Html => "html",
        }
    }
}

impl fmt::Display for ArtifactFormat {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ArtifactFormat {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "markdown" => Ok(Self::Markdown),
            "text" => Ok(Self::Text),
            "html" => Ok(Self::Html),
            _ => bail!("Choose Markdown, text, or static HTML."),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChatState {
    NeedsYou,
    Interrupted,
    Ready,
    Working,
    Queued,
    Idle,
    Done,
}

impl ChatState {
    pub fn sort_order(self) -> u8 {
        match self {
            Self::NeedsYou => 0,
            Self::Interrupted => 1,
            Self::Ready => 2,
            Self::Working => 3,
            Self::Queued => 4,
            Self::Idle => 5,
            Self::Done => 6,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::NeedsYou => "needs-you",
            Self::Interrupted => "interrupted",
            Self::Ready => "ready",
            Self::Working => "working",
            Self::Queued => "queued",
            Self::Idle => "idle",
            Self::Done => "done",
        }
    }
}

impl fmt::Display for ChatState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ChatState {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "needs-you" => Ok(Self::NeedsYou),
            "interrupted" => Ok(Self::Interrupted),
            "ready" => Ok(Self::Ready),
            "working" => Ok(Self::Working),
            "queued" => Ok(Self::Queued),
            "idle" => Ok(Self::Idle),
            "done" => Ok(Self::Done),
            _ => bail!("Invalid chat state."),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReportState {
    NeedsYou,
    Ready,
    Done,
}

impl ReportState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NeedsYou => "needs-you",
            Self::Ready => "ready",
            Self::Done => "done",
        }
    }

    pub fn to_chat_state(self) -> ChatState {
        match self {
            Self::NeedsYou => ChatState::NeedsYou,
            Self::Ready => ChatState::Ready,
            Self::Done => ChatState::Done,
        }
    }
}

impl FromStr for ReportState {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "needs-you" => Ok(Self::NeedsYou),
            "ready" => Ok(Self::Ready),
            "done" => Ok(Self::Done),
            _ => bail!("Invalid report state."),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Visibility {
    Active,
    Archived,
    All,
}

impl FromStr for Visibility {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "active" => Ok(Self::Active),
            "archived" => Ok(Self::Archived),
            "all" => Ok(Self::All),
            _ => bail!("Choose active, archived, or all visibility."),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub name: String,
    pub coordinator: String,
    pub archived_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Chat {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub path: Option<String>,
    pub project: Option<String>,
    pub parent: Option<String>,
    pub task: Option<String>,
    pub mode: Option<String>,
    pub state: ChatState,
    pub live: bool,
    pub attached: bool,
    pub block: Option<String>,
    pub note: Option<String>,
    pub updated: i64,
    pub report_id: Option<String>,
    pub report_state: Option<ReportState>,
    pub report_note: Option<String>,
    pub unread_handoffs: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub project: String,
    pub title: String,
    pub outcome: String,
    pub status: TaskStatus,
    pub owner: String,
    pub next_action: String,
    pub verification: Option<String>,
    pub updated: i64,
    pub label: String,
    pub rank: i64,
    pub blocker: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestTask {
    pub label: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveDigestTask {
    pub label: String,
    pub title: String,
    pub status: TaskStatus,
    pub next_action: String,
    pub blocker: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DigestTaskBucket<T> {
    pub items: Vec<T>,
    pub more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DigestTasks {
    pub active: DigestTaskBucket<ActiveDigestTask>,
    pub planned: DigestTaskBucket<DigestTask>,
    pub done: DigestTaskBucket<DigestTask>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskEvent {
    pub sequence: i64,
    pub at: i64,
    pub actor: Option<String>,
    pub kind: String,
    pub note: String,
    pub chat: Option<String>,
    pub document: Option<String>,
    pub revision: Option<i64>,
    pub receipt: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryInfo {
    pub id: String,
    pub project: String,
    pub task: Option<String>,
    pub title: String,
    pub kind: EntryKind,
    pub status: EntryStatus,
    pub source: Option<String>,
    pub updated: i64,
    pub revision: i64,
    pub format: ArtifactFormat,
    pub actor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    #[serde(flatten)]
    pub info: EntryInfo,
    pub body: String,
    pub fallback: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSettings {
    pub project: String,
    pub autonomy: AutonomyProfile,
    pub repo_cwd: Option<String>,
    pub updated: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRun {
    pub run_id: String,
    pub project: String,
    pub task: Option<String>,
    pub agent: Option<String>,
    pub lane: LanePreset,
    pub workspace: Option<String>,
    pub pr_url: Option<String>,
    pub status: RunState,
    pub note: Option<String>,
    pub updated: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCursor {
    pub updated: i64,
    pub run_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunPage {
    pub items: Vec<ProjectRun>,
    pub next_before: Option<RunCursor>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParkedIdea {
    pub id: String,
    pub project: String,
    pub title: String,
    pub note: Option<String>,
    pub status: ParkedState,
    pub created: i64,
    pub updated: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParkedPage {
    pub items: Vec<ParkedIdea>,
    pub next_page: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    pub id: String,
    pub sender: String,
    pub sender_project: Option<String>,
    pub sender_title: String,
    pub recipient: String,
    pub recipient_project: Option<String>,
    pub recipient_title: String,
    pub note: String,
    pub reply_to: Option<String>,
    pub sent_at: i64,
    pub read: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPage {
    pub rows: Vec<Handoff>,
    pub older: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPreview {
    pub recipient: String,
    pub label: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoCeiling {
    pub ceiling: AutonomyProfile,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveAutonomy {
    pub requested: AutonomyProfile,
    pub ceiling: AutonomyProfile,
    pub effective: AutonomyProfile,
    pub clamped: bool,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub projects: Vec<Project>,
    pub rows: Vec<Chat>,
    pub tasks: Vec<Task>,
    pub library: Vec<EntryInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentMarkdownSync {
    pub path: String,
    pub content: String,
    pub updated_at: i64,
    pub saved: bool,
}

pub fn validate_project_slug(name: &str) -> Result<&str> {
    let bytes = name.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 64
        || !matches!(bytes[0], b'a'..=b'z' | b'0'..=b'9')
        || !bytes
            .iter()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    {
        bail!("Use a project slug like my-project.");
    }
    Ok(name)
}

pub fn is_unicode_control_or_format(ch: char) -> bool {
    if ch.is_control() {
        return true;
    }
    // Unicode category Cf (Format characters)
    matches!(
        ch as u32,
        0x00AD
            | 0x0600..=0x0605
            | 0x061C
            | 0x06DD
            | 0x070F
            | 0x0890..=0x0891
            | 0x08E2
            | 0x180E
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x2064
            | 0x2066..=0x206F
            | 0xFEFF
            | 0xFFF9..=0xFFFB
            | 0x110BD
            | 0x110CD
            | 0x13430..=0x1343F
            | 0x1BCA0..=0x1BCA3
            | 0x1D173..=0x1D17A
            | 0xE0001
            | 0xE0020..=0xE007F
    )
}

/// Collapses Unicode control/format/whitespace runs to single ASCII space, trims,
/// and takes up to `max` characters (matching `registry.ts`'s `line()`).
pub fn line(text: Option<&str>, max: usize) -> String {
    let raw = text.unwrap_or("");
    let mut out = String::new();
    let mut in_space = false;
    for ch in raw.chars() {
        if ch.is_whitespace() || is_unicode_control_or_format(ch) {
            if !out.is_empty() {
                in_space = true;
            }
        } else {
            if in_space {
                out.push(' ');
                in_space = false;
            }
            out.push(ch);
        }
    }
    out.chars().take(max).collect()
}

/// Normalizes line endings, replaces control/format chars on each line with space,
/// trims, and enforces `1..=max` characters (matching `work.ts`'s `field()`).
pub fn field(value: Option<&str>, max: usize, label: &str) -> Result<String> {
    let raw = value
        .unwrap_or("")
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let cleaned: Vec<String> = raw
        .split('\n')
        .map(|part| {
            part.chars()
                .map(|c| {
                    if is_unicode_control_or_format(c) {
                        ' '
                    } else {
                        c
                    }
                })
                .collect::<String>()
        })
        .collect();
    let text = cleaned.join("\n").trim().to_string();
    let len = text.chars().count();
    if len == 0 || len > max {
        bail!("{label} must be between 1 and {max} characters.");
    }
    Ok(text)
}

pub fn collapse_spaces(s: &str) -> String {
    let mut out = String::new();
    let mut in_ws = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !out.is_empty() {
                in_ws = true;
            }
        } else {
            if in_ws {
                out.push(' ');
                in_ws = false;
            }
            out.push(ch);
        }
    }
    out
}

/// Collapses control/format/whitespace to single spaces and truncates cleanly at a
/// word boundary with `…` (matching `coordinator-loop.ts`'s `cleanLine()`).
pub fn clean_line(text: Option<&str>, max: usize) -> String {
    let raw = text.unwrap_or("");
    let mut out = String::new();
    let mut in_space = false;
    for ch in raw.chars() {
        if ch.is_whitespace() || is_unicode_control_or_format(ch) {
            if !out.is_empty() {
                in_space = true;
            }
        } else {
            if in_space {
                out.push(' ');
                in_space = false;
            }
            out.push(ch);
        }
    }
    let chars: Vec<char> = out.chars().collect();
    if chars.len() <= max {
        return out;
    }
    if max == 0 {
        return String::new();
    }
    let limit = max - 1;
    let slice: String = chars[..limit].iter().collect();
    let trimmed = slice.trim_end();
    if let Some(pos) = trimmed.rfind(' ') {
        let char_pos = trimmed[..pos].chars().count();
        if (char_pos as f64) >= (limit as f64) * 0.6 {
            return format!("{}…", &trimmed[..pos]);
        }
    }
    format!("{trimmed}…")
}

pub fn document_reference(project: &str, id: &str, revision: i64) -> String {
    format!("/projects open {project} --document {id}@{revision}")
}

pub fn is_valid_lock_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 120 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

pub fn is_valid_pr_url(url: &str) -> bool {
    url.starts_with("https://")
        && url.len() <= 300
        && !url
            .chars()
            .any(|c| c.is_whitespace() || is_unicode_control_or_format(c))
}
