import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  TextGenerationError,
  ThreadId,
  TurnItemId,
  type PlanCheckState,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ExitCode } from "effect/process/ChildProcessSpawner";

import { DriverBudgets } from "../chief/services.ts";
import * as Budgets from "../coordinator/DriverBudgets.ts";
import { recordLaunch } from "../coordinator/launchRecord.ts";
import { WakeDelivery } from "../coordinator/WakeScheduler.ts";
import { DispatchInstructions } from "../dispatchInstruction/DispatchInstructions.ts";
import * as Projects from "../orchestration-v2/ProjectStore.ts";
import * as Projections from "../orchestration-v2/ProjectionStore.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ThreadCommands, type ThreadCommandItem } from "../pluginCards/core/threadCommands.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  TextGeneration,
  type PlanCheckGenerationResult,
} from "../textGeneration/TextGeneration.ts";
import { layerWithCommands } from "./PlanCheck.ts";
import { PlanCheck } from "./service.ts";

const threadId = ThreadId.make("planner");
const step = {
  id: "1",
  name: "Write",
  wave: 1,
  tier: "standard",
  engine: null,
  model: null,
  dependsOn: [],
  startMinute: 0,
  endMinute: 10,
  dollars: 2,
};
const part = {
  id: "invoices",
  name: "Invoices",
  repo: "shop",
  wave: 1,
  phases: 1,
  modelMinutes: 10,
  startMinute: 0,
  endMinute: 10,
  dollars: 2,
  steps: [step],
};
const draft = {
  v: 1,
  type: "plan-estimate",
  planDigest: "draft",
  parts: [{ ...part, phases: 2, steps: [step, { ...step, id: "2", name: "Verify" }] }],
  likelyMinutes: 20,
  highMinutes: 45,
  dollars: { low: 1, likely: 4, high: 10, basis: "history", samples: 5 },
  check: null,
};
const small = { ...draft, parts: [part] };
const checked = (id: string, planDigest = "reviewed") => ({
  ...draft,
  planDigest,
  highMinutes: 30,
  dollars: { ...draft.dollars, high: 6 },
  check: {
    id,
    at: "2026-12-27T12:00:00Z",
    model: "helper",
    before: { likelyMinutes: 20, highMinutes: 45, dollarsLikely: 4, dollarsHigh: 10 },
    items: [],
  },
});
const choices = [
  { text: "Interval", label: "Monthly" },
  { text: "Format", label: "CSV" },
];
const press = (planKey: string) => ({ threadId, planKey, choices });

