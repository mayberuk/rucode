const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync, mkdirSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const test = require("node:test");
const { changedLines, checkCommits, evaluate } = require("./ui-review.cjs");

const diff = (file, ...lines) =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${lines.join("\n")}\n`;
const screen = diff("apps/web/src/Page.tsx", '+      <Button size="sm">Merge</Button>');
const catalog = (...lines) => diff("apps/web/src/i18n/translations/en.json", ...lines);
const wording = catalog('-  "a": "Old"', '+  "a": "Old",', '+  "b": "Person-only step",');
const seen = "a".repeat(40);
const latest = "b".repeat(40);
const image = "![x](https://example.com/x.png)";
const review = [
  "## UI review",
  `- Before: ${image}`,
  `- After: ${image}`,
  `- Phone: ${image}`,
  "- Data shown: the longest question the server writes, none, and a failed read",
  `- Reader: a fresh agent, on 20261226, at ${seen}`,
  "- Five seconds: two merges wait for me, and pressing Merge on either one lands it",
  "- Verdict: pass",
].join("\n");
const nothing =
  "## UI review\n**No visible change**: the button keeps its look, its handler moved.";
const run = (now, body, then = now) =>
  evaluate({
    files: changedLines(now),
    body,
    filesAt: (commit) => ({ [seen]: changedLines(then), [latest]: changedLines(now) })[commit],
  });

test("a UI change needs a review or a stated reason, whatever else the PR text claims", () => {
  const claim = "## Verification\n- Web screens looked at in light and dark (not uploaded).";
  assert.equal(run(screen, claim).ok, false);
  assert.equal(run(screen, `<!--\n${review}\n-->`).ok, false);
  assert.equal(run(screen, review).ok, true);
  assert.equal(run(screen, nothing).ok, true);
  assert.equal(run("", claim).ok, true);
});

test("each part of the review is required", () => {
  for (const line of review.split("\n").slice(1)) {
    const name = line.slice(2, line.indexOf(":"));
    assert.match(
      run(screen, review.replace(line, `- ${name}:`)).message,
      new RegExp(`- ${name}: `),
    );
  }
  const before = review.replace(`Before: ${image}`, "Before: none (a new screen)");
  assert.equal(run(screen, before).ok, true);
  assert.equal(run(screen, review.replace(`After: ${image}`, "After: none: later")).ok, false);
});

test("the way out needs a reason, no verdict beside it and no added text", () => {
  assert.equal(run(screen, "## UI review\nNo visible change: <Button> refactor").ok, true);
  assert.equal(run(wording, nothing).ok, false);
  assert.equal(run(catalog('-  "a": "Old",', '+  "z": "Old"'), nothing).ok, true);
  assert.equal(run(screen, "## UI review\nNo visible change:\n\nBuilt by an agent.").ok, false);
  assert.equal(run(screen, `${nothing}\n- Before:\n- Verdict:\n\nBuilt by an agent.`).ok, true);
  assert.equal(run(screen, `${nothing}\n- Verdict: fail`).ok, false);
});

test("a verdict other than one pass fails", () => {
  for (const verdict of [
    "fail",
    "pass or fail",
    "fail. No visible change: so what",
    "pass\n- Verdict: fail",
  ])
    assert.equal(run(screen, review.replace("Verdict: pass", `Verdict: ${verdict}`)).ok, false);
});

test("a UI change after the reader needs a new reader or a reason tied to the latest commit", () => {
  const after = diff("apps/web/src/Page.tsx", "+  <Button>Merge</Button>", "+  const n = 1;");
  const since = (commit) => `${review}\n- Since then: ${commit}, renamed a prop`;
  assert.match(run(after, review, screen).message, /changed after a{40}/);
  assert.equal(run(after, since(latest), screen).ok, true);
  assert.equal(run(after, since(seen), screen).ok, false);
  assert.equal(run(after, `${review}\n- Since then: ${latest}`, screen).ok, false);
  assert.match(run(wording, since(latest), screen).message, /text was added after/);
  assert.match(run(screen, review.replace(seen, "deadbeef")).message, /Reader: who read it/);
});

test("Markdown variations of the same answers are read", () => {
  const written = review
    .replace("## UI review", "### UI review:")
    .replaceAll("\n- ", "\n- [x] ")
    .replace("Verdict: pass", "**Verdict:** **pass**")
    .replace("a failed read", "a failed read\n  After: a refresh, it is the same");
  assert.equal(run(screen, written).message, run(screen, review).message);
});

test("in a repository: pictures count, and only commits from upstream's main are exempt", () => {
  const cwd = process.cwd();
  const repo = mkdtempSync(join(tmpdir(), "ui-review-"));
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const commit = (path, content) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    git("add", "-A", "-f");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", path);
    return git("rev-parse", "HEAD");
  };
  try {
    process.chdir(repo);
    git("init", "-q");
    const base = commit("README.md", "x");
    const picture = commit("apps/web/public/a.png", Buffer.from([0, 1]));
    const replaced = commit("apps/web/public/a.png", Buffer.from([0, 2]));
    const check = (head, body = "", isUpstream = () => false) =>
      checkCommits({ base, head, body, isUpstream }).ok;
    const read = review.replace(seen, picture);
    assert.equal(check(picture), false);
    assert.equal(check(picture, read), true);
    assert.equal(check(replaced, read), false);

    const ledger = ".agents/skills/upstream-sync/ledger/2026-12-30.md";
    const sync = commit(ledger, `- Upstream: x main at ${replaced}\n`);
    const isUpstream = (id) => id === replaced;
    assert.equal(check(sync), false);
    assert.equal(check(sync, "", isUpstream), true);
    assert.equal(check(commit("apps/web/src/Own.tsx", "<b />"), "", isUpstream), false);
  } finally {
    process.chdir(cwd);
    rmSync(repo, { recursive: true });
  }
});
