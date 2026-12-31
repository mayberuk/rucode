import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { PluginThreadCards } from "@t3tools/contracts/pluginCards";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import type { PluginCardRef } from "../core/PluginCardSource.ts";
import * as PluginCards from "../core/PluginCards.ts";
import { PluginThreadIndex } from "../core/PluginThreadIndex.ts";
import { ThreadCommands } from "../core/threadCommands.ts";
import { dispatchInitiativeSource } from "./dispatchInitiativeSource.ts";
import { pluginCardSources } from "./index.ts";

const THREAD = ThreadId.make("thread-a");
const REF = { kind: "dispatch.initiative", key: "widgets" } as const;

const command = (text: string, ordinal = 0) => ({
  threadId: THREAD,
  turnItemId: TurnItemId.make(`item-${ordinal}`),
  ordinal,
  command: text,
  output: null,
  exitCode: 0,
  cwd: "/repo",
  completedAt: null,
});

const stage = (number: number, fields: Record<string, unknown> = {}) => ({
  number,
  state: "review",
  branches: null,
  plans: { written: 1, total: 1 },
  needsPerson: true,
  approval: null,
  ...fields,
});

const show = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    initiative: { slug: "widgets", title: "Widget rollout", repos: null },
    parts: null,
    waves: null,
    closed: false,
    ...fields,
  });

const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

type Reply = ProcessRunner.ProcessRunOutput | "missing" | "spawn-error";

const setup = Effect.fnUntraced(function* (initial: Reply = output(show())) {
  yield* TestClock.setTime(0);
  const realFs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-initiative-source-" });
  const bin = path.join(root, "bin");
  const dp = path.join(bin, "dp");
  const initiativesRoot = path.join(root, "dispatch");
  const initiativeDir = path.join(initiativesRoot, "widgets");
  yield* realFs.makeDirectory(bin);
  yield* realFs.makeDirectory(initiativeDir, { recursive: true });
  if (initial !== "missing") yield* realFs.writeFileString(dp, "", { mode: 0o755 });

  const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
  const processed = yield* Queue.unbounded<void>();
  const watched: Array<string> = [];
  const fs = {
    ...realFs,
    watch: (target: string, options?: FileSystem.WatchOptions) => {
      expect(target).toBe(initiativeDir);
      watched.push(target);
      options?.onReady?.();
      return Stream.fromQueue(events).pipe(Stream.tap(() => Queue.offer(processed, undefined)));
    },
  } satisfies FileSystem.FileSystem;

  let reply = initial;
  let calls = 0;
  const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) => {
    calls += 1;
    expect(input.command).toBe(dp);
    expect(input.args).toEqual(["initiative", "show", "widgets", "--json"]);
    expect(input.cwd).toBeUndefined();
    expect(reply).not.toBe("missing");
    return typeof reply === "string"
      ? Effect.fail(
          new ProcessRunner.ProcessSpawnError({
            command: dp,
            argumentCount: input.args.length,
            cause: new Error("spawn failed"),
          }),
        )
      : Effect.succeed(reply);
  };
  const services = Layer.mergeAll(
    Layer.succeed(FileSystem.FileSystem, fs),
    Layer.succeed(Path.Path, path),
    Layer.succeed(ProcessRunner.ProcessRunner, { run }),
    Layer.succeed(HostProcess.Environment, {
      PATH: bin,
      DISPATCH_INITIATIVES_ROOT: initiativesRoot,
    }),
    Layer.succeed(HostProcess.HomeDirectory, root),
    Layer.mock(PluginThreadIndex)({}),
  );
  const source = yield* dispatchInitiativeSource.pipe(Effect.provide(services));
  return {
    source,
    services,
    initiativeDir,
    watched,
    callCount: () => calls,
    setReply: (next: Reply) => {
      reply = next;
    },
    resolve: (ref: PluginCardRef = REF) =>
      source.resolve(ref, THREAD).pipe(Effect.provide(services)),
    emit: (file: string) =>
      Queue.offer(events, { _tag: "Update", path: file }).pipe(
        Effect.andThen(Queue.take(processed)),
      ),
  };
});

