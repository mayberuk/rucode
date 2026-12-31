import type { AccountKey } from "@t3tools/contracts/accounts";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorSnapshot } from "@t3tools/contracts/coordinator";
import type { UsageAccountReading } from "@t3tools/contracts/usageLedger";
import { blockingWindows, resetPeriod } from "@t3tools/shared/usageInsights";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as AccountRegistry from "../accounts/AccountRegistry.ts";
import * as Coordinator from "../coordinator/CoordinatorService.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { ANSWER_MS } from "../questions/chiefQuestions.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Usage from "../usage/ledger/UsageInsights.ts";
import { hiddenIds } from "./ChiefCards.ts";
import { linkedCoordinatorSnapshots } from "./ChiefService.ts";
import { ChiefCards, ChiefService } from "./services.ts";
import { workKey } from "./WorkState.ts";

const MINUTE = 60_000;
const MIN_FORECAST_USED_PERCENT = 25;
const MIN_FORECAST_GAP_SHARE = 0.05;
const MIN_FORECAST_GAP_WITHOUT_DURATION = 15 * MINUTE;
const QUESTION_WAIT = 15 * MINUTE;
const SOURCE_REFRESH = "30 seconds";
/** Half of what one message to a provider may hold; what does not fit goes in the next list. */
const LIST_MAX_CHARS = 60_000;

interface WatchItem {
  readonly key: string;
  readonly text: string;
  readonly dueAt: number;
  readonly expiresAt?: number;
  /** The coordinator's call behind it, as `workKey` writes it. */
  readonly call?: string;
  readonly question?: SavedQuestion;
}

type SavedQuestion = CoordinatorStore.CoordinatorRecord<"question-source">;

interface Observation {
  readonly scope: string;
  readonly items: ReadonlyArray<WatchItem>;
  readonly unknown?: ReadonlyArray<string>;
}

const sameObservations = (left: ReadonlyArray<Observation>, right: ReadonlyArray<Observation>) =>
  JSON.stringify(left) === JSON.stringify(right);

interface Place {
  readonly id: EnvironmentId;
  readonly label: string;
  readonly workspaceNames?: Readonly<Record<string, string>>;
}

const itemKey = (place: Place, kind: string, workspaceId: string | null, subjectId: string) =>
  JSON.stringify([kind, place.id, workspaceId, subjectId]);

const watchItem = (
  place: Place,
  kind: string,
  workspaceId: string | null,
  subjectId: string,
  text: string,
  dueAt = 0,
): WatchItem => {
  const name = workspaceId === null ? undefined : place.workspaceNames?.[workspaceId];
  const workspace = name === undefined ? place.label : `${name} (${place.label})`;
  return {
    key: itemKey(place, kind, workspaceId, subjectId),
    text: `${workspace}: ${text}`,
    dueAt,
  };
};

const coordinatorObservations = (
  environment: Place,
  snapshot: CoordinatorSnapshot | null,
): ReadonlyArray<Observation> => {
  const place = {
    ...environment,
    ...(snapshot?.workspaceNames && { workspaceNames: snapshot.workspaceNames }),
  };
  const scope = (name: string) => JSON.stringify([name, place.id]);
  if (snapshot?.coordinatorThreadId === null && snapshot.budgetWatch === undefined) return [];
  if (snapshot === null || snapshot.coordinatorThreadId === null) {
    return ["drivers", "checks", "coordinator-question"].map((name) => ({
      scope: scope(name),
      items: [],
    }));
  }
  const projects = new Map(
    snapshot.threads.map(({ threadId, projectId }) => [threadId, projectId]),
  );
  const questions = snapshot.calls.open
    .filter((call) => call.status === "waits-for-you")
    .map((call) => {
      const projectId = call.threadId === null ? null : (projects.get(call.threadId) ?? null);
      return {
        ...watchItem(
          place,
          "coordinator-question",
          projectId,
          call.id,
          `Unanswered coordinator question: ${call.question}`,
          Date.parse(call.createdAt) + QUESTION_WAIT,
        ),
        call: workKey({ kind: "coordinator-call", environmentId: place.id, id: call.id }),
      };
    });
  const observations: Observation[] = [{ scope: scope("coordinator-question"), items: questions }];
  for (const name of ["drivers", "checks"] as const) {
    const active = snapshot.budgetWatch?.[name];
    if (active == null) continue;
    observations.push({
      scope: scope(name),
      items: active.map(({ kind, projectId, subjectId, title, detail }) =>
        watchItem(place, kind, projectId, subjectId, `${title}: ${detail}`),
      ),
    });
  }
  return observations;
};

