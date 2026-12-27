// Fails a PR that changes visible UI without the review docs/internals/19_ui-bar.md asks for.
// By hand: node .github/scripts/ui-review.cjs <pr number>
const { execFileSync } = require("node:child_process");

const PICTURES = ["svg", "png", "webp", "jpg", "jpeg", "gif", "avif", "ico", "icns"];
const PATHSPECS = [
  ...PICTURES.flatMap((type) => [
    `:(glob)apps/**/*.${type}`,
    `:(glob)packages/**/*.${type}`,
    `:(glob)assets/**/*.${type}`,
  ]),
  ":(glob)apps/**/*.tsx",
  ":(glob)apps/**/*.css",
  ":(glob)apps/**/*.astro",
  ":(glob)apps/**/*.html",
  ":(glob)packages/**/*.tsx",
  ":(glob)packages/**/*.css",
  ":(glob)apps/*/src/i18n/translations/en.json",
  "apps/marketing/src/i18n/en.ts",
  "packages/shared/src/themePalettes.ts",
  "apps/desktop/gnome-extension/captureFeedback.js",
  ":(glob,exclude)**/*.test.*",
  ":(glob,exclude)**/*.spec.*",
  ":(glob,exclude)**/*.story.*",
  ":(glob,exclude)**/test/**",
];
const SYNC_LEDGER = ".agents/skills/upstream-sync/ledger/";
const CATALOG = /\/i18n\/(translations\/en\.json|en\.ts)$/;
const PICTURE = new RegExp(`\\.(${PICTURES.join("|")})$`);
const NOT_CODE = new RegExp(
  `^\\s*($|//|/?\\*|(import\\b|\\} from ")(?!.*\\.(css|${PICTURES.join("|")})["?]))`,
);
// What a picture could show: markup, a prop on its own line, a block or component shown on a condition, plain text, or a
// string that is not just being compared.
const DRAWN = [
  /(^|[^\w.)\]])<\/?[A-Za-z>]|(^|\s)[A-Za-z-]+=[{"]/,
  /^\s*\{.*(&&|\?)\s*\(?\s*$/,
  /\breturn null\b/,
  /^\s*[A-Z][\w '’.!?()-]*$/,
  /["'`]/,
];
const COMPARED = /[!=]==?\s*(["'])[^"']*\1|\bcase\s+(["'])[^"']*\2/g;
const IMAGE =
  /!\[[^\]]*\]\(https:\/\/[^)\s]+\)|<(?:img|video)\b[^>]*src="https:\/\/[^"]+"|https:\/\/github\.com\/user-attachments\/assets\/\S+/;

/** Changed lines per file from `git diff -U0`, or the changed hashes for a picture. */
function changedLines(diff) {
  const files = new Map();
  let current = [];
  let file = "";
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = [];
      inHunk = false;
      files.set(line.slice(line.lastIndexOf(" b/") + 3), current);
      file = line;
    } else if (line.startsWith("index ") && PICTURE.test(file)) current.push(line);
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && /^[+-]/.test(line)) current.push(line);
  }
  return files;
}

