import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { getDefaults, Lexer, Tokenizer, type Token } from "marked";

export const autonomyProfiles = [
  "research-only",
  "work-pr",
  "personal-autoland",
  "personal-direct",
] as const;

export type AutonomyProfile = typeof autonomyProfiles[number];

export const lanePresets = ["fast", "heavy"] as const;
export type LanePreset = typeof lanePresets[number];

export const LANE_TIMEOUT_MS: Record<LanePreset, number> = {
  fast: 15 * 60_000,
  heavy: 45 * 60_000,
};

const PROFILE_RANK: Record<AutonomyProfile, number> = {
  "research-only": 0,
  "work-pr": 1,
  "personal-autoland": 2,
  "personal-direct": 3,
};

export function isAutonomyProfile(value: unknown): value is AutonomyProfile {
  return typeof value === "string" && (autonomyProfiles as readonly string[]).includes(value);
}

export function parseAutonomyProfile(value: unknown): AutonomyProfile {
  if (!isAutonomyProfile(value)) {
    throw new Error(`Autonomy profile must be one of: ${autonomyProfiles.join(", ")}.`);
  }
  return value;
}

export interface RepoCeiling {
  ceiling: AutonomyProfile;
  source: string;
}

const LOCAL_SETTING_FILES = ["AGENTS.local.md", "CLAUDE.local.md"] as const;
const PI_CONTEXT_FILES = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] as const;
const markdownOptions = { ...getDefaults(), gfm: false };

function blank(text: string) { return text.replace(/[^\n]/g, " "); }

function proseBlock(token: Token) { return token.type === "paragraph" || token.type === "text"; }

function inlineProse(raw: string, keepHtml = false) {
  const tokens = Lexer.lexInline(raw, markdownOptions);
  if (tokens.map(token => token.raw).join("") !== raw) throw new Error("Markdown policy source was not preserved");
  return tokens.map(token => token.type === "text" || (keepHtml && token.type === "html") ? token.raw : blank(token.raw)).join("");
}

function markdownBlocks(source: string) {
  const tokenizer = new Tokenizer(markdownOptions);
  const tokens = Lexer.lex(source, { ...markdownOptions, tokenizer, extensions: {
    renderers: {}, childTokens: {}, block: [function (src, blocks) {
      const previous = blocks.at(-1);
      if (previous && proseBlock(previous)) return;
      // Marked normally drops duplicate definitions. Keep them as non-prose
      // spans so masking and column checks still refer to the original source.
      const definition = tokenizer.def(src);
      if (definition && this.lexer.tokens.links[definition.tag]) return definition;
    }],
  } });
  if (tokens.map(token => token.raw).join("") !== source) throw new Error("Markdown policy source was not preserved");
  return tokens;
}

