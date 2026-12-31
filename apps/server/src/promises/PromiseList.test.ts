import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CoordinatorDirectoryResult } from "@t3tools/contracts/coordinator";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PeerLinkError, type PeerLinkSummary } from "@t3tools/contracts/peerLink";
import {
  ChiefWorkReadingResult,
  type LoginReading,
  type PromiseMode,
  type PieceFacts,
} from "@t3tools/contracts/promises";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Latch from "effect/Latch";
import * as Fiber from "effect/Fiber";
import { ServerActivation } from "../serverActivation.ts";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Cards from "../chief/ChiefCards.ts";
import * as Directory from "../chief/ChiefDirectory.ts";
import * as Records from "../chief/ChiefRecords.ts";
import * as Chief from "../chief/ChiefService.ts";
import { ChiefCards, ChiefService } from "../chief/services.ts";
import * as CoordinatorDirectory from "../coordinator/CoordinatorDirectory.ts";
import {
  decodeAnswer,
  OWN_ENVIRONMENT,
  stubEnvironment,
} from "../coordinator/CoordinatorGrant.testkit.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { OrchestratorCommandRejectedError } from "../orchestration-v2/Orchestrator.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import * as Settings from "../serverSettings.ts";
import * as List from "./PromiseList.ts";
import * as Reading from "./WorkReading.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as Projections from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ReadyToTry from "../questions/ReadyToTry.ts";

const here = OWN_ENVIRONMENT;
const there = EnvironmentId.make("there");
const chief = ThreadId.make("chief");
const other = ThreadId.make("other");
const at = (hour: number, minute = 0, second = 0) =>
  DateTime.formatIso(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 12, day: 26, hour, minute, second },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    ),
  );
const piece: PieceFacts = {
  part: "desk",
  title: "Desk",
  stage: 1,
  status: "open",
  repo: "reviewdesk",
  repoFound: true,
  planned: true,
  agreed: { at: at(10, 0, 17), by: null, text: null, outOfDate: false },
  dependsOn: [],
  recorded: { at: at(10, 0, 17), what: "approved" },
  ranAt: null,
  startedAt: null,
  finished: null,
  request: null,
  marks: { built: { state: "no" }, merged: { state: "no" }, released: { state: "no" } },
};
const review = {
  slug: "review",
  title: "Review",
  lastEventAt: at(10),
  closed: false,
  paused: "no",
  pieces: [piece],
} as const;
const ref = { environmentId: here, initiative: "review", part: "desk" };
const line = 'Review, "Desk": approved, nothing recorded since 10:00.';
const alert = "From the list of promises, as of 12:00.\n- " + line;
const link: PeerLinkSummary = {
  environmentId: there,
  label: "work",
  urls: ["https://work.example"],
  access: "full-access",
  status: "reachable",
  linkedAt: DateTime.makeUnsafe(at(8)),
  expiresAt: DateTime.makeUnsafe(at(22)),
  lastReachedAt: null,
  lastError: null,
};
const db = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.makeTempDirectoryScoped({ prefix: "t3-list-" })) + "/store.sqlite";
}).pipe(Effect.provide(NodeServices.layer));
const events = Effect.flatMap(Store.CoordinatorStore, (s) =>
  s.listRecords({ kind: "list-event", limit: -1, oldestFirst: true }),
);
const saved = Effect.flatMap(Store.CoordinatorStore, (s) =>
  s.listRecords({ kind: "work-reading", limit: -1 }),
);

