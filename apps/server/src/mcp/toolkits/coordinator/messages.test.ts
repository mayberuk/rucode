import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  SetHoldParameters,
  type CoordinatorSnapshot,
  type CoordinatorThreadRecord,
  type Fact,
  type StatusNeeds,
} from "@t3tools/contracts/coordinator";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2OpenQuestion,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { sendCoordinatorMessage } from "./messages.ts";

const coordinatorThread = ThreadId.make("coord-1");
const otherCoordinator = ThreadId.make("coord-2");
const target = ThreadId.make("driver-1");
const strangerThread = ThreadId.make("stranger-1");
const requestId = RuntimeRequestId.make("request-1");

const STATUS_AT = "2026-12-14T10:00:00.000Z";
const BEFORE_STATUS = "2026-12-14T09:59:00.000Z";
const AFTER_STATUS = "2026-12-14T10:01:00.000Z";
const RESOLVED_AT = "2026-12-14T10:02:00.000Z";
const UNTIL = "2026-12-14T12:00:00.000Z";

const scopeFor = (
  threadId: ThreadId,
  coordinatorRole?: "coordinator" | "overseen",
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("coordinator-environment"),
  requestNamespace: `session-${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  ...(coordinatorRole === undefined ? {} : { coordinatorRole }),
});

const coordinatorScope = scopeFor(coordinatorThread, "coordinator");

const fact = <A>(value: A | null, observedAt = STATUS_AT): Fact<A> => ({
  value,
  source: "status-tool",
  observedAt,
  budgetSeconds: null,
});

const record = (
  options: {
    readonly overseer?: ThreadId;
    readonly releasedAt?: string | null;
    readonly needs?: StatusNeeds | null;
  } = {},
): CoordinatorThreadRecord => ({
  threadId: target,
  projectId: ProjectId.make("project:mcp-test"),
  title: "Driver",
  link: {
    threadId: target,
    overseerThreadId: options.overseer ?? coordinatorThread,
    reason: "dispatch-driver",
    createdAt: BEFORE_STATUS,
    createdBy: "auto",
    releasedAt: options.releasedAt ?? null,
  },
  provider: fact(null),
  helpers: fact(null),
  status: fact(
    options.needs === null
      ? null
      : { threadStatus: "running", update: "Asked which schema", needs: options.needs ?? "answer" },
  ),
  stage: fact(null),
  health: "ok",
  group: "on-track",
  waitingOn: fact(null),
  nextExpected: fact(null),
  spend: fact(null),
  run: fact(null),
  progress: fact(null),
  pullRequests: fact(null),
  stageClaim: null,
  hold: null,
  lastHeardAt: null,
});

const userInputRequest = (
  status: OrchestrationV2RuntimeRequest["status"],
): OrchestrationV2RuntimeRequest => ({
  id: requestId,
  nodeId: NodeId.make("node:question"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status,
  responseCapability: { type: "message" },
  createdAt: DateTime.makeUnsafe(BEFORE_STATUS),
  resolvedAt: status === "pending" ? null : DateTime.makeUnsafe(RESOLVED_AT),
});

const message = (
  createdBy: OrchestrationV2ConversationMessage["createdBy"],
  at: string,
): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(`message:${createdBy}:${at}`),
  threadId: target,
  runId: null,
  nodeId: null,
  role: "user",
  text: "Use the v2 schema.",
  attachments: [],
  streaming: false,
  createdBy,
  creationSource: createdBy === "user" ? "web" : "mcp",
  createdAt: DateTime.makeUnsafe(at),
  updatedAt: DateTime.makeUnsafe(at),
});

interface Setup {
  readonly scope?: McpInvocationContext.McpInvocationScope;
  readonly records?: ReadonlyArray<CoordinatorThreadRecord>;
  readonly targetArchived?: boolean;
  /** The target has no running turn, so a steer starts one. */
  readonly targetIdle?: boolean;
  readonly runtimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly openQuestions?: ReadonlyArray<OrchestrationV2OpenQuestion>;
  readonly failSend?: (input: OrchestratorMcpThreadSendInput) => OrchestratorMcpFailure | undefined;
}

const harness = (setup: Setup = {}) => {
  const scope = setup.scope ?? coordinatorScope;
  const sends: Array<OrchestratorMcpThreadSendInput> = [];
  const delivered: Array<OrchestratorMcpThreadSendInput> = [];
  const deliveredByRequest = new Map<string, OrchestratorMcpThreadSendResult>();
  const interrupts: Array<OrchestratorMcpThreadInterruptInput> = [];
  const holds: Array<{ caller: CoordinatorService.CoordinatorCaller; input: SetHoldParameters }> =
    [];
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const closed: Array<ThreadId> = [];
  const reads: Array<string> = [];

  const wrongScope = (method: string) =>
    Effect.die(new Error(`${method} received a scope other than the caller's`));

  const coordinator = Layer.mock(CoordinatorService.CoordinatorService)({
    isCoordinatorThread: (threadId) =>
      Effect.succeed(threadId === coordinatorThread || threadId === otherCoordinator),
    overseerOf: (threadId) =>
      Effect.succeed(
        threadId === target ? { threadId: coordinatorThread, title: "Coordinator" } : null,
      ),
    snapshot: (caller) => {
      reads.push("snapshot");
      if (caller.kind !== "thread" || caller.threadId !== scope.thread?.threadId) {
        return Effect.die(new Error("snapshot received the wrong caller"));
      }
      return Effect.succeed({
        threads: setup.records ?? [record()],
      } as unknown as CoordinatorSnapshot);
    },
    setHold: (caller, input) => {
      holds.push({ caller, input });
      return Effect.void;
    },
    closeQuestions: (_caller, answered) => {
      closed.push(answered.threadId);
      return Effect.void;
    },
  });

  const orchestrator = Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
    sendToThread: (callScope, input) => {
      if (callScope !== scope) return wrongScope("sendToThread");
      sends.push(input);
      const failure = setup.failSend?.(input);
      if (failure !== undefined) return Effect.fail(failure);
      const earlier =
        input.clientRequestId === undefined
          ? undefined
          : deliveredByRequest.get(input.clientRequestId);
      if (earlier !== undefined) return Effect.succeed(earlier);
      const sent: OrchestratorMcpThreadSendResult = {
        threadId: input.threadId,
        messageId: MessageId.make(`message:sent:${delivered.length + 1}`),
        runId: RunId.make(`run:${input.mode}`),
        status: "running" as const,
        delivery:
          input.mode === "steer" && setup.targetIdle !== true
            ? ("steered" as const)
            : input.mode === "queue"
              ? ("queued" as const)
              : ("started" as const),
      };
      delivered.push(input);
      if (input.clientRequestId !== undefined) deliveredByRequest.set(input.clientRequestId, sent);
      return Effect.succeed(sent);
    },
    interruptThread: (callScope, input) => {
      if (callScope !== scope) return wrongScope("interruptThread");
      interrupts.push(input);
      return Effect.succeed({
        threadId: input.threadId,
        runId: RunId.make("run:interrupted"),
        status: "interrupt_requested" as const,
      });
    },
  });

  const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) => {
      reads.push(`shell:${threadId}`);
      const shell = liveThreadShell(threadId);
      return Effect.succeed(
        threadId === target && setup.targetArchived === true
          ? { ...shell, archivedAt: DateTime.makeUnsafe(BEFORE_STATUS) }
          : shell,
      );
    },
    getProjectThreadRecords: (input, fields) => {
      reads.push(`records:${input.threadId}:${fields.join(",")}`);
      const idle = idleThreadProjection(liveThreadShell(input.threadId));
      const projection = {
        ...idle,
        thread: { ...idle.thread, openQuestions: setup.openQuestions },
        runtimeRequests: setup.runtimeRequests ?? [],
        messages: setup.messages ?? [],
      };
      return Effect.succeed(projection as never);
    },
    dispatch: (command) => {
      dispatched.push(command);
      return Effect.succeed({ sequence: dispatched.length, storedEvents: [] });
    },
  });

  const layer = Layer.mergeAll(
    coordinator,
    orchestrator,
    threads,
    NodeCrypto.layer,
    Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
  );
  const run = (input: Parameters<typeof sendCoordinatorMessage>[0]) =>
    sendCoordinatorMessage(input).pipe(Effect.provide(layer));
  const refusal = (input: Parameters<typeof sendCoordinatorMessage>[0]) => Effect.flip(run(input));
  return { run, refusal, sends, delivered, interrupts, holds, dispatched, closed, reads };
};

