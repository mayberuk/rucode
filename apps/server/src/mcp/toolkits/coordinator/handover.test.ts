import { expect, it } from "@effect/vitest";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CoordinatorError } from "@t3tools/contracts/coordinator";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";

import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Registry from "../../../coordinator/CoordinatorRegistry.ts";
import { ServerEnvironment } from "../../../environment/ServerEnvironment.ts";
import * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";
import * as CoordinatorStore from "../../../persistence/CoordinatorStore.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import { OnlyIfIdleSince } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as CoordinatorFreshStart from "./freshStart.ts";
import { OrchestratorMcpService } from "../../OrchestratorMcpService.ts";
import {
  CoordinatorHandover,
  CoordinatorHandoverInput,
  coordinatorHandoverTool,
  layer,
  renderHandoverMessage,
} from "./handover.ts";

const T0 = Date.parse("2026-12-14T09:00:00.000Z");
const MINUTE = 60_000;
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const coordinatorThread = ThreadId.make("coord-1");
const overseenThread = ThreadId.make("driver-1");
const strangerThread = ThreadId.make("stranger-1");
const handoverRun = RunId.make("run:handover");
const sentMessageId = MessageId.make("handover-message-1");

const threadScope = (
  threadId: ThreadId,
  coordinatorRole?: "coordinator" | "overseen",
  subagent?: true,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("coordinator-environment"),
  requestNamespace: `session-${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...(subagent === undefined ? {} : { subagent }),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(),
  ...(coordinatorRole === undefined ? {} : { coordinatorRole }),
});

const coordinatorScope = threadScope(coordinatorThread, "coordinator");

interface Window {
  readonly lapsesAt: string | null;
  readonly lastModelCallAt: string | null;
}
interface SendCall {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly input: {
    readonly threadId: ThreadId;
    readonly message: string;
    readonly mode?: string;
    readonly freshContext?: boolean;
    readonly clientRequestId?: string;
  };
}
interface ReadCall {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly input: {
    readonly threadId: ThreadId;
    readonly view?: string;
    readonly beforePosition?: number;
  };
}
interface Page {
  readonly items: ReadonlyArray<ReturnType<typeof messageItem>>;
  readonly earlierPosition: number | null;
}

const messageItem = (
  position: number,
  type: "user_message" | "assistant_message",
  createdBy: "user" | "agent",
  text: string | null,
  sourceThreadId?: ThreadId,
) => ({
  position,
  // An agent's own read leaves out the source thread when it is the thread being read.
  ...(sourceThreadId === undefined ? {} : { sourceThreadId }),
  itemId: `item-${position}`,
  runId: null,
  messageId: null,
  createdBy,
  creationSource: null,
  type,
  status: "completed" as const,
  title: null,
  text,
  textTruncated: false,
  updatedAt: iso(T0 + position * 1000),
});

/** Two items per exchange, positions counted from `start`. */
const conversation = (
  start: number,
  exchanges: ReadonlyArray<{ readonly person: string; readonly replies: ReadonlyArray<string> }>,
) => {
  let position = start;
  return exchanges.flatMap((exchange) => [
    messageItem(position++, "user_message", "user", exchange.person),
    ...exchange.replies.map((reply) =>
      messageItem(position++, "assistant_message", "agent", reply),
    ),
  ]);
};

interface Files {
  readonly files?: Readonly<Record<string, Uint8Array | string>>;
  readonly directories?: ReadonlyArray<string>;
  /** Symlinks, as link path to the path it points at. */
  readonly links?: Readonly<Record<string, string>>;
}

const WORKSPACE = "/work";
const HOME = "/home/test";
const COORDINATOR_DIR = `${HOME}/.local/share/coordinator`;
const coordinatorProjectId = "project-coord";

const automaticNote =
  "Overseen threads: 2.\n- A (a): on-track, building\n- B (b): on-track, testing\nCalls: 1 wait for the person, 1 to review.\n- Proceed? (waits-for-you)\nStanding orders: 1, in your instructions.";
type Usage = Extract<Registry.RegistryChange, { kind: "coordinator-context" }>;

const makeHarness = (
  options: {
    readonly window?: Window | null;
    readonly failSends?: number;
    readonly pages?: (call: ReadCall["input"], index: number) => Page;
    /** The coordinator thread's workspace; null means the thread or its project is gone. */
    readonly workspace?: string | null;
    readonly worktreePath?: string | null;
    readonly fileSystem?: Layer.Layer<FileSystem.FileSystem>;
    readonly home?: string;
    /** Kept between two harnesses to stand for a server restart. */
    readonly store?: CoordinatorStore.CoordinatorStore["Service"];
  } & Files = {},
) =>
  Effect.gen(function* () {
    const window = yield* Ref.make<Window | null>(options.window ?? null);
    const failures = yield* Ref.make(options.failSends ?? 0);
    const attempts = yield* Queue.unbounded<SendCall>();
    const delivered: Array<SendCall> = [];
    const idleSinces: Array<number | null> = [];
    const reads: Array<ReadCall> = [];

    const changes = yield* PubSub.unbounded<Registry.RegistryChange>();
    const current = {
      id: coordinatorThread as ThreadId | null,
      contextReads: 0,
      failContext: false,
      missing: false,
      note: automaticNote,
      activeRunId: null as RunId | null,
      queuedRuns: [] as ReadonlyArray<{
        readonly status: "queued";
        readonly queueHeld?: boolean;
        readonly freshContext?: true;
        readonly userMessageId?: string;
      }>,
      log: "",
      failLog: false,
    };
    const refusedRequests = new Set<string | undefined>();
    const coordinator = {
      coordinatorLog: (caller: CoordinatorService.CoordinatorCaller) =>
        Effect.gen(function* () {
          expect(caller).toEqual({ kind: "thread", threadId: coordinatorThread });
          if (current.failLog)
            return yield* new CoordinatorError({ reason: "source_unreadable", detail: "offline" });
          return { text: current.log };
        }),
      handoverContext: (caller: CoordinatorService.CoordinatorCaller) =>
        Effect.gen(function* () {
          expect(caller).toEqual({ kind: "thread", threadId: coordinatorThread });
          current.contextReads++;
          if (current.failContext)
            return yield* new CoordinatorError({ reason: "source_unreadable", detail: "offline" });
          return { text: current.note };
        }),
      isCoordinatorThread: (threadId: ThreadId) => Effect.succeed(threadId === current.id),
      overseerOf: (threadId: ThreadId) =>
        Effect.succeed(
          threadId === overseenThread
            ? { threadId: coordinatorThread, title: "Coordinator" }
            : null,
        ),
      snapshot: (caller: CoordinatorService.CoordinatorCaller) =>
        caller.kind === "thread" && caller.threadId === coordinatorThread
          ? Ref.get(window).pipe(
              Effect.map((current) => ({
                sources: [],
                threads: [],
                spend: { value: null },
                profile: null,
                cacheWindow: {
                  value: current === null ? null : { windowSeconds: 3600, ...current },
                  source: "session-file",
                  observedAt: iso(T0),
                  budgetSeconds: null,
                },
              })),
            )
          : Effect.die(`snapshot called as ${JSON.stringify(caller)}`),
    };

    const orchestrator = {
      readThread: (scope: McpInvocationContext.McpInvocationScope, input: ReadCall["input"]) =>
        Effect.sync(() => {
          expect(scope.thread?.threadId).toBe(coordinatorThread);
          expect(input).toEqual({
            threadId: coordinatorThread,
            view: "messages",
            limit: 100,
            maxCharsPerItem: 20000,
            ...(input.beforePosition === undefined ? {} : { beforePosition: input.beforePosition }),
          });
          reads.push({ scope, input });
          const page = options.pages?.(input, reads.length - 1) ?? {
            items: [],
            earlierPosition: null,
          };
          return { ...page, nextPosition: null, hasMore: false } as never;
        }),
      sendToThread: (scope: McpInvocationContext.McpInvocationScope, input: SendCall["input"]) =>
        Effect.gen(function* () {
          expect(scope.thread?.threadId).toBe(coordinatorThread);
          expect(input).toMatchObject({
            threadId: coordinatorThread,
            mode: "queue",
            freshContext: true,
          });
          const idleSince = yield* OnlyIfIdleSince;
          const call = { scope, input };
          yield* Queue.offer(attempts, call);
          const remaining = yield* Ref.get(failures);
          // A refused command id stays refused, as its stored receipt is replayed.
          if (remaining > 0 || refusedRequests.has(input.clientRequestId)) {
            refusedRequests.add(input.clientRequestId);
            yield* Ref.set(failures, Math.max(0, remaining - 1));
            return yield* Effect.fail({
              _tag: "OrchestratorMcpFailure",
              code: "unavailable",
            } as never);
          }
          delivered.push(call);
          idleSinces.push(idleSince === undefined ? null : DateTime.toEpochMillis(idleSince));
          return { messageId: sentMessageId, runId: handoverRun } as never;
        }),
    };

    const compassBytesRead = { value: 0 };
    const workspace = options.workspace === undefined ? WORKSPACE : options.workspace;
    const known = new Set([
      ...(options.directories ?? []),
      ...Object.keys(options.files ?? {}),
      ...(workspace === null ? [] : [workspace]),
      ...(options.worktreePath === undefined || options.worktreePath === null
        ? []
        : [options.worktreePath]),
      COORDINATOR_DIR,
    ]);
    const posix = yield* Path.Path.pipe(Effect.provide(Path.layer));
    const realOf = (path: string) => {
      const normal = posix.normalize(path);
      for (const [link, target] of Object.entries(options.links ?? {})) {
        if (normal === link) return posix.normalize(target);
        if (normal.startsWith(`${link}/`)) {
          return posix.join(target, normal.slice(link.length));
        }
      }
      return normal;
    };
    const fileSystem =
      options.fileSystem ??
      FileSystem.layerNoop({
        realPath: (path) => {
          const real = realOf(path);
          return known.has(real)
            ? Effect.succeed(real)
            : Effect.fail(new Error("no such file") as never);
        },
        stat: (path) =>
          (options.directories ?? []).includes(path) || path === workspace
            ? Effect.succeed({ type: "Directory" } as never)
            : options.files?.[path] !== undefined
              ? Effect.succeed({ type: "File" } as never)
              : Effect.fail(new Error("no such file") as never),
        open: (path) => {
          const content = options.files?.[path];
          if (content === undefined) return Effect.fail(new Error("no such file") as never);
          const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
          let cursor = 0;
          return Effect.succeed({
            read: (buffer: Uint8Array) =>
              Effect.sync(() => {
                const count = Math.min(buffer.length, bytes.length - cursor);
                buffer.set(bytes.subarray(cursor, cursor + count));
                cursor += count;
                compassBytesRead.value += count;
                return count;
              }),
          } as never);
        },
      });

    const threads = {
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed(
          threadId === coordinatorThread && workspace !== null && !current.missing
            ? {
                providerInstanceId: ProviderInstanceId.make("codex"),
                projectId: coordinatorProjectId,
                worktreePath: options.worktreePath ?? null,
                activeRunId: current.activeRunId,
                activeProviderThreadId: "provider-thread-active",
              }
            : null,
        ),
      getMessagesById: () =>
        Effect.succeed(
          new Map([
            ["message:person", {}],
            ["message:schedule", { scheduledTaskId: "task:daily" }],
          ]),
        ),
      getThreadRecords: () => Effect.succeed({ runs: current.queuedRuns }),
    };
    const projects = {
      getById: () =>
        Effect.succeed(
          workspace === null ? Option.none() : Option.some({ workspaceRoot: workspace }),
        ),
    };

    const context = yield* Layer.build(
      layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Registry.CoordinatorRegistry)({
              changes: Stream.fromPubSub(changes),
              coordinatorThreadId: Effect.sync(() => current.id),
            }),
            Layer.mock(ServerEnvironment)({
              getEnvironmentId: Effect.succeed(coordinatorScope.environmentId),
            }),
            Layer.succeed(
              CoordinatorService.CoordinatorService,
              coordinator as unknown as CoordinatorService.CoordinatorService["Service"],
            ),
            Layer.succeed(
              OrchestratorMcpService,
              orchestrator as unknown as OrchestratorMcpService["Service"],
            ),
            Layer.succeed(
              ThreadManagementService.ThreadManagementService,
              threads as unknown as ThreadManagementService.ThreadManagementService["Service"],
            ),
            Layer.succeed(
              ProjectService.ProjectService,
              projects as unknown as ProjectService.ProjectService["Service"],
            ),
            fileSystem,
            Path.layer,
            options.store === undefined
              ? Layer.empty
              : Layer.succeed(CoordinatorStore.CoordinatorStore, options.store),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: options.home ?? HOME } })),
          ),
        ),
      ),
    );
    const handover = Context.get(context, CoordinatorHandover);

    const as = (scope: McpInvocationContext.McpInvocationScope) => {
      const provide = <A, E>(
        effect: Effect.Effect<A, E, McpInvocationContext.McpInvocationContext>,
      ) =>
        effect.pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(
            CoordinatorService.CoordinatorService,
            coordinator as unknown as CoordinatorService.CoordinatorService["Service"],
          ),
        );
      return {
        arm: (input: Parameters<typeof handover.arm>[0]) => provide(handover.arm(input)),
        cancel: () => provide(handover.cancel()),
      };
    };

    const usage = (usedTokens: number | null, fields: Partial<Usage> = {}) =>
      PubSub.publish(changes, {
        kind: "coordinator-context",
        threadId: coordinatorThread,
        usedTokens,
        promptCacheExpiresAt: iso(T0 + 10 * MINUTE),
        turnStartedAt: iso(T0),
        ...fields,
      }).pipe(Effect.andThen(TestClock.adjust(0)));
    const runChange = (
      kind: "coordinator-run-stopped" | "coordinator-run-ended" | "coordinator-run-fresh",
      runId: RunId,
      handoverMessageId?: MessageId,
    ) =>
      PubSub.publish(changes, {
        kind,
        threadId: coordinatorThread,
        runId,
        ...(handoverMessageId === undefined ? {} : { handoverMessageId }),
      }).pipe(Effect.andThen(TestClock.adjust(0)));
    /** A message starting a turn: its handover, when it is the one to start the fresh session. */
    const nextMessage = (runId: RunId = handoverRun) =>
      Effect.gen(function* () {
        const claim = { threadId: coordinatorThread, messageId: sentMessageId, runId };
        if (!(yield* CoordinatorFreshStart.claim(claim))) return null;
        const message = yield* CoordinatorFreshStart.text(claim);
        yield* runChange("coordinator-run-fresh", runId, sentMessageId);
        return message;
      });
    return {
      as,
      nextMessage,
      window,
      attempts,
      delivered,
      idleSinces,
      reads,
      compassBytesRead,
      armed: handover.armed,
      usage,
      runChange,
      current,
      rotation: Registry.readRotation(coordinatorThread),
    };
  });

const scenario = <A, E>(
  options: Parameters<typeof makeHarness>[0],
  body: (harness: Effect.Success<ReturnType<typeof makeHarness>>) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      return yield* body(yield* makeHarness(options));
    }),
  );

const lapseIn = (minutes: number): Window => ({
  lapsesAt: iso(T0 + minutes * MINUTE),
  lastModelCallAt: null,
});

const armLater = { note: "Resume the migration.", when: "at-cache-lapse" } as const;

const sentText = (call: SendCall | undefined) => call?.input.message ?? "";

it.effect("sends one fresh-context queue message after the lapse and not before", () =>
  scenario({ window: lapseIn(40) }, (h) =>
    Effect.gen(function* () {
      const coordinator = h.as(coordinatorScope);
      const result = yield* coordinator.arm(armLater);
      expect(result).toEqual({ armed: true, sendAt: iso(T0 + 40 * MINUTE), sentMessageId: null });

      yield* TestClock.adjust(40 * MINUTE - 1);
      expect(h.delivered).toHaveLength(0);
      expect(yield* Queue.size(h.attempts)).toBe(0);

      yield* TestClock.adjust(1);
      const call = yield* Queue.take(h.attempts);
      expect(call.scope).toBe(coordinatorScope);
      expect(call.input.threadId).toBe(coordinatorThread);
      expect(call.input.mode).toBe("queue");
      expect(call.input.freshContext).toBe(true);

      yield* TestClock.adjust(3 * 60 * MINUTE);
      expect(h.delivered).toHaveLength(1);
      expect(yield* Queue.size(h.attempts)).toBe(0);
      expect(yield* h.armed).toBeNull();
    }),
  ),
);

it.effect("delays the send when a newer model call moves the lapse later", () =>
  scenario({ window: lapseIn(40) }, (h) =>
    Effect.gen(function* () {
      yield* h.as(coordinatorScope).arm(armLater);
      yield* TestClock.adjust(10 * MINUTE);
      yield* Ref.set(h.window, lapseIn(100));

      yield* TestClock.adjust(31 * MINUTE);
      expect(h.delivered).toHaveLength(0);
      expect(yield* h.armed).toEqual({ sendAt: iso(T0 + 100 * MINUTE), note: armLater.note });

      yield* TestClock.adjust(59 * MINUTE - 1);
      expect(yield* Queue.size(h.attempts)).toBe(0);
      yield* TestClock.adjust(1);
      yield* Queue.take(h.attempts);

      yield* TestClock.adjust(3 * 60 * MINUTE);
      expect(h.delivered).toHaveLength(1);
    }),
  ),
);

it.effect("sends at the arming-time lapse when no model call moved it", () =>
  scenario({ window: lapseIn(40) }, (h) =>
    Effect.gen(function* () {
      yield* h.as(coordinatorScope).arm(armLater);
      yield* Ref.set(h.window, lapseIn(20));
      yield* TestClock.adjust(40 * MINUTE);
      yield* Queue.take(h.attempts);
      expect(h.delivered).toHaveLength(1);
    }),
  ),
);

it.effect("sends 60 minutes after the last model call when the lapse is unknown", () =>
  scenario({ window: { lapsesAt: null, lastModelCallAt: iso(T0 - 30 * MINUTE) } }, (h) =>
    Effect.gen(function* () {
      const result = yield* h.as(coordinatorScope).arm(armLater);
      expect(result.sendAt).toBe(iso(T0 + 30 * MINUTE));

      yield* TestClock.adjust(30 * MINUTE - 1);
      expect(yield* Queue.size(h.attempts)).toBe(0);
      yield* TestClock.adjust(1);
      yield* Queue.take(h.attempts);
      yield* TestClock.adjust(3 * 60 * MINUTE);
      expect(h.delivered).toHaveLength(1);
    }),
  ),
);

it.effect("sends 60 minutes from now when the window and the last model call are unknown", () =>
  scenario({ window: null }, (h) =>
    Effect.gen(function* () {
      const result = yield* h.as(coordinatorScope).arm(armLater);
      expect(result.sendAt).toBe(iso(T0 + 60 * MINUTE));

      yield* TestClock.adjust(60 * MINUTE - 1);
      expect(yield* Queue.size(h.attempts)).toBe(0);
      yield* TestClock.adjust(1);
      yield* Queue.take(h.attempts);
      yield* TestClock.adjust(3 * 60 * MINUTE);
      expect(h.delivered).toHaveLength(1);
    }),
  ),
);

it.effect("sends at once for when now and reports the message id", () =>
  scenario({ window: lapseIn(40) }, (h) =>
    Effect.gen(function* () {
      const result = yield* h.as(coordinatorScope).arm({ note: "Go now.", when: "now" });
      expect(result).toEqual({ armed: false, sendAt: iso(T0), sentMessageId });
      expect(h.delivered).toHaveLength(1);
      expect(h.delivered[0]?.input.freshContext).toBe(true);
      expect(h.delivered[0]?.input.mode).toBe("queue");
      expect(yield* h.armed).toBeNull();

      yield* TestClock.adjust(3 * 60 * MINUTE);
      expect(h.delivered).toHaveLength(1);
    }),
  ),
);

it.effect("arming twice sends once, with the second note", () =>
  scenario({ window: lapseIn(40) }, (h) =>
    Effect.gen(function* () {
      const coordinator = h.as(coordinatorScope);
      yield* coordinator.arm({ note: "First plan.", when: "at-cache-lapse" });
      yield* TestClock.adjust(5 * MINUTE);
      yield* coordinator.arm({ note: "Second plan.", when: "at-cache-lapse" });

      yield* TestClock.adjust(40 * MINUTE);
      const call = yield* Queue.take(h.attempts);
      expect(sentText(call)).toContain("Second plan.");
      expect(sentText(call)).not.toContain("First plan.");

      yield* TestClock.adjust(3 * 60 * MINUTE);
      expect(h.delivered).toHaveLength(1);
    }),
  ),
);

it.effect("cancel sends nothing and reports nothing armed", () =>
  scenario({ window: lapseIn(40) }, (h) =>
    Effect.gen(function* () {
      const coordinator = h.as(coordinatorScope);
      yield* coordinator.arm(armLater);
      expect(yield* coordinator.cancel()).toEqual({
        armed: false,
        sendAt: null,
        sentMessageId: null,
      });
      expect(yield* h.armed).toBeNull();

      yield* TestClock.adjust(3 * 60 * MINUTE);
      expect(h.delivered).toHaveLength(0);
      expect(yield* Queue.size(h.attempts)).toBe(0);
    }),
  ),
);

const refusal = <A>(effect: Effect.Effect<A, CoordinatorError>) =>
  Effect.flip(effect).pipe(Effect.map((error) => error.reason));

it.effect(
  "refuses a compass path that is not absolute, missing or a directory, and arms nothing",
  () =>
    scenario({ window: lapseIn(40), directories: ["/work/notes"] }, (h) =>
      Effect.gen(function* () {
        const coordinator = h.as(coordinatorScope);
        for (const compassPath of ["notes/compass.md", "/work/notes/missing.md", "/work/notes"]) {
          expect(yield* refusal(coordinator.arm({ ...armLater, compassPath }))).toBe(
            "source_unreadable",
          );
        }
        expect(yield* h.armed).toBeNull();

        yield* TestClock.adjust(3 * 60 * MINUTE);
        expect(h.delivered).toHaveLength(0);
      }),
    ),
);

const refusedCompass = (
  options: Parameters<typeof makeHarness>[0],
  compassPath: string,
  after: (h: Effect.Success<ReturnType<typeof makeHarness>>) => Effect.Effect<void> = () =>
    Effect.void,
) =>
  scenario({ window: lapseIn(40), ...options }, (h) =>
    Effect.gen(function* () {
      const reason = yield* refusal(h.as(coordinatorScope).arm({ ...armLater, compassPath }));
      expect(reason).toBe("source_unreadable");
      expect(yield* h.armed).toBeNull();
      yield* TestClock.adjust(3 * 60 * MINUTE);
      expect(h.delivered).toHaveLength(0);
      yield* after(h);
    }),
  );

const compassRead = (
  options: Parameters<typeof makeHarness>[0],
  compassPath: string,
  expected: string,
) =>
  scenario({ window: lapseIn(40), ...options }, (h) =>
    Effect.gen(function* () {
      yield* h.as(coordinatorScope).arm({ note: "n", compassPath, when: "now" });
      expect(sentText(h.delivered.at(-1))).toContain(expected);
    }),
  );

it.effect("reads a compass inside the thread's workspace", () =>
  compassRead(
    { files: { "/work/docs/compass.md": "In the workspace." } },
    "/work/docs/compass.md",
    "In the workspace.",
  ),
);

it.effect("reads a compass inside ~/.local/share/coordinator under the process home", () =>
  compassRead(
    { files: { [`${COORDINATOR_DIR}/COMPASS.md`]: "In the coordinator folder." } },
    `${COORDINATOR_DIR}/COMPASS.md`,
    "In the coordinator folder.",
  ),
);

it.effect("takes the home directory from the environment, not a fixed user", () =>
  compassRead(
    {
      home: "/srv/other",
      directories: ["/srv/other/.local/share/coordinator"],
      files: { "/srv/other/.local/share/coordinator/COMPASS.md": "Other home." },
    },
    "/srv/other/.local/share/coordinator/COMPASS.md",
    "Other home.",
  ),
);

it.effect("refuses a compass outside the workspace and the coordinator folder", () =>
  refusedCompass({ files: { "/etc/secret.md": "Secret." } }, "/etc/secret.md"),
);

it.effect("names the two allowed places when it refuses a compass outside them", () =>
  scenario({ window: lapseIn(40), files: { "/etc/secret.md": "Secret." } }, (h) =>
    Effect.gen(function* () {
      const error = yield* h
        .as(coordinatorScope)
        .arm({ ...armLater, compassPath: "/etc/secret.md" })
        .pipe(Effect.flip);
      expect(error.reason).toBe("source_unreadable");
      expect(error.detail).toContain("thread's workspace");
      expect(error.detail).toContain("~/.local/share/coordinator");
    }),
  ),
);

it.effect("refuses a .. path that resolves outside both roots", () =>
  refusedCompass({ files: { "/etc/secret.md": "Secret." } }, "/work/../etc/secret.md"),
);

it.effect("accepts a .. path that resolves inside the workspace", () =>
  compassRead(
    { files: { "/work/compass.md": "Inside." }, directories: ["/work/sub"] },
    "/work/sub/../compass.md",
    "Inside.",
  ),
);

it.effect("refuses a symlink inside the workspace that points outside both roots", () =>
  refusedCompass(
    { files: { "/etc/secret.md": "Secret." }, links: { "/work/link.md": "/etc/secret.md" } },
    "/work/link.md",
  ),
);

it.effect("accepts a symlink outside the roots when its real path is inside one", () =>
  compassRead(
    { files: { "/work/compass.md": "Linked in." }, links: { "/tmp/link.md": "/work/compass.md" } },
    "/tmp/link.md",
    "Linked in.",
  ),
);

it.effect("refuses a sibling directory whose name starts with the workspace's name", () =>
  refusedCompass({ files: { "/work-evil/compass.md": "Evil." } }, "/work-evil/compass.md"),
);

it.effect("refuses a sibling of ~/.local/share/coordinator that shares its name prefix", () =>
  refusedCompass(
    { files: { [`${COORDINATOR_DIR}-evil/COMPASS.md`]: "Evil." } },
    `${COORDINATOR_DIR}-evil/COMPASS.md`,
  ),
);

it.effect("compares against the real path of a workspace that is itself a symlink", () =>
  compassRead(
    {
      workspace: "/ws-link",
      directories: ["/real-ws"],
      links: { "/ws-link": "/real-ws" },
      files: { "/real-ws/compass.md": "Through the root link." },
    },
    "/ws-link/compass.md",
    "Through the root link.",
  ),
);

it.effect("uses the thread's worktree as its workspace when it has one", () =>
  Effect.gen(function* () {
    const options = {
      worktreePath: "/wt",
      files: { "/wt/compass.md": "In the worktree.", "/work/compass.md": "In the project." },
    };
    yield* compassRead(options, "/wt/compass.md", "In the worktree.");
    yield* refusedCompass(options, "/work/compass.md");
  }),
);

it.effect("still allows ~/.local/share/coordinator when the thread's workspace is gone", () =>
  Effect.gen(function* () {
    const options = {
      workspace: null,
      files: { "/work/compass.md": "Gone.", [`${COORDINATOR_DIR}/COMPASS.md`]: "Home only." },
    };
    yield* compassRead(options, `${COORDINATOR_DIR}/COMPASS.md`, "Home only.");
    yield* refusedCompass(options, "/work/compass.md");
  }),
);

it.effect("holds on a real file system for .. and symlinks that leave the roots", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "handover-" }));
      const workspace = `${base}/ws`;
      const evil = `${base}/ws-evil`;
      const home = `${base}/home`;
      const coordinatorDir = `${home}/.local/share/coordinator`;
      const outside = `${base}/outside`;
      for (const dir of [workspace, evil, coordinatorDir, outside, `${workspace}/sub`]) {
        yield* fs.makeDirectory(dir, { recursive: true });
      }
      yield* fs.writeFileString(`${workspace}/compass.md`, "Real workspace.");
      yield* fs.writeFileString(`${coordinatorDir}/COMPASS.md`, "Real home.");
      yield* fs.writeFileString(`${evil}/compass.md`, "Real evil.");
      yield* fs.writeFileString(`${outside}/secret.md`, "Real secret.");
      yield* fs.symlink(`${outside}/secret.md`, `${workspace}/to-secret.md`);
      yield* fs.symlink(outside, `${workspace}/to-outside`);
      yield* fs.symlink(`${workspace}/compass.md`, `${outside}/to-compass.md`);
      yield* fs.symlink(workspace, `${base}/ws-link`);

      const options = {
        fileSystem: Layer.succeed(FileSystem.FileSystem, fs),
        workspace,
        home,
      };
      yield* compassRead(options, `${workspace}/compass.md`, "Real workspace.");
      yield* compassRead(options, `${coordinatorDir}/COMPASS.md`, "Real home.");
      yield* compassRead(options, `${workspace}/sub/../compass.md`, "Real workspace.");
      yield* compassRead(options, `${outside}/to-compass.md`, "Real workspace.");
      yield* compassRead(options, `${base}/ws-link/compass.md`, "Real workspace.");
      yield* refusedCompass(options, `${outside}/secret.md`);
      yield* refusedCompass(options, `${workspace}/../outside/secret.md`);
      yield* refusedCompass(options, `${workspace}/to-secret.md`);
      yield* refusedCompass(options, `${workspace}/to-outside/secret.md`);
      yield* refusedCompass(options, `${evil}/compass.md`);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps the earlier handover when a later arm is refused", () =>
  scenario({ window: lapseIn(40) }, (h) =>
    Effect.gen(function* () {
      const coordinator = h.as(coordinatorScope);
      yield* coordinator.arm({ note: "Keep me.", when: "at-cache-lapse" });
      yield* coordinator.arm({ ...armLater, compassPath: "/work/missing.md" }).pipe(Effect.flip);

      yield* TestClock.adjust(40 * MINUTE);
      const call = yield* Queue.take(h.attempts);
      expect(sentText(call)).toContain("Keep me.");
    }),
  ),
);

it.effect("refuses callers that are not the coordinator thread, for arm and cancel", () =>
  scenario({ window: lapseIn(40) }, (h) =>
    Effect.gen(function* () {
      yield* h.as(coordinatorScope).arm(armLater);
      const outsiders = [
        threadScope(strangerThread),
        threadScope(overseenThread, "overseen"),
        threadScope(coordinatorThread, "coordinator", true),
        {
          ...threadScope(strangerThread),
          thread: undefined,
          client: { sessionId: "client-1", label: "Outside", access: "full-access" as const },
        } satisfies McpInvocationContext.McpInvocationScope,
      ];
      for (const scope of outsiders) {
        expect(yield* refusal(h.as(scope).arm({ ...armLater, when: "now" }))).toBe("grant_refused");
        expect(yield* refusal(h.as(scope).cancel())).toBe("grant_refused");
      }
      expect(h.delivered).toHaveLength(0);

      yield* TestClock.adjust(40 * MINUTE);
      const call = yield* Queue.take(h.attempts);
      expect(sentText(call)).toContain(armLater.note);
    }),
  ),
);

it.effect(
  "sends the note, the compass and the last five exchanges, and says to read live state",
  () =>
    scenario(
      {
        window: lapseIn(40),
        files: { "/work/compass.md": "North star: ship the toolkit." },
        pages: () => ({
          items: [
            ...conversation(0, [
              { person: "U1 oldest", replies: ["A1 oldest"] },
              { person: "U2 second", replies: ["A2 second"] },
              { person: "U3 third", replies: ["A3 first part", "A3 second part"] },
              { person: "U4 fourth", replies: ["A4 fourth"] },
            ]),
            messageItem(9, "user_message", "agent", "WAKE digest text"),
            messageItem(10, "assistant_message", "agent", "A-wake reply"),
            messageItem(11, "user_message", "user", "U5 fifth"),
            messageItem(12, "assistant_message", "agent", "A5 fifth"),
            messageItem(13, "user_message", "user", "U6 sixth"),
            messageItem(14, "assistant_message", "agent", "A6 sixth"),
            messageItem(15, "user_message", "user", "U7 inherited", ThreadId.make("parent-1")),
            messageItem(16, "user_message", "user", "U8 latest"),
            messageItem(17, "assistant_message", "agent", "A8 latest"),
          ],
          earlierPosition: null,
        }),
      },
      (h) =>
        Effect.gen(function* () {
          yield* h.as(coordinatorScope).arm({
            note: "Finish part 7, then merge.",
            compassPath: "/work/compass.md",
            when: "at-cache-lapse",
          });
          yield* TestClock.adjust(40 * MINUTE);
          const message = sentText(yield* Queue.take(h.attempts));

          expect(
            message.startsWith(
              "RuCode coordinator handover: this is a fresh session in the same thread; your earlier context is gone.\n",
            ),
          ).toBe(true);
          const secondLine = message.split("\n")[1] ?? "";
          expect(secondLine).toContain("coordinator_overview");
          expect(secondLine).toContain("coordinator_handover_context");
          expect(message).toContain("Finish part 7, then merge.");
          expect(message).toContain("North star: ship the toolkit.");
          expect(message).toContain("(/work/compass.md, read 09:00Z)");

          for (const kept of [
            "U3 third",
            "A3 first part\n\nA3 second part",
            "U4 fourth",
            "A4 fourth",
            "U5 fifth",
            "A5 fifth",
            "U6 sixth",
            "A6 sixth",
            "U8 latest",
            "A8 latest",
          ]) {
            expect(message).toContain(kept);
          }
          for (const left of [
            "U1 oldest",
            "A1 oldest",
            "U2 second",
            "A2 second",
            "WAKE digest text",
            "A-wake reply",
            "U7 inherited",
          ]) {
            expect(message).not.toContain(left);
          }
          expect(message.indexOf("U3 third")).toBeLessThan(message.indexOf("U8 latest"));

          const read = h.reads[0];
          expect(read?.scope).toBe(coordinatorScope);
          expect(read?.input.threadId).toBe(coordinatorThread);
          expect(read?.input.view).toBe("messages");
        }),
    ),
);

it.effect("pages back for earlier exchanges only while fewer than five are found", () =>
  scenario(
    {
      window: lapseIn(40),
      pages: (input) =>
        input.beforePosition === undefined
          ? {
              items: conversation(10, [
                { person: "U4", replies: ["A4"] },
                { person: "U5", replies: ["A5"] },
              ]),
              earlierPosition: 10,
            }
          : {
              items: conversation(0, [
                { person: "U1", replies: ["A1"] },
                { person: "U2", replies: ["A2"] },
                { person: "U3", replies: ["A3"] },
              ]),
              earlierPosition: null,
            },
    },
    (h) =>
      Effect.gen(function* () {
        yield* h.as(coordinatorScope).arm(armLater);
        yield* TestClock.adjust(40 * MINUTE);
        const message = sentText(yield* Queue.take(h.attempts));

        expect(h.reads.map((read) => read.input.beforePosition)).toEqual([undefined, 10]);
        for (const kept of ["U1", "U2", "U3", "U4", "U5", "A1", "A5"]) {
          expect(message).toContain(kept);
        }
      }),
  ),
);

it.effect("stops reading once the first page holds five exchanges", () =>
  scenario(
    {
      window: lapseIn(40),
      pages: () => ({
        items: conversation(
          20,
          [1, 2, 3, 4, 5].map((n) => ({ person: `U${n}`, replies: [`A${n}`] })),
        ),
        earlierPosition: 20,
      }),
    },
    (h) =>
      Effect.gen(function* () {
        yield* h.as(coordinatorScope).arm(armLater);
        yield* TestClock.adjust(40 * MINUTE);
        yield* Queue.take(h.attempts);
        expect(h.reads).toHaveLength(1);
      }),
  ),
);

it.effect("caps the compass at 12 KB on a character boundary and marks the cut", () =>
  scenario(
    {
      window: lapseIn(40),
      files: {
        // Lead bytes sit at odd offsets, so the 12288-byte cut falls inside a character.
        "/work/long.md": `a${"é".repeat(7000)}`,
        "/work/exact.md": "x".repeat(12288),
        "/work/over.md": "x".repeat(12289),
      },
    },
    (h) =>
      Effect.gen(function* () {
        const coordinator = h.as(coordinatorScope);
        const send = (compassPath: string) =>
          coordinator
            .arm({ note: "n", compassPath, when: "now" })
            .pipe(Effect.andThen(Effect.sync(() => sentText(h.delivered.at(-1)))));

        const long = yield* send("/work/long.md");
        expect(long).toContain(`a${"é".repeat(6143)}\n`);
        expect(long).not.toContain("é".repeat(6144));
        expect(long).not.toContain("�");
        expect(long).toContain("Cut at 12 KB");

        const exact = yield* send("/work/exact.md");
        expect(exact).toContain("x".repeat(12288));
        expect(exact).not.toContain("Cut at 12 KB");

        const over = yield* send("/work/over.md");
        expect(over).toContain("x".repeat(12288));
        expect(over).not.toContain("x".repeat(12289));
        expect(over).toContain("Cut at 12 KB");
      }),
  ),
);

it.effect("reads at most one byte past 12 KB of a very large compass file", () =>
  scenario(
    { window: lapseIn(40), files: { "/work/huge.md": new Uint8Array(4 * 1024 * 1024).fill(120) } },
    (h) =>
      Effect.gen(function* () {
        yield* h.as(coordinatorScope).arm({ note: "n", compassPath: "/work/huge.md", when: "now" });
        expect(h.compassBytesRead.value).toBe(12289);
        const message = sentText(h.delivered.at(-1));
        expect(message).toContain("x".repeat(12288));
        expect(message).not.toContain("x".repeat(12289));
        expect(message).toContain("Cut at 12 KB");
      }),
  ),
);

it.effect("keeps a refused handover armed until a later turn ends", () =>
  scenario({ window: lapseIn(40), failSends: 2 }, (h) =>
    Effect.gen(function* () {
      yield* h.as(coordinatorScope).arm(armLater);
      yield* TestClock.adjust(40 * MINUTE);
      yield* Queue.take(h.attempts);
      yield* TestClock.adjust(3 * 60 * MINUTE);
      expect(yield* Queue.size(h.attempts)).toBe(0);
      expect(yield* h.armed).toEqual({ sendAt: null, note: armLater.note });

      yield* h.runChange("coordinator-run-ended", RunId.make("run:wake-1"));
      expect(h.delivered).toEqual([]);
      expect(yield* h.armed).toEqual({ sendAt: null, note: armLater.note });

      yield* h.runChange("coordinator-run-ended", RunId.make("run:wake-2"));
      expect(h.delivered).toHaveLength(1);
      expect(sentText(h.delivered[0])).toContain(armLater.note);
      expect(yield* h.armed).toBeNull();
    }),
  ),
);

const turn = RunId.make("run:turn");
const next = RunId.make("run:next");

it.effect("sends an asked handover once, after the turn, with what the turn said last", () => {
  const items = conversation(0, [{ person: "Is it merged?", replies: ["Checking."] }]);
  return scenario({ pages: () => ({ items, earlierPosition: null }) }, (h) =>
    Effect.gen(function* () {
      h.current.activeRunId = turn;
      const limits = { autoCompactThreshold: 300000, maxTokens: 333000 };
      expect(yield* h.as(coordinatorScope).arm({ note: "Go now.", when: "now" })).toEqual({
        armed: true,
        sendAt: null,
        sentMessageId: null,
      });
      yield* h.usage(255001, limits);
      expect(yield* Queue.size(h.attempts)).toBe(0);
      expect(yield* h.armed).toEqual({ sendAt: null, note: "Go now." });

      items.push(messageItem(2, "assistant_message", "agent", "It is merged."));
      h.current.activeRunId = null;
      yield* h.runChange("coordinator-run-ended", turn);
      expect(h.idleSinces).toEqual([T0]);
      yield* h.usage(255002, limits);
      yield* h.runChange("coordinator-run-ended", turn);
      yield* TestClock.adjust(3 * 60 * MINUTE);
      expect(h.delivered).toHaveLength(1);
      expect(sentText(h.delivered[0])).toContain("Checking.\n\nIt is merged.");
      expect(sentText(h.delivered[0])).not.toContain("may have said more");
    }),
  );
});

it.effect("a size-due fresh start sends nothing and goes with the next message, once", () => {
  const items = conversation(0, [{ person: "Is it merged?", replies: ["Checking."] }]);
  return scenario({ pages: () => ({ items, earlierPosition: null }) }, (h) =>
    Effect.gen(function* () {
      h.current.activeRunId = turn;
      yield* h.usage(255000);
      expect((yield* h.rotation).rotation).toBe("armed");

      items.push(messageItem(2, "assistant_message", "agent", "It is merged."));
      h.current.activeRunId = null;
      yield* h.runChange("coordinator-run-ended", turn);
      yield* TestClock.adjust(3 * 60 * MINUTE);
      expect(yield* Queue.size(h.attempts)).toBe(0);

      const message = yield* h.nextMessage();
      expect(message).toContain("Checking.\n\nIt is merged.");
      expect(message).not.toContain("may have said more");
      expect(yield* h.nextMessage(next)).toBeNull();
    }),
  );
});

it.effect("a waiting fresh start survives restarts and is read by one run", () =>
  Effect.gen(function* () {
    const store = Context.get(
      yield* Layer.build(CoordinatorStore.layer.pipe(Layer.provide(Sqlite.layerMemory))),
      CoordinatorStore.CoordinatorStore,
    );
    yield* scenario({ store }, (h) => h.usage(255000));
    yield* scenario({ store }, (h) =>
      Effect.gen(function* () {
        expect(yield* h.nextMessage()).toBe(automaticSend.input.message);
        expect(yield* h.nextMessage(next)).toBeNull();
      }),
    );
    yield* scenario({ store }, (h) =>
      Effect.gen(function* () {
        expect(yield* h.nextMessage(next)).toBeNull();
        // The run that read it never got a session.
        yield* h.runChange("coordinator-run-stopped", handoverRun);
        expect(yield* h.nextMessage(next)).toBe(automaticSend.input.message);
      }),
    );
  }),
);

it.effect.each(["asked for by the coordinator", "cancelled", "by the person"] as const)(
  "drops a waiting fresh start replaced or ended %s",
  (how) =>
    scenario({}, (h) =>
      Effect.gen(function* () {
        yield* h.usage(255000);
        if (how === "cancelled") yield* h.as(coordinatorScope).cancel();
        else if (how === "by the person") {
          yield* h.runChange("coordinator-run-fresh", RunId.make("run:start-fresh"));
        } else {
          h.current.activeRunId = turn;
          yield* h.as(coordinatorScope).arm({ note: "Go now.", when: "now" });
        }
        expect(yield* h.nextMessage()).toBeNull();
      }),
    ),
);

it.effect("sends at the lapse only once the running turn has ended", () =>
  scenario({ window: lapseIn(40) }, (h) =>
    Effect.gen(function* () {
      yield* h.as(coordinatorScope).arm(armLater);
      h.current.activeRunId = turn;
      yield* TestClock.adjust(41 * MINUTE);
      expect(yield* Queue.size(h.attempts)).toBe(0);
      h.current.activeRunId = null;
      yield* h.runChange("coordinator-run-stopped", turn);
      expect(h.delivered).toHaveLength(1);
    }),
  ),
);

it.effect.each(["started", "queued"] as const)("waits for the end of a %s next run", (state) =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      h.current.activeRunId = turn;
      yield* h.as(coordinatorScope).arm({ note: "Go now.", when: "now" });
      h.current.activeRunId = state === "started" ? next : null;
      h.current.queuedRuns = state === "queued" ? [{ status: "queued" }] : [];
      yield* h.runChange("coordinator-run-ended", turn);
      expect(yield* Queue.size(h.attempts)).toBe(0);

      h.current.activeRunId = null;
      h.current.queuedRuns = [{ status: "queued", queueHeld: true }];
      yield* h.runChange("coordinator-run-ended", next);
      expect(h.delivered.map(sentText)).toEqual([expect.stringContaining("Go now.")]);
      expect(h.idleSinces).toEqual([T0]);
    }),
  ),
);

const recorded = "## RuCode's record of the last 24 hours\nLeft running:\n- shell: Run checks";

it.effect.each(["95% of the limit", "60 minutes"] as const)(
  "sends in the middle of a turn at %s with RuCode's record after the note",
  (cause) =>
    scenario({}, (h) =>
      Effect.gen(function* () {
        const limits = { maxTokens: 240000 };
        h.current.activeRunId = turn;
        h.current.log = recorded;
        yield* h.usage(204000, limits);
        yield* TestClock.adjust(30 * MINUTE);
        yield* h.as(coordinatorScope).arm({ note: "Go now.", when: "now" });
        yield* TestClock.adjust(60 * MINUTE - 1);
        yield* h.usage(227999, limits);
        expect(yield* Queue.size(h.attempts)).toBe(0);

        if (cause === "60 minutes") yield* TestClock.adjust(1);
        expect(yield* Queue.size(h.attempts)).toBe(0);
        yield* h.usage(cause === "60 minutes" ? 227999 : 228000, limits);
        expect(h.delivered).toHaveLength(1);
        expect(h.idleSinces).toEqual([null]);
        const message = sentText(h.delivered[0]);
        expect(message).toContain(
          "The last turn may have said more; read this thread's latest messages.",
        );
        expect(message).toContain(
          `## Your handover note\nGo now.\n\n## Open now\n${automaticNote}\n\n${recorded}`,
        );

        yield* h.usage(228001, limits);
        expect(h.delivered).toHaveLength(1);
      }),
    ),
);

