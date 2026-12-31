// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- runs as plain `node` from the repo root, where `effect` does not resolve; console is this command-line script's output.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  DEFAULT_REGISTER,
  git,
  GitCommandError,
  RegisterInputError,
  resolveCommit,
  splitCells,
} from "./register.ts";

export const GUARDS_SECTION = "## Required behaviours";
export const GUARDS_HEADER = "| Behaviour | Register row | Test file | Test title | Table rows |";
const DIVIDER = "| --- | --- | --- | --- | --- |";

export interface GuardEntry {
  behaviour: string;
  row: string;
  file: string;
  title: string;
  rowMarkers: readonly string[];
  line: number;
}

export type GuardProblem =
  | "file-missing"
  | "title-missing"
  | "row-missing"
  | "newly-skipped"
  | "conflicted";

export interface GuardFinding {
  guard: GuardEntry;
  problem: GuardProblem;
  detail: string;
}

function codeSpan(cell: string) {
  const match = /^(`+)(?!`)(.+?)(?<!`)\1(?!`)/.exec(cell);
  if (!match) return undefined;
  const value = match[2]!;
  const text =
    value.startsWith(" ") && value.endsWith(" ") && value.trim() ? value.slice(1, -1) : value;
  return { text, rest: cell.slice(match[0].length) };
}

function rowMarkers(cell: string): string[] | undefined {
  if (cell === "-") return [];
  const markers: string[] = [];
  let remaining = cell;
  while (remaining) {
    const span = codeSpan(remaining);
    if (!span?.text.trim()) return undefined;
    markers.push(span.text);
    if (!span.rest) return markers;
    const separator = /^\s*<br>\s*/.exec(span.rest);
    if (!separator) return undefined;
    remaining = span.rest.slice(separator[0].length);
  }
  return undefined;
}

export function hasGuardsSection(text: string): boolean {
  return text.split(/\r?\n/).includes(GUARDS_SECTION);
}

export function parseGuards(text: string): readonly GuardEntry[] {
  const lines = text.split(/\r?\n/);
  const section = lines.indexOf(GUARDS_SECTION);
  if (section === -1) throw new RegisterInputError(`register has no ${GUARDS_SECTION}`);
  let index = section + 1;
  while (index < lines.length - 1 && lines[index]?.trim() === "") index += 1;
  if (lines[index] === "<!-- prettier-ignore -->") index += 1;
  if (lines[index] !== GUARDS_HEADER) {
    throw new RegisterInputError(`register line ${index + 1}: expected header ${GUARDS_HEADER}`);
  }
  index += 1;
  if (lines[index] !== DIVIDER) {
    throw new RegisterInputError(`register line ${index + 1}: expected divider ${DIVIDER}`);
  }

  const guards: GuardEntry[] = [];
  const seen = new Set<string>();
  for (index += 1; lines[index]?.startsWith("|"); index += 1) {
    const line = lines[index]!;
    const fail = (problem: string) =>
      new RegisterInputError(`register line ${index + 1}: ${problem}`);
    if (!line.endsWith("|")) throw fail("expected a guard table row");
    const cells = splitCells(line.slice(1, -1));
    if (cells.length !== 5) throw fail(`expected 5 cells, found ${cells.length}`);
    const [behaviour, row, fileCell, titleCell, markersCell] = cells as [
      string,
      string,
      string,
      string,
      string,
    ];
    const file = codeSpan(fileCell);
    const path = file && NodePath.posix.normalize(file.text);
    if (
      !file?.text.trim() ||
      file.rest ||
      !path ||
      path === ".." ||
      path.startsWith("../") ||
      NodePath.posix.isAbsolute(path)
    ) {
      throw fail("Test file needs one code span containing a repo-relative path");
    }
    const title = codeSpan(titleCell);
    if (!title?.text.trim() || title.rest) throw fail("Test title needs one non-empty code span");
    const markers = rowMarkers(markersCell);
    if (!markers) throw fail("Table rows needs - or code spans separated by <br>");
    const key = JSON.stringify([path, title.text]);
    if (seen.has(key)) throw fail(`duplicate guard for ${file.text} › ${title.text}`);
    seen.add(key);
    guards.push({
      behaviour,
      row,
      file: file.text,
      title: title.text,
      rowMarkers: markers,
      line: index + 1,
    });
  }
  return guards;
}

