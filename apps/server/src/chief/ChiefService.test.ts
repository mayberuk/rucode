import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { CHIEF_SNAPSHOT_WAKE_LIMIT, type ChiefSnapshot } from "@t3tools/contracts/chief";
import { CoordinatorError } from "@t3tools/contracts/coordinator";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { promiseModeOf } from "@t3tools/contracts/promises";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { CoordinatorDirectory } from "../coordinator/CoordinatorDirectory.ts";
import * as Coordinator from "../coordinator/CoordinatorService.ts";
import * as WakeScheduler from "../coordinator/WakeScheduler.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { CommandReceiptStoreV2 } from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ChiefCards from "./ChiefCards.ts";
import * as ChiefDirectory from "./ChiefDirectory.ts";
import * as PromiseEntries from "../promises/PromiseEntries.ts";
import * as ChiefRecords from "./ChiefRecords.ts";
import * as ChiefService from "./ChiefService.ts";
import { server } from "./chiefFlow.testkit.ts";
import * as Services from "./services.ts";

const desk = EnvironmentId.make("desk");
const scratch = ProjectId.make("project:scratch");
const repository = ProjectId.make("project:repository");
const named = ThreadId.make("thread:named");
const input = { providerInstanceId: ProviderInstanceId.make("claudeAgent"), model: "model-a" };
const freshProfile = {
  on: true,
  createdAt: "1970-01-01T00:00:00.000Z",
  maySettings: true,
  notify: "questions-and-ready",
} as const;

const chat = (id: ThreadId, overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
  ({
    id,
    projectId: repository,
    worktreePath: "/work/repository",
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const fixture = (
  options: {
    readonly chiefThreadId?: ThreadId;
    readonly failSelectionOnce?: boolean;
    readonly rejectFirstCommand?: boolean;
    readonly chats?: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly linked?: ReadonlyArray<{ environmentId: EnvironmentId; createdAt: string }>;
    readonly coordinator?: Partial<Coordinator.CoordinatorService["Service"]>;
  } = {},
) =>
  Effect.gen(function* () {
    const chats = new Map(options.chats?.map((entry) => [entry.id, entry]));
    const commands: OrchestrationV2ServerCommand[] = [];
    const sent: ThreadManagement.ThreadManagementSendInput[] = [];
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    let failSelection = options.failSelectionOnce;
    const settings = Layer.effect(
      ServerSettings.ServerSettingsService,
      Effect.map(ServerSettings.ServerSettingsService, (service) => ({
        ...service,
        updateSettings: (patch, guard) => {
          if (failSelection && patch.chiefThreadId) {
            failSelection = false;
            return Effect.fail(
              new ServerSettingsError({
                settingsPath: "<memory>",
                operation: "write-file",
                cause: "disk full",
              }),
            );
          }
          return service.updateSettings(patch, guard);
        },
      })),
    ).pipe(
      Layer.provide(ServerSettings.layerTest({ chiefThreadId: options.chiefThreadId ?? null })),
    );
    const inputs = ChiefDirectory.layer.pipe(
      Layer.provideMerge(ChiefRecords.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          settings,
          Layer.succeed(CoordinatorDirectory, {
            peers: Effect.succeed([]),
            chiefs: Effect.succeed(options.linked ?? []),
            resolveFor: () => Effect.succeed({ kind: "none", unreachable: [] }),
          }),
          Layer.succeed(ServerEnvironment, {
            getEnvironmentId: Effect.succeed(desk),
            getDescriptor: Effect.never,
          }),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the real folders need Git and a home directory; Chief only asks which project is the scratch one.
          Layer.mock(ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            ensureScratchProject: Effect.succeed({ projectId: scratch }),
            isScratchProject: (id) => Effect.succeed(id === scratch),
            folderForThread: ({ threadId }) => Effect.succeedSome(`/scratch/${threadId}`),
          }),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the real threads need a whole running server; the commands Chief sends them are under test.
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command) =>
              Effect.gen(function* () {
                commands.push(command);
                if (command.type !== "thread.create") return yield* Effect.die(command.type);
                // Lets a second caller run while the chat is being created.
                yield* Effect.yieldNow;
                const { threadId, projectId, worktreePath } = command;
                chats.set(threadId, chat(threadId, { projectId, worktreePath }));
                return {} as never;
              }),
            getThreadShell: (id) => Effect.sync(() => chats.get(id) ?? null),
            sendToThread: (message) =>
              Effect.gen(function* () {
                sent.push(message);
                if (options.rejectFirstCommand && message.commandId === sent[0]?.commandId) {
                  if (sent.length === 1)
                    return yield* new Orchestrator.OrchestratorCommandRejectedError({
                      commandId: message.commandId,
                      commandType: "message.dispatch",
                    });
                  return yield* new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                    commandId: message.commandId,
                    commandType: "message.dispatch",
                    detail: "archived",
                  });
                }
                return {} as never;
              }),
            streamReactorEvents: () => Stream.fromQueue(events),
          }),
          CoordinatorStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
          NodeCrypto.layer,
        ),
      ),
    );
    const service = ChiefService.layer.pipe(
      Layer.provide(Layer.succeed(Services.ChiefCards, ChiefCards.unavailable)),
      Layer.provide(
        Layer.succeed(Coordinator.CoordinatorService, {
          ...Coordinator.unavailable,
          ...options.coordinator,
        }),
      ),
    );
    const live = service.pipe(Layer.provideMerge(inputs));
    return { live, inputs, service, chats, commands, sent, events };
  });