it.effect.each(["read", "unreadable"] as const)(
  "a handover at rest carries the record, and says so when it is %s",
  (state) =>
    scenario({}, (h) =>
      Effect.gen(function* () {
        h.current.log = recorded;
        h.current.failLog = state === "unreadable";
        yield* h.as(coordinatorScope).arm({ note: "Go now.", when: "now" });
        yield* Queue.take(h.attempts);
        expect(sentText(h.delivered[0])).toContain(
          state === "read"
            ? recorded
            : "## RuCode's record of the last 24 hours\nunknown: it could not be read",
        );
      }),
    ),
);

it.effect.each(["at its end", "after a second refusal", "an hour into it"] as const)(
  "a handover refused hours ago leaves the next turn whole and goes out %s",
  (when) =>
    scenario({ failSends: when === "after a second refusal" ? 2 : 1 }, (h) =>
      Effect.gen(function* () {
        h.current.activeRunId = turn;
        yield* h.as(coordinatorScope).arm({ note: "Go now.", when: "now" });
        h.current.activeRunId = null;
        yield* h.runChange("coordinator-run-stopped", turn);
        yield* Queue.take(h.attempts);

        yield* TestClock.adjust(5 * 60 * MINUTE);
        const turnStartedAt = iso(T0 + 5 * 60 * MINUTE);
        h.current.activeRunId = next;
        yield* h.usage(255001, { turnStartedAt });
        yield* TestClock.adjust(59 * MINUTE);
        yield* h.usage(255002, { turnStartedAt });
        expect(yield* Queue.size(h.attempts)).toBe(0);

        if (when === "an hour into it") {
          yield* TestClock.adjust(MINUTE);
          yield* h.usage(255003, { turnStartedAt });
          expect(h.idleSinces).toEqual([null]);
          return;
        }
        h.current.activeRunId = null;
        yield* h.runChange("coordinator-run-ended", next);
        yield* Queue.take(h.attempts);
        if (when === "at its end") {
          expect(h.idleSinces).toEqual([T0 + 5 * 60 * MINUTE + 59 * MINUTE]);
          return;
        }
        expect(h.delivered).toEqual([]);
        h.current.activeRunId = RunId.make("run:third");
        yield* h.usage(255003, { turnStartedAt: iso(T0 + 6 * 60 * MINUTE) });
        expect(h.idleSinces).toEqual([null]);
      }),
    ),
);

