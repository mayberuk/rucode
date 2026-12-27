// Fails a PR that changes UI files without the review docs/internals/19_ui-bar.md asks for.
// By hand: node .github/scripts/ui-review.cjs <pr number>
// It never guesses whether a changed line can be seen: the author says so, and the text stays on record.
const { execFileSync } = require("node:child_process");

const PICTURES = ["svg", "png", "webp", "jpg", "jpeg", "gif", "avif", "ico", "icns"];
const PATHSPECS = [
  ...["*.tsx", "*.css", "*.astro", "*.html", "*Look.ts", "*[Ss]tyles.ts", "*Icons.ts"]
    .concat(PICTURES.map((type) => `*.${type}`))
    .flatMap((name) => [`:(glob)apps/**/${name}`, `:(glob)packages/**/${name}`]),
  ":(glob)assets/**",
  ":(glob)apps/*/src/i18n/translations/en.json",
  "apps/marketing/src/i18n/en.ts",
  "packages/shared/src/themePalettes.ts",
  "apps/desktop/gnome-extension/captureFeedback.js",
  ":(glob,exclude)**/*.test.*",
  ":(glob,exclude)**/*.spec.*",
  ":(glob,exclude)**/*.story.*",
  ":(glob,exclude)**/test/**",
];
const PICTURE = new RegExp(`\\.(${PICTURES.join("|")})$`);
const CATALOG = /\/i18n\/(translations\/en\.json|en\.ts)$/;
const UPSTREAM = "pingdotgg/t3code";
const SYNC_LEDGER = ".agents/skills/upstream-sync/ledger/";
const IMAGE =
  /!\[[^\]]*\]\(https:\/\/[^)\s]+\)|<(?:img|video)\b[^>]*src="https:\/\/[^"]+"|https:\/\/github\.com\/user-attachments\/assets\/\S+/;

/** Changed lines per file from a `-U0` patch, or the hashes for a picture, which has no lines. */
function changedLines(patch) {
  const files = new Map();
  let file = "";
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = line.slice(line.lastIndexOf(" b/") + 3);
      inHunk = false;
      if (!files.has(file)) files.set(file, []);
    } else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk ? /^[+-]/.test(line) : line.startsWith("index ") && PICTURE.test(file))
      files.get(file).push(line);
  }
  return files;
}

