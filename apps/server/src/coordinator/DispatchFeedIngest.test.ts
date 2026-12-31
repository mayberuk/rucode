import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DispatchRunView } from "@t3tools/contracts/coordinator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { PersistenceSqlError } from "../persistence/Errors.ts";
import {
  CoordinatorStore,
  layer as coordinatorStoreLayer,
} from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { PluginThreadIndex } from "../pluginCards/core/PluginThreadIndex.ts";
import {
  ProcessRunner,
  ProcessSpawnError,
  ProcessTimeoutError,
  type ProcessRunInput,
  type ProcessRunOutput,
} from "../processRunner.ts";
import {
  DispatchFeedIngest,
  layer as dispatchFeedIngestLayer,
  finishedShare,
  type DispatchFeedChange,
} from "./DispatchFeedIngest.ts";

const NOW0 = Date.parse("2026-12-13T10:00:00.000Z");
const stamp = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW0 + seconds * 1000));

const RUN = "r-20261213T100000Z-aaaaaa";
const DIR = "/work/alpha";
const PID = 4242;
const GATE_PID = 5151;
const DRIVER = ThreadId.make("thread:driver");
const SECOND_DRIVER = ThreadId.make("thread:driver-two");
const COORDINATOR = ThreadId.make("thread:coordinator");

const launchFields = (seconds: number, extra: object = {}) => ({
  ts: stamp(seconds),
  schema: "dp-run/1",
  run: RUN,
  dir: DIR,
  part: "core",
  wave: 1,
  pid: PID,
  ...extra,
});

const opened = (seconds: number, extra: object = {}) => ({
  ...launchFields(seconds),
  event: "run-opened",
  spec: "spec.md",
  phases: 2,
  ...extra,
});
const phase = (seconds: number, name: string, passed = true, extra: object = {}) => ({
  ...launchFields(seconds),
  event: "phase-settled",
  phase: name,
  passed,
  disposition: "settled",
  ...extra,
});
const settledRun = (seconds: number, outcome: string) => ({
  ...launchFields(seconds),
  event: "run-settled",
  outcome,
});
const heartbeat = (seconds: number, extra: object = {}) => ({
  ...launchFields(seconds),
  event: "heartbeat",
  role: "wave-run",
  every_s: 60,
  ...extra,
});
const gateOpened = (seconds: number, extra: object = {}) => ({
  ...launchFields(seconds, { pid: GATE_PID }),
  event: "gate-opened",
  ...extra,
});
const gateSettled = (seconds: number, outcome: string, extra: object = {}) => ({
  ...launchFields(seconds, { pid: GATE_PID }),
  event: "gate-settled",
  outcome,
  record: "gate-record-1",
  revision: "abc1234",
  ...extra,
});
const decisionFields = (seconds: number, id: string, extra: object = {}) => ({
  ts: stamp(seconds),
  schema: "dp-run/1",
  id,
  dir: DIR,
  kind: "scope",
  part: "core",
  wave: 1,
  ...extra,
});
const raised = (seconds: number, id: string, extra: object = {}) => ({
  ...decisionFields(seconds, id),
  event: "decision-raised",
  ...extra,
});
const resolved = (seconds: number, id: string, extra: object = {}) => ({
  ...decisionFields(seconds, id),
  event: "decision-resolved",
  state: "answered",
  chosen_by: "person",
  ...extra,
});
const merged = (seconds: number, extra: object = {}) => ({
  ts: stamp(seconds),
  schema: "dp-run/1",
  event: "part-merged",
  initiative: "init-one",
  part: "core",
  commit: "deadbeef",
  ...extra,
});

const output = (overrides: Partial<Omit<ProcessRunOutput, "code">> & { code?: number }) => ({
  stdout: "",
  stderr: "",
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
  ...overrides,
  code: ChildProcessSpawner.ExitCode(overrides.code ?? 0),
});

const statusReply = (entry: object) => output({ stdout: JSON.stringify({ parts: [entry] }) });
const aliveReply = (alive: boolean, pid = PID) =>
  statusReply({ part: "core", dir: DIR, wave: 1, state: "running", alive, pid });

type Reply = ProcessRunOutput | "timeout" | "no-dp";

type FailingWrite = "putDispatchRun" | "appendPhaseDuration" | "putFact" | "putCursor";

const unavailable = (operation: string) =>
  new PersistenceSqlError({ operation, detail: "disk full" });

const harness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dispatch-feed-ingest-" });
  const feed = path.join(directory, "runs.jsonl");

  const calls: Array<ProcessRunInput> = [];
  const dp = { reply: aliveReply(true) as Reply };
  const failing = { write: null as FailingWrite | null, load: false, setting: false };
  const sequence = { next: 1 };
  const processes = { threads: new Map<number, ThreadId>(), lookups: [] as Array<number> };

  const runnerLayer = Layer.succeed(ProcessRunner, {
    run: (input: ProcessRunInput) => {
      calls.push(input);
      if (dp.reply === "timeout") {
        return Effect.fail(
          new ProcessTimeoutError({ command: "dp", argumentCount: 5, timeoutMs: 15_000 }),
        );
      }
      if (dp.reply === "no-dp") {
        return Effect.fail(
          new ProcessSpawnError({ command: "dp", argumentCount: 5, cause: new Error("ENOENT") }),
        );
      }
      return Effect.succeed(dp.reply);
    },
  });

  const database = coordinatorStoreLayer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
  const storeContext = yield* Layer.build(database);
  const real = Context.get(storeContext, CoordinatorStore);
  const sql = Context.get(storeContext, SqlClient.SqlClient);
  const store = {
    ...real,
    listDispatchRuns: (filter?: Parameters<typeof real.listDispatchRuns>[0]) =>
      failing.load ? Effect.fail(unavailable("listDispatchRuns")) : real.listDispatchRuns(filter),
    getSetting: ((key) =>
      failing.setting
        ? Effect.fail(unavailable("getSetting"))
        : real.getSetting(key)) as typeof real.getSetting,
    putDispatchRun: (run: Parameters<typeof real.putDispatchRun>[0]) =>
      failing.write === "putDispatchRun"
        ? Effect.fail(unavailable("putDispatchRun"))
        : real.putDispatchRun(run),
    appendPhaseDuration: (duration: Parameters<typeof real.appendPhaseDuration>[0]) =>
      failing.write === "appendPhaseDuration"
        ? Effect.fail(unavailable("appendPhaseDuration"))
        : real.appendPhaseDuration(duration),
    putFact: (fact: Parameters<typeof real.putFact>[0]) =>
      failing.write === "putFact" ? Effect.fail(unavailable("putFact")) : real.putFact(fact),
    putCursor: ((name: "run-feed", value: never, updatedAt: string) =>
      failing.write === "putCursor"
        ? Effect.fail(unavailable("putCursor"))
        : real.putCursor(name, value, updatedAt)) as typeof real.putCursor,
  } satisfies typeof real;

  const build = Effect.gen(function* () {
    const context = yield* Layer.build(
      dispatchFeedIngestLayer.pipe(
        Layer.provide(Layer.succeed(CoordinatorStore, store)),
        Layer.provide(runnerLayer),
        Layer.provide(
          Layer.mock(PluginThreadIndex)({
            threadForPid: (pid) =>
              Effect.sync(() => {
                processes.lookups.push(pid);
                return processes.threads.get(pid) ?? null;
              }),
          }),
        ),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { DP_RUN_FEED: feed } }))),
        Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/home/fixture")),
        Layer.provide(NodeServices.layer),
      ),
    );
    return Context.get(context, DispatchFeedIngest);
  }).pipe(Effect.orDie);
  const service = yield* build;

  const link = (threadId: ThreadId, workdir: string | null, releasedAt: string | null = null) =>
    store.putLink({
      threadId,
      overseerThreadId: COORDINATOR,
      reason: "dispatch-driver",
      createdAt: stamp(-1000),
      createdBy: "auto",
      releasedAt,
      workdir,
    });

  const append = (...rows: ReadonlyArray<object>) =>
    fs.writeFileString(
      feed,
      rows
        .map((row) => {
          const withSeq = "seq" in row ? row : { ...row, seq: sequence.next };
          sequence.next = (withSeq as { seq: number }).seq + 1;
          return `${JSON.stringify(withSeq)}\n`;
        })
        .join(""),
      { flag: "a" },
    );
  const appendRaw = (text: string) => fs.writeFileString(feed, text, { flag: "a" });

  const at = (seconds: number) => TestClock.setTime(NOW0 + seconds * 1000);
  const refreshAt = (seconds: number) => at(seconds).pipe(Effect.andThen(service.refresh));

  const facts = (threadId: ThreadId = DRIVER) =>
    store
      .getFacts(threadId)
      .pipe(Effect.map((stored) => new Map(stored.map((fact) => [fact.factKey, fact] as const))));
  const current = service.runs.pipe(Effect.map((runs) => runs[0]!));

  const queue = yield* Queue.unbounded<DispatchFeedChange>();
  yield* Stream.runForEach(service.changes, (change) => Queue.offer(queue, change)).pipe(
    Effect.forkScoped,
  );
  yield* Effect.yieldNow;
  const take = (count: number) =>
    Effect.forEach(
      Array.from({ length: count }, () => 0),
      () => Queue.take(queue),
    );

  return {
    fs,
    feed,
    calls,
    dp,
    processes,
    failing,
    sql,
    store,
    service,
    build,
    link,
    append,
    appendRaw,
    at,
    refreshAt,
    facts,
    current,
    take,
    queue,
  };
});

