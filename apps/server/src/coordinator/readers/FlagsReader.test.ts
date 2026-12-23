import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  ProcessRunner,
  ProcessSpawnError,
  type ProcessRunInput,
  type ProcessRunOutput,
} from "../../processRunner.ts";
import { findFlagsFile, flagOverlayKey, readFlags, type FlagOverlay } from "./FlagsReader.ts";

const flag = (summary: string, extra: object = {}) => ({
  at: "2026-12-10T09:00:00Z",
  by: "smith",
  area: "rucode",
  summary,
  detail: `${summary} in detail`,
  status: "open",
  ...extra,
});

const lines = (...rows: ReadonlyArray<string | object>) =>
  rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n") + "\n";

const noOverlay: FlagOverlay = new Map();

const writeFlags = (content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-coordinator-flags-" });
    const file = path.join(dir, "friction-flags.jsonl");
    yield* fs.writeFileString(file, content);
    return file;
  });

describe("readFlags", () => {
  it.layer(NodeServices.layer)("file parsing", (it) => {
    it.effect("returns every valid flag in file order, from the file", () =>
      Effect.gen(function* () {
        const file = yield* writeFlags(
          lines(
            flag("first"),
            flag("second", { status: "fixed" }),
            flag("third", { status: "wontfix" }),
          ),
        );
        const { flags, malformed } = yield* readFlags(file, noOverlay);
        assert.strictEqual(malformed, 0);
        assert.deepStrictEqual(
          flags.map((entry) => [entry.summary, entry.status, entry.statusSource]),
          [
            ["first", "open", "file"],
            ["second", "fixed", "file"],
            ["third", "wontfix", "file"],
          ],
        );
        assert.deepStrictEqual(flags[0], {
          at: "2026-12-10T09:00:00Z",
          by: "smith",
          area: "rucode",
          summary: "first",
          detail: "first in detail",
          status: "open",
          statusSource: "file",
        });
      }),
    );

    it.effect("returns every valid flag and counts the one malformed line", () =>
      Effect.gen(function* () {
        const file = yield* writeFlags(lines(flag("before"), "{not json", flag("after")));
        const { flags, malformed } = yield* readFlags(file, noOverlay);
        assert.deepStrictEqual(
          flags.map((entry) => entry.summary),
          ["before", "after"],
        );
        assert.strictEqual(malformed, 1);
      }),
    );

    it.effect("counts each kind of malformed line, and not blank lines", () =>
      Effect.gen(function* () {
        const { summary: _summary, ...withoutSummary } = flag("x");
        const file = yield* writeFlags(
          lines(
            "not json",
            "[]",
            "null",
            '"text"',
            "42",
            withoutSummary,
            flag("extra key", { extra: "field" }),
            flag("bad status", { status: "closed" }),
            flag("numeric by", { by: 7 }),
            flag("null detail", { detail: null }),
            { ...withoutSummary, id: "f-1" },
            "",
            "   ",
            flag("valid"),
          ),
        );
        const { flags, malformed } = yield* readFlags(file, noOverlay);
        assert.strictEqual(malformed, 11);
        assert.deepStrictEqual(
          flags.map((entry) => entry.summary),
          ["valid"],
        );
      }),
    );

    it.effect("accepts id and fixedBy, and reports an open row with fixedBy as fixed", () =>
      Effect.gen(function* () {
        const commit = "0123abc";
        const file = yield* writeFlags(
          lines(
            flag("closed", { id: "f-20261219T0738-3fa9", fixedBy: commit }),
            flag("id only", { id: "f" }),
            flag("longest", { id: "i".repeat(64), fixedBy: "a".repeat(40) }),
            flag("fixed by only", { fixedBy: commit }),
            flag("declined", { status: "wontfix", fixedBy: commit }),
          ),
        );
        const { flags, malformed } = yield* readFlags(file, noOverlay);
        assert.strictEqual(malformed, 0);
        assert.deepStrictEqual(
          flags.map((entry) => [entry.summary, entry.status, entry.statusSource]),
          [
            ["closed", "fixed", "file"],
            ["id only", "open", "file"],
            ["longest", "fixed", "file"],
            ["fixed by only", "fixed", "file"],
            ["declined", "wontfix", "file"],
          ],
        );
        assert.deepStrictEqual(flags[0], {
          at: "2026-12-10T09:00:00Z",
          by: "smith",
          area: "rucode",
          summary: "closed",
          detail: "closed in detail",
          status: "fixed",
          statusSource: "file",
        });
      }),
    );

    it.effect.each([
      ["an empty id", { id: "" }],
      ["a 65 character id", { id: "i".repeat(65) }],
      ["a numeric id", { id: 7 }],
      ["a null id", { id: null }],
      ["a 6 character fixedBy", { fixedBy: "a".repeat(6) }],
      ["a 41 character fixedBy", { fixedBy: "a".repeat(41) }],
      ["an uppercase fixedBy", { fixedBy: "0123ABC" }],
      ["a fixedBy that is not hex", { fixedBy: "012345g" }],
      ["an empty fixedBy", { fixedBy: "" }],
      ["a fixedBy that is not a string", { fixedBy: 1234567 }],
      ["a fixedBy with a trailing newline", { fixedBy: "0123abc\n" }],
      ["a key beside id and fixedBy", { id: "f", fixedBy: "0123abc", closedAt: "now" }],
    ] as const)("counts a row with %s malformed", ([, extra]) =>
      Effect.gen(function* () {
        const file = yield* writeFlags(lines(flag("bad", extra), flag("good")));
        const { flags, malformed } = yield* readFlags(file, noOverlay);
        assert.strictEqual(malformed, 1);
        assert.deepStrictEqual(
          flags.map((entry) => entry.summary),
          ["good"],
        );
      }),
    );

    it.effect("reads a last line that has no newline", () =>
      Effect.gen(function* () {
        const file = yield* writeFlags(JSON.stringify(flag("only")));
        const { flags, malformed } = yield* readFlags(file, noOverlay);
        assert.strictEqual(flags.length, 1);
        assert.strictEqual(malformed, 0);
      }),
    );

    it.effect("returns nothing for an empty file", () =>
      Effect.gen(function* () {
        const file = yield* writeFlags("");
        assert.deepStrictEqual(yield* readFlags(file, noOverlay), { flags: [], malformed: 0 });
      }),
    );

    it.effect("fails when the file cannot be read", () =>
      Effect.gen(function* () {
        const file = yield* writeFlags("");
        const failure = yield* readFlags(`${file}.missing`, noOverlay).pipe(Effect.flip);
        assert.strictEqual(failure._tag, "PlatformError");
      }),
    );
  });

  it.layer(NodeServices.layer)("overlay", (it) => {
    it.effect("lets an overlay status win over the file's open", () =>
      Effect.gen(function* () {
        const file = yield* writeFlags(lines(flag("one"), flag("two"), flag("three")));
        const overlay: FlagOverlay = new Map([
          [flagOverlayKey("2026-12-10T09:00:00Z", "one"), "fixed"],
          [flagOverlayKey("2026-12-10T09:00:00Z", "three"), "wontfix"],
        ]);
        const { flags } = yield* readFlags(file, overlay);
        assert.deepStrictEqual(
          flags.map((entry) => [entry.summary, entry.status, entry.statusSource]),
          [
            ["one", "fixed", "overlay"],
            ["two", "open", "file"],
            ["three", "wontfix", "overlay"],
          ],
        );
      }),
    );

    it.effect("matches on both the time and the summary", () =>
      Effect.gen(function* () {
        const file = yield* writeFlags(
          lines(flag("same summary"), flag("same summary", { at: "2026-12-11T09:00:00Z" })),
        );
        const overlay: FlagOverlay = new Map([
          [flagOverlayKey("2026-12-11T09:00:00Z", "other summary"), "fixed"],
          [flagOverlayKey("2026-12-11T09:00:00Z", "same summary"), "fixed"],
        ]);
        const { flags } = yield* readFlags(file, overlay);
        assert.deepStrictEqual(
          flags.map((entry) => [entry.at, entry.status]),
          [
            ["2026-12-10T09:00:00Z", "open"],
            ["2026-12-11T09:00:00Z", "fixed"],
          ],
        );
      }),
    );

    it.effect("does not let an overlay restate a row closed by fixedBy", () =>
      Effect.gen(function* () {
        const file = yield* writeFlags(lines(flag("done", { fixedBy: "0123abc" })));
        const overlay: FlagOverlay = new Map([
          [flagOverlayKey("2026-12-10T09:00:00Z", "done"), "wontfix"],
        ]);
        const { flags } = yield* readFlags(file, overlay);
        assert.strictEqual(flags[0]?.status, "fixed");
        assert.strictEqual(flags[0]?.statusSource, "file");
      }),
    );

    it.effect("keeps a status the file already settled", () =>
      Effect.gen(function* () {
        const file = yield* writeFlags(lines(flag("done", { status: "fixed" })));
        const overlay: FlagOverlay = new Map([
          [flagOverlayKey("2026-12-10T09:00:00Z", "done"), "open"],
        ]);
        const { flags } = yield* readFlags(file, overlay);
        assert.strictEqual(flags[0]?.status, "fixed");
        assert.strictEqual(flags[0]?.statusSource, "file");
      }),
    );
  });
});