it.layer(NodeServices.layer)("dispatch initiative source", (it) => {
  it.effect.each([
    ["delivery map", "dp delivery map widgets"],
    ["zsh-wrapped delivery map", "/usr/bin/zsh -lc 'dp delivery map widgets'"],
    ["delivery lint", "dp delivery lint widgets"],
    ["initiative approve", "dp initiative approve widgets"],
    ["boolean flags around the slug", "dp delivery lint --json widgets --json"],
    [
      "value flags around the slug",
      'dp initiative approve --actor person --summary "go ahead" widgets --stage 1',
    ],
    ["delivery value flag before the slug", "dp delivery map --specs plan.md widgets"],
    ["inline flag value", "dp initiative approve --actor=person widgets"],
    ["command chain", "cd x && dp delivery map widgets"],
    ["repeated slug", "dp delivery lint widgets && dp initiative approve widgets"],
  ] as const)("recognises %s", ([, text]) =>
    Effect.gen(function* () {
      const { source, watched, callCount } = yield* setup();
      expect(source.recognize(command(text))).toEqual([REF]);
      expect(watched).toEqual([]);
      expect(callCount()).toBe(0);
    }),
  );

  it.effect("recognises different slugs in the same command chain", () =>
    Effect.gen(function* () {
      const { source } = yield* setup();
      expect(
        source.recognize(command("dp delivery map widgets && dp delivery lint gadgets")),
      ).toEqual([REF, { kind: "dispatch.initiative", key: "gadgets" }]);
    }),
  );

  it.effect.each([
    ["initiative show", "dp initiative show widgets"],
    ["another initiative verb", "dp initiative close widgets"],
    ["another delivery verb", "dp delivery show widgets"],
    ["another dp group", "dp spec lint widgets"],
    ["a path instead of a slug", "dp delivery lint ../widgets"],
    ["a missing slug", "dp initiative approve --actor person"],
    ["a delivery flag value without a slug", "dp delivery map --specs widgets"],
    ["an unrelated command", "echo dp delivery map widgets"],
    [
      "a delivery map in a heredoc body",
      "/usr/bin/zsh -lc 'cat <<EOF\ndp delivery map widgets\nEOF'",
    ],
  ] as const)("refuses %s", ([, text]) =>
    Effect.gen(function* () {
      const { source } = yield* setup();
      expect(source.recognize(command(text))).toEqual([]);
    }),
  );

  it.effect("offers to approve the stage whose approval dp marks stale", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stdout = yield* fs.readFileString(
        `${import.meta.dirname}/../dispatch/fixtures/initiative-show.json`,
      );
      const { resolve } = yield* setup(output(stdout));

      const card = yield* resolve();

      expect(card?.data).toMatchObject({ title: "Invoice export", reviewStage: 3 });
      expect(card?.actions.map((action) => action.id)).toEqual(["request-changes", "approve"]);
    }),
  );

  const reviewActions = [
    {
      id: "request-changes",
      label: "Request changes",
      type: "message",
      message: "I want changes to Stage 1 in the initiative Widget rollout before it runs.",
    },
    {
      id: "approve",
      label: "Approve Stage 1",
      type: "message",
      message: "Stage 1 in the initiative Widget rollout is approved. Go ahead.",
    },
  ];

  it.effect("offers both messages for the lowest eligible stage", () =>
    Effect.gen(function* () {
      const { resolve } = yield* setup(
        output(show({ stages: [stage(3), stage(0, { state: "running" }), stage(1)] })),
      );
      expect(yield* resolve()).toEqual({
        kind: "dispatch.initiative",
        data: { slug: "widgets", title: "Widget rollout", reviewStage: 1 },
        actions: reviewActions,
        updatedAt: "1970-01-01T00:00:00.000Z",
      });
    }),
  );

  it.effect("keeps stage zero actionable when dp reports it first in review", () =>
    Effect.gen(function* () {
      const { resolve } = yield* setup(output(show({ stages: [stage(1), stage(0)] })));
      expect(yield* resolve()).toEqual({
        kind: "dispatch.initiative",
        data: { slug: "widgets", title: "Widget rollout", reviewStage: 0 },
        actions: [
          {
            id: "request-changes",
            label: "Request changes",
            type: "message",
            message: "I want changes to Stage 0 in the initiative Widget rollout before it runs.",
          },
          {
            id: "approve",
            label: "Approve Stage 0",
            type: "message",
            message: "Stage 0 in the initiative Widget rollout is approved. Go ahead.",
          },
        ],
        updatedAt: "1970-01-01T00:00:00.000Z",
      });
    }),
  );

  it.effect.each([
    ["an approved stage", { stages: [stage(1, { approval: { actor: "person" } })] }],
    ["a coordinator-only stage", { stages: [stage(1, { needsPerson: false })] }],
    ["a stage out of review", { stages: [stage(1, { state: "running" })] }],
    ["an older show without stages", {}],
    ["an empty stage list", { stages: [] }],
    ["a null stage list", { stages: null }],
    ["unreadable optional stage data", { stages: "unknown" }],
  ] as const)("offers no actions for %s", ([, fields]) =>
    Effect.gen(function* () {
      const { resolve } = yield* setup(output(show(fields)));
      expect(yield* resolve()).toEqual({
        kind: "dispatch.initiative",
        data: { slug: "widgets", title: "Widget rollout", reviewStage: null },
        actions: [],
        updatedAt: "1970-01-01T00:00:00.000Z",
      });
    }),
  );

  it.effect.each([
    ["dp is missing", "missing"],
    ["dp fails to spawn", "spawn-error"],
    ["dp exits unsuccessfully", output(show({ stages: [stage(1)] }), 1)],
    ["dp returns invalid JSON", output("invalid JSON")],
  ] as const)("keeps the card when %s", ([, reply]) =>
    Effect.gen(function* () {
      const { resolve, callCount } = yield* setup(reply);
      expect(yield* resolve()).toEqual({
        kind: "dispatch.initiative",
        data: { slug: "widgets", title: null, reviewStage: null },
        actions: [],
        updatedAt: "1970-01-01T00:00:00.000Z",
      });
      expect(callCount()).toBe(reply === "missing" ? 0 : 1);
    }),
  );

  it.effect.each([
    ["a different card kind", { kind: "dispatch.plan", key: "widgets" }],
    ["an invalid initiative slug", { kind: "dispatch.initiative", key: "../widgets" }],
  ] as const)("does not resolve %s", ([, ref]) =>
    Effect.gen(function* () {
      const { resolve, watched, callCount } = yield* setup();
      expect(yield* resolve(ref)).toBeNull();
      expect(watched).toEqual([]);
      expect(callCount()).toBe(0);
    }),
  );

  it.effect("keeps the timestamp unchanged until the card data changes", () =>
    Effect.gen(function* () {
      const { resolve, setReply, watched, initiativeDir } = yield* setup();
      expect((yield* resolve())?.updatedAt).toBe("1970-01-01T00:00:00.000Z");
      yield* TestClock.adjust("5 seconds");
      expect((yield* resolve())?.updatedAt).toBe("1970-01-01T00:00:00.000Z");
      setReply(output(show({ stages: [stage(1)] })));
      expect((yield* resolve())?.updatedAt).toBe("1970-01-01T00:00:05.000Z");
      expect(watched).toEqual([initiativeDir]);
    }),
  );

  it.effect(
    "anchors one registered card at the earliest command and refreshes it on ledger changes",
    () =>
      Effect.gen(function* () {
        const { services, setReply, emit, callCount, watched, initiativeDir } = yield* setup();
        const existing = [
          command("dp initiative show widgets", 0),
          command("dp initiative approve widgets", 3),
          command("dp delivery map widgets", 1),
          command("dp delivery lint widgets", 2),
        ];
        const service = yield* PluginCards.make({
          cardSources: pluginCardSources.filter((source) => source === dispatchInitiativeSource),
          liveSources: [],
          decisionSource: null,
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              services,
              Layer.mock(ThreadManagementService)({}),
              Layer.mock(ThreadCommands)({
                follow: (threadId) => {
                  expect(threadId).toBe(THREAD);
                  return Effect.succeed({ existing, completed: Stream.empty });
                },
              }),
            ),
          ),
        );
        const snapshots = yield* Queue.unbounded<PluginThreadCards>();
        yield* service.subscribeThread(THREAD).pipe(
          Stream.runForEach((snapshot) => Queue.offer(snapshots, snapshot)),
          Effect.forkScoped({ startImmediately: true }),
        );
        const placed = {
          kind: "dispatch.initiative",
          id: "dispatch.initiative:widgets",
          threadId: THREAD,
          placement: { type: "turnItem", turnItemId: "item-1" },
        };
        expect((yield* Queue.take(snapshots)).cards).toEqual([
          {
            ...placed,
            data: { slug: "widgets", title: "Widget rollout", reviewStage: null },
            actions: [],
            updatedAt: "1970-01-01T00:00:00.000Z",
          },
        ]);
        expect(watched).toEqual([initiativeDir]);

        yield* emit("notes.md");
        yield* TestClock.adjust("1 second");
        expect(callCount()).toBe(1);

        setReply(output(show({ stages: [stage(1)] })));
        yield* emit("ledger.jsonl");
        yield* TestClock.adjust("1 second");
        expect((yield* Queue.take(snapshots)).cards).toEqual([
          {
            ...placed,
            data: { slug: "widgets", title: "Widget rollout", reviewStage: 1 },
            actions: reviewActions,
            updatedAt: expect.any(String),
          },
        ]);
        expect(callCount()).toBe(2);
        expect(watched).toEqual([initiativeDir]);
      }),
  );
});