type Harness = Effect.Success<typeof harness>;

/** A server that has never read the feed. */
const withNewServer = <A, E>(body: (h: Harness) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.scoped(harness.pipe(Effect.flatMap(body))).pipe(Effect.provide(NodeServices.layer));

/** A server that already holds a position in the feed, so every row a test appends is news. */
const withHarness = <A, E>(body: (h: Harness) => Effect.Effect<A, E, Scope.Scope>) =>
  withNewServer((h) =>
    h.fs
      .writeFileString(h.feed, "")
      .pipe(Effect.andThen(h.service.refresh), Effect.andThen(Effect.suspend(() => body(h)))),
  );

const valueOf = (facts: Map<string, { readonly value: unknown }>, key: string) =>
  facts.get(key)!.value;

const kinds = (changes: ReadonlyArray<DispatchFeedChange>) => changes.map((change) => change.kind);
const runOf = (change: DispatchFeedChange | undefined) => {
  if (change === undefined || !("run" in change)) throw new Error("expected a run change");
  return change.run;
};
const stageOf = (facts: Map<string, { readonly value: unknown }>) =>
  (facts.get("stage")?.value as { readonly stage: string } | undefined)?.stage;

const sentinel = (h: Harness, seconds: number) =>
  Effect.gen(function* () {
    yield* h.append(opened(seconds, { run: "r-sentinel", dir: "/work/sentinel", pid: 1 }));
    yield* h.refreshAt(seconds);
    const [event] = yield* h.take(1);
    assert.strictEqual(runOf(event).run, "r-sentinel");
  });

const seedDurations = (h: Harness, part: string, seconds: ReadonlyArray<number>, startAt: number) =>
  Effect.forEach(seconds, (value, index) =>
    h.store.appendPhaseDuration({
      part,
      phase: `seed-${part}-${index}`,
      seconds: value,
      settledAt: stamp(startAt + index),
    }),
  );

const nextExpectedOf = (h: Harness) =>
  h.facts().pipe(Effect.map((facts) => facts.get("nextExpected")?.value));

it.effect("finds a wave relaunch or heartbeat after failure across refresh and restart", () =>
  withHarness((h) =>
    Effect.gen(function* () {
      yield* h.append(
        opened(0),
        settledRun(10, "failed"),
        gateOpened(12),
        opened(13, { pid: 22, part: "elsewhere" }),
        heartbeat(14, { wave: 2 }),
      );
      yield* h.refreshAt(15);
      const lookup = (source: DispatchFeedIngest["Service"], until = 610) =>
        source.latestLaunchAfter(
          { dir: DIR, initiative: null, part: "core", wave: 1 },
          stamp(10),
          stamp(until),
        );
      assert.isNull(yield* lookup(h.service));
      yield* h.append(heartbeat(20), opened(30, { pid: 23 }), opened(620, { pid: 24 }));
      yield* h.refreshAt(620);
      assert.deepEqual(yield* lookup(h.service), { kind: "launch", at: stamp(30) });
      const restarted = yield* h.build;
      h.failing.load = true;
      yield* restarted.refresh;
      assert.isUndefined(yield* lookup(restarted));
      h.failing.load = false;
      yield* restarted.refresh;
      assert.deepEqual(yield* lookup(restarted, 25), { kind: "heartbeat", at: stamp(20) });
      assert.deepEqual(yield* lookup(restarted), { kind: "launch", at: stamp(30) });
    }),
  ),
);

it.effect("counts a relaunch of the same initiative from another folder, but no heartbeat", () =>
  withHarness((h) =>
    Effect.gen(function* () {
      const elsewhere = (pid: number, extra: object) => ({ pid, dir: "/work/again", ...extra });
      yield* h.append(
        opened(0, { initiative: "init" }),
        settledRun(10, "failed"),
        opened(12, elsewhere(22, { initiative: "another" })),
        opened(13, elsewhere(23, { run: "r-bare" })),
      );
      yield* h.refreshAt(15);
      const lookup = (initiative: string | null) =>
        h.service.latestLaunchAfter({ dir: DIR, initiative, part: "core", wave: 1 }, stamp(10));
      assert.isNull(yield* lookup("init"));
      assert.isNull(yield* lookup(null));
      yield* h.append(opened(30, elsewhere(24, { run: "r-again", initiative: "init" })));
      yield* h.refreshAt(31);
      assert.deepEqual(yield* lookup("init"), { kind: "launch", at: stamp(30) });
      assert.isNull(yield* lookup(null));
    }),
  ),
);

describe("DispatchFeedIngest stages", () => {
  it.effect("walks building, testing and ready-to-merge from the run's feed rows", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);

        yield* h.append(opened(0));
        yield* h.refreshAt(5);
        let facts = yield* h.facts();
        assert.deepStrictEqual(facts.get("stage")?.value, {
          stage: "building",
          step: "step 1 · 0 of 2 tasks",
          stageSource: "dispatch",
        });
        assert.strictEqual(facts.get("stage")?.source, "dispatch-feed");
        assert.strictEqual(facts.get("stage")?.observedAt, stamp(0));
        assert.deepStrictEqual(facts.get("progress")?.value, [
          { kind: "phases", done: 0, total: 2 },
        ]);

        yield* h.append(phase(30, "p1"));
        yield* h.refreshAt(31);
        facts = yield* h.facts();
        assert.deepStrictEqual(facts.get("stage")?.value, {
          stage: "building",
          step: "step 1 · 1 of 2 tasks",
          stageSource: "dispatch",
        });
        assert.deepStrictEqual(facts.get("progress")?.value, [
          { kind: "phases", done: 1, total: 2 },
        ]);

        yield* h.append(phase(60, "p2"), settledRun(61, "awaiting-gate"));
        yield* h.refreshAt(62);
        facts = yield* h.facts();
        assert.deepStrictEqual(facts.get("stage")?.value, {
          stage: "testing",
          step: null,
          stageSource: "dispatch",
        });
        assert.deepStrictEqual(facts.get("waitingOn")?.value, {
          kind: "dispatch-gate",
          label: "gate",
          since: stamp(61),
        });

        yield* h.append(gateOpened(63));
        yield* h.refreshAt(64);
        facts = yield* h.facts();
        assert.strictEqual(stageOf(facts), "testing");
        assert.deepStrictEqual(facts.get("waitingOn")?.value, {
          kind: "dispatch-gate",
          label: "gate",
          since: stamp(61),
        });

        yield* h.append(gateSettled(100, "passed"));
        yield* h.refreshAt(101);
        facts = yield* h.facts();
        assert.deepStrictEqual(facts.get("stage")?.value, {
          stage: "ready-to-merge",
          step: null,
          stageSource: "dispatch",
        });
        assert.strictEqual(facts.get("stage")?.source, "dispatch-feed");
        assert.strictEqual(facts.get("waitingOn")?.value, null);
        assert.deepStrictEqual(facts.get("progress")?.value, [
          { kind: "phases", done: 2, total: 2 },
        ]);
      }),
    ),
  );

  it.effect("moves a failed gate to fixing and a blocked gate to blocked", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(
          opened(0),
          phase(10, "p1"),
          phase(20, "p2"),
          settledRun(21, "awaiting-gate"),
          gateOpened(22),
          gateSettled(40, "failed", { failed: "lint, unit" }),
        );
        yield* h.refreshAt(41);
        let facts = yield* h.facts();
        assert.deepStrictEqual(facts.get("stage")?.value, {
          stage: "fixing",
          step: null,
          stageSource: "dispatch",
        });
        assert.deepStrictEqual((yield* h.current).gate, {
          outcome: "failed",
          revision: "abc1234",
          failed: ["lint", "unit"],
          reused: false,
        });

        yield* h.append(gateSettled(50, "blocked", { reused: true }));
        yield* h.refreshAt(51);
        facts = yield* h.facts();
        assert.strictEqual(stageOf(facts), "blocked");
        assert.strictEqual((yield* h.current).gate?.reused, true);
      }),
    ),
  );

  it.effect("keeps a gate result that was never opened as a settled gate", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(
          opened(0),
          phase(10, "p1"),
          settledRun(20, "awaiting-gate"),
          gateSettled(30, "passed", { reused: true }),
        );
        yield* h.refreshAt(31);
        assert.strictEqual(stageOf(yield* h.facts()), "ready-to-merge");
        const run = yield* h.current;
        assert.strictEqual(run.role, "gate");
        assert.strictEqual(run.state, "settled");
        assert.strictEqual(run.gate?.reused, true);
      }),
    ),
  );

  it.effect("counts a retried phase once and returns from fixing to building", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0), phase(10, "p1", false));
        yield* h.refreshAt(11);
        assert.strictEqual(stageOf(yield* h.facts()), "fixing");
        assert.deepStrictEqual((yield* h.current).phases, { total: 2, passed: 0, failed: 1 });

        yield* h.append(phase(20, "p1", true));
        yield* h.refreshAt(21);
        assert.deepStrictEqual((yield* h.current).phases, { total: 2, passed: 1, failed: 0 });
        assert.deepStrictEqual((yield* h.facts()).get("stage")?.value, {
          stage: "building",
          step: "step 1 · 1 of 2 tasks",
          stageSource: "dispatch",
        });
      }),
    ),
  );

  it.effect.each([
    { outcome: "failed", kind: "run-failed" },
    { outcome: "aborted", kind: "run-failed" },
    { outcome: "awaiting-gate", kind: "run-changed" },
  ] as const)("announces a run that settles $outcome as $kind", ({ outcome, kind }) =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0), settledRun(10, outcome));
        yield* h.refreshAt(11);
        const events = yield* h.take(2);
        assert.deepStrictEqual(kinds(events), ["run-changed", kind]);
        assert.strictEqual(runOf(events[1]).outcome, outcome);
        assert.strictEqual(runOf(events[1]).state, "settled");
        const facts = yield* h.facts();
        assert.strictEqual(stageOf(facts), outcome === "awaiting-gate" ? "testing" : "blocked");
        assert.strictEqual(facts.get("run")?.budgetSeconds, null);
      }),
    ),
  );

  it.effect("sets done when the part is merged and leaves other parts and initiatives alone", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(
          opened(0, { initiative: "init-one" }),
          phase(10, "p1"),
          merged(20, { part: "other-part" }),
        );
        yield* h.refreshAt(21);
        assert.strictEqual(stageOf(yield* h.facts()), "building");

        yield* h.append(merged(30, { initiative: "init-two" }));
        yield* h.refreshAt(31);
        assert.strictEqual(stageOf(yield* h.facts()), "building");

        yield* h.append(merged(40));
        yield* h.refreshAt(41);
        assert.deepStrictEqual((yield* h.facts()).get("stage")?.value, {
          stage: "done",
          step: null,
          stageSource: "dispatch",
        });
        const run = yield* h.current;
        assert.strictEqual(run.outcome, "part-merged");
        assert.strictEqual(run.state, "settled");
      }),
    ),
  );
});