it.effect("does not force a handover while a person's fresh start is queued", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      h.current.activeRunId = turn;
      const queued = { status: "queued", freshContext: true } as const;
      h.current.queuedRuns = [{ ...queued, userMessageId: "message:person" }];
      yield* h.usage(228000, { maxTokens: 240000 });
      expect(yield* Queue.size(h.attempts)).toBe(0);

      h.current.queuedRuns = [{ ...queued, userMessageId: "message:schedule" }];
      yield* h.usage(228001, { maxTokens: 240000 });
      expect(h.delivered).toHaveLength(1);
    }),
  ),
);

it.effect("drops a held handover when the person starts fresh, but not one held since", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      const fresh = RunId.make("run:start-fresh");
      const first = RunId.make("run:first-fresh");
      h.current.activeRunId = first;
      yield* h.runChange("coordinator-run-fresh", first);
      yield* h.as(coordinatorScope).arm({ note: "Old plan.", when: "now" });
      yield* h.runChange("coordinator-run-fresh", first);
      expect(yield* h.armed).toEqual({ sendAt: null, note: "Old plan." });

      h.current.activeRunId = turn;
      yield* h.as(coordinatorScope).arm({ note: "Old plan.", when: "now" });
      h.current.activeRunId = fresh;
      yield* h.runChange("coordinator-run-fresh", fresh);
      expect(yield* h.armed).toBeNull();

      yield* h.as(coordinatorScope).arm({ note: "New plan.", when: "now" });
      yield* h.runChange("coordinator-run-fresh", fresh);
      h.current.activeRunId = null;
      yield* h.runChange("coordinator-run-ended", fresh);
      expect(h.delivered.map(sentText)).toEqual([expect.stringContaining("New plan.")]);

      h.current.activeRunId = handoverRun;
      yield* h.runChange("coordinator-run-fresh", handoverRun);
      yield* h.usage(null, { runId: handoverRun });
      yield* h.as(coordinatorScope).arm({ note: "Third plan.", when: "now" });
      yield* h.runChange("coordinator-run-fresh", handoverRun);
      expect(yield* h.armed).toEqual({ sendAt: null, note: "Third plan." });
    }),
  ),
);