function fixture(remote?: Reading.WorkReading["Service"]) {
  const state = {
    mode: "on" as PromiseMode,
    on: true,
    thread: chief,
    peer: link as PeerLinkSummary | null,
    older: false,
    linksUnreadable: false,
    fault: "" as "" | "directory" | "timeout" | "old" | "error",
    stop: "" as "" | "before" | "after" | "reject",
    unknown: false,
    local: { initiatives: [review] } as Partial<LoginReading>,
    remote: {} as Partial<LoginReading>,
    calls: [] as string[],
    attempts: [] as string[],
    checks: [] as string[],
    accepted: new Map<string, string>(),
  };
  const reading = (environmentId: EnvironmentId, label: string, patch: Partial<LoginReading>) =>
    Effect.map(DateTime.now, (time): LoginReading => ({
      environmentId,
      label,
      version: "1",
      readAt: DateTime.formatIso(time),
      initiatives: [],
      closedEarlier: [],
      waits: [],
      calls: [],
      ready: [],
      readyLostBefore: null,
      failed: [],
      leftOut: { calls: 0, chats: 0, ready: 0 },
      chats: [{ threadId: ThreadId.make(label), title: label + " chat", working: true, at: at(9) }],
      ...patch,
    }));
  const peerServer =
    remote ??
    Reading.WorkReading.of({
      read: Effect.suspend(() => reading(there, "work", state.remote)),
    });
  const live = (file?: string, afterHistory = Effect.void) => {
    const stalled = Latch.makeUnsafe();
    const activation = Latch.makeUnsafe();
    const storage = Store.layer.pipe(
      Layer.provide(
        file
          ? Layer.effectDiscard(
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`PRAGMA journal_mode = WAL`;
                yield* sql`PRAGMA synchronous = NORMAL`;
                yield* runMigrations();
              }),
            ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: file })))
          : Sqlite.layerMemory,
      ),
    );
    const setup = Layer.effectDiscard(
      Effect.gen(function* () {
        const store = yield* Store.CoordinatorStore;
        yield* store.putSetting("chiefThreadId", state.thread, at(9));
        yield* store.putSetting(
          "chiefProfile",
          {
            createdAt: at(9),
            on: state.on,
            maySettings: true,
            notify: "questions-and-ready",
            promises: state.mode,
          },
          at(9),
        );
      }),
    ).pipe(Layer.provideMerge(storage));
    const inputs = Layer.mergeAll(
      setup,
      NodeCrypto.layer,
      Settings.layerTest({ chiefThreadId: state.thread }),
      Layer.succeed(ServerEnvironment, stubEnvironment),
      Layer.succeed(ChiefCards, Cards.unavailable),

      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- no folders are made when Chief already exists.
      Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- stop the queue on either side of the durable receipt.
      Layer.mock(Threads.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.sync(() => {
            expect(id).toBe(state.thread);
            return {
              id,
              projectId: ProjectId.make("project"),
              archivedAt: null,
              deletedAt: null,
              activeRunId: RunId.make("busy"),
            } as OrchestrationV2ThreadShell;
          }),
        getThreadRecords: () => Effect.succeed({ messages: [] } as never),
        streamReactorEvents: (reactor) => {
          expect(reactor).toBe("lifecycle");
          return Stream.never;
        },
        receiptOf: (id) =>
          Effect.sync(() => {
            expect(id).toMatch(/^chief-tell:chief:promise-list:/u);
            state.checks.push(id);
            return state.unknown ? "unknown" : state.accepted.has(id) ? "accepted" : "none";
          }),
        sendToThread: (message) =>
          Effect.gen(function* () {
            expect(message.threadId).toBe(state.thread);
            expect(message.mode).toBe("queue");
            expect(message.commandId).toEqual(message.messageId);
            expect(message.commandId).toMatch(
              new RegExp("^chief-tell:" + state.thread + ":promise-list:"),
            );
            state.attempts.push(message.commandId);
            if (state.stop === "before") return yield* Effect.never;
            if (state.stop === "reject")
              return yield* new OrchestratorCommandRejectedError({
                commandId: message.commandId,
                commandType: "message.dispatch",
              });
            state.accepted.set(message.commandId, message.text);
            if (state.stop === "after") return yield* Effect.never;
            return { delivery: "queued" } as Threads.ThreadManagementSendResult;
          }),
      }),
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- link access and expiry change without a network connection.
      Layer.mock(PeerLinks)({
        disabled: undefined,
        list: Effect.suspend(() =>
          state.linksUnreadable
            ? Effect.fail(new PeerLinkError({ reason: "storage", message: "disk" }))
            : Effect.succeed(state.peer ? [state.peer] : []),
        ),
      }),
      Layer.succeed(PeerMcpClient, {
        diagnose: () => Effect.die("unexpected diagnosis"),
        call: (input) =>
          Effect.suspend(() => {
            const directory = input.tool === "coordinator_directory";
            expect(input).toEqual({
              environmentId: there,
              tool: directory ? "coordinator_directory" : "chief_work_reading",
              arguments: {},
              limits: { runtimeMode: "full-access", interactionMode: "default" },
              success: directory ? CoordinatorDirectoryResult : ChiefWorkReadingResult,
            });
            state.calls.push(input.tool);
            if (directory) {
              if (state.fault === "directory")
                return stalled.open.pipe(Effect.andThen(Effect.never));
              return decodeAnswer(input.success, {
                environmentId: there,
                environmentLabel: "work",
                threadId: null,
                profile: null,
                ...(state.older ? { chief: { createdAt: at(8) } } : {}),
              });
            }
            if (state.fault === "timeout") return stalled.open.pipe(Effect.andThen(Effect.never));
            if (state.fault === "old" || state.fault === "error")
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: state.fault === "old" ? "invalid_request" : "orchestration_error",
                  message: state.fault === "old" ? "Unknown tool" : "offline",
                }),
              );
            return Effect.flatMap(peerServer.read, (answer) => decodeAnswer(input.success, answer));
          }),
      }),
      Layer.succeed(Reading.WorkReading, {
        read: Effect.suspend(() => {
          state.calls.push("local");
          return reading(here, "biruk", state.local);
        }),
      }),
    );
    const service = List.layer.pipe(
      Layer.updateService(Store.CoordinatorStore, (store) => ({
        ...store,
        listRecords: (query) =>
          query.kind === "list-event" && query.oldestFirst && !query.status
            ? store.listRecords(query).pipe(Effect.tap(() => afterHistory))
            : store.listRecords(query),
      })),
      Layer.provideMerge(Chief.layer),
      Layer.provideMerge(Layer.merge(Records.layer, Directory.layer)),
      Layer.provideMerge(CoordinatorDirectory.layer),
      Layer.provideMerge(inputs),
      Layer.provide(Layer.succeed(ServerActivation, activation.await)),
      Layer.fresh,
    );
    return Layer.effectDiscard(
      Effect.gen(function* () {
        const list = yield* List.PromiseList;
        const started = yield* Effect.forkScoped(Stream.runHead(list.changes), {
          startImmediately: true,
        });
        yield* activation.open;
        if (state.fault === "directory" || state.fault === "timeout") yield* stalled.await;
        else yield* Fiber.join(started);
      }),
    ).pipe(Layer.provideMerge(service));
  };
  return { state, live };
}