describe("DispatchFeedIngest liveness", () => {
  it.effect(
    "keeps a run open at exactly three intervals and confirms it with dp one second later",
    () =>
      withHarness((h) =>
        Effect.gen(function* () {
          yield* h.link(DRIVER, DIR);
          yield* h.append(opened(0), heartbeat(10));
          yield* h.refreshAt(190);
          assert.strictEqual((yield* h.current).state, "open");
          assert.strictEqual(h.calls.length, 0);

          yield* h.refreshAt(191);
          const run = yield* h.current;
          assert.strictEqual(run.state, "silent");
          assert.strictEqual(run.lastRowAt, stamp(10));
          assert.strictEqual(run.silenceConfirmed, "alive");
          assert.strictEqual(h.calls.length, 1);
          const call = h.calls[0]!;
          assert.strictEqual(call.command, "dp");
          assert.deepStrictEqual(call.args, ["wave", "status", "1", "--part", "core", "--json"]);
          assert.strictEqual(call.cwd, DIR);
          assert.strictEqual(call.timeout, "15 seconds");

          const facts = yield* h.facts();
          assert.strictEqual(facts.get("run")?.value, null);
          assert.strictEqual(facts.get("run")?.observedAt, stamp(10));
          assert.strictEqual(facts.get("run")?.source, "dispatch-feed");
          assert.strictEqual(facts.get("progress")?.value, null);
          assert.strictEqual(facts.get("progress")?.observedAt, stamp(10));
        }),
      ),
  );

  it.effect("uses the interval the heartbeat reports, not a fixed 180 seconds", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0), heartbeat(10, { every_s: 30 }));
        yield* h.refreshAt(100);
        assert.strictEqual((yield* h.current).state, "open");
        assert.strictEqual(h.calls.length, 0);

        yield* h.refreshAt(101);
        assert.strictEqual((yield* h.current).state, "silent");
        assert.strictEqual(h.calls.length, 1);
      }),
    ),
  );

  it.effect("assumes a 60 second interval for a run that never sent a heartbeat", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0));
        yield* h.refreshAt(180);
        assert.strictEqual((yield* h.current).state, "open");
        yield* h.refreshAt(181);
        assert.strictEqual((yield* h.current).state, "silent");
      }),
    ),
  );

  it.effect("a heartbeat renews freshness and changes nothing else", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0), phase(30, "p1"));
        yield* h.refreshAt(31);
        const before = yield* h.facts();

        yield* h.append(heartbeat(100));
        yield* h.refreshAt(101);
        const run = yield* h.current;
        assert.strictEqual(run.lastRowAt, stamp(100));
        assert.deepStrictEqual(run.phases, { total: 2, passed: 1, failed: 0 });
        const after = yield* h.facts();
        assert.deepStrictEqual(after.get("stage")?.value, before.get("stage")?.value);
        assert.deepStrictEqual(after.get("progress")?.value, before.get("progress")?.value);
        assert.strictEqual(after.get("run")?.observedAt, stamp(100));
        assert.strictEqual((yield* h.store.listPhaseDurations({ limit: 10 })).length, 1);

        yield* h.take(2);
        yield* sentinel(h, 101);
      }),
    ),
  );

  it.effect("ignores a heartbeat for a process it never saw open", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(heartbeat(10, { pid: 999 }));
        yield* h.refreshAt(11);
        assert.deepStrictEqual(yield* h.service.runs, []);
        assert.strictEqual((yield* h.store.listFacts()).length, 0);
      }),
    ),
  );

  it.effect("confirms silence once per silence and announces run-silent once", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0), heartbeat(10));
        yield* h.refreshAt(191);
        yield* h.refreshAt(400);
        yield* h.refreshAt(401);
        assert.strictEqual(h.calls.length, 1);

        yield* h.append(heartbeat(450));
        yield* h.refreshAt(451);
        const revived = yield* h.current;
        assert.strictEqual(revived.state, "open");
        assert.strictEqual(revived.silenceConfirmed, null);
        assert.strictEqual(revived.lastRowAt, stamp(450));
        assert.strictEqual((valueOf(yield* h.facts(), "run") as DispatchRunView).state, "open");

        yield* h.refreshAt(630);
        assert.strictEqual(h.calls.length, 1);
        yield* h.refreshAt(631);
        assert.strictEqual(h.calls.length, 2);

        const events = yield* h.take(4);
        assert.deepStrictEqual(kinds(events), [
          "run-changed",
          "run-silent",
          "run-changed",
          "run-silent",
        ]);
        assert.strictEqual(runOf(events[1]).state, "silent");
        assert.strictEqual(runOf(events[1]).silenceConfirmed, "alive");
        yield* sentinel(h, 631);
      }),
    ),
  );

  const confirmations: ReadonlyArray<{
    readonly name: string;
    readonly reply: Reply;
    readonly want: "alive" | "gone" | "unknown";
  }> = [
    { name: "alive", reply: aliveReply(true), want: "alive" },
    { name: "gone", reply: aliveReply(false), want: "gone" },
    { name: "a different pid owns the part", reply: aliveReply(true, 9999), want: "gone" },
    { name: "dp timed out", reply: output({ timedOut: true, code: 1 }), want: "unknown" },
    { name: "the runner timed out", reply: "timeout", want: "unknown" },
    { name: "dp is not installed", reply: "no-dp", want: "unknown" },
    {
      name: "dp exits non-zero",
      reply: output({
        code: 1,
        stdout: JSON.stringify({ parts: [{ part: "core", alive: true }] }),
      }),
      want: "unknown",
    },
    { name: "dp prints garbage", reply: output({ stdout: "not json" }), want: "unknown" },
    {
      name: "the part is missing",
      reply: statusReply({ part: "elsewhere", alive: true, pid: PID }),
      want: "unknown",
    },
    {
      name: "another wave is reported",
      reply: statusReply({ part: "core", wave: 2, alive: true, pid: PID }),
      want: "unknown",
    },
    {
      name: "alive is not reported",
      reply: statusReply({ part: "core", pid: PID }),
      want: "unknown",
    },
  ];
  it.effect.each(confirmations)("reports silenceConfirmed $want when $name", ({ reply, want }) =>
    withHarness((h) =>
      Effect.gen(function* () {
        h.dp.reply = reply;
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0));
        yield* h.refreshAt(181);
        const run = yield* h.current;
        assert.strictEqual(run.state, "silent");
        assert.strictEqual(run.silenceConfirmed, want);
        assert.strictEqual(h.calls.length, 1);
        const [event] = yield* h.take(2).pipe(Effect.map((events) => events.slice(1)));
        assert.strictEqual(event!.kind, "run-silent");
        assert.strictEqual(runOf(event).silenceConfirmed, want);
      }),
    ),
  );

  it.effect("confirms a silent gate with dp and never asks about a settled run", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(
          opened(0),
          settledRun(5, "awaiting-gate"),
          gateOpened(6),
          heartbeat(10, { pid: GATE_PID, role: "gate" }),
        );
        yield* h.refreshAt(190);
        assert.strictEqual(h.calls.length, 0);
        yield* h.refreshAt(191);
        assert.strictEqual(h.calls.length, 1);
        assert.deepStrictEqual(h.calls[0]!.args, [
          "wave",
          "status",
          "1",
          "--part",
          "core",
          "--json",
        ]);
        const run = yield* h.current;
        assert.strictEqual(run.role, "gate");
        assert.strictEqual(run.state, "silent");
        const stored = yield* h.store.listDispatchRuns();
        assert.strictEqual(stored.find((entry) => entry.pid === PID)?.view.state, "settled");
        assert.strictEqual(stored.find((entry) => entry.pid === GATE_PID)?.view.state, "silent");
      }),
    ),
  );

  it.effect("never asks dp about a run that settled", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0), settledRun(5, "failed"));
        yield* h.refreshAt(10_000);
        assert.strictEqual(h.calls.length, 0);
        assert.strictEqual((yield* h.current).state, "settled");
      }),
    ),
  );
});

