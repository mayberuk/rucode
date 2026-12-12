import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as IntentExecutor from "./IntentExecutor.ts";

const ENVIRONMENT = EnvironmentId.make("env-instruction-host");
const PROJECT = ProjectId.make("project-instruction-target");
const DRIVER_PROJECT = ProjectId.make("project-pair-driver");
const STANDALONE = ThreadId.make(
  "mcp:launch:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
);
const DRIVER = ThreadId.make("thread:dp-pair:dpi-0123456789abcdef0123456789abcdef01234567");
const LONG_THREAD = ThreadId.make("t".repeat(200));
const SHORT_THREAD = ThreadId.make("a");

const stop = {
  id: "ins-0123456789ab",
  run: "notes-ux",
  threadId: STANDALONE,
  kind: "stop",
} as const;

const sendStop = {
  projectId: PROJECT,
  commandId: "command:dp-instruction:ins-0123456789ab",
  threadId: STANDALONE,
  messageId: "message:dp-instruction:ins-0123456789ab",
  text: `Operator instruction ins-0123456789ab for run notes-ux: stop.
Check it before acting: dp instruction check notes-ux ins-0123456789ab
Then record your answer: dp instruction ack notes-ux ins-0123456789ab --outcome=accepted|declined [--note=<text>]`,
  attachments: [],
  mode: "auto",
  createdBy: "user",
  creationSource: "server",
} as const;

const note = { ...stop, id: "ins-fedcba987654", kind: "note" } as const;
const sendNote = {
  ...sendStop,
  commandId: "command:dp-instruction:ins-fedcba987654",
  messageId: "message:dp-instruction:ins-fedcba987654",
  text: `Operator instruction ins-fedcba987654 for run notes-ux: note.
Check it before acting: dp instruction check notes-ux ins-fedcba987654
Then record your answer: dp instruction ack notes-ux ins-fedcba987654 --outcome=accepted|declined [--note=<text>]`,
};

const makeShell = (
  threadId: ThreadId,
  {
    projectId = PROJECT,
    deletedAt = null,
  }: Partial<Pick<OrchestrationV2ThreadShell, "projectId" | "deletedAt">> = {},
) => ({ id: threadId, projectId, deletedAt }) as OrchestrationV2ThreadShell;

type Delivery = ThreadManagement.ThreadManagementSendResult["delivery"];
type SendEffect = ReturnType<ThreadManagement.ThreadManagementServiceShape["sendToThread"]>;
type ExpectedSend = {
  readonly input: Omit<ThreadManagement.ThreadManagementSendInput, "commandId" | "messageId"> & {
    readonly commandId: string;
    readonly messageId: string;
  };
  readonly result: SendEffect;
};

const sent = (delivery: Delivery): SendEffect =>
  Effect.succeed({ delivery } as ThreadManagement.ThreadManagementSendResult);

const makeWorld = (options: {
  readonly threadId: ThreadId;
  readonly lookup: ReturnType<ThreadManagement.ThreadManagementServiceShape["getThreadShell"]>;
  readonly reads: number;
  readonly sends: ReadonlyArray<ExpectedSend>;
}) => {
  let reads = 0;
  let sends = 0;
  const layer = IntentExecutor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) =>
            Effect.suspend(() => {
              expect(threadId).toBe(options.threadId);
              expect(++reads).toBeLessThanOrEqual(options.reads);
              return options.lookup;
            }),
          sendToThread: (input) =>
            Effect.suspend(() => {
              const expected = options.sends[sends++];
              if (expected === undefined) throw new Error(`Unexpected send to ${input.threadId}`);
              expect(input).toStrictEqual(expected.input);
              return expected.result;
            }),
        }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      ),
    ),
  );
  return {
    layer,
    assertCalls: () =>
      expect({ reads, sends }).toEqual({ reads: options.reads, sends: options.sends.length }),
  };
};

const run = <A>(
  options: Parameters<typeof makeWorld>[0],
  use: (executor: IntentExecutor.IntentExecutor["Service"]) => Effect.Effect<A>,
) => {
  const world = makeWorld(options);
  return Effect.gen(function* () {
    const result = yield* use(yield* IntentExecutor.IntentExecutor);
    world.assertCalls();
    return result;
  }).pipe(Effect.provide(world.layer));
};

