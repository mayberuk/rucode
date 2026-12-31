import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type {
  DispatchDecisionCard,
  PluginCardError,
  PluginDecisionAnswerProgress,
} from "@t3tools/contracts/pluginCards";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ExternalSessionHolds } from "../../orchestration-v2/ExternalSessionHolds.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import { makeDispatchDecisionSource } from "../dispatch/decisionSource.ts";
import * as PluginCards from "./PluginCards.ts";
import { PluginThreadIndex } from "./PluginThreadIndex.ts";
import * as ThreadCommands from "./threadCommands.ts";

const THREAD = ThreadId.make("thread-1");
const OTHER_THREAD = ThreadId.make("thread-2");
const PROJECT = ProjectId.make("project-1");
const RAISED_AT = "2026-11-21T10:00:00Z";
const ANSWER_TEXT = "Decision d-1: Retry the phase (retry)";

const decisionRecord = (overrides: Record<string, unknown> = {}) => ({
  schema: "decision/1",
  id: "d-1",
  kind: "guard-failure",
  part: "core",
  wave: 2,
  phase: "3",
  question: "The guard failed. What now?",
  options: [
    { key: "retry", label: "Retry the phase", command: "dp retry" },
    { key: "abort", label: "Abort", command: "" },
  ],
  default: "",
  defaultReason: "",
  raisedAt: RAISED_AT,
  applyAfter: "0001-01-01T00:00:00Z",
  state: "open",
  choice: "",
  chosenBy: "",
  resolvedAt: "",
  needsPerson: true,
  grantSession: "grant-session",
  ...overrides,
});

const userLine = (uuid: string, text: string, timestamp: string) =>
  `${JSON.stringify({
    type: "user",
    uuid,
    timestamp,
    sessionId: "s-1",
    message: { role: "user", content: [{ type: "text", text }] },
  })}\n`;

