import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChiefError, type ChiefHandedOn } from "@t3tools/contracts/chief";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { CoordinatorRunThreadsSlot } from "../coordinator/CoordinatorRunThreads.ts";
import { checkHardRules, HardRulesSlot } from "../coordinator/HardRules.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { ToolCallGate } from "../orchestration-v2/ToolCallGate.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { classifyLookup, editRefusal, isFileTool, lookupLimit, lookupRefusal } from "./lookups.ts";
import { ChiefService, ChiefTurn } from "./services.ts";

class GateSource extends Context.Service<
  GateSource,
  {
    chief: {
      readonly service: ChiefService["Service"];
      readonly settings: ServerSettings.ServerSettingsService["Service"];
    } | null;
    readonly counts: Map<RunId, number>;
  }
>()("t3/chief/ChiefTurn/GateSource") {}

const allow = { allow: true } as const;

const storeFailure = () =>
  new ChiefError({ reason: "store-failed", detail: "Could not access Chief's turn records." });

const makeGate = Effect.gen(function* () {
  const source = yield* GateSource;
  const hardRules = yield* HardRulesSlot;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const gates = Effect.fn("ChiefTurn.gates")(function* (threadId: ThreadId) {
    const named = source.chief;
    if (named === null || (yield* named.settings.getSettings).chiefThreadId !== threadId)
      return false;
    const chief = yield* named.service.current;
    return chief?.on === true && chief.threadId === threadId;
  });
  const check: (typeof ToolCallGate)["Service"]["check"] = Effect.fn("ChiefTurn.beforeTool")(
    function* (input) {
      const refusal = yield* checkHardRules(hardRules, input);
      if (refusal !== null) return { allow: false, reason: refusal } as const;
      const chief = source.chief;
      if (chief === null || !(yield* gates(input.threadId))) return allow;
      const name = input.toolName.replace(/^mcp__t3[-_]code(?:_direct)?__/, "");
      if (name === "t3_environment_preferences_update" || name === "t3_mcp_server_update")
        return { allow: false, reason: "Use chief_change_setting to change settings." } as const;
      // Both write settings with no yes and no record, and chief_change_setting cannot stand in.
      if (name === "t3_project_update" || name === "t3_theme_set")
        return { allow: false, reason: "The person changes this in Settings." } as const;
      const folder = isFileTool(input.toolName) ? yield* chief.service.folder : null;
      switch (yield* classifyLookup(path, fs, folder, input)) {
        case "free":
          return allow;
        case "refused":
          return { allow: false, reason: editRefusal } as const;
        case "counted": {
          if (input.runId === null) {
            return { allow: false, reason: "Tool access could not be checked." } as const;
          }
          const used = source.counts.get(input.runId) ?? 0;
          if (used >= lookupLimit) return { allow: false, reason: lookupRefusal } as const;
          source.counts.set(input.runId, used + 1);
          return allow;
        }
      }
    },
  );
  return ToolCallGate.of({ check, gates });
});

export const toolGateLayer = Layer.effect(ToolCallGate, makeGate).pipe(
  Layer.provideMerge(
    Layer.effect(
      GateSource,
      Effect.sync(() => ({ chief: null, counts: new Map() })),
    ),
  ),
);

export const captureHandoff = Effect.fn("ChiefTurn.captureHandoff")(function* (
  gate: (typeof ToolCallGate)["Service"],
  threads: Threads.ThreadManagementService["Service"],
  turn: ChiefTurn["Service"],
  threadId: ThreadId,
) {
  const gated = yield* Effect.succeed(threadId).pipe(
    Effect.flatMap(gate.gates),
    Effect.orElseSucceed(() => false),
  );
  if (!gated) return undefined;
  const shell = yield* threads.getThreadShell(threadId);
  if (!shell?.activeRunId) return undefined;
  const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
    runIds: [shell.activeRunId],
  });
  const messageId = runs[0]?.userMessageId;
  if (messageId === undefined) return undefined;
  return Effect.fn("ChiefTurn.recordHandoff")(function* (targets: ChiefHandedOn["threads"]) {
    if (targets.length === 0) return;
    yield* turn.handedOn({
      messageId,
      at: DateTime.formatIso(yield* DateTime.now),
      threads: targets,
    });
  });
});

type ThreadService = Threads.ThreadManagementService["Service"];

const messageParent = (message: OrchestrationV2ConversationMessage | undefined) =>
  message?.delegatedCompletion?.parentRunId ?? message?.notification?.sourceRunId;