const exchange = (person: string, coordinator: string, at = "2026-12-14T08:00:00.000Z") => ({
  at,
  person,
  coordinator,
});

const NOW = DateTime.toDate(DateTime.makeUnsafe("2026-12-14T09:05:00.000Z"));

it("renders the opening lines, then the note, compass and exchanges verbatim in that order", () => {
  const message = renderHandoverMessage({
    note: "  Keep   spacing.\nSecond line.",
    compass: { path: "/work/compass.md", text: "Goal: ship.\n\nNext: merge.", truncated: false },
    exchanges: [
      exchange("Please  merge\nnow", "Merged.\n\n  Done."),
      exchange("Thanks", "Welcome."),
    ],
    now: NOW,
  });
  const lines = message.split("\n");
  expect(lines[0]).toBe(
    "RuCode coordinator handover: this is a fresh session in the same thread; your earlier context is gone.",
  );
  expect(lines[1]).toContain("coordinator_overview");
  expect(lines[1]).toContain("coordinator_handover_context");
  expect(lines[1]).toContain("before anything else");
  expect(message).toContain("Your handover note");
  expect(message).toContain("  Keep   spacing.\nSecond line.");
  expect(message).toContain("Compass (/work/compass.md, read 09:05Z)");
  expect(message).toContain("Goal: ship.\n\nNext: merge.");
  expect(message).not.toContain("Cut at 12 KB");
  expect(message).toContain("Last exchanges with Biruk (verbatim)");
  expect(message).toContain("Please  merge\nnow");
  expect(message).toContain("Merged.\n\n  Done.");

  const order = [
    "Your handover note",
    "Compass (",
    "Last exchanges with Biruk",
    "Please  merge",
    "Thanks",
  ].map((marker) => message.indexOf(marker));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order.every((index) => index > 0)).toBe(true);
});