const dpOutput = (code: number, stderr = ""): ProcessRunner.ProcessRunOutput => ({
  stdout: "",
  stderr,
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const PROTECTED = dpOutput(4, "dp: decision d-1 is protected\nERROR_CODE=protected_decision\n");

interface HarnessOptions {
  readonly knownCheckout?: boolean;
  readonly record?: Record<string, unknown>;
  /** The chat the decision's grant session maps to; null leaves it unmapped. */
  readonly mapTo?: ThreadId | null;
  /** Chats working in the decision's checkout, which on its own proves nothing. */
  readonly dirThreads?: ReadonlyArray<ThreadId>;
  /** Commands each chat ran in the decision's checkout. */
  readonly commands?: Partial<Record<ThreadId, ReadonlyArray<string>>>;
  readonly transcript?: boolean;
  /** Chats whose Claude session a terminal holds; the test adds and removes entries. */
  readonly held?: Map<ThreadId, "terminal" | "other">;
  readonly dpInstalled?: boolean;
  readonly delivery?: ThreadManagementService.ThreadManagementSendResult["delivery"];
  /** How many sends are refused before one goes through. */
  readonly sendFailures?: number;
  /** Holds each send until it is opened. */
  readonly sendGate?: Deferred.Deferred<void>;
  /** Holds each dp run until it is opened. */
  readonly dpGate?: Deferred.Deferred<void>;
  readonly dpResults?: Array<ProcessRunner.ProcessRunOutput>;
}

const harness = Effect.fnUntraced(function* (options: HarnessOptions = {}) {
  const layers = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-decision-answer-" });
    const checkout = path.join(root, "repo");
    const decisionsDir = path.join(checkout, ".claude", "work", "decisions");
    const decisionPath = path.join(decisionsDir, "d-1.json");
    yield* fs.makeDirectory(decisionsDir, { recursive: true });
    yield* fs.writeFileString(decisionPath, JSON.stringify(decisionRecord(options.record)));
    const transcriptPath = path.join(root, "projects", "repo", "s-1.jsonl");
    yield* fs.makeDirectory(path.dirname(transcriptPath), { recursive: true });
    yield* fs.writeFileString(transcriptPath, "");
    const bin = path.join(root, "bin");
    yield* fs.makeDirectory(bin);
    yield* fs.writeFileString(path.join(bin, "dp"), "", { mode: 0o755 });

    const otherTranscriptPath = path.join(root, "projects", "repo", "s-2.jsonl");
    yield* fs.writeFileString(otherTranscriptPath, "");

    const mapTo = options.mapTo === undefined ? THREAD : options.mapTo;
    const lookup = {
      threadForClaudeSession: (session: string) =>
        Effect.succeed(session === "grant-session" ? mapTo : null),
      threadsForDir: (dir: string) =>
        Effect.succeed(dir === checkout ? (options.dirThreads ?? []) : []),
    };
    const index = Layer.succeed(PluginThreadIndex, {
      ...lookup,
      threadsByDir: Effect.succeed(new Map()),
      threadForPid: () => Effect.succeed(null),
      claudeTranscript: (threadId) =>
        Effect.succeed(
          options.transcript === false
            ? null
            : threadId === THREAD
              ? { sessionId: "s-1", transcriptPath }
              : threadId === OTHER_THREAD
                ? { sessionId: "s-2", transcriptPath: otherTranscriptPath }
                : null,
        ),
      checkouts: Effect.succeed(options.knownCheckout === false ? [] : [checkout]),
      decisionLookup: Effect.succeed({ ...lookup, checkouts: [checkout] }),
      decisionMappingChanges: Stream.empty,
    });
    const commandItems = (threadId: ThreadId) =>
      (options.commands?.[threadId] ?? []).map(
        (command, ordinal): ThreadCommands.ThreadCommandItem => ({
          threadId,
          turnItemId: TurnItemId.make(`item-${ordinal}`),
          ordinal,
          command,
          output: null,
          exitCode: 0,
          cwd: checkout,
          completedAt: null,
        }),
      );
    const threadCommands = Layer.succeed(ThreadCommands.ThreadCommands, {
      list: (threadId) => Effect.succeed(commandItems(threadId)),
      revision: () => Effect.succeed(null),
      follow: (threadId) =>
        Effect.succeed({ existing: commandItems(threadId), completed: Stream.never }),
    });

    const sends: Array<ThreadManagementService.ThreadManagementSendInput> = [];
    const sendStarted = yield* Queue.unbounded<void>();
    const threadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: () =>
        Effect.succeed({ projectId: PROJECT } as unknown as OrchestrationV2ThreadShell),
      sendToThread: (input) =>
        Effect.gen(function* () {
          sends.push(input);
          yield* Queue.offer(sendStarted, undefined);
          if (options.sendGate !== undefined) yield* Deferred.await(options.sendGate);
          if (sends.length <= (options.sendFailures ?? 0)) {
            return yield* new ThreadManagementService.ThreadManagementThreadArchivedError({
              threadId: input.threadId,
            });
          }
          return {
            delivery: options.delivery ?? "started",
          } as unknown as ThreadManagementService.ThreadManagementSendResult;
        }),
    });

    const dpRuns = yield* Queue.unbounded<ProcessRunner.ProcessRunInput>();
    const dpResults = [...(options.dpResults ?? [])];
    const runner = Layer.mock(ProcessRunner.ProcessRunner)({
      run: (input) =>
        Effect.gen(function* () {
          if (options.dpGate !== undefined) yield* Deferred.await(options.dpGate);
          const result = dpResults.shift() ?? dpOutput(0);
          if (result.code === 0) {
            yield* fs.writeFileString(
              decisionPath,
              JSON.stringify(
                decisionRecord({
                  ...options.record,
                  state: "answered",
                  choice: input.args?.[3],
                  chosenBy: "person",
                  resolvedAt: "2026-11-21T10:30:00Z",
                }),
              ),
            );
          }
          yield* Queue.offer(dpRuns, input);
          return result;
        }).pipe(Effect.orDie),
    });

    const services = Layer.mergeAll(index, threadManagement, runner);
    const holdChanges = yield* PubSub.unbounded<void>();
    const holds = Layer.succeed(ExternalSessionHolds, {
      changes: Stream.fromPubSub(holdChanges),
      heldBy: (threadId) => {
        const owner = options.held?.get(threadId);
        return owner === undefined ? null : { owner, name: null };
      },
    });
    const source = yield* makeDispatchDecisionSource({
      initiativesRoot: path.join(root, "initiatives"),
    }).pipe(Effect.provide(Layer.merge(services, holds)));
    const progress = yield* Queue.unbounded<PluginDecisionAnswerProgress | null>();
    const cards = yield* PluginCards.make({
      cardSources: [],
      liveSources: [],
      decisionSource: Effect.succeed({
        ...source,
        setProgress: (threadId, cardId, next) =>
          source
            .setProgress(threadId, cardId, next)
            .pipe(Effect.andThen(Queue.offer(progress, next))),
      }),
    }).pipe(
      Effect.provide(Layer.mergeAll(services, threadCommands, holds)),
      Effect.provideService(HostProcess.Environment, {
        PATH: options.dpInstalled === false ? path.join(root, "empty") : bin,
      }),
      Effect.provideService(HostProcess.HomeDirectory, root),
    );
    const flow = { answer: cards.answerDecision };
    const card = Effect.map(
      source.cardsForThread(THREAD),
      (cards) => (cards as ReadonlyArray<DispatchDecisionCard>)[0],
    );
    const cardsIn = (threadId: ThreadId) =>
      cards.subscribeThread(threadId).pipe(
        Stream.runHead,
        Effect.map((snapshot) =>
          Option.match(snapshot, {
            onNone: () => [],
            onSome: ({ cards }) => cards as ReadonlyArray<DispatchDecisionCard>,
          }),
        ),
      );
    return {
      flow,
      cardsIn,
      holdChanged: PubSub.publish(holdChanges, undefined),
      cardsChanging: (threadId: ThreadId) =>
        Effect.gen(function* () {
          const snapshots = yield* Queue.unbounded<ReadonlyArray<DispatchDecisionCard>>();
          yield* cards.subscribeThread(threadId).pipe(
            Stream.runForEach(({ cards }) =>
              Queue.offer(snapshots, cards as ReadonlyArray<DispatchDecisionCard>),
            ),
            Effect.forkScoped,
          );
          return snapshots;
        }),
      cardId: `dispatch.decision:${checkout}#d-1`,
      checkout,
      transcriptPath,
      dpPath: path.join(bin, "dp"),
      sends,
      sendStarted,
      dpRuns,
      progress,
      card,
      append: (line: string) => fs.writeFileString(transcriptPath, line, { flag: "a" }),
    };
  }).pipe(Effect.provide(layers));
});