describe("IntentExecutor.deliverInstruction", () => {
  const hostedCases = [
    {
      name: "sends stop to the standalone launch thread and reports a started turn",
      instruction: stop,
      shell: makeShell(STANDALONE),
      input: sendStop,
      delivery: "started",
    },
    {
      name: "sends hold to the pair driver in its project and reports a steer",
      instruction: { ...stop, threadId: DRIVER, kind: "hold" },
      shell: makeShell(DRIVER, { projectId: DRIVER_PROJECT }),
      input: {
        ...sendStop,
        projectId: DRIVER_PROJECT,
        threadId: DRIVER,
        text: `Operator instruction ins-0123456789ab for run notes-ux: hold.
Check it before acting: dp instruction check notes-ux ins-0123456789ab
Then record your answer: dp instruction ack notes-ux ins-0123456789ab --outcome=accepted|declined [--note=<text>]`,
      },
      delivery: "steered",
    },
    {
      name: "sends resume with the shortest run and longest thread id and reports a queue",
      instruction: { ...stop, run: "r", threadId: LONG_THREAD, kind: "resume" },
      shell: makeShell(LONG_THREAD),
      input: {
        ...sendStop,
        threadId: LONG_THREAD,
        text: `Operator instruction ins-0123456789ab for run r: resume.
Check it before acting: dp instruction check r ins-0123456789ab
Then record your answer: dp instruction ack r ins-0123456789ab --outcome=accepted|declined [--note=<text>]`,
      },
      delivery: "queued",
    },
    {
      name: "sends the note pointer with the longest run and shortest thread id and reports a restart",
      instruction: {
        ...note,
        run: "notes-ux-0123456789abcdef0123456789abcdef0123456789abcdef0123456",
        threadId: SHORT_THREAD,
      },
      shell: makeShell(SHORT_THREAD),
      input: {
        ...sendNote,
        threadId: SHORT_THREAD,
        text: `Operator instruction ins-fedcba987654 for run notes-ux-0123456789abcdef0123456789abcdef0123456789abcdef0123456: note.
Check it before acting: dp instruction check notes-ux-0123456789abcdef0123456789abcdef0123456789abcdef0123456 ins-fedcba987654
Then record your answer: dp instruction ack notes-ux-0123456789abcdef0123456789abcdef0123456789abcdef0123456 ins-fedcba987654 --outcome=accepted|declined [--note=<text>]`,
      },
      delivery: "restarted",
    },
  ] as const;

  it.effect.each(hostedCases)("$name", ({ instruction, shell, input, delivery }) =>
    Effect.gen(function* () {
      const result = yield* run(
        {
          threadId: instruction.threadId,
          lookup: Effect.succeed(shell),
          reads: 1,
          sends: [{ input, result: sent(delivery) }],
        },
        (executor) => executor.deliverInstruction(ENVIRONMENT, instruction),
      );
      expect(result).toStrictEqual({ delivery, message: null });
    }),
  );

  it.effect.each([1, "unbounded"] as const)(
    "reuses both receipt ids with delivery concurrency %s",
    (concurrency) =>
      Effect.gen(function* () {
        const secondSendStarted = yield* Deferred.make<void>();
        const first =
          concurrency === 1
            ? sent("started")
            : Deferred.await(secondSendStarted).pipe(Effect.andThen(sent("started")));
        const result = yield* run(
          {
            threadId: STANDALONE,
            lookup: Effect.succeed(makeShell(STANDALONE)),
            reads: 2,
            sends: [
              { input: sendStop, result: first },
              {
                input: sendStop,
                result: Deferred.succeed(secondSendStarted, undefined).pipe(
                  Effect.andThen(sent("started")),
                ),
              },
            ],
          },
          (executor) =>
            Effect.all(
              [
                executor.deliverInstruction(ENVIRONMENT, stop),
                executor.deliverInstruction(ENVIRONMENT, { ...stop }),
              ],
              { concurrency },
            ),
        );
        expect(result).toStrictEqual([
          { delivery: "started", message: null },
          { delivery: "started", message: null },
        ]);
      }),
  );

  it.effect("uses separate receipt ids for distinct instructions delivered out of order", () =>
    Effect.gen(function* () {
      const result = yield* run(
        {
          threadId: STANDALONE,
          lookup: Effect.succeed(makeShell(STANDALONE)),
          reads: 2,
          sends: [
            { input: sendNote, result: sent("started") },
            { input: sendStop, result: sent("steered") },
          ],
        },
        (executor) =>
          Effect.gen(function* () {
            const later = yield* executor.deliverInstruction(ENVIRONMENT, note);
            const earlier = yield* executor.deliverInstruction(ENVIRONMENT, stop);
            return [later, earlier];
          }),
      );
      expect(result).toStrictEqual([
        { delivery: "started", message: null },
        { delivery: "steered", message: null },
      ]);
    }),
  );

  it.effect.each([
    { state: "missing", shell: null },
    {
      state: "deleted",
      shell: makeShell(STANDALONE, { deletedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z") }),
    },
  ])("skips sending to a $state thread and reports thread_missing", ({ shell }) =>
    Effect.gen(function* () {
      const result = yield* run(
        { threadId: STANDALONE, lookup: Effect.succeed(shell), reads: 1, sends: [] },
        (executor) => executor.deliverInstruction(ENVIRONMENT, stop),
      );
      expect(result).toStrictEqual({ delivery: "failed", message: "thread_missing" });
    }),
  );

  it.effect("returns the lookup error as a failed delivery without attempting a send", () =>
    Effect.gen(function* () {
      const result = yield* run(
        {
          threadId: DRIVER,
          lookup: Effect.fail(new Orchestrator.OrchestratorProjectionError({ threadId: DRIVER })),
          reads: 1,
          sends: [],
        },
        (executor) => executor.deliverInstruction(ENVIRONMENT, { ...stop, threadId: DRIVER }),
      );
      expect(result).toStrictEqual({
        delivery: "failed",
        message:
          "Failed to load orchestration projection for thread thread:dp-pair:dpi-0123456789abcdef0123456789abcdef01234567.",
      });
    }),
  );

  it.effect("returns the thread service's archived refusal message", () =>
    Effect.gen(function* () {
      const result = yield* run(
        {
          threadId: DRIVER,
          lookup: Effect.succeed({
            ...makeShell(DRIVER),
            archivedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
          }),
          reads: 1,
          sends: [
            {
              input: { ...sendStop, threadId: DRIVER },
              result: Effect.fail(
                new ThreadManagement.ThreadManagementThreadArchivedError({ threadId: DRIVER }),
              ),
            },
          ],
        },
        (executor) => executor.deliverInstruction(ENVIRONMENT, { ...stop, threadId: DRIVER }),
      );
      expect(result).toStrictEqual({
        delivery: "failed",
        message:
          "Thread thread:dp-pair:dpi-0123456789abcdef0123456789abcdef01234567 is archived and cannot receive messages.",
      });
    }),
  );

  it.effect("returns the send error when the target disappears after lookup", () =>
    Effect.gen(function* () {
      const result = yield* run(
        {
          threadId: DRIVER,
          lookup: Effect.succeed(makeShell(DRIVER, { projectId: DRIVER_PROJECT })),
          reads: 1,
          sends: [
            {
              input: { ...sendStop, projectId: DRIVER_PROJECT, threadId: DRIVER },
              result: Effect.fail(
                new ThreadManagement.ThreadManagementThreadNotFoundError({
                  projectId: DRIVER_PROJECT,
                  threadId: DRIVER,
                }),
              ),
            },
          ],
        },
        (executor) => executor.deliverInstruction(ENVIRONMENT, { ...stop, threadId: DRIVER }),
      );
      expect(result).toStrictEqual({
        delivery: "failed",
        message:
          "Thread thread:dp-pair:dpi-0123456789abcdef0123456789abcdef01234567 was not found in project project-pair-driver.",
      });
    }),
  );

  it.effect("reports failure when the accepted message has no durable run projection", () =>
    Effect.gen(function* () {
      const result = yield* run(
        {
          threadId: STANDALONE,
          lookup: Effect.succeed(makeShell(STANDALONE)),
          reads: 1,
          sends: [
            {
              input: sendStop,
              result: Effect.fail(
                new ThreadManagement.ThreadManagementDurableRunProjectionError({
                  threadId: STANDALONE,
                  messageId: MessageId.make("message:dp-instruction:ins-0123456789ab"),
                }),
              ),
            },
          ],
        },
        (executor) => executor.deliverInstruction(ENVIRONMENT, stop),
      );
      expect(result).toStrictEqual({
        delivery: "failed",
        message:
          "Message message:dp-instruction:ins-0123456789ab was accepted on thread mcp:launch:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef without a durable run projection.",
      });
    }),
  );

  it.effect("returns a send failure's message and retries with both original receipt ids", () =>
    Effect.gen(function* () {
      const result = yield* run(
        {
          threadId: STANDALONE,
          lookup: Effect.succeed(makeShell(STANDALONE)),
          reads: 2,
          sends: [
            {
              input: sendStop,
              result: Effect.fail(
                new ThreadManagement.ThreadManagementWorktreeRestoreError({
                  threadId: STANDALONE,
                  cause: new Error("The repository is unavailable."),
                }),
              ),
            },
            { input: sendStop, result: sent("started") },
          ],
        },
        (executor) =>
          Effect.gen(function* () {
            const failed = yield* executor.deliverInstruction(ENVIRONMENT, stop);
            const retried = yield* executor.deliverInstruction(ENVIRONMENT, stop);
            return [failed, retried];
          }),
      );
      expect(result).toStrictEqual([
        {
          delivery: "failed",
          message:
            "Couldn't recreate the missing workspace of thread mcp:launch:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef, so the message was not sent. The repository is unavailable.",
        },
        { delivery: "started", message: null },
      ]);
    }),
  );
});
