// oxlint-disable effecttsgo/node-builtin-import -- drives real git in throwaway repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  evaluateGuards,
  guardCaseCount,
  GUARDS_HEADER,
  GUARDS_SECTION,
  hasGuardsSection,
  parseGuards,
  type GuardEntry,
} from "./guards.ts";
import { RegisterInputError } from "./register.ts";

const SCRIPT = NodePath.join(import.meta.dirname, "guards.ts");
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const REGISTER = "docs/operations/rucode-features.md";
const FILE = "test/launcher.test.ts";
const OTHER = "test/update.test.ts";
const TITLE = "keeps the launcher";
const SECTION = "## Required behaviours";
const HEADER = "| Behaviour | Register row | Test file | Test title | Table rows |";
const DIVIDER = "| --- | --- | --- | --- | --- |";
const GUARD: GuardEntry = {
  behaviour: "Launcher",
  row: "Keep the service",
  file: FILE,
  title: TITLE,
  rowMarkers: [],
  line: 5,
};
const PLAIN = 'it.effect("keeps the launcher", () => {});\n';
const OTHER_CASE = 'test("keeps the update", () => {});\n';
const TABLE = 'it.effect.each(["north", "south"] as const)("keeps the launcher", () => {});\n';
const TABLE_GUARD = { ...GUARD, rowMarkers: ['"north"', '"south"'] };
const OTHER_GUARD = { ...GUARD, file: OTHER, title: "keeps the update", line: 6 };

function guardRow({
  file = "`test/launcher.test.ts`",
  title = "`keeps the launcher`",
  markers = "-",
} = {}) {
  return `| Launcher | Keep the service | ${file} | ${title} | ${markers} |`;
}

function registerText(...rows: readonly string[]) {
  return [SECTION, "", "<!-- prettier-ignore -->", HEADER, DIVIDER, ...rows, ""].join("\n");
}

function evaluate(base: string | undefined, target: string | undefined, guard = GUARD) {
  const read = (file: string, source: string | undefined) => {
    expect(file).toBe(FILE);
    return source;
  };
  return evaluateGuards({
    guards: [guard],
    readBase: (file) => read(file, base),
    readTarget: (file) => read(file, target),
  });
}