const expectCoordinatorError = (
  error: unknown,
  reason: CoordinatorError["reason"],
  detail?: string,
) => {
  expect(error).toBeInstanceOf(CoordinatorError);
  const coordinatorError = error as CoordinatorError;
  expect(coordinatorError.reason).toBe(reason);
  if (detail !== undefined) expect(coordinatorError.detail).toBe(detail);
  return coordinatorError;
};

const decodeHold = Schema.decodeUnknownSync(SetHoldParameters);

const asked = (key: string, run: string): OrchestrationV2OpenQuestion => ({
  key,
  text: `Question ${key}?`,
  summary: `Question ${key}?`,
  kind: "just-confirm",
  firstAskedAt: DateTime.makeUnsafe(BEFORE_STATUS),
  runId: RunId.make(run),
});
const openQuestions = [asked("older", "run:1"), asked("one", "run:2"), asked("two", "run:2")];

describe("sendCoordinatorMessage", () => {
  describe("directive", () => {
    it.effect("steers the running turn with the directive prefix", () =>
      Effect.gen(function* () {
        const test = harness();
        const result = yield* test.run({
          threadId: target,
          kind: "directive",
          text: "Rebase now.",
        });
        expect(result).toEqual({
          kind: "directive",
          delivery: "steered",
          runId: RunId.make("run:steer"),
          steerFellBack: false,
        });
        expect(test.sends).toHaveLength(1);
        expect(test.sends[0]).toMatchObject({
          threadId: target,
          mode: "steer",
          message: "Coordinator directive (act on it now, then carry on):\nRebase now.",
        });
        expect(test.interrupts).toEqual([]);
      }),
    );

    it.effect("reports the fallback when the steer starts a turn on an idle thread", () =>
      Effect.gen(function* () {
        const test = harness({ targetIdle: true });
        const call = { threadId: target, kind: "directive", text: "Rebase now." } as const;
        const result = yield* test.run(call);
        expect(result).toMatchObject({ delivery: "started", steerFellBack: true });
        expect(test.sends.map((send) => send.mode)).toEqual(["steer"]);
      }),
    );

    it.effect("sends with auto and reports the fallback when a steer is refused", () =>
      Effect.gen(function* () {
        const test = harness({
          failSend: (input) =>
            input.mode === "steer"
              ? new OrchestratorMcpFailure({
                  code: "thread_not_sendable",
                  message: "open question",
                })
              : undefined,
        });
        const result = yield* test.run({
          threadId: target,
          kind: "directive",
          text: "Rebase now.",
        });
        expect(result).toEqual({
          kind: "directive",
          delivery: "started",
          runId: RunId.make("run:auto"),
          steerFellBack: true,
        });
        expect(test.sends.map((send) => send.mode)).toEqual(["steer", "auto"]);
        expect(test.sends[1]?.message).toBe(
          "Coordinator directive (act on it now, then carry on):\nRebase now.",
        );
        expect(test.sends[1]?.clientRequestId).toBeDefined();
        expect(test.sends[1]?.clientRequestId).toBe(test.sends[0]?.clientRequestId);
      }),
    );

    it.effect("a replayed fallback delivers the directive once and returns the same result", () =>
      Effect.gen(function* () {
        const test = harness({
          failSend: (input) =>
            input.mode === "steer"
              ? new OrchestratorMcpFailure({
                  code: "thread_not_sendable",
                  message: "open question",
                })
              : undefined,
        });
        const call = { threadId: target, kind: "directive", text: "Rebase now." } as const;
        const first = yield* test.run(call);
        const replay = yield* test.run(call);
        expect(first.steerFellBack).toBe(true);
        expect(replay).toEqual(first);
        expect(test.delivered).toHaveLength(1);
        expect(test.delivered[0]?.mode).toBe("auto");
      }),
    );

    it.effect("returns the refusal unchanged and resends nothing for an archived thread", () =>
      Effect.gen(function* () {
        const refused = new OrchestratorMcpFailure({
          code: "thread_not_sendable",
          message: "The thread is archived.",
        });
        const test = harness({ targetArchived: true, failSend: () => refused });
        const error = yield* test.refusal({
          threadId: target,
          kind: "directive",
          text: "Rebase now.",
        });
        expect(error).toBe(refused);
        expect(test.sends.map((send) => send.mode)).toEqual(["steer"]);
      }),
    );

    it.effect("does not fall back for a failure other than thread_not_sendable", () =>
      Effect.gen(function* () {
        const refused = new OrchestratorMcpFailure({
          code: "runtime_mode_escalation_denied",
          message: "above the caller",
        });
        const test = harness({ failSend: () => refused });
        const error = yield* test.refusal({
          threadId: target,
          kind: "directive",
          text: "Rebase now.",
        });
        expect(error).toBe(refused);
        expect(test.sends).toHaveLength(1);
      }),
    );

    it.effect("needs text", () =>
      Effect.gen(function* () {
        const test = harness();
        const error = yield* test.refusal({ threadId: target, kind: "directive" });
        expect(expectCoordinatorError(error, "call_card_invalid").detail).toContain("text");
        expect(test.sends).toEqual([]);
      }),
    );
  });

  describe("heads-up", () => {
    it.effect("queues it for the next turn without interrupting", () =>
      Effect.gen(function* () {
        const test = harness();
        const result = yield* test.run({
          threadId: target,
          kind: "heads-up",
          text: "Main moved.",
        });
        expect(result).toEqual({
          kind: "heads-up",
          delivery: "queued",
          runId: RunId.make("run:queue"),
          steerFellBack: false,
        });
        expect(test.sends).toHaveLength(1);
        expect(test.sends[0]).toMatchObject({
          threadId: target,
          mode: "queue",
          message: "Coordinator heads-up (for your next step):\nMain moved.",
        });
        expect(test.interrupts).toEqual([]);
      }),
    );

    it.effect("needs text", () =>
      Effect.gen(function* () {
        const test = harness();
        const error = yield* test.refusal({ threadId: target, kind: "heads-up" });
        expect(expectCoordinatorError(error, "call_card_invalid").detail).toContain("text");
        expect(test.sends).toEqual([]);
      }),
    );
  });

  describe("stop and pause", () => {
    it.effect("stop interrupts with stop and the reason, and sets no hold", () =>
      Effect.gen(function* () {
        const test = harness();
        const result = yield* test.run({ threadId: target, kind: "stop", reason: "Out of scope." });
        expect(result).toEqual({
          kind: "stop",
          delivery: "stopped",
          runId: RunId.make("run:interrupted"),
          steerFellBack: false,
        });
        expect(test.interrupts).toHaveLength(1);
        expect(test.interrupts[0]).toMatchObject({
          threadId: target,
          stop: true,
          reason: "Out of scope.",
        });
        expect(test.holds).toEqual([]);
        expect(test.sends).toEqual([]);
      }),
    );

    it.effect("pause interrupts without stop and holds the thread until the given time", () =>
      Effect.gen(function* () {
        const test = harness();
        const result = yield* test.run({
          threadId: target,
          kind: "pause",
          reason: "Waiting on the review.",
          until: UNTIL,
        });
        expect(result).toEqual({
          kind: "pause",
          delivery: "paused",
          runId: RunId.make("run:interrupted"),
          steerFellBack: false,
        });
        expect(test.interrupts).toHaveLength(1);
        expect(test.interrupts[0]).toMatchObject({
          threadId: target,
          reason: "Waiting on the review.",
        });
        expect(test.interrupts[0]?.stop).toBeUndefined();
        expect(test.holds).toEqual([
          {
            caller: { kind: "thread", threadId: coordinatorThread },
            input: { threadId: target, until: UNTIL, reason: "Waiting on the review." },
          },
        ]);
      }),
    );

    it.effect("pause keeps the full reason on the interrupt and fits the hold's 200", () =>
      Effect.gen(function* () {
        const test = harness();
        const reason = "r".repeat(280);
        yield* test.run({ threadId: target, kind: "pause", reason, until: UNTIL });
        expect(test.interrupts[0]?.reason).toBe(reason);
        expect(test.holds[0]?.input).toEqual({
          threadId: target,
          until: UNTIL,
          reason: "r".repeat(200),
        });
      }),
    );

    it.effect("pause cuts a 300-code-unit emoji reason to whole emoji the hold accepts", () =>
      Effect.gen(function* () {
        const test = harness();
        const reason = "😀".repeat(150);
        yield* test.run({ threadId: target, kind: "pause", reason, until: UNTIL });
        const held = test.holds[0]?.input;
        expect(held).toBeDefined();
        if (held === undefined || !("reason" in held)) return;
        expect(held.reason.length).toBeLessThanOrEqual(200);
        expect(held.reason.isWellFormed()).toBe(true);
        expect(held.reason).toBe("😀".repeat(100));
        expect(() => decodeHold(held)).not.toThrow();
      }),
    );

    it.effect("pause passes a reason of exactly 200 code units through unchanged", () =>
      Effect.gen(function* () {
        const test = harness();
        const reason = `${"😀".repeat(99)}ab`;
        expect(reason).toHaveLength(200);
        yield* test.run({ threadId: target, kind: "pause", reason, until: UNTIL });
        expect(test.holds[0]?.input).toEqual({ threadId: target, until: UNTIL, reason });
      }),
    );

    it.effect("pause drops a surrogate pair that straddles the 200th code unit", () =>
      Effect.gen(function* () {
        const test = harness();
        const reason = `${"a".repeat(199)}😀tail`;
        yield* test.run({ threadId: target, kind: "pause", reason, until: UNTIL });
        expect(test.holds[0]?.input).toEqual({
          threadId: target,
          until: UNTIL,
          reason: "a".repeat(199),
        });
      }),
    );

    it.effect("pause without until is refused and nothing is interrupted", () =>
      Effect.gen(function* () {
        const test = harness();
        const error = yield* test.refusal({
          threadId: target,
          kind: "pause",
          reason: "Waiting on the review.",
        });
        expect(expectCoordinatorError(error, "call_card_invalid").detail).toContain("until");
        expect(test.interrupts).toEqual([]);
        expect(test.holds).toEqual([]);
      }),
    );

    it.effect("pause without a reason is refused", () =>
      Effect.gen(function* () {
        const test = harness();
        const error = yield* test.refusal({ threadId: target, kind: "pause", until: UNTIL });
        expect(expectCoordinatorError(error, "call_card_invalid").detail).toContain("reason");
        expect(test.interrupts).toEqual([]);
        expect(test.holds).toEqual([]);
      }),
    );

    it.effect("stop without a reason is refused", () =>
      Effect.gen(function* () {
        const test = harness();
        const error = yield* test.refusal({ threadId: target, kind: "stop" });
        expect(expectCoordinatorError(error, "call_card_invalid").detail).toContain("reason");
        expect(test.interrupts).toEqual([]);
      }),
    );
  });

  describe("the questions a message settles", () => {
    it.effect("an answer settles what the last asking run asked, and nothing older", () =>
      Effect.gen(function* () {
        const test = harness({ openQuestions });
        yield* test.run({ threadId: target, kind: "answer", text: "Yes to both." });
        expect(test.sends).toHaveLength(1);
        expect(test.dispatched).toHaveLength(1);
        expect(test.dispatched[0]).toMatchObject({
          type: "thread.coordination.sync",
          threadId: target,
          overseenByThreadId: null,
          waitingCalls: [],
          settledQuestions: [
            { key: "one", runId: "run:2" },
            { key: "two", runId: "run:2" },
          ],
        });
      }),
    );

    it.effect("a directive, a heads-up and an answer that was not sent settle nothing", () =>
      Effect.gen(function* () {
        const test = harness({ openQuestions });
        yield* test.run({ threadId: target, kind: "directive", text: "Rebase now." });
        yield* test.run({ threadId: target, kind: "heads-up", text: "The slot is yours." });
        expect(test.dispatched).toEqual([]);

        const unsent = harness({
          openQuestions,
          failSend: () =>
            new OrchestratorMcpFailure({ code: "thread_not_sendable", message: "Archived." }),
        });
        yield* unsent.refusal({ threadId: target, kind: "answer", text: "Yes." });
        expect(unsent.dispatched).toEqual([]);
      }),
    );
  });

  describe("answer to a pending request", () => {
    it.effect("resolves the request with the given answers", () =>
      Effect.gen(function* () {
        const test = harness({ runtimeRequests: [userInputRequest("pending")] });
        const answers = { schema: "v2" };
        const result = yield* test.run({
          threadId: target,
          kind: "answer",
          text: "Use v2.",
          requestId,
          answers,
        });
        expect(result).toEqual({
          kind: "answer",
          delivery: "answered-request",
          runId: null,
          steerFellBack: false,
        });
        expect(test.dispatched).toHaveLength(1);
        expect(test.dispatched[0]).toMatchObject({
          type: "runtime-request.respond",
          threadId: target,
          requestId,
          answers,
        });
        expect(test.sends).toEqual([]);
      }),
    );

    it.effect("refuses an answer to a request already answered, and dispatches nothing", () =>
      Effect.gen(function* () {
        const test = harness({ runtimeRequests: [userInputRequest("resolved")] });
        const error = yield* test.refusal({
          threadId: target,
          kind: "answer",
          text: "Use v2.",
          requestId,
          answers: { schema: "v2" },
        });
        // The projection records when a request was answered but not by whom.
        expectCoordinatorError(
          error,
          "call_transition_refused",
          `already-answered by other at ${RESOLVED_AT}`,
        );
        expect(test.dispatched).toEqual([]);
        expect(test.sends).toEqual([]);
      }),
    );

    it.effect("refuses a request that is not this thread's question", () =>
      Effect.gen(function* () {
        const test = harness({ runtimeRequests: [] });
        const error = yield* test.refusal({
          threadId: target,
          kind: "answer",
          text: "Use v2.",
          requestId,
          answers: { schema: "v2" },
        });
        expectCoordinatorError(error, "not_found");
        expect(test.dispatched).toEqual([]);
      }),
    );

    it.effect("needs answers with a requestId", () =>
      Effect.gen(function* () {
        const test = harness({ runtimeRequests: [userInputRequest("pending")] });
        const error = yield* test.refusal({
          threadId: target,
          kind: "answer",
          text: "Use v2.",
          requestId,
        });
        expect(expectCoordinatorError(error, "call_card_invalid").detail).toContain("answers");
        expect(test.dispatched).toEqual([]);
      }),
    );
  });

  describe("answer to a status question", () => {
    it.effect("steers a thread that said it needs one, or starts its turn when it is idle", () =>
      Effect.gen(function* () {
        const call = { threadId: target, kind: "answer", text: "Use v2." } as const;
        const running = harness({ records: [record({ needs: "decision" })] });
        expect(yield* running.run(call)).toMatchObject({
          delivery: "steered",
          steerFellBack: false,
        });
        expect(running.sends.map((send) => send.mode)).toEqual(["steer"]);

        const idle = harness({
          records: [record({ needs: "decision" })],
          failSend: (input) =>
            input.mode === "steer"
              ? new OrchestratorMcpFailure({
                  code: "thread_not_sendable",
                  message: "open question",
                })
              : undefined,
        });
        expect(yield* idle.run(call)).toMatchObject({ delivery: "started", steerFellBack: true });
        expect(idle.delivered.map((send) => send.message)).toEqual([
          "Coordinator answer:\nUse v2.",
        ]);
      }),
    );

    it.effect("sends the answer with auto to a thread that said it needs nothing", () =>
      Effect.gen(function* () {
        const test = harness({
          messages: [message("user", BEFORE_STATUS)],
          records: [record({ needs: "nothing" })],
        });
        const result = yield* test.run({ threadId: target, kind: "answer", text: "Use v2." });
        expect(result).toEqual({
          kind: "answer",
          delivery: "started",
          runId: RunId.make("run:auto"),
          steerFellBack: false,
        });
        expect(test.sends).toHaveLength(1);
        expect(test.sends[0]).toMatchObject({
          threadId: target,
          mode: "auto",
          message: "Coordinator answer:\nUse v2.",
        });
      }),
    );

    it.effect("closes questions for the wakes after an answer or a directive", () =>
      Effect.gen(function* () {
        const test = harness();
        yield* test.run({ threadId: target, kind: "answer", text: "Use v2." });
        yield* test.run({ threadId: target, kind: "directive", text: "Rebase now." });
        yield* test.run({ threadId: target, kind: "heads-up", text: "The slot is yours." });
        expect(test.closed).toEqual([target, target]);

        const after = harness({ messages: [message("user", AFTER_STATUS)] });
        yield* after.run({ threadId: target, kind: "answer", text: "Use v2." });
        expect(after.closed).toEqual([target]);
      }),
    );

    it.effect("sends after the person wrote, and leaves the open questions to them", () =>
      Effect.gen(function* () {
        const test = harness({ messages: [message("user", AFTER_STATUS)], openQuestions });
        const result = yield* test.run({ threadId: target, kind: "answer", text: "Use v2." });
        expect(result.delivery).toBe("steered");
        expect(test.sends).toHaveLength(1);
        expect(test.dispatched).toEqual([]);
      }),
    );

    it.effect.each([
      ["a person message at the report's own time", message("user", STATUS_AT)],
      ["an agent's later message", message("agent", AFTER_STATUS)],
    ] as const)("still settles the questions after %s", ([_, earlier]) =>
      Effect.gen(function* () {
        const test = harness({ messages: [earlier], openQuestions });
        yield* test.run({ threadId: target, kind: "answer", text: "Use v2." });
        expect(test.dispatched).toHaveLength(1);
      }),
    );

    it.effect("needs text", () =>
      Effect.gen(function* () {
        const test = harness();
        const error = yield* test.refusal({ threadId: target, kind: "answer" });
        expect(expectCoordinatorError(error, "call_card_invalid").detail).toContain("text");
        expect(test.sends).toEqual([]);
      }),
    );
  });

  describe("who may message", () => {
    it.effect("a thread overseen by another coordinator is not found and gets nothing", () =>
      Effect.gen(function* () {
        const test = harness({ records: [record({ overseer: otherCoordinator })] });
        const error = yield* test.refusal({ threadId: target, kind: "heads-up", text: "Hi." });
        expectCoordinatorError(error, "not_found", "not-overseen");
        expect(test.sends).toEqual([]);
      }),
    );

    it.effect("a released thread is not found and gets nothing", () =>
      Effect.gen(function* () {
        const test = harness({ records: [record({ releasedAt: STATUS_AT })] });
        const error = yield* test.refusal({ threadId: target, kind: "stop", reason: "Done." });
        expectCoordinatorError(error, "not_found", "not-overseen");
        expect(test.interrupts).toEqual([]);
      }),
    );

    it.effect("a thread with no record is not found", () =>
      Effect.gen(function* () {
        const test = harness({ records: [] });
        const error = yield* test.refusal({ threadId: target, kind: "directive", text: "Go." });
        expectCoordinatorError(error, "not_found", "not-overseen");
        expect(test.sends).toEqual([]);
      }),
    );

    it.effect("a thread that is not the coordinator is refused before any read", () =>
      Effect.gen(function* () {
        const test = harness({ scope: scopeFor(strangerThread) });
        const error = yield* test.refusal({ threadId: target, kind: "directive", text: "Go." });
        expectCoordinatorError(error, "grant_refused");
        expect(test.reads).toEqual([]);
        expect(test.sends).toEqual([]);
      }),
    );

    it.effect("an overseen thread cannot message another thread", () =>
      Effect.gen(function* () {
        const test = harness({ scope: scopeFor(target, "overseen") });
        const error = yield* test.refusal({ threadId: target, kind: "heads-up", text: "Hi." });
        expectCoordinatorError(error, "grant_refused");
        expect(test.reads).toEqual([]);
        expect(test.sends).toEqual([]);
      }),
    );
  });

  describe("replays", () => {
    it.effect("a replayed call reuses its request key and a different message does not", () =>
      Effect.gen(function* () {
        const test = harness();
        yield* test.run({ threadId: target, kind: "heads-up", text: "Main moved." });
        yield* test.run({ threadId: target, kind: "heads-up", text: "Main moved." });
        yield* test.run({ threadId: target, kind: "heads-up", text: "Main moved again." });
        const keys = test.sends.map((send) => send.clientRequestId);
        expect(keys[0]).toBeDefined();
        expect(keys[1]).toBe(keys[0]);
        expect(keys[2]).not.toBe(keys[0]);
      }),
    );
  });
});