describe("DispatchFeedIngest next expected event", () => {
  it.effect("gives no deadline under five samples and the 80th percentile at five", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0, { phases: 8 }));
        const settleTimes = [10, 30, 60, 100];
        for (const [index, seconds] of settleTimes.entries()) {
          yield* h.append(phase(seconds, `p${index}`));
          yield* h.refreshAt(seconds + 1);
          assert.strictEqual(yield* nextExpectedOf(h), null);
        }

        yield* h.append(phase(150, "p4"));
        yield* h.refreshAt(151);
        assert.deepStrictEqual(yield* nextExpectedOf(h), {
          label: "next phase settles",
          dueAt: stamp(190),
          basis: "measured",
          samples: 5,
        });
        const stored = yield* h.store.listPhaseDurations({ part: "core", limit: 10 });
        assert.deepStrictEqual(
          stored.map((entry) => entry.seconds),
          [50, 40, 30, 20, 10],
        );
      }),
    ),
  );

  it.effect("falls back to every part when the part has fewer than five samples", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* seedDurations(h, "other", [10, 20, 30, 40, 50], -5000);
        yield* h.append(opened(0, { phases: 8 }));
        yield* h.refreshAt(1);
        assert.deepStrictEqual(yield* nextExpectedOf(h), {
          label: "next phase settles",
          dueAt: stamp(40),
          basis: "measured",
          samples: 5,
        });

        yield* h.append(phase(100, "p0"));
        yield* h.refreshAt(101);
        assert.deepStrictEqual(yield* nextExpectedOf(h), {
          label: "next phase settles",
          dueAt: stamp(150),
          basis: "measured",
          samples: 6,
        });
      }),
    ),
  );

  it.effect("gives no deadline while all parts together have four samples, and one at five", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* seedDurations(h, "other", [10, 20, 30, 40], -5000);
        yield* h.append(opened(0, { phases: 8 }));
        yield* h.refreshAt(1);
        assert.strictEqual(yield* nextExpectedOf(h), null);

        yield* h.append(phase(20, "p0"));
        yield* h.refreshAt(21);
        assert.deepStrictEqual(yield* nextExpectedOf(h), {
          label: "next phase settles",
          dueAt: stamp(50),
          basis: "measured",
          samples: 5,
        });
      }),
    ),
  );

  it.effect("uses the part's own samples when it has five, not the other parts' slower ones", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* seedDurations(h, "core", [100, 100, 100, 100, 100], -5000);
        yield* seedDurations(h, "other", [500, 500, 500, 500, 500], -4000);
        yield* h.append(opened(0, { phases: 8 }));
        yield* h.refreshAt(1);
        assert.deepStrictEqual(yield* nextExpectedOf(h), {
          label: "next phase settles",
          dueAt: stamp(100),
          basis: "measured",
          samples: 5,
        });
      }),
    ),
  );

  it.effect("looks only at the newest fifty samples", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* seedDurations(
          h,
          "core",
          Array.from({ length: 50 }, () => 1000),
          -10_000,
        );
        yield* seedDurations(
          h,
          "core",
          Array.from({ length: 50 }, () => 10),
          -5000,
        );
        yield* h.append(opened(0, { phases: 8 }));
        yield* h.refreshAt(1);
        assert.deepStrictEqual(yield* nextExpectedOf(h), {
          label: "next phase settles",
          dueAt: stamp(10),
          basis: "measured",
          samples: 50,
        });
      }),
    ),
  );

  it.effect("gives no deadline once every phase has passed or the run has settled", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* seedDurations(h, "core", [10, 10, 10, 10, 10], -5000);
        yield* h.append(opened(0, { phases: 1 }));
        yield* h.refreshAt(1);
        assert.notStrictEqual(yield* nextExpectedOf(h), null);

        yield* h.append(phase(20, "p0"));
        yield* h.refreshAt(21);
        assert.strictEqual(yield* nextExpectedOf(h), null);
      }),
    ),
  );

  it.effect(
    "measures each launch from its own previous settle, and ignores a zero-length phase",
    () =>
      withHarness((h) =>
        Effect.gen(function* () {
          yield* h.link(DRIVER, DIR);
          yield* h.append(
            opened(0),
            opened(5, { run: "r-beta", dir: "/work/beta", pid: 77 }),
            phase(15, "p0", true, { run: "r-beta", dir: "/work/beta", pid: 77 }),
            phase(20, "p0", true),
            phase(20, "p1", true, { run: "r-beta", dir: "/work/beta", pid: 77 }),
          );
          yield* h.refreshAt(21);
          const stored = yield* h.store.listPhaseDurations({ limit: 10 });
          assert.deepStrictEqual(
            stored.map((entry) => entry.seconds).toSorted((a, b) => a - b),
            [5, 10, 20],
          );
        }),
      ),
  );
});

