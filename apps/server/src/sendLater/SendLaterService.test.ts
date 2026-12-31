// oxlint-disable effecttsgo/node-builtin-import -- seeds and checks attachment files synchronously
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { SendLaterError, SendLaterScheduleInput } from "@t3tools/contracts/sendLater";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderProcesses from "../process/providerProcesses.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SendLater from "./SendLaterService.ts";

const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("These tests run no provider turns"),
};

const layerTest = () => {
  const database = SqlitePersistence.layerMemory;
  return ProviderReplayHarness.layerWithRegistry(
    { name: "send-later" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ).pipe(
    // Its lock refresh every second makes jumps of hours hang the test clock.
    Layer.provide(Layer.succeed(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: true })),
    Layer.provideMerge(database),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-send-later-" }).pipe(
        Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
        Layer.provideMerge(ServerSettings.layerTest()),
      ),
    ),
  );
};

const threadId = ThreadId.make("thread-send-later");

const createThread = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [threadCreatedEvent("send-later:thread", makeThread(threadId, now), now)],
  });
});

type Threads = ThreadManagement.ThreadManagementService["Service"];

/** One run of the server: its own service and clock over the shared database. */
const startServer = (decorate: (real: Threads) => Threads = (real) => real) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const real = yield* ThreadManagement.ThreadManagementService;
    const service = yield* SendLater.make.pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, decorate(real)),
    );
    yield* service.start.pipe(Scope.provide(scope));
    // The forked listeners subscribe before the test changes anything.
    yield* Effect.yieldNow;
    const stop = Scope.close(scope, Exit.void);
    yield* Effect.addFinalizer(() => stop);
    return { service, stop };
  });

type Service = SendLater.SendLaterService["Service"];

const listWhere = (
  service: Service,
  matches: (
    messages: ReadonlyArray<{ readonly held: { readonly reason: string } | null }>,
  ) => boolean,
) =>
  service.subscribe({ threadId }).pipe(
    Stream.filter((list) => matches(list.messages)),
    Stream.runHead,
    Effect.map((list) => Option.getOrThrow(list).messages),
  );
const emptied = (service: Service) => listWhere(service, (messages) => messages.length === 0);
const waiting = (service: Service) =>
  service.subscribe({ threadId }).pipe(
    Stream.runHead,
    Effect.map((list) => Option.getOrThrow(list).messages),
  );
const reasons = (messages: ReadonlyArray<{ readonly held: { readonly reason: string } | null }>) =>
  messages.map((message) => message.held?.reason ?? null);

const input = (
  id: string,
  after: Duration.Input,
  overrides: Partial<SendLaterScheduleInput> = {},
) =>
  Effect.gen(function* () {
    const at = DateTime.addDuration(yield* DateTime.now, after);
    return {
      messageId: MessageId.make(id),
      threadId,
      text: `Text of ${id}`,
      attachments: [],
      sendAt: DateTime.formatIso(at),
      ...overrides,
    } satisfies SendLaterScheduleInput;
  });

const records = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  return yield* threads.getThreadRecords(threadId, ["messages", "runs"]);
});

const sentTexts = records.pipe(
  Effect.map(({ messages }) => messages.map((message) => message.text)),
);

const sendNormally = (id: string) =>
  ThreadMessageIntake.dispatchCommand(
    {
      type: "message.dispatch",
      commandId: CommandId.make(`command:${id}`),
      threadId,
      messageId: MessageId.make(id),
      text: `Text of ${id}`,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "start_immediately" },
    },
    { managesProviders: true },
  );

