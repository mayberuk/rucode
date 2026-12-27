import {
  CoordinatorError,
  IsoDateTime,
  MessageId,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadTimelineItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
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
import { McpSchema, Tool } from "effect/ai";

import * as Registry from "../../../coordinator/CoordinatorRegistry.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import type * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { threadWorkspaceRoot } from "../../../project/threadWorkspaceRoot.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestratorMcpService } from "../../OrchestratorMcpService.ts";
import { coordinatorService, requireRole } from "./callerRole.ts";

const NOTE_MAX_CHARS = 6000;
const COMPASS_MAX_BYTES = 12 * 1024;
const EXCHANGES_MAX_BYTES = 16 * 1024;
const EXCHANGE_COUNT = 5;
const THREAD_PAGE_LIMIT = 100;
const THREAD_MAX_PAGES = 5;
const ITEM_MAX_CHARS = 20_000;
const RETRY_AFTER_MS = 60_000;
/** The longest cache window there is, so a guess from it never sends before the cache lapses. */
const LONGEST_WINDOW_MS = 60 * 60_000;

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
    "Plan a fresh session for this thread. Write a note for your successor; at-cache-lapse sends it once the prompt cache has lapsed, so the swap never re-pays for the old context, and now sends it at once. The fresh session also gets the compass file you name and your last five exchanges with Biruk, verbatim. Arming again replaces the plan; pass cancel: true to drop it. The plan is held in memory, so a server restart drops it.",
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
  readonly compass: {
    readonly path: string;
    readonly text: string;
    readonly truncated: boolean;
  } | null;
  readonly exchanges: ReadonlyArray<Exchange>;
  readonly now: Date;
}): string {
  const sections: Array<string> = [
    "RuCode coordinator handover: this is a fresh session in the same thread; your earlier context is gone.\n" +
      "Call coordinator_overview and coordinator_handover_context before anything else: they hold the live state, which this message does not.",
  ];
  if (parts.note.trim() !== "") sections.push(`## Your handover note\n${parts.note}`);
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

const groupExchanges = (items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>) => {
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
  const [threads = "", calls = ""] = note.split("\nStanding order:", 1)[0]!.split("\nCalls:", 2);
  return (
    (threads.match(/^- .*\): /gm)?.length ?? 0) +
    (calls.match(/ \((?:waits-for-you|to-review)\)$/gm)?.length ?? 0)
  );
}