it("leaves out an empty compass, an empty note and an empty exchange list", () => {
  const bare = renderHandoverMessage({ note: "", compass: null, exchanges: [], now: NOW });
  expect(bare).not.toContain("Your handover note");
  expect(bare).not.toContain("Compass (");
  expect(bare).not.toContain("Last exchanges");

  const blankCompass = renderHandoverMessage({
    note: "Plan.",
    compass: { path: "/work/compass.md", text: " \n ", truncated: false },
    exchanges: [],
    now: NOW,
  });
  expect(blankCompass).not.toContain("Compass (");
  expect(blankCompass).toContain("Your handover note");
});

it("marks a truncated compass", () => {
  const message = renderHandoverMessage({
    note: "Plan.",
    compass: { path: "/work/compass.md", text: "Partial.", truncated: true },
    exchanges: [],
    now: NOW,
  });
  expect(message).toContain("Partial.\n[Cut at 12 KB");
});

it("drops the oldest whole exchange to keep the exchanges within 16 KB", () => {
  const big = (label: string) => `${label}${"z".repeat(7000)}`;
  const message = renderHandoverMessage({
    note: "",
    compass: null,
    exchanges: [
      exchange(big("OLDEST-"), "reply-oldest"),
      exchange(big("MIDDLE-"), "reply-middle"),
      exchange(big("NEWEST-"), "reply-newest"),
    ],
    now: NOW,
  });
  expect(message).not.toContain("OLDEST-");
  expect(message).not.toContain("reply-oldest");
  expect(message).toContain(big("MIDDLE-"));
  expect(message).toContain("reply-middle");
  expect(message).toContain(big("NEWEST-"));
  expect(message).toContain("reply-newest");
});

