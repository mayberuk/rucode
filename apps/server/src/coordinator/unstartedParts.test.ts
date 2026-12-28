import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { makeInitiativeParts } from "./unstartedParts.ts";

const NOW = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-27T12:00:00Z"));
const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + minutes * 60_000));

const part = (id: string, status: string, wave: number, dependsOn?: ReadonlyArray<string>) => ({
  id,
  title: id,
  repo: "app",
  zone: null,
  wave,
  status,
  ...(dependsOn && { dependsOn }),
});

/** Stage 1 holds a part being built and two beside it; `page` follows `shell` in stage 2. */
const show = (overrides: Record<string, unknown> = {}) => ({
  initiative: { slug: "refresh", title: "Refresh", repos: null },
  parts: [
    part("shell", "specced", 1),
    part("icons", "specced", 1),
    part("rows", "specced", 1, ["shell"]),
    part("page", "specced", 2),
    part("sketch", "briefed", 1),
    part("shipped", "merged", 1),
  ],
  waves: [],
  stages: [1, 2].map((number) => ({
    number,
    state: "approved",
    branches: [],
    plans: { written: 1, total: 1 },
    needsPerson: false,
    approval: { actor: "person", at: at(-120) },
  })),
  progress: [{ part: "icons", lastEventAt: at(-90) }],
  closed: false,
  ...overrides,
});

interface Fixture {
  readonly repo: string;
  readonly driver: string;
  readonly calls: Array<string>;
  readonly setShow: (value: unknown) => void;
  readonly touchLedger: (minutes: number) => Effect.Effect<void>;
  readonly write: (file: string, value: unknown) => Effect.Effect<void>;
  readonly read: Effect.Effect<Effect.Success<ReturnType<Reader>>>;
}

type Reader = Effect.Success<typeof makeInitiativeParts>;

const withReader = <A, E, R>(body: (fixture: Fixture) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* TestClock.setTime(NOW);
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-unstarted-parts-" });
    const bin = path.join(root, "bin");
    const initiatives = path.join(root, "initiatives");
    const repo = path.join(root, "app");
    const driver = path.join(root, "driver");
    const ledger = path.join(initiatives, "refresh", "ledger.jsonl");
    for (const dir of [bin, path.join(initiatives, ".live"), path.dirname(ledger), repo, driver]) {
      yield* fs.makeDirectory(dir, { recursive: true });
    }
    yield* fs.writeFileString(path.join(bin, "dp"), "", { mode: 0o755 });
    yield* fs.writeFileString(ledger, "{}\n");

    let shown = JSON.stringify(show());
    const calls: Array<string> = [];
    const runner: ProcessRunner.ProcessRunner["Service"] = {
      run: (input) => {
        calls.push(input.args.join(" "));
        return Effect.succeed({
          stdout: shown,
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        });
      },
    };
    const touchLedger = (minutes: number) => {
      const time = DateTime.toDateUtc(DateTime.makeUnsafe(NOW + minutes * 60_000));
      return fs.utimes(ledger, time, time).pipe(Effect.orDie);
    };
    yield* touchLedger(-5);

    const write = (file: string, value: unknown) =>
      fs
        .makeDirectory(path.dirname(path.resolve(initiatives, file)), { recursive: true })
        .pipe(
          Effect.andThen(
            fs.writeFileString(path.resolve(initiatives, file), JSON.stringify(value)),
          ),
          Effect.orDie,
        );
    yield* write(".live/refresh.json", {
      slug: "refresh",
      closed: false,
      totalWave: 2,
      totalRunning: 0,
      totalSettled: 0,
      totalCostUsd: 0,
      started: at(-200),
      touched: at(-100),
      liveUntil: at(60),
      repos: [{ root: repo }],
    });

    return yield* Effect.gen(function* () {
      const reader = yield* makeInitiativeParts;
      return yield* body({
        repo,
        driver,
        calls,
        setShow: (value) => {
          shown = JSON.stringify(value);
        },
        touchLedger,
        write,
        read: reader("refresh", [driver]),
      });
    }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Environment, {
        PATH: bin,
        DISPATCH_INITIATIVES_ROOT: initiatives,
      }),
    );
  });