it.effect(
  "queues a warning at the due second while Chief works, then records only the next fact",
  () =>
    Effect.gen(function* () {
      const { state, live } = fixture();
      yield* TestClock.setTime(Date.parse(at(12)));
      yield* Effect.gen(function* () {
        const list = yield* List.PromiseList;
        const store = yield* Store.CoordinatorStore;
        yield* TestClock.adjust("16 seconds");
        expect(yield* events).toEqual([]);
        expect(Option.getOrNull(yield* store.getSetting("promiseList"))).toEqual({
          mode: "on",
          since: at(12),
          readingSince: at(12),
        });
        const listed =
          "**Running now**\n1. biruk chat: working.\n2. work chat: working.\n\nRead 12:00 (biruk) and 12:00 (work).";
        expect((yield* list.list("now")).text).toBe(
          listed + "\n\nNot linked to an open request: 1, 2.",
        );
        // Named once per chat, not on every reading.
        expect((yield* list.list("now")).text).toBe(listed);
        yield* TestClock.adjust("1 second");
        const rows = yield* events;
        expect(rows.map((r) => [r.status, r.body])).toEqual([
          [
            "sent",
            {
              type: "warning",
              at: at(12, 0, 17),
              to: chief,
              items: [
                {
                  piece: ref,
                  key: JSON.stringify([here, "review", "desk", at(10, 0, 17), null]),
                  line,
                  nth: 1,
                  quietSince: at(10, 0, 17),
                  dueAt: at(12, 0, 17),
                },
              ],
            },
          ],
        ]);
        expect([...state.accepted]).toEqual([
          ["chief-tell:chief:promise-list:" + rows[0]!.id, alert],
        ]);
        expect(state.calls.toSorted()).toEqual([
          "chief_work_reading",
          "coordinator_directory",
          "local",
        ]);
        state.local = {
          initiatives: [
            { ...review, pieces: [{ ...piece, recorded: { at: at(12, 1), what: "gate passed" } }] },
          ],
        };
        yield* TestClock.adjust("43 seconds");
        state.local = {
          initiatives: [
            { ...review, pieces: [{ ...piece, recorded: { at: at(12, 2), what: "run" } }] },
          ],
        };
        yield* TestClock.adjust("1 minute");
        expect((yield* events).map((r) => r.body)).toEqual([
          rows[0]!.body,
          { type: "recorded", piece: ref, at: at(12, 1), what: "gate passed" },
        ]);
        expect(state.attempts).toHaveLength(1);
      }).pipe(Effect.provide(live()));
    }),
);

it.effect("a reused local reading leaves the login readable and its warning due", () =>
  Effect.gen(function* () {
    const { state, live } = fixture();
    state.local = { ...state.local, readAt: at(11, 59) };
    yield* TestClock.setTime(Date.parse(at(11, 59)));
    yield* Effect.gen(function* () {
      const list = yield* List.PromiseList;
      yield* TestClock.adjust("1 minute");
      expect((yield* list.forPost)?.gaps).toEqual([]);
      expect(yield* events).toEqual([]);
      yield* TestClock.adjust("17 seconds");
      expect([...state.accepted.values()]).toEqual([alert]);
    }).pipe(Effect.provide(live()));
  }),
);

it.effect("keeps a healthy login's question ahead of chats from an unreachable login", () =>
  Effect.gen(function* () {
    const { state, live } = fixture();
    const question = ThreadId.make("mcp:launch:" + "a".repeat(64));
    state.local = {
      ...state.local,
      chats: [
        {
          threadId: question,
          title: "Sidebar",
          working: false,
          at: at(11, 54),
          asks: { text: "Proceed?", askedAt: at(11, 54) },
        },
      ],
    };
    state.remote = {
      chats: Array.from({ length: 20 }, (_, i) => ({
        threadId: ThreadId.make("mcp:launch:" + i.toString(16).padStart(64, "0")),
        title: `Chat ${i}`,
        working: true,
        at: at(11, 54),
      })),
    };
    yield* TestClock.setTime(Date.parse(at(11, 54)));
    yield* Effect.gen(function* () {
      const list = yield* List.PromiseList;
      state.peer = { ...link, status: "unreachable" };
      yield* TestClock.adjust("6 minutes");
      const before = yield* list.list("now");
      expect(before.lines[0]?.key).toContain(question);
      expect(before.lines[0]?.text).toContain('Sidebar: asks "Proceed?"');
      expect(before.lines[1]?.text).toContain("Chat 0: working. Can't tell since 11:55.");
      expect(before.leftOut).toBe(9);
      expect(state.attempts).toEqual([]);
      yield* TestClock.adjust("17 seconds");
      expect([...state.accepted.values()]).toEqual([alert]);
      const after = yield* list.list("now");
      expect(after.lines[0]?.key).toContain(question);
    }).pipe(Effect.provide(live()));
  }),
);

it.effect("writes trial warnings without a chat and tells once when switched on", () =>
  Effect.gen(function* () {
    const { state, live } = fixture();
    state.mode = "trial";
    yield* TestClock.setTime(Date.parse(at(12)));
    yield* Effect.gen(function* () {
      const list = yield* List.PromiseList;
      yield* TestClock.adjust("17 seconds");
      const rows = yield* events;
      expect(rows.map((r) => r.status)).toEqual(["written-down"]);
      expect(rows[0]!.body).not.toHaveProperty("to");
      expect(state.attempts).toEqual([]);
      expect(yield* list.trial(at(9), at(13))).toContain("would have told Chief Dec 26 12:00");
      const switched = yield* Effect.forkScoped(Stream.runHead(list.changes), {
        startImmediately: true,
      });
      yield* (yield* ChiefService).update({ promises: "on" });
      yield* Fiber.join(switched);
      expect([...state.accepted.values()]).toEqual([alert]);
      expect((yield* events).map((r) => r.status).toSorted()).toEqual(["sent", "written-down"]);
    }).pipe(Effect.provide(live()));
  }),
);