describe("DispatchFeedIngest bookmark", () => {
  const writes: ReadonlyArray<FailingWrite> = [
    "putDispatchRun",
    "appendPhaseDuration",
    "putFact",
    "putCursor",
  ];
  it.effect.each(writes)(
    "stores nothing and keeps the bookmark when %s fails, then reads the rows again",
    (write) =>
      withHarness((h) =>
        Effect.gen(function* () {
          yield* h.link(DRIVER, DIR);
          const before = yield* h.store.getCursor("run-feed");
          yield* h.append(opened(0), phase(30, "p0"));

          h.failing.write = write;
          yield* h.refreshAt(31);
          assert.deepStrictEqual(yield* h.store.getCursor("run-feed"), before);
          assert.deepStrictEqual(yield* h.store.listDispatchRuns(), []);
          assert.deepStrictEqual(yield* h.store.listPhaseDurations({ limit: 10 }), []);
          assert.strictEqual((yield* h.store.listFacts()).length, 0);
          assert.deepStrictEqual(yield* h.service.runs, []);
          const failed = yield* h.service.health;
          assert.strictEqual(failed.state, "failed");
          assert.strictEqual(failed.source, "dispatch-feed");

          h.failing.write = null;
          yield* h.refreshAt(32);
          assert.strictEqual(Option.getOrThrow(yield* h.store.getCursor("run-feed")).seq, 2);
          const run = yield* h.current;
          assert.deepStrictEqual(run.phases, { total: 2, passed: 1, failed: 0 });
          const durations = yield* h.store.listPhaseDurations({ limit: 10 });
          assert.deepStrictEqual(
            durations.map((entry) => [entry.phase, entry.seconds]),
            [["p0", 30]],
          );
          assert.strictEqual(stageOf(yield* h.facts()), "building");
          assert.strictEqual((yield* h.service.health).state, "live");
        }),
      ),
  );

  it.effect("advances the bookmark past rows already stored and does not fold them twice", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0), phase(30, "p0"));
        yield* h.refreshAt(31);
        yield* h.refreshAt(32);
        yield* h.refreshAt(33);
        assert.strictEqual((yield* h.store.listPhaseDurations({ limit: 10 })).length, 1);
        assert.deepStrictEqual((yield* h.current).phases, { total: 2, passed: 1, failed: 0 });
        const cursor = yield* h.store.getCursor("run-feed");
        assert.strictEqual(Option.getOrThrow(cursor).seq, 2);
      }),
    ),
  );

  it.effect("picks up where the stored bookmark left off after a restart", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0), phase(30, "p0"));
        yield* h.refreshAt(31);

        const restarted = yield* h.build;
        yield* h.append(phase(60, "p1"));
        yield* h.at(61);
        yield* restarted.refresh;
        const runs = yield* restarted.runs;
        assert.strictEqual(runs.length, 1);
        assert.deepStrictEqual(runs[0]!.phases, { total: 2, passed: 2, failed: 0 });
        assert.strictEqual((yield* h.store.listDispatchRuns()).length, 1);
      }),
    ),
  );
});

