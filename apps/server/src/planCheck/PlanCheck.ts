import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChiefError } from "@t3tools/contracts/chief";
import {
  PlanEstimate,
  type PlanCheckState,
  type PlanStartInput,
} from "@t3tools/contracts/planCheck";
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
import { listLaunches } from "../coordinator/launchRecord.ts";
import * as Dispatch from "../dispatchInstruction/DispatchInstructions.ts";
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

function initiativeWriter(item: Commands.ThreadCommandItem) {
  for (const { words } of commandSegments(item.command, item.cwd)) {
    if (
      !invokes(words, "dp") ||
      words[1] !== "initiative" ||
      words.includes("--help") ||
      words.includes("-h")
    )
      continue;
    const verb = words[2];
    const slug =
      verb === "from-spec"
        ? (flagValue(words, "--slug") ?? item.output?.match(/"slug"\s*:\s*"([^"]+)"/)?.[1])
        : verb === "init" || (verb === "append" && item.command.includes("spec-emitted"))
          ? positionals(words.slice(2), new Set(["--title", "--repos"]))[0]
          : null;
    if (slug && isInitiativeSlug(slug)) return slug;
  }
  return null;
}

const commandTime = (item: Commands.ThreadCommandItem) =>
  item.completedAt ?? DateTime.formatIso(DateTime.makeUnsafe(item.ordinal));

function planHistory(items: readonly Commands.ThreadCommandItem[]) {
  const drafts: { estimate: PlanEstimate; item: Commands.ThreadCommandItem }[] = [];
  const seen = new Set<string>();
  let current: string | undefined;
  let written: { item: Commands.ThreadCommandItem; paths: string[] } | undefined;
  let writer: { item: Commands.ThreadCommandItem; slug: string } | undefined;
  for (const item of items
    .filter((item) => planCommand(item.output, item.command))
    .toSorted(
      (a, b) => Date.parse(commandTime(a)) - Date.parse(commandTime(b)) || a.ordinal - b.ordinal,
    )) {
    if (item.exitCode !== null && item.exitCode !== 0) continue;
    if (item.command.includes("initiative")) {
      const slug = initiativeWriter(item);
      if (slug) writer = { item, slug };
      if (item.command.includes("--initiative")) {
        const named = commandSegments(item.command, item.cwd)
          .filter(({ words }) => invokes(words, "dp"))
          .map(({ words }) => flagValue(words, "--initiative"))
          .find((value) => value !== null);
        if (named && named !== writer?.slug) continue;
      }
    }
    const output = item.output ?? "";
    const paths = Array.from(
      output.matchAll(/^Spec written to:[ \t]*(.+?)[ \t]*$/gm),
      (match) => match[1]!,
    ).filter(markdown);
    if (paths.length) written = { item, paths };
    const draft = newestEstimate([{ at: commandTime(item), output, exitCode: item.exitCode }]);
    if (!draft) continue;
    const key = JSON.stringify(partIds(draft.estimate));
    // A late check reply belongs to the earlier draft even when it printed last.
    if (draft.estimate.check && key !== current && seen.has(key)) continue;
    seen.add(key);
    current = key;
    drafts.push({ estimate: draft.estimate, item });
  }
  return { drafts, written, writer };
}

type Activity = { threadId: ThreadId; approval?: string; commandId?: string };
const planCommand = (output: string | null | undefined, command: string) =>
  output?.includes('"plan-estimate"') ||
  output?.includes("Spec written to:") ||
  (command.includes("dp") && command.includes("initiative"));
const budgetFor = (estimate: PlanEstimate | null) => ({
  highMinutes: estimate?.highMinutes ?? null,
  highUsd: estimate?.dollars?.high ?? null,
  finishBy: estimate?.finish?.lateAt ?? null,
});

type DispatchCommand = Threads.ThreadManagementService["Service"]["dispatch"];