function maskHtmlExamples(source: string) {
  // Look for actual HTML openings, never markup typed in Markdown code or examples.
  const markupSource = markdownBlocks(source).map(token => token.type === "html" ? token.raw
    : proseBlock(token) ? inlineProse(token.raw, true) : blank(token.raw)).join("");
  const markup = /<!--|<\/?([A-Za-z][\w:-]*)(?=[ \t/>]|$)(?:[^<>"']|"[^"]*"|'[^']*')*(?:>|$)/gi;
  const masked: string[] = [];
  let from = 0;
  for (let token = markup.exec(markupSource); token; token = markup.exec(markupSource)) {
    const tag = token[1]?.toLowerCase();
    const rawCode = (tag === "pre" || tag === "code") && !token[0].startsWith("</") && !token[0].endsWith("/>");
    if (!rawCode && token[0] !== "<!--") continue;
    const end = rawCode ? new RegExp(`</${tag}[ \\t]*>`, "ig") : /-->/g;
    end.lastIndex = markup.lastIndex;
    const close = end.exec(source);
    const stop = close ? end.lastIndex : source.length;
    masked.push(source.slice(from, token.index), blank(source.slice(token.index, stop)));
    markup.lastIndex = from = stop;
  }
  return masked.join("") + source.slice(from);
}

function parseCeiling(content: string): AutonomyProfile | undefined | null {
  const source = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const tokens = markdownBlocks(maskHtmlExamples(source));
  let offset = 0;
  let ceiling: AutonomyProfile | undefined;
  for (const token of tokens) {
    if (proseBlock(token)) {
      const prose = inlineProse(token.raw);
      for (const match of prose.matchAll(/^(?:pi-autonomy-ceiling|autonomy-ceiling)[ \t]*:/gim)) {
        const start = offset + match.index;
        if (start !== 0 && source[start - 1] !== "\n") continue;
        const valueAt = start + match[0].length;
        const newline = source.indexOf("\n", valueAt);
        const value = source.slice(valueAt, newline < 0 ? source.length : newline).trim().toLowerCase();
        if (!isAutonomyProfile(value) || (ceiling !== undefined && ceiling !== value)) return null;
        ceiling = value;
      }
    }
    offset += token.raw.length;
  }
  return ceiling;
}

function readOptionalFile(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  if (!statSync(path).isFile()) throw new Error(`Not a regular file: ${path}`);
  return readFileSync(path, "utf8");
}

function isBareGitDirectory(common: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return execFileSync("git", [`--git-dir=${common}`, "rev-parse", "--is-bare-repository"], {
    cwd: common, env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "" },
    encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
  }).trim() === "true";
}

function primaryCheckouts(root: string) {
  const roots = new Set<string>();
  const git = join(root, ".git");
  const gitMarker = lstatSync(git, { throwIfNoEntry: false });
  if (gitMarker && !statSync(git).isDirectory()) {
    const pointer = /^gitdir: (.+)$/.exec(readOptionalFile(git)?.trim() ?? "")?.[1];
    if (!pointer) throw new Error("Invalid gitdir pointer");
    const gitdir = realpathSync.native(resolve(root, pointer));
    const commonPointer = readOptionalFile(join(gitdir, "commondir"));
    const backlink = readOptionalFile(join(gitdir, "gitdir"));
    if (commonPointer !== undefined || backlink !== undefined) {
      if (!commonPointer?.trim() || !backlink?.trim()) throw new Error("Incomplete Git worktree metadata");
      const common = realpathSync.native(resolve(gitdir, commonPointer.trim()));
      if (dirname(gitdir) !== join(common, "worktrees") ||
          realpathSync.native(resolve(gitdir, backlink.trim())) !== realpathSync.native(git)) throw new Error("Unverified Git worktree");
      const primary = dirname(common), primaryGit = join(primary, ".git");
      // A bare store has no primary checkout, even if it happens to be named .git.
      if (!(lstatSync(join(common, "config"), { throwIfNoEntry: false }) && isBareGitDirectory(common))) {
        if (realpathSync.native(primaryGit) !== common) throw new Error("Unverified Git worktree primary checkout");
        roots.add(primary);
      }
    }
  }
  const jj = join(root, ".jj");
  if (lstatSync(jj, { throwIfNoEntry: false })) {
    const repo = join(jj, "repo");
    if (!statSync(repo).isDirectory()) {
      const pointer = readOptionalFile(repo)?.trim();
      if (!pointer) throw new Error("Missing jj repository pointer");
      const shared = realpathSync.native(resolve(jj, pointer));
      const primary = dirname(dirname(shared));
      if (shared !== join(primary, ".jj", "repo") || !statSync(shared).isDirectory() ||
          !statSync(join(primary, ".jj", "working_copy")).isDirectory()) throw new Error("Unverified jj workspace");
      roots.add(primary);
    }
  }
  roots.delete(root);
  return [...roots];
}

function policy(files: string[], firstExisting = false): RepoCeiling | undefined {
  for (const candidate of files) {
    const text = readOptionalFile(candidate);
    if (text === undefined) continue;
    const ceiling = parseCeiling(text);
    if (ceiling === null) return { ceiling: "research-only", source: `${candidate} (invalid or conflicting autonomy ceiling)` };
    if (ceiling !== undefined) return { ceiling, source: candidate };
    if (firstExisting) return;
  }
}

function piContextPolicy(path: string) {
  // Pi loads the first available instruction file, not all its fallback names.
  // AGENTS.override.md is handled separately and can only lower the ceiling.
  return policy(PI_CONTEXT_FILES.map(name => join(path, name)), true);
}

function restrict(ceiling: RepoCeiling, other: RepoCeiling | undefined) {
  return other && PROFILE_RANK[other.ceiling] < PROFILE_RANK[ceiling.ceiling] ? other : ceiling;
}

const defaultCeiling: RepoCeiling = { ceiling: "work-pr", source: "safe default" };

function directoryCap(ceiling: RepoCeiling, path: string, ordinary = true) {
  if (ordinary) ceiling = restrict(ceiling, policy(LOCAL_SETTING_FILES.map(name => join(path, name))) ?? piContextPolicy(path));
  return restrict(ceiling, policy([join(path, "AGENTS.override.md")]));
}

/** Apply primary-checkout local overrides before tracked root policy, and never exceed its ceiling. */
export function resolveRepoCeiling(cwd: string): RepoCeiling {
  const home = resolve(homedir()), directories: string[] = [];
  try {
    let dir = realpathSync.native(cwd), isRepoRoot = false;
    if (!statSync(dir).isDirectory()) throw new Error("Not a directory");
    for (;;) {
      directories.push(dir);
      const parent = dirname(dir);
      isRepoRoot = Boolean(lstatSync(join(dir, ".git"), { throwIfNoEntry: false }) || lstatSync(join(dir, ".jj"), { throwIfNoEntry: false }));
      if (isRepoRoot || dir === home || parent === dir) break;
      dir = parent;
    }
    const primary = primaryCheckouts(dir);
    let ceiling = isRepoRoot ? (policy([
      ...LOCAL_SETTING_FILES.map(name => join(dir, name)),
      ...primary.flatMap(primaryPath => LOCAL_SETTING_FILES.map(name => join(primaryPath, name))),
    ]) ?? piContextPolicy(dir) ?? defaultCeiling) : defaultCeiling;
    // Consider narrower directory policy, including Pi's override file,
    // without letting it grant authority not allowed by the repository.
    for (const path of directories) ceiling = directoryCap(ceiling, path, path !== dir || !isRepoRoot);
    for (const root of primary) {
      const inherited = policy(LOCAL_SETTING_FILES.map(name => join(root, name))) ?? piContextPolicy(root) ?? defaultCeiling;
      ceiling = directoryCap(restrict(ceiling, inherited), root, false);
      for (const path of directories.slice(0, -1)) ceiling = directoryCap(ceiling, join(root, relative(dir, path)));
    }
    return ceiling;
  } catch {
    return { ceiling: "research-only", source: "checkout or its repository policy could not be verified" };
  }
}

export interface EffectiveAutonomy {
  requested: AutonomyProfile;
  ceiling: AutonomyProfile;
  effective: AutonomyProfile;
  clamped: boolean;
  source: string;
}

export function resolveEffectiveAutonomy(requested: AutonomyProfile, cwd: string, ...additionalCwds: string[]): EffectiveAutonomy {
  let { ceiling, source } = resolveRepoCeiling(cwd);
  for (const other of new Set(additionalCwds)) {
    if (other === cwd) continue;
    const check = resolveRepoCeiling(other);
    if (PROFILE_RANK[check.ceiling] < PROFILE_RANK[ceiling]) ({ ceiling, source } = check);
  }
  const clamped = PROFILE_RANK[requested] > PROFILE_RANK[ceiling];
  const effective = clamped ? ceiling : requested;
  return { requested, ceiling, effective, clamped, source };
}

export const lockNamePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export function workerAuthorityPreamble(options: {
  project: string;
  profile: AutonomyProfile;
  lane?: LanePreset | undefined;
  repoCwd?: string | null | undefined;
  lockName?: string | null | undefined;
}): string {
  const lane = options.lane ?? "fast";
  const timeoutMinutes = Math.round(LANE_TIMEOUT_MS[lane] / 60_000);
  if (options.lockName != null && !lockNamePattern.test(options.lockName)) {
    throw new Error("Use a lock name that starts with a letter or digit and contains only letters, digits, dots, underscores, colons, or dashes.");
  }
  const lockLine = options.lockName
    ? `- Shared local lock: wrap exclusive runs with \`with-lock ${options.lockName} -- <cmd>\` (do not ask the coordinator for manual mutex turns).`
    : "- Shared local lock: use `with-lock <name> -- <cmd>` for any repo-wide exclusive check or heavy tool (do not ask the coordinator for manual mutex turns).";

  const rules: Record<AutonomyProfile, string[]> = {
    "research-only": [
      "Authority profile: `research-only` (read-only exploration).",
      "- Do NOT commit, push, open PRs, or merge.",
      "- Return concrete findings, file paths, and recommended next steps.",
    ],
    "work-pr": [
      "Authority profile: `work-pr` (human-gated PR workflow — NEVER auto-land).",
      "- Verify the target repository, remote, and PR base ref. Start from its freshly fetched base in an isolated workspace using the checkout's VCS (jj workspace or Git worktree).",
      "- Commit shape: single clean commit per PR (amend + observed-SHA lease-push on updates).",
      "- Open PRs as **draft** (do not pause for routine PR-creation confirmation once the task is assigned).",
      "- Autonomously fix CI failures and bot review findings, rebase onto the freshly fetched PR base before final checks, and re-push.",
      "- **NEVER merge or land the PR.** Stop once CI and bot reviews are green and report the PR URL ready for human review.",
      "- Get human approval before opening an external upstream PR. Never tag/publish releases or send emails.",
    ],
    "personal-autoland": [
      "Authority profile: `personal-autoland` (end-to-end autonomous PR landing authorized).",
      "- Verify the target repository, remote, and PR base ref. Start from its freshly fetched base in an isolated workspace using the checkout's VCS (jj workspace or Git worktree).",
      "- Do NOT pause to ask the coordinator for confirmation on commits, pushes to your assigned branch or bookmark, opening a ready PR, or fixing CI/Codex review findings.",
      "- Rebase onto the freshly fetched PR base right before final verification and PR updates.",
      "- Once CI is green and Codex review is clean on the exact head SHA (no unresolved findings), squash-merge the PR (or report it ready to merge if the coordinator owns landing).",
      "- Still human-gated: tagging/publishing releases, Fastmail delivery, live registry migrations, and external upstream PRs.",
    ],
    "personal-direct": [
      "Authority profile: `personal-direct` (direct trunk updates authorized for this personal/generated repo).",
      "- Verify the target repository, remote, and trunk ref using the checkout's VCS. Run required local verification before pushing directly to the verified trunk.",
      "- Still human-gated: tagging/publishing releases and Fastmail delivery.",
    ],
  };

  const antiChurnRules = options.profile === "research-only" ? [] : [
    "- Official checks only, push early: run the repository's documented local verification commands once, then push so CI and PR review judge. Do NOT run recursive local self-review loops or invent ad-hoc verification harnesses (such as custom `gates.sh` scripts) unless explicitly requested.",
    "- Review-round cap: fix genuine CI failures and P1/P2 findings. After at most 2 push-and-review fix rounds, stop and report any remaining issues to the coordinator instead of chasing speculative edge cases.",
    "- Scope tripwire: when fixing CI/reviews or landing an existing PR, stay strictly inside its scope. Stop and ask the coordinator before touching unrelated subsystems or more than doubling the PR's diff.",
  ];

  return [
    `## Delegated Worker Authority · Project \`${options.project}\` (${lane} lane, ${timeoutMinutes}m timeout)`,
    "Use this brief only for the checked checkout and profile. Projects does not sandbox the worker or enforce its deadline; the coordinator must apply the deadline and allowed tools at launch.",
    ...(options.repoCwd ? [`- Repo: \`${options.repoCwd}\``] : []),
    ...rules[options.profile],
    ...antiChurnRules,
    lockLine,
    "- If 1Password / Touch ID commit signing fails while unattended, stop retrying signing/pushing immediately, mark this lane blocked (`signing-required`), keep local work intact without pushing unsigned commits, and report back cleanly (you may queue up to 3–5 validated local working copies for non-overlapping tasks until signing is restored).",
  ].join("\n");
}