describe("DispatchFeedIngest first read", () => {
  it.effect("keeps only what is still running, and announces nothing from the past", () =>
    withNewServer((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        const dead = { run: "r-dead", part: "dead", dir: "/work/dead", pid: 30 };
        const failed = { run: "r-failed", part: "failed", pid: 31 };
        const gate = { part: "gate" };
        yield* h.append(
          opened(0, dead),
          opened(400, failed),
          { ...settledRun(410, "failed"), ...failed },
          raised(411, "past", { part: "failed", needs_person: true }),
          gateOpened(420, gate),
          gateSettled(430, "failed", { ...gate, failed: "unit" }),
          opened(440),
          phase(450, "p0"),
          raised(460, "still-open"),
        );
        yield* h.refreshAt(500);
        const kept = yield* h.store.listDispatchRuns();
        assert.deepStrictEqual(
          kept.map(({ view }) => [view.part, view.state, view.phases.passed]),
          [["core", "open", 1]],
        );
        assert.deepStrictEqual(
          (yield* h.current).openDecisions.map((decision) => decision.id),
          ["still-open"],
        );
        assert.strictEqual(stageOf(yield* h.facts()), "building");
        assert.strictEqual(h.calls.length, 0);

        yield* h.append(phase(505, "p1"), heartbeat(505, dead));
        yield* h.refreshAt(506);
        assert.deepStrictEqual(
          (yield* h.store.listDispatchRuns()).map(({ view }) => [view.part, view.state]).toSorted(),
          [
            ["core", "open"],
            ["dead", "open"],
          ],
        );
        const [first, second] = yield* h.take(2);
        assert.strictEqual(first!.kind, "run-changed");
        assert.deepStrictEqual(runOf(first).phases, { total: 2, passed: 2, failed: 0 });
        assert.strictEqual(second!.kind, "run-changed");
      }),
    ),
  );

  it.effect("the next run of a part does not take over a dead run's old decision", () =>
    withNewServer((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0, { run: "r-dead", pid: 30 }), raised(1, "old"));
        yield* h.refreshAt(10_800);
        assert.deepStrictEqual(yield* h.store.listDispatchRuns(), []);

        yield* h.append(opened(10_810), raised(10_811, "new"));
        yield* h.refreshAt(10_812);
        assert.deepStrictEqual(
          (yield* h.current).openDecisions.map((decision) => decision.id),
          ["new"],
        );
      }),
    ),
  );
});