type Harness = Effect.Success<ReturnType<typeof harness>>;

const answer = (h: Harness, optionKey = "retry", threadId = THREAD) =>
  h.flow.answer({ threadId, cardId: h.cardId, optionKey });

const failureOf = <A>(effect: Effect.Effect<A, PluginCardError>) =>
  effect.pipe(
    Effect.result,
    Effect.map((result) => (Result.isFailure(result) ? result.failure.reason : "succeeded")),
  );

const takeProgress = (h: Harness, count: number) =>
  Effect.forEach(Array.from({ length: count }), () => Queue.take(h.progress));

const buttonDpArgs = (h: Harness, key: string) => [
  "decision",
  "answer",
  "d-1",
  key,
  "--dir",
  h.checkout,
  "--actor",
  "person",
  "--operator=rucode",
  `--confirm=decision answer d-1 ${key}`,
  "--json",
];

it.effect("records a guarded decision by the person's press alone, never by a chat message", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    // The agent writes the approval words itself.
    yield* h.append(userLine("u-agent", ANSWER_TEXT, "2026-11-21T10:20:00Z"));
    assert.strictEqual((yield* h.card)?.data.state, "open");
    assert.strictEqual(yield* Queue.size(h.dpRuns), 0);

    assert.deepStrictEqual(yield* answer(h), { delivery: "started" });

    const run = yield* Queue.take(h.dpRuns);
    assert.deepStrictEqual(run.args, buttonDpArgs(h, "retry"));
    assert.strictEqual(run.command, h.dpPath);
    assert.deepStrictEqual(
      h.sends.map((send) => [
        send.threadId,
        send.projectId,
        send.text,
        send.mode,
        send.createdBy,
        send.creationSource,
      ]),
      [[THREAD, PROJECT, ANSWER_TEXT, "auto", "user", "web"]],
    );
    assert.deepStrictEqual(
      (yield* takeProgress(h, 2)).map((step) => step?.status ?? null),
      ["recording", null],
    );
    assert.strictEqual((yield* h.card)?.data.state, "answered");
  }),
);

it.effect("leaves no message in the chat when dp refuses the answer", () =>
  Effect.gen(function* () {
    const h = yield* harness({ dpResults: [PROTECTED] });

    const reason = yield* failureOf(answer(h));

    assert.deepStrictEqual(h.sends, []);
    assert.strictEqual(reason, "protected-decision");
    const [recording, failure] = yield* takeProgress(h, 2);
    const attemptId = recording?.attemptId;
    if (attemptId === undefined) throw new Error("Missing attempt ID");
    assert.deepStrictEqual(failure, {
      optionKey: "retry",
      status: "failed",
      reason: "protected-decision",
      detail: "dp: decision d-1 is protected",
      attemptId,
    });
    const card = yield* h.card;
    assert.strictEqual(card?.data.state, "open");
    assert.deepStrictEqual(card?.data.answer, failure);
  }),
);

it.effect.each([
  { delivery: "queued", expected: "queued" },
  { delivery: "steered", expected: "started" },
] as const)("reports a $delivery send as $expected", ({ delivery, expected }) =>
  Effect.gen(function* () {
    const h = yield* harness({ delivery });
    assert.deepStrictEqual(yield* answer(h), { delivery: expected });
  }),
);

