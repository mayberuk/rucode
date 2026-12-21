import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { PluginInitiativeBoard } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../../processRunner.ts";
import type { DispatchLiveSnapshot } from "../sources/dispatchWaveSnapshot.ts";
import { InitiativeBoard, makeInitiativeBoard } from "./InitiativeBoard.ts";

const NOW = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-21T12:00:00Z"));
const ALIVE_PID = 4242;

const processOutput = (stdout: string, code: number): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

interface Fixture {
  readonly root: string;
  readonly initiativesRoot: string;
  readonly repo: string;
  readonly worktree: (part: string) => string;
  /** stdout per slug, per worktree and per spec path; a missing key exits 1. */
  readonly shows: Map<string, string>;
  readonly waveLive: Map<string, string>;
  readonly specs: Map<string, { stdout: string | undefined; cwd: string }>;
  readonly calls: Array<string>;
  readonly callQueue: Queue.Queue<string>;
  readonly pairWatchReady: Queue.Queue<void>;
  readonly pairChanges: Queue.Queue<void>;
  readonly ledgerWatchReady: Queue.Queue<void>;
  readonly ledgerChanges: Queue.Queue<void>;
  readonly warnings: Array<string>;
}

const write = (file: string, contents: unknown) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(
      file,
      typeof contents === "string" ? contents : JSON.stringify(contents),
    );
  });

const initiativeShow = (fixture: Fixture, overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    initiative: { slug: "alpha", title: "Alpha rollout", repos: null },
    parts: [
      {
        id: "part-a",
        title: "Checkout retries: backoff",
        repo: "acme/app",
        zone: null,
        wave: 0,
        status: "specced",
      },
      { id: "part-b", title: "Receipts", repo: "acme/app", zone: null, wave: 0, status: "planned" },
      {
        id: "part-c",
        title: "Refunds",
        repo: "acme/app",
        zone: null,
        wave: 1,
        status: "gate-fail",
      },
      {
        id: "part-d",
        title: "Ledger reader",
        repo: "acme/app",
        zone: null,
        wave: 1,
        status: "specced",
      },
    ],
    waves: [
      { number: 0, opened: true, closed: false, parts: ["part-a", "part-b"] },
      { number: 1, opened: false, closed: false, parts: ["part-c", "part-d"] },
    ],
    progress: [
      {
        part: "part-c",
        lastEventAt: null,
        gate: {
          passed: false,
          at: "2026-11-21T09:00:00Z",
          record: `${fixture.root}/gone/part-c/.claude/work/wave-run-1.json`,
        },
      },
      {
        part: "part-d",
        lastEventAt: null,
        gate: {
          passed: false,
          at: "2026-11-21T09:00:00Z",
          record: `${fixture.worktree("part-d")}/.claude/work/wave-run-1.json`,
        },
      },
    ],
    deliveries: null,
    closed: false,
    ...overrides,
  });

const executor = (phase: string, disposition: string) => ({
  id: `exec-${phase}`,
  kind: "phase-executor",
  phase,
  attempt: 1,
  state: disposition === "" ? "running" : "done",
  costUsd: null,
  stale: false,
  disposition,
});

const registryEntry = (fixture: Fixture, overrides: Record<string, unknown> = {}) => ({
  slug: "alpha",
  closed: false,
  totalWave: 2,
  totalRunning: 1,
  totalSettled: 0,
  totalCostUsd: 0,
  reportedCostUsd: 0,
  started: "2026-11-21T10:00:00Z",
  touched: "2026-11-21T11:00:00Z",
  liveUntil: "2026-11-21T13:00:00Z",
  repos: [
    { root: fixture.repo, worktrees: [fixture.worktree("part-a"), fixture.worktree("part-b")] },
  ],
  parts: {
    "part-a": {
      wave: 0,
      running: 1,
      settled: 1,
      costUsd: 0,
      costByChild: { "phase-executor:exec-2|1|1795255200": 0 },
    },
    "part-c": {
      wave: 1,
      running: 0,
      settled: 1,
      costUsd: 0,
      costByChild: { "fixer:fix-1|1|1795255200": 0 },
    },
  },
  ...overrides,
});

const waveLive = (
  dir: string,
  part: string,
  run: { readonly alive: boolean; readonly secondPhase: string },
) =>
  JSON.stringify({
    schema: "mc/1",
    parts: [
      {
        runId: `run-${part}`,
        runStartedAt: "2026-11-21T11:00:00Z",
        alive: run.alive,
        part,
        wave: 0,
        dir,
        initiative: "alpha",
        complete: !run.alive,
        children: [
          executor("1", "settled"),
          {
            ...executor("2", run.secondPhase),
            engine: "codex",
            model: "gpt-6.2-sol",
            started: "2026-11-21T10:00:00Z",
          },
          {
            ...executor("2", ""),
            id: "review-1",
            kind: "review-thread",
            engine: "claude",
            model: "opus",
            alive: false,
          },
        ],
        gate: null,
        phases: [
          { id: "1", name: "Contract", wave: 0, tier: "standard" },
          { id: "2", name: "Server", wave: 0, tier: "standard" },
        ],
      },
    ],
  });