function visibleChanges(files) {
  const visible = [];
  let newWording = false;
  for (const [file, lines] of files) {
    if (CATALOG.test(file)) {
      const text = (line) =>
        line
          .slice(1)
          .trim()
          .replace(/^(\/\/|\/?\*).*/, "")
          .replace(/^("[^"]*"|\w+)\s*:\s*/, "")
          .replace(/,$/, "");
      const removed = new Set(lines.filter((line) => line[0] === "-").map(text));
      const added = lines.filter(
        (line) => line[0] === "+" && text(line) && !removed.has(text(line)),
      );
      if (added.length > 0) {
        newWording = true;
        visible.push(file);
      }
    } else if (!file.endsWith(".tsx") || lines.some((line) => !NOT_CODE.test(line.slice(1)))) {
      visible.push(file);
    }
  }
  return { visible, newWording };
}

/** What a reader's pictures depend on, so a logic fix does not make their review stale. */
function drawnLines(files) {
  const isDrawn = (line) => {
    const code = line.slice(1).replace(COMPARED, "");
    return !NOT_CODE.test(line.slice(1)) && DRAWN.some((pattern) => pattern.test(code));
  };
  return JSON.stringify(
    visibleChanges(files)
      .visible.map((file) => [
        file,
        file.endsWith(".tsx") ? files.get(file).filter(isDrawn) : files.get(file),
      ])
      .filter(([, lines]) => lines.length > 0),
  );
}

function reviewSection(body) {
  const text = body.replace(/<!--[\s\S]*?-->/g, "").replace(/\r/g, "");
  return text.match(/^#{2,3}\s+UI review:?\s*$([\s\S]*?)(?=^##?\s|$(?![\s\S]))/im)?.[1] ?? "";
}

const LABEL =
  /^(?:[-*+>#\s]|\d+\.\s|\[[ x]\])*(Before|After|Phone|Data shown|Reader|Five seconds|Verdict|No visible change)\**\s*:\**(.*)$/i;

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

/** `isCurrent(commit)`: is the PR's UI still what it was at that commit? Undefined if unknown. */
function evaluate({ files, upstreamSync, body, isCurrent }) {
  if (upstreamSync)
    return { ok: true, message: "Upstream sync: upstream's screens are not reviewed here." };
  const { visible, newWording } = visibleChanges(files);
  if (visible.length === 0) return { ok: true, message: "No visible UI change." };

  const field = readFields(reviewSection(body));
  const verdict = field("Verdict", 1).replace(/[*_`]/g, "");
  const wayOut = field("No visible change").match(/^[^\s<].{9,}/)?.[0];
  if (wayOut && !newWording && !verdict)
    return { ok: true, message: `Author says there is nothing to see: ${wayOut}` };

  const problems = [];
  if (wayOut)
    problems.push(
      `"No visible change" cannot ${newWording ? "cover new wording" : "sit beside a verdict"}.`,
    );
  const none = /^\W*none\W+\w.{4,}/i;
  for (const name of ["Before", "After", "Phone"]) {
    const value = field(name);
    if (IMAGE.test(value) || (name !== "After" && none.test(value))) continue;
    problems.push(`${name}: ${name === "After" ? "an image" : 'an image, or "none: <why>"'}.`);
  }
  if (field("Data shown").length < 20)
    problems.push("Data shown: which records and states the images show.");
  if (field("Five seconds").length < 40)
    problems.push("Five seconds: the reader's own words for what the screen asks of them.");
  const reader = field("Reader");
  const commits = reader.match(/\b[0-9a-f]{7,40}\b/g) ?? [];
  const states = commits.map((commit) => isCurrent(commit));
  if (commits.length === 0)
    problems.push("Reader: who read it without having built it, and the commit they saw.");
  else if (states.includes(false) && !states.includes(true))
    problems.push(
      `Reader: what the UI draws changed after ${commits[states.indexOf(false)]}. Ask a new reader.`,
    );
  else if (!states.includes(true))
    problems.push(
      `Reader: commit ${commits.join(", ")} is unknown. Give the full 40-character id of a pushed commit.`,
    );
  if (!/^pass(ed)?[.!]?\s*$/i.test(verdict)) problems.push('Verdict: "pass" and nothing else.');

  return {
    ok: problems.length === 0,
    message:
      problems.length === 0
        ? `UI review recorded for ${commits[states.indexOf(true)]}.`
        : [
            `This PR changes ${visible.length} UI file(s): ${visible.slice(0, 5).join(", ")}${visible.length > 5 ? ", …" : ""}`,
            'Its "## UI review" section (docs/internals/19_ui-bar.md) still needs, as "- Label: value" lines:',
            ...problems.map((problem) => `- ${problem}`),
            ...(newWording
              ? []
              : [
                  'If a person can see no difference, write "No visible change: <why>" there instead.',
                ]),
            "Edit the PR text; Check then reads it again by itself.",
          ].join("\n"),
  };
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function uiDiff(base, head) {
  return changedLines(
    git(
      "diff",
      "-U0",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      `${base}...${head}`,
      "--",
      ...PATHSPECS,
    ),
  );
}

function checkPullRequest(number) {
  const pr = JSON.parse(
    execFileSync("gh", ["pr", "view", number, "--json", "body,baseRefOid,headRefOid"], {
      encoding: "utf8",
    }),
  );
  return checkCommits({ body: pr.body, base: pr.baseRefOid, head: pr.headRefOid });
}

function checkCommits({ body, base, head }) {
  const fetchMissing = (commit) => {
    try {
      git("cat-file", "-e", `${commit}^{commit}`);
    } catch {
      execFileSync("git", ["fetch", "--quiet", "--no-tags", "origin", commit], { stdio: "ignore" });
    }
  };
  [base, head].forEach(fetchMissing);
  const files = uiDiff(base, head);
  return evaluate({
    files,
    upstreamSync: mergesUpstream(base, head),
    body,
    isCurrent: (commit) => {
      let then;
      try {
        fetchMissing(commit);
        then = uiDiff(base, commit);
      } catch {
        return undefined;
      }
      return drawnLines(then) === drawnLines(files);
    },
  });
}

/** A sync adds a dated ledger, and the upstream commit it names arrives with the PR. */
function mergesUpstream(base, head) {
  const added = git(
    "diff",
    "--name-only",
    "--diff-filter=A",
    `${base}...${head}`,
    "--",
    SYNC_LEDGER,
  );
  const contains = (tip, commit) => {
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", commit, tip], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  return added
    .split("\n")
    .filter((file) => /\/\d{4}-\d{2}-\d{2}\.md$/.test(file))
    .some((file) => {
      const commit = git("show", `${head}:${file}`).match(
        /^- Upstream: .* at ([0-9a-f]{40})$/m,
      )?.[1];
      return commit !== undefined && contains(head, commit) && !contains(base, commit);
    });
}

module.exports = { checkCommits, evaluate, changedLines, drawnLines };

if (require.main === module) {
  const result = checkPullRequest(process.argv[2]);
  console.log(result.message);
  if (!result.ok) {
    console.log("::error title=UI review::See the log for what the UI review section still needs.");
    process.exitCode = 1;
  }
}