const base = Layer.mergeAll(
  Budgets.layer.pipe(Layer.provideMerge(CoordinatorStore.layer)),
  Projects.layer,
  Projections.layer,
).pipe(
  Layer.provide(Layer.merge(Sqlite.layerMemory, NodeCrypto.layer)),
  Layer.provideMerge(NodeServices.layer),
);
const command = (
  output: string,
  ordinal: number,
  input = "dp estimate specs - --json",
): ThreadCommandItem => ({
  threadId,
  turnItemId: TurnItemId.make(`command-${ordinal}`),
  command: input,
  ordinal,
  output,
  exitCode: 0,
  cwd: "/shop",
  completedAt: null,
});
const setup = Effect.fn("test.planCheck")(function* (initial: readonly ThreadCommandItem[] = []) {
  const items = [...initial];
  const completed = yield* Queue.unbounded<ThreadCommandItem>();
  const messages = yield* Queue.unbounded<string>();
  const sent: string[] = [];
  const destinations: ThreadId[] = [];
  const stops: string[] = [];
  const helper = yield* Deferred.make<PlanCheckGenerationResult, TextGenerationError>();
  const calls: ProcessRunner.ProcessRunInput[] = [];
  const checks: string[] = [];
  let output = JSON.stringify(small);
  let code = 0;
  const approval = yield* Deferred.make<string>();
  const handled = yield* Deferred.make<void>();
  const activity = Stream.fromEffect(Deferred.await(approval)).pipe(
    Stream.map((key) => ({ threadId, approval: key })),
    Stream.concat(Stream.fromEffect(Deferred.succeed(handled, undefined)).pipe(Stream.drain)),
  );
  const service = layerWithCommands(activity).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ThreadCommands, {
          list: () => Effect.sync(() => items.slice()),
          revision: () => Effect.succeed(items.length),
          follow: () =>
            Effect.succeed({ existing: items.slice(), completed: Stream.fromQueue(completed) }),
        }),
        Layer.succeed(WakeDelivery, {
          deliver: ({ text, threadId: target }) =>
            Effect.gen(function* () {
              destinations.push(target);
              sent.push(text);
              yield* Queue.offer(messages, text);
            }),
        }),
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.gen(function* () {
              calls.push(input);
              if (code === -1)
                return yield* new ProcessRunner.ProcessSpawnError({
                  command: "dp",
                  argumentCount: input.args.length,
                  cause: new Error("ENOENT"),
                });
              return {
                stdout: output,
                stderr: "",
                code: ExitCode(code),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
        ServerSettings.layerTest({
          textGenerationModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "helper",
          },
        }),
        Layer.succeed(DispatchInstructions, {
          preview: () => Effect.succeed({ confirm: "stop", digest: "digest", account: "test" }),
          record: (input) =>
            Effect.succeed({
              duplicate: false,
              instruction: {
                ...input,
                id: "1",
                run: input.slug,
                operator: "test",
                account: "test",
                machine: "test",
                digest: "digest",
                givenAt: "2026-12-27T12:00:00Z",
              },
            }),
          deliver: (input) =>
            Effect.sync(() => {
              stops.push(`${input.kind} ${input.run} ${input.threadId}`);
              return { delivery: "queued" as const, message: null };
            }),
          list: () => Effect.succeed([]),
          lists: () => Stream.empty,
        }),
        Layer.succeed(TextGeneration, {
          ...fromRunner("test", () => Effect.die("Unexpected helper")),
          checkPlan: (input) =>
            Effect.gen(function* () {
              checks.push(input.plan);
              return yield* Deferred.await(helper);
            }),
        }),
      ),
    ),
  );
  return {
    service,
    helper,
    checks,
    sent,
    destinations,
    calls,
    stops,
    approval,
    handled,
    next: Queue.take(messages),
    result: (answer: string, exit = 0) => {
      output = answer;
      code = exit;
    },
    add: (value: unknown, notify = true) => {
      const item = command(JSON.stringify(value), items.length + 1);
      items.push(item);
      return notify ? Queue.offer(completed, item) : Effect.void;
    },
  };
});
const snapshot = Effect.fn("test.snapshot")(function* (
  match: (body: PlanCheckState) => boolean = () => true,
) {
  const plans = yield* PlanCheck;
  const head = yield* plans.state(threadId).pipe(
    Stream.filter((body) => body !== null && match(body)),
    Stream.runHead,
  );
  return Option.getOrThrow(head)!;
});
const initial = [command(JSON.stringify(draft), 1)];

it.effect(
  "follows a draft, ignores other check ids and releases two presses only once for the matching revision",
  () =>
    Effect.gen(function* () {
      const rig = yield* setup();
      yield* Effect.gen(function* () {
        const plans = yield* PlanCheck;
        expect(Option.getOrThrow(yield* Stream.runHead(plans.state(threadId)))).toBeNull();
        yield* rig.add(draft);
        const { check, planKey } = yield* snapshot();
        expect(check.state).toBe("running");
        expect(check.id).toMatch(/^\S+$/);
        const input = press(planKey);
        expect((yield* plans.start(input)).start.state).toBe("held");
        yield* Deferred.succeed(rig.helper, {
          findings: [
            { question: 2, found: "B waits", change: "Start B", saves: { minutes: 5, dollars: 1 } },
          ],
        });
        expect(yield* rig.next).toBe(`Time and cost check
- Check: ${check.id} — at: 1970-01-01T00:00:00.000Z — model: helper
- Before: likely 20m, high 45m, USD 4–10
- Finding: B waits — change: Start B — saves: 5m, USD 1`);
        yield* rig.add(checked("different", "wrong"));
        expect((yield* snapshot((body) => body.estimate?.planDigest === "wrong")).check.state).toBe(
          "running",
        );
        yield* rig.add({ ...draft, planDigest: "unchecked" });
        expect((yield* plans.start(input)).start.state).toBe("held");
        yield* rig.add(checked(check.id));
        expect(yield* rig.next).toBe(
          "Plan Invoices is approved. Go ahead.\nInterval: Monthly\nFormat: CSV",
        );
        const result = yield* plans.start(input);
        expect(result).toMatchObject({
          check: { state: "checked" },
          start: { state: "started" },
          estimate: { planDigest: "reviewed" },
        });
        expect(rig.checks).toHaveLength(1);
        expect(rig.sent).toHaveLength(2);
        expect(yield* (yield* DriverBudgets).planned(threadId)).toEqual({
          highMinutes: 30,
          highUsd: 6,
          finishBy: null,
        });
        const [record] = yield* (yield* CoordinatorStore.CoordinatorStore).listRecords({
          kind: "plan-check",
          threadId,
          limit: 1,
        });
        expect(record?.body.estimate).toMatchObject({
          check: { before: { highMinutes: 45, dollarsHigh: 10 } },
          highMinutes: 30,
          dollars: { high: 6 },
        });
      }).pipe(Effect.provide(rig.service));
    }).pipe(Effect.provide(base)),
);

