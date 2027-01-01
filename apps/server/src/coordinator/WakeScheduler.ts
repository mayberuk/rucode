// oxlint-disable effecttsgo/node-builtin-import -- Ids are minted with node:crypto's synchronous randomUUID.
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  MessageId,
  type RunId,
  type IsoDateTime,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  coordinatorWakeMessageId,
  WakeId,
  type CacheWindow,
  type Fact,
  type WakeDigest,
  type WakeItem,
} from "@t3tools/contracts/coordinator";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { nextFlushAt } from "@t3tools/shared/coordinator";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { StopSwitch } from "../chief/services.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { resolveClaudeInstanceHome } from "../provider/Drivers/ClaudeHome.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CoordinatorFreshStart from "../mcp/toolkits/coordinator/freshStart.ts";
import { type Answered, answeredQuestions } from "./answeredQuestions.ts";
import { storeFailed } from "./CoordinatorGrant.ts";
import { CoordinatorRegistry } from "./CoordinatorRegistry.ts";
import { readCacheWindow } from "./readers/CacheWindowReader.ts";
import { mergeWakeItems, renderDigest, startsWake } from "./wakeDigest.ts";

export class WakeDeliveryError extends Schema.TaggedError<WakeDeliveryError>()(
  "WakeDeliveryError",
  { detail: Schema.String },
) {}

/** Puts one digest in front of the coordinator thread as a server-created message. */
export class WakeDelivery extends Context.Service<
  WakeDelivery,
  {
    readonly deliver: (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly text: string;
      readonly retryRejected?: boolean;
      /** Goes into the thread's running turn instead of waiting behind it. */
      readonly intoTurn?: boolean;
    }) => Effect.Effect<void, WakeDeliveryError>;
    /** The messages waiting for their turn in a thread, each with the run it waits as. */
    readonly queued: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyMap<MessageId, RunId>, WakeDeliveryError>;
    readonly withdraw: (threadId: ThreadId, runId: RunId) => Effect.Effect<void, WakeDeliveryError>;
  }
>()("t3/coordinator/WakeScheduler/WakeDelivery") {}

export const deliveryLayer = Layer.effect(
  WakeDelivery,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    return WakeDelivery.of({
      deliver: Effect.fn("WakeDelivery.deliver")(function* ({
        threadId,
        messageId,
        text,
        retryRejected,
        intoTurn,
      }) {
        const key = `coordinator-wake:${messageId}`;
        const message = {
          type: "message.dispatch",
          threadId,
          messageId,
          text,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
        } as const;
        // A chat due a fresh start must not work on the wake in its old session.
        if (intoTurn && !(yield* CoordinatorFreshStart.pending(threadId))) {
          const shell = yield* threads
            .getThreadShell(threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (shell?.activeRunId != null) {
            const steered = yield* Effect.result(
              threads.dispatch({
                ...message,
                commandId: CommandId.make(`${key}:steer`),
                dispatchMode: { type: "steer_active", targetRunId: shell.activeRunId },
              }),
            );
            // A turn that cannot take it leaves the wake to queue as usual.
            if (steered._tag === "Success") return;
          }
        }
        // Reuse every uncertain attempt across restarts. Only a rejected receipt permits a new id.
        for (let attempt = 0; ; attempt++) {
          const commandId = CommandId.make(attempt === 0 ? key : `${key}:retry:${attempt}`);
          const result = yield* Effect.result(
            threads.dispatch({
              ...message,
              commandId,
              dispatchMode: { type: "queue_after_active" },
            }),
          );
          if (result._tag === "Success") return;
          const error = result.failure;
          if (retryRejected && error._tag === "OrchestratorCommandPreviouslyRejectedError")
            continue;
          if (
            retryRejected &&
            error._tag === "OrchestratorCommandIdConflictError" &&
            (yield* threads.hasAcceptedReceipt(commandId))
          )
            return;
          return yield* new WakeDeliveryError({ detail: error.message });
        }
      }),
      queued: Effect.fn("WakeDelivery.queued")(
        function* (threadId) {
          const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
          return new Map(
            runs.filter((run) => run.status === "queued").map((run) => [run.userMessageId, run.id]),
          );
        },
        Effect.mapError((error) => new WakeDeliveryError({ detail: error.message })),
      ),
      withdraw: Effect.fn("WakeDelivery.withdraw")(
        function* (threadId, runId) {
          yield* threads.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(`coordinator-wake-withdraw:${runId}`),
            threadId,
            runId,
          });
        },
        Effect.mapError((error) => new WakeDeliveryError({ detail: error.message })),
      ),
    });
  }),
);