const gone = {
  archived: { archivedAt: DateTime.makeUnsafe(0) },
  deleted: { deletedAt: DateTime.makeUnsafe(0) },
  missing: null,
};
const goneKinds = ["archived", "deleted", "missing"] as const;

it.effect("creates one chat in Chief's own folder, however often it is asked", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      expect(yield* chief.current).toBeNull();
      const [first, second] = yield* Effect.all([chief.create(input), chief.create(input)], {
        concurrency: 2,
      });
      const later = yield* chief.create({ ...input, model: "model-b" });

      expect(first.profile).toEqual(freshProfile);
      expect(second).toEqual(first);
      expect(later).toEqual(first);
      expect(f.commands).toHaveLength(1);
      expect(f.commands[0]).toMatchObject({
        type: "thread.create",
        threadId: first.threadId,
        projectId: scratch,
        worktreePath: `/scratch/${first.threadId}`,
        modelSelection: { instanceId: "claudeAgent", model: "model-a" },
      });
      expect(yield* chief.folder).toBe(`/scratch/${first.threadId}`);
      const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
      expect(settings.chiefThreadId).toBe(first.threadId);
      expect(yield* chief.current).toEqual({
        environmentId: desk,
        threadId: first.threadId,
        on: true,
      });
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect("ends the chat's watch before switching on, and restores it after switching off", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    let refusing = false;
    const f = yield* fixture({
      chiefThreadId: named,
      chats: [chat(named)],
      coordinator: {
        endWatchForChief: (threadId) =>
          refusing
            ? Effect.fail(new CoordinatorError({ reason: "store_failed", detail: "disk full" }))
            : Effect.sync(() => void calls.push(`end ${threadId}`)),
        syncChiefWatch: Effect.sync(() => void calls.push("sync")),
      },
    });
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      yield* chief.update({ on: false });
      expect(calls).toEqual(["sync"]);
      yield* chief.update({ notify: "never" });
      expect(calls).toEqual(["sync"]);
      yield* chief.update({ on: true });
      expect(calls).toEqual(["sync", `end ${named}`, "sync"]);

      yield* chief.update({ on: false });
      refusing = true;
      const error = yield* Effect.flip(chief.update({ on: true }));
      expect(error).toMatchObject({ reason: "watch-failed" });
      expect((yield* chief.current)?.on).toBe(false);
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect("resumes setup after a restart between creating and selecting the chat", () =>
  Effect.gen(function* () {
    const f = yield* fixture({ failSelectionOnce: true });
    const create = Effect.flatMap(Services.ChiefService, (chief) => chief.create(input));
    yield* Effect.gen(function* () {
      expect(yield* Effect.flip(create.pipe(Effect.provide(f.service)))).toMatchObject({
        reason: "not-created",
      });
      expect(f.chats.size).toBe(1);
      const [created] = f.chats.keys();
      const retried = yield* create.pipe(Effect.provide(f.service));
      expect(retried.threadId).toBe(created);
      expect(f.commands).toHaveLength(1);
    }).pipe(Effect.provide(f.inputs));
  }),
);

it.effect("keeps a pending answer until there is an active local Chief after restart", () =>
  Effect.gen(function* () {
    const f = yield* fixture({ chats: [chat(named)] });
    yield* Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      const settings = yield* ServerSettings.ServerSettingsService;
      const at = freshProfile.createdAt;
      yield* store.putSetting("chiefThreadId", ThreadId.make("former"), at);
      yield* store.putSetting("chiefProfile", { ...freshProfile, notify: "questions" }, at);
      yield* store.putRecord({
        kind: "chief-delivery",
        id: "pending",
        status: "pending",
        threadId: null,
        createdAt: at,
        updatedAt: at,
        body: { text: "Wait for me" },
      });
      const delivered: ThreadId[] = [];
      const cards = ChiefCards.layer.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(Services.WorkState, {
              changes: Stream.never,
              read: () => Effect.succeed([]),
            }),
            Layer.succeed(WakeScheduler.WakeDelivery, {
              deliver: ({ threadId }) =>
                Effect.sync(() => {
                  delivered.push(threadId);
                }),
              queued: () => Effect.succeed(new Map()),
              withdraw: () => Effect.void,
            }),
          ),
        ),
      );
      const restart = Effect.scoped(Layer.build(cards));
      yield* restart;
      expect(delivered).toEqual([]);
      expect(Option.isSome(yield* store.getRecord("chief-delivery", "pending"))).toBe(true);
      yield* settings.updateSettings({ chiefThreadId: named });
      yield* restart;
      expect(delivered).toEqual([named]);
      expect(Option.isNone(yield* store.getRecord("chief-delivery", "pending"))).toBe(true);
    }).pipe(Effect.provide(f.inputs));
  }),
);

