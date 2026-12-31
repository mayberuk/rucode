import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import type { PlanCheckState } from "@t3tools/contracts/planCheck";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DriverBudgets } from "../chief/services.ts";
import * as Budgets from "../coordinator/DriverBudgets.ts";
import { recordLaunch } from "../coordinator/launchRecord.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import {
  makeRun,
  makeThread,
  makeMessage,
  threadCreatedEvent,
  runEvent,
  messageUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { DispatchInstructions } from "../dispatchInstruction/DispatchInstructions.ts";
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
  const projections = yield* Projections.ProjectionStoreV2;
  const epoch = DateTime.makeUnsafe(0);
  yield* projections.apply(threadCreatedEvent("thread", makeThread(threadId, epoch)));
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
  type Activity =
    | { threadId: ThreadId; commandId: string }
    | { threadId: ThreadId; approval: string };
  const activityQueue = yield* Queue.unbounded<{
    event: Activity;
    handled: Deferred.Deferred<void>;
  }>();
  const activity = Stream.fromQueue(activityQueue).pipe(
    Stream.flatMap(({ event, handled }) =>
      Stream.succeed(event).pipe(
        Stream.concat(Stream.fromEffect(Deferred.succeed(handled, undefined)).pipe(Stream.drain)),
      ),
    ),
  );
  const notify = Effect.fn("test.notify")(function* (event: Activity) {
    const handled = yield* Deferred.make<void>();
    yield* Queue.offer(activityQueue, { event, handled });
    yield* Deferred.await(handled);
  });
  const attempted = yield* Queue.unbounded<void>();
  const attempts: OrchestrationV2ServerCommand[] = [];
  const failures: ("rejected" | "unknown")[] = [];
  const service = layerWithCommands(activity, (input) =>
    Effect.gen(function* () {
      attempts.push(input);
      yield* Queue.offer(attempted, undefined);
      if (input.type === "message.dispatch") {
        const failure = failures.shift();
        const fields = { commandId: input.commandId, commandType: input.type };
        if (failure === "rejected")
          return yield* new Orchestrator.OrchestratorCommandRejectedError(fields);
        if (failure === "unknown") return yield* new Orchestrator.OrchestratorDispatchError(fields);
        destinations.push(input.threadId);
        sent.push(input.text);
        yield* Queue.offer(messages, input.text);
      }
      return { sequence: attempts.length, storedEvents: [] };
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ThreadCommands, {
          list: (id) => Effect.sync(() => items.filter((item) => item.threadId === id)),
          revision: () => Effect.succeed(items.length),
          follow: (id) =>
            Effect.succeed({
              existing: items.filter((item) => item.threadId === id),
              completed: id === threadId ? Stream.fromQueue(completed) : Stream.empty,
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
                code: ChildProcessSpawner.ExitCode(code),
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
  const publish = Effect.fn("test.publish")(function* (item: ThreadCommandItem) {
    yield* Stream.runHead((yield* PlanCheck).state(threadId));
    items.push(item);
    yield* Queue.offer(completed, item);
  });
  return {
    service,
    publish,
    notify,
    attempted: Queue.take(attempted),
    attempts,
    failures,
    projectApproval: Effect.fn("test.projectApproval")(function* (
      key: string,
      status: "running" | "queued" | "completed",
    ) {
      const userMessageId = MessageId.make(`plan-start:${key}`);
      const run = makeRun(threadId, RunId.make("approval"), yield* DateTime.now, {
        userMessageId,
        status,
      });
      yield* projections.apply(runEvent("run", "run.created", run));
      yield* projections.apply(
        messageUpdatedEvent(
          "approval",
          makeMessage(threadId, userMessageId, epoch, { role: "user", runId: run.id }),
        ),
      );
    }),
    helper,
    checks,
    sent,
    destinations,
    calls,
    stops,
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
      const store = yield* CoordinatorStore.CoordinatorStore;
      const unrelated = ThreadId.make("unrelated");
      const launch = {
        initiativeId: null,
        launcherThreadId: threadId,
        orchestratorSession: null,
        providerInstance: null,
      };
      yield* recordLaunch(store, unrelated, { ...launch, recordedAt: "1970-01-01T00:00:00.000Z" });
      yield* TestClock.adjust("1 second");
      expect((yield* plans.start(press(planKey))).start.state).toBe("started");
      expect(yield* (yield* DriverBudgets).planned(unrelated)).toBeNull();
      expect(yield* (yield* DriverBudgets).planned(threadId)).toMatchObject({ highMinutes: 45 });
      yield* rig.projectApproval(planKey, "completed");
      const child = ThreadId.make("driver");
      yield* recordLaunch(store, child, { ...launch, recordedAt: "1970-01-01T00:00:01.000Z" });
      yield* rig.notify({ threadId, approval: planKey });
      expect(rig.checks).toHaveLength(0);
      expect(yield* (yield* DriverBudgets).planned(child)).toMatchObject({
        highMinutes: 45,
        highUsd: 10,
      });
      yield* recordLaunch(store, ThreadId.make("later"), {
        ...launch,
        recordedAt: "1970-01-01T00:00:02.000Z",
      });
      expect((yield* plans.stop({ threadId, planKey })).start.state).toBe("stopped");
      expect(rig.sent.at(-1)).toBe("/dp stop");
      expect(rig.destinations).toEqual([threadId, child]);
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.provide(base)),
);

it.effect("a late reply for the previous plan cannot cancel or release the current start", () =>
  Effect.gen(function* () {
    const rig = yield* setup();
    yield* Effect.gen(function* () {
      const plans = yield* PlanCheck;
      yield* rig.publish(initial[0]!);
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
    const rig = yield* setup();
    yield* Effect.gen(function* () {
      const plans = yield* PlanCheck;
      yield* rig.publish(initial[0]!);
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
    const rig = yield* setup();
    const { check, planKey } = yield* Effect.gen(function* () {
      const plans = yield* PlanCheck;
      yield* rig.publish(initial[0]!);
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
      const rig = yield* setup();
      yield* Effect.gen(function* () {
        const plans = yield* PlanCheck;
        yield* rig.publish(initial[0]!);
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
    const rig = yield* setup();
    yield* Effect.gen(function* () {
      const plans = yield* PlanCheck;
      yield* rig.publish(initial[0]!);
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
      const cwd = `${root}/work`;
      yield* fs.makeDirectory(cwd);
      yield* fs.writeFileString(`${root}/a.md`, "First task");
      yield* fs.writeFileString(`${cwd}/b two.md`, "Second task");
      yield* fs.writeFileString(
        `${root}/widgets/ledger.jsonl`,
        [
          '{"type":"initiative-created","title":"Widgets"}',
          JSON.stringify({ type: "spec-emitted", part: "a", spec: `${root}/a.md` }),
          '{"type":"spec-emitted","part":"b","spec":"b two.md"}',
          '{"type":"spec-emitted","part":"c","spec":"no.txt"}',
        ].join("\n"),
      );
      const other = ThreadId.make("other");
      const secondWriter = {
        ...command("", 3, `echo '{"type":"spec-emitted"}' | dp initiative append widgets`),
        cwd,
        threadId: other,
      };
      const rig = yield* setup([secondWriter]);
      const parts = [
        { ...part, id: "a" },
        { ...part, id: "b" },
      ];
      rig.result(JSON.stringify({ ...draft, parts }));
      yield* Effect.gen(function* () {
        const plans = yield* PlanCheck;
        yield* rig.publish({
          ...command("", 1, "dp initiative init widgets --title Widgets"),
          cwd,
        });
        const { planKey, check, title } = yield* snapshot();
        expect(title).toBe("Widgets");
        expect(check.state).toBe("running");
        expect(rig.calls[0]).toMatchObject({
          cwd,
          command: "dp",
          args: [
            "estimate",
            "specs",
            `${root}/a.md`,
            `${cwd}/b two.md`,
            "--initiative",
            "widgets",
            "--json",
          ],
        });
        yield* Deferred.succeed(rig.helper, { findings: [] });
        yield* rig.next;
        yield* rig.notify({ threadId: other, commandId: secondWriter.turnItemId });
        const otherPlan = Option.getOrThrow(yield* Stream.runHead(plans.state(other)));
        expect(otherPlan?.check.state).toBe("none");
        rig.result(JSON.stringify({ ...checked(check.id), parts: parts.toReversed() }));
        expect((yield* plans.start(press(planKey))).check.state).toBe("checked");
        yield* plans.stop({ threadId, planKey });
        expect(rig.stops).toEqual(["stop widgets planner"]);
        expect(rig.checks).toEqual(["First task\nSecond task"]);
        expect(rig.checks).toHaveLength(1);
      }).pipe(
        Effect.provide(rig.service),
        Effect.provideService(HostProcess.Environment, { DISPATCH_INITIATIVES_ROOT: root }),
      );
    }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("subscribing to old estimates never starts checks or writes plan records", () =>
  Effect.gen(function* () {
    const rig = yield* setup(initial);
    yield* Effect.gen(function* () {
      const body = yield* snapshot();
      expect(body.check.state).toBe("none");
      expect(body.estimate?.planDigest).toBe("draft");
      const store = yield* CoordinatorStore.CoordinatorStore;
      expect(yield* store.listRecords({ kind: "plan-check", threadId, limit: 1 })).toEqual([]);
      expect(rig.checks).toEqual([]);
      expect(rig.sent).toEqual([]);
      expect((yield* (yield* PlanCheck).start(press(body.planKey))).start.state).toBe("started");
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.provide(base)),
);

it.effect("a live draft replaces a saved plan and gets its own check", () =>
  Effect.gen(function* () {
    const rig = yield* setup([command("Spec written to: old.md", 1)]);
    rig.result(JSON.stringify({ ...small, parts: [{ ...part, id: "old", name: "Old" }] }));
    yield* Effect.gen(function* () {
      const plans = yield* PlanCheck;
      const old = yield* snapshot();
      yield* rig.publish(command(JSON.stringify(draft), 2));
      expect(yield* Effect.isFailure(plans.start(press(old.planKey)))).toBe(true);
      const next = yield* snapshot((body) => body.check.state === "running");
      expect(next.title).toBe("Invoices");
      expect(next.planKey).not.toBe(old.planKey);
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.provide(base)),
);

it.effect.each([
  "dp delivery map widgets",
  "dp initiative show widgets",
  "dp wave run --initiative widgets",
  "dp initiative init widgets --title Widgets",
] as const)("ignores read-only references, launched workers and closed initiatives (%s)", (input) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(`${root}/widgets`);
    const closed = input.includes(" init ");
    yield* fs.writeFileString(
      `${root}/widgets/ledger.jsonl`,
      [
        '{"type":"spec-emitted","part":"a","spec":"a.md"}',
        closed ? '{"type":"initiative-closed","outcome":"completed"}' : "",
      ].join("\n"),
    );
    if (input.startsWith("dp wave"))
      yield* recordLaunch(yield* CoordinatorStore.CoordinatorStore, threadId, {
        initiativeId: "widgets",
        launcherThreadId: ThreadId.make("launcher"),
        orchestratorSession: null,
        providerInstance: null,
        recordedAt: "1970-01-01T00:00:00.000Z",
      });
    const rig = yield* setup([command("", 1, input)]);
    rig.result(JSON.stringify(draft));
    yield* Effect.gen(function* () {
      expect(
        Option.getOrThrow(yield* Stream.runHead((yield* PlanCheck).state(threadId))),
      ).toBeNull();
      expect(rig.calls).toEqual([]);
    }).pipe(
      Effect.provide(rig.service),
      Effect.provideService(HostProcess.Environment, { DISPATCH_INITIATIVES_ROOT: root }),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("fails the check without calling the helper if any saved spec is unreadable", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(`${cwd}/a.md`, "Only part A");
    const rig = yield* setup();
    rig.result(JSON.stringify(draft));
    yield* Effect.gen(function* () {
      yield* Deferred.succeed(rig.helper, { findings: [] });
      yield* rig.publish({
        ...command("Spec written to: a.md\nSpec written to: missing.md", 1),
        cwd,
      });
      const body = yield* snapshot();
      yield* (yield* PlanCheck).start(press(body.planKey));
      expect(yield* rig.next).toContain("is approved.");
      expect(rig.checks).toEqual([]);
      expect((yield* snapshot((body) => body.start.state === "started")).check.state).toBe(
        "failed",
      );
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("a reply splitting a part releases the original held approval even across restart", () =>
  Effect.gen(function* () {
    const rig = yield* setup();
    const before = yield* Effect.gen(function* () {
      yield* rig.publish(initial[0]!);
      const body = yield* snapshot();
      yield* Deferred.succeed(rig.helper, { findings: [] });
      yield* rig.next;
      return yield* (yield* PlanCheck).start(press(body.planKey));
    }).pipe(Effect.provide(rig.service));
    yield* rig.add(
      {
        ...checked(before.check.id),
        parts: [
          { ...part, id: "front" },
          { ...part, id: "back" },
        ],
      },
      false,
    );
    yield* Effect.gen(function* () {
      const plans = yield* PlanCheck;
      const body = yield* plans.start(press(before.planKey));
      expect(body).toMatchObject({
        check: { state: "checked", id: before.check.id },
        start: { state: "started" },
      });
      expect(rig.checks).toHaveLength(1);
      expect(rig.sent.at(-1)).toContain("Plan Invoices is approved.");
      const records = yield* (yield* CoordinatorStore.CoordinatorStore).listRecords({
        kind: "plan-check",
        threadId,
        limit: -1,
      });
      expect(records.map((record) => record.id)).toEqual([
        JSON.stringify([threadId, "back", "front"]),
      ]);
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.provide(base)),
);

it.effect(
  "retries held approvals with backoff, changing the command id only after a rejection",
  () =>
    Effect.gen(function* () {
      const rig = yield* setup([command(JSON.stringify(small), 1)]);
      rig.failures.push("unknown", "rejected");
      yield* Effect.gen(function* () {
        const plans = yield* PlanCheck;
        const { planKey } = yield* snapshot();
        expect((yield* plans.start(press(planKey))).start.state).toBe("held");
        expect(rig.attempts).toHaveLength(1);
        yield* TestClock.adjust("5 seconds");
        expect(rig.attempts).toHaveLength(2);
        yield* TestClock.adjust("5 seconds");
        expect(rig.attempts).toHaveLength(2);
        yield* TestClock.adjust("5 seconds");
        expect((yield* snapshot()).start.state).toBe("started");
        const [first, second, third] = rig.attempts;
        expect(first).toMatchObject({ dispatchMode: { type: "queue_after_active" } });
        expect(first?.commandId).toBe(second?.commandId);
        expect(third?.commandId).not.toBe(second?.commandId);
        expect(rig.sent).toHaveLength(1);
      }).pipe(Effect.provide(rig.service));
    }).pipe(Effect.provide(base)),
);

it.effect("restarting after a stop delivers both approvals with distinct picks and stops", () =>
  Effect.gen(function* () {
    const rig = yield* setup([command(JSON.stringify(small), 1)]);
    yield* Effect.gen(function* () {
      const plans = yield* PlanCheck;
      const { planKey } = yield* snapshot();
      yield* plans.start(press(planKey));
      const stopped = yield* plans.stop({ threadId, planKey });
      yield* plans.start({
        ...press(stopped.planKey),
        choices: [{ text: "Format", label: "PDF" }],
      });
      yield* plans.stop({ threadId, planKey: stopped.planKey });
      expect(new Set(rig.attempts.map((item) => item.commandId)).size).toBe(4);
      expect(rig.attempts[1]).toMatchObject({ deliveryIntent: "auto", text: "/dp stop" });
      expect(rig.sent[2]).toContain("Format: PDF");
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.provide(base)),
);

it.effect.each(["queued", "running"] as const)(
  "stops a %s approval without waiting behind it or targeting a neighbor",
  (status) =>
    Effect.gen(function* () {
      const rig = yield* setup([command(JSON.stringify(small), 1)]);
      yield* Effect.gen(function* () {
        const plans = yield* PlanCheck;
        const { planKey } = yield* snapshot();
        yield* plans.start(press(planKey));
        yield* rig.projectApproval(planKey, status);
        const at = "1970-01-01T00:00:00.000Z";
        yield* (yield* CoordinatorStore.CoordinatorStore).putDispatchRun({
          pid: 1,
          openedAt: at,
          view: {
            threadId: ThreadId.make("neighbor"),
            run: "other",
            part: "other",
            initiative: null,
            wave: 1,
            dir: "/shop",
            role: "wave-run",
            state: "open",
            phases: { total: 1, passed: 0, failed: 0 },
            lastRowAt: at,
            everySeconds: 60,
            outcome: null,
            gate: null,
            openDecisions: [],
            resolvedDecisions: [],
            silenceConfirmed: null,
          },
        });
        yield* plans.stop({ threadId, planKey });
        expect(rig.stops).toEqual([]);
        expect(rig.attempts[1]).toMatchObject(
          status === "queued"
            ? { type: "queued-run.cancel", threadId, runId: "approval" }
            : { type: "message.dispatch", threadId, text: "/dp stop", deliveryIntent: "auto" },
        );
      }).pipe(Effect.provide(rig.service));
    }).pipe(Effect.provide(base)),
);

it.effect("a live completion starts one check even when nobody has opened the chat", () =>
  Effect.gen(function* () {
    const rig = yield* setup(initial);
    yield* Effect.gen(function* () {
      yield* Deferred.succeed(rig.helper, { findings: [] });
      yield* rig.notify({ threadId, commandId: initial[0]!.turnItemId });
      expect(yield* rig.next).toContain("Time and cost check");
      expect((yield* snapshot()).check.state).toBe("running");
      expect(rig.checks).toHaveLength(1);
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.provide(base)),
);

it.effect("a failed recovery delivery leaves the held approval visible and cancellable", () =>
  Effect.gen(function* () {
    const rig = yield* setup([command(JSON.stringify(small), 1)]);
    rig.failures.push("rejected", "unknown");
    const key = yield* Effect.gen(function* () {
      const { planKey } = yield* snapshot();
      yield* (yield* PlanCheck).start(press(planKey));
      return planKey;
    }).pipe(Effect.provide(rig.service));
    yield* Effect.gen(function* () {
      yield* rig.attempted;
      yield* rig.attempted;
      expect(rig.attempts).toHaveLength(2);
      expect(rig.attempts[1]?.commandId).not.toBe(rig.attempts[0]?.commandId);
      expect((yield* snapshot()).start.state).toBe("held");
      const plans = yield* PlanCheck;
      expect((yield* plans.stop({ threadId, planKey: key })).start.state).toBe("stopped");
      yield* TestClock.adjust("1 minute");
      expect(rig.sent).toEqual([]);
    }).pipe(Effect.provide(rig.service));
  }).pipe(Effect.provide(base)),
);

it.effect("follows an initiative created before the first spec and yields to a later draft", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(`${root}/widgets`);
    const ledger = `${root}/widgets/ledger.jsonl`;
    yield* fs.writeFileString(ledger, '{"type":"initiative-created","title":"Widgets"}');
    yield* fs.writeFileString(`${root}/first.md`, "Build widgets");
    const init = { ...command("", 1, "dp initiative init widgets"), cwd: root };
    const rig = yield* setup([init]);
    rig.result(JSON.stringify({ ...draft, parts: [{ ...draft.parts[0]!, id: "widgets" }] }));
    yield* Effect.gen(function* () {
      yield* rig.notify({ threadId, commandId: init.turnItemId });
      const plans = yield* PlanCheck;
      expect(Option.getOrThrow(yield* Stream.runHead(plans.state(threadId)))).toBeNull();
      yield* fs.writeFileString(
        ledger,
        '{"type":"spec-emitted","part":"widgets","spec":"first.md"}',
      );
      yield* rig.publish({
        ...command("", 2, "dp initiative append widgets < event.json"),
        cwd: root,
      });
      const widgets = yield* snapshot();
      expect(widgets.check.state).toBe("running");
      yield* rig.add(draft);
      const newer = yield* snapshot((body) => body.title === "Invoices");
      expect(newer.check.state).toBe("running");
      expect(newer.planKey).not.toBe(widgets.planKey);
    }).pipe(
      Effect.provide(rig.service),
      Effect.provideService(HostProcess.Environment, { DISPATCH_INITIATIVES_ROOT: root }),
    );
  }).pipe(Effect.scoped, Effect.provide(base)),
);