interface Armed {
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
  readonly retry: boolean;
  readonly sendAt: number;
  /** An automatic handover goes out when this run ends. */
  readonly afterRunId?: RunId | undefined;
}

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
      readonly sendAt: IsoDateTime;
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
    let armed: Armed | null = null;
    let sequence = 0;
    let owner: ThreadId | null = null;
    let usedTokens: number | null = null;
    let handoverRun: RunId | null = null;
    let freshRun: RunId | null = null;
    // Set by a swap until a reading below the arm size: a session that starts large would loop.
    let heldSinceSwap = false;
    let lastTurn: number | null = null;
    let carriedOverItems: number | null = null;
    let boundaryMessageId: MessageId | null = null;
    const timer = yield* FiberHandle.make<void, never>();
    const lock = yield* Semaphore.make(1);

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

    const readExchanges = Effect.fn("CoordinatorHandover.readExchanges")(function* (state: Armed) {
      const items = new Map<number, OrchestratorMcpThreadTimelineItem>();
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
          if (item.sourceThreadId === state.threadId) items.set(item.position, item);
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
        return {
          rotation: armed !== null ? "armed" : handoverRun !== null ? "sent" : "idle",
          usedTokens,
          ...(armed === null && boundaryMessageId !== null ? { boundaryMessageId } : {}),
          carriedOverItems: armed === null ? carriedOverItems : armed.carriedOverItems,
        };
      });

    const selectOwner = Effect.fn("CoordinatorHandover.selectOwner")(function* (
      threadId: ThreadId,
    ) {
      if (owner === threadId) return;
      yield* FiberHandle.clear(timer);
      owner = threadId;
      armed = null;
      handoverRun = null;
      freshRun = null;
      heldSinceSwap = false;
      lastTurn = null;
      usedTokens = null;
      carriedOverItems = null;
      boundaryMessageId = null;
    });

    const send = Effect.fn("CoordinatorHandover.send")(function* (state: Armed) {
      const exchanges = yield* readExchanges(state);
      const message = renderHandoverMessage({
        note: state.note,
        compass: state.compass,
        exchanges,
        now: state.compass?.readAt ?? dateOf(yield* Clock.currentTimeMillis),
      });
      if (!(yield* state.service.isCoordinatorThread(state.threadId))) return null;
      return yield* orchestrator.sendToThread(state.scope, {
        threadId: state.threadId,
        message,
        mode: "queue",
        freshContext: true,
        clientRequestId: `coordinator-handover-${state.token}`,
      });
    });

    const deliver = Effect.fn("CoordinatorHandover.deliver")(function* (state: Armed) {
      const result = yield* send(state).pipe(Effect.result);
      armed = null;
      if (result._tag === "Success") {
        if (result.success !== null) {
          handoverRun = result.success.runId ?? null;
          freshRun = handoverRun;
          heldSinceSwap = true;
          carriedOverItems = state.carriedOverItems;
          boundaryMessageId = result.success.messageId;
        }
        return result.success?.messageId ?? null;
      }
      if (!state.retry) {
        armed = {
          ...state,
          retry: true,
          sendAt: (yield* Clock.currentTimeMillis) + RETRY_AFTER_MS,
        };
      }
      yield* Effect.logWarning(
        state.retry
          ? "The coordinator handover could not be sent; giving up."
          : "The coordinator handover could not be sent; retrying once.",
        { error: result.failure },
      );
      return null;
    });

    const fireAtLapse = Effect.fn("CoordinatorHandover.fireAtLapse")(function* (token: string) {
      while (true) {
        if (armed?.token !== token) return;
        const delay = armed.sendAt - (yield* Clock.currentTimeMillis);
        if (delay > 0) yield* Effect.sleep(Duration.millis(delay));
        yield* lock.withPermit(
          Effect.gen(function* () {
            if (armed?.token !== token) return;
            const now = yield* Clock.currentTimeMillis;
            if (armed.sendAt > now) return;
            if (!armed.retry) {
              const lapse = yield* windowSendAt(armed.service, armed.threadId);
              if (lapse !== null && lapse > now) {
                armed = { ...armed, sendAt: lapse };
                return;
              }
            }
            yield* deliver(armed);
          }),
        );
      }
    });

    const schedule = Effect.fn("CoordinatorHandover.schedule")(function* (
      state: Armed,
      when: ArmInput["when"],
    ): Effect.fn.Return<CoordinatorHandoverResult> {
      yield* FiberHandle.clear(timer);
      armed = state;
      const messageId = when === "now" ? yield* deliver(state) : null;
      if (armed !== null) yield* FiberHandle.run(timer, fireAtLapse(state.token));
      return {
        armed: armed !== null,
        sendAt: iso(armed?.sendAt ?? state.sendAt),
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
          return yield* schedule(
            {
              token: `${nowMs}-${++sequence}`,
              threadId: caller.threadId,
              scope,
              service,
              note: input.note,
              compass,
              carriedOverItems: null,
              retry: false,
              sendAt,
            },
            input.when,
          );
        }),
      );
    });

    const cancel = Effect.fn("CoordinatorHandover.cancel")(function* () {
      yield* requireRole("coordinator");
      yield* lock.withPermit(
        Effect.gen(function* () {
          yield* FiberHandle.clear(timer);
          armed = null;
        }),
      );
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

      const armFor = Effect.fn("CoordinatorHandover.armFor")(function* (
        threadId: ThreadId,
        note: string,
        afterRunId: RunId | undefined,
      ) {
        const shell = yield* threads.getThreadShell(threadId);
        if (shell === null) return;
        const now = yield* Clock.currentTimeMillis;
        const namespace = `coordinator-handover:${threadId}`;
        const state: Armed = {
          token: `${now}-${++sequence}`,
          threadId,
          scope: {
            environmentId: yield* environment.value.getEnvironmentId,
            requestNamespace: namespace,
            thread: {
              threadId,
              providerSessionId: namespace,
              providerInstanceId: shell.providerInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            coordinatorRole: "coordinator",
            issuedAt: now,
          },
          service,
          note,
          compass: null,
          sendAt: now,
          retry: false,
          carriedOverItems: listedItems(note),
          afterRunId,
        };
        // With no run to wait for, the queued send still lands behind the running turn.
        if (afterRunId === undefined) yield* schedule(state, "now");
        else armed = state;
      });

      const observe = Effect.fn("CoordinatorHandover.observe")(function* (
        change: Extract<
          Registry.RegistryChange,
          { kind: "coordinator-context" | "coordinator-run-ended" }
        >,
      ) {
        if (change.kind === "coordinator-run-ended") {
          if (owner !== change.threadId) return;
          if (handoverRun === change.runId) {
            // It ended without reporting a turn, so no fresh session is known to exist.
            handoverRun = null;
            heldSinceSwap = false;
            carriedOverItems = null;
            boundaryMessageId = null;
          } else if (armed !== null && !armed.retry && armed.afterRunId === change.runId) {
            yield* schedule({ ...armed, sendAt: yield* Clock.currentTimeMillis }, "now");
          }
          return;
        }
        const { threadId, turnStartedAt } = change;
        const started = turnStartedAt === null ? NaN : Date.parse(turnStartedAt);
        if (!Number.isFinite(started) || started < startedAt) return;
        if (!(yield* service.isCoordinatorThread(threadId))) return;
        yield* selectOwner(threadId);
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
        const capacity = limit != null && limit > 0 ? limit : Infinity;
        const belowArm = usedTokens < 150000 && usedTokens * 100 < capacity * 60;
        if (belowArm) heldSinceSwap = false;
        if (armed !== null) {
          if (armed.retry) return;
          if (armed.carriedOverItems === null) {
            // A hand-armed handover waits for its lapse unless the session is about to overflow.
            if (usedTokens >= 250000 || usedTokens * 100 >= capacity * 85) {
              yield* schedule({ ...armed, sendAt: yield* Clock.currentTimeMillis }, "now");
            }
          } else if (belowArm) {
            // Start fresh or a provider compaction already shrank the session; sending would wipe it again.
            armed = null;
          } else {
            armed = { ...armed, afterRunId: change.runId };
          }
          return;
        }
        // The turn a handover starts never ends in another one, or the two could chase each other.
        if (belowArm || heldSinceSwap) return;
        if (change.runId !== undefined && change.runId === freshRun) return;
        const { text } = yield* service.handoverContext({ kind: "thread", threadId });
        yield* armFor(threadId, text, change.runId);
      }, lock.withPermit);
      yield* Stream.runForEach(registry.value.changes, (change) =>
        change.kind === "coordinator-context" || change.kind === "coordinator-run-ended"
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
        armed === null ? null : { sendAt: iso(armed.sendAt), note: armed.note },
      ),
    });
  }),
);
