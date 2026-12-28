import {
  ChiefError,
  MessageId,
  PlanEstimate,
  type PlanCheckState,
  type PlanStartInput,
  type ThreadId,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { PLAN_CHECK_TIMEOUT } from "@t3tools/provider-core/server/textGenerationOperations";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { DriverBudgets, notAvailable } from "../chief/services.ts";
import { listLaunches, readLaunch } from "../coordinator/launchRecord.ts";
import * as WakeScheduler from "../coordinator/WakeScheduler.ts";
import * as Dispatch from "../dispatchInstruction/DispatchInstructions.ts";
import * as Projects from "../orchestration-v2/ProjectStore.ts";
import * as Projections from "../orchestration-v2/ProjectionStore.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as Commands from "../pluginCards/core/threadCommands.ts";
import { readLedgerActivity } from "../pluginCards/dispatch/ledgerActivity.ts";
import { dispatchInitiativesRoot } from "../pluginCards/dispatch/liveRegistry.ts";
import { isInitiativeSlug } from "../pluginCards/live/dispatchLiveSummary.ts";
import {
  commandSegments,
  flagValue,
  invokes,
  positionals,
} from "../pluginCards/sources/shared/commandText.ts";
import { makeDirectoryWatcher } from "../pluginCards/sources/shared/directoryWatcher.ts";
import { runLocalJson } from "../pluginCards/sources/shared/runLocal.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { newestEstimate } from "./estimates.ts";
import { approvalMessage, checkMessage } from "./messages.ts";
import { PlanCheck } from "./service.ts";

export const unavailable = PlanCheck.of({
  state: () => Stream.succeed(null),
  start: notAvailable,
  stop: notAvailable,
});

const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const chatTimeout = Duration.minutes(10);
const changed = () =>
  new ChiefError({
    reason: "plan-changed",
    detail: "The plan changed. Look again before starting.",
  });
const storeFailed = () =>
  new ChiefError({ reason: "store-failed", detail: "Could not save the plan check." });
const failedStop = () =>
  new ChiefError({ reason: "stop-failed", detail: "Could not stop the plan." });
const markdown = (file: string) => file.endsWith(".md") && !file.includes("\0");
const partIds = (estimate: PlanEstimate | null) =>
  estimate?.parts?.map((part) => part.id).sort() ?? [];
const recordId = (threadId: ThreadId, keys: readonly string[]) =>
  JSON.stringify([threadId, ...keys]);
const multiStep = (parts: PlanEstimate["parts"]) =>
  (parts?.length ?? 0) > 1 || (parts?.[0]?.steps.length ?? 0) > 1 || (parts?.[0]?.phases ?? 0) > 1;

function initiativeOf(command: Commands.ThreadCommandItem) {
  if (!command.command.includes("dp")) return null;
  for (const { words } of commandSegments(command.command, command.cwd)) {
    if (!invokes(words, "dp")) continue;
    const slug =
      flagValue(words, "--initiative") ??
      (words[1] === "initiative" || words[1] === "delivery"
        ? positionals(words.slice(2), new Set(["--actor", "--stage", "--summary", "--specs"]))[0]
        : undefined);
    if (slug && isInitiativeSlug(slug)) return slug;
  }
  return null;
}

function printed(commands: readonly Commands.ThreadCommandItem[]) {
  return commands
    .flatMap((item) => {
      if (!item.output || (item.exitCode !== null && item.exitCode !== 0)) return [];
      const at = item.completedAt ?? DateTime.formatIso(DateTime.makeUnsafe(item.ordinal));
      const result = newestEstimate([{ at, output: item.output, exitCode: item.exitCode }]);
      return result ? [{ ...result, command: item.command }] : [];
    })
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

type Activity = { threadId: ThreadId; approval?: string };
const planCommand = (output: string | null | undefined, command: string) =>
  output?.includes('"plan-estimate"') ||
  output?.includes("Spec written to:") ||
  (command.includes("dp") && /initiative|delivery/.test(command));
const budgetFor = (estimate: PlanEstimate | null) => ({
  highMinutes: estimate?.highMinutes ?? null,
  highUsd: estimate?.dollars?.high ?? null,
  finishBy: estimate?.finish?.lateAt ?? null,
});

const make = Effect.fn("PlanCheck.make")(function* (activity: Stream.Stream<Activity>) {
  const store = yield* CoordinatorStore.CoordinatorStore;
  const commands = yield* Commands.ThreadCommands;
  const budgets = yield* DriverBudgets;
  const delivery = yield* WakeScheduler.WakeDelivery;
  const dispatch = yield* Dispatch.DispatchInstructions;
  const settings = yield* ServerSettings.ServerSettingsService;
  const generator = yield* TextGeneration.TextGeneration;
  const projects = yield* Projects.ProjectStoreV2;
  const threads = yield* Projections.ProjectionStoreV2;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* dispatchInitiativesRoot;
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  const lookup = Effect.fn("PlanCheck.follow")(function* (threadId: ThreadId) {
    const scope = yield* Scope.Scope;
    const lock = yield* Semaphore.make(1);
    const state = yield* SubscriptionRef.make<PlanCheckState | null>(null);
    const { existing, completed } = yield* commands.follow(threadId);
    const launch = yield* readLaunch(store, threadId).pipe(Effect.mapError(storeFailed));
    let initiative = launch?.initiativeId ?? null;
    let cwd = existing.at(-1)?.cwd;
    let written: string[] = [];
    let lastSpecs: string[] = [];
    let lastKeys: string[] = [];
    let ledgerPath = "";
    let watched = new Set<string>();
    const watcher = yield* makeDirectoryWatcher({
      debounce: Duration.millis(250),
      accept: (dir, file) =>
        watched.has(path.join(dir, file)) || path.join(dir, file) === ledgerPath,
    }).pipe(Effect.provide(files));
    const save = Effect.fn("PlanCheck.save")(function* (
      id: string,
      body: PlanCheckState,
      status: string,
      createdAt: string,
      updatedAt: string,
    ) {
      yield* store
        .putRecord({ kind: "plan-check", id, threadId, body, status, createdAt, updatedAt })
        .pipe(Effect.mapError(storeFailed));
      yield* SubscriptionRef.set(state, body);
    });

    const send = (id: string, text: string, target = threadId) =>
      delivery.deliver({ threadId: target, messageId: MessageId.make(id), text }).pipe(
        Effect.tapError(() => Effect.logWarning("Plan message delivery failed", { threadId })),
        Effect.mapError(
          () =>
            new ChiefError({
              reason: "delivery-failed",
              detail: "Could not send the plan message.",
            }),
        ),
      );

    const driver = Effect.fn("PlanCheck.driver")(function* (since: string) {
      const launches = yield* listLaunches(store).pipe(Effect.mapError(storeFailed));
      return (
        launches
          .filter(
            ({ record }) =>
              record.launcherThreadId === threadId &&
              Date.parse(record.recordedAt) >= Date.parse(since) &&
              (!initiative || record.initiativeId === initiative),
          )
          .sort((a, b) => Date.parse(b.record.recordedAt) - Date.parse(a.record.recordedAt))[0]
          ?.threadId ?? threadId
      );
    });

    const read = Effect.fn("PlanCheck.estimate")(function* (
      items: readonly Commands.ThreadCommandItem[],
    ) {
      for (const item of items) {
        cwd = item.cwd;
        if (item.exitCode !== null && item.exitCode !== 0) continue;
        initiative = initiativeOf(item) ?? initiative;
        const specs = Array.from(
          item.output?.matchAll(/^Spec written to:[ \t]*(.+?)[ \t]*$/gm) ?? [],
          (match) => match[1]!,
        ).filter(markdown);
        if (specs.length) written = specs;
      }
      let paths = written;
      let title: string | null = null;
      let ids: string[] = [];
      if (initiative) {
        ledgerPath = path.join(root, initiative, "ledger.jsonl");
        yield* watcher.watchWhenPresent(path.dirname(ledgerPath));
        const ledger = readLedgerActivity(
          yield* fs.readFileString(ledgerPath).pipe(Effect.orElseSucceed(() => "")),
        );
        const entries = [...ledger.specs].filter(([, file]) => markdown(file));
        if (entries.length) {
          paths = entries.map(([, file]) => file);
          ids = entries.map(([id]) => id).sort();
          title = ledger.title ?? initiative;
        }
        if (!cwd) {
          const shell = yield* threads
            .getThreadShell(threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (shell)
            cwd =
              shell.worktreePath ??
              Option.getOrUndefined(
                yield* projects.getShell(shell.projectId).pipe(Effect.orElseSucceed(Option.none)),
              )?.workspaceRoot;
        }
      }
      const drafts = printed(items);
      const seen = new Set<string>();
      let current: string | undefined;
      let latest: (typeof drafts)[number] | undefined;
      for (const draft of drafts) {
        const key = recordId(threadId, partIds(draft.estimate));
        // A late check reply belongs to the earlier draft even when it printed last.
        if (draft.estimate.check && key !== current && seen.has(key)) continue;
        seen.add(key);
        current = key;
        latest = draft;
      }
      if (!cwd || (!paths.length && !latest)) return null;
      const dir = cwd;
      const specs = paths.map((file) => path.resolve(dir, file));
      watched = new Set(specs);
      for (const file of specs) yield* watcher.watch(path.dirname(file));
      const estimate = specs.length
        ? yield* runLocalJson(PlanEstimate, {
            command: "dp",
            args: [
              "estimate",
              "specs",
              ...specs,
              ...(initiative ? ["--initiative", initiative] : []),
              "--json",
            ],
            cwd: dir,
          }).pipe(Effect.provideService(ProcessRunner.ProcessRunner, runner))
        : latest!.estimate;
      const parts = partIds(estimate);
      const keys = parts.length
        ? parts
        : ids.length
          ? ids
          : specs.length && Equal.equals(specs, lastSpecs)
            ? lastKeys
            : specs;
      lastSpecs = specs;
      lastKeys = keys;
      const id = recordId(threadId, keys);
      const name =
        title ?? estimate?.parts?.[0]?.name ?? (specs[0] ? path.basename(specs[0], ".md") : "Plan");
      return {
        id,
        estimate,
        title: name.slice(0, 280),
        dir,
        specs,
        drafts,
        draft: latest?.command,
      };
    });

    type Source = NonNullable<Effect.Success<ReturnType<typeof read>>>;
    const generate = Effect.fn("PlanCheck.generate")(function* (
      source: Source,
      id: string,
      at: string,
    ) {
      const { dir, estimate, draft, specs } = source;
      if (!estimate || !generator.checkPlan) return null;
      const shell = yield* threads.getThreadShell(threadId);
      const { textGenerationModelSelection: modelSelection } = resolveProjectSettings(
        yield* settings.getSettings,
        shell?.projectId ?? null,
      ).settings;
      const texts = yield* Effect.forEach(specs, (file) =>
        Effect.gen(function* () {
          const real = yield* fs.realPath(file).pipe(Effect.orElseSucceed(() => null));
          if (!real || !markdown(real) || !real.startsWith(dir + path.sep)) return "";
          return yield* fs.readFileString(real).pipe(Effect.orElseSucceed(() => ""));
        }),
      );
      const heredoc = draft?.match(/<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\1(?:\n|$)/);
      const plan = texts.join("\n").trim() || heredoc?.[2] || source.title;
      const runs = yield* store.listDispatchRuns().pipe(Effect.orElseSucceed(() => []));
      const otherWork = runs
        .filter(({ view }) => view.state === "open" && view.dir === dir)
        .map(({ view }) => [view.initiative, view.part, view.role].filter(Boolean).join(" "))
        .join("\n");
      const { findings } = yield* generator.checkPlan({
        cwd: dir,
        modelSelection,
        plan,
        estimate,
        otherWork,
      });
      return checkMessage(id, at, modelSelection.model, estimate, findings);
    });
    type Event =
      | { type: "reply"; id: string; message: string | null }
      | { type: "timeout"; id: string };
    const events = yield* Queue.unbounded<Event>();
    const schedule = Effect.fn("PlanCheck.schedule")(function* (id: string, sentAt: string) {
      const remaining =
        Date.parse(sentAt) + Duration.toMillis(chatTimeout) - (yield* Clock.currentTimeMillis);
      yield* Queue.offer(events, { type: "timeout", id }).pipe(
        Effect.delay(Math.max(0, remaining)),
        Effect.forkIn(scope),
      );
    });

    let active: string | null = null;
    let currentId: string | null = null;
    const update = Effect.fn("PlanCheck.update")(function* (
      items: readonly Commands.ThreadCommandItem[],
      event?: Event | PlanStartInput,
    ): Effect.fn.Return<PlanCheckState | null, ChiefError> {
      const source = yield* read(items);
      if (!source) return null;
      const { id, estimate, title, drafts } = source;
      const saved = Option.getOrNull(
        yield* store.getRecord("plan-check", id).pipe(Effect.mapError(storeFailed)),
      );
      const at = yield* now;
      const createdAt = saved?.createdAt ?? at;
      if (currentId && currentId !== id) {
        const previous = yield* SubscriptionRef.get(state);
        if (previous && (previous.start.state === "held" || previous.check.state === "running")) {
          const check =
            previous.check.state === "running"
              ? { ...previous.check, state: "failed" as const, endedAt: at }
              : previous.check;
          yield* save(
            currentId,
            {
              ...previous,
              check,
              planKey: yield* randomUuidV4,
              stale: true,
              start: { state: "idle", choices: [] },
            },
            "superseded",
            previous.check.startedAt ?? at,
            at,
          );
        }
      }
      currentId = id;
      let body: PlanCheckState = saved?.body ?? {
        threadId,
        planKey: yield* randomUuidV4,
        estimate,
        title,
        stale: false,
        check: { state: "none", id: "", startedAt: null, endedAt: null },
        start: { state: "idle", choices: [] },
      };
      if (body.start.state === "started") {
        if ((yield* SubscriptionRef.get(state))?.planKey !== body.planKey)
          yield* SubscriptionRef.set(state, body);
        return body;
      }
      let status = saved?.status ?? "idle";
      let begin = false;
      let updatedAt = saved?.updatedAt ?? at;
      if (body.check.state === "none" && multiStep(estimate?.parts)) {
        const checkId = yield* randomUuidV4;
        body = {
          ...body,
          estimate,
          title,
          check: { state: "running", id: checkId, startedAt: at, endedAt: null },
        };
        status = "helper";
        active = checkId;
        begin = true;
      }
      const checkId = body.check.id;
      const signal = event && "type" in event && event.id === checkId ? event : null;
      if (body.check.state === "running") {
        let failed = false;
        if (status === "helper") {
          if (signal?.type === "reply") {
            const sent =
              signal.message !== null &&
              (yield* send(`plan-check:${checkId}`, signal.message).pipe(Effect.isSuccess));
            if (sent) {
              status = "waiting";
              updatedAt = yield* now;
              yield* schedule(checkId, updatedAt);
            } else failed = true;
          } else if (active !== checkId) {
            // The server stopped mid-generation. Retrying could charge for the same check twice.
            failed = true;
          }
        } else if (status === "waiting") {
          const first =
            drafts.find((entry) => entry.estimate.check?.id === checkId)?.estimate ??
            (estimate?.check?.id === checkId ? estimate : null);
          if (first) {
            body = {
              ...body,
              estimate: first,
              check: { ...body.check, state: "checked", endedAt: at },
            };
            status = "checked";
          } else if (
            signal?.type === "timeout" ||
            Date.parse(at) - Date.parse(updatedAt) >= Duration.toMillis(chatTimeout)
          ) {
            failed = true;
          } else if (active !== checkId) {
            active = checkId;
            yield* schedule(checkId, updatedAt);
          }
        }
        if (failed) {
          status = "failed";
          body = { ...body, check: { ...body.check, state: "failed", endedAt: at } };
        }
      }
      if (body.check.state === "checked") {
        if (estimate?.check?.id === checkId && estimate.planDigest !== body.estimate?.planDigest) {
          if (!body.stale) {
            yield* store
              .putRecord({
                kind: "plan-check",
                id: `comparison:${checkId}`,
                threadId,
                body,
                status: "comparison",
                createdAt,
                updatedAt: at,
              })
              .pipe(Effect.mapError(storeFailed));
          }
          body = {
            ...body,
            estimate,
            title,
            planKey: yield* randomUuidV4,
            stale: true,
            start: { state: "idle", choices: [] },
          };
        }
      } else body = { ...body, estimate, title };

      const press = event && "choices" in event ? event : null;
      if (press && body.planKey === press.planKey && body.start.state !== "held") {
        body = { ...body, stale: false, start: { state: "held", choices: press.choices } };
      }
      const release = body.start.state === "held" && body.check.state !== "running";
      if (release) status = "held";
      if (status !== "waiting") updatedAt = at;
      if (saved?.status !== status || !Equal.equals(saved.body, body)) {
        yield* save(id, body, status, createdAt, updatedAt);
      } else if ((yield* SubscriptionRef.get(state))?.planKey !== body.planKey) {
        yield* SubscriptionRef.set(state, body);
      }
      if (begin) {
        yield* generate(source, checkId, at).pipe(
          Effect.timeout(PLAN_CHECK_TIMEOUT),
          Effect.orElseSucceed(() => null),
          Effect.flatMap((message) => Queue.offer(events, { type: "reply", id: checkId, message })),
          Effect.forkIn(scope),
        );
      }
      if (release) {
        const target = yield* driver(createdAt);
        yield* send(`plan-start:${body.planKey}`, approvalMessage(body));
        body = { ...body, start: { ...body.start, state: "started" } };
        yield* save(id, body, "started", createdAt, at);
        yield* budgets.attach(target, budgetFor(body.estimate));
      }
      return body;
    });

    const refresh = Effect.fn("PlanCheck.refresh")(function* (
      event: Event | PlanStartInput | undefined,
    ) {
      return yield* update(yield* commands.list(threadId), event);
    }, lock.withPermit);

    yield* update(existing);
    const relevant = completed.pipe(
      Stream.filter((item) => !!planCommand(item.output, item.command)),
      Stream.as(undefined),
    );
    yield* Stream.fromQueue(events).pipe(
      Stream.merge(relevant),
      Stream.merge(watcher.changes.pipe(Stream.as(undefined))),
      Stream.runForEach((event) => refresh(event).pipe(Effect.ignore({ log: true }))),
      Effect.forkScoped({ startImmediately: true }),
    );
    const start = Effect.fn("PlanCheck.start")(function* (input: PlanStartInput) {
      const result = yield* refresh(input);
      if (!result || input.planKey !== result.planKey) return yield* changed();
      return result;
    });
    const stop = Effect.fn("PlanCheck.stop")(function* (key: string) {
      const body = yield* SubscriptionRef.get(state);
      if (!body || !currentId || body.planKey !== key) return yield* changed();
      const saved = Option.getOrNull(
        yield* store.getRecord("plan-check", currentId).pipe(Effect.mapError(storeFailed)),
      );
      if (!saved) return yield* changed();
      if (body.start.state === "started") {
        const target = yield* driver(saved.createdAt);
        const run = (yield* store.listDispatchRuns().pipe(Effect.mapError(storeFailed))).find(
          ({ view }) => view.state === "open" && view.dir === cwd,
        )?.view;
        const slug = initiative ?? run?.initiative ?? run?.run;
        if (slug) {
          const input = { kind: "stop" as const, threadId: target, slug, text: "Stop this plan." };
          const { confirm } = yield* dispatch.preview(input).pipe(Effect.mapError(failedStop));
          const { instruction } = yield* dispatch
            .record({ ...input, confirm, requestId: `plan-stop:${key}` })
            .pipe(Effect.mapError(failedStop));
          if ((yield* dispatch.deliver(instruction)).delivery === "failed")
            return yield* failedStop();
        } else yield* send(`plan-stop:${key}`, "/dp stop", target);
      } else if (body.start.state !== "held") return body;
      const next: PlanCheckState = { ...body, start: { state: "stopped", choices: [] } };
      yield* save(
        currentId,
        next,
        body.check.state === "running" ? saved.status! : "stopped",
        saved.createdAt,
        saved.updatedAt,
      );
      return next;
    }, lock.withPermit);
    const onApproval = Effect.fn("PlanCheck.onApproval")(function* (key: string) {
      const body = yield* SubscriptionRef.get(state);
      if (!currentId || body?.planKey !== key || body.start.state !== "started") return;
      const saved = Option.getOrNull(
        yield* store.getRecord("plan-check", currentId).pipe(Effect.mapError(storeFailed)),
      );
      if (!saved) return;
      const target = yield* driver(saved.updatedAt);
      if (target !== threadId) yield* budgets.attach(target, budgetFor(body.estimate));
    }, lock.withPermit);
    return { changes: SubscriptionRef.changes(state), start, stop, onApproval };
  });

  // A client can close the chat immediately after pressing Start. Keep its listener through both deadlines.
  const sessions = yield* RcMap.make({ lookup, idleTimeToLive: "14 minutes" });
  const get = (threadId: ThreadId) => RcMap.get(sessions, threadId);
  yield* activity.pipe(
    Stream.runForEach(({ threadId, approval }) =>
      Effect.gen(function* () {
        const session = yield* get(threadId);
        if (approval !== undefined) yield* session.onApproval(approval);
      }).pipe(Effect.scoped, Effect.ignore({ log: true })),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  for (const status of ["helper", "waiting", "held"]) {
    const pending = yield* store
      .listRecords({ kind: "plan-check", status, limit: -1 })
      .pipe(Effect.mapError(storeFailed));
    yield* Effect.forEach(
      pending,
      ({ body }) => get(body.threadId).pipe(Effect.scoped, Effect.ignore({ log: true })),
      { discard: true, concurrency: 4 },
    ).pipe(Effect.forkScoped);
  }
  return PlanCheck.of({
    state: (threadId) =>
      Stream.unwrap(get(threadId).pipe(Effect.map((session) => session.changes))),
    start: Effect.fn("PlanCheck.start")((input) =>
      get(input.threadId).pipe(
        Effect.flatMap((session) => session.start(input)),
        Effect.scoped,
      ),
    ),
    stop: Effect.fn("PlanCheck.stop")((input) =>
      get(input.threadId).pipe(
        Effect.flatMap((session) => session.stop(input.planKey)),
        Effect.scoped,
      ),
    ),
  });
});

export const layerWithCommands = (activity: Stream.Stream<Activity>) =>
  Layer.effect(PlanCheck, make(activity));

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const threads = yield* Threads.ThreadManagementService;
    const activity = threads.streamReactorEvents("withTurnItems").pipe(
      Stream.map((event): Activity | null => {
        if (event.type === "turn-item.updated" && event.payload.type === "command_execution") {
          const item = event.payload;
          if (item.status === "completed" && planCommand(item.output, item.input))
            return { threadId: item.threadId };
        }
        if (event.type === "run.updated" && event.payload.status === "completed") {
          const { userMessageId, threadId } = event.payload;
          if (userMessageId.startsWith("plan-start:"))
            return { threadId, approval: userMessageId.slice("plan-start:".length) };
        }
        return null;
      }),
      Stream.filter((item) => item !== null),
      Stream.ignore({ log: true }),
    );
    return layerWithCommands(activity);
  }),
).pipe(Layer.provide(Layer.mergeAll(Commands.layer, Dispatch.layer, WakeScheduler.deliveryLayer)));