it.effect.each(["before", "after", "moved before", "moved after"] as const)(
  "resumes once across a stop %s acceptance",
  (stop) =>
    Effect.gen(function* () {
      const file = yield* db;
      const { state, live } = fixture();
      state.stop = stop.endsWith("before") ? "before" : "after";
      yield* TestClock.setTime(Date.parse(at(12)));
      const row = yield* Effect.gen(function* () {
        yield* TestClock.adjust("17 seconds");
        const [row] = yield* events;
        expect(row?.status).toBe("due");
        expect(state.attempts).toEqual(["chief-tell:chief:promise-list:" + row!.id]);
        expect(state.accepted.size).toBe(state.stop === "before" ? 0 : 1);
        return row!;
      }).pipe(Effect.provide(live(file)));
      state.stop = "";
      if (stop.startsWith("moved")) state.thread = other;
      state.local = {
        initiatives: [
          { ...review, pieces: [{ ...piece, recorded: { at: at(12, 0, 18), what: "run" } }] },
        ],
      };
      yield* TestClock.adjust("1 minute");
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("1 minute");
        const id = "chief-tell:chief:promise-list:" + row.id;
        expect(state.checks).toEqual(state.thread === other ? [id] : []);
        const recipient = stop === "moved before" ? other : chief;
        expect([...state.accepted]).toEqual([
          ["chief-tell:" + recipient + ":promise-list:" + row.id, alert],
        ]);
        expect(
          (yield* events)
            .filter((r) => r.body.type === "warning")
            .map((r) => [r.id, r.status, r.body]),
        ).toEqual([[row.id, "sent", { ...row.body, to: recipient }]]);
      }).pipe(Effect.provide(live(file)));
    }),
);

it.effect("retries a refused tell under the same key", () =>
  Effect.gen(function* () {
    const { state, live } = fixture();
    state.stop = "reject";
    yield* TestClock.setTime(Date.parse(at(12)));
    yield* Effect.gen(function* () {
      yield* TestClock.adjust("17 seconds");
      const [row] = yield* events;
      expect(row?.status).toBe("due");
      const list = yield* List.PromiseList;
      expect(yield* list.trial(at(9), at(13))).toContain("would have told Chief Dec 26 12:00");
      state.stop = "";
      yield* TestClock.adjust("43 seconds");
      const id = "chief-tell:chief:promise-list:" + row!.id;
      expect(state.attempts).toEqual([id, id]);
      expect([...state.accepted]).toEqual([[id, alert]]);
      expect((yield* events).map((r) => r.status)).toEqual(["sent"]);
      expect(yield* list.trial(at(9), at(13))).toContain(", told Chief Dec 26 12:00");
    }).pipe(Effect.provide(live()));
  }),
);

it.effect("an unknown receipt holds back only its own piece", () =>
  Effect.gen(function* () {
    const file = yield* db;
    const { state, live } = fixture();
    state.stop = "before";
    yield* TestClock.setTime(Date.parse(at(12)));
    yield* TestClock.adjust("17 seconds").pipe(Effect.provide(live(file)));
    state.thread = other;
    state.unknown = true;
    state.stop = "";
    state.local = {
      initiatives: [{ ...review, pieces: [piece, { ...piece, part: "layout", title: "Layout" }] }],
    };
    yield* TestClock.adjust("10 seconds");
    yield* Effect.gen(function* () {
      yield* TestClock.adjust("1 second");
      const rows = yield* events;
      expect(rows.map((r) => r.status)).toEqual(["due", "sent"]);
      expect(state.checks).toEqual(["chief-tell:chief:promise-list:" + rows[0]!.id]);
      expect([...state.accepted.values()]).toEqual([
        'From the list of promises, as of 12:00.\n- Review, "Layout": approved, nothing recorded since 10:00.',
      ]);
    }).pipe(Effect.provide(live(file)));
  }),
);
it.effect("keeps the older Chief through expiry and restart until an answer switches it off", () =>
  Effect.gen(function* () {
    const file = yield* db;
    const { state, live } = fixture();
    state.older = true;
    yield* TestClock.setTime(Date.parse(at(12)));
    const silent = Effect.gen(function* () {
      const list = yield* List.PromiseList;
      yield* TestClock.adjust("1 minute");
      expect(yield* list.runsOn).toBe("work");
      expect(yield* list.forPost).toBeNull();
      expect(yield* list.turnText).toBe("");
      expect((yield* list.list("now")).text).toBe(
        "The list of promises runs on work. Ask the Chief there.",
      );
      expect(yield* events).toEqual([]);
      expect(yield* saved).toEqual([]);
      expect(state.attempts).toEqual([]);
    });
    yield* silent.pipe(Effect.provide(live(file)));
    expect(state.calls).toEqual(["coordinator_directory", "coordinator_directory"]);
    state.peer = { ...link, status: "expired" };
    yield* Effect.gen(function* () {
      yield* silent;
      expect(state.calls).toHaveLength(2);
      state.peer = link;
      state.older = false;
      yield* TestClock.adjust("1 minute");
      const list = yield* List.PromiseList;
      expect(yield* list.runsOn).toBeNull();
      expect((yield* list.forPost)?.all).toHaveLength(3);
      expect(state.attempts).toHaveLength(1);
    }).pipe(Effect.provide(live(file)));
  }),
);