it("counts the 16 KB in bytes, not characters", () => {
  const wide = (label: string) => `${label}${"é".repeat(4500)}`;
  const message = renderHandoverMessage({
    note: "",
    compass: null,
    exchanges: [exchange(wide("OLD-"), ""), exchange(wide("NEW-"), "")],
    now: NOW,
  });
  expect(message).not.toContain("OLD-");
  expect(message).toContain(wide("NEW-"));
});

it("keeps an exchange block of exactly 16 KB uncut and unmarked", () => {
  const prefix = "[2026-12-14T08:00:00.000Z] Biruk:\n";
  const exactly = renderHandoverMessage({
    note: "",
    compass: null,
    exchanges: [exchange("x".repeat(16384 - prefix.length), "")],
    now: NOW,
  });
  expect(exactly).toContain("x".repeat(16384 - prefix.length));
  expect(exactly).not.toContain("omitted");
  expect(exactly).not.toContain("cut at");
});

it("keeps the newest exchange cut to 16 KB with a marker when it alone is over the cap", () => {
  const prefix = "[2026-12-14T08:00:00.000Z] Biruk:\n";
  const message = renderHandoverMessage({
    note: "",
    compass: null,
    exchanges: [exchange("OLD-small", ""), exchange("x".repeat(16385 - prefix.length), "")],
    now: NOW,
  });
  expect(message).not.toContain("OLD-small");
  expect(message).toContain("[1 earlier exchange omitted; newest exchange cut at 16 KB]");
  expect(message).toContain(`${prefix}${"x".repeat(16384 - prefix.length)}`);
  expect(message).not.toContain("x".repeat(16385 - prefix.length));

  const alone = renderHandoverMessage({
    note: "",
    compass: null,
    exchanges: [exchange("x".repeat(16385 - prefix.length), "")],
    now: NOW,
  });
  expect(alone).toContain("[newest exchange cut at 16 KB]");
  expect(alone).not.toContain("omitted");
  expect(alone).toContain("x".repeat(16384 - prefix.length));
});

it("cuts an oversized newest exchange on a code point boundary", () => {
  const prefix = "[2026-12-14T08:00:00.000Z] Biruk:\n";
  const message = renderHandoverMessage({
    note: "",
    compass: null,
    exchanges: [exchange("é".repeat(9000), "")],
    now: NOW,
  });
  // 16384 - 34 prefix bytes = 16350 bytes of two-byte characters: 8175 whole ones.
  expect(prefix.length).toBe(34);
  const body = message.slice(message.indexOf(prefix) + prefix.length);
  expect(body).toBe("é".repeat(8175));
  expect(message).not.toContain("�");
  expect(message).toContain("[newest exchange cut at 16 KB]");
});

it("backs a cut off a split character to the previous boundary", () => {
  const prefix = "[2026-12-14T08:00:00.000Z] Biruk:\n";
  const message = renderHandoverMessage({
    note: "",
    compass: null,
    exchanges: [exchange(`x${"é".repeat(9000)}`, "")],
    now: NOW,
  });
  // 16350 bytes remain after the prefix: one x, then 8174 whole é (16348 bytes) and a split third byte.
  const body = message.slice(message.indexOf(prefix) + prefix.length);
  expect(body).toBe(`x${"é".repeat(8174)}`);
});

it("counts every dropped earlier exchange in the marker", () => {
  const big = (label: string) => `${label}${"z".repeat(7000)}`;
  const message = renderHandoverMessage({
    note: "",
    compass: null,
    exchanges: [
      exchange(big("A-"), ""),
      exchange(big("B-"), ""),
      exchange(big("C-"), ""),
      exchange(big("D-"), ""),
    ],
    now: NOW,
  });
  expect(message).toContain("[2 earlier exchanges omitted]");
  expect(message).not.toContain("A-");
  expect(message).not.toContain("B-");
  expect(message).toContain(big("C-"));
  expect(message).toContain(big("D-"));
  expect(message).not.toContain("cut at");
});

it("adds no marker when every exchange fits", () => {
  const message = renderHandoverMessage({
    note: "",
    compass: null,
    exchanges: [exchange("one", "reply"), exchange("two", "")],
    now: NOW,
  });
  expect(message).not.toContain("omitted");
  expect(message).not.toContain("cut at");
  expect(message).toContain(
    "## Last exchanges with Biruk (verbatim)\n[2026-12-14T08:00:00.000Z] Biruk:\none",
  );
});

const decode = Schema.decodeUnknownSync(CoordinatorHandoverInput);

it("declares coordinator_handover for the coordinator only, with parameters that let the handler refuse", () => {
  expect(coordinatorHandoverTool.name).toBe("coordinator_handover");
  expect(Context.getOrUndefined(coordinatorHandoverTool.annotations, McpSchema.EnabledWhen)).toBe(
    McpInvocationContext.coordinatorOnly,
  );
  expect(decode({ cancel: true })).toEqual({ cancel: true });
  expect(decode({ note: "n".repeat(6000), when: "now" })).toMatchObject({ note: "n".repeat(6000) });
  expect(decode({ note: "n", when: "now", compassPath: "relative.md" })).toEqual({
    note: "n",
    when: "now",
    compassPath: "relative.md",
  });
  expect(() => decode({ note: "n".repeat(6001), when: "now" })).toThrow();
  expect(() => decode({ note: "n", when: "later" })).toThrow();
  expect(() => decode({ cancel: false })).toThrow();
});

