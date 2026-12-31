import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChiefError } from "@t3tools/contracts/chief";
import { CoordinatorError, type CoordinatorSpend, type Hold } from "@t3tools/contracts/coordinator";
import type { DispatchInstructionEntry } from "@t3tools/contracts/dispatchInstruction";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { isRunFinished } from "@t3tools/shared/coordinator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { StopSwitch, notAvailable } from "../chief/services.ts";
import * as Dispatch from "../dispatchInstruction/DispatchInstructions.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { CoordinatorThread } from "../orchestration-v2/IdleCompaction.ts";
import { AutomaticTurnHolds, OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { nowIso as now, storeFailed } from "./CoordinatorGrant.ts";
import { CoordinatorRegistry } from "./CoordinatorRegistry.ts";
import { RUN_BY_COORDINATOR } from "./CoordinatorRunThreads.ts";
import { WakeScheduler } from "./WakeScheduler.ts";

export const unavailable = StopSwitch.of({
  state: Effect.succeed("on"),
  set: notAvailable,
  mayStart: Effect.succeed({ allowed: true }),
});

// Launch and Chief are built before the coordinator can install its driver controls.
export class SwitchSlot extends Context.Reference<{ current: StopSwitch["Service"] }>(
  "t3/coordinator/StopSwitch/Slot",
  { defaultValue: () => ({ current: unavailable }) },
) {}

export const makeLaunchCheck = Effect.gen(function* () {
  const coordinator = yield* CoordinatorThread;
  const slot = yield* SwitchSlot;
  const control = yield* Effect.serviceOption(StopSwitch);
  return Effect.fn("StopSwitch.launchRefusal")(function* (sender: ThreadId) {
    if (sender !== (yield* coordinator.read)) return null;
    const decision = yield* Option.getOrElse(control, () => slot.current).mayStart;
    return decision.allowed ? null : decision.reason;
  });
});

export const layer = Layer.effect(
  StopSwitch,
  Effect.gen(function* () {
    const slot = yield* SwitchSlot;
    return StopSwitch.of({
      state: Effect.suspend(() => slot.current.state),
      set: Effect.fn("StopSwitch.set")((on) => slot.current.set(on)),
      mayStart: Effect.suspend(() => slot.current.mayStart),
    });
  }),
);

export class StopControl extends Context.Service<
  StopControl,
  {
    readonly lifecycle: Semaphore.Semaphore;
    readonly withDriversReleased: <A>(
      change: Effect.Effect<A, CoordinatorError>,
    ) => Effect.Effect<A, CoordinatorError>;
    readonly observe: (
      id: ThreadId | null,
      spend: CoordinatorSpend | null,
    ) => Effect.Effect<void, ChiefError>;
  }
>()("t3/coordinator/StopSwitch/StopControl") {}

const Driver = Schema.Struct({
  threadId: ThreadId,
  slug: Schema.NullOr(Schema.String),
  key: Schema.String,
  phase: Schema.Literals(["pending", "waiting", "held"]),
});
type Driver = typeof Driver.Type;
const Saved = Schema.Struct({
  warned: Schema.NullOr(Schema.String),
  limited: Schema.NullOr(Schema.Struct({ day: Schema.String, usd: Schema.Number })),
  drivers: Schema.NullOr(Schema.Array(Driver)),
});
type Saved = typeof Saved.Type;
const decode = Schema.decodeUnknownEffect(Saved);
const sameSaved = Schema.toEquivalence(Saved);
const sameDrivers = Schema.toEquivalence(Saved.fields.drivers);
const factKey = "coordinatorStop";

const today = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone).pipe(
  Effect.map(DateTime.formatIsoDate),
);
const failure = () =>
  new ChiefError({ reason: "store-failed", detail: "Could not update the coordinator switch." });