it.effect("starts one step immediately and routes the budget and stop to the launched driver", () =>
  Effect.gen(function* () {
    const rig = yield* setup([command(JSON.stringify(small), 1)]);
    yield* Effect.gen(function* () {
      const plans = yield* PlanCheck;
      const { planKey, check } = yield* snapshot();
      expect(check.state).toBe("none");
      expect((yield* plans.start(press(planKey))).start.state).toBe("started");
      const child = ThreadId.make("driver");
      yield* recordLaunch(yield* CoordinatorStore.CoordinatorStore, child, {
        initiativeId: null,
        launcherThreadId: threadId,
        orchestratorSession: null,
        providerInstance: null,
        recordedAt: "1970-01-01T00:00:00.000Z",
      });
      yield* Deferred.succeed(rig.approval, planKey);
      yield* Deferred.await(rig.handled);
      expect(rig.checks).toHaveLength(0);
      expect(yield* (yield* DriverBudgets).planned(child)).toMatchObject({
        highMinutes: 45,
        highUsd: 10,
      });
      expect((yield* plans.stop({ threadId, planKey })).start.state).toBe("stopped");
      expect(rig.sent.at(-1)).toBe("/dp stop");
      expect(rig.destinations).toEqual([threadId, child]);
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.provide(base)),
);

it.effect("a late reply for the previous plan cannot cancel or release the current start", () =>
  Effect.gen(function* () {
    const rig = yield* setup(initial);
    yield* Effect.gen(function* () {
      const plans = yield* PlanCheck;
      const first = yield* snapshot();
      yield* Deferred.succeed(rig.helper, { findings: [] });
      yield* rig.next;
      const parts = [{ ...draft.parts[0]!, id: "taxes", name: "Taxes" }];
      yield* rig.add({ ...draft, parts });
      const second = yield* snapshot((body) => body.title === "Taxes");
      expect(second.check.id).not.toBe(first.check.id);
      yield* rig.next;
      const input = press(second.planKey);
      yield* plans.start(input);
      yield* rig.add(checked(first.check.id));
      expect((yield* plans.start(input)).start.state).toBe("held");
      yield* rig.add({ ...checked(second.check.id), parts });
      expect(yield* rig.next).toContain("Plan Taxes is approved.");
      expect(rig.checks).toHaveLength(2);
      expect(rig.sent).toHaveLength(3);
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.provide(base)),
);

it.effect("drops a held start if another edit follows the matching reply before delivery", () =>
  Effect.gen(function* () {
    const rig = yield* setup(initial);
    yield* Effect.gen(function* () {
      const plans = yield* PlanCheck;
      const { planKey, check } = yield* snapshot();
      yield* Deferred.succeed(rig.helper, { findings: [] });
      yield* rig.next;
      yield* plans.start(press(planKey));
      yield* rig.add(checked(check.id), false);
      yield* rig.add(checked(check.id, "edited"), false);
      expect((yield* Effect.flip(plans.start(press(planKey)))).detail).toBe(
        "The plan changed. Look again before starting.",
      );
      const edited = yield* snapshot();
      expect(edited).toMatchObject({
        stale: true,
        check: { state: "checked" },
        start: { state: "idle" },
      });
      expect(rig.sent).toHaveLength(1);
      expect((yield* plans.start(press(edited.planKey))).start.state).toBe("started");
      expect(rig.checks).toHaveLength(1);
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.provide(base)),
);

it.effect("recovers a held start on startup even if no client resubscribes", () =>
  Effect.gen(function* () {
    const rig = yield* setup(initial);
    const { check, planKey } = yield* Effect.gen(function* () {
      const plans = yield* PlanCheck;
      const body = yield* snapshot();
      yield* Deferred.succeed(rig.helper, { findings: [] });
      yield* rig.next;
      return yield* plans.start(press(body.planKey));
    }).pipe(Effect.provide(rig.service));
    yield* rig.add(checked(check.id), false);
    yield* Effect.gen(function* () {
      expect(yield* rig.next).toContain("Plan Invoices is approved.");
      const plans = yield* PlanCheck;
      expect((yield* plans.start(press(planKey))).start.state).toBe("started");
      expect(rig.sent).toHaveLength(2);
      expect(rig.checks).toHaveLength(1);
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.provide(base)),
);

it.effect.each(["helper error", "helper timeout", "chat timeout"])(
  "releases a held start with the latest figures after a %s and ignores late checks",
  (failure) =>
    Effect.gen(function* () {
      const rig = yield* setup(initial);
      yield* Effect.gen(function* () {
        const plans = yield* PlanCheck;
        const { planKey, check } = yield* snapshot();
        yield* plans.start(press(planKey));
        yield* rig.add({ ...draft, highMinutes: 58 });
        if (failure === "helper error") {
          yield* Deferred.fail(
            rig.helper,
            new TextGenerationError({ operation: "checkPlan", detail: "Unavailable" }),
          );
        } else if (failure === "helper timeout") {
          yield* TestClock.adjust("3 minutes");
        } else {
          yield* Deferred.succeed(rig.helper, { findings: [] });
          yield* rig.next;
          yield* TestClock.adjust("10 minutes");
        }
        expect(yield* rig.next).toContain("Plan Invoices is approved.");
        yield* rig.add(checked(check.id));
        expect(yield* plans.start(press(planKey))).toMatchObject({
          check: { state: "failed" },
          start: { state: "started" },
          estimate: { highMinutes: 58 },
        });
        expect(rig.sent.filter((text) => text.includes("approved"))).toHaveLength(1);
      }).pipe(Effect.provide(rig.service));
    }).pipe(Effect.provide(base)),
);

it.effect("a stop while waiting cancels approval without cancelling the check", () =>
  Effect.gen(function* () {
    const rig = yield* setup(initial);
    yield* Effect.gen(function* () {
      const plans = yield* PlanCheck;
      const { planKey, check } = yield* snapshot();
      yield* plans.start(press(planKey));
      yield* plans.stop({ threadId, planKey });
      yield* Deferred.succeed(rig.helper, { findings: [] });
      yield* rig.next;
      yield* rig.add(checked(check.id));
      expect((yield* snapshot((body) => body.check.state === "checked")).start.state).toBe(
        "stopped",
      );
      expect(rig.sent).toHaveLength(1);
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.provide(base)),
);

it.effect.each([
  ["missing", -1],
  ["nonzero", 2],
  ["unversioned", 0],
] as const)("keeps a saved plan startable without figures when dp is %s", ([, code]) =>
  Effect.gen(function* () {
    const rig = yield* setup([
      command("Spec written to: a; echo 1.md\nSpec written to: ignore.txt", 1),
    ]);
    rig.result(JSON.stringify(code === 0 ? { ...small, v: undefined } : small), code);
    yield* Effect.gen(function* () {
      const plans = yield* PlanCheck;
      const { planKey, estimate } = yield* snapshot();
      expect(estimate).toBeNull();
      expect(rig.calls[0]).toMatchObject({
        cwd: "/shop",
        command: "dp",
        args: ["estimate", "specs", "/shop/a; echo 1.md", "--json"],
      });
      expect(rig.calls[0]?.shell).toBeFalsy();
      expect((yield* plans.start(press(planKey))).start.state).toBe("started");
      expect(rig.sent[0]).toContain("Plan a; echo 1 is approved.");
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.provide(base)),
);

it.effect(
  "estimates an initiative's Markdown files in the chat directory and checks the sorted parts once",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${root}/widgets`);
      yield* fs.writeFileString(
        `${root}/widgets/ledger.jsonl`,
        [
          '{"type":"initiative-created","title":"Widgets"}',
          '{"type":"spec-emitted","part":"a","spec":"/app/a.md"}',
          '{"type":"spec-emitted","part":"b","spec":"b two.md"}',
          '{"type":"spec-emitted","part":"c","spec":"no.txt"}',
        ].join("\n"),
      );
      const rig = yield* setup([command("", 1, "dp delivery map widgets")]);
      const parts = [
        { ...part, id: "a" },
        { ...part, id: "b" },
      ];
      rig.result(JSON.stringify({ ...draft, parts }));
      yield* Effect.gen(function* () {
        const plans = yield* PlanCheck;
        const { planKey, check, title } = yield* snapshot();
        expect(title).toBe("Widgets");
        expect(check.state).toBe("running");
        expect(rig.calls[0]).toMatchObject({
          cwd: "/shop",
          command: "dp",
          args: [
            "estimate",
            "specs",
            "/app/a.md",
            "/shop/b two.md",
            "--initiative",
            "widgets",
            "--json",
          ],
        });
        yield* Deferred.succeed(rig.helper, { findings: [] });
        yield* rig.next;
        rig.result(JSON.stringify({ ...checked(check.id), parts: parts.toReversed() }));
        expect((yield* plans.start(press(planKey))).check.state).toBe("checked");
        yield* plans.stop({ threadId, planKey });
        expect(rig.stops).toEqual(["stop widgets planner"]);
        expect(rig.checks).toHaveLength(1);
      }).pipe(
        Effect.provide(rig.service),
        Effect.provideService(HostProcess.Environment, { DISPATCH_INITIATIVES_ROOT: root }),
      );
    }).pipe(Effect.scoped, Effect.provide(base)),
);