it("advertises coordinator_handover as one object with no top-level anyOf", () => {
  const advertised = advertisedJsonSchema(coordinatorHandoverTool) as unknown as {
    type?: string;
    anyOf?: unknown;
    properties?: Record<string, unknown>;
    required?: ReadonlyArray<string>;
  };
  expect(advertised.type).toBe("object");
  expect(advertised.anyOf).toBeUndefined();
  expect(Object.keys(advertised.properties ?? {}).toSorted()).toEqual([
    "cancel",
    "compassPath",
    "note",
    "when",
  ]);
  expect(advertised.required ?? []).toEqual([]);
});

it.effect.each([0, 224999])("stays idle at %s tokens", (usedTokens) =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      expect(yield* h.rotation).toEqual({
        rotation: "idle",
        usedTokens: null,
        carriedOverItems: null,
      });
      yield* h.usage(usedTokens);
      expect(yield* h.rotation).toEqual({ rotation: "idle", usedTokens, carriedOverItems: null });
      expect(yield* h.armed).toBeNull();
      expect(h.current.contextReads).toBe(0);
      expect(h.delivered).toEqual([]);
    }),
  ),
);

const automaticScope = {
  environmentId: coordinatorScope.environmentId,
  requestNamespace: "coordinator-handover:coord-1",
  thread: {
    threadId: coordinatorThread,
    providerSessionId: "coordinator-handover:coord-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  coordinatorRole: "coordinator",
  issuedAt: T0,
};
const automaticSend = {
  scope: automaticScope,
  input: {
    threadId: coordinatorThread,
    mode: "queue",
    freshContext: true,
    clientRequestId: expect.stringMatching(/^coordinator-handover-.+/),
    message:
      "RuCode coordinator handover: this is a fresh session in the same thread; your earlier context is gone.\nWhat is open now is below; call coordinator_overview or coordinator_handover_context only for what this message counts as left out, or that you need in full.\nThe old session's end stops its background work, so check what is listed as left running and restart what you still need.\n\n## Open now\n" +
      automaticNote,
  },
};
it.effect.each([225000, 254999])("arms at %s and sends at the reported lapse", (usedTokens) =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      yield* h.usage(usedTokens);
      expect(yield* h.rotation).toEqual({ rotation: "armed", usedTokens, carriedOverItems: 3 });
      expect(yield* h.armed).toEqual({ note: automaticNote, sendAt: iso(T0 + 10 * MINUTE) });
      yield* TestClock.adjust(10 * MINUTE - 1);
      expect(yield* h.nextMessage()).toBeNull();
      yield* TestClock.adjust(1);
      expect(h.delivered).toEqual([]);
      expect((yield* h.rotation).rotation).toBe("armed");
      expect(yield* h.nextMessage()).toBe(automaticSend.input.message);
      expect(yield* h.rotation).toEqual({
        rotation: "sent",
        boundaryMessageId: sentMessageId,
        usedTokens,
        carriedOverItems: 3,
      });
    }),
  ),
);

it.effect("moves the lapse, and writes the note as it is when the session starts", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      yield* h.usage(225000);
      h.current.note = "different";
      yield* h.usage(254999, { promptCacheExpiresAt: iso(T0 + 20 * MINUTE) });
      expect(yield* h.armed).toEqual({ note: automaticNote, sendAt: iso(T0 + 20 * MINUTE) });
      yield* TestClock.adjust(20 * MINUTE - 1);
      expect(yield* h.nextMessage()).toBeNull();
      yield* TestClock.adjust(1);
      expect(yield* h.nextMessage()).toContain("## Open now\ndifferent");
      expect(h.delivered).toEqual([]);
    }),
  ),
);

it.effect(
  "disarms an automatic handover once the session has already shrunk below the arm threshold",
  () =>
    scenario({}, (h) =>
      Effect.gen(function* () {
        const limits = { autoCompactThreshold: 300000, maxTokens: 333000 };
        yield* h.usage(225000, limits);
        expect(yield* h.armed).toEqual({ note: automaticNote, sendAt: iso(T0 + 10 * MINUTE) });
        yield* h.usage(12000, limits);
        expect(yield* h.armed).toBeNull();
        yield* TestClock.adjust(60 * MINUTE);
        expect(h.delivered).toEqual([]);
      }),
    ),
);

it.effect.each([null, "bad date"])(
  "uses the measured cache window for %s expiry",
  (promptCacheExpiresAt) =>
    scenario({ window: lapseIn(5) }, (h) =>
      Effect.gen(function* () {
        yield* h.usage(225000, { promptCacheExpiresAt });
        expect(yield* h.armed).toEqual({ note: automaticNote, sendAt: iso(T0 + 5 * MINUTE) });
      }),
    ),
);

it.effect("reads what is open again when an armed handover is forced out", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      h.current.activeRunId = turn;
      yield* h.usage(225000);
      h.current.note = "- Raised after the note was armed";
      yield* h.usage(285000);
      const call = yield* Queue.take(h.attempts);
      expect(call.input.message).toContain("Raised after the note was armed");
    }),
  ),
);

it.effect("sends once for three concurrent threshold updates and ignores a stale turn", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      yield* Effect.all([h.usage(255000), h.usage(255000), h.usage(255000)], {
        concurrency: "unbounded",
      });
      yield* h.usage(255001, { turnStartedAt: null });
      yield* h.usage(1, { turnStartedAt: iso(T0 - 1) });
      yield* TestClock.adjust(60 * MINUTE);
      expect(h.current.contextReads).toBe(1);
      expect(yield* h.armed).toBeNull();
      expect(yield* h.nextMessage()).toBe(automaticSend.input.message);
      expect(h.delivered).toEqual([]);
      expect(yield* h.rotation).toEqual({
        rotation: "sent",
        boundaryMessageId: sentMessageId,
        usedTokens: 255000,
        carriedOverItems: 3,
      });
    }),
  ),
);

it.effect("ignores replayed usage from before startup and rotates for a current turn", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      yield* h.usage(255000, { turnStartedAt: iso(T0 - MINUTE) });
      yield* h.usage(255000, { turnStartedAt: null });
      expect(h.delivered).toEqual([]);
      expect(h.current.contextReads).toBe(0);
      expect(yield* h.rotation).toEqual({
        rotation: "idle",
        usedTokens: null,
        carriedOverItems: null,
      });
      yield* h.usage(255000);
      expect(yield* h.nextMessage()).toBe(automaticSend.input.message);
    }),
  ),
);

it.effect("a run that stops before the session starts leaves the fresh start to the next", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      yield* h.usage(255000);
      expect(yield* h.nextMessage()).toBe(automaticSend.input.message);
      yield* h.runChange("coordinator-run-stopped", RunId.make("run:wake"));
      expect((yield* h.rotation).rotation).toBe("sent");
      yield* h.runChange("coordinator-run-stopped", handoverRun);
      expect((yield* h.rotation).rotation).toBe("armed");
      expect(yield* h.nextMessage(next)).toBe(automaticSend.input.message);
    }),
  ),
);

it.effect("holds rotation through a queued wake until the handover run starts", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      yield* h.usage(255001);
      expect(yield* h.nextMessage()).toBe(automaticSend.input.message);
      yield* TestClock.adjust(1);
      const wake = { runId: RunId.make("run:wake"), turnStartedAt: iso(T0 + 1) };
      yield* h.usage(null, wake);
      yield* h.usage(285000, wake);
      expect(h.delivered).toEqual([]);
      expect((yield* h.rotation).rotation).toBe("sent");
      yield* TestClock.adjust(1);
      const fresh = { runId: handoverRun, turnStartedAt: iso(T0 + 2) };
      yield* h.usage(null, fresh);
      expect(yield* h.rotation).toEqual({
        rotation: "idle",
        boundaryMessageId: sentMessageId,
        usedTokens: null,
        carriedOverItems: 3,
      });
      yield* h.usage(32, fresh);
      yield* h.usage(300000);
      expect(yield* h.rotation).toEqual({
        rotation: "idle",
        boundaryMessageId: sentMessageId,
        usedTokens: 32,
        carriedOverItems: 3,
      });
      yield* h.usage(225000, fresh);
      expect(yield* h.rotation).toEqual({
        rotation: "armed",
        usedTokens: 225000,
        carriedOverItems: 3,
      });
      expect(h.delivered).toEqual([]);
    }),
  ),
);

it.effect.each([
  {
    name: "Claude",
    limits: { autoCompactThreshold: 300000, maxTokens: 333000 },
    prepare: 225000,
    due: 255000,
    forced: 285000,
  },
  { name: "Codex", limits: { maxTokens: 272000 }, prepare: 204000, due: 231200, forced: 258400 },
  { name: "unknown limit", limits: {}, prepare: 225000, due: 255000, forced: 285000 },
  {
    name: "nonpositive context size",
    limits: { maxTokens: 0 },
    prepare: 225000,
    due: 255000,
    forced: 285000,
  },
  {
    name: "nonpositive reported threshold",
    limits: { autoCompactThreshold: 0, maxTokens: 272000 },
    prepare: 225000,
    due: 255000,
    forced: 285000,
  },
  {
    name: "compaction limit greater than context size",
    limits: { autoCompactThreshold: 200000, maxTokens: 100000 },
    prepare: 150000,
    due: 170000,
    forced: 190000,
  },
  {
    name: "fractional cutoffs",
    limits: { maxTokens: 100001 },
    prepare: 75001,
    due: 85001,
    forced: 95001,
  },
])("prepares, holds and forces at each $name boundary", ({ limits, prepare, due, forced }) =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      h.current.activeRunId = turn;
      yield* h.usage(prepare - 1, limits);
      expect(yield* h.armed).toBeNull();
      expect(h.current.contextReads).toBe(0);
      yield* h.usage(prepare, limits);
      const prepared = { note: automaticNote, sendAt: iso(T0 + 10 * MINUTE) };
      expect(yield* h.armed).toEqual(prepared);
      yield* h.usage(due - 1, limits);
      expect(yield* h.armed).toEqual(prepared);
      yield* h.usage(due, limits);
      expect(yield* h.armed).toBeNull();
      expect((yield* h.rotation).rotation).toBe("armed");
      yield* h.usage(forced - 1, limits);
      expect((yield* h.rotation).rotation).toBe("armed");
      expect(yield* Queue.size(h.attempts)).toBe(0);
      yield* h.usage(forced, limits);
      expect(h.idleSinces).toEqual([null]);
      expect(sentText(h.delivered[0])).toContain("The last turn may have said more");
      expect(yield* h.rotation).toEqual({
        usedTokens: forced,
        rotation: "sent",
        boundaryMessageId: sentMessageId,
        carriedOverItems: 3,
      });
      yield* TestClock.adjust(11 * MINUTE);
      expect(h.delivered).toHaveLength(1);
    }),
  ),
);