const failureOf = <A, R>(effect: Effect.Effect<A, SendLaterError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

it.effect("starts a turn in an idle chat at the chosen time, as the person's own message", () =>
  Effect.gen(function* () {
    yield* createThread;
    const { service } = yield* startServer();
    const message = yield* input("idle", "1 hour");
    yield* service.schedule(message);
    yield* service.schedule({ ...message, text: "Scheduled a second time" });

    yield* TestClock.adjust("59 minutes");
    expect(yield* waiting(service)).toHaveLength(1);
    expect(yield* sentTexts).toEqual([]);

    yield* TestClock.adjust("1 minute");
    yield* emptied(service);

    const { messages, runs } = yield* records;
    expect(messages).toMatchObject([
      { id: "idle", text: "Text of idle", createdBy: "user", creationSource: "web" },
    ]);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).not.toBe("queued");
    // A second schedule of a message that has gone stores nothing.
    yield* service.schedule(message);
    expect(yield* waiting(service)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTest())),
);

it.effect("queues behind a working chat without interrupting it", () =>
  Effect.gen(function* () {
    yield* createThread;
    yield* sendNormally("first");
    const before = (yield* records).runs[0]!;
    const { service } = yield* startServer();
    yield* service.schedule(yield* input("second", "1 hour"));

    yield* TestClock.adjust("1 hour");
    yield* emptied(service);

    const { runs } = yield* records;
    expect(runs).toHaveLength(2);
    expect(runs.find((run) => run.id === before.id)!.status).toBe(before.status);
    expect(runs.find((run) => run.userMessageId === "second")).toMatchObject({
      status: "queued",
      explicitQueue: true,
    });
  }).pipe(Effect.scoped, Effect.provide(layerTest())),
);

it.effect("holds every waiting message on Stop until a person sends or retimes it", () =>
  Effect.gen(function* () {
    yield* createThread;
    const { service } = yield* startServer();
    yield* service.schedule(yield* input("soon", "1 hour"));
    yield* service.schedule(yield* input("far", "30 days"));

    yield* service.holdStopped(threadId);
    expect(reasons(yield* waiting(service))).toEqual(["stopped", "stopped"]);
    yield* TestClock.adjust("31 days");
    expect(reasons(yield* waiting(service))).toEqual(["stopped", "stopped"]);
    expect(yield* sentTexts).toEqual([]);

    yield* service.sendNow({ messageId: MessageId.make("soon") });
    expect(yield* sentTexts).toEqual(["Text of soon"]);
    expect(reasons(yield* waiting(service))).toEqual(["stopped"]);

    const retimed = yield* input("far", "1 hour");
    yield* service.update({ messageId: retimed.messageId, sendAt: retimed.sendAt });
    expect(reasons(yield* waiting(service))).toEqual([null]);
    yield* TestClock.adjust("1 hour");
    yield* emptied(service);
    expect(yield* sentTexts).toEqual(["Text of soon", "Text of far"]);
  }).pipe(Effect.scoped, Effect.provide(layerTest())),
);

it.effect("sends up to an hour late after being off, and holds anything later", () =>
  Effect.gen(function* () {
    yield* createThread;
    const first = yield* startServer();
    yield* first.service.schedule(yield* input("over", "1 hour"));
    yield* first.service.schedule(yield* input("within", "62 minutes"));
    yield* first.stop;

    // "over" is 61 minutes late and "within" 59.
    yield* TestClock.adjust("121 minutes");
    const { service } = yield* startServer();

    const left = yield* listWhere(
      service,
      (messages) => messages.length === 1 && messages[0]!.held !== null,
    );
    expect(left).toMatchObject([{ messageId: "over", held: { reason: "late" } }]);
    expect(yield* sentTexts).toEqual(["Text of within"]);
  }).pipe(Effect.scoped, Effect.provide(layerTest())),
);

it.effect("sends once when the server dies between the send and removing the row", () =>
  Effect.gen(function* () {
    yield* createThread;
    const sent = yield* Deferred.make<OrchestrationV2ServerCommand>();
    const dies = yield* startServer((real) => ({
      ...real,
      dispatch: (command) =>
        real
          .dispatch(command)
          .pipe(Effect.andThen(Deferred.succeed(sent, command)), Effect.andThen(Effect.never)),
    }));
    yield* dies.service.schedule(yield* input("once", "1 hour"));
    yield* TestClock.adjust("1 hour");
    const command = yield* Deferred.await(sent);
    yield* dies.stop;

    // Over an hour later, so a row taken for unsent would be listed as late.
    yield* TestClock.adjust("2 hours");
    const { service } = yield* startServer();
    expect(yield* emptied(service)).toEqual([]);

    const threads = yield* ThreadManagement.ThreadManagementService;
    const again = yield* threads.dispatch(command);
    expect(again.replayed).toBe(true);
    const { messages, runs } = yield* records;
    expect([messages.length, runs.length]).toEqual([1, 1]);
  }).pipe(Effect.scoped, Effect.provide(layerTest())),
);

it.effect("either cancels or sends a message that is due, never both", () =>
  Effect.gen(function* () {
    yield* createThread;
    const entered = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    const { service } = yield* startServer((real) => ({
      ...real,
      dispatch: (command) =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
          Effect.andThen(real.dispatch(command)),
        ),
    }));
    yield* service.schedule(yield* input("cancelled", "2 hours"));
    yield* service.cancel({ messageId: MessageId.make("cancelled") });
    yield* service.schedule(yield* input("going", "1 hour"));

    yield* TestClock.adjust("1 hour");
    yield* Deferred.await(entered);
    // The clock has the message, so the cancel has to wait and then find it gone.
    const cancel = yield* failureOf(service.cancel({ messageId: MessageId.make("going") })).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.succeed(gate, undefined);
    expect(yield* Fiber.join(cancel)).toBe("gone");

    yield* TestClock.adjust("2 hours");
    expect(yield* sentTexts).toEqual(["Text of going"]);
    expect(
      yield* failureOf(service.update({ messageId: MessageId.make("going"), sendAt: undefined })),
    ).toBe("gone");
  }).pipe(Effect.scoped, Effect.provide(layerTest())),
);

