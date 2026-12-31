import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ContextHandoff,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { historyCost, selectHistory } from "@t3tools/provider-core/server/handoffBudget";
import {
  attributeAnswers,
  formatHandoffTranscript,
  formatRecordedFacts,
  HANDOFF_TRANSCRIPT_CHARS,
  type HandoffHistoryCandidate,
  type HandoffRecordedFacts,
  handoffTranscriptEntry,
  isStoredAnswer,
  RECORDED_FACTS_HEADING,
  selectVerbatimHistory,
} from "@t3tools/provider-core/server/handoffSummaryContext";
import { renderHandoffSummary } from "@t3tools/provider-core/server/handoffSummaryPrompt";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { contextBoundaryOrdinal } from "./contextBoundary.ts";
import { awaitsDelivery } from "./ContextHandoffDelivery.ts";
import {
  attachedContext,
  providerHandoffMessage,
  readInheritedHandoffItems,
} from "./ContextHandoffService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const DEADLINE = "60 seconds";
const GIT_TIMEOUT = "5 seconds";
/** Below this a summary and the messages beside it are both too short to beat the extract. */
const MIN_BUDGET = 16_000;
const MAX_SUMMARY_BYTES = 40_000;
const MAX_USER_BYTES = 80_000;
const MAX_EXCHANGE_BYTES = 24_000;
const MAX_FACTS_BYTES = 12_000;
const MAX_EXCERPT_CHARS = 8_000;
/** Coverage, omitted item IDs and the heading on each message. */
const FRAMING_BYTES = 4_000;
const MAX_WORDS = 1_500;
const PAGE_SIZE = 64;
const MAX_PAGES = 40;
const MAX_CHANGED_FILES_READ = 60;