const usageObservation = (
  place: Place,
  accounts: ReadonlyArray<UsageAccountReading>,
  names: ReadonlyMap<AccountKey, string | null>,
): Observation => {
  const items: WatchItem[] = [];
  const unknown: string[] = [];
  for (const account of accounts) {
    for (const window of blockingWindows(account.windows)) {
      const reset = window.resetsAt?.epochMilliseconds;
      const exhausted = window.usedPercent >= 100;
      const subjectId = JSON.stringify([
        account.accountKey,
        window.windowId,
        resetPeriod(window.resetsAt),
      ]);
      if (!exhausted) {
        if (reset === undefined) continue;
        if (window.stale || window.runsOutAt === null) {
          unknown.push(itemKey(place, "usage", null, subjectId));
          continue;
        }
        const minGap =
          window.windowDurationMins === null
            ? MIN_FORECAST_GAP_WITHOUT_DURATION
            : window.windowDurationMins * MINUTE * MIN_FORECAST_GAP_SHARE;
        if (
          window.usedPercent < MIN_FORECAST_USED_PERCENT ||
          reset - window.runsOutAt.epochMilliseconds < minGap
        )
          continue;
      }
      const name = names.get(account.accountKey);
      const detail = exhausted ? "has run out" : "will run out before it resets";
      items.push({
        ...watchItem(
          place,
          "usage",
          null,
          subjectId,
          `${name ? `${name}, ` : ""}${window.label}: ${detail}`,
        ),
        ...(reset === undefined ? {} : { expiresAt: reset }),
      });
    }
  }
  return { scope: "usage", items, unknown };
};