it.effect.each(["login", "chats"] as const)(
  "keeps the first %s failure across restart and replaces old lines on recovery",
  (source) =>
    Effect.gen(function* () {
      const file = yield* db;
      const { state, live } = fixture();
      state.local = {};
      yield* TestClock.setTime(Date.parse(at(12)));
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("1 second");
        if (source === "login") state.peer = { ...link, status: "unreachable" };
        else state.remote = { chats: [], failed: [{ source, why: "busy" }] };
        yield* TestClock.adjust("3 minutes");
        const list = yield* List.PromiseList;
        expect((yield* list.list("now")).text).not.toContain("since 12:01");
      }).pipe(Effect.provide(live(file)));
      yield* TestClock.adjust("2 minutes");
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("1 second");
        const list = yield* List.PromiseList;
        const first = yield* list.forPost;
        expect(first?.list.lines.find(({ text }) => text.startsWith("work chat:"))?.text).toBe(
          "work chat: working. Can't tell since 12:01.",
        );
        expect(first?.list.text).toContain("since 12:01");
        expect(first?.gaps.map((g) => g.key)).toEqual([JSON.stringify([there, source])]);
        state.peer = link;
        state.remote = { chats: [{ threadId: other, title: "New", working: true, at: at(12, 5) }] };
        yield* TestClock.adjust("1 minute");
        const text = (yield* list.list("now")).text;
        expect(text).toContain("New: working");
        expect(text).not.toContain("work chat");
        expect(text).not.toContain("since 12:01");
        const outage = {
          type: "outage",
          environmentId: there,
          source,
          startedAt: at(12, 1),
          why: source === "login" ? "unreachable" : "busy",
        };
        expect((yield* events).map((r) => r.body)).toEqual([
          { ...outage, endedAt: null },
          { ...outage, endedAt: at(12, 6, 1) },
        ]);
      }).pipe(Effect.provide(live(file)));
    }),
);

it.effect("closes a removed login's outages once, including after restart", () =>
  Effect.gen(function* () {
    const file = yield* db;
    const { state, live } = fixture();
    state.mode = "trial";
    state.local = {};
    yield* TestClock.setTime(Date.parse(at(12)));
    const body = (source: string, why: string, startedAt: string, endedAt: string | null) => ({
      type: "outage",
      environmentId: there,
      source,
      why,
      startedAt,
      endedAt,
    });
    yield* Effect.gen(function* () {
      state.remote = { failed: [{ source: "chats", why: "busy" }] };
      yield* TestClock.adjust("1 minute");
      state.peer = { ...link, status: "unreachable" };
      yield* TestClock.adjust("1 minute");
      expect((yield* events).map((r) => r.body)).toEqual([
        body("chats", "busy", at(12, 1), null),
        body("login", "unreachable", at(12, 2), null),
      ]);
    }).pipe(Effect.provide(live(file)));
    state.peer = null;
    yield* TestClock.adjust("1 minute");
    yield* Effect.gen(function* () {
      const list = yield* List.PromiseList;
      yield* TestClock.adjust("1 minute");
      expect((yield* list.forPost)?.gaps).toEqual([]);
      const outages = (yield* events).map((r) => r.body);
      expect(outages).toHaveLength(4);
      expect(outages).toEqual(
        expect.arrayContaining([
          body("chats", "busy", at(12, 1), null),
          body("login", "unreachable", at(12, 2), null),
          body("chats", "busy", at(12, 1), at(12, 3)),
          body("login", "unreachable", at(12, 2), at(12, 3)),
        ]),
      );
      const report = yield* list.trial(at(12), at(13));
      expect(report).toContain("- there, chats: 2m unreadable.");
      expect(report).toContain("- there, login: 1m unreadable.");
    }).pipe(Effect.provide(live(file)));
  }),
);

it.effect.each(["timeout", "directory", "old", "error", "read-only"] as const)(
  "waits for all first answers and shows a %s link",
  (fault) =>
    Effect.gen(function* () {
      const { state, live } = fixture();
      if (fault === "read-only") state.peer = { ...link, access: "read-only" };
      else state.fault = fault;
      yield* TestClock.setTime(Date.parse(at(12, 1)));
      yield* Effect.gen(function* () {
        const list = yield* List.PromiseList;
        const host = yield* Effect.forkScoped(list.runsOn, { startImmediately: true });
        yield* TestClock.adjust("9 seconds");
        if (fault === "directory" || fault === "timeout") {
          expect(yield* list.forPost).toBeNull();
          expect(state.attempts).toEqual([]);
          if (fault === "directory") {
            expect(state.calls).toEqual(["coordinator_directory"]);
            expect(host.pollUnsafe()).toBeUndefined();
          }
        }
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(host)).toBeNull();
        const post = yield* list.forPost;
        expect(post?.gaps.map((g) => g.key)).toEqual([
          JSON.stringify([there, fault === "directory" ? "coordinator" : "login"]),
        ]);
        if (fault !== "directory")
          expect(post?.list.text).toContain(
            {
              timeout: "10 seconds",
              old: "older version",
              error: "offline",
              "read-only": "read-only",
            }[fault],
          );
        expect(state.attempts).toHaveLength(1);
        if (fault === "read-only") expect(state.calls).toEqual(["local"]);
      }).pipe(Effect.provide(live()));
    }),
);