const CONVERSATION_TYPES = [
  "assistant_message",
  "proposed_plan",
  "error",
  "run_interrupt_result",
  "compaction",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;
const TOOL_TYPES = [
  "command_execution",
  "dynamic_tool",
  "file_change",
  "web_search",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

class HandoffSummaryTooLongError extends Schema.TaggedError<HandoffSummaryTooLongError>()(
  "HandoffSummaryTooLongError",
  { bytes: Schema.Number, budget: Schema.Number },
) {
  override get message() {
    return `A summary of ${this.bytes} bytes does not fit its share of ${this.budget} bytes.`;
  }
}

export interface HandoffSummaryInput<BudgetError = never> {
  readonly threadId: ThreadId;
  readonly run: OrchestrationV2Run;
  /** What this turn is about to deliver. */
  readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
  /** Every handoff the thread has, for an earlier summary or attempt. */
  readonly storedHandoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
  readonly forkTransferIds: ReadonlySet<string>;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly nativeThreadId: string | undefined;
  readonly driver: ProviderDriverKind;
  readonly budget: Effect.Effect<(withSummary: boolean) => number, BudgetError>;
  readonly cwd: string;
}

export class ContextHandoffSummaryService extends Context.Service<
  ContextHandoffSummaryService,
  {
    /**
     * Undefined when no summary is wanted, or this run already tried. Otherwise the slow part, to
     * run without the checkout's lease. It gives the handoff to store in place of the one with its
     * ID: with a written summary, or marked `failed` with its extract as it was.
     */
    readonly prepare: <BudgetError>(
      input: HandoffSummaryInput<BudgetError>,
    ) => Effect.Effect<Effect.Effect<OrchestrationV2ContextHandoff> | undefined, BudgetError>;
  }
>()("t3/orchestration-v2/ContextHandoffSummaryService") {}

/**
 * Their instances hold one login each, so the conversation reaches only the one the thread moves
 * to. An OpenCode or Pi instance holds logins of several vendors.
 */
const SUMMARY_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);

type History = NonNullable<OrchestrationV2ContextHandoff["history"]>;
type HandoffWithHistory = OrchestrationV2ContextHandoff & { readonly history: History };

function handoffToSummarize(input: HandoffSummaryInput<unknown>): HandoffWithHistory | undefined {
  if (
    !SUMMARY_DRIVERS.has(input.driver) ||
    input.storedHandoffs.some(
      (stored) => stored.targetRunId === input.run.id && stored.history?.summary !== undefined,
    )
  )
    return undefined;
  const eligible = input.handoffs.filter(
    (handoff): handoff is HandoffWithHistory =>
      handoff.status === "ready" &&
      handoff.history !== undefined &&
      handoff.history.summary === undefined &&
      // A retry's own missed prompts carry no transfer, and a fork is not a move.
      handoff.transferId != null &&
      !input.forkTransferIds.has(handoff.transferId) &&
      awaitsDelivery(handoff, input.nativeThreadId),
  );
  return (
    eligible.findLast((handoff) => handoff.strategy === "full_thread_summary") ??
    eligible.findLast((handoff) => handoff.strategy === "delta_since_target_last_seen")
  );
}

/** The newest written summary that starts where `handoff` does and still describes the thread. */
function previousSummary(
  handoff: HandoffWithHistory,
  stored: ReadonlyArray<OrchestrationV2ContextHandoff>,
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2ContextHandoff | undefined {
  if (handoff.strategy !== "full_thread_summary") return undefined;
  let latest: OrchestrationV2ContextHandoff | undefined;
  for (const candidate of stored) {
    const { from, to } = candidate.coveredRunOrdinals;
    if (
      candidate.history?.summary !== "written" ||
      candidate.strategy !== "full_thread_summary" ||
      from !== handoff.coveredRunOrdinals.from ||
      to > handoff.coveredRunOrdinals.to ||
      (latest !== undefined && to < latest.coveredRunOrdinals.to) ||
      runs.some((run) => run.status === "rolled_back" && run.ordinal >= from && run.ordinal <= to)
    )
      continue;
    latest = candidate;
  }
  return latest;
}

/**
 * The login the thread moves to, on its cheap text model. It was picked for having room, its
 * session has just opened, and it receives this conversation whichever model sums it up.
 */
function summaryModel(
  input: HandoffSummaryInput<unknown>,
  providers: ReadonlyArray<ServerProvider>,
): ModelSelection {
  const { modelSelection } = input.run;
  const model = DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[input.driver];
  const models =
    providers.find((provider) => provider.instanceId === modelSelection.instanceId)?.models ?? [];
  const offered =
    models.length === 0 ||
    models.some((entry) => entry.slug === model && entry.supportsTextGeneration !== false);
  return model !== undefined && offered
    ? { instanceId: modelSelection.instanceId, model }
    : modelSelection;
}

const make = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  // Optional like the registry in turn start: the summary only loses the commit list without it.
  const gitDriver = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);

  /** Pages back from the newest item until `enough` or the runs' items end. Newest first. */
  const readTail = Effect.fn("ContextHandoffSummaryService.readTail")(function* (
    threadId: ThreadId,
    runIds: ReadonlyArray<RunId | null>,
    types: ReadonlyArray<OrchestrationV2TurnItem["type"]>,
    enough: (items: ReadonlyArray<OrchestrationV2TurnItem>) => boolean,
  ) {
    const items: OrchestrationV2TurnItem[] = [];
    let before: Pick<OrchestrationV2TurnItem, "ordinal" | "id"> | undefined;
    for (let page = 0; page < MAX_PAGES && !enough(items); page += 1) {
      const next = yield* projectionStore.getTurnItemTail(threadId, {
        runIds,
        types,
        limit: PAGE_SIZE,
        before,
      });
      items.push(...next);
      const oldest = next.at(-1);
      if (oldest === undefined || next.length < PAGE_SIZE) break;
      before = { ordinal: oldest.ordinal, id: oldest.id };
    }
    return items;
  });

  const readGit = Effect.fn("ContextHandoffSummaryService.readGit")(
    function* (cwd: string, since: DateTime.Utc) {
      const [status, upstream, log] = yield* Effect.all(
        [
          gitWorkflow.localStatus({ cwd }, { includeBranchChanges: false }),
          gitWorkflow.upstreamDivergence(cwd).pipe(Effect.orElseSucceed(() => null)),
          Option.isNone(gitDriver)
            ? Effect.succeed(null)
            : gitDriver.value
                .execute({
                  operation: "ContextHandoffSummaryService.commits",
                  cwd,
                  args: [
                    "-c",
                    "log.showSignature=false",
                    "log",
                    "--format=%h %s",
                    "--max-count=20",
                    `--since=${DateTime.formatIso(since)}`,
                  ],
                  maxOutputBytes: 16_000,
                  appendTruncationMarker: true,
                })
                .pipe(Effect.orElseSucceed(() => null)),
        ],
        { concurrency: 3 },
      );
      if (!status.isRepo) return undefined;
      return {
        branch: status.refName,
        uncommittedFiles: status.workingTree.fileCount ?? status.workingTree.files.length,
        upstream,
        commits: log === null ? null : log.stdout.split("\n").filter((line) => line.trim() !== ""),
      } satisfies HandoffRecordedFacts["git"];
    },
    // The summary is worth sending without them.
    (effect) =>
      effect.pipe(
        Effect.timeoutOption(GIT_TIMEOUT),
        Effect.map(Option.getOrUndefined),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () => Effect.undefined,
        ),
      ),
  );

  const readHistory = Effect.fn("ContextHandoffSummaryService.readHistory")(function* (
    handoff: HandoffWithHistory,
    input: HandoffSummaryInput<unknown>,
    budget: number,
  ) {
    const { thread, runs, turnItems } = yield* projectionStore.getThreadRecords(
      input.threadId,
      ["runs", "turnItems"],
      { turnItemTypes: ["user_message", "user_input_request"] },
    );
    const { from, to } = handoff.coveredRunOrdinals;
    const runsById = new Map(runs.map((run) => [run.id, run]));
    const coveredRuns = runs.filter(
      (run) => run.ordinal >= from && run.ordinal <= to && run.status !== "rolled_back",
    );
    const coveredRunIds = new Set(coveredRuns.map((run) => run.id));
    const wholeThread =
      handoff.strategy === "full_thread_summary" &&
      contextBoundaryOrdinal({ runs, turnItems }) === 0;
    const runIds = [...coveredRunIds, ...(wholeThread ? [null] : [])];

    // The extract already settled which items this move covers, visible ones only.
    const known = new Set<string>([
      ...handoff.history.messages.map((message) => message.itemId),
      ...(handoff.history.omittedItemIds ?? []),
    ]);
    const unlisted = new Map(
      handoff.history.omittedRuns?.map((run) => [run.runId, run.throughOrdinal]),
    );
    const isCovered = (item: OrchestrationV2TurnItem) =>
      known.has(item.id) ||
      (item.runId !== null &&
        (item.type === "compaction"
          ? coveredRunIds.has(item.runId)
          : item.ordinal <= (unlisted.get(item.runId) ?? -Infinity)));

    const previous = previousSummary(handoff, input.storedHandoffs, runs);
    const isNewer = (item: OrchestrationV2TurnItem) => {
      if (previous === undefined) return true;
      if (item.threadId !== input.threadId || item.runId === null) return false;
      const ordinal = runsById.get(item.runId)?.ordinal ?? 0;
      return (
        ordinal > previous.coveredRunOrdinals.to ||
        (ordinal === previous.coveredRunOrdinals.to && item.runId === previous.targetRunId)
      );
    };
    const enough = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
      const oldest = items.at(-1);
      if (oldest !== undefined && !isNewer(oldest)) return true;
      let size = 0;
      for (const item of items) size += handoffTranscriptEntry(item)?.text.length ?? 0;
      return size >= HANDOFF_TRANSCRIPT_CHARS / 2;
    };
    const conversation = yield* readTail(input.threadId, runIds, CONVERSATION_TYPES, enough);
    const tools = yield* readTail(input.threadId, runIds, TOOL_TYPES, enough);
    const inherited = wholeThread ? yield* readInheritedHandoffItems(projectionStore, thread) : [];
    const inheritedItems = inherited.flatMap((item) => ("unread" in item ? [] : [item]));
    const inheritedRequests = yield* Effect.forEach(
      new Set(inheritedItems.filter(isStoredAnswer).map((item) => item.threadId)),
      (threadId) =>
        projectionStore.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["user_input_request"],
        }),
    );
    const items = attributeAnswers([
      ...inheritedRequests.flatMap((records) => records.turnItems),
      ...inheritedItems,
      ...[...turnItems, ...conversation, ...tools].toSorted(
        (a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      ),
    ]).filter(isCovered);

    const changedPaths = (item: OrchestrationV2TurnItem) =>
      item.type !== "file_change"
        ? []
        : item.changes?.length
          ? item.changes.map((change) => change.path)
          : [item.fileName];
    const fileChanges = yield* readTail(
      input.threadId,
      runIds,
      ["file_change"],
      (read) => new Set(read.flatMap(changedPaths)).size >= MAX_CHANGED_FILES_READ,
    );

    const extracted = new Map(
      handoff.history.messages.map((message) => [message.itemId, message.text]),
    );
    const excerptChars = Math.min(MAX_EXCERPT_CHARS, Math.floor(budget / 8));
    const candidates = items.flatMap((item): HandoffHistoryCandidate[] => {
      const message = providerHandoffMessage(item, runsById, attachmentsDir);
      if (message === null) return [];
      // The extract may hold this text with its references resolved for the new session.
      const text = isStoredAnswer(item) ? undefined : extracted.get(item.id);
      return [
        {
          item,
          message: {
            ...message,
            text: text ?? message.text,
            ...attachedContext(item, excerptChars),
          },
        },
      ];
    });
    return {
      thread,
      known,
      previous,
      items,
      newItems: items.filter(isNewer),
      candidates,
      changedFiles: [...new Set(fileChanges.filter(isCovered).flatMap(changedPaths))],
    };
  });

  const write = Effect.fn("ContextHandoffSummaryService.write")(function* (
    handoff: HandoffWithHistory,
    input: HandoffSummaryInput<unknown>,
    budget: number,
  ) {
    const history = yield* readHistory(handoff, input, budget);
    const providers = Option.isNone(providerRegistry)
      ? []
      : yield* providerRegistry.value.getProviders;
    const limit = Math.min(MAX_SUMMARY_BYTES, Math.floor(budget / 4));
    const previousText = history.previous?.summaryText.split(`\n\n${RECORDED_FACTS_HEADING}`)[0];
    const transcript = formatHandoffTranscript(
      history.newItems.flatMap((item) => handoffTranscriptEntry(item) ?? []),
    );
    const writeSummary = Effect.gen(function* () {
      if (previousText !== undefined && transcript === "") return previousText;
      const generated = yield* (
        textGeneration.generateHandoffSummary?.({
          cwd: input.cwd,
          transcript,
          previousSummary: previousText,
          maxWords: Math.min(MAX_WORDS, Math.floor(limit / 12)),
          modelSelection: summaryModel(input, providers),
          projectId: history.thread.projectId,
        }) ?? Effect.die(new Error("Text generation cannot write handoff summaries."))
      );
      return renderHandoffSummary(
        generated,
        history.items.flatMap((item) => handoffTranscriptEntry(item) ?? []),
        limit,
      );
    });
    const [summary, git] = yield* Effect.all(
      [writeSummary, readGit(input.cwd, history.thread.createdAt)],
      { concurrency: 2 },
    );
    const bytes = Buffer.byteLength(summary);
    if (bytes > limit) return yield* new HandoffSummaryTooLongError({ bytes, budget });

    const facts = formatRecordedFacts(
      {
        changedFiles: history.changedFiles,
        ...(git === undefined ? {} : { git }),
        backgroundWork: input.providerThreads
          .filter((thread) => handoff.fromProviderThreadIds.includes(thread.id))
          .flatMap((thread) => thread.pendingBackgroundTasks ?? [])
          .map((task) => `${task.kind.replaceAll("_", " ")}: ${task.description ?? task.taskId}`),
      },
      Math.min(MAX_FACTS_BYTES, Math.floor(budget / 8)),
    );
    const summaryText = `${summary}\n\n${facts}`;
    const summaryBytes = Buffer.byteLength(summaryText);
    const exchangeBytes = Math.min(MAX_EXCHANGE_BYTES, Math.floor(budget * 0.15));
    const messages = selectVerbatimHistory({
      candidates: history.candidates,
      userBytes: Math.min(
        MAX_USER_BYTES,
        Math.floor(budget / 2),
        Math.max(0, budget - summaryBytes - exchangeBytes - FRAMING_BYTES),
      ),
      exchangeBytes,
    });
    const kept = new Set<string>(messages.map((message) => message.itemId));
    const omittedItemIds = [
      ...(handoff.history.omittedItemIds ?? []),
      ...handoff.history.messages.map((message) => message.itemId),
    ].filter((id) => !kept.has(id));
    const items = handoff.history.messages.length + handoff.history.omittedItems;
    const { messages: extracted, omittedItems, omittedItemIds: unextracted } = handoff.history;
    return {
      ...handoff,
      summaryText,
      history: {
        ...handoff.history,
        messages,
        omittedItemIds,
        omittedItems: Math.max(omittedItemIds.length, items - messages.length),
        summary: "written" as const,
        extract: { messages: extracted, omittedItems, omittedItemIds: unextracted },
      },
      updatedAt: yield* DateTime.now,
    } satisfies OrchestrationV2ContextHandoff;
  });

  const writeOrFail = Effect.fn("ContextHandoffSummaryService.writeOrFail")(function* (
    handoff: HandoffWithHistory,
    input: HandoffSummaryInput<unknown>,
    budget: number,
  ) {
    // Detached, so a provider process that is slow to stop cannot hold the turn past the deadline.
    const exit = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const fiber = yield* restore(write(handoff, input, budget)).pipe(Effect.forkDetach);
        return yield* restore(Fiber.await(fiber).pipe(Effect.timeoutOption(DEADLINE))).pipe(
          Effect.ensuring(Fiber.interrupt(fiber).pipe(Effect.forkDetach)),
        );
      }),
    );
    if (Option.isSome(exit) && Exit.isSuccess(exit.value)) return exit.value.value;

    const error = Option.isNone(exit)
      ? undefined
      : Exit.isFailure(exit.value)
        ? Cause.squash(exit.value.cause)
        : undefined;
    yield* Effect.logWarning("Handing over an extract because no summary could be written", {
      threadId: input.threadId,
      runId: input.run.id,
      reason:
        error === undefined
          ? "timed_out"
          : Predicate.hasProperty(error, "_tag")
            ? String(error._tag)
            : "unexpected",
    });
    return {
      ...handoff,
      history: { ...handoff.history, summary: "failed" as const },
      updatedAt: yield* DateTime.now,
    };
  });

  const prepare: ContextHandoffSummaryService["Service"]["prepare"] = Effect.fn(
    "ContextHandoffSummaryService.prepare",
  )(function* (input) {
    const handoff = handoffToSummarize(input);
    if (handoff === undefined) return undefined;
    const budgetFor = yield* input.budget;
    const pending = input.handoffs.flatMap((candidate) => candidate.history ?? []);
    const extract = selectHistory({
      // Delivery adds attached context only where room is left, so it never decides this.
      messages: pending.flatMap((history) =>
        history.messages.map(
          ({ attachedComments: _, attachedExcerpts: __, ...message }) => message,
        ),
      ),
      coverage: pending.map((history) => history.coverage).join("\n"),
      budget: budgetFor(false),
    });
    if (
      handoff.history.omittedItems === 0 &&
      extract.omittedItems === 0 &&
      historyCost(extract.messages, extract.context) <= budgetFor(false)
    )
      return undefined;
    const budget = budgetFor(true);
    return budget < MIN_BUDGET ? undefined : writeOrFail(handoff, input, budget);
  });

  return ContextHandoffSummaryService.of({ prepare });
});

export const layer = Layer.effect(ContextHandoffSummaryService, make);