it.effect.each([
  {
    name: "an answered decision",
    options: { record: { state: "answered", choice: "abort" } },
    reason: "decision-closed",
  },
  {
    name: "a defaulted decision",
    options: { record: { state: "defaulted", choice: "abort" } },
    reason: "decision-closed",
  },
  { name: "an unknown option", options: {}, key: "skip", reason: "unknown-option" },
  {
    name: "a decision outside known checkouts",
    options: { knownCheckout: false },
    reason: "unknown-card",
  },
  {
    name: "a decision mapped to another chat",
    options: { mapTo: OTHER_THREAD },
    reason: "not-this-chat",
  },
  { name: "an unmapped decision", options: { mapTo: null }, reason: "not-this-chat" },
  {
    name: "a chat with no Claude transcript",
    options: { transcript: false },
    reason: "terminal-only",
  },
  {
    name: "a chat whose session a terminal holds",
    options: { held: new Map([[THREAD, "terminal"]]) },
    reason: "terminal-only",
  },
  { name: "a missing dp", options: { dpInstalled: false }, reason: "dp-missing" },
] satisfies ReadonlyArray<{
  name: string;
  options: HarnessOptions;
  key?: string;
  reason: PluginCardError["reason"];
}>)("refuses $name with $reason and posts nothing", ({ options, key, reason }) =>
  Effect.gen(function* () {
    const h = yield* harness(options);
    assert.strictEqual(yield* failureOf(answer(h, key)), reason);
    assert.deepStrictEqual(h.sends, []);
    assert.strictEqual(yield* Queue.size(h.dpRuns), 0);
    assert.strictEqual(yield* Queue.size(h.progress), 0);
  }),
);

it.effect("tells the person to close the terminal, then answers once it lets go", () =>
  Effect.gen(function* () {
    const held = new Map<ThreadId, "terminal" | "other">();
    const h = yield* harness({ held });
    assert.deepStrictEqual((yield* h.card)?.data.answerable, "yes");

    held.set(THREAD, "terminal");
    const refused = yield* answer(h).pipe(Effect.flip);
    assert.strictEqual(refused.reason, "terminal-only");
    assert.include(refused.message, "open in a terminal");
    assert.deepStrictEqual(h.sends, []);
    assert.strictEqual(yield* Queue.size(h.dpRuns), 0);
    assert.strictEqual((yield* h.card)?.data.answerable, "terminal-only");

    held.delete(THREAD);
    assert.strictEqual((yield* h.card)?.data.answerable, "yes");
    assert.deepStrictEqual(yield* answer(h), { delivery: "started" });
    yield* Queue.take(h.dpRuns);
    assert.strictEqual(h.sends.length, 1);
  }),
);

it.effect("pushes the card again, with its new answerable value, when a hold starts or ends", () =>
  Effect.gen(function* () {
    const held = new Map<ThreadId, "terminal" | "other">();
    const h = yield* harness({ held });
    const snapshots = yield* h.cardsChanging(THREAD);
    const pushed = Effect.map(Queue.takeAll(snapshots), (batches) =>
      batches.map((cards) => cards.map((card) => card.data.answerable)),
    );
    assert.deepStrictEqual(
      yield* Queue.take(snapshots).pipe(
        Effect.map((cards) => cards.map((card) => card.data.answerable)),
      ),
      ["yes"],
    );

    held.set(THREAD, "terminal");
    yield* h.holdChanged;
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(yield* pushed, [["terminal-only"]]);

    held.delete(THREAD);
    yield* h.holdChanged;
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(yield* pushed, [["yes"]]);
  }),
);

it.effect("refuses a card that names no decision on disk", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    for (const cardId of [
      `dispatch.decision:${h.checkout}#d-404`,
      "dispatch.decision:no-key",
      "gitty.push:x",
    ]) {
      assert.strictEqual(
        yield* failureOf(h.flow.answer({ threadId: THREAD, cardId, optionKey: "retry" })),
        "unknown-card",
      );
    }
    assert.deepStrictEqual(h.sends, []);
  }),
);

it.effect("asks for the answer from the chat that asked, not the chat it maps to", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    assert.strictEqual(yield* failureOf(answer(h, "retry", OTHER_THREAD)), "not-this-chat");
    assert.deepStrictEqual(h.sends, []);
  }),
);