it.effect("forPost twice in a row writes no row and calls no login", () =>
  Effect.gen(function* () {
    const { state, live } = fixture();
    state.local = {
      chats: Array.from({ length: 39 }, (_, n) => ({
        threadId: ThreadId.make("chat" + n),
        title: "Title " + n,
        at: at(9),
        working: true,
      })),
    };
    yield* TestClock.setTime(Date.parse(at(12)));
    yield* Effect.gen(function* () {
      const list = yield* List.PromiseList;
      yield* TestClock.adjust("1 second");
      const calls = [...state.calls];
      const rows = yield* saved;
      const first = yield* list.forPost;
      expect(first?.list.lines).toHaveLength(12);
      expect(first?.list.leftOut).toBe(28);
      expect(first?.all).toHaveLength(40);
      expect(yield* list.forPost).toEqual(first);
      expect(yield* events).toEqual([]);
      expect(yield* saved).toEqual(rows);
      expect(state.calls).toEqual(calls);
      expect((yield* list.turnText).split("\n")).toHaveLength(15);
      expect((yield* list.list("now")).text).toEqual(
        first?.list.text +
          "\n\nNot linked to an open request: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12.",
      );
      expect((yield* events).map((r) => r.body)).toEqual([
        { type: "cut", at: at(12, 0, 1), shown: 12, leftOut: 28 },
      ]);
      yield* TestClock.adjust("9 minutes");
      expect(yield* saved).toEqual(rows);
      yield* TestClock.adjust("1 minute");
      expect((yield* saved).map((r) => r.updatedAt)).toEqual([at(12, 10), at(12, 10)]);
    }).pipe(Effect.provide(live()));
  }),
);

it.effect.each(["accepted", "none", "unknown"] as const)(
  "settles a due warning when off with receipt %s",
  (receipt) =>
    Effect.gen(function* () {
      const file = yield* db;
      const { state, live } = fixture();
      state.stop = receipt === "accepted" ? "after" : "before";
      yield* TestClock.setTime(Date.parse(at(12)));
      yield* TestClock.adjust("17 seconds").pipe(Effect.provide(live(file)));
      state.mode = "off";
      state.unknown = receipt === "unknown";
      state.calls = [];
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("1 second");
        const rows = yield* events;
        expect(rows.map((r) => r.status)).toEqual([
          { accepted: "sent", none: "written-down", unknown: "due" }[receipt],
        ]);
        expect(state.checks).toEqual(["chief-tell:chief:promise-list:" + rows[0]!.id]);
        if (receipt === "none") expect(rows[0]!.body).not.toHaveProperty("to");
        expect(state.calls).toEqual(["coordinator_directory"]);
        expect(yield* (yield* List.PromiseList).forPost).toBeNull();
      }).pipe(Effect.provide(live(file)));
    }),
);

it.effect(
  "names a vanished piece as unreadable and never warns from the incomplete initiative",
  () =>
    Effect.gen(function* () {
      const { state, live } = fixture();
      yield* TestClock.setTime(Date.parse(at(11, 59)));
      yield* Effect.gen(function* () {
        const list = yield* List.PromiseList;
        state.local = { initiatives: [{ ...review, pieces: [] }] };
        yield* TestClock.adjust("239 seconds");
        expect((yield* list.list("all")).text).not.toContain("Can't tell since");
        yield* TestClock.adjust("2 seconds");
        expect((yield* list.list("all")).lines.at(-1)?.text).toBe(
          "Review: 0 of 1 parts done, last change 10:00. Can't tell since 12:00.",
        );
        expect(state.attempts).toEqual([]);
        state.local = { closedEarlier: [{ slug: "review", at: at(12, 3) }] };
        yield* TestClock.adjust("1 minute");
        expect((yield* list.forPost)?.gaps).toEqual([]);
        expect((yield* list.list("all")).text).not.toContain("Review");
      }).pipe(Effect.provide(live()));
    }),
);

it.effect.each(["read-only", "removed"] as const)(
  "releases ownership only on a real answer or a %s link",
  (change) =>
    Effect.gen(function* () {
      const { state, live } = fixture();
      state.older = true;
      yield* TestClock.setTime(Date.parse(at(12)));
      yield* Effect.gen(function* () {
        const list = yield* List.PromiseList;
        state.fault = "directory";
        yield* TestClock.adjust("70 seconds");
        expect(yield* list.runsOn).toBe("work");
        expect(state.calls).toEqual(["coordinator_directory", "coordinator_directory"]);
        state.peer = change === "removed" ? null : { ...link, access: "read-only" };
        yield* TestClock.adjust("50 seconds");
        expect(yield* list.runsOn).toBeNull();
        expect(
          Option.getOrNull(yield* (yield* Store.CoordinatorStore).getSetting("promiseChiefs")),
        ).toEqual({ chiefs: [] });
        expect((yield* list.forPost)?.gaps.map((g) => g.key)).toEqual(
          change === "removed" ? [] : [JSON.stringify([there, "login"])],
        );
        expect([...state.accepted.values()]).toEqual([
          "From the list of promises, as of 12:02.\n- " + line,
        ]);
      }).pipe(Effect.provide(live()));
    }),
);

it.effect("a switched-off Chief does not even ask the directory", () =>
  Effect.gen(function* () {
    const { state, live } = fixture();
    state.on = false;
    yield* TestClock.setTime(Date.parse(at(12)));
    yield* Effect.gen(function* () {
      yield* TestClock.adjust("2 minutes");
      expect(state.calls).toEqual([]);
      expect(state.attempts).toEqual([]);
      expect(yield* saved).toEqual([]);
      expect(yield* events).toEqual([]);
      expect(yield* (yield* List.PromiseList).forPost).toBeNull();
    }).pipe(Effect.provide(live()));
  }),
);

