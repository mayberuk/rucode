import { IsoDateTime, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { CoordinatorError } from "@t3tools/contracts/coordinator";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadItem,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { readFact } from "@t3tools/shared/coordinator";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as Registry from "../../../coordinator/CoordinatorRegistry.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import type * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";
import { UNREADABLE_LOG } from "../../../coordinator/coordinatorLog.ts";
import { OnlyIfIdleSince } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as CoordinatorStore from "../../../persistence/CoordinatorStore.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { threadWorkspaceRoot } from "../../../project/threadWorkspaceRoot.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestratorMcpService } from "../../OrchestratorMcpService.ts";
import { coordinatorService, requireRole } from "./callerRole.ts";
import * as CoordinatorFreshStart from "./freshStart.ts";
import { readProblems } from "./overview.ts";
import { WakeRules } from "../../../coordinator/WakeRules.ts";
import * as WorkReading from "../../../promises/WorkReading.ts";

const NOTE_MAX_CHARS = 6000;
const COMPASS_MAX_BYTES = 12 * 1024;
const EXCHANGES_MAX_BYTES = 16 * 1024;
const EXCHANGE_COUNT = 5;
const THREAD_PAGE_LIMIT = 100;
const THREAD_MAX_PAGES = 5;
const ITEM_MAX_CHARS = 20_000;
/**
 * The longest cache window there is, so a guess from it never sends before the cache lapses. Also
 * how long a handover waits for a turn to end before it is sent in the middle of one.
 */
const LONGEST_WINDOW_MS = 60 * 60_000;
const DEFAULT_COMPACTION_LIMIT = 300_000;
const PREPARE_PERCENT = 75;
const DUE_PERCENT = 85;
// The handover note itself needs a turn before Claude compacts.
const FORCE_PERCENT = 95;
/** A fresh session rereads its notes, so size alone does not replace one younger than this. */
const SIZE_SPACING_MS = 30 * 60_000;
const SENT_FACT = "handoverSentAt";
/**
 * `true` while a due fresh start waits for the next message, so it costs no turn of its own; the
 * run's id once that run has read the handover and has not yet reported its session.
 */
const PENDING_FACT = "freshStartPending";
/** The message id of the last start that size forced out during a turn. */
const MID_TURN_FACT = "freshStartSentMidTurn";

export const CoordinatorHandoverInput = Schema.Union([
  Schema.Struct({
    note: Schema.String.check(Schema.isMaxLength(NOTE_MAX_CHARS)),
    compassPath: Schema.optionalKey(Schema.String),
    when: Schema.Literals(["at-cache-lapse", "now"]),
  }),
  Schema.Struct({ cancel: Schema.Literal(true) }),
]);
export type CoordinatorHandoverInput = typeof CoordinatorHandoverInput.Type;
type ArmInput = Extract<CoordinatorHandoverInput, { readonly when: unknown }>;

export const CoordinatorHandoverResult = Schema.Struct({
  armed: Schema.Boolean,
  sendAt: Schema.NullOr(IsoDateTime),
  sentMessageId: Schema.NullOr(MessageId),
});
export type CoordinatorHandoverResult = typeof CoordinatorHandoverResult.Type;

