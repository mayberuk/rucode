import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CoordinatorError, type Hold } from "@t3tools/contracts/coordinator";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { CoordinatorThread } from "../orchestration-v2/IdleCompaction.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Registry from "./CoordinatorRegistry.ts";
import * as Hygiene from "./ThreadHygiene.ts";

const worker = ThreadId.make("worker");
const coordinator = ThreadId.make("coordinator");
const start = Date.parse("2026-12-13T10:00:00.000Z");
const at = (offset = 0) => DateTime.makeUnsafe(start + offset);
const until = "2026-12-13T10:01:00.000Z";
const later = "2026-12-13T10:02:00.000Z";
const hold: Hold = { until, reason: "Review", setBy: "coordinator" };
const instanceId = ProviderInstanceId.make("codex");
const thread: OrchestrationV2AppThread = {
  id: worker,
  projectId: ProjectId.make("project"),
  title: "Review",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: worker },
  forkedFrom: null,
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  createdAt: at(-3600000),
  updatedAt: at(),
  archivedAt: null,
  settledAt: null,
  settledOverride: null,
  lastVisitedAt: null,
  deletedAt: null,
};
const snooze = {
  type: "thread.snooze",
  threadId: worker,
  snoozedUntil: until,
  commandId: expect.stringMatching(/.+/),
};
const unsnooze = {
  type: "thread.unsnooze",
  threadId: worker,
  reason: "user",
  commandId: expect.stringMatching(/.+/),
};

const makeHarness = (restored?: {
  hold: Hold | null;
  snoozedUntil: DateTime.Utc | null;
  keepsAwake?: boolean;
}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(start);
    const changes = yield* PubSub.unbounded<Registry.RegistryChange>();
    const commands: OrchestrationV2ServerCommand[] = [];
    let uuid = 0;
    const state = {
      coordinator: coordinator as ThreadId | null,
      overseen: true,
      hold: null as Hold | null,
      snoozedUntil: null as DateTime.Utc | null,
      failDispatch: false,
      failRead: false,
      missing: false,
      keepsAwake: false,
      ...restored,
    };
    const deps = Layer.mergeAll(
      Layer.mock(Registry.CoordinatorRegistry)({
        changes: Stream.fromPubSub(changes),
        overseenThreadIds: Effect.succeed(restored ? [worker] : []),
        coordinatorThreadId: Effect.sync(() => state.coordinator),
        hygieneFor: (id) => {
          expect(id).toBe(worker);
          if (state.failRead)
            return Effect.fail(new CoordinatorError({ reason: "store_failed", detail: "offline" }));
          return Effect.succeed(
            state.overseen ? { hold: state.hold, keepsAwake: state.keepsAwake } : null,
          );
        },
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        findThread: (id) => {
          expect(id).toBe(worker);
          return Effect.succeed(
            state.missing ? null : { ...thread, snoozedUntil: state.snoozedUntil },
          );
        },
      }),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(++uuid)),
      ),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        dispatch: (command) =>
          Effect.gen(function* () {
            expect("threadId" in command ? command.threadId : undefined).toBe(worker);
            commands.push(command);
            if (state.failDispatch)
              return yield* new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
              });
            if (command.type === "thread.snooze") {
              state.snoozedUntil = DateTime.makeUnsafe(command.snoozedUntil);
            }
            if (command.type === "thread.unsnooze") state.snoozedUntil = null;
            return { sequence: commands.length, storedEvents: [] };
          }),
      }),
    );
    const holder: { read: Effect.Effect<ThreadId | null> } = { read: Effect.succeed(null) };
    yield* Layer.build(Hygiene.layer.pipe(Layer.provide(deps))).pipe(
      Effect.provideService(CoordinatorThread, holder),
    );
    const change = (kind: "record-changed" | "hold-ended" = "record-changed") =>
      PubSub.publish(changes, { kind, threadId: worker }).pipe(Effect.andThen(TestClock.adjust(0)));
    const merge = PubSub.publish(changes, {
      kind: "pull-request-state",
      threadId: worker,
      number: 1,
      repository: "github.com/a/b",
      state: "merged",
    }).pipe(Effect.andThen(TestClock.adjust(0)));
    return { state, commands, change, merge, holder };
  });
const setup = makeHarness();

it.effect("snoozes once per deadline and ignores the superseded expiry", () =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    state.hold = hold;
    yield* change();
    yield* change();
    expect(commands).toEqual([snooze]);
    state.hold = { ...hold, until: later };
    yield* change();
    yield* TestClock.adjust(60000);
    expect(commands).toEqual([snooze, { ...snooze, snoozedUntil: later }]);
    expect(commands[0]?.commandId).not.toBe(commands[1]?.commandId);
  }),
);

