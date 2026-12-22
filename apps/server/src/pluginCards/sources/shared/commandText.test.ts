import { expect, it } from "@effect/vitest";

import {
  commandSegments,
  commandTokens,
  flagValue,
  invokes,
  positionals,
  resolvePath,
} from "./commandText.ts";

const segments = (command: string, cwd = "/start") => commandSegments(command, cwd);
const wordsOf = (command: string) => segments(command).map((segment) => segment.words);

it("reports a plugin command after cd with that directory as its working directory", () => {
  expect(segments("cd /a && dp spec lint .claude/plans/x.md")).toEqual([
    { words: ["cd", "/a"], cwd: "/start", assignments: new Map() },
    { words: ["dp", "spec", "lint", ".claude/plans/x.md"], cwd: "/a", assignments: new Map() },
  ]);
});

it("resolves a relative cd against the working directory in force and keeps earlier segments where they ran", () => {
  expect(segments("dp one; cd sub && cd ../other && dp two")).toEqual([
    { words: ["dp", "one"], cwd: "/start", assignments: new Map() },
    { words: ["cd", "sub"], cwd: "/start", assignments: new Map() },
    { words: ["cd", "../other"], cwd: "/start/sub", assignments: new Map() },
    { words: ["dp", "two"], cwd: "/start/other", assignments: new Map() },
  ]);
});

it.each(["~/work", "-", "$DIR/x", "`pwd`"])(
  "leaves the working directory alone for a cd it cannot resolve: %s",
  (target) => {
    expect(segments(`cd ${target} && dp x`).map((segment) => segment.cwd)).toEqual([
      "/start",
      "/start",
    ]);
  },
);

it("keeps a quoted argument with spaces as one word without its quotes", () => {
  expect(wordsOf(`dp spec lint "my plans/x y.md" 'it is' a\\ b`)).toEqual([
    ["dp", "spec", "lint", "my plans/x y.md", "it is", "a b"],
  ]);
});

it("joins adjacent quoted and bare text into one word and keeps an empty quoted word", () => {
  expect(wordsOf(`echo a"b c"d '' ""`)).toEqual([["echo", "ab cd", "", ""]]);
});

it("keeps variable and command-substitution text literally inside its word", () => {
  expect(wordsOf(`echo RUN_DIR="$(bash x.sh)" --dir "$HOME/a b" $(a && b | c) tail`)).toEqual([
    ["echo", "RUN_DIR=$(bash x.sh)", "--dir", "$HOME/a b", "$(a && b | c)", "tail"],
  ]);
});

it("does not treat a pure assignment as a command", () => {
  expect(wordsOf(`RUN_DIR="$(bash x.sh)"`)).toEqual([]);
});

it("drops leading assignments and shell or env wrappers so the program is first", () => {
  expect(wordsOf("bash /p/scripts/push-state.sh read")).toEqual([
    ["/p/scripts/push-state.sh", "read"],
  ]);
  expect(wordsOf("FOO=1 bash /p/scripts/push-state.sh read")).toEqual([
    ["/p/scripts/push-state.sh", "read"],
  ]);
  expect(wordsOf("/bin/sh run.sh")).toEqual([["run.sh"]]);
  expect(wordsOf("zsh -l")).toEqual([["-l"]]);
  expect(wordsOf("env A=1 B=2 dp spec lint x.md")).toEqual([["dp", "spec", "lint", "x.md"]]);
  expect(wordsOf("A=1 dp x")).toEqual([["dp", "x"]]);
});

it.each([
  "/usr/bin/zsh -lc 'dp delivery map card-states-fixture'",
  "A=1 /usr/bin/env B=2 /bin/sh -ec 'dp delivery map card-states-fixture'",
  "bash -lic 'dp delivery map card-states-fixture'",
  `bash -c "bash -c 'dp delivery map card-states-fixture'"`,
])("parses the script in a shell command: %s", (command) => {
  expect(wordsOf(command).at(-1)).toEqual(["dp", "delivery", "map", "card-states-fixture"]);
});

it("inherits the shell wrapper's assignments in its script", () => {
  const iter8 = segments("ITER8_HOME=/custom bash -c 'iter8 show R12'").at(-1);
  expect(iter8?.words).toEqual(["iter8", "show", "R12"]);
  expect(iter8?.assignments).toEqual(new Map([["ITER8_HOME", "/custom"]]));
});

it("scopes assignment overrides to the inner command", () => {
  const parsed = segments("A=1 bash -c 'A=2 x; y' && z");
  expect(parsed.find(({ words }) => words[0] === "x")?.assignments).toEqual(new Map([["A", "2"]]));
  expect(parsed.find(({ words }) => words[0] === "y")?.assignments).toEqual(new Map([["A", "1"]]));
  expect(parsed.find(({ words }) => words[0] === "z")?.assignments).toEqual(new Map());
});

