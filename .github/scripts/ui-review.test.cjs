const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync, mkdirSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const test = require("node:test");
const { changedLines, checkCommits, evaluate, scenarioReport } = require("./ui-review.cjs");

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
  "- Serious faults: none",
  "- Small faults left: the last row sits close to the edge",
  "- Five seconds: two merges wait for me, and pressing Merge on either one lands it",
].join("\n");
const verdictOnly = review.replace(/- S(erious|mall) faults.*\n/g, "").concat("\n- Verdict: pass");
const withFaults = (...lines) =>
  review.replace("Serious faults: none", ["Serious faults:", ...lines].join("\n  "));
const nothing =
  "## UI review\n**No visible change**: the button keeps its look, its handler moved.";
const run = (now, body, then = now) =>
  evaluate({
    files: changedLines(now),
    body,
    head: latest,
    filesAt: (commit) => ({ [seen]: changedLines(then), [latest]: changedLines(now) })[commit],
    contains: (tip, commit) => tip === commit || tip === latest,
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
    if (name === "Small faults left") continue;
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

test("a review from before faults were listed needs one passing verdict", () => {
  assert.equal(run(screen, verdictOnly).ok, true);
  assert.equal(run(screen, `${review}\n- Verdict: not ready`).ok, false);
  for (const verdict of [
    "fail",
    "pass or fail",
    "fail. No visible change: so what",
    "pass\n- Verdict: fail",
  ])
    assert.equal(
      run(screen, verdictOnly.replace("Verdict: pass", `Verdict: ${verdict}`)).ok,
      false,
    );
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

test("a serious fault is open until a later fix was checked against a picture", () => {
  const fixed = `Fixed in ${latest}, checked by a second agent against the After picture.`;
  const after = catalog('+  "b": "Merge the page?",');
  const now = (...lines) => run(after, withFaults(...lines), screen);
  const url = `https://github.com/o/r/commit/${latest}`;
  const linked = `Fixed in [${latest}](${url}), checked by B against ${image}`;
  assert.equal(now(`1. The question is cut off. ${fixed}`, "", `2. No Close. ${linked}`).ok, true);
  for (const open of [
    "1. The question is cut off.",
    `1. The question is cut off. Fixed in ${latest}.`,
    `1. The question is cut off. Fixed in ${latest}, not checked by anyone against a picture.`,
    `1. The question is cut off. ${fixed.replace(latest, seen)}`,
    `1. The question is cut off. Fixed in ${latest}, not yet checked by B against a picture.`,
    `1. The question is cut off. Fixed in ${latest}, to be checked by B against new pictures.`,
    `1. No Close. ${fixed} 2. The question is cut off.`,
    "(2) The question is cut off.",
    "| The question is cut off | open |",
    "2. Five seconds: the question is cut off.",
    "- none, but the question is cut off",
  ]) {
    assert.equal(now(open).ok, false, open);
    assert.match(now(`1. No Close. ${fixed}`, open).message, /is open until/, open);
  }
  assert.equal(
    run(screen, `${withFaults("1. The question is cut off.")}\n- Verdict: pass`).ok,
    false,
  );
  assert.equal(
    run(screen, `${verdictOnly}\n- Serious faults (1): the question is cut off`).ok,
    false,
  );
  assert.equal(run(screen, `${nothing}\n- Serious faults: the question is cut off`).ok, false);
});

test("Markdown variations of the same answers are read", () => {
  const written = review
    .replace("## UI review", "### UI review:")
    .replaceAll("\n- ", "\n- [x] ")
    .replace("Serious faults: none", "**Serious faults:** **None.**")
    .replace("a failed read", "a failed read\n  After: a refresh, it is the same");
  assert.equal(run(screen, written).ok, true);
});

test("a screen change names a scenario result for its current changes, or why it has none", () => {
  const short = (commit) => commit.slice(0, 10);
  const other = "c".repeat(40);
  const changed = diff("apps/web/src/Page.tsx", "+  <Button>Land</Button>");
  // The head is not listed: its short id has to count without a lookup.
  const earlier = { [short(seen)]: screen, [short(other)]: changed };
  const report = (body, now = screen) =>
    scenarioReport({
      files: changedLines(now),
      body,
      head: latest,
      filesAt: (commit) => earlier[commit] && changedLines(earlier[commit]),
    });
  const line = (base, head) =>
    `**Proven: the scenario fails on base \`${short(base)}\` and passes on head \`${short(head)}\`.**`;
  const advice =
    'Run vp run scenarios:prove scripts/scenarios/<name>.e2e.ts --base main and paste scripts/.e2e/prove/proof.md, or write "Scenario: none: <why>" under "## UI review". Report only: this does not fail Check.';
  const missing = `No scenario result for this commit. ${advice}`;

  assert.equal(run(screen, review).ok, true);
  assert.equal(report(review), missing);
  assert.equal(report(`${review}\n\n${line(other, latest)}`), undefined);
  assert.equal(report(line(other, latest).replaceAll("*", "")), undefined);
  assert.equal(report(line(other, seen)), undefined);
  assert.equal(
    report(line(latest, other)),
    `The scenario result is for ${short(other)}, and UI files changed since. ${advice}`,
  );
  for (const body of [
    line(other, latest).replace("Proven:", "Not proven:"),
    "- Scenario: none",
    "- Scenario: none: <why>",
    "<!-- Scenario: none: Android only -->",
  ])
    assert.equal(report(body), missing, body);
  for (const body of [
    "Scenario: none: Android only",
    "- [x] **Scenario:** none: Android only",
    nothing,
  ])
    assert.equal(report(body), undefined, body);
  assert.equal(report(nothing, wording), missing);
  assert.equal(report("", ""), undefined);

  const after = (label) =>
    review.replace(new RegExp(`${label}: .*`), `$&\n- Scenario: none: Android only`);
  assert.equal(run(screen, after("Serious faults")).ok, true);
  assert.match(
    run(screen, after("Five seconds").replace(/Five seconds: .*/, "Five seconds:")).message,
    /- Five seconds: /,
  );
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
    const checked = (commit) =>
      read.replace(
        "faults: none",
        `faults: Blurred. Fixed in ${commit}, checked by B against After`,
      );
    assert.equal(check(replaced, checked(replaced)), true);
    assert.equal(check(picture, checked(base)), false);
    assert.equal(check(picture, checked(replaced)), false);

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