const decision = (id: string, state: string, initiative: string) => ({
  schema: "decision/1",
  id,
  kind: "batch-approval",
  part: "part-a",
  wave: 0,
  phase: "",
  question: `Approve ${id}?`,
  options: [{ key: "go", label: "Go", command: "" }],
  default: "",
  defaultReason: "",
  raisedAt: "2026-11-21T10:00:00Z",
  applyAfter: "0001-01-01T00:00:00Z",
  state,
  choice: "",
  chosenBy: "",
  resolvedAt: "",
  initiative,
});

/**
 * Real files under a temp root, a fake `dp` answering from the fixture's maps. part-a has a
 * worktree with a running wave record, part-b is listed in the registry without a worktree on
 * disk, part-c's gate record names a deleted worktree, and part-d's names a worktree that has a
 * plan but no wave record.
 */
const withBoard = <A, E, R>(
  body: (fixture: Fixture, board: InitiativeBoard["Service"]) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* TestClock.setTime(NOW);
    const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-board-" });
    const root = yield* fs.realPath(tempRoot);
    const fixture: Fixture = {
      root,
      initiativesRoot: path.join(root, "initiatives"),
      repo: path.join(root, "repo"),
      worktree: (part) => path.join(root, "worktrees", part),
      shows: new Map(),
      waveLive: new Map(),
      specs: new Map(),
      calls: [],
      callQueue: yield* Queue.unbounded<string>(),
      pairWatchReady: yield* Queue.unbounded<void>(),
      pairChanges: yield* Queue.unbounded<void>(),
      ledgerWatchReady: yield* Queue.unbounded<void>(),
      ledgerChanges: yield* Queue.unbounded<void>(),
      warnings: [],
    };
    const bin = path.join(root, "bin");
    const procRoot = path.join(root, "proc");
    const partA = fixture.worktree("part-a");
    const partD = fixture.worktree("part-d");
    yield* fs.makeDirectory(bin, { recursive: true });
    yield* fs.writeFileString(path.join(bin, "dp"), "", { mode: 0o755 });
    yield* fs.makeDirectory(path.join(procRoot, String(ALIVE_PID)), { recursive: true });
    const initiativeDir = path.join(fixture.initiativesRoot, "alpha");
    yield* write(path.join(initiativeDir, "ledger.jsonl"), "{}\n");
    const pairDir = path.join(fixture.initiativesRoot, ".pairs", "alpha");
    yield* write(path.join(pairDir, "record.json"), {
      spend_ceiling_usd: 20,
    });
    yield* write(path.join(fixture.initiativesRoot, ".live", "alpha.json"), registryEntry(fixture));
    yield* write(path.join(partA, ".git", "HEAD"), "ref: refs/heads/feature/part-a\n");
    yield* write(path.join(partA, ".claude", "work", "wave-run-1.json"), "{}");
    yield* write(path.join(partA, ".claude", "work", "wave-run-1.json.alive"), {
      pid: ALIVE_PID,
    });
    const decisions = (checkout: string) => path.join(checkout, ".claude", "work", "decisions");
    yield* write(path.join(decisions(partA), "d-open.json"), decision("d-open", "open", "alpha"));
    yield* write(
      path.join(decisions(partA), "d-answered.json"),
      decision("d-answered", "answered", "alpha"),
    );
    yield* write(path.join(decisions(partA), "d-other.json"), decision("d-other", "open", "beta"));
    yield* write(
      path.join(decisions(fixture.repo), "d-root.json"),
      decision("d-root", "open", "alpha"),
    );
    const partDPlan = path.join(partD, ".claude", "plans", "part-d.md");
    yield* write(partDPlan, "# Ledger reader\n");

    fixture.shows.set("alpha", initiativeShow(fixture));
    fixture.waveLive.set(partA, waveLive(partA, "part-a", { alive: true, secondPhase: "" }));
    fixture.specs.set(partDPlan, {
      stdout: JSON.stringify([{ id: "1", name: "Reader", wave: "1" }]),
      cwd: partD,
    });

    const runner: ProcessRunner.ProcessRunner["Service"] = {
      run: (input) => {
        const [verb] = input.args;
        let key: string;
        let stdout: string | undefined;
        switch (verb) {
          case "initiative": {
            assert.strictEqual(input.command, path.join(bin, "dp"));
            assert.deepStrictEqual(input.args, ["initiative", "show", "alpha", "--json"]);
            key = "show alpha";
            stdout = fixture.shows.get("alpha");
            break;
          }
          case "wave": {
            const worktree = input.cwd;
            assert.isDefined(worktree);
            assert.strictEqual(input.command, "dp");
            assert.deepStrictEqual(input.args, ["wave", "live", "--dir", worktree, "--json"]);
            key = `wave ${worktree}`;
            stdout = fixture.waveLive.get(worktree);
            break;
          }
          case "spec": {
            const spec = input.args[2];
            assert.isDefined(spec);
            const expected = fixture.specs.get(spec);
            assert.isDefined(expected, `unexpected plan path: ${spec}`);
            assert.strictEqual(input.command, "dp");
            assert.strictEqual(input.cwd, expected.cwd);
            assert.deepStrictEqual(input.args, ["spec", "phases", spec, "--json"]);
            key = `spec ${spec}`;
            stdout = expected.stdout;
            break;
          }
          default:
            throw new Error(`unexpected dp verb: ${verb}`);
        }
        fixture.calls.push(key);
        return Queue.offer(fixture.callQueue, key).pipe(
          Effect.as(processOutput(stdout ?? "", stdout === undefined ? 1 : 0)),
        );
      },
    };
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") fixture.warnings.push(JSON.stringify(message));
    });

    return yield* Effect.gen(function* () {
      const board = yield* makeInitiativeBoard({
        initiativesRoot: fixture.initiativesRoot,
        procRoot,
      });
      return yield* body(fixture, board);
    }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        watch: (dir, options) => {
          const watch =
            dir === pairDir
              ? { file: "record.json", ready: fixture.pairWatchReady, changes: fixture.pairChanges }
              : dir === initiativeDir
                ? {
                    file: "ledger.jsonl",
                    ready: fixture.ledgerWatchReady,
                    changes: fixture.ledgerChanges,
                  }
                : null;
          if (watch === null) return fs.watch(dir, options);
          return fs
            .watch(dir, {
              ...options,
              onReady: () => {
                options?.onReady?.();
                Queue.offerUnsafe(watch.ready, undefined);
              },
            })
            .pipe(
              Stream.tap((event) =>
                path.basename(event.path) === watch.file
                  ? Queue.offer(watch.changes, undefined)
                  : Effect.void,
              ),
            );
        },
      }),
      Effect.provideService(HostProcess.Environment, { PATH: bin }),
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
  });