const run = Effect.gen(function* () {
  const chief = yield* ChiefService;
  const cards = yield* ChiefCards;
  const store = yield* CoordinatorStore.CoordinatorStore;
  const coordinator = yield* Coordinator.CoordinatorService;
  const threads = yield* Threads.ThreadManagementService;
  const usage = yield* Usage.UsageInsights;
  const accounts = yield* AccountRegistry.AccountRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* Environment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;
  const signal = yield* Queue.sliding<void>(1);
  const wake = Queue.offer(signal, undefined);
  const { environmentId, label } = yield* environment.getDescriptor;
  const here = { id: environmentId, label };
  let local: ReadonlyArray<Observation> = [];
  let linked: ReadonlyArray<Observation> = [];
  let allowance: ReadonlyArray<Observation> = [];
  let chiefThreadId: ThreadId | null = null;
  let batchAt: number | null = null;
  let retryAt = 0;
  let saved = Option.getOrElse(yield* store.getSetting("chiefWatch"), () => ({
    said: {},
    pending: null,
  }));

  const persist = Effect.fn("ChiefWatch.persist")(function* (next: typeof saved, at: number) {
    yield* store.putSetting("chiefWatch", next, DateTime.formatIso(DateTime.makeUnsafe(at)));
    saved = next;
  });

  const observations = Effect.fn("ChiefWatch.observations")(function* () {
    const reminders = yield* store.listRecords({ kind: "chief-coming-up", limit: -1 });
    const openCards = yield* cards.open;
    const { sidebarProfiles } = yield* settings.getSettings;
    const home = {
      ...here,
      workspaceNames: Object.fromEntries(sidebarProfiles.map(({ id, name }) => [id, name])),
    };
    const saved = yield* store.listRecords({
      kind: "question-source",
      oldestFirst: true,
      limit: -1,
    });
    const now = yield* Clock.currentTimeMillis;
    const expiresAt = ({ updatedAt }: SavedQuestion) => Date.parse(updatedAt) + ANSWER_MS;
    const waiting = saved.filter((row) => row.status === "waiting" && expiresAt(row) > now);
    // A record with no status predates the list and does not show that Chief ever got it.
    const heard = new Set(
      [...waiting, ...saved.filter((row) => row.status === "told")].map(({ id }) => id),
    );
    return [
      ...[...local, ...linked].map((observed) => ({
        ...observed,
        items: observed.items.filter(({ call }) => call === undefined || !heard.has(call)),
      })),
      ...allowance,
      {
        scope: "questions",
        items: waiting.flatMap((row): WatchItem[] => {
          const { question } = row.body;
          if (question === undefined) return [];
          return [
            {
              key: itemKey(home, "question", null, row.id),
              text: `Question from ${question.from}: ${question.text.replace(/\s+/g, " ").trim()}`,
              dueAt: 0,
              expiresAt: expiresAt(row),
              question: row,
            },
          ];
        }),
      },
      {
        scope: "reminders",
        items: reminders.flatMap(({ body: reminder }) =>
          reminder.kind === "reminder"
            ? [
                watchItem(
                  home,
                  "reminder",
                  reminder.workspaceId,
                  reminder.id,
                  `Reminder due: ${reminder.title}`,
                  Date.parse(reminder.at),
                ),
              ]
            : [],
        ),
      },
      {
        scope: "confirmations",
        items: openCards.flatMap((card) =>
          card.status === "open" && (card.kind === "confirm" || card.draft !== null)
            ? [
                watchItem(
                  home,
                  "confirmation",
                  card.workspaceId,
                  card.id,
                  `Card needs confirming: ${card.short}`,
                ),
              ]
            : [],
        ),
      },
    ] satisfies ReadonlyArray<Observation>;
  });

  const ready = Effect.fn("ChiefWatch.ready")(function* (threadId: ThreadId) {
    const current = yield* chief.current;
    if (!current?.on || current.threadId !== threadId) return false;
    const thread = yield* threads.getThreadShell(threadId);
    return thread !== null && thread.activeRunId === null && thread.activityRunStatus == null;
  });

  const deliver = Effect.fn("ChiefWatch.deliver")(function* (
    pending: NonNullable<typeof saved.pending>,
    now: number,
  ) {
    const sent = yield* chief.tell(pending.text, pending.id).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Chief could not receive a watch message.", {
          reason: error.reason,
        }).pipe(Effect.as(false)),
      ),
    );
    if (sent) yield* persist({ ...saved, pending: null }, now);
    retryAt = sent ? 0 : now + MINUTE;
  });

  const step = Effect.fn("ChiefWatch.step")(function* () {
    const current = yield* chief.current;
    if (current === null) {
      batchAt = null;
      return null;
    }
    const readings: ReadonlyArray<Observation> = yield* observations();
    const now = yield* Clock.currentTimeMillis;
    const byScope = new Map(readings.map((reading) => [reading.scope, reading]));
    const active = new Map<string, WatchItem & { readonly scope: string }>();
    let nextDue = Infinity;
    for (const { scope, items } of readings) {
      for (const item of items) {
        if (item.expiresAt !== undefined) {
          if (item.expiresAt <= now) continue;
          nextDue = Math.min(nextDue, item.expiresAt);
        }
        if (item.dueAt > now) nextDue = Math.min(nextDue, item.dueAt);
        else active.set(item.key, { ...item, scope });
      }
    }
    const said = Object.entries(saved.said);
    const cleared = said.filter(
      ([key, scope]) =>
        !active.has(key) && byScope.has(scope) && !byScope.get(scope)?.unknown?.includes(key),
    );
    if (cleared.length > 0) {
      const kept = { ...saved.said };
      for (const [key] of cleared) delete kept[key];
      yield* persist({ ...saved, said: kept }, now);
    }

    if (!current.on) {
      batchAt = null;
      return nextDue;
    }

    const unsaid = [...active].filter(([key]) => !Object.hasOwn(saved.said, key));
    batchAt = unsaid.length === 0 ? null : (batchAt ?? now + MINUTE);

    if (saved.pending !== null) {
      if (retryAt > now) return Math.min(nextDue, retryAt);
      if (!(yield* ready(current.threadId))) return nextDue;
      yield* deliver(saved.pending, now);
      if (saved.pending !== null) return Math.min(nextDue, retryAt);
    }

    if (batchAt === null) return nextDue;
    if (batchAt > now) return Math.min(nextDue, batchAt);
    if (!(yield* ready(current.threadId))) return nextDue;

    let size = 0;
    const listed = unsaid.filter(([, { text, question }]) => {
      size += text.length + JSON.stringify(question?.body.question ?? "").length;
      return size <= LIST_MAX_CHARS;
    });
    const questions = listed.flatMap(([, { question }]) => question ?? []);
    const reminder = listed.some(([, item]) => item.scope === "reminders");
    const pending = {
      id: `watch:${reminder ? "reminder:" : ""}${yield* random.uuidV4()}`,
      text:
        ["These need your attention:", ...listed.map(([, item]) => `- ${item.text}`)].join("\n") +
        (questions.length === 0
          ? ""
          : hiddenIds(
              questions.map(({ body }, index) => [
                `chief-question-${index + 1}`,
                JSON.stringify(body.question),
              ]),
            )),
    };
    // Together, so a restart in between neither loses a question nor lists it twice.
    yield* store.inTransaction(
      Effect.gen(function* () {
        for (const question of questions)
          yield* store.putRecord({ ...question, status: "told", threadId: current.threadId });
        yield* persist(
          {
            said: {
              ...saved.said,
              ...Object.fromEntries(listed.map(([key, item]) => [key, item.scope])),
            },
            pending,
          },
          now,
        );
      }),
    );
    batchAt = listed.length < unsaid.length ? now + MINUTE : null;
    yield* deliver(pending, now);
    return Math.min(nextDue, batchAt ?? Infinity, retryAt || Infinity);
  });

  const chiefState = chief.snapshot.pipe(
    Stream.map(({ chiefThreadId, profile }) => [chiefThreadId, profile?.on ?? false] as const),
    Stream.changesWith(
      ([leftId, leftOn], [rightId, rightOn]) => leftId === rightId && leftOn === rightOn,
    ),
    Stream.retry(Schedule.spaced(SOURCE_REFRESH)),
  );
  yield* chiefState.pipe(
    Stream.tap(([id]) =>
      Effect.sync(() => {
        if (chiefThreadId !== id) local = [];
        chiefThreadId = id;
      }).pipe(Effect.andThen(wake)),
    ),
    Stream.map(([id]) => id),
    Stream.changes,
    Stream.switchMap((id) =>
      id === null
        ? Stream.empty
        : coordinator.snapshotChanges.pipe(
            Stream.map((snapshot) => coordinatorObservations(here, snapshot)),
            Stream.changesWith(sameObservations),
            Stream.tap((observed) =>
              Effect.sync(() => {
                local = observed;
              }).pipe(Effect.andThen(wake)),
            ),
          ),
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );

  const recordChanges = yield* store.subscribeRecordChanges;
  yield* Stream.mergeAll(
    [
      recordChanges.pipe(
        Stream.filter((kind) => kind === "chief-coming-up" || kind === "question-source"),
        Stream.map(() => undefined),
      ),
      cards.changes.pipe(Stream.map(() => undefined)),
      threads.streamReactorEvents("lifecycle").pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.threadId === chiefThreadId &&
            Threads.isTerminalRunStatus(event.payload.status),
        ),
        Stream.map(() => undefined),
        Stream.retry(Schedule.spaced(SOURCE_REFRESH)),
      ),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Stream.runForEach(() => wake),
    Effect.forkScoped,
  );

  // Linked coordinators and usage forecasts expose reads, so only their inputs are sampled.
  yield* Effect.gen(function* () {
    const peers = chiefThreadId === null ? [] : yield* linkedCoordinatorSnapshots;
    const observed = peers.flatMap((peer) =>
      coordinatorObservations(
        { id: peer.environmentId, label: peer.environmentLabel },
        peer.threadId === null ? null : (peer.snapshot ?? null),
      ),
    );
    if (sameObservations(linked, observed)) return;
    linked = observed;
    yield* wake;
  }).pipe(Effect.repeat(Schedule.spaced(SOURCE_REFRESH)), Effect.forkScoped);

  yield* Effect.gen(function* () {
    if (chiefThreadId === null) return;
    const reading = yield* usage.read({ _tag: "accounts" }).pipe(Effect.option);
    const registry = yield* Stream.runHead(accounts.subscribe());
    const names = new Map(
      Option.isSome(registry) ? registry.value.accounts.map(({ key, label }) => [key, label]) : [],
    );
    const observed =
      Option.isSome(reading) &&
      reading.value.status.state !== "unavailable" &&
      reading.value.body._tag === "accounts"
        ? [usageObservation(here, reading.value.body.result, names)]
        : [];
    if (sameObservations(allowance, observed)) return;
    allowance = observed;
    yield* wake;
  }).pipe(Effect.repeat(Schedule.spaced(SOURCE_REFRESH)), Effect.forkScoped);

  return yield* Effect.forever(
    Effect.gen(function* () {
      const next = yield* step().pipe(
        Effect.catch((error) =>
          Effect.logWarning("Chief's watch could not check its conditions.", { error }).pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.map((now) => now + MINUTE),
          ),
        ),
      );
      if (next === null || !Number.isFinite(next)) yield* Queue.take(signal);
      else
        yield* Queue.take(signal).pipe(
          Effect.timeoutOrElse({
            duration: Math.max(0, next - (yield* Clock.currentTimeMillis)),
            orElse: () => Effect.void,
          }),
        );
    }),
  );
});

export const layer = Layer.effectDiscard(
  forkParked(
    Effect.scoped(run).pipe(
      Effect.catch((error) => Effect.logWarning("Chief's watch could not start.", { error })),
    ),
  ),
);