export const walkTurnOrigin = Effect.fn("ChiefTurn.walkTurnOrigin")(function* (
  run: OrchestrationV2Run,
  input:
    | { purpose: "wake"; threads: Pick<ThreadService, "getThreadRecords"> }
    | { purpose: "completion"; threads: ThreadService },
) {
  const pending = [run];
  const visited = new Set<RunId>();
  const origins: OrchestrationV2Run[] = [];
  const said: OrchestrationV2ConversationMessage[] = [];
  let earlier: readonly OrchestrationV2Run[] | undefined;
  let guessed = false;
  let openingPrompt: OrchestrationV2ConversationMessage | undefined;
  while (true) {
    const origin = pending.pop();
    if (!origin) break;
    if (visited.has(origin.id)) continue;
    visited.add(origin.id);
    let prompt: OrchestrationV2ConversationMessage | undefined;
    let parentId = origin.restartContinuationOfRunId;
    const parentIds = new Set<RunId>();
    if (input.purpose === "wake") {
      parentId ??= origin.manualContinuationOfRunId ?? origin.usageLimitContinuationOfRunId;
      const { messages } = yield* input.threads.getThreadRecords(run.threadId, ["messages"], {
        messageRunIds: [origin.id],
        messageRoles: ["user"],
      });
      prompt = messages.find((message) => message.id === origin.userMessageId);
      if (!prompt) return;
      said.push(...messages);
      for (const message of messages) {
        if (message.id === prompt.id) continue;
        const source = messageParent(message);
        if (source === undefined && message.notification) return;
        if (source !== undefined && source !== origin.id) parentIds.add(source);
      }
    } else {
      const messages = yield* input.threads.getMessagesById(run.threadId, [origin.userMessageId]);
      prompt = messages.get(origin.userMessageId);
    }

    parentId ??= messageParent(prompt);
    if (parentId === undefined && !prompt?.notification) {
      if (origins.length === 0) openingPrompt = prompt;
      origins.push(origin);
      if (parentIds.size === 0) continue;
    } else if (parentId === undefined) {
      if (input.purpose === "wake") return;
      guessed = true;
    }

    if (input.purpose === "wake") {
      if (parentId !== undefined) parentIds.add(parentId);
      const { runs } = yield* input.threads.getThreadRecords(run.threadId, ["runs"], {
        runIds: [...parentIds],
      });
      let primary: OrchestrationV2Run | undefined;
      for (const parent of runs) {
        if (parent.ordinal >= origin.ordinal || !parentIds.delete(parent.id)) return;
        if (parent.id === parentId) primary = parent;
        else pending.push(parent);
      }
      if (parentIds.size > 0) return;
      // Follow the opening prompt before any steers so its origin supplies the tell key.
      if (primary) pending.push(primary);
      continue;
    }

    if (!earlier) {
      const { runs } = yield* input.threads.getThreadRecords(run.threadId, ["runs"]);
      earlier = runs
        .filter((turn) => turn.ordinal < run.ordinal && turn.startedAt !== null)
        .toSorted((a, b) => b.ordinal - a.ordinal);
    }
    const previous = earlier.find(
      (turn) => turn.ordinal < origin.ordinal && (parentId === undefined || turn.id === parentId),
    );
    if (!previous) return;
    pending.push(previous);
  }
  const origin = origins[0];
  if (origin) return { origin, prompt: openingPrompt, origins, said, guessed };
});

const finishedCutoff = (now: DateTime.Utc) =>
  DateTime.formatIso(DateTime.subtract(now, { days: 30 }));