const collectBoards = (board: InitiativeBoard["Service"]) =>
  Effect.gen(function* () {
    const boards = yield* Queue.unbounded<PluginInitiativeBoard>();
    yield* Effect.forkChild(
      Stream.runForEach(board.subscribe("alpha"), (next) => Queue.offer(boards, next)),
    );
    return boards;
  });

const awaitCall = (fixture: Fixture, key: string): Effect.Effect<void> =>
  Queue.take(fixture.callQueue).pipe(
    Effect.flatMap((call) => (call === key ? Effect.void : awaitCall(fixture, key))),
  );

/** Real file events arrive on wall-clock time, so each step is driven by the liveness recheck. */
const recheck = TestClock.adjust("30 seconds");

const appendLedger = (fixture: Fixture, rows: string) =>
  write(`${fixture.initiativesRoot}/alpha/ledger.jsonl`, rows);

const partsOf = (board: PluginInitiativeBoard) =>
  board.waves.flatMap((wave) =>
    wave.parts.map(({ id, wave: number, status, phases, branch }) => ({
      id,
      wave: number,
      status,
      phases,
      branch,
    })),
  );

const waveCalls = (fixture: Fixture) =>
  fixture.calls.filter((call) => call.startsWith("wave ")).toSorted();

it.layer(NodeServices.layer)("initiative board", (it) => {
  it.effect("streams stage and plan details and only parses a changed plan", () =>
    withBoard((fixture, board) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const partA = fixture.worktree("part-a");
        const plan = `${fixture.repo}/plans/retries.md`;
        const rootOnlyPlan = `${fixture.repo}/plans/refunds.md`;
        const specRows = (step: string) =>
          JSON.stringify([
            { id: "1", name: "Plan schema", wave: step, tier: "standard", risk: "high" },
            { id: "2", name: "Plan server", wave: "4", tier: "standard", risk: "high" },
            { id: "3", name: "Plan docs", wave: "4", tier: "light", risk: "low" },
          ]);
        const show = (title: string) =>
          initiativeShow(fixture, {
            initiative: { slug: "alpha", title, repos: ["repo"] },
            parts: [
              {
                id: "part-a",
                title: "Checkout retries",
                repo: "repo",
                zone: null,
                wave: 1,
                status: "specced",
              },
              {
                id: "part-b",
                title: "Receipts",
                repo: "repo",
                zone: null,
                wave: 2,
                status: "backlog",
              },
              {
                id: "part-c",
                title: "Refunds",
                repo: "repo",
                zone: null,
                wave: 1,
                status: "gate-fail",
              },
            ],
            waves: [
              { number: 1, opened: true, closed: false, parts: ["part-a", "part-c"] },
              { number: 2, opened: false, closed: false, parts: ["part-b"] },
            ],
            stages: [
              {
                number: 1,
                state: "review",
                branches: ["part-a", "part-c"],
                plans: { written: 2, total: 2 },
                needsPerson: true,
              },
              {
                number: 2,
                state: "backlog",
                branches: ["part-b"],
                plans: { written: 0, total: 1 },
                needsPerson: false,
              },
            ],
            backlog: [
              {
                part: "part-b",
                stage: 2,
                outcome: "Email receipts",
                interfaces: ["Receipt"],
                dependsOn: ["part-a", "part-c"],
              },
            ],
          });
        fixture.shows.set("alpha", show("Alpha rollout"));
        yield* write(plan, "# Checkout retries\n");
        const originalMtime = DateTime.toDateUtc(DateTime.makeUnsafe(NOW));
        yield* fs.utimes(plan, originalMtime, originalMtime);
        yield* write(rootOnlyPlan, "# Refunds\n");
        yield* write(`${fixture.repo}/.claude/plans/part-b.md`, "# Backlog draft\n");
        fixture.specs.set(plan, { cwd: partA, stdout: specRows("2") });
        fixture.specs.set(rootOnlyPlan, {
          cwd: fixture.repo,
          stdout: JSON.stringify([{ id: "1", name: "Refund query", wave: "1" }]),
        });
        const ledgerRows =
          [
            { type: "spec-emitted", part: "part-a", spec: "plans/retries.md" },
            { type: "spec-emitted", part: "part-c", spec: "plans/refunds.md" },
          ]
            .map((row) => JSON.stringify(row))
            .join("\n") + "\n";
        yield* appendLedger(fixture, ledgerRows);

        const boards = yield* collectBoards(board);
        const first = yield* Queue.take(boards);
        assert.deepStrictEqual(
          first.waves.map((wave) => wave.stage),
          [
            { state: "review", plans: { written: 2, total: 2 }, needsPerson: true, approval: null },
            {
              state: "backlog",
              plans: { written: 0, total: 1 },
              needsPerson: false,
              approval: null,
            },
          ],
        );
        const [retries, refunds] = first.waves[0]?.parts ?? [];
        assert.isDefined(retries);
        assert.isDefined(refunds);
        assert.strictEqual(retries.repo, "repo");
        assert.deepStrictEqual(retries.plan, { tasks: 3, steps: 2, risky: 2 });
        assert.deepStrictEqual(retries.phases, [
          { id: "1", name: "Contract", state: "done", attempt: null, step: 2 },
          { id: "2", name: "Server", state: "running", attempt: null, step: 4 },
        ]);
        assert.strictEqual(refunds.id, "part-c");
        assert.deepStrictEqual(refunds.plan, { tasks: 1, steps: 1, risky: 0 });
        assert.deepStrictEqual(refunds.phases, []);
        assert.deepStrictEqual(
          first.waves[1]?.parts.map(({ id, status, backlog, plan }) => ({
            id,
            status,
            backlog,
            plan,
          })),
          [
            {
              id: "part-b",
              status: "planned",
              backlog: {
                outcome: "Email receipts",
                interfaces: ["Receipt"],
                dependsOn: ["part-a", "part-c"],
              },
              plan: undefined,
            },
          ],
        );
        const calls = () => fixture.calls.filter((call) => call.startsWith("spec ")).toSorted();
        assert.deepStrictEqual(calls(), [`spec ${rootOnlyPlan}`, `spec ${plan}`]);
        yield* Queue.take(fixture.ledgerWatchReady);

        const refreshLedger = (contents: string) =>
          Effect.gen(function* () {
            const nextLedger = `${fixture.root}/next-ledger.jsonl`;
            yield* write(nextLedger, contents);
            yield* fs.rename(nextLedger, `${fixture.initiativesRoot}/alpha/ledger.jsonl`);
            yield* Queue.take(fixture.ledgerChanges);
            yield* TestClock.adjust("250 millis");
            return yield* Queue.take(boards);
          });
        fixture.shows.set("alpha", show("Renamed rollout"));
        const second = yield* refreshLedger(ledgerRows + "{}\n");
        assert.strictEqual(second.title, "Renamed rollout");
        assert.deepStrictEqual(second.waves, first.waves);
        assert.deepStrictEqual(calls(), [`spec ${rootOnlyPlan}`, `spec ${plan}`]);

        yield* fs.utimes(plan, originalMtime, DateTime.toDateUtc(DateTime.makeUnsafe(NOW + 1_000)));
        fixture.specs.set(plan, { cwd: partA, stdout: specRows("3") });
        const edited = yield* refreshLedger(ledgerRows + "{}\n{}\n");
        assert.deepStrictEqual(
          edited.waves[0]?.parts[0]?.phases.map((phase) => phase.step),
          [3, 4],
        );
        assert.deepStrictEqual(calls(), [`spec ${rootOnlyPlan}`, `spec ${plan}`, `spec ${plan}`]);

        const nextSpec = "plans/retries-revised.md";
        const revised = `${partA}/${nextSpec}`;
        yield* write(`${fixture.repo}/${nextSpec}`, "# Repo copy\n");
        yield* write(revised, "# Revised retries\n");
        fixture.specs.set(revised, { cwd: partA, stdout: specRows("1") });
        const moved = yield* refreshLedger(
          ledgerRows +
            JSON.stringify({ type: "spec-emitted", part: "part-a", spec: nextSpec }) +
            "\n",
        );
        assert.deepStrictEqual(
          moved.waves[0]?.parts[0]?.phases.map((phase) => phase.step),
          [1, 4],
        );
        assert.deepStrictEqual(calls(), [
          `spec ${rootOnlyPlan}`,
          `spec ${plan}`,
          `spec ${plan}`,
          `spec ${revised}`,
        ]);
      }),
    ),
  );

  it.effect.each([
    { name: "a directory", kind: "directory", triesLedgerPlan: false },
    { name: "over the size limit", kind: "oversize", triesLedgerPlan: false },
    { name: "a symlink outside the checkout", kind: "external", triesLedgerPlan: false },
    { name: "rejected by dp", kind: "rejected", triesLedgerPlan: true },
  ])("uses the next candidate when the ledger plan is $name", ({ kind, triesLedgerPlan }) =>
    withBoard((fixture, board) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const worktree = fixture.worktree("part-a");
        const ledgerPlan = `${worktree}/ledger-plan.md`;
        const fallback = `${worktree}/.claude/plans/part-a.md`;
        fixture.shows.set(
          "alpha",
          initiativeShow(fixture, {
            parts: [
              {
                id: "part-a",
                title: "Retries",
                repo: "repo",
                zone: null,
                wave: 0,
                status: "specced",
              },
            ],
          }),
        );
        yield* appendLedger(
          fixture,
          JSON.stringify({
            type: "spec-emitted",
            part: "part-a",
            spec: "ledger-plan.md",
          }) + "\n",
        );
        if (kind === "directory") {
          yield* fs.makeDirectory(ledgerPlan);
        } else if (kind === "oversize") {
          yield* write(ledgerPlan, "x");
          yield* fs.truncate(ledgerPlan, 1024 * 1024 + 1);
        } else if (kind === "external") {
          const external = `${fixture.root}/outside.md`;
          yield* write(external, "# Outside the checkout\n");
          yield* fs.symlink(external, ledgerPlan);
          fixture.specs.set(ledgerPlan, { cwd: worktree, stdout: undefined });
        } else {
          yield* write(ledgerPlan, "# Unreadable plan\n");
          fixture.specs.set(ledgerPlan, { cwd: worktree, stdout: undefined });
        }
        yield* write(fallback, "# Retries\n");
        yield* fs.truncate(fallback, 1024 * 1024);
        fixture.specs.set(fallback, {
          cwd: worktree,
          stdout: JSON.stringify([{ id: "2", name: "Server", wave: "2", risk: "high" }]),
        });
        const [first] = yield* Stream.runCollect(Stream.take(board.subscribe("alpha"), 1));
        assert.isDefined(first);
        const part = first.waves[0]?.parts[0];
        assert.isDefined(part);
        assert.deepStrictEqual(part.plan, { tasks: 1, steps: 1, risky: 1 });
        assert.deepStrictEqual(part.phases, [
          { id: "1", name: "Contract", state: "done", attempt: null },
          { id: "2", name: "Server", state: "running", attempt: null, step: 2 },
        ]);
        assert.deepStrictEqual(
          fixture.calls.filter((call) => call.startsWith("spec ")),
          [...(triesLedgerPlan ? [`spec ${ledgerPlan}`] : []), `spec ${fallback}`],
        );
      }),
    ),
  );

  it.effect(
    "builds the first board from the ledger, registry, pair record, worktrees and decisions",
    () =>
      withBoard((fixture, board) =>
        Effect.gen(function* () {
          const partA = fixture.worktree("part-a");
          const [first] = yield* Stream.runCollect(Stream.take(board.subscribe("alpha"), 1));
          assert.isDefined(first);
          assert.strictEqual(first.slug, "alpha");
          assert.strictEqual(first.title, "Alpha rollout");
          assert.strictEqual(first.asOf, "2026-11-21T12:00:00.000Z");
          assert.strictEqual(first.currentWave, 1);
          assert.strictEqual(first.spend.ceilingUsd, 20);
          assert.deepStrictEqual(first.agents, {
            running: [{ engine: "codex", model: "gpt-6.2-sol", role: "executor", part: "part-a" }],
            soFar: {
              runs: 4,
              byModel: [
                {
                  engine: "codex",
                  model: "gpt-6.2-sol",
                  runs: 1,
                  roles: [{ role: "executor", runs: 1 }],
                },
                {
                  engine: "claude",
                  model: "opus",
                  runs: 1,
                  roles: [{ role: "reviewer", runs: 1 }],
                },
                {
                  engine: null,
                  model: null,
                  runs: 2,
                  roles: [
                    { role: "executor", runs: 1 },
                    { role: "fixer", runs: 1 },
                  ],
                },
              ],
              complete: false,
            },
          });
          assert.deepStrictEqual(
            first.waves.map((wave) => wave.number),
            [1, 2],
          );
          assert.deepStrictEqual(partsOf(first), [
            {
              id: "part-a",
              wave: 1,
              status: "running",
              phases: [
                { id: "1", name: "Contract", state: "done", attempt: null },
                { id: "2", name: "Server", state: "running", attempt: null },
              ],
              branch: "feature/part-a",
            },
            { id: "part-b", wave: 1, status: "queued", phases: [], branch: null },
            { id: "part-c", wave: 2, status: "gate-fail", phases: [], branch: null },
            {
              id: "part-d",
              wave: 2,
              status: "specced",
              phases: [{ id: "1", name: "Reader", state: "pending", attempt: null, step: 1 }],
              branch: null,
            },
          ]);
          assert.deepStrictEqual(
            first.needsYou.map((item) => item.decisionId),
            ["d-open", "d-root"],
          );
          assert.deepStrictEqual(first.headline, {
            kind: "needs-you",
            decisions: 2,
            part: "part-a",
          });
          assert.deepStrictEqual(fixture.calls.toSorted(), [
            "show alpha",
            `spec ${fixture.worktree("part-d")}/.claude/plans/part-d.md`,
            `wave ${partA}`,
          ]);
        }),
      ),
  );

  it.effect.each([
    { name: "omitted", initiative: undefined },
    { name: "empty", initiative: "" },
  ])(
    "counts earlier waves with an $name initiative tag and skips another initiative's runs",
    ({ initiative }) =>
      withBoard((fixture, board) =>
        Effect.gen(function* () {
          const partA = fixture.worktree("part-a");
          const snapshot: DispatchLiveSnapshot = JSON.parse(
            waveLive(partA, "part-a", { alive: true, secondPhase: "" }),
          );
          const [firstWave] = snapshot.parts;
          assert.isDefined(firstWave);
          const current = { ...firstWave, wave: 1 };
          const prior = {
            ...firstWave,
            runId: "prior-run",
            initiative,
            complete: true,
            children: [executor("1", "settled")],
          };
          const foreign = {
            ...prior,
            runId: "foreign-run",
            initiative: "beta",
            children: [executor("1", "")],
          };
          fixture.waveLive.set(
            partA,
            JSON.stringify({ ...snapshot, parts: [prior, current, foreign] }),
          );

          const [first] = yield* Stream.runCollect(Stream.take(board.subscribe("alpha"), 1));
          assert.deepStrictEqual(first?.agents?.running, [
            { engine: "codex", model: "gpt-6.2-sol", role: "executor", part: "part-a" },
          ]);
          assert.strictEqual(first?.agents?.soFar?.runs, 5);
          assert.deepInclude(first?.agents?.soFar?.byModel ?? [], {
            engine: null,
            model: null,
            runs: 3,
            roles: [
              { role: "executor", runs: 2 },
              { role: "fixer", runs: 1 },
            ],
          });
        }),
      ),
  );

  it.effect("marks history incomplete when one of two started worktrees is removed", () =>
    withBoard((fixture, board) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const partB = fixture.worktree("part-b");
        fixture.shows.set(
          "alpha",
          initiativeShow(fixture, {
            parts: [
              ["part-a", "gating"],
              ["part-b", "queued"],
              ["part-c", "planned"],
              ["part-e", "briefed"],
              ["part-f", "specced"],
            ].map(([id, status]) => ({
              id,
              title: id,
              status,
              repo: "acme/app",
              zone: null,
              wave: 0,
            })),
          }),
        );
        yield* write(`${partB}/.claude/work/wave-run-1.json`, "{}");
        fixture.waveLive.set(
          partB,
          waveLive(partB, "part-b", { alive: false, secondPhase: "settled" }),
        );

        const boards = yield* collectBoards(board);
        const first = yield* Queue.take(boards);
        assert.deepStrictEqual(
          { complete: first.agents?.soFar?.complete, runs: first.agents?.soFar?.runs },
          { complete: true, runs: 7 },
        );

        yield* fs.remove(partB, { recursive: true });
        yield* recheck;
        const next = yield* Queue.take(boards);
        assert.deepStrictEqual(
          { complete: next.agents?.soFar?.complete, runs: next.agents?.soFar?.runs },
          { complete: false, runs: 4 },
        );
        assert.deepStrictEqual(waveCalls(fixture), [
          `wave ${fixture.worktree("part-a")}`,
          `wave ${partB}`,
        ]);
      }),
    ),
  );

  it.effect.each([
    { name: "the registry file is missing", record: null },
    { name: "the registry file is malformed", record: "{" },
    { name: "the registry has no parts field", record: { parts: undefined } },
    { name: "the registry parts field is empty", record: { parts: {} } },
  ])("marks empty history incomplete when $name", ({ record }) =>
    withBoard((fixture, board) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = `${fixture.initiativesRoot}/.live/alpha.json`;
        if (record === null) yield* fs.remove(file);
        else
          yield* write(file, typeof record === "string" ? record : registryEntry(fixture, record));
        fixture.shows.set("alpha", initiativeShow(fixture, { parts: null }));

        const [first] = yield* Stream.runCollect(Stream.take(board.subscribe("alpha"), 1));
        assert.deepStrictEqual(first?.agents, {
          running: [],
          soFar: { runs: 0, byModel: [], complete: false },
        });
        assert.deepStrictEqual(waveCalls(fixture), []);
      }),
    ),
  );

  it.effect.each([
    {
      name: "a model change",
      state: "running",
      model: "opus",
      sessionId: "driver-session",
      driverModel: "opus",
      hasSupervisor: true,
    },
    {
      name: "a closed pair",
      state: "closed",
      model: "sonnet",
      sessionId: "driver-session",
      driverModel: null,
      hasSupervisor: false,
    },
    {
      name: "an empty session id",
      state: "running",
      model: "sonnet",
      sessionId: "",
      driverModel: null,
      hasSupervisor: true,
    },
    {
      name: "a missing session id",
      state: "running",
      model: "sonnet",
      sessionId: undefined,
      driverModel: null,
      hasSupervisor: true,
    },
  ])(
    "re-emits the running seats after $name without rereading wave data",
    ({ state, model, sessionId, driverModel, hasSupervisor }) =>
      withBoard((fixture, board) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pairRecord = `${fixture.initiativesRoot}/.pairs/alpha/record.json`;
          const child = {
            engine: "codex",
            model: "gpt-6.2-sol",
            role: "executor",
            part: "part-a",
          } as const;
          const driver = { engine: "claude", model: "sonnet", role: "driver", part: null } as const;
          const supervisor = {
            engine: "claude",
            model: null,
            role: "supervisor",
            part: null,
          } as const;
          const supervisorRecord = { session_id: "supervisor-session", model: "", incarnation: 1 };
          yield* write(pairRecord, {
            spend_ceiling_usd: 20,
            state: "running",
            roles: {
              driver: { session_id: "driver-session", model: "sonnet", incarnation: 2 },
              supervisor: supervisorRecord,
            },
          });

          const boards = yield* collectBoards(board);
          const first = yield* Queue.take(boards);
          assert.deepStrictEqual(first.agents?.running, [driver, supervisor, child]);
          assert.strictEqual(first.agents?.soFar?.runs, 7);
          yield* Queue.take(fixture.pairWatchReady);

          const nextRecord = `${fixture.root}/next-pair-record.json`;
          yield* write(nextRecord, {
            spend_ceiling_usd: 20,
            state,
            roles: {
              driver: { session_id: sessionId, model, incarnation: 2 },
              supervisor: supervisorRecord,
            },
          });
          yield* fs.rename(nextRecord, pairRecord);
          yield* Queue.take(fixture.pairChanges);
          yield* TestClock.adjust("250 millis");
          const next = yield* Queue.take(boards);

          assert.deepStrictEqual(next.agents?.running, [
            ...(driverModel === null ? [] : [{ ...driver, model: driverModel }]),
            ...(hasSupervisor ? [supervisor] : []),
            child,
          ]);
          assert.strictEqual(next.agents?.soFar?.runs, 7);
          assert.deepStrictEqual(waveCalls(fixture), [`wave ${fixture.worktree("part-a")}`]);
        }),
      ),
  );

  it.effect.each([
    { record: null, name: "missing" },
    { record: "{", name: "malformed" },
  ])("keeps child runs and no seats when the pair record is $name", ({ record }) =>
    withBoard((fixture, board) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = `${fixture.initiativesRoot}/.pairs/alpha/record.json`;
        if (record === null) yield* fs.remove(file);
        else yield* write(file, record);

        const [first] = yield* Stream.runCollect(Stream.take(board.subscribe("alpha"), 1));
        assert.deepStrictEqual(first?.agents?.running, [
          { engine: "codex", model: "gpt-6.2-sol", role: "executor", part: "part-a" },
        ]);
        assert.strictEqual(first?.agents?.soFar?.runs, 4);
        assert.strictEqual(first?.spend.ceilingUsd, null);
      }),
    ),
  );

  it.effect.each([
    { name: "the slug is invalid", slug: "../alpha" },
    { name: "the initiative has no ledger", slug: "beta" },
  ])("ends the subscription with source-failed when $name", ({ slug }) =>
    withBoard((fixture, board) =>
      Effect.gen(function* () {
        fixture.shows.set("beta", initiativeShow(fixture));
        const error = yield* Effect.flip(Stream.runCollect(board.subscribe(slug)));
        assert.strictEqual(error.reason, "source-failed");
      }),
    ),
  );

  it.effect(
    "keeps the subscription open and emits the board once a failed first read recovers",
    () =>
      withBoard((fixture, board) =>
        Effect.gen(function* () {
          fixture.shows.delete("alpha");
          const boards = yield* collectBoards(board);
          yield* awaitCall(fixture, "show alpha");

          yield* recheck;
          yield* awaitCall(fixture, "show alpha");
          assert.deepStrictEqual(yield* Queue.clear(boards), []);
          assert.isAbove(fixture.warnings.length, 0);

          fixture.shows.set("alpha", initiativeShow(fixture));
          yield* recheck;
          const first = yield* Queue.take(boards);

          assert.strictEqual(first.slug, "alpha");
          assert.strictEqual(first.title, "Alpha rollout");
          assert.deepStrictEqual(
            partsOf(first).map((part) => part.id),
            ["part-a", "part-b", "part-c", "part-d"],
          );
        }),
      ),
  );

  it.effect("re-reads only a changed worktree and stays quiet when nothing changed", () =>
    withBoard((fixture, board) =>
      Effect.gen(function* () {
        const partA = fixture.worktree("part-a");
        const partB = fixture.worktree("part-b");
        yield* write(`${partB}/.claude/work/wave-run-1.json`, "{}");
        fixture.waveLive.set(
          partB,
          waveLive(partB, "part-b", { alive: false, secondPhase: "settled" }),
        );

        const boards = yield* collectBoards(board);
        const first = yield* Queue.take(boards);
        assert.deepStrictEqual(waveCalls(fixture), [`wave ${partA}`, `wave ${partB}`]);
        yield* awaitCall(fixture, "show alpha");

        yield* appendLedger(fixture, "{}\n{}\n");
        yield* recheck;
        yield* awaitCall(fixture, "show alpha");
        // Refreshes run one at a time, so the next one reaching dp proves this one has finished.
        yield* appendLedger(fixture, "{}\n{}\n{}\n");
        yield* recheck;
        yield* awaitCall(fixture, "show alpha");
        assert.deepStrictEqual(waveCalls(fixture), [`wave ${partA}`, `wave ${partB}`]);

        fixture.waveLive.set(
          partA,
          waveLive(partA, "part-a", { alive: true, secondPhase: "settled" }),
        );
        yield* write(`${partA}/.claude/work/wave-run-1.json`, '{"changed":true}');
        yield* recheck;
        const next = yield* Queue.take(boards);

        assert.deepStrictEqual(
          partsOf(first)[0]?.phases.map((phase) => phase.state),
          ["done", "running"],
        );
        assert.deepStrictEqual(
          partsOf(next)[0]?.phases.map((phase) => phase.state),
          ["done", "done"],
        );
        assert.deepStrictEqual(next.agents?.running, []);
        assert.strictEqual(next.agents?.soFar?.runs, 7);
        assert.deepStrictEqual(waveCalls(fixture), [
          `wave ${partA}`,
          `wave ${partA}`,
          `wave ${partB}`,
        ]);
      }),
    ),
  );

  it.effect("re-runs dp wave live once a run's process exits, though no file changed", () =>
    withBoard((fixture, board) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const partA = fixture.worktree("part-a");
        const boards = yield* collectBoards(board);
        const first = yield* Queue.take(boards);
        assert.strictEqual(partsOf(first)[0]?.status, "running");

        fixture.waveLive.set(partA, waveLive(partA, "part-a", { alive: false, secondPhase: "" }));
        yield* fs.remove(`${fixture.root}/proc/${ALIVE_PID}`, { recursive: true });
        yield* recheck;
        const next = yield* Queue.take(boards);
        assert.strictEqual(partsOf(next)[0]?.status, "queued");
        assert.deepStrictEqual(waveCalls(fixture), [`wave ${partA}`, `wave ${partA}`]);
      }),
    ),
  );

  it.effect.each([
    {
      name: "dp initiative show",
      call: (_fixture: Fixture) => "show alpha",
      fail: (fixture: Fixture) =>
        Effect.gen(function* () {
          fixture.shows.delete("alpha");
          yield* appendLedger(fixture, "{}\n{}\n");
        }),
    },
    {
      name: "dp wave live",
      call: (fixture: Fixture) => `wave ${fixture.worktree("part-a")}`,
      fail: (fixture: Fixture) =>
        Effect.gen(function* () {
          fixture.waveLive.delete(fixture.worktree("part-a"));
          yield* write(`${fixture.worktree("part-a")}/.claude/work/wave-run-1.json`, "{ }");
        }),
    },
  ])("keeps the last board and logs when $name fails after the first board", ({ call, fail }) =>
    withBoard((fixture, board) =>
      Effect.gen(function* () {
        const partA = fixture.worktree("part-a");
        const failingCall = call(fixture);
        const boards = yield* collectBoards(board);
        const first = yield* Queue.take(boards);
        yield* awaitCall(fixture, failingCall);
        assert.deepStrictEqual(fixture.warnings, []);

        yield* fail(fixture);
        yield* recheck;
        yield* awaitCall(fixture, failingCall);

        fixture.shows.set(
          "alpha",
          initiativeShow(fixture, {
            initiative: { slug: "alpha", title: "Renamed", repos: null },
          }),
        );
        fixture.waveLive.set(partA, waveLive(partA, "part-a", { alive: true, secondPhase: "" }));
        yield* appendLedger(fixture, "{}\n{}\n{}\n");
        yield* recheck;
        const next = yield* Queue.take(boards);

        assert.strictEqual(next.title, "Renamed");
        assert.deepStrictEqual(partsOf(next), partsOf(first));
        assert.isAbove(fixture.warnings.length, 0);
      }),
    ),
  );

  it.effect("runs no refresh without a subscriber, nor after the last one leaves", () =>
    withBoard((fixture, board) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("10 minutes");
        assert.deepStrictEqual(fixture.calls, []);

        yield* Stream.runCollect(Stream.take(board.subscribe("alpha"), 1));
        const afterFirst = fixture.calls.length;
        yield* appendLedger(fixture, "{}\n{}\n");
        yield* TestClock.adjust("10 minutes");
        assert.strictEqual(fixture.calls.length, afterFirst);
      }),
    ),
  );

  it.effect("keeps each concurrent subscription's wave reads independent", () =>
    withBoard((fixture, board) =>
      Effect.gen(function* () {
        const firstBoard = Stream.runCollect(Stream.take(board.subscribe("alpha"), 1));
        const [[left], [right]] = yield* Effect.all([firstBoard, firstBoard], { concurrency: 2 });
        const running = [
          { engine: "codex", model: "gpt-6.2-sol", role: "executor", part: "part-a" },
        ] as const;
        assert.deepStrictEqual(left?.agents?.running, running);
        assert.deepStrictEqual(right?.agents?.running, running);
        const partA = fixture.worktree("part-a");
        assert.deepStrictEqual(waveCalls(fixture), [`wave ${partA}`, `wave ${partA}`]);
      }),
    ),
  );
});