export class CacheWindowSource extends Context.Service<
  CacheWindowSource,
  { readonly read: (coordinatorThreadId: ThreadId) => Effect.Effect<Fact<CacheWindow>> }
>()("t3/coordinator/WakeScheduler/CacheWindowSource") {}

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CACHE_WINDOW_BUDGET_SECONDS = 6 * 60 * 60;

export const cacheWindowLayer = Layer.effect(
  CacheWindowSource,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

    const claudeHomeOf = Effect.fn("CacheWindowSource.claudeHomeOf")(
      function* (instanceId: ProviderInstanceId) {
        const current = yield* settings.getSettings;
        return yield* resolveClaudeInstanceHome(current.providerInstances[instanceId]).pipe(
          Effect.provide(services),
        );
      },
      Effect.orElseSucceed(() => null),
    );

    const sessionOf = Effect.fn("CacheWindowSource.sessionOf")(
      function* (threadId: ThreadId) {
        const shell = yield* projections.getThreadShell(threadId);
        if (shell === null || shell.activeProviderThreadId === null) return null;
        const { providerThreads } = yield* projections.getThreadRecords(threadId, [
          "providerThreads",
        ]);
        const providerThread = providerThreads.find(
          (candidate) => candidate.id === shell.activeProviderThreadId,
        );
        const sessionId = providerThread?.nativeThreadRef?.nativeId;
        return providerThread?.driver === CLAUDE_DRIVER && typeof sessionId === "string"
          ? { sessionId, instanceId: providerThread.providerInstanceId }
          : null;
      },
      Effect.orElseSucceed(() => null),
    );

    return CacheWindowSource.of({
      read: Effect.fn("CacheWindowSource.read")(function* (threadId) {
        const session = yield* sessionOf(threadId);
        const claudeHome = session === null ? null : yield* claudeHomeOf(session.instanceId);
        if (session !== null && claudeHome !== null) {
          const { sessionId } = session;
          return yield* readCacheWindow({ claudeHome, sessionId }).pipe(Effect.provide(services));
        }
        // A non-Claude coordinator has no session file; the short window costs at most an extra wake.
        const now = yield* nowIso;
        return {
          value: { windowSeconds: 300, lastModelCallAt: null, lapsesAt: null },
          source: "assumed",
          observedAt: now,
          budgetSeconds: CACHE_WINDOW_BUDGET_SECONDS,
        } satisfies Fact<CacheWindow>;
      }),
    });
  }),
);

/**
 * What the person did to a thread, in epoch ms: when they last wrote to it themselves (wakes and
 * agent messages do not count), and until when they snoozed it.
 */
export const PersonActivity = Context.Reference<{
  readonly lastMessageAt: (threadId: ThreadId) => Effect.Effect<number | null>;
  readonly snoozedUntil: (threadId: ThreadId) => Effect.Effect<number | null>;
}>("t3/coordinator/WakeScheduler/PersonActivity", {
  defaultValue: () => ({
    lastMessageAt: () => Effect.succeed(null),
    snoozedUntil: () => Effect.succeed(null),
  }),
});

export const personActivityLayer = Layer.effect(
  PersonActivity,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    return {
      lastMessageAt: Effect.fn("PersonActivity.lastMessageAt")(
        function* (threadId: ThreadId) {
          const at = (yield* projections.getThreadShell(threadId))?.latestUserAuthoredMessageAt;
          return at == null ? null : DateTime.toEpochMillis(at);
        },
        Effect.orElseSucceed(() => null),
      ),
      snoozedUntil: Effect.fn("PersonActivity.snoozedUntil")(
        function* (threadId: ThreadId) {
          const until = (yield* projections.getThreadShell(threadId))?.snoozedUntil;
          return until == null ? null : DateTime.toEpochMillis(until);
        },
        Effect.orElseSucceed(() => null),
      ),
    };
  }),
);