const make = Effect.gen(function* () {
  const { check } = yield* ToolCallGate;
  const chief = yield* ChiefService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const source = yield* GateSource;
  const store = yield* CoordinatorStore.CoordinatorStore;
  const threads = yield* Threads.ThreadManagementService;
  const coordinatorRuns = yield* CoordinatorRunThreadsSlot;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;

  const handedOn: ChiefTurn["Service"]["handedOn"] = Effect.fn("ChiefTurn.handedOn")(function* (
    input,
  ) {
    yield* store.inTransaction(
      Effect.gen(function* () {
        const saved = yield* store.getRecord("chief-handed-on", input.messageId);
        const previous = Option.getOrUndefined(saved)?.body;
        const refs = [...(previous?.threads ?? [])];
        const had = refs.length;
        for (const ref of input.threads) {
          if (refs.length === 20) break;
          if (
            !refs.some(
              ({ threadId, environmentId }) =>
                threadId === ref.threadId && environmentId === ref.environmentId,
            )
          ) {
            refs.push(ref);
          }
        }
        if (refs.length === had) return;
        const body: ChiefHandedOn = {
          messageId: input.messageId,
          at: previous?.at ?? input.at,
          threads: refs,
        };
        yield* store.putRecord({
          kind: "chief-handed-on",
          id: body.messageId,
          status: null,
          threadId: null,
          createdAt: body.at,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
          body,
        });
      }),
    );
  }, Effect.mapError(storeFailure));

  const finished: ChiefTurn["Service"]["finished"] = Effect.fn("ChiefTurn.finished")(function* (
    body,
  ) {
    const now = yield* DateTime.now;
    if (body.at < finishedCutoff(now)) return;
    yield* store.inTransaction(
      Effect.gen(function* () {
        if (Option.isSome(yield* store.getRecord("chief-finished", body.id))) return;
        yield* store.putRecord({
          kind: "chief-finished",
          id: body.id,
          status: null,
          threadId: body.threadId,
          createdAt: body.at,
          updatedAt: DateTime.formatIso(now),
          body,
        });
      }),
    );
  }, Effect.mapError(storeFailure));

  const prune = Effect.fn("ChiefTurn.prune")(function* () {
    const cutoff = finishedCutoff(yield* DateTime.now);
    while (true) {
      const batch = yield* store.listRecords({
        kind: "chief-finished",
        createdBefore: cutoff,
        limit: 100,
      });
      if (batch.length === 0) return;
      yield* Effect.forEach(batch, ({ id }) => store.removeRecord("chief-finished", id), {
        discard: true,
      });
    }
  });

  const onCompleted = Effect.fn("ChiefTurn.onCompleted")(function* (run: OrchestrationV2Run) {
    if (run.completedAt === null || run.startedAt === null) return;
    const { chiefThreadId } = yield* settings.getSettings;
    if (chiefThreadId === null || run.threadId === chiefThreadId) return;
    const coordinator = Option.getOrUndefined(yield* store.getSetting("coordinatorThreadId"));
    if (run.threadId === coordinator) return;
    const { thread } = yield* threads.getThreadRecords(run.threadId, []);
    const environmentId = yield* environment.getEnvironmentId;
    const startedByRole = (id: ThreadId | undefined) =>
      id !== undefined && (id === chiefThreadId || id === coordinator);
    const launcher = thread.launchedFrom;
    const launchedHere =
      launcher?.environmentId === undefined || launcher.environmentId === environmentId;
    const result = yield* walkTurnOrigin(run, { purpose: "completion", threads });
    if (!result) return;
    const { origin, prompt } = result;
    // Chief only answered a message the person typed there; the chat's work is not Chief's.
    if (prompt?.context?.chiefAnswers !== undefined) return;
    const handedOnByRole = prompt?.createdBy === "agent" && startedByRole(prompt.senderThreadId);
    const launchedByRole =
      origin.ordinal === 1 &&
      thread.createdBy === "agent" &&
      ((launchedHere && startedByRole(launcher?.threadId)) ||
        coordinatorRuns.current?.(thread) === true);
    if (!handedOnByRole && !launchedByRole) return;
    const shell = yield* threads.getThreadShell(run.threadId);
    if (backgroundWorkHoldsCompletion(shell?.pendingBackgroundTasks ?? [])) return;
    const { subagents } = yield* threads.getThreadRecords(run.threadId, ["subagents"]);
    if (subagents.some(subagentHoldsCompletion)) return;
    yield* finished({
      id: origin.id,
      at: DateTime.formatIso(run.completedAt),
      title: thread.title.slice(0, 120),
      environmentId,
      threadId: thread.id,
    });
  });

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      source.chief = { service: chief, settings };
    }),
    () =>
      Effect.sync(() => {
        source.chief = null;
        source.counts.clear();
      }),
  );
  yield* forkParked(
    threads.streamReactorEvents("lifecycle").pipe(
      Stream.runForEach((event) => {
        if (event.type !== "run.updated" || !Threads.isTerminalRunStatus(event.payload.status))
          return Effect.void;
        source.counts.delete(event.payload.id);
        return event.payload.status === "completed"
          ? onCompleted(event.payload).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Chief could not record finished work.", { cause }),
              ),
            )
          : Effect.void;
      }),
      Effect.catch((cause) =>
        Effect.logWarning("Chief could not follow completed work.", { cause }),
      ),
    ),
  );
  yield* forkParked(
    prune().pipe(
      Effect.catch((cause) => Effect.logWarning("Chief could not remove expired work.", { cause })),
      Effect.repeat(Schedule.spaced("1 day")),
    ),
  );
  return ChiefTurn.of({ beforeTool: check, handedOn, finished });
});

export const layer = Layer.effect(ChiefTurn, make);
