const assert = require("node:assert/strict");
const test = require("node:test");
const { changedLines, drawnLines, evaluate } = require("./ui-review.cjs");

const diff = (file, ...lines) =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${lines.join("\n")}\n`;
const screen = diff("apps/web/src/Page.tsx", '+      <Button size="sm">Merge</Button>');
const wording = diff(
  "apps/web/src/i18n/translations/en.json",
  '-  "a": "Old"',
  '+  "a": "Old",',
  '+  "b": "Person-only step",',
);
const image = "![x](https://example.com/x.png)";
const review = [
  "## UI review",
  `- Before: ${image}`,
  `- After: ${image}`,
  `- Phone: ${image}`,
  "- Data shown: the longest question the server writes, none, and a failed read",
  "- Reader: a fresh agent, at abc1234",
  "- Five seconds: two merges wait for me, and pressing Merge on either one lands it",
  "- Verdict: pass",
].join("\n");
const run = (text, body, options = {}) =>
  evaluate({
    files: changedLines(text),
    upstreamSync: false,
    body,
    isCurrent: () => true,
    ...options,
  });

test("a visible change without a review fails, whatever else the PR text claims", () => {
  const body = "## Verification\n- Web screens looked at in light and dark (not uploaded).";
  assert.equal(run(screen, body).ok, false);
  assert.equal(run(wording, body).ok, false);
});

test("a complete review passes until the UI changes after the commit it names", () => {
  assert.equal(run(screen, review).ok, true);
  assert.match(run(screen, review, { isCurrent: () => false }).message, /changed after abc1234/);
  assert.match(run(screen, review, { isCurrent: () => undefined }).message, /abc1234 is unknown/);
  const dated = review.replace("at abc1234", "20261226, at abc1234");
  const isCurrent = (commit) => (commit === "abc1234" ? true : undefined);
  assert.equal(run(screen, dated, { isCurrent }).ok, true);
});

test("a logic fix keeps a review current, a restyle does not", () => {
  const drawn = (...lines) =>
    drawnLines(changedLines(diff("apps/web/src/Page.tsx", "+  <Button>Merge</Button>", ...lines)));
  for (const line of [
    "+  const count = rows.length;",
    '+import { useRef } from "react";',
    "+  // The server's row order is kept.",
    '+  if (status === "open") return;',
    "+    onClose,",
    "+    enabled: true,",
  ])
    assert.equal(drawn(line), drawn(), line);
  assert.notEqual(drawn("+      {count > 3 && ("), drawn());
  assert.notEqual(drawn("+  if (!visible) return null;"), drawn());
  assert.notEqual(drawn('+import mark from "./mark.svg";'), drawn());
  assert.notEqual(drawn('+    "hidden text-9xl",'), drawn());
  assert.notEqual(drawn("+      Nothing is waiting"), drawn());
});

test("each part of the review is required", () => {
  for (const line of review.split("\n").slice(1)) {
    const name = line.slice(2, line.indexOf(":"));
    const result = run(screen, review.replace(line, `- ${name}:`));
    assert.match(result.message, new RegExp(`- ${name}: `), name);
  }
  assert.equal(
    run(screen, review.replace(`Before: ${image}`, "Before: none (a new screen)")).ok,
    true,
  );
  assert.equal(
    run(screen, review.replace(`After: ${image}`, "After: none: not uploaded")).ok,
    false,
  );
});

test("Markdown variations of the same answers are read", () => {
  const written = review
    .replace("## UI review", "### UI review:")
    .replaceAll("\n- ", "\n- [x] ")
    .replace("Verdict: pass", "**Verdict:** **pass**")
    .replace("a failed read", "a failed read\n  After: a refresh, it is the same");
  assert.equal(run(screen, written).message, run(screen, review).message);
});

test("a verdict other than pass fails", () => {
  for (const verdict of [
    "fail. No visible change: was claimed earlier",
    "fail\n- No visible change: was claimed earlier",
    "pass or fail",
  ])
    assert.equal(run(screen, review.replace("Verdict: pass", `Verdict: ${verdict}`)).ok, false);
});

test("text inside the template's comment does not count", () => {
  assert.equal(run(screen, `<!--\n${review}\n-->`).ok, false);
});

test("the way out covers an invisible change but never new wording", () => {
  const body =
    "## UI review\n**No visible change**: the button keeps its look, only its handler moved.";
  assert.equal(run(screen, body).ok, true);
  assert.equal(run(wording, body).ok, false);
  const unfilled = "- Before:\n- After:\n- Verdict:\n\nBuilt by an agent.";
  assert.equal(run(screen, `${body}\n\n${unfilled}`).ok, true);
  assert.equal(run(screen, "## UI review\nNo visible change: <why> and nothing else").ok, false);
});

test("edits that hold no markup of their own still count as visible", () => {
  for (const line of ['+    active ? "bg-red-500" : "hidden",', "+      Nothing waits", "+{null}"])
    assert.equal(run(diff("apps/web/src/Page.tsx", line), "").ok, false, line);
  assert.equal(run(diff("apps/marketing/src/i18n/en.ts", '+  hero: "New",'), "").ok, false);
});

test("a replaced picture counts, although git shows no lines for it", () => {
  const picture = (hash) =>
    changedLines(
      `diff --git a/apps/web/public/a.png b/apps/web/public/a.png\nindex 111..${hash} 100644\nBinary files a/a.png and b/a.png differ\n`,
    );
  assert.equal(evaluate({ files: picture("222"), body: "" }).ok, false);
  assert.notEqual(drawnLines(picture("222")), drawnLines(picture("333")));
});

test("imports, comments, catalog reordering and upstream syncs need no review", () => {
  assert.equal(
    run(diff("apps/web/src/Page.tsx", '+import { Row } from "./Row";', "+  // Sorted by date."), "")
      .ok,
    true,
  );
  assert.equal(
    run(diff("apps/web/src/i18n/translations/en.json", '-  "a": "Old",', '+  "a": "Old"'), "").ok,
    true,
  );
  assert.equal(run(diff("apps/marketing/src/i18n/en.ts", "+  // A note."), "").ok, true);
  assert.equal(run(screen, "", { upstreamSync: true }).ok, true);
});