const readyIds = (found: Effect.Success<ReturnType<Reader>>) =>
  found?.ready.map(({ part }) => part);

it.layer(NodeServices.layer)("initiative parts that could start", (it) => {
  it.effect("names approved, written plans whose dependencies and earlier stages merged", () =>
    withReader(({ read }) =>
      Effect.gen(function* () {
        const found = yield* read;
        assert.deepStrictEqual(found?.ready, [
          { part: "shell", since: at(-120), stamp: at(-120) },
          { part: "icons", since: at(-90), stamp: at(-90) },
        ]);
      }),
    ),
  );

  it.effect("counts from the merge of what a part waited on, keeping the part's own stamp", () =>
    withReader(({ read, setShow }) =>
      Effect.gen(function* () {
        setShow(
          show({
            parts: [part("shell", "merged", 1), part("rows", "specced", 1, ["shell"])],
            progress: [{ part: "shell", lastEventAt: at(-30) }],
          }),
        );
        assert.deepStrictEqual((yield* read)?.ready, [
          { part: "rows", since: at(-30), stamp: at(-120) },
        ]);
      }),
    ),
  );

  it.effect.each([
    { name: "a closed initiative", overrides: { closed: true } },
    { name: "a stage nobody approved", overrides: { stages: null } },
    {
      name: "an approval a later split outgrew",
      overrides: {
        stages: [1, 2].map((number) => ({
          number,
          state: "review",
          branches: [],
          plans: { written: 1, total: 1 },
          needsPerson: false,
          approval: { actor: "person", at: at(-120), stale: true },
        })),
      },
    },
  ])("names nothing for $name", ({ overrides }) =>
    withReader(({ read, setShow }) =>
      Effect.gen(function* () {
        setShow(show(overrides));
        assert.deepStrictEqual(readyIds(yield* read), []);
      }),
    ),
  );

  it.effect("names nothing while a grant in the driver's checkout is paused", () =>
    withReader(({ read, write, driver }) =>
      Effect.gen(function* () {
        const grant = `${driver}/.claude/work/grant.json`;
        yield* write(grant, { state: "paused", scope: "initiative", initiative: "refresh" });
        assert.deepStrictEqual(readyIds(yield* read), []);
        yield* write(grant, { state: "paused", scope: "initiative", initiative: "another" });
        assert.deepStrictEqual(readyIds(yield* read), ["shell", "icons"]);
      }),
    ),
  );

  it.effect("leaves out a part that already has a worktree", () =>
    withReader(({ read, write, repo }) =>
      Effect.gen(function* () {
        yield* write(`${repo}/.git/worktrees/icons/gitdir`, "elsewhere");
        assert.deepStrictEqual(readyIds(yield* read), ["shell"]);
      }),
    ),
  );

  it.effect("leaves out a part somebody wrote a note on, even as its stage was approved", () =>
    withReader(({ read, setShow }) =>
      Effect.gen(function* () {
        setShow(
          show({
            progress: [
              { part: "shell", lastEventAt: at(-120), notes: [{ at: at(-120), note: "deferred" }] },
              { part: "icons", lastEventAt: at(-90), notes: [] },
            ],
          }),
        );
        assert.deepStrictEqual(readyIds(yield* read), ["icons"]);
      }),
    ),
  );

  it.effect("leaves out a part whose repository dispatch has not listed", () =>
    withReader(({ read, setShow }) =>
      Effect.gen(function* () {
        setShow(
          show({
            parts: [
              { ...part("shell", "specced", 1), repo: "dotfiles" },
              { ...part("icons", "specced", 1), repo: "" },
            ],
          }),
        );
        assert.deepStrictEqual(readyIds(yield* read), ["icons"]);
      }),
    ),
  );

  it.effect("asks dp again only when the ledger changed, and never about a day-old one", () =>
    withReader(({ read, calls, touchLedger }) =>
      Effect.gen(function* () {
        yield* read;
        yield* read;
        assert.lengthOf(calls, 1);
        yield* touchLedger(-4);
        yield* read;
        assert.lengthOf(calls, 2);
        yield* touchLedger(-25 * 60);
        assert.strictEqual(yield* read, null);
        assert.lengthOf(calls, 2);
      }),
    ),
  );
});