it.effect("holds waiting messages while turned off and takes no new ones", () =>
  Effect.gen(function* () {
    yield* createThread;
    const { service } = yield* startServer();
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* service.schedule(yield* input("waiting", "1 hour"));

    yield* settings.updateSettings({ sendLater: false });
    yield* listWhere(service, (messages) => messages[0]?.held?.reason === "off");
    expect(yield* failureOf(service.schedule(yield* input("refused", "1 hour")))).toBe("off");

    yield* settings.updateSettings({ sendLater: true });
    yield* TestClock.adjust("2 hours");
    expect(reasons(yield* waiting(service))).toEqual(["off"]);
    expect(yield* sentTexts).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTest())),
);

it.effect("refuses times in the past or over a year ahead", () =>
  Effect.gen(function* () {
    yield* createThread;
    const { service } = yield* startServer();
    expect(yield* failureOf(service.schedule(yield* input("past", "0 millis")))).toBe("time");
    expect(yield* failureOf(service.schedule(yield* input("too-far", "367 days")))).toBe("time");
    expect(yield* waiting(service)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTest())),
);

it.effect("holds a refused message with what to read, and can send it once changed", () =>
  Effect.gen(function* () {
    yield* createThread;
    const { service } = yield* startServer();
    const message = yield* input("refused", "1 hour", {
      modelSelection: { instanceId: ProviderInstanceId.make("missing"), model: "none" },
    });
    yield* service.schedule(message);
    yield* TestClock.adjust("1 hour");
    const [held] = yield* listWhere(service, (messages) => messages[0]?.held != null);
    expect(held).toMatchObject({ held: { reason: "failed" } });
    expect(yield* sentTexts).toEqual([]);

    yield* service.update({
      messageId: message.messageId,
      content: { text: "Fixed", attachments: [] },
    });
    yield* service.sendNow({ messageId: message.messageId });
    expect(yield* sentTexts).toEqual(["Fixed"]);
  }).pipe(Effect.scoped, Effect.provide(layerTest())),
);

it.effect("holds messages of an archived chat and drops those of a deleted one", () =>
  Effect.gen(function* () {
    yield* createThread;
    const { service } = yield* startServer();
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* service.schedule(yield* input("kept", "1 hour"));

    yield* threads.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("command:archive"),
      threadId,
    });
    yield* listWhere(service, (messages) => messages[0]?.held?.reason === "archived");

    yield* threads.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("command:delete"),
      threadId,
    });
    expect(yield* emptied(service)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTest())),
);

it.effect("keeps an attachment out of the upload sweep and deletes it on cancel", () =>
  Effect.gen(function* () {
    yield* createThread;
    const config = yield* ServerConfig.ServerConfig;
    const { service } = yield* startServer();
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    yield* service.schedule(
      yield* input("with-file", "30 days", {
        attachments: [
          { type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 },
        ],
      }),
    );

    const [stored] = (yield* service.subscribe({ threadId }).pipe(
      Stream.runHead,
      Effect.map((list) => Option.getOrThrow(list).messages),
    ))[0]!.attachments;
    expect(stored!.id.startsWith("pending-")).toBe(false);
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: stored!,
    })!;
    expect(NodeFS.existsSync(path)).toBe(true);

    yield* service.cancel({ messageId: MessageId.make("with-file") });
    expect(NodeFS.existsSync(path)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layerTest())),
);