export function guardCaseCount(guards: readonly GuardEntry[]): number {
  return guards.reduce((count, guard) => count + Math.max(1, guard.rowMarkers.length), 0);
}

const SOURCE_TOKEN =
  /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`|[$\p{ID_Continue}]+|\S/gu;
const IDENTIFIER = /^[$\p{ID_Start}][$\p{ID_Continue}]*$/u;
const SKIP_FAMILY = new Set(["skip", "skipIf", "runIf", "todo", "fails", "only"]);
const CASE_FACTORIES = new Set(["each", "for", "layer", "skipIf", "runIf"]);

interface SourceToken {
  text: string;
  start: number;
}

interface CaseHead {
  start: number;
  title: string | undefined;
  modifiers: readonly string[];
}

interface TestCase {
  span: string;
  modifiers: readonly string[];
}

function caseHead(
  source: string,
  tokens: readonly SourceToken[],
  closeParen: ReadonlyMap<number, number>,
  index: number,
): CaseHead | undefined {
  const modifiers: string[] = [];
  let member = "";
  let cursor = index + 1;
  for (;;) {
    const token = tokens[cursor];
    if (!token) return undefined;
    const next = tokens[cursor + 1]?.text ?? "";
    if (token.text === "." && IDENTIFIER.test(next)) {
      member = next;
      if (SKIP_FAMILY.has(member) && member !== "skipIf" && member !== "runIf") {
        modifiers.push(`.${member}`);
      }
      cursor += 2;
    } else if ((member === "each" || member === "for") && token.text.startsWith("`")) {
      member = "";
      cursor += 1;
    } else if (token.text === "(") {
      const close = closeParen.get(cursor);
      const after = close === undefined ? undefined : tokens[close + 1]?.text;
      if (close !== undefined && (after === "(" || (after === "." && CASE_FACTORIES.has(member)))) {
        if (member === "skipIf" || member === "runIf") {
          modifiers.push(`.${member}${source.slice(token.start, tokens[close]!.start + 1)}`);
        }
        member = "";
        cursor = close + 1;
        continue;
      }
      if (CASE_FACTORIES.has(member)) return undefined;
      const delimiter = tokens[cursor + 2]?.text;
      const title =
        /^["'`]/.test(next) && (delimiter === "," || delimiter === ")")
          ? next.slice(1, -1)
          : undefined;
      return { start: tokens[index]!.start, title, modifiers };
    } else {
      return undefined;
    }
  }
}

function analyzeSource(source: string) {
  const tokens: SourceToken[] = [];
  for (const match of source.matchAll(SOURCE_TOKEN)) {
    const text = match[0];
    if (!text.startsWith("//") && !text.startsWith("/*")) {
      tokens.push({ text, start: match.index });
    }
  }
  const closeParen = new Map<number, number>();
  const openings: number[] = [];
  let skipCount = 0;
  let onlyCount = 0;
  for (const [index, { text }] of tokens.entries()) {
    if (text === "(") openings.push(index);
    if (text === ")") {
      const open = openings.pop();
      if (open !== undefined) closeParen.set(open, index);
    }
    if (tokens[index - 1]?.text === "." && SKIP_FAMILY.has(text)) {
      skipCount += 1;
      if (text === "only") onlyCount += 1;
    }
  }

  const cases = new Map<string, TestCase>();
  let previous: CaseHead | undefined;
  const finish = (end: number) => {
    if (previous?.title !== undefined && !cases.has(previous.title)) {
      cases.set(previous.title, {
        span: source.slice(previous.start, end),
        modifiers: previous.modifiers,
      });
    }
  };
  for (const [index, { text }] of tokens.entries()) {
    if ((text !== "it" && text !== "test") || tokens[index - 1]?.text === ".") continue;
    const head = caseHead(source, tokens, closeParen, index);
    if (head) {
      finish(head.start);
      previous = head;
    }
  }
  finish(source.length);
  return { cases, skipCount, onlyCount };
}

type TestSource = ReturnType<typeof analyzeSource>;