it("does not let an assignment in a pipeline override the shell's environment", () => {
  const parsed = segments("ITER8_HOME=/outer bash -c 'ITER8_HOME=/other | cat; iter8 show R12'");
  expect(parsed.at(-1)).toEqual({
    words: ["iter8", "show", "R12"],
    cwd: "/start",
    assignments: new Map([["ITER8_HOME", "/outer"]]),
  });
});

it("keeps raw tokens at their own working directories and unwraps the shell operand", () => {
  const tokens = commandTokens("A=1 env B=2 bash -c 'cd sub; C=3' _ arg; pwd", "/start");
  expect(tokens.map(({ word, cwd }) => [word, cwd])).toEqual([
    ["A=1", "/start"],
    ["env", "/start"],
    ["B=2", "/start"],
    ["bash", "/start"],
    ["-c", "/start"],
    ["_", "/start"],
    ["arg", "/start"],
    ["cd", "/start"],
    ["sub", "/start"],
    ["C=3", "/start/sub"],
    ["pwd", "/start"],
  ]);
});

it("skips shell comments through the newline and keeps literal hashes", () => {
  expect(
    wordsOf(
      `bash -lc '# note; dp delivery map widgets\necho a#b "#quoted" \\#escaped # note; dp after'`,
    ),
  ).toEqual([["-lc"], ["echo", "a#b", "#quoted", "#escaped"]]);
  expect(wordsOf("bash -lc '# note; dp delivery map widgets'")).toEqual([["-lc"]]);
});

it("keeps the shell wrapper and its positional arguments before the script commands", () => {
  expect(wordsOf(`bash -c 'cat "$1/result.json"' _ /repo/.livecheck/runs/r1`)).toEqual([
    ["-c", "_", "/repo/.livecheck/runs/r1"],
    ["cat", "$1/result.json"],
  ]);
});

it.each([
  "-co pipefail",
  "-c -o pipefail",
  "-c +O extglob --",
  "--noprofile -c",
  "--rcfile /dev/null -lc",
  "--init-file /x -c",
  "--rcfile=/dev/null -lc",
])("finds the shell command after options and their operands: %s", (options) => {
  expect(wordsOf(`bash ${options} 'dp delivery map widgets'`)).toEqual([
    options.split(" "),
    ["dp", "delivery", "map", "widgets"],
  ]);
});

it.each(["-o pipefail", "--norc"])("keeps the shell invocation with no -c: %s", (options) => {
  expect(wordsOf(`bash ${options} script.sh`)).toEqual([[...options.split(" "), "script.sh"]]);
});

it.each(["cat <<EOF\ndp delivery map widgets\nEOF", "dp delivery map widgets <<< data"])(
  "keeps the wrapper for scripts with a heredoc or here-string: %s",
  (script) => {
    expect(wordsOf(`/usr/bin/zsh -lc '${script}'`)).toEqual([["-lc", script]]);
  },
);

it("resolves cd inside a shell script against its starting directory", () => {
  expect(
    segments('cd sub && bash -c "cd /x && dp initiative approve s --stage=2" && dp after'),
  ).toEqual([
    { words: ["cd", "sub"], cwd: "/start", assignments: new Map() },
    { words: ["-c"], cwd: "/start/sub", assignments: new Map() },
    { words: ["cd", "/x"], cwd: "/start/sub", assignments: new Map() },
    {
      words: ["dp", "initiative", "approve", "s", "--stage=2"],
      cwd: "/x",
      assignments: new Map(),
    },
    { words: ["dp", "after"], cwd: "/start/sub", assignments: new Map() },
  ]);
});

it("reports a relative livecheck result only at the directory where the inner command runs", () => {
  const resultPath = ".livecheck/runs/20261220-120000/result.json";
  const parsed = segments(`bash -lc 'cd sub && cat ${resultPath}'`, "/repo");
  expect(parsed.filter(({ words }) => words.some((word) => word.includes(resultPath)))).toEqual([
    { words: ["cat", resultPath], cwd: "/repo/sub", assignments: new Map() },
  ]);
});

it.each([
  [
    4,
    [
      ["dp", "inside"],
      ["dp", "after"],
    ],
  ],
  [5, [["dp", "after"]]],
] as const)(
  "limits unwrapping at shell nesting depth %i and reads later commands",
  (depth, expected) => {
    let command = "dp inside";
    for (let index = 0; index < depth; index += 1) {
      command = `bash -c '${command.replaceAll("'", "'\\''")}'`;
    }
    expect(wordsOf(`${command} && dp after`).filter(([program]) => program === "dp")).toEqual(
      expected,
    );
  },
);