const hold: Hold = {
  until: "9999-12-31T23:59:59.000Z",
  reason: "Paused by the coordinator switch.",
  setBy: "coordinator",
};
const ours = (value: Hold | null) =>
  value?.setBy === hold.setBy && value.reason === hold.reason && value.until === hold.until;

function lastControl(entries: readonly DispatchInstructionEntry[]) {
  return entries
    .filter(({ instruction, state }) => instruction.kind !== "note" && state !== "declined")
    .toSorted((a, b) => Date.parse(b.instruction.givenAt) - Date.parse(a.instruction.givenAt))[0];
}

const make = Effect.gen(function* () {
  const store = yield* CoordinatorStore.CoordinatorStore;
  const registry = yield* CoordinatorRegistry;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const dispatch = yield* Dispatch.DispatchInstructions;
  const scheduler = yield* WakeScheduler;
  const slot = yield* SwitchSlot;
  const turnHolds = yield* AutomaticTurnHolds;
  const paused = new Set<ThreadId>();
  const orchestrator = yield* Effect.serviceOption(OrchestratorV2);
  const resumeQueue = Effect.fn("StopSwitch.resumeQueue")(function* (id: ThreadId) {
    paused.delete(id);
    if (Option.isSome(orchestrator))
      yield* orchestrator.value.resumeQueuedThread(id).pipe(Effect.mapError(failure));
  });
  const lifecycle = yield* Semaphore.make(1);
  const lock = yield* Semaphore.make(1);
  let reason: "off" | "limit" | null = null;
  let stopping = false;
  let latest: CoordinatorSpend | null = null;
  let owner: ThreadId | null = null;

  const instruct = Effect.fn("StopSwitch.instruct")(function* (
    driver: Driver,
    slug: string,
    kind: "hold" | "resume",
  ) {
    const { threadId, key } = driver;
    const last = lastControl(yield* dispatch.list(slug, threadId));
    if (last && !last.verified) return yield* failure();
    const ownHold = last?.instruction.requestId === key + ":hold";
    if (
      kind === "hold" &&
      !ownHold &&
      (last?.instruction.kind === "hold" || last?.instruction.kind === "stop")
    )
      return false;
    if (kind === "resume" && !ownHold && last?.instruction.requestId !== key + ":resume")
      return false;
    const input = {
      threadId,
      slug,
      kind,
      text:
        kind === "hold"
          ? "Finish the current step, then hold."
          : "Resume after the coordinator hold.",
    };
    const { confirm } = yield* dispatch.preview(input);
    const { instruction } = yield* dispatch.record({
      ...input,
      confirm,
      requestId: key + ":" + kind,
    });
    if (kind === "hold" && (yield* projections.getThreadShell(threadId))?.activeRunId == null)
      return true;
    const result = yield* dispatch.deliver(instruction);
    if (result.delivery === "failed") return yield* failure();
    return true;
  });

  const advance = Effect.fn("StopSwitch.advance")(function* (
    driver: Driver,
    resume: boolean,
  ): Effect.fn.Return<Driver | null, ChiefError> {
    const { threadId, slug } = driver;
    const facts = yield* registry.hygieneFor(threadId).pipe(Effect.mapError(failure));
    if (
      !facts ||
      (facts.hold && !ours(facts.hold) && Date.parse(facts.hold.until) > Date.parse(yield* now))
    )
      return null;
    const shell = yield* projections.getThreadShell(threadId).pipe(Effect.mapError(failure));
    const stopped =
      !shell ||
      shell.archivedAt != null ||
      shell.settledOverride === "settled" ||
      shell.latestRunStopRequested ||
      shell.status === "interrupted" ||
      shell.status === "cancelled" ||
      shell.messageHeld ||
      (shell.snoozedUntil != null &&
        DateTime.formatIso(shell.snoozedUntil) !== hold.until &&
        DateTime.toEpochMillis(shell.snoozedUntil) > Date.parse(yield* now));
    if (resume) {
      if (!stopped && slug !== null)
        yield* instruct(driver, slug, "resume").pipe(Effect.mapError(failure));
      if (ours(facts.hold)) yield* registry.setHold(threadId, null).pipe(Effect.mapError(failure));
      if (!stopped) yield* resumeQueue(threadId);
      return null;
    }
    if (stopped)
      return ours(facts.hold)
        ? { ...driver, phase: shell?.activeRunId == null ? "held" : "waiting" }
        : null;
    if (driver.phase === "pending" && slug !== null) {
      if (!(yield* instruct(driver, slug, "hold").pipe(Effect.mapError(failure)))) return null;
    }
    if (shell.activeRunId !== null) return { ...driver, phase: "waiting" };
    if (!ours(facts.hold)) yield* registry.setHold(threadId, hold).pipe(Effect.mapError(failure));
    return { ...driver, phase: "held" };
  });

  const reconcile = Effect.fn("StopSwitch.reconcile")(
    function* (on: boolean | undefined, leaving = false) {
      const id = yield* registry.coordinatorThreadId;
      const profile = Option.getOrNull(yield* store.getSetting("coordinatorProfile"));
      if (id === null || profile === null) {
        paused.clear();
        reason = null;
        stopping = false;
        if (on !== undefined) return yield* notAvailable();
        return;
      }
      const at = yield* now;
      const day = yield* today;
      const spend = owner === id && latest?.day === day ? latest : null;
      const saved = (yield* store.getFacts(id)).find((entry) => entry.factKey === factKey);
      const prior: Saved = saved
        ? yield* decode(saved.value)
        : { warned: null, limited: null, drivers: null };
      const usd = Math.max(spend?.usd ?? 0, prior.limited?.day === day ? prior.limited.usd : 0);
      const limit = profile.dailyBudgetUsd;
      const limited = !leaving && profile.limitStops && usd >= limit ? { day, usd } : null;
      const off = !leaving && (on === undefined ? profile.switchedOffAt != null : !on);
      const next = off ? "off" : limited ? "limit" : null;
      const previous = reason;
      if (next !== null) {
        paused.add(id);
        reason = next;
        stopping = true;
      }
      let drivers = prior.drivers;
      if (next !== null && drivers === null) {
        const selected: Driver[] = [];
        const open = yield* store.listDispatchRuns({ state: "open" });
        for (const record of yield* registry.records) {
          if (
            record.link.overseerThreadId !== id ||
            !RUN_BY_COORDINATOR.has(record.link.reason) ||
            !(yield* registry.runsChat(record.threadId)) ||
            record.helper ||
            isRunFinished(record) ||
            (record.hold && Date.parse(record.hold.until) > Date.parse(at))
          )
            continue;
          const candidate = record.run.value;
          const run =
            open.find(({ view }) => view.threadId === record.threadId)?.view ??
            (candidate?.threadId === undefined ? candidate : null);
          selected.push({
            threadId: record.threadId,
            slug: run?.state === "open" ? (run.initiative ?? run.run) : null,
            key: "coordinator:" + (yield* randomUuidV4),
            phase: "pending",
          });
        }
        drivers = selected;
      }
      if (next !== null && drivers !== null) {
        for (const driver of drivers) paused.add(driver.threadId);
      }
      const warn =
        !leaving &&
        profile.limitStops &&
        !off &&
        !limited &&
        usd >= limit * 0.8 &&
        prior.warned !== day;
      const value = { drivers, limited, warned: warn ? day : prior.warned };
      const save = (data: Saved) =>
        store.putFact({
          threadId: id,
          factKey,
          value: data,
          source: "coordinator",
          observedAt: at,
          budgetSeconds: null,
        });
      // Persist the exact drivers and request ids before dispatch can receive a hold.
      const persist = Effect.gen(function* () {
        if (on !== undefined) {
          yield* store.putSetting(
            "coordinatorProfile",
            { ...profile, switchedOffAt: on ? null : (profile.switchedOffAt ?? at) },
            at,
          );
        }
        if (!sameSaved(prior, value)) yield* save(value);
      });
      if (warn) {
        yield* scheduler.enqueueByRule(
          {
            ruleId: "thread-spend",
            threadId: id,
            threadTitle: profile.name,
            fact: { kind: "spend", text: "You and your drivers have used 80% of today's limit." },
            source: "usage-pricing",
            observedAt: at,
            count: 1,
          },
          persist.pipe(Effect.mapError(storeFailed), Effect.as("now" as const)),
        );
      } else if (on !== undefined || !sameSaved(prior, value)) {
        yield* store.inTransaction(persist);
      }
      if (drivers !== null) {
        const remaining: Driver[] = [];
        for (const driver of drivers) {
          const result = yield* advance(driver, next === null).pipe(
            Effect.catch(() =>
              Effect.logWarning("Could not change a coordinator hold", {
                threadId: driver.threadId,
              }).pipe(Effect.as(driver)),
            ),
          );
          if (result) remaining.push(result);
          else paused.delete(driver.threadId);
        }
        const updated = next === null && remaining.length === 0 ? null : remaining;
        if (leaving && remaining.length > 0) return yield* failure();
        const shell = yield* projections.getThreadShell(id);
        if (next === null && !leaving && shell !== null) yield* resumeQueue(id);
        if (!sameDrivers(updated, drivers)) yield* save({ ...value, drivers: updated });
        stopping =
          next !== null &&
          (remaining.some((driver) => driver.phase !== "held") || shell?.activeRunId != null);
      } else stopping = false;
      reason = next;
      if (next === null) paused.delete(id);
      if (!leaving && previous !== next) yield* scheduler.replan;
    },
    Effect.mapError((error) => (error._tag === "ChiefError" ? error : failure())),
  );

  const service = StopSwitch.of({
    set: Effect.fn("StopSwitch.set")((on) => lifecycle.withPermit(lock.withPermit(reconcile(on)))),
    state: Effect.sync(() => (stopping ? "stopping" : (reason ?? "on"))),
    mayStart: Effect.sync(() =>
      reason === null
        ? { allowed: true }
        : {
            allowed: false,
            reason:
              reason === "off"
                ? "This coordinator is switched off."
                : "This coordinator reached today's limit.",
          },
    ),
  });
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const previous = { service: slot.current, holds: turnHolds.threadIds };
      slot.current = service;
      turnHolds.threadIds = paused;
      return previous;
    }),
    (previous) =>
      Effect.sync(() => {
        slot.current = previous.service;
        turnHolds.threadIds = previous.holds;
      }),
  );
  yield* lock.withPermit(reconcile(undefined)).pipe(Effect.ignore({ log: true }));
  yield* Effect.suspend(() =>
    reason !== null || paused.size > 0 ? lock.withPermit(reconcile(undefined)) : Effect.void,
  ).pipe(
    Effect.ignore({ log: true }),
    Effect.repeat(Schedule.spaced("5 seconds")),
    Effect.forkScoped(),
  );
  return StopControl.of({
    lifecycle,
    withDriversReleased: Effect.fn("StopControl.withDriversReleased")(
      function* <A>(change: Effect.Effect<A, CoordinatorError>) {
        yield* reconcile(undefined, true).pipe(
          Effect.mapError(
            (error) => new CoordinatorError({ reason: "store_failed", detail: error.detail }),
          ),
        );
        return yield* change;
      },
      Effect.onError(() => reconcile(undefined).pipe(Effect.ignore({ log: true }))),
      lock.withPermit,
    ),
    observe: Effect.fn("StopSwitch.observe")((id, spend) =>
      lock.withPermit(
        Effect.gen(function* () {
          if (id !== (yield* registry.coordinatorThreadId)) return;
          owner = id;
          latest = spend;
          yield* reconcile(undefined);
        }),
      ),
    ),
  });
});

export const controlLayer = Layer.effect(StopControl, make);