export class WakeScheduler extends Context.Service<
  WakeScheduler,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Adds one fire to the pending batch; an urgent fire flushes it after `URGENT_GROUPING`. */
    readonly enqueue: (item: WakeItem, urgent: boolean) => Effect.Effect<void, CoordinatorError>;
    readonly enqueueByRule: (
      item: WakeItem,
      recordFire: Effect.Effect<"batch" | "now" | "queued", CoordinatorError>,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly replan: Effect.Effect<void>;
    /**
     * Drops the wakes that only repeat what the coordinator has answered, waiting ones included.
     * Returns whether a question written at a given time is answered.
     */
    readonly closeQuestions: (
      answered: Answered,
    ) => Effect.Effect<(written: number) => boolean, CoordinatorError>;
    /** Forgets the pending batch, once a delivery already under way has ended. */
    readonly dropPending: Effect.Effect<void, CoordinatorError>;
    readonly pending: Effect.Effect<ReadonlyArray<WakeItem>>;
    readonly nextBatchAt: Effect.Effect<IsoDateTime | null>;
    /** The window last read for planning, null until a batch was planned. */
    readonly cacheWindow: Effect.Effect<Fact<CacheWindow> | null>;
    readonly lastWake: Effect.Effect<WakeDigest | null>;
    /** Delivered wakes, newest first. */
    readonly listWakes: (
      limit: number,
    ) => Effect.Effect<ReadonlyArray<WakeDigest>, CoordinatorError>;
  }
>()("t3/coordinator/WakeScheduler") {}