it("exposes the leading assignments of a segment", () => {
  expect(commandSegments("A=1 env B=2 dp x C=3", "/r")[0]!.assignments).toEqual(
    new Map([
      ["A", "1"],
      ["B", "2"],
    ]),
  );
});

it("carries wrapper assignments through the script's cd chain and lets inner assignments override them", () => {
  const command =
    "ITER8_HOME=outer env MODE=1 bash -lc 'cd /app && ITER8_HOME=inner iter8 show R95 | head'";
  const inherited = new Map([
    ["ITER8_HOME", "outer"],
    ["MODE", "1"],
  ]);
  expect(segments(command)).toEqual([
    { words: ["-lc"], cwd: "/start", assignments: inherited },
    { words: ["cd", "/app"], cwd: "/start", assignments: inherited },
    {
      words: ["iter8", "show", "R95"],
      cwd: "/app",
      assignments: new Map([
        ["ITER8_HOME", "inner"],
        ["MODE", "1"],
      ]),
    },
    { words: ["head"], cwd: "/app", assignments: inherited },
  ]);
});

it.each([
  ["sudo -n -u work bash -lc 'x'", ["sudo", "-n", "-u", "work", "bash", "-lc", "x"]],
  ["bash -c", ["-c"]],
  ["env -i bash -lc 'x'", ["-i", "bash", "-lc", "x"]],
  ["notbash -lc 'x'", ["notbash", "-lc", "x"]],
] as const)("does not unwrap %s", (command, words) => {
  expect(segments(command)).toEqual([{ words, cwd: "/start", assignments: new Map() }]);
});

it("keeps an assignment-looking word that is not leading", () => {
  expect(wordsOf("dp x A=1")).toEqual([["dp", "x", "A=1"]]);
});

it("splits on unquoted && || ; | and newlines only", () => {
  expect(wordsOf("a && b || c ; d | e\nf")).toEqual([["a"], ["b"], ["c"], ["d"], ["e"], ["f"]]);
  expect(wordsOf(`echo "a && b; c" 'd | e' g 2>&1 h&i`)).toEqual([
    ["echo", "a && b; c", "d | e", "g", "2>&1", "h&i"],
  ]);
});

it("joins a backslash-newline continuation into the same segment", () => {
  expect(wordsOf("dp spec \\\nlint x")).toEqual([["dp", "spec", "lint", "x"]]);
});

it.each([
  [["dp", "--part", "p1"], "--part", "p1"],
  [["dp", "--part=p1", "x"], "--part", "p1"],
  [["dp", "--part="], "--part", ""],
  [["dp", "--partial=p1"], "--part", null],
  [["dp", "x"], "--part", null],
  [["dp", "--part"], "--part", null],
] as const)("flagValue(%j, %s) is %j", (words, flag, expected) => {
  expect(flagValue(words, flag)).toBe(expected);
});

it("skips flags and the values of flags that take one when listing positionals", () => {
  const words = [
    "dp",
    "wave",
    "run",
    "2",
    "--part",
    "p1",
    "--dir=/d",
    "--json",
    "--spec",
    "s.md",
    "tail",
  ];
  expect(positionals(words, new Set(["--part", "--spec", "--dir"]))).toEqual([
    "wave",
    "run",
    "2",
    "tail",
  ]);
  expect(positionals(words, new Set())).toEqual(["wave", "run", "2", "p1", "s.md", "tail"]);
});

it("treats everything after -- and a lone - as positional", () => {
  expect(positionals(["dp", "-", "--", "--part", "x"], new Set(["--part"]))).toEqual([
    "-",
    "--part",
    "x",
  ]);
});

it.each([
  [["/usr/local/bin/dp", "spec"], "dp", true],
  [["dp"], "dp", true],
  [["dpx"], "dp", false],
  [["xdp"], "dp", false],
  [[], "dp", false],
  [["/p/scripts/push-state.sh", "read"], "scripts/push-state.sh", true],
  [["scripts/push-state.sh"], "scripts/push-state.sh", true],
  [["/p/myscripts/push-state.sh"], "scripts/push-state.sh", false],
  [["/p/other/push-state.sh"], "scripts/push-state.sh", false],
  [["push-state.sh"], "scripts/push-state.sh", false],
] as const)("invokes(%j, %s) is %s", (words, program, expected) => {
  expect(invokes(words, program)).toBe(expected);
});

it.each([
  ["/a/b", "c/d", "/a/b/c/d"],
  ["/a/b", "../c", "/a/c"],
  ["/a/b", "./c//d/", "/a/b/c/d"],
  ["/a/b", "/x/./y/../z", "/x/z"],
  ["/a/b", ".", "/a/b"],
  ["/a", "/", "/"],
] as const)("resolvePath(%s, %s) is %s", (cwd, path, expected) => {
  expect(resolvePath(cwd, path)).toBe(expected);
});