function sourceReader(read: (file: string) => string | undefined) {
  const cache = new Map<string, TestSource | undefined>();
  return (file: string) => {
    if (!cache.has(file)) {
      const source = read(file);
      cache.set(file, source === undefined ? undefined : analyzeSource(source));
    }
    return cache.get(file);
  };
}

/** A new case with a condition of its own, such as "not on Windows", hides no guarded case. */
function conditionsOfNewCases(base: TestSource | undefined, target: TestSource | undefined) {
  if (!base || !target) return 0;
  return [...target.cases]
    .filter(([title]) => !base.cases.has(title))
    .flatMap(([, testCase]) => testCase.modifiers)
    .filter((modifier) => /^\.(?:skipIf|runIf)\(/.test(modifier)).length;
}

function locateGuard(guard: GuardEntry, source: TestSource | undefined): TestCase | GuardFinding {
  if (!source) return { guard, problem: "file-missing", detail: "test file is missing" };
  const testCase = source.cases.get(guard.title);
  if (!testCase) return { guard, problem: "title-missing", detail: "test title is missing" };
  const missing = guard.rowMarkers.find((marker) => !testCase.span.includes(marker));
  if (missing !== undefined) {
    return {
      guard,
      problem: "row-missing",
      detail: `table row marker is missing (${missing})`,
    };
  }
  return testCase;
}

export function evaluateGuards(input: {
  guards: readonly GuardEntry[];
  readBase: (file: string) => string | undefined;
  readTarget: (file: string) => string | undefined;
  conflicted?: ReadonlySet<string>;
}): readonly GuardFinding[] {
  const readBase = sourceReader(input.readBase);
  const readTarget = sourceReader(input.readTarget);
  const findings: GuardFinding[] = [];
  for (const guard of input.guards) {
    if (input.conflicted?.has(NodePath.posix.normalize(guard.file))) {
      findings.push({ guard, problem: "conflicted", detail: "path conflicts in the trial merge" });
      continue;
    }
    const target = readTarget(guard.file);
    const found = locateGuard(guard, target);
    if ("problem" in found) {
      findings.push(found);
      continue;
    }
    const base = readBase(guard.file);
    const baseline = base?.cases.get(guard.title)?.modifiers ?? [];
    const added = found.modifiers.find((modifier) => !baseline.includes(modifier));
    const baseCount = base?.skipCount ?? 0;
    const targetCount = (target?.skipCount ?? 0) - conditionsOfNewCases(base, target);
    const baseOnlyCount = base?.onlyCount ?? 0;
    const targetOnlyCount = target?.onlyCount ?? 0;
    if (added !== undefined) {
      findings.push({
        guard,
        problem: "newly-skipped",
        detail: `test call gained or changed ${added.split("(")[0]}`,
      });
    } else if (targetCount > baseCount) {
      findings.push({
        guard,
        problem: "newly-skipped",
        detail: `file has more skip-family tokens (${baseCount} → ${targetCount})`,
      });
    } else if (targetOnlyCount > baseOnlyCount) {
      findings.push({
        guard,
        problem: "newly-skipped",
        detail: `file has more .only tokens (${baseOnlyCount} → ${targetOnlyCount})`,
      });
    }
  }
  return findings;
}

function trialMerge(cwd: string, upstream: string) {
  const trial = git(
    cwd,
    [
      "-c",
      "core.quotePath=false",
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      "HEAD",
      upstream,
    ],
    [0, 1],
  );
  const [target, ...paths] = trial.stdout.split("\n").filter(Boolean);
  if (!target) throw new GitCommandError("git merge-tree did not report a tree");
  return { target, conflicted: new Set(trial.status === 1 ? paths : []) };
}

function blobReader(cwd: string, tree: string) {
  const cache = new Map<string, string | undefined>();
  return (file: string) => {
    const path = NodePath.posix.normalize(file);
    if (!cache.has(path)) {
      const entry = git(cwd, [
        "--literal-pathspecs",
        "ls-tree",
        "--full-tree",
        "--format=%(objecttype)",
        tree,
        "--",
        path,
      ]);
      const content =
        entry.stdout.trim() === "blob" ? git(cwd, ["show", `${tree}:${path}`]).stdout : undefined;
      cache.set(path, content);
    }
    return cache.get(path);
  };
}

const USAGE = `Usage:
  node .agents/skills/upstream-sync/scripts/guards.ts check [--base <ref>] [--upstream <ref>] [--register <path>] [--json]
  node .agents/skills/upstream-sync/scripts/guards.ts --help

--base defaults to HEAD, or to its first parent when checking a merge commit without --upstream.
--register defaults to ${DEFAULT_REGISTER} under the repository top.
With --upstream, check the trial merge tree without touching the working tree. Otherwise, check HEAD.
Exit codes: 0 all guards hold, 1 git failed, 2 invalid input, 3 guards need attention.`;

function runCheck(args: readonly string[]): number {
  const { values } = NodeUtil.parseArgs({
    args: [...args],
    options: {
      base: { type: "string" },
      upstream: { type: "string" },
      register: { type: "string" },
      json: { type: "boolean" },
    },
    strict: true,
  });
  if (values.base === "") throw new RegisterInputError("--base needs a ref");
  if (values.upstream === "") throw new RegisterInputError("--upstream needs a ref");
  if (values.register === "") throw new RegisterInputError("--register needs a path");

  const cwd = process.cwd();
  const top = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
  const register = values.register
    ? NodePath.resolve(cwd, values.register)
    : NodePath.join(top, DEFAULT_REGISTER);
  let text: string;
  try {
    text = NodeFS.readFileSync(register, "utf8");
  } catch (error) {
    throw new RegisterInputError(`cannot read register ${register}: ${(error as Error).message}`);
  }
  const guards = parseGuards(text);
  const head = resolveCommit(top, "HEAD");
  let base = head;
  if (values.base) {
    base = resolveCommit(top, values.base);
  } else if (!values.upstream) {
    const [, firstParent = head, secondParent] = git(top, [
      "rev-list",
      "--parents",
      "-n",
      "1",
      head,
    ])
      .stdout.trim()
      .split(" ");
    if (secondParent) base = firstParent;
  }
  const readBase = blobReader(top, base);
  const baseSource = sourceReader(readBase);
  for (const guard of guards) {
    const found = locateGuard(guard, baseSource(guard.file));
    if ("problem" in found) {
      throw new RegisterInputError(
        `register line ${guard.line}: ${guard.file} › ${guard.title}: ${found.problem} at base — ${found.detail}`,
      );
    }
  }

  const { target, conflicted } = values.upstream
    ? trialMerge(top, resolveCommit(top, values.upstream))
    : { target: head, conflicted: new Set<string>() };
  const findings =
    target === base
      ? []
      : evaluateGuards({ guards, readBase, readTarget: blobReader(top, target), conflicted });
  const status = findings.length === 0 ? "pass" : "fail";
  if (values.json) {
    console.log(JSON.stringify({ base, target, status, findings }));
  } else {
    const count = guardCaseCount(guards);
    if (status === "pass") {
      const files = new Set(guards.map((guard) => NodePath.posix.normalize(guard.file))).size;
      console.log(`${count} guarded case(s) in ${files} test file(s) hold`);
    } else {
      for (const { guard, problem, detail } of findings) {
        console.log(`${guard.file} › ${guard.title}: ${problem} — ${detail}`);
      }
      console.log(`${findings.length} of ${count} guarded case(s) need attention`);
    }
  }
  return status === "pass" ? 0 : 3;
}

function main(argv: readonly string[]): number {
  const [command, ...rest] = argv;
  try {
    if (command === "--help" || command === "-h" || rest.includes("--help")) {
      console.log(USAGE);
      return 0;
    }
    if (command === "check") return runCheck(rest);
    throw new RegisterInputError(
      command === undefined ? "missing command" : `unknown command "${command}"`,
    );
  } catch (error) {
    if (error instanceof GitCommandError) {
      console.error(error.message);
      return 1;
    }
    if (
      error instanceof RegisterInputError ||
      (error instanceof TypeError &&
        "code" in error &&
        String(error.code).startsWith("ERR_PARSE_ARGS"))
    ) {
      console.error(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
