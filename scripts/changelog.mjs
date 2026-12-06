import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const stable = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const categories = /^(Added|Changed|Deprecated|Removed|Fixed|Security)$/;

export function parseChangelog(text) {
  text = text.replaceAll("\r\n", "\n");
  const footer = text.search(/^\[unreleased\]: /im);
  assert.ok(footer > 0, "Missing the [unreleased] compare link.");
  const body = text.slice(0, footer).trimEnd();
  const links = text.slice(footer).trim();
  const sections = [...body.matchAll(/^## \[(Unreleased|[\d.]+)\](?: - (\d{4}-\d{2}-\d{2})(?: \[YANKED\])?)?$/gm)];
  assert.equal(sections[0]?.[1], "Unreleased", "Keep [Unreleased] first.");
  assert.ok(sections.slice(1).every(match => stable.test(match[1]) && match[2]), "Use stable versions and ISO dates.");
  const entries = sections.map(({ 0: heading, 1: version, index }, i) => ({
    version,
    notes: body.slice(index + heading.length, sections[i + 1]?.index ?? body.length).trim(),
  }));
  assert.equal(new Set(entries.map(({ version }) => version)).size, entries.length, "Duplicate changelog version.");
  return { intro: body.slice(0, sections[0].index), body, links, sections, entries };
}

function checkedNotes(notes) {
  assert.ok(notes?.startsWith("### "), "Add user-facing notes under a Keep a Changelog category.");
  for (const [, heading] of notes.matchAll(/^### (.+)$/gm)) {
    assert.ok(categories.test(heading), `Unsupported changelog category: ${heading}`);
  }
  const bullets = notes.match(/^[-*+] \S[^\n]*(?:\n[ \t]+\S[^\n]*)*/gm) ?? [];
  assert.ok(bullets.length, "Add at least one changelog bullet.");
  for (const bullet of bullets) {
    assert.match(bullet, /\[[^\]\n]+\]\(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9][0-9]*\)/,
      "Each changelog bullet needs a full Markdown link to its GitHub PR.");
  }
  return notes;
}

export function checkChangelog(text) {
  const { entries } = parseChangelog(text);
  for (const { version, notes } of entries) {
    if (version !== "Unreleased" || notes) checkedNotes(notes);
  }
}

export function promote(text, version, date = new Date().toISOString().slice(0, 10)) {
  assert.ok(stable.test(version), "Expected a stable version (X.Y.Z).");
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  const { intro, body, links, sections, entries } = parseChangelog(text);
  const previous = entries[1]?.version;
  assert.ok(previous, "Seed the changelog with the previous release.");
  const from = previous.split(".").map(BigInt);
  const to = version.split(".").map(BigInt);
  const diff = to.findIndex((part, i) => part !== from[i]);
  assert.ok(diff >= 0 && to[diff] > from[diff], `Release version must be greater than ${previous}.`);
  const notes = checkedNotes(entries[0].notes);
  const compare = /^\[unreleased\]: (https:\/\/github\.com\/[^/\s]+\/[^/\s]+)\/compare\/v[^\s]+\.\.\.HEAD$/im;
  const [, repo] = links.match(compare) ?? [];
  assert.ok(repo, "Use a GitHub compare URL for the unreleased link.");
  const refs = links.replace(compare, `[unreleased]: ${repo}/compare/v${version}...HEAD\n[${version}]: ${repo}/compare/v${previous}...v${version}`);
  return `${intro}## [Unreleased]\n\n## [${version}] - ${date}\n\n${notes}\n\n${body.slice(sections[1].index)}\n\n${refs}\n`;
}

export function releaseNotes(text, version) {
  const { entries, links } = parseChangelog(text);
  assert.equal(entries[1]?.version, version, "The latest dated changelog entry must match the release version.");
  return `${checkedNotes(entries[1].notes)}\n\n[Compare changes][${version}]\n\n${links}\n`;
}

if (import.meta.main) {
  const [command, file, version, ...extra] = process.argv.slice(2);
  assert.ok(file && !extra.length && (command === "check" ? !version : ["prepare", "notes"].includes(command) && version),
    "Usage: node scripts/changelog.mjs check <changelog> or <prepare|notes> <changelog> <version>");
  const text = readFileSync(file, "utf8");
  if (command === "check") {
    checkChangelog(text);
  } else {
    process.stdout.write(command === "prepare" ? promote(text, version) : releaseNotes(text, version));
  }
}