it.effect("refuses a decision the chat neither raised nor maps to", () =>
  Effect.gen(function* () {
    const h = yield* harness({ mapTo: null, dirThreads: [THREAD] });
    assert.strictEqual(yield* failureOf(answer(h)), "not-this-chat");
    assert.deepStrictEqual(h.sends, []);
  }),
);

it.effect("answers a decision this chat raised when no session maps it", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      mapTo: null,
      dirThreads: [THREAD],
      commands: { [THREAD]: ["dp decision wait d-1"] },
    });
    assert.deepStrictEqual(yield* answer(h), { delivery: "started" });
    const run = yield* Queue.take(h.dpRuns);
    assert.deepStrictEqual(run.args, buttonDpArgs(h, "retry"));
  }),
);

it.effect("does not let `dp decision show` in another chat answer it", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      mapTo: null,
      dirThreads: [OTHER_THREAD],
      commands: { [OTHER_THREAD]: ["dp decision show d-1"] },
    });
    assert.deepStrictEqual(
      (yield* h.cardsIn(OTHER_THREAD)).map((card) => [card.id, card.data.answerable]),
      [[h.cardId, "terminal-only"]],
    );
    assert.strictEqual(yield* failureOf(answer(h, "retry", OTHER_THREAD)), "not-this-chat");
    assert.deepStrictEqual(h.sends, []);
  }),
);

it.effect("reports a dp that cannot be run as dp-failed", () =>
  Effect.gen(function* () {
    const h = yield* harness({ dpResults: [dpOutput(2)] });
    assert.strictEqual(yield* failureOf(answer(h)), "dp-failed");
    const last = (yield* takeProgress(h, 2))[1];
    assert.deepStrictEqual(
      [last?.status, last?.reason, last?.detail],
      ["failed", "dp-failed", "dp exited with code 2."],
    );
    assert.deepStrictEqual(h.sends, []);
  }),
);

it.effect("refuses a second answer while the first is in progress, and posts once", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const h = yield* harness({ sendGate: gate });
    const first = yield* answer(h).pipe(Effect.forkChild);
    yield* Queue.take(h.sendStarted);
    assert.strictEqual(yield* failureOf(answer(h)), "answer-in-progress");
    assert.strictEqual(
      yield* failureOf(
        h.flow.answer({
          threadId: THREAD,
          cardId: `dispatch.decision:${h.checkout}/.#d-1`,
          optionKey: "abort",
        }),
      ),
      "answer-in-progress",
    );
    yield* Deferred.succeed(gate, undefined);
    assert.deepStrictEqual(yield* Fiber.join(first), { delivery: "started" });
    assert.strictEqual(h.sends.length, 1);
  }),
);

it.effect("still tells the chat when the request is interrupted while dp records", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const h = yield* harness({ dpGate: gate });
    const request = yield* answer(h).pipe(Effect.forkChild);
    assert.strictEqual((yield* Queue.take(h.progress))?.status, "recording");
    yield* Fiber.interrupt(request);
    assert.strictEqual(yield* failureOf(answer(h, "skip")), "answer-in-progress");

    yield* Deferred.succeed(gate, undefined);
    yield* Queue.take(h.sendStarted);
    assert.deepStrictEqual(
      h.sends.map((send) => send.text),
      [ANSWER_TEXT],
    );
  }),
);

it.effect("tells the chat on a later try, under the same ids, when a send is refused", () =>
  Effect.gen(function* () {
    const h = yield* harness({ sendFailures: 1 });

    assert.deepStrictEqual(yield* answer(h), { delivery: "started" });

    assert.strictEqual(h.sends.length, 2);
    assert.deepStrictEqual(h.sends[1], h.sends[0]);
  }),
);

it.effect("says so when the answer is recorded but the chat cannot be told", () =>
  Effect.gen(function* () {
    const h = yield* harness({ sendFailures: Number.POSITIVE_INFINITY });

    assert.strictEqual(yield* failureOf(answer(h)), "message-refused");

    assert.strictEqual(h.sends.length, 3);
    assert.strictEqual((yield* h.card)?.data.state, "answered");
    assert.strictEqual(yield* Queue.size(h.dpRuns), 1);
  }),
);

it.effect("frees the decision for another answer once a refusal ends", () =>
  Effect.gen(function* () {
    const h = yield* harness({ dpResults: [PROTECTED] });
    assert.strictEqual(yield* failureOf(answer(h, "skip")), "unknown-option");
    assert.strictEqual(yield* failureOf(answer(h)), "protected-decision");
    assert.deepStrictEqual(yield* answer(h, "abort"), { delivery: "started" });
    assert.deepStrictEqual(
      h.sends.map((send) => send.text),
      ["Decision d-1: Abort (abort)"],
    );
  }),
);