it.effect("removes events older than sixty days and keeps the boundary", () =>
  Effect.gen(function* () {
    const { state, live } = fixture();
    state.local = {};
    yield* TestClock.setTime(Date.parse(at(12)));
    yield* Effect.gen(function* () {
      const store = yield* Store.CoordinatorStore;
      for (const delta of [0, 1]) {
        const time = DateTime.formatIso(
          DateTime.makeUnsafe(Date.parse(at(12, 1)) - 60 * 86400000 - delta),
        );
        yield* store.putRecord({
          kind: "list-event",
          id: String(delta),
          threadId: null,
          createdAt: time,
          updatedAt: time,
          status: null,
          body: { type: "cut", at: time, shown: 15, leftOut: 2 },
        });
      }
      yield* TestClock.adjust("1 minute");
      expect((yield* events).map((row) => row.id)).toEqual(["0"]);
    }).pipe(Effect.provide(live()));
  }),
);

it.effect("a failed link listing cannot erase a known login or give away its list", () =>
  Effect.gen(function* () {
    const { state, live } = fixture();
    state.local = {};
    yield* TestClock.setTime(Date.parse(at(12)));
    yield* Effect.gen(function* () {
      const list = yield* List.PromiseList;
      state.linksUnreadable = true;
      yield* TestClock.adjust("1 minute");
      const post = yield* list.forPost;
      expect(post?.all.map((l) => l.text)).toEqual(["biruk chat: working.", "work chat: working."]);
      expect(post?.gaps.map((l) => l.key)).toEqual([
        JSON.stringify([here, "links"]),
        JSON.stringify([there, "login"]),
      ]);
      state.linksUnreadable = false;
      state.older = true;
      yield* TestClock.adjust("1 minute");
      expect(yield* list.runsOn).toBe("work");
      state.linksUnreadable = true;
      yield* TestClock.adjust("1 minute");
      expect(yield* list.runsOn).toBe("work");
      expect(yield* list.forPost).toBeNull();
    }).pipe(Effect.provide(live()));
  }),
);

it.effect(
  "joins a direct chat read from a second in-memory server without writing events there",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-peer-reading-" });
      yield* TestClock.setTime(Date.parse(at(12)));
      const remote = Reading.layer.pipe(
        Layer.provideMerge(ReadyToTry.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            ServerConfig.layerTest(process.cwd(), root),
            Layer.succeed(HostProcess.Environment, {
              DISPATCH_INITIATIVES_ROOT: root + "/initiatives",
              DP_RUN_FEED: root + "/runs.jsonl",
            }),
            Settings.layerTest(),
            ProcessRunner.layer,
            Projections.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
            Store.layer,
            Layer.succeed(ServerEnvironment, {
              getEnvironmentId: Effect.succeed(there),
              getDescriptor: Effect.succeed({
                environmentId: there,
                label: "work",
                platform: { os: "linux" as const, arch: "x64" as const },
                capabilities: { repositoryIdentity: true },
                serverVersion: "1.0.0",
              }),
            }),
          ),
        ),
        Layer.provide(Sqlite.layerMemory),
        Layer.fresh,
      );
      yield* Effect.gen(function* () {
        const projections = yield* Projections.ProjectionStoreV2;
        yield* projections.apply(
          threadCreatedEvent(
            "work-chat",
            makeThread(other, DateTime.makeUnsafe(at(11)), { title: "Work project" }),
          ),
        );
        const { state, live } = fixture(yield* Reading.WorkReading);
        state.local = {};
        yield* Effect.gen(function* () {
          const list = yield* List.PromiseList;
          expect((yield* list.list()).text).toBe(
            "**Running now**\n1. biruk chat: working.\n\nRead 12:00 (biruk) and 12:00 (work).\n\nNot linked to an open request: 1.",
          );
          expect(
            (yield* saved).map((r) => [r.id, r.body.reading?.chats.map(({ title }) => title)]),
          ).toEqual(
            expect.arrayContaining([
              [here, ["biruk chat"]],
              [there, ["Work project"]],
            ]),
          );
        }).pipe(Effect.provide(live()));
        expect(yield* saved).toEqual([]);
        expect(yield* events).toEqual([]);
        expect(yield* (yield* Store.CoordinatorStore).getSetting("promiseList")).toEqual(
          Option.none(),
        );
      }).pipe(Effect.provide(remote));
    }).pipe(Effect.provide(NodeServices.layer)),
);

const questionThread = ThreadId.make("mcp:launch:" + "b".repeat(64));
const waitingDesk = "review-desk-with-shared-layout";
const openQuestion = {
  threadId: questionThread,
  title: "Sidebar",
  at: at(11, 54),
  working: false,
  asks: { text: "Keep the old view?", askedAt: at(11, 54) },
};

function withQuestion() {
  const setup = fixture();
  setup.state.thread = ThreadId.make("mcp:launch:" + "a".repeat(64));
  setup.state.local = {
    initiatives: [{ ...review, pieces: [{ ...piece, part: waitingDesk }] }],
    chats: [openQuestion],
  };
  setup.state.remote = { chats: [] };
  return setup;
}

const checkQuestion = Effect.gen(function* () {
  const list = yield* List.PromiseList;
  const { lines } = yield* list.list("now");
  expect(lines.map(({ key, text }) => [key, text])).toEqual([
    [JSON.stringify([here, questionThread]), 'Sidebar: asks "Keep the old view?" Asked 11:54.'],
  ]);
});