const make = Effect.fn("PlanCheck.make")(function* (
  activity: Stream.Stream<Activity>,
  dispatchCommand: DispatchCommand,
) {
  const store = yield* CoordinatorStore.CoordinatorStore;
  const commands = yield* Commands.ThreadCommands;
  const budgets = yield* DriverBudgets;
  const dispatch = yield* Dispatch.DispatchInstructions;
  const settings = yield* ServerSettings.ServerSettingsService;
  const generator = yield* TextGeneration.TextGeneration;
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
    let initiative: string | null = null;
    let liveWriter: string | undefined;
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
      previousId = id,
    ) {
      const write = store.putRecord({
        kind: "plan-check",
        id,
        threadId,
        body,
        status,
        createdAt,
        updatedAt,
      });
      yield* (
        previousId === id
          ? write
          : store.inTransaction(
              store.removeRecord("plan-check", previousId).pipe(Effect.andThen(write)),
            )
      ).pipe(Effect.mapError(storeFailed));
      yield* SubscriptionRef.set(state, body);
    });

    const send = (id: string, text: string, commandId = CommandId.make(`coordinator-wake:${id}`)) =>
      dispatchCommand({
        type: "message.dispatch",
        threadId,
        commandId,
        messageId: MessageId.make(id),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });

    const approvalRun = Effect.fn("PlanCheck.approvalRun")(function* (key: string) {
      const messageId = MessageId.make(`plan-start:${key}`);
      const { runs } = yield* threads
        .getThreadRecords(threadId, ["runs"], { runForMessageId: messageId })
        .pipe(Effect.mapError(storeFailed));
      return runs.find((run) => run.userMessageId === messageId);
    });
    const fact = Effect.fn("PlanCheck.fact")(function* (factKey: string) {
      const facts = yield* store.getFacts(threadId).pipe(Effect.mapError(storeFailed));
      const value = facts.find((entry) => entry.factKey === factKey)?.value;
      return typeof value === "string" ? value : null;
    });
    const remember = Effect.fn("PlanCheck.remember")(function* (factKey: string, value: string) {
      yield* store
        .putFact({
          threadId,
          factKey,
          value,
          observedAt: yield* now,
          source: "rucode-events",
          budgetSeconds: null,
        })
        .pipe(Effect.mapError(storeFailed));
    });
    const approve = Effect.fn("PlanCheck.approve")(function* (body: PlanCheckState) {
      const messageId = MessageId.make(`plan-start:${body.planKey}`);
      const key = `approval-command:${body.planKey}`;
      const commandId = CommandId.make((yield* fact(key)) ?? `coordinator-wake:${messageId}`);
      return yield* send(messageId, approvalMessage(body), commandId).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.gen(function* () {
            // Only a definite rejection can retire the command id. A lost response can hide an accepted message.
            if (
              error._tag === "OrchestratorCommandRejectedError" ||
              error._tag === "OrchestratorCommandPreviouslyRejectedError"
            )
              yield* remember(key, `coordinator-wake:${messageId}:${yield* randomUuidV4}`);
            yield* Effect.logWarning("Plan approval delivery failed", {
              threadId,
              reason: error._tag,
            });
            return false;
          }),
        ),
      );
    });

    const ownsInitiative = Effect.fn("PlanCheck.ownsInitiative")(function* (slug: string) {
      const key = `plan-writer:${slug}`;
      return yield* store
        .inTransaction(
          Effect.gen(function* () {
            const owner = (yield* store.listFacts()).find((entry) => entry.factKey === key);
            if (owner) return owner.threadId === threadId;
            yield* remember(key, threadId);
            return true;
          }),
        )
        .pipe(Effect.mapError(storeFailed));
    });
    const read = Effect.fn("PlanCheck.estimate")(function* (
      items: readonly Commands.ThreadCommandItem[],
      commandId?: string,
    ) {
      const { drafts, written, writer } = planHistory(items);
      if (writer && commandId === writer.item.turnItemId) liveWriter = commandId;
      const latest = drafts.at(-1);
      let item = latest?.item;
      let paths: string[] = [];
      let title: string | null = null;
      let ids: string[] = [];
      if (
        written &&
        (!item || Date.parse(commandTime(written.item)) >= Date.parse(commandTime(item)))
      ) {
        paths = written.paths;
        item = written.item;
      }
      initiative = null;
      ledgerPath = "";
      if (writer) {
        ledgerPath = path.join(root, writer.slug, "ledger.jsonl");
        yield* watcher.watchWhenPresent(path.dirname(ledgerPath));
        const contents = yield* fs.readFileString(ledgerPath).pipe(Effect.orElseSucceed(() => ""));
        const ledger = readLedgerActivity(contents);
        const entries = [...ledger.specs].filter(([, file]) => markdown(file));
        const emittedAt = readLedgerActivity(
          contents
            .split("\n")
            .filter((line) => line.includes('"spec-emitted"'))
            .join("\n"),
        ).lastEventAt;
        const latestWrite = Math.max(
          Date.parse(commandTime(writer.item)),
          emittedAt ? Date.parse(emittedAt) : 0,
        );
        if (
          entries.length &&
          (!item ||
            latestWrite >= Date.parse(commandTime(item)) ||
            item.command.includes("--initiative"))
        ) {
          if (ledger.closure) return null;
          initiative = writer.slug;
          paths = entries.map(([, file]) => file);
          ids = entries.map(([id]) => id).sort();
          title = ledger.title ?? initiative;
          item = writer.item;
        }
      }
      if (!item) return null;
      const dir = item.cwd;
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
        draft: latest?.item.command,
        live:
          item.turnItemId === commandId || (initiative !== null && item.turnItemId === liveWriter),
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
          if (!real || !markdown(real)) return "";
          return yield* fs.readFileString(real).pipe(Effect.orElseSucceed(() => ""));
        }),
      );
      if (texts.some((text) => !text.trim())) return null;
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
      | { type: "files" }
      | { type: "command"; id: string }
      | { type: "recover"; id: string }
      | { type: "retry"; id: string }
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
    let retryKey: string | null = null;
    let retryDelay = 5_000;
    const update = Effect.fn("PlanCheck.update")(function* (
      items: readonly Commands.ThreadCommandItem[],
      event?: Event | PlanStartInput,
    ): Effect.fn.Return<PlanCheckState | null, ChiefError> {
      const signal = event && "type" in event ? event : null;
      const source = yield* read(items, signal?.type === "command" ? signal.id : undefined);
      if (!source) {
        currentId = null;
        yield* SubscriptionRef.set(state, null);
        return null;
      }
      const { id, estimate, title, drafts } = source;
      const reply = estimate?.check?.id;
      const matching =
        reply &&
        (yield* store
          .listRecords({ kind: "plan-check", threadId, status: "waiting", limit: -1 })
          .pipe(Effect.mapError(storeFailed))).find((record) => record.body.check.id === reply);
      const saved =
        matching ||
        Option.getOrNull(
          yield* store.getRecord("plan-check", id).pipe(Effect.mapError(storeFailed)),
        );
      const previous = yield* SubscriptionRef.get(state);
      if (signal?.type === "recover" && saved?.body.planKey !== signal.id) return previous;
      if (signal?.type === "retry") {
        if (signal.id !== retryKey) return previous;
        retryKey = null;
      }
      let body: PlanCheckState = saved?.body ??
        (currentId === id ? previous : null) ?? {
          threadId,
          planKey: yield* randomUuidV4,
          estimate,
          title,
          stale: false,
          check: { state: "none", id: "", startedAt: null, endedAt: null },
          start: { state: "idle", choices: [] },
        };
      if (!event) {
        currentId = saved?.id ?? id;
        yield* SubscriptionRef.set(state, body);
        return body;
      }
      const at = yield* now;
      const createdAt = saved?.createdAt ?? at;
      if (currentId && currentId !== id && currentId !== saved?.id) {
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
      if (body.start.state === "started") {
        if ((yield* SubscriptionRef.get(state))?.planKey !== body.planKey)
          yield* SubscriptionRef.set(state, body);
        return body;
      }
      let status = saved?.status ?? "idle";
      let begin = false;
      let updatedAt = saved?.updatedAt ?? at;
      if (
        source.live &&
        body.check.state === "none" &&
        multiStep(estimate?.parts) &&
        (!initiative || (yield* ownsInitiative(initiative)))
      ) {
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
      const checkSignal = signal && "id" in signal && signal.id === checkId ? signal : null;
      if (body.check.state === "running") {
        let failed = false;
        if (status === "helper") {
          if (checkSignal?.type === "reply") {
            const sent =
              checkSignal.message !== null &&
              (yield* send(`plan-check:${checkId}`, checkSignal.message).pipe(Effect.isSuccess));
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
              title,
              check: { ...body.check, state: "checked", endedAt: at },
            };
            status = "checked";
          } else if (
            checkSignal?.type === "timeout" ||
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
        yield* save(id, body, status, createdAt, updatedAt, saved?.id);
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
      if (release && retryKey !== body.planKey) {
        if (!(yield* approve(body))) {
          yield* RcMap.touch(sessions, threadId);
          retryKey = body.planKey;
          yield* Queue.offer(events, { type: "retry", id: body.planKey }).pipe(
            Effect.delay(retryDelay),
            Effect.forkIn(scope),
          );
          retryDelay = Math.min(retryDelay * 2, 60_000);
          return body;
        }
        retryDelay = 5_000;
        body = { ...body, start: { ...body.start, state: "started" } };
        yield* save(id, body, "started", createdAt, at);
        yield* budgets.attach(threadId, budgetFor(body.estimate));
      }
      return body;
    });

    const refresh = Effect.fn("PlanCheck.refresh")(function* (event: Event | PlanStartInput) {
      return yield* update(yield* commands.list(threadId), event);
    }, lock.withPermit);

    yield* update(existing);
    const relevant = completed.pipe(
      Stream.filter((item) => !!planCommand(item.output, item.command)),
      Stream.map((item): Event => ({ type: "command", id: item.turnItemId })),
    );
    yield* Stream.fromQueue(events).pipe(
      Stream.merge(relevant),
      Stream.merge(watcher.changes.pipe(Stream.as({ type: "files" } as const))),
      Stream.runForEach((event) => refresh(event).pipe(Effect.ignore({ log: true }))),
      Effect.forkScoped({ startImmediately: true }),
    );
    const start = Effect.fn("PlanCheck.start")(function* (input: PlanStartInput) {
      const result = yield* refresh(input);
      if (!result || input.planKey !== result.planKey) return yield* changed();
      return result;
    });
    const stopStarted = Effect.fn("PlanCheck.stopStarted")(function* (key: string, held: boolean) {
      const approval = yield* approvalRun(key);
      if (held && !approval) return;
      if (approval?.status === "queued") {
        yield* dispatchCommand({
          type: "queued-run.cancel",
          commandId: CommandId.make(`plan-cancel:${key}`),
          threadId,
          runId: approval.id,
        }).pipe(Effect.mapError(failedStop));
        return;
      }
      const target = ThreadId.make((yield* fact(`plan-driver:${key}`)) ?? threadId);
      const run = (yield* store
        .listDispatchRuns({ state: "open" })
        .pipe(Effect.mapError(storeFailed))).find(({ view }) => view.threadId === target)?.view;
      const slug = initiative ?? run?.initiative ?? run?.run;
      if (slug) {
        const input = { kind: "stop" as const, threadId: target, slug, text: "Stop this plan." };
        const { confirm } = yield* dispatch.preview(input).pipe(Effect.mapError(failedStop));
        const { instruction } = yield* dispatch
          .record({ ...input, confirm, requestId: `plan-stop:${key}` })
          .pipe(Effect.mapError(failedStop));
        if ((yield* dispatch.deliver(instruction)).delivery === "failed")
          return yield* failedStop();
      } else {
        yield* dispatchCommand({
          type: "message.dispatch",
          threadId: target,
          commandId: CommandId.make(`plan-stop:${key}`),
          messageId: MessageId.make(`plan-stop:${key}`),
          text: "/dp stop",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "auto",
          createdBy: "user",
          creationSource: "server",
        }).pipe(Effect.mapError(failedStop));
      }
    });
    const stop = Effect.fn("PlanCheck.stop")(function* (key: string) {
      const body = yield* SubscriptionRef.get(state);
      if (!body || !currentId || body.planKey !== key) return yield* changed();
      const saved = Option.getOrNull(
        yield* store.getRecord("plan-check", currentId).pipe(Effect.mapError(storeFailed)),
      );
      if (!saved) return yield* changed();
      if (body.start.state !== "started" && body.start.state !== "held") return body;
      if (body.start.state === "started" || saved.status === "held") {
        yield* stopStarted(key, body.start.state === "held");
      }
      retryKey = null;
      retryDelay = 5_000;
      const next: PlanCheckState = {
        ...body,
        planKey: yield* randomUuidV4,
        start: { state: "stopped", choices: [] },
      };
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
      const run = yield* approvalRun(key);
      if (!run?.startedAt || !run.completedAt) return;
      const start = DateTime.toEpochMillis(run.startedAt);
      const end = DateTime.toEpochMillis(run.completedAt);
      const launches = yield* listLaunches(store).pipe(Effect.mapError(storeFailed));
      const driver = launches.find(
        ({ record }) =>
          record.launcherThreadId === threadId &&
          (!initiative || record.initiativeId === initiative) &&
          Date.parse(record.recordedAt) >= start &&
          Date.parse(record.recordedAt) <= end,
      );
      if (driver) {
        yield* remember(`plan-driver:${key}`, driver.threadId);
        yield* budgets.attach(driver.threadId, budgetFor(body.estimate), driver.record.recordedAt);
      }
    }, lock.withPermit);
    return { changes: SubscriptionRef.changes(state), start, stop, onApproval, refresh };
  });

  // A client can close the chat immediately after pressing Start. Keep its listener through both deadlines.
  const sessions = yield* RcMap.make({ lookup, idleTimeToLive: "14 minutes" });
  const get = (threadId: ThreadId) => RcMap.get(sessions, threadId);
  yield* activity.pipe(
    Stream.runForEach(({ threadId, approval, commandId }) =>
      Effect.gen(function* () {
        const session = yield* get(threadId);
        if (approval !== undefined) yield* session.onApproval(approval);
        else if (commandId) yield* session.refresh({ type: "command", id: commandId });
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
      ({ body }) =>
        get(body.threadId).pipe(
          Effect.flatMap((session) => session.refresh({ type: "recover", id: body.planKey })),
          Effect.scoped,
          Effect.ignore({ log: true }),
        ),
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

export const layerWithCommands = (
  activity: Stream.Stream<Activity>,
  dispatchCommand: DispatchCommand,
) => Layer.effect(PlanCheck, make(activity, dispatchCommand));

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const threads = yield* Threads.ThreadManagementService;
    const activity = threads.streamReactorEvents("withTurnItems").pipe(
      Stream.map((event): Activity | null => {
        if (event.type === "turn-item.updated" && event.payload.type === "command_execution") {
          const item = event.payload;
          if (item.status === "completed" && planCommand(item.output, item.input))
            return { threadId: item.threadId, commandId: item.id };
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
    return layerWithCommands(activity, threads.dispatch);
  }),
).pipe(Layer.provide(Layer.merge(Commands.layer, Dispatch.layer)));