/** Texts added to the English catalogs. Reordering, renaming a key or a comment adds none. */
function addedWording(files) {
  const text = (line) =>
    !/["'`]/.test(line)
      ? ""
      : line
          .slice(1)
          .trim()
          .replace(/^(\/\/|\/?\*).*/, "")
          .replace(/^("[^"]*"|\w+)\s*:\s*/, "")
          .replace(/,$/, "");
  return [...files].flatMap(([file, lines]) => {
    if (!CATALOG.test(file)) return [];
    const removed = new Set(lines.filter((line) => line[0] === "-").map(text));
    return lines
      .filter((line) => line[0] === "+")
      .map(text)
      .filter((added) => added && !removed.has(added));
  });
}

function reviewSection(body) {
  const text = body.replace(/<!--[\s\S]*?-->/g, "").replace(/\r/g, "");
  return text.match(/^#{2,3}\s+UI review:?\s*$([\s\S]*?)(?=^##?\s|$(?![\s\S]))/im)?.[1] ?? "";
}

const LABEL =
  /^(?:[-*+>#\s]|\d+\.\s|\[[ x]\])*(Before|After|Phone|Data shown|Reader|Since then|Five seconds|Verdict|No visible change)\**\s*:\**(.*)$/i;

/** The first line with a label starts its answer; a repeated label is part of the answer above it. */
function readFields(section) {
  const fields = new Map();
  let current;
  for (const line of section.split("\n")) {
    const match = line.match(LABEL);
    if (match && !fields.has(match[1].toLowerCase()))
      fields.set((current = match[1].toLowerCase()), [match[2]]);
    else if (current) fields.get(current).push(line);
  }
  return (name, lines) => (fields.get(name.toLowerCase()) ?? []).slice(0, lines).join("\n").trim();
}

/** `filesAt(commit)`: the PR's UI changes as they were at that commit, undefined if it is unknown. */
function evaluate({ files, body, filesAt }) {
  if (files.size === 0) return { ok: true, message: "No UI file changed." };
  const wording = addedWording(files);
  const field = readFields(reviewSection(body));
  const verdict = field("Verdict", 1).replace(/[*_`]/g, "");
  const wayOut = field("No visible change", 1)
    .replace(/^<why>/, "")
    .match(/\w.*/)?.[0];
  if (wayOut && wording.length === 0 && !verdict)
    return { ok: true, message: `Author says there is nothing to see: ${wayOut}` };

  const problems = [];
  if (wayOut)
    problems.push(
      `"No visible change" cannot ${verdict ? "sit beside a verdict" : "cover text added to a translation file"}.`,
    );
  for (const name of ["Before", "After", "Phone"]) {
    const value = field(name);
    if (IMAGE.test(value) || (name !== "After" && /^\W*none\W+\w/i.test(value))) continue;
    problems.push(`${name}: ${name === "After" ? "an image" : 'an image, or "none: <why>"'}.`);
  }
  if (!field("Data shown")) problems.push("Data shown: which records and states the images show.");
  if (!field("Five seconds"))
    problems.push("Five seconds: the reader's own words for what the screen asks of them.");
  if (!/^pass(ed)?[.!]?\s*$/i.test(verdict)) problems.push('Verdict: "pass" and nothing else.');
  if (/^\W*verdict\W*:/im.test(field("Verdict"))) problems.push("Verdict: give one, not several.");

  const known = (name) =>
    (field(name).match(/\b[0-9a-f]{7,40}\b/g) ?? [])
      .map((commit) => ({ commit, files: filesAt(commit) }))
      .filter((seen) => seen.files);
  const isCurrent = (seen) => JSON.stringify([...seen.files]) === JSON.stringify([...files]);
  const seen = known("Reader");
  if (seen.length === 0)
    problems.push(
      "Reader: who read it without having built it, and the full id of the pushed commit they saw.",
    );
  else if (!seen.some(isCurrent)) {
    const read = new Set(seen.flatMap((review) => addedWording(review.files)));
    if (wording.some((text) => !read.has(text)))
      problems.push(`Reader: text was added after ${seen[0].commit}. Ask a new reader.`);
    else if (
      !/[a-z]{2}/i.test(field("Since then").replace(/\b[0-9a-f]{7,40}\b/g, "")) ||
      !known("Since then").some(isCurrent)
    )
      problems.push(
        `Reader: UI files changed after ${seen[0].commit}. Ask a new reader, or if none of it can be seen add "Since then: <full id of the latest commit>, <why nothing visible changed>".`,
      );
  }

  if (problems.length === 0) return { ok: true, message: "UI review recorded." };
  const names = [...files.keys()];
  return {
    ok: false,
    message: [
      `This PR changes ${names.length} UI file(s): ${names.slice(0, 5).join(", ")}${names.length > 5 ? ", …" : ""}`,
      ...(wording.length > 0 || verdict
        ? []
        : [
            'If a person can see no difference, write "No visible change: <why>" under "## UI review".',
          ]),
      'The "## UI review" section (docs/internals/19_ui-bar.md) needs, as "- Label: value" lines:',
      ...problems.map((problem) => `- ${problem}`),
      "Edit the PR text; Check then reads it again by itself.",
    ].join("\n"),
  };
}

function run(command, ...args) {
  return execFileSync(command, args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

const succeeds = (...args) => {
  try {
    run(...args);
    return true;
  } catch {
    return false;
  }
};

/** The commit of upstream's main that this PR brings in, named by the ledger an upstream sync adds. */
function upstreamCommit(base, head, isUpstream) {
  const added = run(
    "git",
    "diff",
    "--name-only",
    "--diff-filter=A",
    `${base}...${head}`,
    "--",
    SYNC_LEDGER,
  );
  return added
    .split("\n")
    .filter((file) => file.endsWith(".md"))
    .map(
      (file) =>
        run("git", "show", `${head}:${file}`).match(/^- Upstream: .* at ([0-9a-f]{40})$/m)?.[1],
    )
    .find((commit) => commit && isUpstream(commit));
}

/** GitHub's API fails now and then; a check that blocks every merge should not fail with it. */
function gh(...args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    } catch (error) {
      if (attempt === 3 || error.stderr?.includes("HTTP 404")) throw error;
    }
  }
}

const isOnUpstreamMain = (commit) => {
  try {
    const status = gh("api", `repos/${UPSTREAM}/compare/${commit}...main`, "--jq", ".status");
    return ["ahead", "identical"].includes(status.trim());
  } catch (error) {
    if (error.stderr?.includes("HTTP 404")) return false;
    throw error;
  }
};

function checkCommits({ body, base, head, isUpstream = isOnUpstreamMain }) {
  const isKnown = (commit) =>
    succeeds("git", "cat-file", "-e", `${commit}^{commit}`) ||
    succeeds("git", "fetch", "--quiet", "--no-tags", "origin", commit);
  isKnown(head);
  const upstream = upstreamCommit(base, head, isUpstream);
  const patch = ["-U0", "--no-renames", "--no-color", "--no-ext-diff"];
  const uiChanges = (tip) =>
    changedLines(
      upstream
        ? run(
            "git",
            "log",
            "-p",
            "--format=",
            "--no-merges",
            ...patch,
            tip,
            "--not",
            base,
            upstream,
            "--",
            ...PATHSPECS,
          )
        : run("git", "diff", ...patch, `${base}...${tip}`, "--", ...PATHSPECS),
    );
  return evaluate({
    files: uiChanges(head),
    body,
    filesAt: (commit) => (isKnown(commit) ? uiChanges(commit) : undefined),
  });
}

module.exports = { checkCommits, evaluate, changedLines };

if (require.main === module) {
  const pr = JSON.parse(gh("pr", "view", process.argv[2], "--json", "body,baseRefName,headRefOid"));
  // Not GitHub's baseRefOid: it can lag behind a merge of main, and main's own UI would then count.
  const base = `refs/remotes/origin/${pr.baseRefName}`;
  run("git", "fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${pr.baseRefName}:${base}`);
  const result = checkCommits({ body: pr.body, base, head: pr.headRefOid });
  console.log(result.message);
  if (!result.ok) {
    console.log("::error title=UI review::See the log for what the UI review section still needs.");
    process.exitCode = 1;
  }
}