/** A chat that stands still with nothing to wake it; its alert goes into a running turn. */
export const STOPPED_FACT = "stopped";
/** The alerts that only say a chat stands still, which a snooze on that chat silences. */
export const IDLE_FACTS: ReadonlySet<string> = new Set([
  STOPPED_FACT,
  "idle",
  "standstill",
  "nobody",
]);
/** How far back a question the coordinator was shown is looked for. */
const RECENT_WAKES = 50;
/** The batch survives a restart in one record under this id. */
const PENDING_ID = WakeId.make("wake_pending");
/** Each wake is a paid model turn, so urgent fires that arrive together share one. */
const URGENT_GROUPING = Duration.seconds(15);
/** Without it a failing delivery with an urgent item or a lapsed cache would retry in a hot loop. */
const RETRY_AFTER_FAILURE = Duration.seconds(30);
/** How often a batch held for want of a coordinator thread looks for one. */
const NO_COORDINATOR_RECHECK = Duration.seconds(60);
const ASSUMED_WINDOW: CacheWindow = { windowSeconds: 300, lastModelCallAt: null, lapsesAt: null };
/** Items queued after the person's message wait until the coordinator chat has been quiet this long. */
const PERSON_QUIET = Duration.minutes(5);

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const isoOf = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const make = Effect.gen(function* () {
  const store = yield* CoordinatorStore.CoordinatorStore;
  const registry = yield* CoordinatorRegistry;
  const delivery = yield* WakeDelivery;
  const windows = yield* CacheWindowSource;
  const activity = yield* PersonActivity;
  const stopSwitch = yield* Effect.serviceOption(StopSwitch);
  const mayWake = Option.isSome(stopSwitch)
    ? stopSwitch.value.mayStart.pipe(
        Effect.map((decision) => decision.allowed),
        Effect.orElseSucceed(() => false),
      )
    : Effect.succeed(true);
  const lock = yield* Semaphore.make(1);
  const signal = yield* Queue.sliding<void>(1);

  const listWakes = (limit: number) =>
    store.listRecords({ kind: "wake", status: "delivered", limit }).pipe(
      Effect.map((records) => records.map((record) => record.body)),
      Effect.mapError(storeFailed),
    );

  const saved = yield* store.getRecord("wake", PENDING_ID).pipe(Effect.mapError(storeFailed));
  const restored = Option.filter(saved, (record) => record.status === "pending");
  let pending: ReadonlyArray<WakeItem> = Option.match(restored, {
    onNone: () => [],
    onSome: (record) => record.body.items,
  });
  let pendingSince: IsoDateTime | null = Option.match(restored, {
    onNone: () => null,
    onSome: (record) => record.body.since,
  });
  let urgent = Option.match(restored, {
    onNone: () => false,
    onSome: (record) => record.body.reason === "urgent",
  });
  /** Not stored: a restored urgent batch has waited through a restart and goes out at once. */
  let urgentAt: number | null = null;
  let retryAt: number | null = null;
  /** The earliest time planned for what waits. A turn that renews the cache must not move it later. */
  let promisedAt: number | null = null;
  let nextAt: number | null = null;
  let window: Fact<CacheWindow> | null = null;
  let lastWake: WakeDigest | null = (yield* listWakes(1))[0] ?? null;

  const persistPending = Effect.fn("WakeScheduler.persistPending")(function* (
    items: ReadonlyArray<WakeItem>,
    from: IsoDateTime | null,
    immediate: boolean,
  ) {
    const now = yield* nowIso;
    const since = from ?? now;
    yield* store.putRecord({
      kind: "wake",
      id: PENDING_ID,
      status: items.length === 0 ? "empty" : "pending",
      threadId: null,
      createdAt: since,
      updatedAt: now,
      body: {
        id: PENDING_ID,
        createdAt: since,
        since,
        reason: immediate ? "urgent" : "cache-window",
        items,
        text: "",
        messageId: null,
      },
    });
  });

  const plan = Effect.gen(function* () {
    nextAt = null;
    if (!pending.some(startsWake) || !(yield* mayWake)) return;
    const coordinator = yield* registry.coordinatorThreadId;
    if (coordinator === null) return;
    window = yield* windows.read(coordinator);
    const at = nextFlushAt({
      pending: pending.length,
      urgent,
      window: window.value ?? ASSUMED_WINDOW,
      now: yield* DateTime.nowAsDate,
    });
    if (at === null) return;
    let plannedAt = at.getTime();
    if (!urgent) {
      plannedAt = Math.min(plannedAt, promisedAt ?? Infinity);
      // Snoozed messages can ride along with another wake, but cannot trigger one themselves.
      if (pending.filter(startsWake).every((item) => item.ruleId === "agent-message")) {
        const rule = Option.getOrNull(
          yield* store
            .getRecord("rule-state", "agent-message")
            .pipe(Effect.orElseSucceed(Option.none)),
        );
        if (rule?.body.snoozedUntil != null)
          plannedAt = Math.max(plannedAt, Date.parse(rule.body.snoozedUntil));
      }
      promisedAt = plannedAt;
    }
    const spokeAt = yield* activity.lastMessageAt(coordinator);
    // A message from the person takes along what was queued before it, or asking after an item would delay it.
    if (spokeAt !== null && pendingSince !== null && Date.parse(pendingSince) <= spokeAt) {
      nextAt = Math.max(yield* Clock.currentTimeMillis, retryAt ?? 0);
      return;
    }
    nextAt = Math.max(plannedAt, urgentAt ?? 0, retryAt ?? 0);
    if (spokeAt !== null) nextAt = Math.max(nextAt, spokeAt + Duration.toMillis(PERSON_QUIET));
  });

  /** The items without the idle alerts whose chat is snoozed at that time. */
  const unsnoozed = (items: ReadonlyArray<WakeItem>, nowMs: number) =>
    Effect.filter(items, (item) =>
      IDLE_FACTS.has(item.fact.kind) && item.threadId !== null
        ? Effect.map(activity.snoozedUntil(item.threadId), (until) => (until ?? 0) <= nowMs)
        : Effect.succeed(true),
    );

  /** A dropped alert told nobody, so it may be said again once the snooze ends. */
  const forget = (items: ReadonlyArray<WakeItem>) =>
    Effect.forEach(
      items.flatMap((item) => item.fireIds ?? []),
      (id) =>
        store.getRecord("rule-fire", id).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (record) => store.putRecord({ ...record, status: "snoozed" }),
            }),
          ),
        ),
      { discard: true },
    );

  const flush = Effect.gen(function* () {
    const coordinator = yield* registry.coordinatorThreadId;
    if (coordinator === null || pending.length === 0 || !(yield* mayWake)) return;
    const startedMs = yield* Clock.currentTimeMillis;
    const wanted = yield* unsnoozed(pending, startedMs);
    if (wanted.length < pending.length) {
      const wakes = wanted.some(startsWake);
      const since = wakes ? pendingSince : (wanted[0]?.observedAt ?? null);
      // Saved together, or a restart could send the dropped alert and its rule fire it again.
      yield* store
        .inTransaction(
          forget(pending.filter((item) => !wanted.includes(item))).pipe(
            Effect.andThen(persistPending(wanted, since, wakes && urgent)),
          ),
        )
        .pipe(Effect.mapError(storeFailed));
      pending = wanted;
      // What only rides along goes on waiting for something that starts a wake.
      if (!wakes) {
        pendingSince = since;
        urgent = false;
        urgentAt = null;
        promisedAt = null;
        return;
      }
    }
    const createdAt = isoOf(startedMs);
    const id = WakeId.make(`wake_${NodeCrypto.randomUUID()}`);
    const reason = urgent ? "urgent" : "cache-window";
    const since = pendingSince ?? createdAt;
    const { text, delivered: items, remaining } = renderDigest(pending, since, reason);
    const messageId = MessageId.make(coordinatorWakeMessageId(id));
    const intoTurn = items.some((item) => item.fact.kind === STOPPED_FACT);
    const outgoing = { threadId: coordinator, messageId, text, ...(intoTurn ? { intoTurn } : {}) };
    const delivered = yield* delivery.deliver(outgoing).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("coordinator wake delivery failed", { wakeId: id, cause }).pipe(
              Effect.as(false),
            ),
      ),
    );
    if (!delivered) {
      retryAt = startedMs + Duration.toMillis(RETRY_AFTER_FAILURE);
      return;
    }
    const digest: WakeDigest = { id, createdAt, since, reason, items, text, messageId };
    lastWake = digest;
    pending = remaining;
    const rulesWait = remaining.some((item) => item.message === undefined);
    pendingSince = rulesWait ? since : (remaining[0]?.observedAt ?? null);
    urgent = urgent && remaining.some((item) => item.message === undefined && startsWake(item));
    urgentAt = null;
    retryAt = null;
    if (!pending.some(startsWake)) promisedAt = null;
    // The message is out, so a failed write must not put the batch back and send it twice.
    yield* store
      .inTransaction(
        store
          .putRecord({
            kind: "wake",
            id,
            status: "delivered",
            threadId: coordinator,
            createdAt,
            updatedAt: createdAt,
            body: digest,
          })
          .pipe(Effect.andThen(persistPending(pending, pendingSince, urgent))),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("recording a coordinator wake failed", { error }),
        ),
      );
  });

  const step = Effect.gen(function* () {
    const wait = yield* lock.withPermit(
      Effect.gen(function* () {
        yield* plan;
        if (nextAt !== null && nextAt <= (yield* Clock.currentTimeMillis)) {
          yield* flush;
          yield* plan;
        }
        if (nextAt !== null) {
          return Duration.millis(Math.max(0, nextAt - (yield* Clock.currentTimeMillis)));
        }
        return pending.some(startsWake) ? NO_COORDINATOR_RECHECK : null;
      }),
    );
    yield* wait === null
      ? Queue.take(signal)
      : Queue.take(signal).pipe(
          Effect.timeoutOrElse({ duration: wait, orElse: () => Effect.void }),
        );
  });

  const loop = step.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("coordinator wake scheduling failed", { cause }).pipe(
            Effect.andThen(Effect.sleep(RETRY_AFTER_FAILURE)),
          ),
    ),
    Effect.forever,
  );

  const enqueueByRule = Effect.fn("WakeScheduler.enqueueByRule")(function* (
    item: WakeItem,
    recordFire: Parameters<WakeScheduler["Service"]["enqueueByRule"]>[1],
  ) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const next = yield* store
          .inTransaction(
            Effect.gen(function* () {
              const outcome = yield* recordFire;
              if (outcome === "queued") return outcome;
              const items = mergeWakeItems([...pending, item]);
              // What only rides along must not make a new item look older than the person's message.
              const joins = pending.some(startsWake) || !startsWake(item);
              const since = (joins ? pendingSince : null) ?? (yield* nowIso);
              const immediate = urgent || outcome === "now";
              yield* persistPending(items, since, immediate);
              return { items, since, immediate, isUrgent: outcome === "now" };
            }),
          )
          .pipe(
            Effect.mapError((error) =>
              error._tag === "CoordinatorError" ? error : storeFailed(error),
            ),
          );
        if (next === "queued") return;
        pending = next.items;
        pendingSince = next.since;
        urgent = next.immediate;
        if (next.isUrgent) {
          const now = yield* Clock.currentTimeMillis;
          // Only a new group sets the time, or a steady stream of urgent fires would never go out.
          if (urgentAt === null || urgentAt <= now)
            urgentAt = now + Duration.toMillis(URGENT_GROUPING);
          retryAt = null;
        }
        yield* Queue.offer(signal, undefined);
        yield* plan;
      }).pipe(Effect.uninterruptible),
    );
  });

  const closeQuestions = Effect.fn("WakeScheduler.closeQuestions")(function* (answered: Answered) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const coordinator = yield* registry.coordinatorThreadId;
        const queued =
          coordinator === null
            ? new Map<MessageId, RunId>()
            : yield* delivery
                .queued(coordinator)
                .pipe(Effect.orElseSucceed(() => new Map<MessageId, RunId>()));
        const wakes = yield* store
          .listRecords({ kind: "wake", status: "delivered", limit: RECENT_WAKES })
          .pipe(Effect.mapError(storeFailed));
        const shown = wakes
          .filter(
            ({ body }) => body.messageId !== null && !queued.has(MessageId.make(body.messageId)),
          )
          .flatMap(({ body }) => body.items);
        const { closes, endsNeed } = answeredQuestions(answered, shown);

        const kept = pending.filter((item) => !closes(item));
        if (kept.length !== pending.length) {
          yield* Effect.logInfo("Dropped answered coordinator wake items", {
            count: pending.length - kept.length,
          });
          const stillUrgent = urgent && kept.some(startsWake);
          yield* persistPending(kept, pendingSince, stillUrgent).pipe(Effect.mapError(storeFailed));
          pending = kept;
          urgent = stillUrgent;
          if (kept.length === 0) pendingSince = null;
          if (!kept.some(startsWake)) {
            urgentAt = null;
            promisedAt = null;
          }
          yield* Queue.offer(signal, undefined);
        }

        for (const record of wakes) {
          const runId =
            record.body.messageId === null
              ? undefined
              : queued.get(MessageId.make(record.body.messageId));
          if (coordinator === null || runId === undefined) continue;
          if (!record.body.items.every(closes)) continue;
          // A turn that has started meanwhile cannot be withdrawn, and then it only repeats.
          const withdrawn = yield* delivery.withdraw(coordinator, runId).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("Could not withdraw an answered coordinator wake", { error }).pipe(
                Effect.as(false),
              ),
            ),
          );
          if (withdrawn) {
            yield* store
              .putRecord({ ...record, status: "withdrawn" })
              .pipe(Effect.mapError(storeFailed));
          }
        }
        return endsNeed;
      }).pipe(Effect.uninterruptible),
    );
  });

  const dropPending = lock.withPermit(
    Effect.gen(function* () {
      yield* persistPending([], null, false).pipe(Effect.mapError(storeFailed));
      pending = [];
      pendingSince = null;
      urgent = false;
      urgentAt = null;
      retryAt = null;
      promisedAt = null;
      nextAt = null;
    }).pipe(Effect.uninterruptible),
  );

  return WakeScheduler.of({
    start: Effect.fn("WakeScheduler.start")(function* () {
      yield* Effect.forkScoped(loop, { startImmediately: true });
    }),
    enqueue: Effect.fn("WakeScheduler.enqueue")((item, isUrgent) =>
      enqueueByRule(item, Effect.succeed(isUrgent ? "now" : "batch")),
    ),
    enqueueByRule,
    closeQuestions,
    replan: Queue.offer(signal, undefined).pipe(Effect.asVoid),
    dropPending,
    pending: Effect.flatMap(Clock.currentTimeMillis, (nowMs) => unsnoozed(pending, nowMs)),
    nextBatchAt: Effect.sync(() => (nextAt === null ? null : isoOf(nextAt))),
    cacheWindow: Effect.sync(() => window),
    lastWake: Effect.sync(() => lastWake),
    listWakes,
  });
});

export const layer = Layer.effect(WakeScheduler, make);