function createRepo() {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "guards-")));
  const git = (...args: string[]) => {
    const result = NodeChildProcess.spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: GIT_ENV,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (file: string, content: string) => {
    const path = NodePath.join(dir, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  const commit = (subject: string, files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) write(file, content);
    git("add", "-A");
    git("commit", "-m", subject);
    return git("rev-parse", "HEAD");
  };
  const cli = (args: readonly string[], cwd = dir) => {
    const result = NodeChildProcess.spawnSync("node", [SCRIPT, ...args], {
      cwd,
      encoding: "utf8",
      env: GIT_ENV,
    });
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const dispose = () => NodeFS.rmSync(dir, { recursive: true, force: true });
  try {
    git("init", "-b", "upstream");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    git("config", "core.hooksPath", NodePath.join(dir, ".git", "no-hooks"));
  } catch (error) {
    dispose();
    throw error;
  }
  return { dir, git, write, commit, cli, [Symbol.dispose]: dispose };
}

function startFork(repo: ReturnType<typeof createRepo>, upstream: string) {
  repo.commit("Import upstream", { [FILE]: PLAIN + OTHER_CASE });
  repo.git("branch", "fork");
  const pin = repo.commit("Change the launcher test upstream", { [FILE]: upstream });
  repo.git("switch", "fork");
  const base = repo.commit("Register a fork guard", { [REGISTER]: registerText(guardRow()) });
  return { pin, base };
}

describe("parseGuards", () => {
  it("reads exact cells, escaped pipes, backticks, row markers and line numbers", () => {
    const text = [
      "# Features",
      "",
      registerText(
        guardRow({ title: "`uses a \\| pipe`" }),
        guardRow({
          file: "`test/update.test.ts`",
          title: "`` keeps `v2` ``",
          markers: '`"north"`<br>`"south"`',
        }),
        guardRow({ title: "`treats a space as part of the title  `" }),
      ),
      "| a row outside the table |",
    ].join("\r\n");

    expect(GUARDS_SECTION).toBe(SECTION);
    expect(GUARDS_HEADER).toBe(HEADER);
    expect(parseGuards(text)).toEqual([
      { ...GUARD, title: "uses a | pipe", line: 8 },
      { ...OTHER_GUARD, title: "keeps `v2`", rowMarkers: ['"north"', '"south"'], line: 9 },
      { ...GUARD, title: "treats a space as part of the title  ", line: 10 },
    ]);
  });

  it("detects the section heading even when its table is malformed", () => {
    expect(hasGuardsSection(`# Features\r\n${SECTION}\r\nwrong header`)).toBe(true);
    expect(hasGuardsSection(`${SECTION} notes\n### Required behaviours\n`)).toBe(false);
  });

  it("accepts an empty table and counts zero cases", () => {
    expect(parseGuards(registerText())).toEqual([]);
    expect(guardCaseCount([])).toBe(0);
  });

  it("counts a plain case, one marker, and multiple markers", () => {
    expect(guardCaseCount([GUARD, { ...OTHER_GUARD, rowMarkers: ["one"] }, TABLE_GUARD])).toBe(4);
  });

  it.each([
    ["a short row", "| Launcher | Keep the service | - |", /line 6.*5 cells.*3/],
    ["an extra cell", `${guardRow()} extra |`, /line 6.*5 cells.*6/],
    ["a missing closing pipe", guardRow().slice(0, -1), /line 6.*table row/],
    ["an empty file", guardRow({ file: "" }), /line 6.*Test file/],
    ["an unquoted file", guardRow({ file: FILE }), /line 6.*Test file/],
    ["an absolute file", guardRow({ file: "`/tmp/test.ts`" }), /line 6.*Test file/],
    ["a file outside the repository", guardRow({ file: "`../test.ts`" }), /line 6.*Test file/],
    ["two file spans", guardRow({ file: "`a.ts` `b.ts`" }), /line 6.*Test file/],
    ["an empty title", guardRow({ title: "" }), /line 6.*Test title/],
    ["an empty title span", guardRow({ title: "``" }), /line 6.*Test title/],
    ["an unquoted title", guardRow({ title: TITLE }), /line 6.*Test title/],
    ["an empty marker cell", guardRow({ markers: "" }), /line 6.*Table rows/],
    ["an unquoted marker", guardRow({ markers: "north" }), /line 6.*Table rows/],
    ["missing marker separation", guardRow({ markers: "`a` `b`" }), /line 6.*Table rows/],
    ["a missing marker after a separator", guardRow({ markers: "`a`<br>" }), /line 6.*Table rows/],
  ])("refuses %s with the row number", (_case, row, message) => {
    expect(() => parseGuards(registerText(row))).toThrow(RegisterInputError);
    expect(() => parseGuards(registerText(row))).toThrow(message);
  });

  it("refuses a missing section even if the table occurs under a different heading", () => {
    const text = [HEADER, DIVIDER, guardRow()].join("\n");
    expect(() => parseGuards(text)).toThrow(RegisterInputError);
    expect(() => parseGuards(text)).toThrow(/Required behaviours/);
  });

  it("refuses a header with even a whitespace difference", () => {
    expect(() => parseGuards(registerText().replace(HEADER, ` ${HEADER}`))).toThrow(
      /line 4.*header/,
    );
  });

  it("does not use a later section's table to fill in a missing header", () => {
    expect(() =>
      parseGuards(`${SECTION}\n\n## Adoption exceptions\n${HEADER}\n${DIVIDER}\n`),
    ).toThrow(/line 3.*header/);
  });

  it("refuses a missing divider", () => {
    expect(() => parseGuards(registerText(guardRow()).replace(`${DIVIDER}\n`, ""))).toThrow(
      /line 5.*divider/,
    );
  });

  it("refuses duplicate file and title pairs across different rows", () => {
    const duplicate = guardRow({ markers: "`marker`" }).replace("Launcher", "Other behaviour");
    expect(() => parseGuards(registerText(guardRow(), duplicate))).toThrow(RegisterInputError);
    expect(() => parseGuards(registerText(guardRow(), duplicate))).toThrow(
      /line 7.*duplicate.*test\/launcher\.test\.ts.*keeps the launcher/,
    );
    expect(() =>
      parseGuards(registerText(guardRow(), guardRow({ file: "`./test/launcher.test.ts`" }))),
    ).toThrow(/line 7.*duplicate.*\.\/test\/launcher\.test\.ts.*keeps the launcher/);
  });

  it("allows the same title in different files and different titles in one file", () => {
    const otherTitle = guardRow({ title: "`keeps the update`" });
    const otherFile = guardRow({ file: "`test/update.test.ts`" });
    expect(parseGuards(registerText(guardRow(), otherTitle, otherFile))).toEqual([
      { ...GUARD, line: 6 },
      { ...GUARD, title: "keeps the update", line: 7 },
      { ...GUARD, file: OTHER, line: 8 },
    ]);
  });
});

describe("evaluateGuards", () => {
  it("keeps an unchanged test and an unchanged inline table", () => {
    expect(evaluate(PLAIN, PLAIN)).toEqual([]);
    expect(evaluate(TABLE, TABLE, TABLE_GUARD)).toEqual([]);
  });

  it.each([
    ["deleted", OTHER_CASE],
    ["renamed", PLAIN.replace(TITLE, "keeps the new launcher")],
    ["replaced with an empty file", ""],
    ["mentioned only in another function", 'logger("keeps the launcher");'],
    ["mentioned only in a comment", `// ${PLAIN}`],
    ["mentioned only in a string", `const example = '${PLAIN.trim()}';`],
    ["mentioned only in a member call", `helpers.${PLAIN}`],
    ["mentioned only in a similarly named function", `emit${PLAIN}`],
  ])("reports title-missing when a case is %s", (_case, target) => {
    expect(evaluate(PLAIN, target)).toEqual([
      { guard: GUARD, problem: "title-missing", detail: "test title is missing" },
    ]);
  });

  it("uses the first occurrence that is a test title, even with the same ordinary string earlier", () => {
    const guard = { ...GUARD, rowMarkers: ["protectedMarker()"] };
    const target = [
      'const ordinary = "keeps the launcher";',
      "test('keeps the launcher', () => { protectedMarker(); });",
      "it(`keeps the launcher`, () => {});",
    ].join("\n");
    expect(evaluate(target, target, guard)).toEqual([]);
  });

  it("checks the first matching test when multiple test calls use the same title", () => {
    const guard = { ...GUARD, rowMarkers: ["protectedMarker()"] };
    const base = 'it("keeps the launcher", () => { protectedMarker(); });';
    const target = PLAIN + base;
    expect(evaluate(base, target, guard)).toEqual([
      { guard, problem: "row-missing", detail: "table row marker is missing (protectedMarker())" },
    ]);
  });

  it.each(['"north"', '"south"'])("reports the removed marker %s", (marker) => {
    const target = TABLE.replace(marker, '"east"');
    expect(evaluate(TABLE, target, TABLE_GUARD)).toEqual([
      {
        guard: TABLE_GUARD,
        problem: "row-missing",
        detail: `table row marker is missing (${marker})`,
      },
    ]);
  });

  it("does not borrow a marker from the next, dynamically titled case", () => {
    const target =
      'it.effect.each(["north"])("keeps the launcher", () => {});\n' +
      'test(titleFromConfig, () => { use("south"); });\n';
    expect(evaluate(TABLE, target, TABLE_GUARD)).toEqual([
      {
        guard: TABLE_GUARD,
        problem: "row-missing",
        detail: 'table row marker is missing ("south")',
      },
    ]);
  });

  it("keeps markers through multiline chained and tagged tables with escaped titles", () => {
    const guard = { ...GUARD, title: "keeps \\`v2\\`", rowMarkers: ["linux", "darwin"] };
    const source = [
      "test",
      '  .runIf(check(flag(")")))',
      "  .each`",
      "    platform",
      "    linux",
      "    darwin",
      "`(`keeps \\`v2\\``, () => {});",
    ].join("\n");
    expect(evaluate(source, source, guard)).toEqual([]);
  });

  it.each([
    [".skip", PLAIN.replace("it.effect", "it.effect.skip")],
    [".skipIf", PLAIN.replace("it.effect", "it.effect.skipIf(!posixHost)")],
    [".runIf", PLAIN.replace("it.effect", "it.effect.runIf(posixHost)")],
    [".todo", PLAIN.replace("it.effect", "it.effect.todo")],
    [".fails", PLAIN.replace("it.effect", "it.effect.fails")],
    [".only", PLAIN.replace("it.effect", "it.effect.only")],
  ])("reports a new %s on the guarded case even when the file count stays flat", (name, target) => {
    const modifier = target.slice("it.effect".length, target.indexOf(`("${TITLE}"`));
    const base = PLAIN + OTHER_CASE.replace("test", `test${modifier}`);
    expect(evaluate(base, target + OTHER_CASE)).toEqual([
      { guard: GUARD, problem: "newly-skipped", detail: `test call gained or changed ${name}` },
    ]);
  });

  it.each(["skipIf", "runIf"])("compares the exact %s condition", (name) => {
    const base = PLAIN.replace("it.effect", `it.effect.${name}(!posixHost)`);
    expect(evaluate(base, base.replace("() => {}", "() => { check(); }"))).toEqual([]);
    expect(evaluate(base, base.replace("!posixHost", "posixHost"))).toEqual([
      { guard: GUARD, problem: "newly-skipped", detail: `test call gained or changed .${name}` },
    ]);
    expect(evaluate(base, PLAIN)).toEqual([]);
  });

  it("reports a new .only elsewhere in the file, even after the guarded case", () => {
    const base = PLAIN + OTHER_CASE;
    const target = PLAIN + OTHER_CASE.replace("test", "test.only");
    expect(evaluate(base, target)).toEqual([
      {
        guard: GUARD,
        problem: "newly-skipped",
        detail: "file has more skip-family tokens (0 → 1)",
      },
    ]);
    expect(evaluate(target, base)).toEqual([]);
    expect(evaluate(target, target)).toEqual([]);
  });

  it("reports a new .only elsewhere in the file when a .skip is removed", () => {
    const extraCase = 'test("another case", () => {});\n';
    const base = PLAIN + OTHER_CASE.replace("test", "test.skip") + extraCase;
    const target = PLAIN + OTHER_CASE + extraCase.replace("test", "test.only");
    expect(evaluate(base, target)).toEqual([
      {
        guard: GUARD,
        problem: "newly-skipped",
        detail: "file has more .only tokens (0 → 1)",
      },
    ]);
  });

  it("counts skip-family tokens across the file and compares totals", () => {
    const base = PLAIN + OTHER_CASE.replace("test", "test.skip");
    expect(evaluate(base, PLAIN + OTHER_CASE.replace("test", "test.todo"))).toEqual([]);
    const target = base + 'test.only("extra", () => {});';
    expect(evaluate(base, target)).toEqual([
      {
        guard: GUARD,
        problem: "newly-skipped",
        detail: "file has more skip-family tokens (1 → 2)",
      },
    ]);
    expect(evaluate(PLAIN, PLAIN + "item.skipped(); item.onlyWhen();")).toEqual([]);
  });

  it("accepts a new case with its own condition, but not a skipped group, new case or existing case", () => {
    const newCase = 'it.effect.skipIf(!posixHost)("reads the owner", () => {});\n';
    expect(evaluate(PLAIN, PLAIN + newCase)).toEqual([]);
    const flagged = [
      {
        guard: GUARD,
        problem: "newly-skipped",
        detail: "file has more skip-family tokens (0 → 1)",
      },
    ];
    expect(evaluate(PLAIN, `describe.skip("group", () => {\n${PLAIN}});\n`)).toEqual(flagged);
    expect(evaluate(PLAIN, PLAIN + newCase.replace("skipIf(!posixHost)", "skip"))).toEqual(flagged);
    expect(
      evaluate(PLAIN + OTHER_CASE, PLAIN + OTHER_CASE.replace("test", "test.skip") + newCase),
    ).toEqual(flagged);
  });

  it("counts member tokens with intervening whitespace and ignores quoted or commented examples", () => {
    const examples = 'const example = "test.only";\n// it.skip\n';
    expect(evaluate(PLAIN, PLAIN + examples)).toEqual([]);
    expect(evaluate(PLAIN, PLAIN + 'test . only("focused", () => {});')).toEqual([
      {
        guard: GUARD,
        problem: "newly-skipped",
        detail: "file has more skip-family tokens (0 → 1)",
      },
    ]);
  });

  it("checks a new file against an empty skip baseline", () => {
    expect(evaluate(undefined, PLAIN)).toEqual([]);
    expect(evaluate(undefined, PLAIN.replace("it.effect", "it.effect.skip"))).toEqual([
      { guard: GUARD, problem: "newly-skipped", detail: "test call gained or changed .skip" },
    ]);
  });

  it("reports file-missing for a removed file", () => {
    expect(evaluate(PLAIN, undefined)).toEqual([
      { guard: GUARD, problem: "file-missing", detail: "test file is missing" },
    ]);
  });

  it("reports only the highest-priority problem per guard", () => {
    const target =
      'it.effect.each(["east"])("keeps the launcher", () => {});\n' +
      'test.only("another case", () => {});\n';
    expect(evaluate(TABLE, target, TABLE_GUARD)).toEqual([
      {
        guard: TABLE_GUARD,
        problem: "row-missing",
        detail: 'table row marker is missing ("north")',
      },
    ]);
    expect(evaluate(TABLE, target.replace(TITLE, "another title"), TABLE_GUARD)).toEqual([
      { guard: TABLE_GUARD, problem: "title-missing", detail: "test title is missing" },
    ]);
  });

  it("reports every conflicted guard in register order without reading its file", () => {
    const second = { ...GUARD, title: "keeps the update", line: 7 };
    const read = (file: string) => {
      expect(file).toBe(OTHER);
      return OTHER_CASE;
    };
    expect(
      evaluateGuards({
        guards: [second, OTHER_GUARD, GUARD],
        readBase: read,
        readTarget: read,
        conflicted: new Set([FILE]),
      }),
    ).toEqual([
      { guard: second, problem: "conflicted", detail: "path conflicts in the trial merge" },
      { guard: GUARD, problem: "conflicted", detail: "path conflicts in the trial merge" },
    ]);
  });

  it("does no blob reads when the register has no guards", () => {
    const read = (file: string): never => {
      throw new Error(`unexpected read of ${file}`);
    };
    expect(evaluateGuards({ guards: [], readBase: read, readTarget: read })).toEqual([]);
  });
});

describe("guards.ts check", () => {
  it("reports an upstream deletion before merge and leaves the index and working tree intact", () => {
    using repo = createRepo();
    const { pin, base } = startFork(repo, OTHER_CASE);
    repo.write(FILE, PLAIN + OTHER_CASE + "// Local uncommitted text\n");
    repo.write("staged.txt", "Staged text\n");
    repo.git("add", "staged.txt");
    const status = repo.git("status", "--porcelain");
    const index = repo.git("write-tree");
    const expected = {
      status: 3,
      stdout: `${FILE} › ${TITLE}: title-missing — test title is missing\n1 of 1 guarded case(s) need attention\n`,
      stderr: "",
    };
    expect(repo.cli(["check", "--upstream", pin])).toEqual(expected);
    expect(repo.cli(["check", "--upstream", pin])).toEqual(expected);
    expect(repo.git("rev-parse", "HEAD")).toBe(base);
    expect(repo.git("write-tree")).toBe(index);
    expect(repo.git("status", "--porcelain")).toBe(status);
    expect(NodeFS.readFileSync(NodePath.join(repo.dir, FILE), "utf8")).toBe(
      PLAIN + OTHER_CASE + "// Local uncommitted text\n",
    );
  });

  it("checks a completed merge against the fork base and passes after the case is restored", () => {
    using repo = createRepo();
    const { base } = startFork(repo, OTHER_CASE);
    repo.git("merge", "--no-ff", "--no-edit", "upstream");
    const missing = {
      status: 3,
      stdout: `${FILE} › ${TITLE}: title-missing — test title is missing\n1 of 1 guarded case(s) need attention\n`,
      stderr: "",
    };
    expect(repo.cli(["check", "--base", base])).toEqual(missing);
    expect(repo.cli(["check"])).toEqual(missing);
    repo.commit("Restore the guarded case", { [FILE]: PLAIN + OTHER_CASE });
    expect(repo.cli(["check", "--base", base])).toEqual({
      status: 0,
      stdout: "1 guarded case(s) in 1 test file(s) hold\n",
      stderr: "",
    });
  });

  it("reports each guard in a real trial-merge conflict", () => {
    using repo = createRepo();
    const { pin } = startFork(repo, PLAIN.replace("{}", "{ upstream(); }") + OTHER_CASE);
    repo.commit("Edit the same test on the fork", {
      [FILE]: PLAIN.replace("{}", "{ fork(); }") + OTHER_CASE,
      [REGISTER]: registerText(guardRow(), guardRow({ title: "`keeps the update`" })),
    });
    expect(repo.cli(["check", "--upstream", pin])).toEqual({
      status: 3,
      stdout: [
        `${FILE} › ${TITLE}: conflicted — path conflicts in the trial merge`,
        `${FILE} › keeps the update: conflicted — path conflicts in the trial merge`,
        "2 of 2 guarded case(s) need attention",
        "",
      ].join("\n"),
      stderr: "",
    });
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  it("reports a table row removed in HEAD and names the missing marker", () => {
    using repo = createRepo();
    const base = repo.commit("Register a table", {
      [FILE]: TABLE + OTHER_CASE,
      [REGISTER]: registerText(guardRow({ markers: '`"north"`<br>`"south"`' })),
    });
    repo.commit("Remove one table row", {
      [FILE]: TABLE.replace('"south"', '"east"') + OTHER_CASE,
    });
    expect(repo.cli(["check", "--base", base])).toEqual({
      status: 3,
      stdout: `${FILE} › ${TITLE}: row-missing — table row marker is missing ("south")\n1 of 2 guarded case(s) need attention\n`,
      stderr: "",
    });
  });

  it.each([
    ["skip", PLAIN, PLAIN.replace("it.effect", "it.effect.skip")],
    [
      "skipIf",
      PLAIN.replace("it.effect", "it.effect.skipIf(!posixHost)"),
      PLAIN.replace("it.effect", "it.effect.skipIf(posixHost)"),
    ],
    [
      "runIf",
      PLAIN.replace("it.effect", "it.effect.runIf(!posixHost)"),
      PLAIN.replace("it.effect", "it.effect.runIf(posixHost)"),
    ],
  ])("exits 3 when a guarded case gains or changes .%s", (modifier, source, target) => {
    using repo = createRepo();
    const base = repo.commit("Register a case", {
      [FILE]: source,
      [REGISTER]: registerText(guardRow()),
    });
    repo.commit("Change the test modifier", { [FILE]: target });
    expect(repo.cli(["check", "--base", base])).toEqual({
      status: 3,
      stdout: `${FILE} › ${TITLE}: newly-skipped — test call gained or changed .${modifier}\n1 of 1 guarded case(s) need attention\n`,
      stderr: "",
    });
  });

  it("prints case and distinct file counts from the working-tree register when run from a subdirectory", () => {
    using repo = createRepo();
    const base = repo.commit("Include the cases", {
      [FILE]: TABLE + OTHER_CASE,
      [OTHER]: OTHER_CASE,
    });
    repo.write(
      REGISTER,
      registerText(
        guardRow({ markers: '`"north"`<br>`"south"`' }),
        guardRow({ file: "`./test/launcher.test.ts`", title: "`keeps the update`" }),
        guardRow({ file: "`test/update.test.ts`", title: "`keeps the update`" }),
      ),
    );
    expect(repo.cli(["check"], NodePath.join(repo.dir, "test"))).toEqual({
      status: 0,
      stdout: "4 guarded case(s) in 2 test file(s) hold\n",
      stderr: "",
    });
    repo.write("test/custom.md", registerText());
    expect(
      repo.cli(
        ["check", "--base", base, "--register", "custom.md"],
        NodePath.join(repo.dir, "test"),
      ),
    ).toEqual({
      status: 0,
      stdout: "0 guarded case(s) in 0 test file(s) hold\n",
      stderr: "",
    });
  });

  it("prints a complete JSON pass report with resolved commit ids", () => {
    using repo = createRepo();
    const source = PLAIN.replace("it.effect", "it.effect.skipIf(!posixHost)");
    const base = repo.commit("Add launcher test", { [FILE]: source });
    const head = repo.commit("Register the case", { [REGISTER]: registerText(guardRow()) });
    const result = repo.cli(["check", "--base", base, "--json"]);
    expect(result).toEqual({
      status: 0,
      stdout: JSON.stringify({ base, target: head, status: "pass", findings: [] }) + "\n",
      stderr: "",
    });
  });

  it("prints a complete JSON fail report for a file missing from HEAD", () => {
    using repo = createRepo();
    const base = repo.commit("Add launcher test", {
      [FILE]: PLAIN,
      [REGISTER]: registerText(guardRow()),
    });
    repo.git("rm", FILE);
    const head = repo.commit("Delete the test file", {});
    const result = repo.cli(["check", "--base", base, "--json"]);
    expect(result.status).toBe(3);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      base,
      target: head,
      status: "fail",
      findings: [
        { guard: { ...GUARD, line: 6 }, problem: "file-missing", detail: "test file is missing" },
      ],
    });
  });

  it("reports file-missing when HEAD replaces a test blob with a directory", () => {
    using repo = createRepo();
    const base = repo.commit("Register the launcher case", {
      [FILE]: PLAIN,
      [REGISTER]: registerText(guardRow()),
    });
    repo.git("rm", FILE);
    repo.commit("Replace the test file with a directory", { [`${FILE}/note.md`]: "Moved" });
    expect(repo.cli(["check", "--base", base])).toEqual({
      status: 3,
      stdout: `${FILE} › ${TITLE}: file-missing — test file is missing\n1 of 1 guarded case(s) need attention\n`,
      stderr: "",
    });
  });

  it("identifies the merged tree in a JSON trial report", () => {
    using repo = createRepo();
    const { pin, base } = startFork(repo, OTHER_CASE);
    const result = repo.cli(["check", "--upstream", pin, "--json"]);
    repo.git("merge", "--no-ff", "--no-edit", pin);
    const target = repo.git("rev-parse", "HEAD^{tree}");
    expect(result.status).toBe(3);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      base,
      target,
      status: "fail",
      findings: [
        { guard: { ...GUARD, line: 6 }, problem: "title-missing", detail: "test title is missing" },
      ],
    });
  });

  it.each([
    ["file", {}, guardRow(), "file-missing at base — test file is missing"],
    ["title", { [FILE]: OTHER_CASE }, guardRow(), "title-missing at base — test title is missing"],
    [
      "marker",
      { [FILE]: PLAIN },
      guardRow({ markers: "`north`" }),
      "row-missing at base — table row marker is missing (north)",
    ],
  ])("exits 2 when the first guard is missing its base %s", (_case, files, row, problem) => {
    using repo = createRepo();
    const base = repo.commit("With a missing base guard", { ...files, "tracked.txt": "present" });
    repo.commit("Restore the test at HEAD", {
      [FILE]: TABLE,
      [REGISTER]: registerText(row, guardRow({ title: "`another missing case`" })),
    });
    const result = repo.cli(["check", "--base", base, "--json"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr.split("\n")[0]).toBe(`register line 6: ${FILE} › ${TITLE}: ${problem}`);
  });

  it.each([
    ["missing section", "# Features\n", /Required behaviours/],
    ["missing header", `${SECTION}\n`, /line 2.*header/],
    ["malformed row", registerText(guardRow({ file: FILE })), /line 6.*Test file/],
    ["duplicate row", registerText(guardRow(), guardRow()), /line 7.*duplicate/],
  ])("exits 2 for a register with a %s", (_case, text, message) => {
    using repo = createRepo();
    repo.commit("Add launcher test and register", { [FILE]: PLAIN, [REGISTER]: text });
    const result = repo.cli(["check"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(message);
  });

  it("exits 2 for an unreadable register", () => {
    using repo = createRepo();
    repo.commit("Add launcher test", { [FILE]: PLAIN });
    const result = repo.cli(["check", "--register", "missing.md"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/cannot read register .*missing\.md/);
  });

  it.each([
    [[], /missing command/],
    [["triage"], /unknown command.*triage/],
    [["check", "--unknown"], /Unknown option.*--unknown/],
    [["check", "--base"], /--base <value>.*argument missing/],
    [["check", "--upstream"], /--upstream <value>.*argument missing/],
    [["check", "--register"], /--register <value>.*argument missing/],
    [["check", "--base="], /--base needs a ref/],
    [["check", "--upstream="], /--upstream needs a ref/],
    [["check", "--register="], /--register needs a path/],
    [["check", "upstream"], /Unexpected argument.*upstream/],
  ])("exits 2 with usage for invalid arguments %j", (args, message) => {
    using repo = createRepo();
    const result = repo.cli(args);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(message);
    expect(result.stderr).toContain("Usage:");
  });

  it.each(["--base", "--upstream"])("exits 1 when %s does not resolve", (flag) => {
    using repo = createRepo();
    repo.commit("Add a registered test", { [FILE]: PLAIN, [REGISTER]: registerText(guardRow()) });
    const result = repo.cli(["check", flag, "unknown-ref"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/git rev-parse .*unknown-ref\^\{commit\} exited/);
  });

  it("exits 1 when Git cannot trial merge unrelated histories", () => {
    using repo = createRepo();
    repo.commit("Register the launcher case", {
      [FILE]: PLAIN,
      [REGISTER]: registerText(guardRow()),
    });
    repo.git("switch", "--orphan", "unrelated");
    repo.commit("Start an unrelated history", { "other.txt": "unrelated" });
    repo.git("switch", "upstream");
    const result = repo.cli(["check", "--upstream", "unrelated"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/git .*merge-tree.*unrelated histories/);
  });

  it("exits 1 when Git cannot read a blob that the tree names", () => {
    using repo = createRepo();
    repo.commit("Register the launcher case", {
      [FILE]: PLAIN,
      [REGISTER]: registerText(guardRow()),
    });
    const blob = repo.git("rev-parse", `HEAD:${FILE}`);
    NodeFS.unlinkSync(NodePath.join(repo.dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    const result = repo.cli(["check"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/git show .*test\/launcher\.test\.ts exited/);
  });

  it("prints usage for --help without a commit or register", () => {
    using repo = createRepo();
    const result = repo.cli(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(
      "check [--base <ref>] [--upstream <ref>] [--register <path>] [--json]",
    );
  });
});