export const coordinatorHandoverTool = Tool.make("coordinator_handover", {
  description:
    "Plan a fresh session for this thread. Write a note for your successor; at-cache-lapse sends it once the prompt cache has lapsed, so the swap never re-pays for the old context, and now sends it once no turn is running. Called during a turn, now answers armed: end your turn to let it go. The fresh session also gets the compass file you name and your last five exchanges with Biruk, verbatim. Arming again replaces the plan; pass cancel: true to drop it. The plan is held in memory, so a server restart drops it.",
  parameters: CoordinatorHandoverInput,
  success: CoordinatorHandoverResult,
  failure: Schema.Union([CoordinatorError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Hand over to a fresh session")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const byteLength = (text: string) => new TextEncoder().encode(text).length;

const dateOf = (millis: number) => DateTime.toDate(DateTime.makeUnsafe(millis));

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis)) as IsoDateTime;

interface Exchange {
  readonly at: string;
  readonly person: string;
  readonly coordinator: string;
}

export function renderHandoverMessage(parts: {
  readonly note: string;
  /** What is open now; without it the message says which tools hold it. */
  readonly page?: string;
  readonly problems?: ReadonlyArray<string> | null;
  readonly openPieces?: number;
  readonly compass: {
    readonly path: string;
    readonly text: string;
    readonly truncated: boolean;
  } | null;
  readonly exchanges: ReadonlyArray<Exchange>;
  readonly now: Date;
  /** RuCode's record, or null where it could not be read. */
  readonly log?: string | null;
  /** Set when the message is written before the old session's turn has ended. */
  readonly midTurn?: boolean;
}): string {
  const page = parts.page ?? "";
  const hasPage = page !== "" && parts.problems !== null;
  const sections: Array<string> = [
    (parts.midTurn === true
      ? "RuCode coordinator handover. It was written during your last turn, so you are a fresh session in the same thread, or the same one after it compacted its context.\n"
      : "RuCode coordinator handover: this is a fresh session in the same thread; your earlier context is gone.\n") +
      (hasPage
        ? "What is open now is below; call coordinator_overview or coordinator_handover_context only for what this message counts as left out, or that you need in full.\n"
        : "Call coordinator_overview and coordinator_handover_context before anything else: they hold the live state, which this message does not.\n") +
      (parts.midTurn === true
        ? "A replaced session's background work stops with it, so"
        : "The old session's end stops its background work, so") +
      " check what is listed as left running and restart what you still need.",
  ];
  if (parts.midTurn === true) {
    sections.push(
      "## Written before the last turn ended\nThe last turn may have said more; read this thread's latest messages.",
    );
  }
  if (parts.note.trim() !== "") sections.push(`## Your handover note\n${parts.note}`);
  const problems = parts.problems ?? [];
  if (problems.length > 0) {
    sections.push(`## Problems\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
  }
  const pieces = parts.openPieces ?? 0;
  if (page !== "")
    sections.push(
      `## Open now\n${page}${pieces === 0 ? "" : `\nOpen initiative pieces: ${pieces}, in coordinator_overview part pieces.`}`,
    );
  const log = parts.log === null ? UNREADABLE_LOG : (parts.log ?? "");
  if (log !== "") sections.push(log);
  if (parts.compass !== null && parts.compass.text.trim() !== "") {
    const readAt = `${parts.now.toISOString().slice(11, 16)}Z`;
    const cut = parts.compass.truncated ? "\n[Cut at 12 KB; read the file for the rest.]" : "";
    sections.push(
      `## Compass (${parts.compass.path}, read ${readAt})\n${parts.compass.text}${cut}`,
    );
  }
  const blocks = parts.exchanges.map(
    (exchange) =>
      `[${exchange.at}] Biruk:\n${exchange.person}` +
      (exchange.coordinator === "" ? "" : `\n\nYou:\n${exchange.coordinator}`),
  );
  let first = 0;
  while (
    first < blocks.length - 1 &&
    byteLength(blocks.slice(first).join("\n\n")) > EXCHANGES_MAX_BYTES
  ) {
    first++;
  }
  const kept = blocks.slice(first);
  const newest = kept.at(-1);
  let newestCut = false;
  if (newest !== undefined && kept.length === 1) {
    const bytes = new TextEncoder().encode(newest);
    if (bytes.length > EXCHANGES_MAX_BYTES) {
      let end = EXCHANGES_MAX_BYTES;
      while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
      kept[0] = new TextDecoder().decode(bytes.subarray(0, end));
      newestCut = true;
    }
  }
  if (kept.length > 0) {
    const notes = [
      ...(first > 0 ? [`${first} earlier ${first === 1 ? "exchange" : "exchanges"} omitted`] : []),
      ...(newestCut ? ["newest exchange cut at 16 KB"] : []),
    ];
    const marker = notes.length > 0 ? `[${notes.join("; ")}]\n` : "";
    sections.push(`## Last exchanges with Biruk (verbatim)\n${marker}${kept.join("\n\n")}`);
  }
  return sections.join("\n\n");
}

const groupExchanges = (items: ReadonlyArray<OrchestratorMcpThreadReadItem>) => {
  const exchanges: Array<{ at: string; person: string; replies: Array<string> }> = [];
  let current: (typeof exchanges)[number] | null = null;
  for (const item of items.toSorted((left, right) => left.position - right.position)) {
    if (item.type === "user_message") {
      current =
        item.createdBy === "user"
          ? { at: item.updatedAt, person: item.text ?? "", replies: [] }
          : null;
      if (current !== null) exchanges.push(current);
    } else if (item.type === "assistant_message" && current !== null) {
      current.replies.push(item.text ?? "");
    }
  }
  return exchanges.map((exchange): Exchange => ({
    at: exchange.at,
    person: exchange.person,
    coordinator: exchange.replies.filter((reply) => reply !== "").join("\n\n"),
  }));
};

// The byte-capped note can omit items counted in its headings. Questions may span several lines.
function listedItems(note: string) {
  const [threads = "", calls = ""] = note.split("\nStanding orders:", 1)[0]!.split("\nCalls:", 2);
  return (
    (threads.match(/^- .*\): /gm)?.length ?? 0) +
    (calls.match(/ \((?:waits-for-you|to-review)\)$/gm)?.length ?? 0)
  );
}

interface Armed {
  /** The coordinator wrote this plan itself, so it gets its fresh session whatever happens. */
  readonly asked: boolean;
  /** Asked for by the agent or forced, so it is sent as a turn of its own. */
  readonly own: boolean;
  readonly token: string;
  readonly threadId: ThreadId;
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly service: CoordinatorService.CoordinatorService["Service"];
  readonly note: string;
  readonly compass: {
    readonly path: string;
    readonly text: string;
    readonly truncated: boolean;
    readonly readAt: Date;
  } | null;
  readonly carriedOverItems: number | null;
  /** Due, and waiting for the thread to have no turn; `sendAt` no longer counts. */
  readonly held: boolean;
  readonly sendAt: number;
  /** When a handover that size made due may go, if that had to wait for the last one's age. */
  readonly sizeDueAt: number | null;
}

/** When the armed handover goes out, unless it is already held for a turn to end. */
const nextSendAt = (state: Armed) => Math.min(state.sendAt, state.sizeDueAt ?? state.sendAt);

export class CoordinatorHandover extends Context.Service<
  CoordinatorHandover,
  {
    readonly arm: (
      input: ArmInput,
    ) => Effect.Effect<
      CoordinatorHandoverResult,
      CoordinatorError,
      McpInvocationContext.McpInvocationContext
    >;
    readonly cancel: () => Effect.Effect<
      CoordinatorHandoverResult,
      CoordinatorError,
      McpInvocationContext.McpInvocationContext
    >;
    readonly readRotation: typeof Registry.readRotation;
    readonly armed: Effect.Effect<{
      /** Null while the handover is due and waits for a turn to end. */
      readonly sendAt: IsoDateTime | null;
      readonly note: string;
    } | null>;
  }
>()("t3/mcp/toolkits/coordinator/handover/CoordinatorHandover") {}

const unreadable = (detail: string) =>
  new CoordinatorError({ reason: "source_unreadable", detail });

export const layer = Layer.effect(
  CoordinatorHandover,
  Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    const orchestrator = yield* OrchestratorMcpService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* Config.option(Config.String("HOME")).pipe(
      Effect.map(Option.filter((value: string) => value !== "")),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const rules = yield* Effect.serviceOption(WakeRules);
    const work = yield* Effect.serviceOption(WorkReading.WorkReading);
    // Captured here: a claimed run asks for its handover from a fiber without them.
    const overviewServices = Context.mergeAll(
      Option.isSome(rules) ? Context.make(WakeRules, rules.value) : Context.empty(),
      Option.isSome(work) ? Context.make(WorkReading.WorkReading, work.value) : Context.empty(),
    );
    let armed: Armed | null = null;
    let sequence = 0;
    let owner: ThreadId | null = null;
    let usedTokens: number | null = null;
    let handoverRun: RunId | null = null;
    let freshRun: RunId | null = null;
    let heldSince: number | null = null;
    let missedTurnEnd = false;
    let lastTurn: number | null = null;
    let carriedOverItems: number | null = null;
    let boundaryMessageId: MessageId | null = null;
    let lastSentAt: number | null = null;
    let sentAtBefore: number | null = null;
    let midTurnSent: MessageId | null = null;
    let memoryMark: { readonly threadId: ThreadId; readonly value: boolean | RunId } | null = null;
    const store = yield* Effect.serviceOption(CoordinatorStore.CoordinatorStore);
    const timer = yield* FiberHandle.make<void, never>();
    const lock = yield* Semaphore.make(1);

    const forget = () => {
      armed = null;
      heldSince = null;
      missedTurnEnd = false;
    };
    const overdue = (now: number) => heldSince !== null && now - heldSince >= LONGEST_WINDOW_MS;
    const disarm = FiberHandle.clear(timer).pipe(Effect.andThen(Effect.sync(forget)));

    /** The directories a compass may live in: the thread's workspace and the coordinator's own folder. */
    const compassRoots = Effect.fn("CoordinatorHandover.compassRoots")(function* (
      threadId: ThreadId,
    ) {
      const workspace = yield* threadWorkspaceRoot(threadId).pipe(
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
        Effect.provideService(ProjectService.ProjectService, projects),
      );
      const candidates = [
        ...(workspace === undefined ? [] : [workspace]),
        ...Option.match(home, {
          onNone: () => [],
          onSome: (dir) => [path.join(dir, ".local", "share", "coordinator")],
        }),
      ];
      const roots: Array<string> = [];
      for (const candidate of candidates) {
        const root = yield* fs.realPath(candidate).pipe(Effect.option);
        if (Option.isSome(root)) roots.push(root.value);
      }
      return roots;
    });

    const readCompass = Effect.fn("CoordinatorHandover.readCompass")(function* (
      file: string,
      threadId: ThreadId,
      readAt: Date,
    ) {
      if (!path.isAbsolute(file)) {
        return yield* unreadable(`The compass path ${file} is not absolute.`);
      }
      const cannotRead = () => unreadable(`The compass file ${file} cannot be read.`);
      // Refuses a symlink or `..` that leaves the roots by judging the resolved path, and a sibling
      // such as /ws-evil by comparing whole path segments rather than a string prefix.
      const resolved = yield* fs.realPath(file).pipe(Effect.mapError(cannotRead));
      const roots = yield* compassRoots(threadId);
      const inside = roots.some(
        (root) =>
          resolved === root ||
          resolved.startsWith(root.endsWith(path.sep) ? root : root + path.sep),
      );
      if (!inside) {
        return yield* unreadable(
          `The compass file ${file} must be inside this thread's workspace or ~/.local/share/coordinator.`,
        );
      }
      const info = yield* fs.stat(resolved).pipe(Effect.mapError(cannotRead));
      if (info.type !== "File") return yield* unreadable(`The compass path ${file} is not a file.`);
      const bytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* fs.open(resolved);
          // One byte past the cap tells a file of exactly the cap from a longer one.
          const buffer = new Uint8Array(COMPASS_MAX_BYTES + 1);
          let filled = 0;
          while (filled < buffer.length) {
            const count = yield* handle.read(buffer.subarray(filled));
            if (count === 0) break;
            filled += count;
          }
          return buffer.subarray(0, filled);
        }),
      ).pipe(Effect.mapError(cannotRead));
      const truncated = bytes.length > COMPASS_MAX_BYTES;
      let end = Math.min(bytes.length, COMPASS_MAX_BYTES);
      // Back up to a character boundary so the cut never ends in half a character.
      while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
      return {
        path: file,
        text: new TextDecoder().decode(bytes.subarray(0, end)),
        truncated,
        readAt,
      };
    });

    /** When the cache lapses by the coordinator's own reading, or null while it is unknown. */
    const windowSendAt = Effect.fn("CoordinatorHandover.windowSendAt")(
      function* (service: CoordinatorService.CoordinatorService["Service"], threadId: ThreadId) {
        const snapshot = yield* service.snapshot({ kind: "thread", threadId });
        const now = dateOf(yield* Clock.currentTimeMillis);
        const reading = readFact(snapshot.cacheWindow, snapshot.sources, now);
        if (reading.kind === "unknown") return null;
        const { lapsesAt, lastModelCallAt } = reading.value;
        const at =
          lapsesAt !== null
            ? Date.parse(lapsesAt)
            : lastModelCallAt !== null
              ? Date.parse(lastModelCallAt) + LONGEST_WINDOW_MS
              : Number.NaN;
        return Number.isFinite(at) ? at : null;
      },
      Effect.orElseSucceed(() => null),
    );

    const readExchanges = Effect.fn("CoordinatorHandover.readExchanges")(function* (
      state: Pick<Armed, "scope" | "threadId">,
      startingRunId?: RunId,
    ) {
      const items = new Map<number, OrchestratorMcpThreadReadItem>();
      let before: number | undefined;
      for (let page = 0; page < THREAD_MAX_PAGES; page++) {
        const read = yield* orchestrator.readThread(state.scope, {
          threadId: state.threadId,
          view: "messages",
          limit: THREAD_PAGE_LIMIT,
          maxCharsPerItem: ITEM_MAX_CHARS,
          ...(before === undefined ? {} : { beforePosition: before }),
        });
        for (const item of read.items) {
          // The message that starts the fresh session follows the handover itself.
          if ((item.sourceThreadId ?? state.threadId) !== state.threadId) continue;
          if (startingRunId === undefined || item.runId !== startingRunId) {
            items.set(item.position, item);
          }
        }
        const earlier = read.earlierPosition ?? null;
        if (groupExchanges([...items.values()]).length >= EXCHANGE_COUNT || earlier === null) break;
        before = earlier;
      }
      return groupExchanges([...items.values()]).slice(-EXCHANGE_COUNT);
    });

    const readRotation: typeof Registry.readRotation = (threadId) =>
      Effect.sync(() => {
        if (owner !== threadId) return Registry.idleRotation;
        const due =
          armed !== null || (memoryMark?.threadId === threadId && memoryMark.value === true);
        return {
          rotation: due ? "armed" : handoverRun !== null ? "sent" : "idle",
          usedTokens,
          ...(!due && boundaryMessageId !== null ? { boundaryMessageId } : {}),
          carriedOverItems: armed === null ? carriedOverItems : armed.carriedOverItems,
        };
      });

    const saveSentAt = Effect.fn("CoordinatorHandover.saveSentAt")(
      function* (threadId: ThreadId, sentAt: number | null) {
        lastSentAt = sentAt;
        if (Option.isNone(store)) return;
        yield* store.value.putFact({
          threadId,
          factKey: SENT_FACT,
          value: sentAt,
          source: "coordinator",
          observedAt: iso(yield* Clock.currentTimeMillis),
          budgetSeconds: null,
        });
      },
      Effect.catch((error) =>
        Effect.logWarning("Could not save when the coordinator handover was sent", { error }),
      ),
    );

    const readSentAt = Effect.fn("CoordinatorHandover.readSentAt")(
      function* (threadId: ThreadId) {
        if (Option.isNone(store)) return null;
        const facts = yield* store.value.getFacts(threadId);
        const value = facts.find((fact) => fact.factKey === SENT_FACT)?.value;
        return typeof value === "number" ? value : null;
      },
      Effect.catch((error) =>
        Effect.logWarning("Could not read when the coordinator handover was sent", { error }).pipe(
          Effect.as(null),
        ),
      ),
    );

    const saveMidTurn = Effect.fn("CoordinatorHandover.saveMidTurn")(
      function* (threadId: ThreadId, messageId: MessageId) {
        midTurnSent = messageId;
        if (Option.isNone(store)) return;
        yield* store.value.putFact({
          threadId,
          factKey: MID_TURN_FACT,
          value: messageId,
          source: "coordinator",
          observedAt: iso(yield* Clock.currentTimeMillis),
          budgetSeconds: null,
        });
      },
      Effect.catch((error) =>
        Effect.logWarning("Could not save which handover was sent during a turn", { error }),
      ),
    );

    const sentMidTurn = Effect.fn("CoordinatorHandover.sentMidTurn")(
      function* (claim: { readonly threadId: ThreadId; readonly messageId: MessageId }) {
        if (Option.isNone(store)) return midTurnSent === claim.messageId;
        const facts = yield* store.value.getFacts(claim.threadId);
        return facts.find((fact) => fact.factKey === MID_TURN_FACT)?.value === claim.messageId;
      },
      Effect.catch((error) =>
        Effect.logWarning("Could not read which handover was sent during a turn", { error }).pipe(
          Effect.as(false),
        ),
      ),
    );

    const readMark = Effect.fn("CoordinatorHandover.readMark")(
      function* (threadId: ThreadId) {
        if (Option.isNone(store)) {
          return memoryMark?.threadId === threadId ? memoryMark.value : false;
        }
        const facts = yield* store.value.getFacts(threadId);
        const value = facts.find((fact) => fact.factKey === PENDING_FACT)?.value;
        const mark = value === true ? true : typeof value === "string" ? (value as RunId) : false;
        memoryMark = { threadId, value: mark };
        return mark;
      },
      Effect.catch((error) =>
        Effect.logWarning("Could not read whether a coordinator fresh start is due", {
          error,
        }).pipe(Effect.as(false as const)),
      ),
    );
    const isPending = (threadId: ThreadId) =>
      Effect.map(readMark(threadId), (mark) => mark === true);

    const setMark = Effect.fn("CoordinatorHandover.setMark")(
      function* (threadId: ThreadId, value: boolean | RunId) {
        memoryMark = { threadId, value };
        if (Option.isNone(store)) return;
        yield* store.value.putFact({
          threadId,
          factKey: PENDING_FACT,
          value,
          source: "coordinator",
          observedAt: iso(yield* Clock.currentTimeMillis),
          budgetSeconds: null,
        });
      },
      Effect.catch((error) =>
        Effect.logWarning("Could not save whether a coordinator fresh start is due", { error }),
      ),
    );

    const selectOwner = Effect.fn("CoordinatorHandover.selectOwner")(function* (
      threadId: ThreadId,
    ) {
      if (owner === threadId) return;
      yield* disarm;
      owner = threadId;
      handoverRun = null;
      lastTurn = null;
      usedTokens = null;
      carriedOverItems = null;
      boundaryMessageId = null;
      lastSentAt = yield* readSentAt(threadId);
      sentAtBefore = null;
    });

    /** A person's queued message must run in the old session, or the fresh one takes it unread. */
    const threadTurn = Effect.fn("CoordinatorHandover.threadTurn")(
      function* (threadId: ThreadId, force: boolean) {
        const shell = yield* threads.getThreadShell(threadId);
        if (shell === null) return "none";
        if (shell.activeRunId !== null && !force) return "running";
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
          runStatuses: ["queued", "waiting"],
        });
        if (shell.activeRunId !== null) {
          const fresh = runs.filter((run) => run.status === "queued" && run.freshContext === true);
          if (fresh.length === 0) return "running";
          const messages = yield* threads.getMessagesById(
            threadId,
            fresh.map((run) => run.userMessageId),
          );
          // A person's fresh start is about to replace the session; a handover would do it twice.
          return fresh.some((run) => messages.get(run.userMessageId)?.scheduledTaskId === undefined)
            ? "next"
            : "running";
        }
        return runs.some((run) => run.queueHeld !== true) ? "next" : "none";
      },
      Effect.catch((error) =>
        Effect.logWarning("Could not read whether the coordinator has a turn", { error }).pipe(
          Effect.as("next" as const),
        ),
      ),
    );

    /** Problems are null where they could not be read, so the message asks for the overview instead. */
    const readPageProblems = (
      service: CoordinatorService.CoordinatorService["Service"],
      threadId: ThreadId,
    ) =>
      service.snapshot({ kind: "thread", threadId }).pipe(
        Effect.flatMap(readProblems),
        Effect.provide(overviewServices),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not read the problems for a handover", { cause }).pipe(
            Effect.as({ problems: null, openPieces: 0 }),
          ),
        ),
      );

    /** `idleSince` is null when the message goes out in the middle of a turn. */
    const send = Effect.fn("CoordinatorHandover.send")(function* (
      state: Armed,
      idleSince: DateTime.Utc | null,
    ) {
      const exchanges = yield* readExchanges(state);
      const log = yield* state.service
        .coordinatorLog({ kind: "thread", threadId: state.threadId })
        .pipe(
          Effect.map(({ text }) => text),
          Effect.catch((error) =>
            Effect.logWarning("Could not read the coordinator's log", { error }).pipe(
              Effect.as(null),
            ),
          ),
        );
      // Read now: what was open when the note was armed may be answered since.
      const page = yield* state.service
        .handoverContext({ kind: "thread", threadId: state.threadId })
        .pipe(
          Effect.map(({ text }) => text),
          // An automatic note is an older page; a written one is sent beside this either way.
          Effect.orElseSucceed(() => (state.asked ? "" : state.note)),
        );
      const message = renderHandoverMessage({
        log,
        note: state.asked ? state.note : "",
        page,
        ...(yield* readPageProblems(state.service, state.threadId)),
        compass: state.compass,
        exchanges,
        now: state.compass?.readAt ?? dateOf(yield* Clock.currentTimeMillis),
        midTurn: idleSince === null,
      });
      if (!(yield* state.service.isCoordinatorThread(state.threadId))) return null;
      return yield* orchestrator
        .sendToThread(state.scope, {
          threadId: state.threadId,
          message,
          mode: "queue",
          freshContext: true,
          clientRequestId: `coordinator-handover-${state.token}`,
        })
        .pipe(Effect.provideService(OnlyIfIdleSince, idleSince ?? undefined));
    });

    /** `force` sends in the middle of a turn, which ends the session's background work. */
    const sendOrHold = Effect.fn("CoordinatorHandover.sendOrHold")(function* (
      state: Armed,
      force: boolean,
    ) {
      const now = yield* Clock.currentTimeMillis;
      // A forced send stays one, however often it has to be retried.
      const held = { ...state, held: true, own: state.own || force };
      if (!held.own) {
        forget();
        yield* setMark(state.threadId, true);
        return null;
      }
      armed = held;
      heldSince ??= now;
      const turn = yield* threadTurn(state.threadId, force);
      if (turn !== "none" && !(force && turn === "running")) return null;
      const idleSince = turn === "running" ? null : DateTime.makeUnsafe(now);
      const result = yield* send(held, idleSince).pipe(Effect.result);
      if (result._tag === "Failure") {
        // The refusal is stored under this request id and would answer every later send of it.
        armed = { ...held, token: `${now}-${++sequence}` };
        yield* Effect.logWarning(
          "The coordinator handover could not be sent; keeping it until a later turn ends.",
          { error: result.failure },
        );
        return null;
      }
      // The timer's own fiber can be running this, so clearing the timer here would interrupt the send.
      forget();
      if (result.success === null) return null;
      if (!state.asked && idleSince === null) {
        yield* saveMidTurn(state.threadId, result.success.messageId);
      }
      // This session start serves any waiting one too.
      yield* setMark(state.threadId, false);
      handoverRun = result.success.runId ?? null;
      freshRun = handoverRun;
      carriedOverItems = state.carriedOverItems;
      boundaryMessageId = result.success.messageId;
      sentAtBefore = lastSentAt;
      yield* saveSentAt(state.threadId, now);
      return result.success.messageId;
    });

    const fireAtLapse = Effect.fn("CoordinatorHandover.fireAtLapse")(function* (token: string) {
      while (armed?.token === token && !armed.held) {
        const delay = nextSendAt(armed) - (yield* Clock.currentTimeMillis);
        if (delay > 0) yield* Effect.sleep(Duration.millis(delay));
        yield* lock.withPermit(
          Effect.gen(function* () {
            if (armed?.token !== token || armed.held) return;
            const now = yield* Clock.currentTimeMillis;
            // A size-due send that only waited for its spacing goes now, whatever the cache says.
            if (armed.sizeDueAt === null || armed.sizeDueAt > now) {
              if (armed.sendAt > now) return;
              const lapse = yield* windowSendAt(armed.service, armed.threadId);
              if (lapse !== null && lapse > now) {
                armed = { ...armed, sendAt: lapse };
                return;
              }
            }
            yield* sendOrHold(armed, false);
          }),
        );
      }
    });

    const schedule = Effect.fn("CoordinatorHandover.schedule")(function* (
      state: Armed,
      force = false,
    ): Effect.fn.Return<CoordinatorHandoverResult> {
      yield* FiberHandle.clear(timer);
      armed = state;
      const messageId = state.held ? yield* sendOrHold(state, force) : null;
      if (!state.held) yield* FiberHandle.run(timer, fireAtLapse(state.token));
      return {
        armed: armed !== null,
        sendAt: state.held && messageId === null ? null : iso(state.sendAt),
        sentMessageId: messageId,
      };
    });

    const arm = Effect.fn("CoordinatorHandover.arm")(function* (input: ArmInput) {
      const caller = yield* requireRole("coordinator");
      const service = yield* coordinatorService;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          const compass =
            input.compassPath === undefined
              ? null
              : yield* readCompass(input.compassPath, caller.threadId, dateOf(nowMs));
          const sendAt =
            input.when === "now"
              ? nowMs
              : ((yield* windowSendAt(service, caller.threadId)) ?? nowMs + LONGEST_WINDOW_MS);
          yield* selectOwner(caller.threadId);
          yield* setMark(caller.threadId, false);
          return yield* schedule({
            asked: true,
            own: true,
            token: `${nowMs}-${++sequence}`,
            threadId: caller.threadId,
            scope,
            service,
            note: input.note,
            compass,
            carriedOverItems: null,
            held: input.when === "now",
            sendAt,
            sizeDueAt: null,
          });
        }),
      );
    });

    const cancel = Effect.fn("CoordinatorHandover.cancel")(function* () {
      const caller = yield* requireRole("coordinator");
      yield* lock.withPermit(disarm.pipe(Effect.andThen(setMark(caller.threadId, false))));
      return { armed: false, sendAt: null, sentMessageId: null };
    });

    const registry = yield* Effect.serviceOption(Registry.CoordinatorRegistry);
    const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    const coordinator = yield* coordinatorService.pipe(Effect.option);
    if (Option.isSome(registry) && Option.isSome(environment) && Option.isSome(coordinator)) {
      const service = coordinator.value;
      const holder = yield* Registry.CoordinatorRotation;
      const previous = holder.read;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          holder.read = readRotation;
        }),
        () =>
          Effect.sync(() => {
            holder.read = previous;
          }),
      );

      const scopeFor = Effect.fnUntraced(function* (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
        now: number,
      ) {
        const namespace = `coordinator-handover:${threadId}`;
        const scope: McpInvocationContext.McpInvocationScope = {
          environmentId: yield* environment.value.getEnvironmentId,
          requestNamespace: namespace,
          thread: { threadId, providerSessionId: namespace, providerInstanceId },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          coordinatorRole: "coordinator",
          issuedAt: now,
        };
        return scope;
      });

      const handoverText = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
        const shell = yield* threads.getThreadShell(threadId);
        if (shell === null) return "";
        const now = yield* Clock.currentTimeMillis;
        const caller = { kind: "thread" as const, threadId };
        // The session is already being replaced, so a part that cannot be read is left out.
        const note = yield* service.handoverContext(caller).pipe(
          Effect.map(({ text }) => text),
          Effect.orElseSucceed(() => ""),
        );
        const log = yield* service.coordinatorLog(caller).pipe(
          Effect.map(({ text }) => text),
          Effect.orElseSucceed(() => null),
        );
        const scope = yield* scopeFor(threadId, shell.providerInstanceId, now);
        const exchanges = yield* readExchanges({ scope, threadId }, runId).pipe(
          Effect.orElseSucceed(() => []),
        );
        carriedOverItems = listedItems(note);
        return renderHandoverMessage({
          note: "",
          page: note,
          ...(yield* readPageProblems(service, threadId)),
          compass: null,
          exchanges,
          log,
          now: dateOf(now),
        });
      });

      const freshStart = yield* CoordinatorFreshStart.CoordinatorFreshStart;
      const before = { ...freshStart };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          freshStart.pending = Effect.fnUntraced(function* (threadId) {
            return (yield* service.isCoordinatorThread(threadId)) && (yield* isPending(threadId));
          });
          freshStart.claim = ({ threadId }) => freshStart.pending(threadId);
          freshStart.sentMidTurn = sentMidTurn;
          // A defect, so the caller logs it and the turn still starts.
          freshStart.text = ({ threadId, runId }) =>
            handoverText(threadId, runId).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (yield* isPending(threadId)) yield* setMark(threadId, runId);
                }),
              ),
              Effect.orDie,
            );
        }),
        () => Effect.sync(() => void Object.assign(freshStart, before)),
      );

      const armFor = Effect.fn("CoordinatorHandover.armFor")(function* (
        threadId: ThreadId,
        note: string,
        immediate: boolean,
        contextFull: boolean,
        expires: number | null,
        sizeDueAt: number | null,
      ) {
        const shell = yield* threads.getThreadShell(threadId);
        if (shell === null) return;
        const now = yield* Clock.currentTimeMillis;
        const sendAt = immediate
          ? now
          : (expires ?? (yield* windowSendAt(service, threadId)) ?? now + LONGEST_WINDOW_MS);
        yield* schedule(
          {
            token: `${now}-${++sequence}`,
            threadId,
            asked: false,
            own: false,
            scope: yield* scopeFor(threadId, shell.providerInstanceId, now),
            service,
            note,
            compass: null,
            sendAt,
            sizeDueAt,
            held: immediate,
            carriedOverItems: listedItems(note),
          },
          contextFull,
        );
      });

      const observe = Effect.fn("CoordinatorHandover.observe")(function* (
        change: Extract<
          Registry.RegistryChange,
          { readonly kind: `coordinator-${"context" | "run-stopped" | "run-ended" | "run-fresh"}` }
        >,
      ) {
        if (change.kind !== "coordinator-context") {
          if (change.kind === "coordinator-run-fresh") {
            // A run is reported at each of its updates; only its start replaces the session.
            if (freshRun === change.runId) return;
            freshRun = change.runId;
            if (owner === change.threadId && armed?.held && handoverRun !== change.runId)
              yield* disarm;
            const { handoverMessageId } = change;
            if (handoverMessageId === undefined) {
              // Any other fresh session serves a waiting start, whoever asked for it.
              if (yield* isPending(change.threadId)) yield* setMark(change.threadId, false);
              return;
            }
            yield* selectOwner(change.threadId);
            handoverRun = change.runId;
            boundaryMessageId = handoverMessageId;
            sentAtBefore = lastSentAt;
            yield* saveSentAt(change.threadId, yield* Clock.currentTimeMillis);
            return;
          }
          // The run that read the handover never got a session, so a later message still has to.
          if (
            change.kind === "coordinator-run-stopped" &&
            (yield* readMark(change.threadId)) === change.runId
          ) {
            yield* setMark(change.threadId, true);
          }
          if (owner !== change.threadId) return;
          if (change.kind === "coordinator-run-stopped" && handoverRun === change.runId) {
            handoverRun = null;
            carriedOverItems = null;
            boundaryMessageId = null;
            // It never started a session, so the wait still counts from the one before.
            yield* saveSentAt(change.threadId, sentAtBefore);
          }
          if (armed?.held) {
            yield* sendOrHold(armed, false);
            missedTurnEnd ||= overdue(yield* Clock.currentTimeMillis);
          }
          return;
        }
        const { threadId, turnStartedAt } = change;
        const started = turnStartedAt === null ? NaN : Date.parse(turnStartedAt);
        if (!Number.isFinite(started) || started < startedAt) return;
        if (!(yield* service.isCoordinatorThread(threadId))) return;
        yield* selectOwner(threadId);
        if ((yield* readMark(threadId)) === change.runId) yield* setMark(threadId, false);
        if (handoverRun !== null) {
          if (change.runId !== handoverRun) return;
          handoverRun = null;
          usedTokens = null;
        }
        if (lastTurn !== null && started < lastTurn) return;
        lastTurn = started;
        if (change.usedTokens === null) return;
        usedTokens = change.usedTokens;
        const limit = change.autoCompactThreshold ?? change.maxTokens;
        const capacity = limit != null && limit > 0 ? limit : DEFAULT_COMPACTION_LIMIT;
        const contextFull = usedTokens * 100 >= capacity * FORCE_PERCENT;
        const due = usedTokens * 100 >= capacity * DUE_PERCENT;
        const spacedUntil = (lastSentAt ?? Number.NEGATIVE_INFINITY) + SIZE_SPACING_MS;
        const waitUntil =
          due && !contextFull && (yield* Clock.currentTimeMillis) < spacedUntil
            ? spacedUntil
            : null;
        const immediate = due && waitUntil === null;
        const belowArm = usedTokens * 100 < capacity * PREPARE_PERCENT;
        if (yield* isPending(threadId)) {
          // A compaction already shrank the session; otherwise the pending start covers it.
          if (belowArm) yield* setMark(threadId, false);
          if (!contextFull) return;
        }
        const expiresAt = Date.parse(change.promptCacheExpiresAt ?? "");
        const expires = Number.isFinite(expiresAt) ? expiresAt : null;
        if (armed !== null) {
          // Start fresh or a provider compaction already shrank the session; sending would wipe it again.
          if (armed.carriedOverItems !== null && belowArm) {
            yield* disarm;
            return;
          }
          if (armed.held || immediate) {
            const now = yield* Clock.currentTimeMillis;
            // The hour can pass while the thread is idle; the next turn then still gets to end first.
            const waitedLong =
              overdue(now) && (missedTurnEnd || now - started >= LONGEST_WINDOW_MS);
            yield* schedule({ ...armed, held: true, sendAt: now }, contextFull || waitedLong);
          } else {
            if (armed.carriedOverItems !== null && expires !== null && expires > armed.sendAt) {
              armed = { ...armed, sendAt: expires };
            }
            if (armed.sizeDueAt !== waitUntil) yield* schedule({ ...armed, sizeDueAt: waitUntil });
          }
          return;
        }
        if (belowArm) return;
        const { text } = yield* service.handoverContext({ kind: "thread", threadId });
        yield* armFor(threadId, text, immediate, contextFull, expires, waitUntil);
      }, lock.withPermit);
      yield* Stream.runForEach(registry.value.changes, (change) =>
        change.kind === "coordinator-context" ||
        change.kind === "coordinator-run-stopped" ||
        change.kind === "coordinator-run-ended" ||
        change.kind === "coordinator-run-fresh"
          ? observe(change).pipe(
              Effect.catch((error) => Effect.logWarning("Coordinator rotation failed", { error })),
            )
          : Effect.void,
      ).pipe(Effect.forkScoped({ startImmediately: true }));
    }

    return CoordinatorHandover.of({
      arm,
      cancel,
      readRotation,
      armed: Effect.sync(() =>
        armed === null
          ? null
          : { sendAt: armed.held ? null : iso(nextSendAt(armed)), note: armed.note },
      ),
    });
  }),
);