it.effect("forces at the first usage reading when already at 95 percent", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      h.current.activeRunId = turn;
      yield* h.usage(285000, { autoCompactThreshold: 300000, maxTokens: 333000 });
      expect(h.idleSinces).toEqual([null]);
      const sent = { threadId: coordinatorThread, messageId: sentMessageId };
      expect(yield* CoordinatorFreshStart.sentMidTurn(sent)).toBe(true);
      expect(sentText(h.delivered[0])).toContain("The last turn may have said more");
      expect(yield* h.rotation).toEqual({
        usedTokens: 285000,
        rotation: "sent",
        boundaryMessageId: sentMessageId,
        carriedOverItems: 3,
      });
    }),
  ),
);

const afterHandover = { runId: handoverRun, turnStartedAt: iso(T0 + 1) };
const dueAgain = { ...afterHandover, promptCacheExpiresAt: iso(T0 + 60 * MINUTE) };

it.effect("holds a second handover due to size until 30 minutes after the last one", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      yield* h.usage(255000);
      yield* h.nextMessage();
      yield* h.usage(225000, dueAgain);
      expect(yield* h.armed).toEqual({ note: automaticNote, sendAt: iso(T0 + 60 * MINUTE) });
      yield* h.usage(255000, dueAgain);
      expect(yield* h.armed).toEqual({ note: automaticNote, sendAt: iso(T0 + 30 * MINUTE) });
      yield* TestClock.adjust(30 * MINUTE - 1);
      yield* h.usage(255001, dueAgain);
      expect(yield* h.nextMessage(next)).toBeNull();
      yield* TestClock.adjust(1);
      expect(yield* h.nextMessage(next)).not.toBeNull();
      expect(h.delivered).toEqual([]);
    }),
  ),
);

it.effect.each(["at the forced line", "asked for by the coordinator"] as const)(
  "sends a second handover %s at once",
  (kind) =>
    scenario({}, (h) =>
      Effect.gen(function* () {
        yield* h.usage(255000);
        yield* h.nextMessage();
        yield* h.usage(255000, dueAgain);
        expect(h.delivered).toEqual([]);
        if (kind === "at the forced line") yield* h.usage(285000, dueAgain);
        else yield* h.as(coordinatorScope).arm({ note: "Go now.", when: "now" });
        expect(h.delivered).toHaveLength(1);
        // Only a size-forced start may be dropped for a session that compacted by itself.
        expect(
          yield* CoordinatorFreshStart.sentMidTurn({
            threadId: coordinatorThread,
            messageId: sentMessageId,
          }),
        ).toBe(false);
      }),
    ),
);

it.effect("still counts from the earlier handover when a later one stops before it starts", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      yield* h.usage(255000);
      yield* h.nextMessage();
      yield* h.usage(255000, afterHandover);
      yield* h.as(coordinatorScope).arm({ note: "Go now.", when: "now" });
      expect(h.delivered).toHaveLength(1);
      yield* h.runChange("coordinator-run-stopped", handoverRun);
      yield* h.usage(255000, dueAgain);
      expect(h.delivered).toHaveLength(1);
      expect(yield* h.nextMessage(next)).toBeNull();
    }),
  ),
);

it.effect("sends at the cache lapse when that comes within the 30 minutes", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      yield* h.usage(255000);
      yield* h.nextMessage();
      yield* h.usage(255000, afterHandover);
      yield* TestClock.adjust(10 * MINUTE - 1);
      expect(yield* h.nextMessage(next)).toBeNull();
      yield* TestClock.adjust(1);
      expect(yield* h.nextMessage(next)).not.toBeNull();
    }),
  ),
);

it.effect("keeps the time of the last handover across a restart", () =>
  Effect.gen(function* () {
    const store = Context.get(
      yield* Layer.build(CoordinatorStore.layer.pipe(Layer.provide(Sqlite.layerMemory))),
      CoordinatorStore.CoordinatorStore,
    );
    yield* scenario({ store }, (h) => h.usage(255000).pipe(Effect.andThen(h.nextMessage())));
    yield* TestClock.setTime(T0 + 10 * MINUTE);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const h = yield* makeHarness({ store });
        yield* h.usage(255000, {
          turnStartedAt: iso(T0 + 10 * MINUTE),
          promptCacheExpiresAt: iso(T0 + 60 * MINUTE),
        });
        yield* TestClock.adjust(20 * MINUTE - 1);
        expect(yield* h.nextMessage(next)).toBeNull();
        yield* TestClock.adjust(1);
        expect(yield* h.nextMessage(next)).not.toBeNull();
      }),
    );
  }),
);

it.effect("preserves a manual note and its scope even on immediate rotation", () =>
  scenario({ window: lapseIn(40) }, (h) =>
    Effect.gen(function* () {
      yield* h.as(coordinatorScope).arm(armLater);
      yield* h.usage(225000);
      expect(yield* h.armed).toEqual({ note: armLater.note, sendAt: iso(T0 + 40 * MINUTE) });
      yield* h.usage(255000);
      expect(h.current.contextReads).toBe(1);
      expect(h.delivered).toEqual([
        {
          scope: coordinatorScope,
          input: {
            ...automaticSend.input,
            message: automaticSend.input.message.replace(
              "## Open now",
              `## Your handover note\n${armLater.note}\n\n## Open now`,
            ),
          },
        },
      ]);
      yield* TestClock.adjust(41 * MINUTE);
      expect(h.delivered).toHaveLength(1);
    }),
  ),
);

it.effect.each(["missing", "failContext"] as const)(
  "recovers on the next reading after %s",
  (key) =>
    scenario({}, (h) =>
      Effect.gen(function* () {
        h.current[key] = true;
        yield* h.usage(255000);
        expect(h.delivered).toEqual([]);
        expect(yield* h.armed).toBeNull();
        h.current[key] = false;
        yield* h.usage(255000);
        expect(yield* h.nextMessage()).toBe(automaticSend.input.message);
      }),
    ),
);

it.effect.each(["manual", "automatic", "refused"] as const)(
  "drops %s sends if this is no longer the coordinator",
  (kind) =>
    scenario({ window: lapseIn(10), failSends: kind === "refused" ? 1 : 0 }, (h) =>
      Effect.gen(function* () {
        if (kind === "automatic") yield* h.usage(225000);
        else if (kind === "manual") yield* h.as(coordinatorScope).arm(armLater);
        else yield* h.as(coordinatorScope).arm({ ...armLater, when: "now" });
        h.current.id = strangerThread;
        yield* TestClock.adjust(15 * MINUTE);
        yield* h.runChange("coordinator-run-ended", turn);
        expect(h.delivered).toEqual([]);
        expect(yield* h.armed).toBeNull();
        expect(yield* h.nextMessage()).toBeNull();
        expect(yield* Queue.size(h.attempts)).toBe(kind === "refused" ? 1 : 0);
      }),
    ),
);

it.effect("ignores a stale coordinator context before reading the note", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      yield* h.usage(255000, { threadId: strangerThread });
      expect(h.current.contextReads).toBe(0);
      expect(h.delivered).toEqual([]);
      expect(yield* h.rotation).toEqual({
        rotation: "idle",
        usedTokens: null,
        carriedOverItems: null,
      });
    }),
  ),
);

it.effect("is due at once when idle, without waiting for the lapse", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      yield* h.usage(255000);
      expect(h.delivered).toEqual([]);
      expect(yield* h.nextMessage()).toBe(automaticSend.input.message);
      expect(yield* h.rotation).toEqual({
        rotation: "sent",
        boundaryMessageId: sentMessageId,
        usedTokens: 255000,
        carriedOverItems: 3,
      });
      expect(yield* Registry.readRotation(strangerThread)).toEqual({
        rotation: "idle",
        usedTokens: null,
        carriedOverItems: null,
      });
    }),
  ),
);

it.effect("carries zero items in an empty handover, excluding standing orders", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      h.current.note =
        "Overseen threads: 0.\nCalls: 0 wait for the person, 0 to review.\nStanding order: Run checks\n- lint";
      yield* h.usage(225000);
      expect(yield* h.rotation).toEqual({
        rotation: "armed",
        usedTokens: 225000,
        carriedOverItems: 0,
      });
    }),
  ),
);

it.effect("counts listed calls and threads but excludes extra bullet lines in the text", () =>
  scenario({}, (h) =>
    Effect.gen(function* () {
      h.current.note =
        "Overseen threads: 1.\n- Pick a name (a): on-track, building\nCalls: 1 wait for the person, 0 to review.\n- Which one?\n- A\n- B (waits-for-you)";
      yield* h.usage(225000);
      expect(yield* h.rotation).toEqual({
        rotation: "armed",
        usedTokens: 225000,
        carriedOverItems: 2,
      });
    }),
  ),
);