it.effect("rejects a linked question without consuming a card while Chief is off", () =>
  Effect.gen(function* () {
    const f = yield* fixture({ chiefThreadId: named, chats: [chat(named)] });
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      yield* chief.update({ on: false });
      const cards = yield* Services.ChiefCards.pipe(
        Effect.provide(
          ChiefCards.layer.pipe(
            Layer.provide(
              Layer.succeed(Services.WorkState, {
                changes: Stream.never,
                read: () => Effect.succeed([]),
              }),
            ),
          ),
        ),
      );
      const question = {
        ref: { kind: "pull-request" as const, environmentId: desk, id: "pr:1" },
        from: "Build",
        text: "Ship?",
        why: "Ready",
        options: [
          { key: "yes", label: "Ship", means: ["release"] },
          { key: "no", label: "Wait", means: ["hold"] },
        ],
        irreversible: false,
      };
      expect(yield* Effect.isFailure(cards.receiveQuestion(question))).toBe(true);
      expect(yield* cards.open).toEqual([]);
      yield* chief.update({ on: true });
      yield* cards.receiveQuestion(question);
      expect(yield* cards.open).toHaveLength(1);
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect("adopts a chat already named as Chief at start, without touching its messages", () =>
  Effect.gen(function* () {
    const f = yield* fixture({ chiefThreadId: named, chats: [chat(named)] });
    yield* Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      expect(Option.getOrNull(yield* store.getSetting("chiefProfile"))).toEqual(freshProfile);
      const chief = yield* Services.ChiefService;
      expect(yield* chief.create(input)).toEqual({ threadId: named, profile: freshProfile });
      expect(yield* chief.current).toMatchObject({ threadId: named, on: true });
      expect(f.commands).toEqual([]);
      expect(f.sent).toEqual([]);
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect("does not give a newly named chat the last Chief's profile", () =>
  Effect.gen(function* () {
    const f = yield* fixture({ chats: [chat(named)] });
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      yield* chief.create(input);
      yield* chief.update({ on: false, maySettings: false, notify: "never" });
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({ chiefThreadId: named });
      expect(yield* chief.current).toMatchObject({ threadId: named, on: true });
      expect((yield* chief.create(input)).profile).toEqual(freshProfile);
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect("queues what it tells Chief, under the same id when the same thing is told again", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      const { threadId } = yield* chief.create(input);
      yield* chief.tell("You asked to ship. The person said yes.", "answer:1");
      yield* chief.tell("You asked to ship. The person said yes.", "answer:1");
      yield* chief.tell("Check the alerts.", "reminder:1", threadId);
      expect(f.sent[2]?.commandId).toBe(`chief-tell:${threadId}:reminder:1`);
      expect(f.sent.map(({ mode }) => mode)).toEqual(["queue", "queue", "queue"]);
      expect(f.sent[0]).toMatchObject({
        threadId,
        projectId: scratch,
        text: "You asked to ship. The person said yes.",
      });
      const [first, again, other] = f.sent;
      expect([again!.messageId, again!.commandId]).toEqual([first!.messageId, first!.commandId]);
      expect(other!.messageId).not.toBe(first!.messageId);
      expect(other!.commandId).not.toBe(first!.commandId);
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect(
  "reuses an uncertain command until rejection is confirmed, then retries the same wake",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture({ rejectFirstCommand: true });
      yield* Effect.gen(function* () {
        const chief = yield* Services.ChiefService;
        const { threadId } = yield* chief.create(input);
        const wake = chief.tell("Check usage", "watch:usage");
        expect(yield* Effect.flip(wake)).toMatchObject({ reason: "not-sent" });
        yield* wake;
        expect(f.sent[1]!.commandId).toBe(f.sent[0]!.commandId);
        expect(f.sent[2]!.commandId).toBe(`chief-tell:${threadId}:watch:usage:retry:1`);
        expect(f.sent[2]!.commandId).not.toBe(f.sent[0]!.commandId);
        expect(f.sent[2]!.messageId).toBe(f.sent[0]!.messageId);
        yield* chief.tell("Check work", "watch:work");
        expect(f.sent.at(-1)?.text).toBe("Check work");
      }).pipe(Effect.provide(f.live));
    }),
);

it.effect("refuses a tell addressed to the former Chief before sending anything", () =>
  Effect.gen(function* () {
    const f = yield* fixture({ chats: [chat(named)] });
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      const { threadId } = yield* chief.create(input);
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({ chiefThreadId: named });
      expect(yield* Effect.flip(chief.tell("Batch", "held:1", threadId))).toMatchObject({
        reason: "not-sent",
      });
      expect(f.sent).toEqual([]);
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect("distinguishes a missing receipt from a failed read, including after rejection", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const receipts = yield* CommandReceiptStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const read = ChiefService.wasTold(threads, named, "held:1");
    expect(yield* ChiefService.wasTold({}, named, "held:1")).toBe("unknown");
    expect(yield* read).toBe("no");
    const first = {
      commandId: CommandId.make("chief-tell:thread:named:held:1"),
      threadId: named,
      commandType: "message.dispatch",
      acceptedAt: yield* DateTime.now,
      resultSequence: 1,
      status: "rejected",
      error: "archived",
    } as const;
    const retry = {
      ...first,
      commandId: CommandId.make("chief-tell:thread:named:held:1:retry:1"),
      status: "accepted",
      error: null,
    } as const;
    yield* receipts.upsert({ ...first, status: "accepted", error: null });
    expect(yield* read).toBe("yes");
    yield* receipts.upsert(first);
    expect(yield* read).toBe("no");
    yield* receipts.upsert(retry);
    expect(yield* read).toBe("yes");
    for (const receipt of [first, retry]) {
      yield* sql`UPDATE orchestration_command_receipts SET accepted_at = 'unreadable'
        WHERE command_id = ${receipt.commandId}`;
      expect(yield* read).toBe("unknown");
      yield* receipts.upsert(receipt);
      expect(yield* read).toBe("yes");
    }
  }).pipe(Effect.provide(server(".", desk).layer)),
);

it.effect("sends no wake while Chief is off, and deletes nothing", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      const records = yield* Services.ChiefRecords;
      const directory = yield* Services.ChiefDirectory;
      const { threadId } = yield* chief.create(input);
      const memory = yield* records.memories.put({ text: "Keep it short", workspaceId: null });

      expect(yield* chief.update({ on: false })).toEqual({ ...freshProfile, on: false });
      expect(yield* chief.current).toMatchObject({ threadId, on: false });
      expect(yield* Effect.flip(chief.tell("Wake up", "wake:1"))).toMatchObject({ reason: "off" });
      expect(yield* directory.find).toBeNull();
      expect(f.sent).toEqual([]);

      expect(yield* chief.create(input)).toMatchObject({ threadId, profile: { on: false } });
      yield* chief.update({ on: true });
      yield* chief.tell("Wake up", "wake:1");
      expect(f.sent).toHaveLength(1);
      expect(yield* records.memories.list).toEqual([memory]);
      expect(f.commands).toHaveLength(1);
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect.each(goneKinds)(
  "reports no Chief once its chat is %s, and can set up a new one",
  (kind) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* Effect.gen(function* () {
        const chief = yield* Services.ChiefService;
        const { threadId } = yield* chief.create(input);
        yield* chief.update({ on: false });
        const change = gone[kind];
        if (change === null) f.chats.delete(threadId);
        else f.chats.set(threadId, chat(threadId, change));

        expect(yield* chief.current).toBeNull();
        expect(yield* chief.folder).toBeNull();
        expect(yield* Stream.runHead(chief.snapshot)).toMatchObject(
          Option.some({ chiefThreadId: null, profile: null }),
        );
        for (const refused of [
          chief.tell("Hello", "hello"),
          chief.update({ on: true }).pipe(Effect.asVoid),
        ])
          expect(yield* Effect.flip(refused)).toMatchObject({ reason: "not-set-up" });
        const next = yield* chief.create(input);
        expect(next.threadId).not.toBe(threadId);
        expect(next.profile).toEqual(freshProfile);
      }).pipe(Effect.provide(f.live));
    }),
);

it.effect("keeps the snapshot up to date with records, the profile and the chat", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      const records = yield* Services.ChiefRecords;
      const seen = yield* Queue.unbounded<ChiefSnapshot>();
      yield* chief.snapshot.pipe(
        Stream.runForEach((snapshot) => Queue.offer(seen, snapshot)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const until = (matches: (snapshot: ChiefSnapshot) => boolean) =>
        Stream.fromQueue(seen).pipe(Stream.filter(matches), Stream.runHead);

      expect(yield* Queue.take(seen)).toMatchObject({ chiefThreadId: null, profile: null });
      const { threadId } = yield* chief.create(input);
      yield* until((snapshot) => snapshot.chiefThreadId === threadId);
      const memory = yield* records.memories.put({ text: "Keep it short", workspaceId: null });
      const remembered = yield* until(({ memories }) => memories.length > 0);
      expect(Option.getOrThrow(remembered).memories).toEqual([memory]);
      const store = yield* CoordinatorStore.CoordinatorStore;
      expect(yield* chief.update({ quiet: false })).toEqual({ ...freshProfile, quiet: false });
      expect(yield* store.getSetting("chiefProfile")).toEqual(
        Option.some({ ...freshProfile, quiet: false }),
      );
      const changed = yield* until(({ profile }) => profile?.quiet === false);
      expect(Option.getOrThrow(changed).profile).toEqual({ ...freshProfile, quiet: false });
      yield* chief.update({ on: false });
      const off = yield* until(({ profile }) => profile?.on === false);
      expect(Option.getOrThrow(off).memories).toEqual([memory]);
      f.chats.set(threadId, chat(threadId, gone.archived));
      yield* Queue.offer(f.events, { type: "thread.archived" } as OrchestrationV2DomainEvent);
      const archived = yield* until((snapshot) => snapshot.chiefThreadId === null);
      expect(Option.getOrThrow(archived)).toMatchObject({ profile: null, memories: [] });
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect("names the request each linked chat works on while the request is open", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      const entries = yield* PromiseEntries.PromiseEntries;
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* chief.create(input);
      const seen = yield* Queue.unbounded<ChiefSnapshot>();
      yield* chief.snapshot.pipe(
        Stream.runForEach((snapshot) => Queue.offer(seen, snapshot)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const names = (...expected: ReadonlyArray<string>) =>
        Stream.fromQueue(seen).pipe(
          Stream.map(({ requests = [] }) =>
            requests.map(({ threadId, name }) => `${threadId}: ${name}`),
          ),
          Stream.filter((found) => found.join() === expected.join()),
          Stream.runHead,
        );
      yield* Queue.take(seen);
      const message = {
        threadId: named,
        messageId: MessageId.make("asked"),
        text: "Make search faster.",
        at: "2026-12-30T10:00:00.000Z",
      };
      const { entryId } = yield* entries.add(
        [message],
        "Faster search",
        [],
        [{ environmentId: desk, kind: "thread", id: "build" }],
      );
      yield* names("build: Faster search");
      const row = Option.getOrThrow(yield* store.getRecord("promise", entryId!));
      yield* store.putRecord({ ...row, body: { ...row.body, name: "Instant search" } });
      yield* names("build: Instant search");
      yield* entries.decide([message], { entryId: entryId! }, "drop");
      yield* names();
      yield* entries.add(
        [message],
        "Search again",
        [],
        [{ environmentId: desk, kind: "thread", id: "build" }],
      );
      yield* names("build: Search again");
      const build = [{ environmentId: desk, kind: "thread" as const, id: "build" }];
      const also = { ...message, messageId: MessageId.make("asked-again") };
      const second = yield* entries.add([also], "Fix the importer", [], build);
      yield* names();
      const same = Option.getOrThrow(yield* store.getRecord("promise", second.entryId!));
      yield* store.putRecord({ ...same, body: { ...same.body, name: "Search again" } });
      yield* names("build: Search again");
      yield* store.putRecord(same);
      yield* names();
      yield* entries.add(
        [message],
        "Tidy the help pages",
        [],
        [{ environmentId: desk, kind: "thread", id: "docs" }],
      );
      yield* names("docs: Tidy the help pages");
      yield* chief.update({ promises: "off" });
      yield* names();
      yield* chief.update({ promises: "trial" });
      yield* names("docs: Tidy the help pages");
      yield* store.putSetting(
        "promiseChiefs",
        {
          chiefs: [
            {
              environmentId: EnvironmentId.make("environment:older"),
              label: "older",
              createdAt: "1960-01-01T00:00:00.000Z",
            },
          ],
        },
        "2026-12-30T10:00:00.000Z",
      );
      yield* chief.update({ quiet: true });
      yield* names();
      yield* store.putSetting("promiseChiefs", { chiefs: [] }, "2026-12-30T10:00:01.000Z");
      yield* chief.update({ quiet: false });
      yield* names("docs: Tidy the help pages");
      yield* chief.update({ requestNames: false });
      yield* names();
    }).pipe(Effect.provide(PromiseEntries.layer.pipe(Layer.provideMerge(f.live))));
  }),
);

it.effect("keeps the trial reading clock when switching on and restarts it after Off", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const first = "2026-12-29T08:00:00.000Z";
      const on = "2026-12-29T09:00:00.000Z";
      const off = "2026-12-29T10:00:00.000Z";
      const resumed = "2026-12-29T11:00:00.000Z";
      const snapshot = Stream.runHead(chief.snapshot).pipe(Effect.map(Option.getOrThrow));

      expect(promiseModeOf((yield* snapshot).profile)).toBe("off");
      yield* TestClock.setTime(Date.parse(first));
      yield* chief.create(input);
      expect(promiseModeOf((yield* snapshot).profile)).toBe("trial");
      expect(yield* store.getSetting("promiseList")).toStrictEqual(
        Option.some({ mode: "trial", since: first, readingSince: first }),
      );

      yield* TestClock.setTime(Date.parse(on));
      const profile = { ...freshProfile, createdAt: first, promises: "on" };
      expect(yield* chief.update({ promises: "on" })).toStrictEqual(profile);
      expect(yield* store.getSetting("chiefProfile")).toStrictEqual(Option.some(profile));
      expect((yield* snapshot).profile).toStrictEqual(profile);
      expect(yield* store.getSetting("promiseList")).toStrictEqual(
        Option.some({ mode: "on", since: on, readingSince: first }),
      );

      yield* TestClock.setTime(Date.parse(off));
      yield* chief.update({ on: false });
      expect(promiseModeOf((yield* snapshot).profile)).toBe("off");
      expect(yield* store.getSetting("promiseList")).toStrictEqual(
        Option.some({ mode: "off", since: off, readingSince: first }),
      );

      yield* TestClock.setTime(Date.parse(resumed));
      yield* chief.update({ notify: "never" });
      expect(yield* store.getSetting("promiseList")).toStrictEqual(
        Option.some({ mode: "off", since: off, readingSince: first }),
      );
      yield* chief.update({ on: true });
      expect(yield* store.getSetting("promiseList")).toStrictEqual(
        Option.some({ mode: "on", since: resumed, readingSince: resumed }),
      );
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect("starts both clocks for a legacy profile when the choice first changes", () =>
  Effect.gen(function* () {
    const f = yield* fixture({ chats: [chat(named)] });
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ chiefThreadId: named });
      yield* store.putSetting("chiefThreadId", named, freshProfile.createdAt);
      yield* store.putSetting("chiefProfile", freshProfile, freshProfile.createdAt);
      expect(yield* store.getSetting("promiseList")).toStrictEqual(Option.none());
      expect(promiseModeOf(Option.getOrThrow(yield* Stream.runHead(chief.snapshot)).profile)).toBe(
        "trial",
      );

      const now = "2026-12-29T09:00:00.000Z";
      yield* TestClock.setTime(Date.parse(now));
      yield* chief.update({ promises: "on" });
      expect(yield* store.getSetting("promiseList")).toStrictEqual(
        Option.some({ mode: "on", since: now, readingSince: now }),
      );
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect.each(["chiefProfile", "promiseList"] as const)(
  "rolls back the update when %s cannot be saved",
  (key) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* Effect.gen(function* () {
        const chief = yield* Services.ChiefService;
        const store = yield* CoordinatorStore.CoordinatorStore;
        const sql = yield* SqlClient.SqlClient;
        yield* chief.create(input);
        yield* sql.unsafe(`CREATE TRIGGER fail_chief_setting BEFORE INSERT ON coordinator_kv
          WHEN NEW.key = 'setting:${key}'
          BEGIN SELECT RAISE(ABORT, 'Chief setting write failed'); END`);

        const error = yield* Effect.flip(chief.update({ promises: "on", quiet: false }));
        expect(error).toMatchObject({
          reason: "store-failed",
          detail: "Could not save Chief's settings.",
        });
        expect(yield* store.getSetting("chiefProfile")).toStrictEqual(Option.some(freshProfile));
        expect(yield* store.getSetting("promiseList")).toStrictEqual(
          Option.some({
            mode: "trial",
            since: freshProfile.createdAt,
            readingSince: freshProfile.createdAt,
          }),
        );
      }).pipe(Effect.provide(f.live));
    }),
);

it.effect("names the linked server in a fresh snapshot when its Chief is older", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const local = "2026-12-29T09:00:00.000Z";
      const older = "2026-12-29T08:00:00.000Z";
      const younger = "2026-12-29T10:00:00.000Z";
      const snapshot = Stream.runHead(chief.snapshot).pipe(Effect.map(Option.getOrThrow));
      yield* TestClock.setTime(Date.parse(local));
      yield* chief.create(input);
      expect(yield* snapshot).not.toHaveProperty("listRunsOn");

      const linked = {
        environmentId: EnvironmentId.make("work"),
        label: "Workshop",
        createdAt: older,
      };
      yield* store.putSetting("promiseChiefs", { chiefs: [linked] }, local);
      expect((yield* snapshot).listRunsOn).toBe("Workshop");

      yield* store.putSetting(
        "promiseChiefs",
        { chiefs: [{ ...linked, createdAt: younger }] },
        younger,
      );
      expect(yield* snapshot).not.toHaveProperty("listRunsOn");
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect("publishes the newest 400 agent wakes, including unsettled ones", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const { threadId } = yield* chief.create(input);
      for (let i = 0; i < 402; i++) {
        const at = DateTime.formatIso(DateTime.makeUnsafe(i * 1000));
        const runId = RunId.make(`run-${i}`);
        yield* store.putRecord({
          kind: "chief-wake",
          id: runId,
          status: null,
          threadId,
          createdAt: at,
          updatedAt: at,
          body: {
            runId,
            messageId: MessageId.make(`message-${i}`),
            cause: i === 401 ? "person" : "agent",
            class: i === 400 ? null : "muted",
            at,
          },
        });
      }
      const snapshot = Option.getOrThrow(yield* Stream.runHead(chief.snapshot));
      expect(snapshot.wakes).toEqual([
        { runId: "run-400", class: null },
        ...Array.from({ length: 399 }, (_, i) => ({ runId: `run-${399 - i}`, class: "muted" })),
      ]);
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect("keeps cards, memories and reminders in the overview when wakes reach the limit", () =>
  Effect.gen(function* () {
    const at = freshProfile.createdAt;
    const snapshot: ChiefSnapshot = {
      chiefThreadId: named,
      profile: freshProfile,
      wakes: Array.from({ length: CHIEF_SNAPSHOT_WAKE_LIMIT }, (_, i) => ({
        runId: RunId.make(`run-for-background-check-${i}`),
        class: "muted",
      })),
      cards: ["Web", "Desktop"].map((from) => ({
        id: from,
        kind: "question",
        workspaceId: null,
        from,
        short: "Ship?",
        text: `Ship ${from} today?`,
        why: "Ready",
        options: [
          { key: "yes", label: "Ship", means: ["release"] },
          { key: "no", label: "Wait", means: ["hold"] },
        ],
        otherwise: null,
        askAgainAt: "2000-01-01T00:00:00.000Z",
        irreversible: false,
        refs: [],
        askedAt: at,
        status: "open",
        laterUntil: null,
        answer: null,
        always: null,
        touches: [],
        draft: null,
      })),
      memories: ["Keep it short", "Use staging"].map((text) => ({
        id: text,
        text,
        at,
        workspaceId: null,
        always: false,
      })),
      comingUp: ["Check alerts", "Review builds"].map((title) => ({
        id: title,
        title,
        at,
        kind: "reminder",
        cardId: null,
        workspaceId: null,
      })),
      done: [],
      finished: [],
      handedOn: [],
    };
    const overview = yield* ChiefService.overview(
      { ...ChiefService.unavailable, snapshot: Stream.succeed(snapshot) },
      named,
    );
    expect(overview.snapshot.cards).toEqual(snapshot.cards);
    expect(overview.snapshot.memories).toEqual(snapshot.memories);
    expect(overview.snapshot.comingUp).toEqual(snapshot.comingUp);
    expect(overview.snapshot).not.toHaveProperty("wakes");
    expect(JSON.stringify(overview).length).toBeLessThanOrEqual(20_000);
  }),
);

it.effect("keeps recent answers in the snapshot, after every open question", () =>
  Effect.gen(function* () {
    const f = yield* fixture({ chiefThreadId: named, chats: [chat(named)] });
    const cardsLayer = ChiefCards.layer.pipe(
      Layer.provide(
        Layer.succeed(Services.WorkState, {
          changes: Stream.never,
          read: () => Effect.succeed([]),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      const chief = yield* Services.ChiefService;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const question = (text: string) => ({
        workspaceId: null,
        from: "Build",
        short: text,
        text,
        why: "Ready",
        options: [
          { key: "yes", label: "Ship", means: ["release"] },
          { key: "no", label: "Wait", means: ["hold"] },
        ],
        otherwise: null,
        askAgainAt: "2000-01-01T00:00:00.000Z",
        irreversible: false,
        refs: [{ kind: "thread" as const, environmentId: desk, id: "release" }],
        always: null,
        touches: [],
      });
      const answer = { kind: "option", optionKey: "yes", text: null } as const;
      const snapshot = Stream.runHead(chief.snapshot).pipe(Effect.map(Option.getOrThrow));

      const { id: first } = yield* cards.ask(question("First?"));
      const old = yield* cards.answer({ cardId: first, answer });
      expect((yield* snapshot).cards).toEqual([{ ...old, settingChange: null }]);

      for (let index = 0; index < 120; index++) {
        const at = DateTime.formatIso(DateTime.makeUnsafe(index * 1000 - 200_000));
        yield* store.putRecord({
          kind: "chief-card",
          id: `earlier-${index}`,
          status: "answered",
          threadId: null,
          createdAt: at,
          updatedAt: at,
          body: {
            ...old,
            id: `earlier-${index}`,
            askedAt: at,
            answer: { ...answer, by: "person", at },
          },
        });
      }
      const open: string[] = [];
      for (const text of ["A?", "B?", "C?", "D?", "E?"])
        open.push((yield* cards.ask(question(text))).id);

      const shown = (yield* snapshot).cards;
      expect(new Set(shown.slice(0, 5).map(({ id }) => id))).toEqual(new Set(open));
      expect(shown[5]?.id).toBe(first);
      expect(shown[6]?.id).toBe("earlier-119");
      expect(shown.length).toBeLessThanOrEqual(100);

      const { snapshot: forChief } = yield* ChiefService.overview(chief, named);
      expect(new Set(forChief.cards.map(({ id }) => id))).toEqual(new Set(open));
    }).pipe(
      Effect.provide(
        ChiefService.layer.pipe(Layer.provideMerge(cardsLayer), Layer.provideMerge(f.inputs)),
      ),
    );
  }),
);

it.effect("names a folder only when it is Chief's own", () =>
  Effect.gen(function* () {
    const f = yield* fixture({ chiefThreadId: named, chats: [chat(named)] });
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      expect(yield* chief.folder).toBeNull();
      f.chats.set(named, chat(named, { projectId: scratch, worktreePath: "/scratch/chief" }));
      expect(yield* chief.folder).toBe("/scratch/chief");
    }).pipe(Effect.provide(f.live));
  }),
);

it.effect("finds the Chief here first, else the oldest one on a linked server", () =>
  Effect.gen(function* () {
    const f = yield* fixture({
      linked: [
        { environmentId: EnvironmentId.make("younger"), createdAt: "2026-12-02T00:00:00.000Z" },
        { environmentId: EnvironmentId.make("oldest"), createdAt: "2026-12-01T00:00:00.000Z" },
      ],
    });
    yield* Effect.gen(function* () {
      const chief = yield* Services.ChiefService;
      const directory = yield* Services.ChiefDirectory;
      expect(yield* directory.find).toEqual({ place: "linked", environmentId: "oldest" });
      yield* chief.create(input);
      expect(yield* directory.find).toEqual({ place: "here" });
      yield* chief.update({ on: false });
      expect(yield* directory.find).toEqual({ place: "linked", environmentId: "oldest" });
    }).pipe(Effect.provide(f.live));
  }),
);