it.effect("nothing is told before the first round of readings after a restart", () =>
  Effect.gen(function* () {
    const file = yield* db;
    const { state, live } = withQuestion();
    yield* TestClock.setTime(Date.parse(at(12)));
    const previous = yield* saved.pipe(Effect.provide(live(file)));
    expect(previous.map((row) => row.id).toSorted()).toEqual([here, there].toSorted());
    state.fault = "timeout";
    yield* TestClock.adjust("17 seconds");
    yield* Effect.gen(function* () {
      yield* TestClock.adjust("9 seconds");
      expect(yield* saved).toEqual(previous);
      expect(yield* events).toEqual([]);
      expect(state.attempts).toEqual([]);
      yield* TestClock.adjust("1 second");
      yield* checkQuestion;
      expect([...state.accepted.values()]).toEqual([alert]);
      expect((yield* events).map(({ body }) => body.type).toSorted()).toEqual([
        "outage",
        "warning",
      ]);
    }).pipe(Effect.provide(live(file)));
  }),
);

it.effect("a warning written meanwhile is counted", () =>
  Effect.gen(function* () {
    const file = yield* db;
    const { state, live } = withQuestion();
    yield* TestClock.setTime(Date.parse(at(12, 0, 17)));
    yield* checkQuestion.pipe(Effect.provide(live(file)));
    expect([...state.accepted.values()]).toEqual([alert]);
    yield* TestClock.adjust("2 hours");

    const read = yield* Latch.make();
    const resume = yield* Latch.make();
    const competing = yield* Effect.forkScoped(
      checkQuestion.pipe(Effect.provide(live(file, read.open.pipe(Effect.andThen(resume.await))))),
    );
    yield* read.await;
    yield* Effect.gen(function* () {
      yield* checkQuestion;
      const both = [alert, "From the list of promises, as of 14:00.\n- still " + line];
      expect([...state.accepted.values()]).toEqual(both);
      yield* resume.open;
      yield* Fiber.join(competing);
      yield* TestClock.adjust("2 hours");
      const rows = yield* events;
      expect(
        rows.map(({ status, body }) => [
          status,
          body.type === "warning" && body.at,
          body.type === "warning" && body.items.map(({ nth, piece }) => [nth, piece?.part]),
        ]),
      ).toEqual([
        ["sent", at(12, 0, 17), [[1, waitingDesk]]],
        ["sent", at(14, 0, 17), [[2, waitingDesk]]],
      ]);
      expect(state.attempts).toEqual(
        rows.map(({ id }) => "chief-tell:" + state.thread + ":promise-list:" + id),
      );
      expect([...state.accepted.values()]).toEqual(both);
    }).pipe(Effect.provide(live(file)));
  }),
);

it.effect("off and on again repeats nothing", () =>
  Effect.gen(function* () {
    const { state, live } = withQuestion();
    yield* TestClock.setTime(Date.parse(at(12, 0, 17)));
    yield* Effect.gen(function* () {
      const list = yield* List.PromiseList;
      const service = yield* ChiefService;
      const change = Effect.fnUntraced(function* (promises: PromiseMode) {
        const pass = yield* Effect.forkScoped(Stream.runHead(list.changes), {
          startImmediately: true,
        });
        yield* service.update({ promises });
        yield* Fiber.join(pass);
      });
      yield* checkQuestion;
      expect([...state.accepted.values()]).toEqual([alert]);
      yield* change("off");
      expect(yield* list.forPost).toBeNull();
      yield* TestClock.adjust("3 hours");
      expect(state.attempts).toHaveLength(1);
      yield* change("on");
      yield* checkQuestion;
      const both = [alert, "From the list of promises, as of 15:00.\n- still " + line];
      expect([...state.accepted.values()]).toEqual(both);
      const before = yield* events;
      yield* change("off");
      yield* TestClock.adjust("2 hours");
      yield* change("on");
      yield* checkQuestion;
      expect(yield* events).toEqual(before);
      expect(state.attempts).toHaveLength(2);
      expect([...state.accepted.values()]).toEqual(both);
    }).pipe(Effect.provide(live()));
  }),
);

it.effect("batches a second warning at two hours and never sends a third", () =>
  Effect.gen(function* () {
    const { state, live } = fixture();
    yield* TestClock.setTime(Date.parse(at(12)));
    yield* Effect.gen(function* () {
      yield* TestClock.adjust("17 seconds");
      expect([...state.accepted.values()]).toEqual([alert]);
      yield* TestClock.adjust("7199 seconds");
      expect(state.attempts).toHaveLength(1);
      yield* TestClock.adjust("1 second");
      expect([...state.accepted.values()]).toEqual([
        alert,
        "From the list of promises, as of 14:00.\n- still " + line,
      ]);
      yield* TestClock.adjust("2 hours");
      expect(state.attempts).toHaveLength(2);
      state.local = {
        initiatives: [
          { ...review, pieces: [{ ...piece, recorded: { at: at(16, 1), what: "gate" } }] },
        ],
      };
      yield* TestClock.adjust("2 minutes");
      expect((yield* events).filter((r) => r.body.type === "recorded").map((r) => r.body)).toEqual([
        { type: "recorded", piece: ref, what: "gate", at: at(16, 1) },
        { type: "recorded", piece: ref, what: "gate", at: at(16, 1) },
      ]);
    }).pipe(Effect.provide(live()));
  }),
);
