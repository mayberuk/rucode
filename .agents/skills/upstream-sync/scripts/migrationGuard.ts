import { git } from "./register.ts";

const SERVER = "apps/server/src";
const MANIFEST = `${SERVER}/persistence/Migrations.ts`;
const MIGRATIONS = `${SERVER}/persistence/Migrations/`;
const FORK_SCHEMA = `${SERVER}/persistence/ForkSchema/`;
/** The usage ledger is its own database file, so its steps never meet upstream's numbers. */
const SEPARATE_DATABASE = `${SERVER}/usage/ledger/`;

const NUMBERED = /\/\d+_[^/]+(?<!\.test)\.ts$/;
const TEST_SUPPORT = /\.(?:test|testkit|fixture)\.ts$/;
const SCHEMA_CHANGE =
  /\b(?:create|alter|drop)\s+(?:temp(?:orary)?\s+)?(?:virtual\s+)?(?:unique\s+)?(?:table|index|trigger|view)\b/i;
const OWN_LEDGER = /\b\w*Migrator\.(?:make|run|layer|from\w+)\b|\binsert\s.*effect_sql_migrations/i;

const HOW = `add tables, indexes and columns in ${FORK_SCHEMA} instead`;

function manifestAt(top: string, ref: string): readonly string[] | undefined {
  const shown = git(top, ["show", `${ref}:${MANIFEST}`], [0, 128]);
  if (shown.status !== 0) return undefined;
  return Array.from(
    shown.stdout.matchAll(/^\s*\[\s*(\d+),\s*"([^"]+)"/gm),
    (match) => `${match[1]}_${match[2]}`,
  );
}

function numberedFilesAt(top: string, ref: string): readonly string[] {
  return git(top, ["ls-tree", "--name-only", "-z", ref, "--", MIGRATIONS])
    .stdout.split("\0")
    .filter((path) => NUMBERED.test(path));
}

function addedLines(top: string, from: string): ReadonlyArray<{ path: string; line: string }> {
  const added: Array<{ path: string; line: string }> = [];
  let path = "";
  const diff = git(top, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-renames",
    "--no-color",
    "--no-ext-diff",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "-U0",
    from,
    "HEAD",
    "--",
    SERVER,
    "packages",
  ]).stdout;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) path = line.slice("+++ b/".length);
    else if (line.startsWith("+")) added.push({ path, line: line.slice(1) });
  }
  return added;
}

const difference = (left: readonly string[], right: readonly string[]) =>
  left.filter((entry) => !right.includes(entry));

/**
 * What the fork does to the database outside `ForkSchema/`. The migrator only runs ids above the
 * highest recorded one, so a fork step under a number upstream uses later masks upstream's step
 * without an error. Undefined when neither side has the server's migrations.
 */
export function forkMigrationProblems(input: {
  top: string;
  upstreamPin: string;
}): readonly string[] | undefined {
  const { top, upstreamPin } = input;
  const theirs = manifestAt(top, upstreamPin);
  const ours = manifestAt(top, "HEAD");
  if (theirs === undefined && ours === undefined) return undefined;
  if (!theirs?.length || !ours?.length) {
    return [`no migration list found in ${MANIFEST}: point this check at its new place`];
  }

  const theirFiles = numberedFilesAt(top, upstreamPin);
  const ourFiles = numberedFilesAt(top, "HEAD");
  const newFiles = difference(ourFiles, theirFiles);
  const problems = [
    ...difference(ours, theirs).map((entry) => `${entry} is not upstream's; ${HOW}`),
    ...difference(theirs, ours).map((entry) => `upstream's ${entry} is missing from the list`),
    ...newFiles.map((path) => `${path} is not upstream's; ${HOW}`),
    ...difference(theirFiles, ourFiles).map((path) => `upstream's ${path} is missing`),
  ];

  const bypasses = new Set(
    addedLines(top, upstreamPin)
      .filter(
        ({ path, line }) =>
          path.endsWith(".ts") &&
          !TEST_SUPPORT.test(path) &&
          !path.startsWith(FORK_SCHEMA) &&
          !path.startsWith(SEPARATE_DATABASE) &&
          !newFiles.includes(path) &&
          (SCHEMA_CHANGE.test(line) || OWN_LEDGER.test(line)),
      )
      .map(({ path }) => path),
  );
  problems.push(
    ...Array.from(bypasses, (path) => `${path} changes the database schema itself; ${HOW}`),
  );
  return problems;
}