it.effect("wakes at the exact expiry, once", () =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    state.hold = hold;
    yield* change();
    yield* TestClock.adjust(59999);
    expect(commands).toEqual([snooze]);
    yield* TestClock.adjust(1);
    yield* change();
    expect(commands).toEqual([snooze, unsnooze]);
    expect(commands[0]?.commandId).not.toBe(commands[1]?.commandId);
  }),
);

it.effect.each(["clear", "release"] as const)("wakes immediately on %s", (kind) =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    state.hold = hold;
    yield* change();
    if (kind === "release") state.overseen = false;
    else state.hold = null;
    yield* change(kind === "clear" ? "hold-ended" : "record-changed");
    expect(commands).toEqual([snooze, unsnooze]);
    yield* TestClock.adjust(60000);
    expect(commands).toEqual([snooze, unsnooze]);
  }),
);

it.effect.each(["changed", "awake", "missing", "coordinator"] as const)(
  "leaves a %s thread alone when clearing",
  (kind) =>
    Effect.gen(function* () {
      const { state, commands, change } = yield* setup;
      state.hold = hold;
      yield* change();
      if (kind === "changed") state.snoozedUntil = at(120000);
      if (kind === "awake") state.snoozedUntil = null;
      if (kind === "missing") state.missing = true;
      if (kind === "coordinator") state.coordinator = worker;
      state.hold = null;
      yield* change("hold-ended");
      expect(commands).toEqual([snooze]);
    }),
);

it.effect("ignores a hold already ended at observation", () =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    state.hold = { ...hold, until: DateTime.formatIso(at()) };
    yield* change();
    expect(commands).toEqual([]);
  }),
);

it.effect.each(["failDispatch", "failRead"] as const)(
  "keeps following after %s and does not latch a failed snooze",
  (key) =>
    Effect.gen(function* () {
      const { state, commands, change } = yield* setup;
      state.hold = hold;
      state[key] = true;
      yield* change();
      expect(commands).toEqual(key === "failDispatch" ? [snooze] : []);
      state[key] = false;
      yield* change();
      expect(commands).toEqual(key === "failDispatch" ? [snooze, snooze] : [snooze]);
    }),
);

it.effect.each(["coordinator", "released"] as const)("does not snooze a %s thread", (kind) =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    yield* TestClock.adjust(600000);
    if (kind === "coordinator") state.coordinator = worker;
    else state.overseen = false;
    state.hold = { ...hold, until: DateTime.formatIso(at(660000)) };
    yield* change();
    expect(commands).toEqual([]);
  }),
);

it.effect("leaves settling a merged thread to the settlement service", () =>
  Effect.gen(function* () {
    const { commands, change, merge } = yield* setup;
    yield* merge;
    yield* TestClock.adjust("25 hours");
    yield* change();
    expect(commands).toEqual([]);
  }),
);

it.effect("retries a failed wake only while the hold's snooze is still stored", () =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    state.hold = hold;
    yield* change();
    state.hold = null;
    state.failDispatch = true;
    yield* change("hold-ended");
    expect(commands).toEqual([snooze, unsnooze]);
    state.failDispatch = false;
    yield* TestClock.adjust(60000);
    expect(commands).toEqual([snooze, unsnooze, unsnooze]);
  }),
);

it.effect("shares the live coordinator identity with both background workers", () =>
  Effect.gen(function* () {
    const { state, holder } = yield* setup;
    expect(yield* holder.read).toBe(coordinator);
    state.coordinator = worker;
    expect(yield* holder.read).toBe(worker);
  }),
);

it.effect("resumes an existing hold on startup without another event", () =>
  Effect.gen(function* () {
    const { commands } = yield* makeHarness({
      hold,
      snoozedUntil: at(60000),
    });
    yield* TestClock.adjust(60000);
    expect(commands).toEqual([unsnooze]);
  }),
);

it.effect("keeps a person's changed snooze across a restart and through expiry", () =>
  Effect.gen(function* () {
    const { commands, change } = yield* makeHarness({
      hold,
      snoozedUntil: at(120000),
    });
    yield* change();
    yield* TestClock.adjust(60000);
    expect(commands).toEqual([]);
  }),
);

it.effect("applies a new hold even when the thread was already snoozed", () =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    state.snoozedUntil = at(120000);
    state.hold = hold;
    yield* change();
    expect(commands).toEqual([snooze]);
  }),
);

it.effect("never snoozes a chat the hold must leave awake", () =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    state.keepsAwake = true;
    state.hold = hold;
    yield* change();

    expect(commands).toEqual([]);
  }),
);

it.effect("wakes at startup a chat the hold should not have snoozed", () =>
  Effect.gen(function* () {
    const { commands } = yield* makeHarness({ hold, snoozedUntil: at(60000), keepsAwake: true });
    yield* TestClock.adjust(0);

    expect(commands).toEqual([unsnooze]);
  }),
);