describe("findFlagsFile", () => {
  const run = (replies: Record<string, "fail" | ProcessRunOutput>) => {
    const calls: Array<string> = [];
    const layer = Layer.succeed(ProcessRunner, {
      run: (input: ProcessRunInput) => {
        const reply = replies[input.cwd ?? ""];
        calls.push(`${input.cwd}: ${input.command} ${input.args.join(" ")}`);
        if (input.command !== "git" || input.args.join(" ") !== "rev-parse --git-common-dir") {
          return Effect.die(`unexpected process call: ${input.command} ${input.args.join(" ")}`);
        }
        if (reply === undefined) return Effect.die(`git was not expected in ${input.cwd}`);
        if (reply === "fail") {
          return Effect.fail(
            new ProcessSpawnError({ command: "git", argumentCount: 2, cause: new Error("ENOENT") }),
          );
        }
        return Effect.succeed(reply);
      },
    });
    return { calls, layer };
  };
  const gitOutput = (stdout: string, code = 0): ProcessRunOutput => ({
    stdout,
    stderr: "",
    code: ChildProcessSpawner.ExitCode(code),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  });
  const checkout = (name: string, withDoc: boolean) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-coordinator-roots-" }),
        name,
      );
      yield* fs.makeDirectory(path.join(root, "docs/operations"), { recursive: true });
      if (withDoc)
        yield* fs.writeFileString(
          path.join(root, "docs/operations/rucode-features.md"),
          "# Features\n",
        );
      return root;
    });

  it.layer(NodeServices.layer)("roots", (it) => {
    it.effect("returns the flags file of the main checkout when the root is that checkout", () =>
      Effect.gen(function* () {
        const root = yield* checkout("rucode", true);
        const runner = run({ [root]: gitOutput(".git\n") });
        const found = yield* findFlagsFile([root]).pipe(Effect.provide(runner.layer));
        assert.strictEqual(found, `${root}/docs/operations/friction-flags.jsonl`);
        assert.deepStrictEqual(runner.calls, [`${root}: git rev-parse --git-common-dir`]);
      }),
    );

    it.effect("resolves a worktree to its main checkout through the common git directory", () =>
      Effect.gen(function* () {
        const worktree = yield* checkout("worktree", true);
        const runner = run({ [worktree]: gitOutput("/work/rucode/.git\n") });
        const found = yield* findFlagsFile([worktree]).pipe(Effect.provide(runner.layer));
        assert.strictEqual(found, "/work/rucode/docs/operations/friction-flags.jsonl");
      }),
    );

    it.effect("resolves a relative common directory against the root", () =>
      Effect.gen(function* () {
        const worktree = yield* checkout("worktree", true);
        const runner = run({ [worktree]: gitOutput("../main/.git\n") });
        const found = yield* findFlagsFile([worktree]).pipe(Effect.provide(runner.layer));
        assert.strictEqual(
          found,
          `${worktree.slice(0, worktree.lastIndexOf("/"))}/main/docs/operations/friction-flags.jsonl`,
        );
      }),
    );

    it.effect("skips roots without the features doc and uses the first that has it", () =>
      Effect.gen(function* () {
        const bare = yield* checkout("bare", false);
        const first = yield* checkout("first", true);
        const second = yield* checkout("second", true);
        const runner = run({
          [first]: gitOutput("/main/first/.git\n"),
          [second]: gitOutput("/main/second/.git\n"),
        });
        const found = yield* findFlagsFile([bare, first, second]).pipe(
          Effect.provide(runner.layer),
        );
        assert.strictEqual(found, "/main/first/docs/operations/friction-flags.jsonl");
        assert.deepStrictEqual(runner.calls, [`${first}: git rev-parse --git-common-dir`]);
      }),
    );

    it.effect("returns null, without running git, when no root has the features doc", () =>
      Effect.gen(function* () {
        const bare = yield* checkout("bare", false);
        const runner = run({});
        const found = yield* findFlagsFile([bare, `${bare}-missing`]).pipe(
          Effect.provide(runner.layer),
        );
        assert.strictEqual(found, null);
        assert.deepStrictEqual(runner.calls, []);
      }),
    );

    it.effect("returns null for no roots", () =>
      Effect.gen(function* () {
        const found = yield* findFlagsFile([]).pipe(Effect.provide(run({}).layer));
        assert.strictEqual(found, null);
      }),
    );

    it.effect("returns null when git fails, exits non-zero or prints nothing", () =>
      Effect.gen(function* () {
        const root = yield* checkout("rucode", true);
        for (const reply of ["fail", gitOutput("", 128), gitOutput("  \n")] as const) {
          const found = yield* findFlagsFile([root]).pipe(
            Effect.provide(run({ [root]: reply }).layer),
          );
          assert.strictEqual(found, null);
        }
      }),
    );
  });
});