describe("DispatchFeedIngest decisions", () => {
  it.effect("sets waiting-on person for a decision that needs a person", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0), raised(10, "d1", { needs_person: true }));
        yield* h.refreshAt(11);
        const facts = yield* h.facts();
        assert.deepStrictEqual(facts.get("waitingOn")?.value, {
          kind: "person",
          label: "decision: scope",
          since: stamp(10),
        });
        assert.deepStrictEqual(facts.get("stage")?.value, {
          stage: "blocked",
          step: null,
          stageSource: "dispatch",
        });
        assert.deepStrictEqual((yield* h.current).openDecisions, [
          {
            id: "d1",
            kind: "scope",
            personOnly: null,
            needsPerson: true,
            dir: DIR,
            raisedAt: stamp(10),
          },
        ]);
        const events = yield* h.take(2);
        assert.deepStrictEqual(kinds(events), ["run-changed", "decision-opened"]);
        assert.strictEqual(runOf(events[1]).openDecisions[0]!.id, "d1");
      }),
    ),
  );

  it.effect.each([
    { personOnly: "secret", want: "secret" },
    { personOnly: "grant", want: "outside-grant" },
  ] as const)("waits on a person for a person-only $personOnly decision", ({ personOnly, want }) =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0), raised(10, "d1", { person_only: personOnly }));
        yield* h.refreshAt(11);
        const facts = yield* h.facts();
        assert.strictEqual((valueOf(facts, "waitingOn") as { kind: string }).kind, "person");
        assert.strictEqual(stageOf(facts), "blocked");
        assert.strictEqual((yield* h.current).openDecisions[0]!.personOnly, want);
      }),
    ),
  );

  it.effect("waits on the dispatch decision, without blocking, when no person is needed", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0), raised(10, "d1"));
        yield* h.refreshAt(11);
        const facts = yield* h.facts();
        assert.deepStrictEqual(facts.get("waitingOn")?.value, {
          kind: "dispatch-decision",
          label: "decision: scope",
          since: stamp(10),
        });
        assert.strictEqual(stageOf(facts), "building");
      }),
    ),
  );

  it.effect("keeps when the wait began while the same decision stays open", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0), raised(10, "d1", { needs_person: true }), phase(50, "p0"));
        yield* h.refreshAt(51);
        const wait = (yield* h.facts()).get("waitingOn")?.value as { since: string };
        assert.strictEqual(wait.since, stamp(10));
      }),
    ),
  );

  it.effect("records a decision a delegate resolved and stops waiting on a person for it", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0), raised(10, "d1", { needs_person: true }));
        yield* h.refreshAt(11);
        assert.strictEqual(
          (valueOf(yield* h.facts(), "waitingOn") as { kind: string }).kind,
          "person",
        );

        yield* h.append(
          resolved(20, "d1", { chosen_by: "delegate", chosen_via: `delegate:${COORDINATOR}` }),
        );
        yield* h.refreshAt(21);
        const run = yield* h.current;
        assert.deepStrictEqual(run.openDecisions, []);
        assert.deepStrictEqual(run.resolvedDecisions, [
          {
            id: "d1",
            kind: "scope",
            state: "answered",
            chosenBy: "delegate",
            chosenVia: `delegate:${COORDINATOR}`,
            at: stamp(20),
            dir: DIR,
          },
        ]);
        const facts = yield* h.facts();
        assert.strictEqual(facts.get("waitingOn")?.value, null);
        assert.strictEqual(stageOf(facts), "building");
        const stored = yield* h.store.listDispatchRuns();
        assert.deepStrictEqual(stored[0]!.view.resolvedDecisions, run.resolvedDecisions);
      }),
    ),
  );

  it.effect("announces an answer even for a run it never saw open", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.append(resolved(20, "d1", { choice: "merge" }));
        yield* h.refreshAt(21);
        assert.deepStrictEqual(yield* h.take(1), [
          { kind: "decision-resolved", dir: DIR, decisionId: "d1", choice: "merge" },
        ]);
      }),
    ),
  );

  it.effect("keeps waiting on a person while another decision stays open", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(
          opened(0),
          raised(10, "d1", { needs_person: true }),
          raised(11, "d2", { needs_person: true, kind: "naming" }),
          resolved(20, "d1", { chosen_by: "delegate", chosen_via: "delegate:x" }),
          resolved(21, "unknown-id"),
        );
        yield* h.refreshAt(22);
        const run = yield* h.current;
        assert.deepStrictEqual(
          run.openDecisions.map((decision) => decision.id),
          ["d2"],
        );
        assert.deepStrictEqual(
          run.resolvedDecisions.map((decision) => decision.id),
          ["unknown-id", "d1"],
        );
        assert.deepStrictEqual((yield* h.facts()).get("waitingOn")?.value, {
          kind: "person",
          label: "decision: naming",
          since: stamp(11),
        });
      }),
    ),
  );

  it.effect.each([
    { state: "defaulted", want: "defaulted" },
    { state: "superseded", want: "superseded" },
    { state: "answered", want: "answered" },
  ] as const)(
    "records a $state decision as $want and a missing chosen_via as null",
    ({ state, want }) =>
      withHarness((h) =>
        Effect.gen(function* () {
          yield* h.link(DRIVER, DIR);
          yield* h.append(opened(0), raised(10, "d1"), resolved(20, "d1", { state }));
          yield* h.refreshAt(21);
          const [entry] = (yield* h.current).resolvedDecisions;
          assert.strictEqual(entry!.state, want);
          assert.strictEqual(entry!.chosenBy, "person");
          assert.strictEqual(entry!.chosenVia, null);
        }),
      ),
  );

  it.effect("keeps only the ten newest resolved decisions", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(
          opened(0),
          ...Array.from({ length: 11 }, (_, index) => resolved(10 + index, `d${index}`)),
        );
        yield* h.refreshAt(30);
        const kept = (yield* h.current).resolvedDecisions.map((decision) => decision.id);
        assert.strictEqual(kept.length, 10);
        assert.strictEqual(kept[0], "d10");
        assert.isFalse(kept.includes("d0"));
      }),
    ),
  );

  it.effect("puts a decision with no run of its own on the newest related run, once", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        const run = (part: string, dir: string, pid: number, extra: object = {}) => ({
          run: `r-${part}`,
          part,
          dir,
          pid,
          initiative: "init-one",
          ...extra,
        });
        yield* h.link(DRIVER, "/work/a");
        yield* h.append(
          raised(1, "before-any-run", { initiative: "init-one" }),
          opened(2, run("a", "/work/a", 11)),
          opened(3, run("b", "/work/b", 12)),
          opened(4, run("other", "/work/c", 13, { initiative: "init-two" })),
        );
        yield* h.refreshAt(5);
        assert.deepStrictEqual(kinds(yield* h.take(4)), [
          "run-changed",
          "decision-opened",
          "run-changed",
          "run-changed",
        ]);

        const main = { dir: "/work/main", wave: 2, needs_person: true };
        yield* h.append(
          raised(10, "same-part", { ...main, part: "a", initiative: "init-one" }),
          raised(11, "no-such-part", { ...main, part: "z", initiative: "init-one" }),
          raised(12, "same-folder", { dir: "/work/c", part: "z" }),
          raised(13, "other-initiative", { dir: "/work/c", part: "z", initiative: "init-new" }),
          raised(14, "unrelated", { dir: "/work/nowhere", part: "a" }),
          raised(15, "same-part", { ...main, part: "a", initiative: "init-one" }),
        );
        yield* h.refreshAt(16);
        const events = yield* h.take(3);
        assert.deepStrictEqual(
          events.map((event) => [
            event.kind,
            runOf(event).part,
            runOf(event).openDecisions.at(-1)?.id,
            runOf(event).openDecisions.at(-1)?.dir,
            runOf(event).openDecisions.at(-1)?.raisedAt,
          ]),
          [
            ["decision-opened", "a", "same-part", "/work/main", stamp(10)],
            ["decision-opened", "b", "no-such-part", "/work/main", stamp(11)],
            ["decision-opened", "other", "same-folder", "/work/c", stamp(12)],
          ],
        );
        const facts = yield* h.facts();
        assert.strictEqual(stageOf(facts), "building");
        assert.strictEqual(facts.get("waitingOn")?.value, null);

        yield* h.append(
          resolved(20, "same-part", { dir: "/work/elsewhere", part: "a", wave: 2 }),
          resolved(21, "same-part", { ...main, part: "a" }),
        );
        yield* h.refreshAt(22);
        assert.deepStrictEqual(kinds(yield* h.take(3)), [
          "decision-resolved",
          "decision-resolved",
          "run-changed",
        ]);
        const stored = (yield* h.store.listDispatchRuns()).map(({ view }) => view);
        assert.deepStrictEqual(
          stored.flatMap((view) => view.openDecisions.map((decision) => decision.id)).toSorted(),
          ["before-any-run", "no-such-part", "same-folder"],
        );
        assert.deepStrictEqual(
          stored
            .find((view) => view.part === "a")
            ?.resolvedDecisions.map(({ id, dir }) => [id, dir]),
          [["same-part", "/work/main"]],
        );
      }),
    ),
  );

  it.effect("a decision raised before any related run waits for one, also across a restart", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        const day = 86_400;
        const main = { dir: "/work/main", initiative: "init-one", needs_person: true };
        const run = { run: "r-a", part: "a", dir: "/work/a", pid: 11 };
        yield* h.append(
          raised(0, "day-old", main),
          raised(20, "answered", main),
          raised(30, "waiting", main),
          resolved(40, "answered", main),
        );
        yield* h.refreshAt(41);

        const restarted = yield* h.build;
        yield* h.append(
          opened(50, { ...run, run: "r-unrelated", part: "z", dir: "/work/z", pid: 12 }),
          opened(day + 10, { ...run, initiative: "init-one" }),
          gateOpened(day + 20, { ...run, run: "r-gate", pid: 13, initiative: "init-one", wave: 2 }),
        );
        yield* h.at(day + 21);
        yield* restarted.refresh;
        const stored = yield* h.store.listDispatchRuns();
        assert.deepStrictEqual(
          stored.flatMap(({ view }) =>
            view.openDecisions.map(({ id, dir, raisedAt }) => [view.run, id, dir, raisedAt]),
          ),
          [["r-a", "waiting", "/work/main", stamp(30)]],
        );
      }),
    ),
  );

  it.effect("a decision that waited without an initiative joins only its own part's run", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        const hours = 3600;
        const run = { run: "r-other", part: "other", dir: "/work/main", pid: 11 };
        yield* h.append(
          raised(0, "waiting", { dir: "/work/main", part: "core", wave: 1 }),
          opened(10 * hours, { ...run, initiative: "init-two" }),
        );
        yield* h.refreshAt(10 * hours + 1);
        const holders = h.store
          .listDispatchRuns()
          .pipe(
            Effect.map((stored) =>
              stored.flatMap(({ view }) => view.openDecisions.map(({ id }) => [view.run, id])),
            ),
          );
        assert.deepStrictEqual(yield* holders, []);

        yield* h.append(opened(11 * hours, { ...run, run: "r-core", part: "core", wave: 2 }));
        yield* h.refreshAt(11 * hours + 1);
        assert.deepStrictEqual(yield* holders, [["r-core", "waiting"]]);
      }),
    ),
  );

  it.effect("damaged stored decisions do not stop the feed, but a failed read does", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        const warnings: Array<unknown> = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        yield* h.append(raised(0, "waiting", { dir: "/work/main", initiative: "init-one" }));
        yield* h.refreshAt(1);
        yield* h.sql`UPDATE coordinator_kv SET value_json = '[{"id":"private-id"}]'
          WHERE key = 'setting:unlinkedDecisions'`;

        yield* h.append(opened(10));
        yield* h.at(11);
        const restarted = yield* h.build;
        h.failing.setting = true;
        yield* restarted.refresh;
        assert.strictEqual((yield* restarted.health).state, "failed");
        assert.deepStrictEqual(yield* h.store.listDispatchRuns(), []);

        h.failing.setting = false;
        yield* restarted.refresh.pipe(
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        );
        assert.strictEqual((yield* restarted.health).state, "live");
        assert.lengthOf(yield* h.store.listDispatchRuns(), 1);
        assert.lengthOf(warnings, 1);
        assert.notInclude(JSON.stringify(warnings), "private-id");
      }),
    ),
  );

  it.effect("leaves a wait another source wrote and clears only the feed's own", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        const foreign = {
          kind: "coordinator",
          label: "call pending",
          since: stamp(-50),
        };
        yield* h.store.putFact({
          threadId: DRIVER,
          factKey: "waitingOn",
          value: foreign,
          source: "coordinator",
          observedAt: stamp(-50),
          budgetSeconds: null,
        });

        yield* h.append(opened(0));
        yield* h.refreshAt(1);
        let fact = (yield* h.facts()).get("waitingOn")!;
        assert.strictEqual(fact.source, "coordinator");
        assert.deepStrictEqual(fact.value, foreign);

        yield* h.append(raised(10, "d1", { needs_person: true }));
        yield* h.refreshAt(11);
        fact = (yield* h.facts()).get("waitingOn")!;
        assert.strictEqual(fact.source, "dispatch-feed");
        assert.strictEqual((fact.value as { kind: string }).kind, "person");

        yield* h.append(resolved(20, "d1"));
        yield* h.refreshAt(21);
        fact = (yield* h.facts()).get("waitingOn")!;
        assert.strictEqual(fact.source, "dispatch-feed");
        assert.strictEqual(fact.value, null);
      }),
    ),
  );
});

describe("DispatchFeedIngest thread mapping", () => {
  it.effect("links a run to the thread its process names, and never derives a stage from it", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, "/work/main");
        yield* h.link(SECOND_DRIVER, null);
        h.processes.threads.set(PID, DRIVER).set(22, SECOND_DRIVER);
        const other = { part: "other", dir: "/work/beta", run: "r-other", pid: 22 };
        yield* h.append(
          opened(0, { initiative: "init-one" }),
          opened(1, { ...other, initiative: "init-one" }),
          phase(10, "p0"),
          merged(20),
        );
        yield* h.refreshAt(21);
        const threads = new Map(
          (yield* h.service.runs).map((run) => [run.part, [run.outcome, run.threadId]]),
        );
        assert.deepStrictEqual(threads.get("core"), ["part-merged", DRIVER]);
        assert.deepStrictEqual(threads.get("other"), [null, SECOND_DRIVER]);
        const parts = (yield* h.store.listDispatchRuns()).map(({ view }) => view);
        assert.strictEqual(finishedShare(parts), 0.5);
        assert.strictEqual(finishedShare([...parts, ...parts.slice(0, 1)]), 0.5);
        const retry = { ...parts.find((part) => part.part === "other")!, part: "core" };
        assert.strictEqual(finishedShare([retry, ...parts]), 0.5);
        assert.strictEqual(
          finishedShare([{ ...retry, phases: { total: 4, passed: 2, failed: 0 } }]),
          0.5,
        );
        assert.strictEqual((yield* h.store.listFacts()).length, 0);
      }),
    ),
  );

  it.effect(
    "looks up a process only while its row is fresh, then falls back to a related run",
    () =>
      withHarness((h) =>
        Effect.gen(function* () {
          const inOne = { initiative: "init-one" };
          const threadOf = (pid: number) =>
            h.store
              .listDispatchRuns()
              .pipe(Effect.map((runs) => runs.find((run) => run.pid === pid)?.view.threadId));
          for (const pid of [21, 22, 23]) h.processes.threads.set(pid, DRIVER);
          h.processes.threads.set(24, SECOND_DRIVER);

          yield* h.append(opened(0, { ...inOne, pid: 21 }));
          yield* h.refreshAt(120);
          assert.deepStrictEqual(h.processes.lookups, []);
          assert.isUndefined(yield* threadOf(21));

          yield* h.append(gateOpened(200, { ...inOne, pid: 22 }));
          yield* h.refreshAt(319);
          assert.deepStrictEqual(h.processes.lookups, [22]);
          assert.strictEqual(yield* threadOf(22), DRIVER);

          yield* h.append(
            opened(400, { ...inOne, pid: 24, part: "stale" }),
            opened(519, { ...inOne, pid: 30, part: "unreadable" }),
            opened(519, { initiative: "init-two", pid: 31 }),
            opened(519, { ...inOne, pid: 32, dir: "/work/beta" }),
          );
          yield* h.refreshAt(520);
          assert.deepStrictEqual(h.processes.lookups, [22, 30, 31, 32]);
          assert.strictEqual(yield* threadOf(24), DRIVER);
          assert.strictEqual(yield* threadOf(30), DRIVER);
          assert.isUndefined(yield* threadOf(31));
          assert.isUndefined(yield* threadOf(32));
        }),
      ),
  );

  it.effect("matches the directory exactly, not by prefix, and skips released links", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, "/work");
        yield* h.link(SECOND_DRIVER, `${DIR}/sub`);
        const third = ThreadId.make("thread:third");
        const fourth = ThreadId.make("thread:fourth");
        yield* h.link(third, `${DIR}/`);
        yield* h.link(fourth, DIR, stamp(-5));
        yield* h.append(opened(0));
        yield* h.refreshAt(1);
        assert.strictEqual((yield* h.store.listFacts()).length, 0);
      }),
    ),
  );

  it.effect("writes the facts of every live thread that works in the run's directory", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.link(SECOND_DRIVER, DIR);
        yield* h.append(opened(0));
        yield* h.refreshAt(1);
        for (const thread of [DRIVER, SECOND_DRIVER]) {
          assert.strictEqual(stageOf(yield* h.facts(thread)), "building");
        }
      }),
    ),
  );
});

describe("DispatchFeedIngest source health", () => {
  it.effect("marks the source silent with the gap detail until the next clean read", () =>
    withNewServer((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        assert.strictEqual((yield* h.service.health).state, "silent");

        yield* h.append(opened(0), phase(10, "p0"));
        yield* h.refreshAt(11);
        assert.deepStrictEqual(yield* h.service.health, {
          source: "dispatch-feed",
          state: "live",
          lastHeardAt: stamp(11),
          budgetSeconds: 60,
        });

        yield* h.append({ ...phase(40, "p1"), seq: 5 });
        yield* h.refreshAt(41);
        assert.deepStrictEqual(yield* h.service.health, {
          source: "dispatch-feed",
          state: "silent",
          lastHeardAt: stamp(41),
          budgetSeconds: 60,
          detail: "2 rows of the run feed were lost (seq-jump)",
        });
        assert.deepStrictEqual((yield* h.current).phases, { total: 2, passed: 2, failed: 0 });

        yield* h.append(heartbeat(50));
        yield* h.refreshAt(51);
        assert.deepStrictEqual(yield* h.service.health, {
          source: "dispatch-feed",
          state: "live",
          lastHeardAt: stamp(51),
          budgetSeconds: 60,
        });
      }),
    ),
  );

  it.effect("skips unreadable lines and rows with an unusable timestamp", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.append(opened(0));
        yield* h.appendRaw("this is not json\n");
        yield* h.append({ ...phase(10, "p0"), ts: "last tuesday" }, phase(20, "p1"));
        yield* h.refreshAt(21);
        assert.deepStrictEqual((yield* h.current).phases, { total: 2, passed: 1, failed: 0 });
        assert.strictEqual((yield* h.store.listPhaseDurations({ limit: 10 })).length, 1);
      }),
    ),
  );

  it.effect("reads nothing and fails nothing when the feed does not exist yet", () =>
    withNewServer((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.refreshAt(10);
        assert.deepStrictEqual(yield* h.service.runs, []);
        assert.strictEqual((yield* h.store.listFacts()).length, 0);
        assert.strictEqual(h.calls.length, 0);
      }),
    ),
  );
});

describe("DispatchFeedIngest start", () => {
  it.effect("reads the feed as soon as it starts, and a second start reads nothing twice", () =>
    withHarness((h) =>
      Effect.gen(function* () {
        yield* h.link(DRIVER, DIR);
        yield* h.at(0);
        yield* h.append(opened(0));
        yield* h.service.start;
        yield* h.service.start;
        const first = yield* Queue.take(h.queue);
        assert.strictEqual(first.kind, "run-changed");
        assert.strictEqual(runOf(first).phases.passed, 0);
        assert.strictEqual(stageOf(yield* h.facts()), "building");
        assert.strictEqual((yield* h.store.listDispatchRuns()).length, 1);
      }),
    ),
  );
});
