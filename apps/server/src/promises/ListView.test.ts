import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ChiefError,
  CommandId,
  EnvironmentId,
  EventId,
  INDEFINITE_SNOOZE_UNTIL,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ListEvent,
  type ListLine,
  type LoginReading,
  type OrchestrationV2ServerCommand,
  type PieceFacts,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import * as TestClock from "effect/testing/TestClock";

import { presentThreadShell } from "../../../../packages/client-runtime/src/state/models.ts";
import { threadWokeAt } from "../../../../packages/client-runtime/src/state/threadSettled.ts";
import * as Replay from "../../testkit/ProviderReplayHarness.ts";
import { unavailable as chiefUnavailable } from "../chief/ChiefService.ts";
import { ChiefService } from "../chief/services.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Registry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import * as ListView from "./ListView.ts";
import { coverageGaps, listText, type ListInput } from "./listText.ts";
import { PromiseList, type PostSource } from "./PromiseList.ts";

const now = Date.parse("2026-12-29T18:52:00");
const minute = 60_000;
const iso = (offset = 0) => DateTime.formatIso(DateTime.makeUnsafe(now + offset));
const line = (key: string, text: string, facts = text): ListLine => ({ key, text, facts });
const piece = line(
  "review-desk/review-desk-reconcile-committed-results-with-the-read-only-gate-snapshot",
  'Review desk, "Desk": approved, nothing recorded since 16:48. It waits on "One layout".',
  "quiet",
);
const question = line(
  "e8ca69b3-d3c4-4407-9905-4d64e349096c:::1d31180d-5109-48bd-93c1-0c8eb6cfde27",
  'Notes in the sidebar: waits for you. "Keep the old view?" (chat "Notes 4"), asked 15:02.',
);
const done = line("release", "Release notes: tried, installed on biruk and work.");
const laptop = line("laptop", "laptop since 14:10", "failed at 14:10");
const work = line("work", "work since 13:00");
const closing = "To stop these posts, archive this chat. Ask Chief about anything in the list.";
const coverage =
  "Read 18:52 (biruk) and 18:51 (work). Can't tell: laptop since 14:10. 9 more, 31 old.";
const display = '1. Review desk, "Desk": ...\n' + coverage;
const source = (
  lines: ReadonlyArray<ListLine>,
  gaps: ReadonlyArray<ListLine> = [],
  text = [...lines.map((line, index) => `${index + 1}. ${line.text}`), coverage].join("\n"),
): PostSource => ({ list: { lines, text, coverage, leftOut: 0 }, all: lines, gaps });
const warning: Extract<ListEvent, { type: "warning" }> = {
  type: "warning",
  at: iso(-4 * minute),
  items: [
    {
      key: piece.key,
      piece: {
        environmentId: EnvironmentId.make("biruk"),
        initiative: "review-desk",
        part: "review-desk-reconcile-committed-results-with-the-read-only-gate-snapshot",
      },
      nth: 1,
      quietSince: iso(-124 * minute),
      dueAt: iso(-4 * minute),
      line: piece.text,
    },
  ],
};

it("writes the live view example word for word", () => {
  const last = {
    id: "earlier",
    at: iso(-30 * minute),
    text: "Earlier post",
    changed: false,
    lines: [line(piece.key, 'Review desk, "Desk": moving.', "moving"), done],
    gaps: [work],
    warningId: null,
  };
  expect(
    ListView.nextPost({
      source: source([question, piece], [laptop], display),
      warnings: [warning],
      last,
      trial: true,
      now,
    }),
  ).toMatchObject({
    at: iso(),
    changed: true,
    lines: [question, piece],
    gaps: [laptop],
    text: `18:52. Changed since 18:22:
- New: Notes in the sidebar: waits for you. "Keep the old view?" (chat "Notes 4"), asked 15:02.
- Changed: Review desk, "Desk": approved, nothing recorded since 16:48. It waits on "One layout".
- No longer listed: Release notes: tried, installed on biruk and work.
- Can't tell: laptop since 14:10.
- Can be read again: work.

On trial, NOT sent to Chief:
- 18:48: Review desk, "Desk": approved, nothing recorded since 16:48. It waits on "One layout".

1. Review desk, "Desk": ...
Read 18:52 (biruk) and 18:51 (work). Can't tell: laptop since 14:10. 9 more, 31 old.

To stop these posts, archive this chat. Ask Chief about anything in the list.`,
  });
});

const earlier = (lines: ReadonlyArray<ListLine>, warningId: string | null = null) => ({
  id: "last",
  at: iso(-30 * minute),
  text: "Earlier post",
  changed: false,
  lines,
  gaps: [],
  warningId,
});

it("a half hour without a change is one line", () => {
  expect(
    ListView.nextPost({
      source: source([piece, question]),
      warnings: [],
      last: earlier([piece, question]),
      trial: true,
      now,
    }),
  ).toMatchObject({ text: "18:52: nothing changed since 18:22.", changed: false });
});

const biruk = EnvironmentId.make("biruk");
const remote = EnvironmentId.make("work");
const quietPiece = (part: string, title: string): PieceFacts => ({
  part,
  title,
  repo: "reviewdesk",
  repoFound: true,
  stage: 1,
  status: "open",
  dependsOn: [],
  planned: true,
  agreed: { at: iso(-300 * minute), by: "person", text: "Go", outOfDate: false },
  startedAt: null,
  recorded: { at: iso(-300 * minute), what: "approved" },
  ranAt: null,
  finished: null,
  request: null,
  marks: { built: { state: "no" }, merged: { state: "no" }, released: { state: "cannot-tell" } },
});
const listLogin = (
  environmentId: EnvironmentId,
  readAt: number,
  patch: Partial<LoginReading> = {},
  failedSince: ListInput["logins"][number]["kept"]["failedSince"] = {},
): ListInput["logins"][number] => ({
  environmentId,
  label: environmentId,
  linked: true,
  readable: true,
  tooOld: false,
  kept: {
    linkedSince: iso(-300 * minute),
    receivedAt: iso(readAt),
    failedSince,
    requests: {},
    reading: {
      environmentId,
      label: environmentId,
      readAt: iso(readAt),
      version: "1.10.0",
      initiatives: [],
      closedEarlier: [],
      waits: [],
      chats: [],
      calls: [],
      ready: [],
      failed: [],
      readyLostBefore: null,
      leftOut: { chats: 0, calls: 0, ready: 0 },
      ...patch,
    },
  },
});
const withPieces = (...pieces: PieceFacts[]): Partial<LoginReading> => ({
  initiatives: [
    {
      slug: "review",
      title: "Review desk",
      lastEventAt: iso(-300 * minute),
      paused: "no",
      closed: false,
      pieces,
    },
  ],
});
const realList = (at: number, ...logins: ListInput["logins"]): PostSource => {
  const input = { now: now + at, entries: [], told: new Map(), logins };
  return {
    list: listText(input, { lines: 15 }),
    all: listText({ ...input, view: "all" }, { lines: Number.MAX_SAFE_INTEGER }).lines,
    gaps: coverageGaps(input),
  };
};
const linesSyncedAt = (readAt: number, syncedAt: number) =>
  realList(
    readAt,
    listLogin(
      biruk,
      readAt,
      withPieces({
        ...quietPiece("desk", "Desk"),
        request: {
          url: "https://example.org/pull/1",
          state: "open",
          checks: "waiting",
          head: null,
          syncedAt: iso(syncedAt),
        },
      }),
    ),
  );

it("a line saved under an earlier key is not new", () => {
  const last = earlier([{ ...piece, key: "saved before the update" }]);
  expect(
    ListView.nextPost({ source: source([piece]), warnings: [], last, trial: false, now }).changed,
  ).toBe(false);
});

it("a later sync time is not a change", () => {
  const before = linesSyncedAt(-30 * minute, -82 * minute);
  const after = linesSyncedAt(0, -52 * minute);
  expect(before.all[0]?.text).toContain("as of 17:30");
  expect(after.all[0]?.text).toContain("as of 18:00");
  expect(
    ListView.nextPost({
      source: after,
      warnings: [],
      last: earlier(before.all),
      trial: true,
      now,
    }),
  ).toMatchObject({ text: "18:52: nothing changed since 18:22.", changed: false });
});

it("a moving piece gives the one-line post", () => {
  const last = earlier(
    [line(piece.key, "Review desk: last recorded 18:20: gate passed.", "moving")],
    "shown-warning",
  );
  const newer = [line(piece.key, "Review desk: last recorded 18:49: run opened.", "moving")];
  expect(
    ListView.nextPost({ source: source(newer), warnings: [], last, trial: true, now }),
  ).toMatchObject({
    text: "18:52: nothing changed since 18:22.",
    changed: false,
    lines: newer,
    gaps: [],
    warningId: "shown-warning",
  });
});

it("limits changes and trial warnings separately, and keeps the list's own text", () => {
  const many = Array.from({ length: 12 }, (_, index) =>
    line(`piece-${index + 1}`, `Piece ${index + 1}.`),
  );
  const event = {
    ...warning,
    items: many.map(({ key, text }) => ({ ...warning.items[0]!, key, line: text })),
  };
  const last = {
    id: "last",
    at: iso(-30 * minute),
    text: "Earlier post",
    changed: false,
    lines: [],
    gaps: [],
    warningId: null,
  };
  const post = ListView.nextPost({
    source: source(many, [], display),
    warnings: [event],
    last,
    trial: true,
    now,
  });
  expect(post.text).toBe(
    [
      "18:52. Changed since 18:22:",
      ...many.slice(0, 10).map(({ text }) => "- New: " + text),
      "2 more",
      "",
      "On trial, NOT sent to Chief:",
      ...many.slice(0, 10).map(({ text }) => "- 18:48: " + text),
      "2 more on the trial page",
      "",
      display,
      "",
      closing,
    ].join("\n"),
  );
});

const asking = (at: number) =>
  listLogin(biruk, at, {
    chats: [
      {
        threadId: ThreadId.make(
          "e8ca69b3-d3c4-4407-9905-4d64e349096c:::1d31180d-5109-48bd-93c1-0c8eb6cfde27",
        ),
        title: "Notes 4",
        working: false,
        at: iso(-240 * minute),
        asks: { text: "Keep the old view?", askedAt: iso(-230 * minute) },
      },
    ],
  });
const workPieces = (count: number) =>
  withPieces(
    ...Array.from({ length: count }, (_, index) =>
      quietPiece(`piece-${index + 1}`, `Piece ${index + 1}`),
    ),
  );
const readWork = (at: number, count: number) =>
  realList(at, asking(at), listLogin(remote, at, workPieces(count)));
const stoppedWork = (count: number) =>
  realList(
    0,
    asking(0),
    listLogin(remote, -20 * minute, workPieces(count), {
      login: { at: iso(-20 * minute), why: "offline" },
    }),
  );
const dueWarning = "On trial, NOT sent to Chief:\n- 18:48: " + piece.text;
const openQuestion = 'waits for you. "Keep the old view?"';

describe("a failed reading is a change and says since when", () => {
  it.each([
    {
      failure: "a login stopped answering",
      report: stoppedWork(1),
      gap: "- Can't tell: work since 18:32.",
      had: 1,
      pieces: 1,
    },
    {
      failure: "a login was never read",
      report: realList(0, asking(0), {
        ...listLogin(remote, 0, {}, { login: { at: iso(-20 * minute), why: "offline" } }),
        kept: {
          linkedSince: iso(-20 * minute),
          receivedAt: null,
          reading: null,
          requests: {},
          failedSince: { login: { at: iso(-20 * minute), why: "offline" } },
        },
      }),
      gap: "- Can't tell: work since 18:32.",
      had: 0,
      pieces: 0,
    },
    {
      failure: "one source of a login cannot be read",
      report: realList(
        0,
        asking(0),
        listLogin(remote, 0, workPieces(1), {
          feed: { at: iso(-20 * minute), why: "unreadable" },
        }),
      ),
      gap: "- Can't tell: work feed since 18:32.",
      had: 1,
      pieces: 1,
    },
  ])("when $failure", ({ report, gap, had, pieces }) => {
    const before = readWork(-30 * minute, had);
    const post = ListView.nextPost({
      source: report,
      warnings: [warning],
      last: earlier(before.all),
      trial: true,
      now,
    });
    const changes = post.text.split("\n\n")[0]!.split("\n");
    expect(changes[0]).toBe("18:52. Changed since 18:22:");
    expect(changes).toContain(gap);
    expect(changes.filter((text) => text.startsWith("- Changed: Review desk"))).toHaveLength(
      pieces,
    );
    expect(post.text).toContain(dueWarning);
    expect(post.text).toContain(openQuestion);
  });
});

it("names the login it cannot read, and reads again, among more than ten changes", () => {
  const good = readWork(-30 * minute, 12);
  const failed = ListView.nextPost({
    source: stoppedWork(12),
    warnings: [warning],
    last: earlier(good.all),
    trial: true,
    now,
  });
  const changesOf = (text: string) => text.split("\n\n")[0]!.split("\n").slice(1);
  expect(changesOf(failed.text)).toHaveLength(11);
  expect(changesOf(failed.text).slice(9)).toEqual(["- Can't tell: work since 18:32.", "3 more"]);
  expect(failed.text).toContain(dueWarning);
  expect(failed.text).toContain(openQuestion);
  const recovered = ListView.nextPost({
    source: readWork(30 * minute, 12),
    warnings: [warning],
    last: failed,
    trial: true,
    now: now + 30 * minute,
  });
  expect(changesOf(recovered.text).slice(9)).toEqual(["- Can be read again: work.", "3 more"]);
  expect(recovered.text).toContain(dueWarning);
  expect(recovered.text).toContain(openQuestion);
});

it("a list that can't be made keeps the last good post for comparison", () => {
  const last = earlier([piece, question], "earlier-warning");
  const failed = ListView.nextPost({
    source: "unreadable",
    warnings: [warning],
    last,
    trial: true,
    now,
  });
  expect(failed.text).toBe(
    [
      "18:52: the list can't be read. Can't tell since 18:22.",
      "",
      "On trial, NOT sent to Chief:",
      "- 18:48: " + piece.text,
      "",
      question.text,
    ].join("\n"),
  );
  expect(failed).toMatchObject({ lines: last.lines, gaps: [], warningId: "earlier-warning" });
  const recovered = source([line(piece.key, "Review desk: merged.", "merged"), question]);
  expect(
    ListView.nextPost({
      source: recovered,
      warnings: [],
      last: failed,
      trial: true,
      now: now + 30 * minute,
    }).text,
  ).toBe(
    [
      "19:22. Changed since 18:22:",
      "- Changed: Review desk: merged.",
      "",
      recovered.list.text,
      "",
      closing,
    ].join("\n"),
  );
  expect(
    ListView.nextPost({
      source: source([piece, question]),
      warnings: [],
      last: failed,
      trial: true,
      now: now + 30 * minute,
    }).text,
  ).toBe("19:22: nothing changed since 18:22.");
});

const chiefId = ThreadId.make(
  "3c974f00-6391-43f4-ba6b-9157dc848b89:::8018abd9-b4ac-4d60-954b-15cae458d57b",
);
const storedId = ThreadId.make(
  "1ef94048-018b-46ac-8b4b-96605d8e1e71:::0b2131a8-219f-4b6e-b021-27292e88db16",
);
const projectId = ProjectId.make("promises-scratch");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5" };
const title = "List of promises: live view";
const folder = "/scratch/list-of-promises";
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("The live view must never open a provider session"),
} as ProviderAdapter.ProviderAdapter["Service"];

const dbFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.makeTempDirectoryScoped({ prefix: "t3-list-view-" })) + "/view.sqlite";
}).pipe(Effect.provide(NodeServices.layer));
const saved = Effect.map(
  Store.CoordinatorStore.use((s) => s.getSetting("promiseView")),
  Option.getOrNull,
);
const putMode = (mode: "off" | "on" | "trial", since = iso(), readingSince = iso()) =>
  Store.CoordinatorStore.use((store) =>
    store.putSetting("promiseList", { mode, since, readingSince }, since),
  );
const putWarning = (id: string, at: string, status = "written-down") =>
  Store.CoordinatorStore.use((store) =>
    store.putRecord({
      kind: "list-event",
      id,
      threadId: null,
      createdAt: at,
      updatedAt: at,
      status,
      body: { ...warning, at },
    }),
  );
const create = (threadId: ThreadId) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`seed:${threadId}`),
      threadId,
      projectId,
      title,
      titleRenamed: true,
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: folder,
      createdBy: "system",
      creationSource: "server",
    }),
  );

type TestState = {
  source: PostSource | "unreadable" | null;
  commands: OrchestrationV2ServerCommand[];
  expectedThread: ThreadId | undefined;
  beforeDispatch?: (
    command: OrchestrationV2ServerCommand,
    orchestrator: Orchestrator.OrchestratorV2["Service"],
  ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
  afterDispatch?: (command: OrchestrationV2ServerCommand) => Effect.Effect<void>;
};
const initial = (): TestState => ({
  source: source([piece, question]),
  commands: [],
  expectedThread: undefined,
});

const harness = Effect.fn("ListViewTest.harness")(function* (path: string, state: TestState) {
  const clock = yield* Clock.Clock;
  const deadlines = yield* Queue.unbounded<number>();
  let scheduledAt: number | undefined;
  const observePassEnd = Layer.succeed(Clock.Clock, {
    ...clock,
    sleep: (duration) =>
      Effect.gen(function* () {
        const deadline = (yield* clock.currentTimeMillis) + Duration.toMillis(duration);
        const timer = yield* Effect.forkChild(clock.sleep(duration), { startImmediately: true });
        yield* Queue.offer(deadlines, deadline);
        yield* Fiber.join(timer);
      }),
  });
  const advance = Effect.fn("ListViewTest.advance")(function* (ms: number) {
    const until = (yield* clock.currentTimeMillis) + ms;
    scheduledAt ??= yield* Queue.take(deadlines);
    while (scheduledAt <= until) {
      yield* TestClock.setTime(scheduledAt);
      scheduledAt = yield* Queue.take(deadlines);
    }
    if ((yield* clock.currentTimeMillis) < until) yield* TestClock.setTime(until);
  });
  const database = Layer.effectDiscard(runMigrations()).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: path })),
  );
  const core = Layer.merge(
    Store.layer.pipe(Layer.provide(database)),
    Replay.layerWithRegistry({ name: "list-view" }, Registry.layerFromAdapters([adapter]), {
      databaseLayer: database,
      runEffectWorker: false,
    }),
  );
  const ports = Layer.mergeAll(
    Layer.succeed(ChiefService, {
      ...chiefUnavailable,
      current: Effect.succeed({
        threadId: chiefId,
        environmentId: EnvironmentId.make("biruk"),
        on: true,
      }),
    }),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- each pass uses a known list snapshot.
    Layer.mock(PromiseList)({
      forPost: Effect.suspend(() =>
        state.source === "unreadable"
          ? new ChiefError({ reason: "store-failed", detail: "Cannot read the list" })
          : Effect.succeed(state.source),
      ),
    }),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the replay does not need a real worktree.
    Layer.mock(ManagedProjectFolders)({
      namedProjectsRoot: "/scratch",
      ensureScratchProject: Effect.succeed({ projectId, root: "/scratch" }),
      folderForThread: (input) =>
        Effect.sync(() => {
          expect(input).toEqual({ projectId, threadId: expect.any(String), text: title });
          expect(state.expectedThread).toBeUndefined();
          state.expectedThread = input.threadId;
          return Option.some(folder);
        }),
    }),
    Layer.unwrap(
      Effect.gen(function* () {
        const real = yield* Orchestrator.OrchestratorV2;
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- pause around real orchestrator writes to exercise races.
        return Layer.mock(ThreadManagementService)({
          getThreadShell: (id) => {
            const created = state.commands.filter((cmd) => cmd.type === "thread.create");
            expect([
              chiefId,
              state.expectedThread,
              ...created.map((cmd) => cmd.threadId),
            ]).toContain(id);
            return real.getThreadShell(id);
          },
          getMessagesById: (id, ids) => {
            expect(id).toBe(state.expectedThread);
            expect(ids).toEqual([expect.stringMatching(/^.+:cli:.+/u)]);
            return real.getMessagesById(id, ids);
          },
          dispatch: (command) =>
            Effect.gen(function* () {
              expect([
                "thread.create",
                "thread.external-history.append",
                "thread.snooze",
              ]).toContain(command.type);
              expect("threadId" in command && command.threadId).toBe(state.expectedThread);
              if (command.type === "thread.create")
                expect(command).toMatchObject({
                  projectId,
                  worktreePath: folder,
                  title,
                  titleRenamed: true,
                  modelSelection,
                  createdBy: "system",
                  creationSource: "server",
                });
              if (command.type === "thread.external-history.append") {
                expect(command).toMatchObject({
                  activity: "backfill",
                  title: null,
                  notices: [],
                  leafUuid: null,
                });
                expect(command.entries).toEqual([
                  {
                    uuid: expect.any(String),
                    role: "assistant",
                    text: expect.any(String),
                    createdAt: expect.anything(),
                  },
                ]);
              }
              state.commands.push(command);
              yield* state.beforeDispatch?.(command, real) ?? Effect.void;
              const result = yield* real.dispatch(command);
              yield* state.afterDispatch?.(command) ?? Effect.void;
              return result;
            }),
        });
      }),
    ),
    NodeCrypto.layer,
  ).pipe(Layer.provide(core));
  return {
    core,
    live: ListView.layer.pipe(
      Layer.provide(observePassEnd),
      Layer.provide(ports),
      Layer.provide(core),
    ),
    advance,
  };
});

const records = (id: ThreadId) =>
  Orchestrator.OrchestratorV2.use((o) => o.getThreadRecords(id, ["messages", "runs"]));
const capture = (pause: Deferred.Deferred<void>) =>
  Deferred.succeed(pause, undefined).pipe(Effect.andThen(Effect.never));

it.effect("posts once every thirty minutes for a day without starting a turn", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const state = initial();
    const { core, live, advance } = yield* harness(yield* dbFile, state);
    yield* Effect.gen(function* () {
      yield* create(chiefId);
      yield* putMode("trial", iso(-20 * minute));
      yield* putWarning("past-trial", iso(-21 * minute));
      yield* putWarning("sent-warning", iso(-6 * minute), "sent");
      yield* putWarning("pending-warning", iso(-5 * minute), "due");
      yield* putWarning("first-visible-warning", warning.at);

      yield* Effect.gen(function* () {
        yield* advance(0);
        const first = (yield* saved)!;
        const firstText = [
          "On trial, NOT sent to Chief:",
          "- 18:48: " + piece.text,
          "",
          source([piece, question]).list.text,
          "",
          closing,
        ].join("\n");
        expect(first.last).toMatchObject({
          at: iso(),
          text: firstText,
          warningId: "first-visible-warning",
        });
        expect(first.pending).toBeNull();
        yield* advance(29 * minute);
        expect((yield* records(first.threadId)).messages.map((msg) => msg.text)).toEqual([
          firstText,
        ]);
        yield* advance(minute);
        expect((yield* records(first.threadId)).messages.map((msg) => msg.text)).toEqual([
          firstText,
          "19:22: nothing changed since 18:52.",
        ]);
        yield* advance(23 * 60 * minute);
        const { messages, runs, thread } = yield* records(first.threadId);
        expect(messages.map((msg) => DateTime.formatIso(msg.createdAt))).toEqual(
          Array.from({ length: 48 }, (_, index) => iso(index * 30 * minute)),
        );
        expect(messages.map((msg) => [msg.role, msg.runId])).toEqual(
          Array.from({ length: 48 }, () => ["assistant", null]),
        );
        expect(runs).toEqual([]);
        expect(thread.title).toBe(title);
        expect(
          state.commands.filter((cmd) => cmd.type === "thread.create").map((cmd) => cmd.threadId),
        ).toEqual([first.threadId]);

        const warningAt = iso((24 * 60 - 4) * minute);
        yield* putWarning("warning-during-outage", warningAt);
        state.source = "unreadable";
        yield* advance(30 * minute);
        expect((yield* saved)?.last).toMatchObject({
          text: [
            "18:52: the list can't be read. Can't tell since 18:22.",
            "",
            "On trial, NOT sent to Chief:",
            "- 18:48: " + piece.text,
            "",
            question.text,
          ].join("\n"),
          warningId: "first-visible-warning",
          lines: [piece, question],
          gaps: [],
        });
        yield* advance(30 * minute);
        expect((yield* saved)?.last?.text).toBe(
          "19:22: the list can't be read. Can't tell since 18:22.\n\n" + question.text,
        );
        const updated = line(piece.key, "Review desk: merged.", "merged");
        const recovered = source([updated, question]);
        state.source = recovered;
        yield* advance(30 * minute);
        expect((yield* saved)?.last).toMatchObject({
          text:
            "19:52. Changed since 18:22:\n- Changed: Review desk: merged.\n\n" +
            recovered.list.text +
            "\n\n" +
            closing,
          warningId: "warning-during-outage",
          lines: [updated, question],
        });
        const events = yield* Store.CoordinatorStore.use((store) =>
          store.listRecords({ kind: "list-event", oldestFirst: true, limit: -1 }),
        );
        expect(events.map(({ id, status }) => [id, status])).toEqual([
          ["past-trial", "written-down"],
          ["sent-warning", "sent"],
          ["pending-warning", "due"],
          ["first-visible-warning", "written-down"],
          ["warning-during-outage", "written-down"],
        ]);
      }).pipe(Effect.provide(live));
    }).pipe(Effect.provide(core));
  }).pipe(Effect.scoped),
);

const stoppedDuringFirstPost = (stop: "created" | "already present" | "reserved" | "appended") =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const path = yield* dbFile;
    const state = initial();
    const paused = yield* Deferred.make<void>();
    const firstRun = yield* harness(path, state);
    state.expectedThread = storedId;
    if (stop === "reserved" || stop === "already present")
      state.beforeDispatch = (cmd) =>
        cmd.type === "thread.external-history.append" ? capture(paused) : Effect.void;
    else
      state.afterDispatch = (cmd) =>
        cmd.type === (stop === "created" ? "thread.create" : "thread.external-history.append")
          ? capture(paused)
          : Effect.void;

    yield* Effect.gen(function* () {
      yield* create(chiefId);
      yield* putMode("on");
      if (stop === "already present") yield* create(storedId);
      const store = yield* Store.CoordinatorStore;
      yield* store.putSetting(
        "promiseView",
        {
          threadId: storedId,
          projectId,
          worktreePath: folder,
          createdAt: iso(),
          made: false,
          last: null,
          pending: null,
          sleepAt: null,
        },
        iso(),
      );
      yield* Effect.gen(function* () {
        yield* Deferred.await(paused);
        const view = (yield* saved)!;
        expect(view.threadId).toBe(storedId);
        expect(view.last).toBeNull();
        expect(view.made).toBe(stop !== "created");
        expect(view.pending?.at ?? null).toBe(stop === "created" ? null : iso());
        expect((yield* records(storedId)).messages.map((msg) => msg.text)).toEqual(
          stop === "appended"
            ? [
                state.source && state.source !== "unreadable"
                  ? state.source.list.text + "\n\n" + closing
                  : "",
              ]
            : [],
        );
      }).pipe(Effect.provide(firstRun.live));
    }).pipe(Effect.provide(firstRun.core));

    yield* TestClock.adjust("3 hours");
    delete state.beforeDispatch;
    delete state.afterDispatch;
    const replacement = line(piece.key, "Review desk: merged.", "merged");
    const newSource = source([question, replacement]);
    state.source = newSource;
    const secondRun = yield* harness(path, state);
    const { advance } = secondRun;
    yield* Effect.gen(function* () {
      yield* advance(0);
      const after = (yield* saved)!;
      expect(after.threadId).toBe(storedId);
      expect(after.last?.at).toBe(iso(180 * minute));
      expect(after.pending).toBeNull();
      const afterRestart = newSource.list.text + "\n\n" + closing;
      expect((yield* records(storedId)).messages.map((msg) => msg.text)).toEqual(
        stop === "appended"
          ? [
              source([piece, question]).list.text + "\n\n" + closing,
              "21:52. Changed since 18:52:\n- Changed: Review desk: merged.\n\n" + afterRestart,
            ]
          : [afterRestart],
      );
      yield* advance(29 * minute);
      expect((yield* records(storedId)).messages.length).toBe(stop === "appended" ? 2 : 1);
      yield* advance(minute);
      const { messages, runs } = yield* records(storedId);
      expect(messages.at(-1)?.text).toBe("22:22: nothing changed since 21:52.");
      expect(messages.length).toBe(stop === "appended" ? 3 : 2);
      expect(runs).toEqual([]);
    }).pipe(Effect.provide(Layer.merge(secondRun.live, secondRun.core)));
  }).pipe(Effect.scoped);

describe("a restart keeps one chat and one schedule", () => {
  it.effect.each(["created", "already present"] as const)(
    "after stopping with the chat %s",
    stoppedDuringFirstPost,
  );
});

it.effect("a post that never landed is replaced by a current one", () =>
  stoppedDuringFirstPost("reserved"),
);

it.effect("a post that landed is not written again", () => stoppedDuringFirstPost("appended"));

it.effect("missed posts are not caught up", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const path = yield* dbFile;
    const state = initial();
    const firstRun = yield* harness(path, state);
    yield* Effect.gen(function* () {
      yield* create(chiefId);
      yield* putMode("on");
      yield* firstRun.advance(0).pipe(Effect.provide(firstRun.live));
    }).pipe(Effect.provide(firstRun.core));

    yield* TestClock.adjust("3 hours");
    const merged = source([question, line(piece.key, "Review desk: merged.", "merged")]);
    state.source = merged;
    const secondRun = yield* harness(path, state);
    yield* Effect.gen(function* () {
      yield* secondRun.advance(0);
      const id = (yield* saved)!.threadId;
      const texts = records(id).pipe(Effect.map(({ messages }) => messages.map((msg) => msg.text)));
      const posted = [
        source([piece, question]).list.text + "\n\n" + closing,
        "21:52. Changed since 18:52:\n- Changed: Review desk: merged.\n\n" +
          merged.list.text +
          "\n\n" +
          closing,
      ];
      expect(yield* texts).toEqual(posted);
      yield* secondRun.advance(29 * minute);
      expect(yield* texts).toEqual(posted);
      yield* secondRun.advance(minute);
      expect(yield* texts).toEqual([...posted, "22:22: nothing changed since 21:52."]);
    }).pipe(Effect.provide(Layer.merge(secondRun.live, secondRun.core)));
  }).pipe(Effect.scoped),
);

it.effect("the first post shows the warnings of this trial", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const path = yield* dbFile;
    const state = initial();
    const paused = yield* Deferred.make<void>();
    state.beforeDispatch = (cmd) =>
      cmd.type === "thread.external-history.append" ? capture(paused) : Effect.void;
    const firstRun = yield* harness(path, state);
    yield* Effect.gen(function* () {
      yield* create(chiefId);
      yield* putMode("trial", iso(-20 * minute));
      yield* putWarning("past-trial", iso(-21 * minute));
      yield* putWarning("this-trial", warning.at);
      yield* Deferred.await(paused).pipe(Effect.provide(firstRun.live));
    }).pipe(Effect.provide(firstRun.core));

    yield* TestClock.adjust("3 hours");
    delete state.beforeDispatch;
    const secondRun = yield* harness(path, state);
    yield* Effect.gen(function* () {
      yield* secondRun.advance(30 * minute);
      const { messages } = yield* records((yield* saved)!.threadId);
      expect(messages.map((msg) => msg.text)).toEqual([
        [
          "On trial, NOT sent to Chief:",
          "- 18:48: " + piece.text,
          "",
          source([piece, question]).list.text,
          "",
          closing,
        ].join("\n"),
        "22:22: nothing changed since 21:52.",
      ]);
    }).pipe(Effect.provide(Layer.merge(secondRun.live, secondRun.core)));
  }).pipe(Effect.scoped),
);

it.effect("a warning that was only written down is shown once and marked", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const state = initial();
    const { core, live, advance } = yield* harness(yield* dbFile, state);
    yield* Effect.gen(function* () {
      yield* create(chiefId);
      yield* putMode("trial", iso(-minute));
      yield* Effect.gen(function* () {
        yield* advance(0);
        const id = (yield* saved)!.threadId;
        yield* putWarning("written-between-posts", iso(minute));
        yield* advance(60 * minute);
        expect((yield* records(id)).messages.slice(1).map((msg) => msg.text)).toEqual([
          [
            "On trial, NOT sent to Chief:",
            "- 18:53: " + piece.text,
            "",
            source([piece, question]).list.text,
            "",
            closing,
          ].join("\n"),
          "19:52: nothing changed since 19:22.",
        ]);
        expect((yield* saved)?.last?.warningId).toBe("written-between-posts");
      }).pipe(Effect.provide(live));
    }).pipe(Effect.provide(core));
  }).pipe(Effect.scoped),
);

it.effect("a refused create is tried again and makes one chat", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const state = initial();
    // Refusing the same command id for a taken thread leaves the receipt a refused create leaves.
    state.beforeDispatch = (cmd, real) => {
      if (cmd.type !== "thread.create") return Effect.void;
      delete state.beforeDispatch;
      return real.dispatch({ ...cmd, threadId: chiefId }).pipe(Effect.ignore);
    };
    const { core, live, advance } = yield* harness(yield* dbFile, state);
    yield* Effect.gen(function* () {
      yield* create(chiefId);
      yield* putMode("trial", iso(-20 * minute));
      yield* putWarning("this-trial", warning.at);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* Effect.gen(function* () {
        yield* advance(0);
        const refused = (yield* saved)!;
        expect(refused.made).toBe(false);
        expect(yield* orchestrator.getThreadShell(refused.threadId)).toBeNull();

        yield* advance(minute);
        expect((yield* records(refused.threadId)).messages.map((msg) => msg.text)).toEqual([
          [
            "On trial, NOT sent to Chief:",
            "- 18:48: " + piece.text,
            "",
            source([piece, question]).list.text,
            "",
            closing,
          ].join("\n"),
        ]);

        yield* advance(30 * minute);
        expect((yield* records(refused.threadId)).messages).toHaveLength(2);
        expect(
          state.commands.filter((cmd) => cmd.type === "thread.create").map((cmd) => cmd.threadId),
        ).toEqual([refused.threadId, refused.threadId]);
        expect((yield* saved)?.threadId).toBe(refused.threadId);
      }).pipe(Effect.provide(live));
    }).pipe(Effect.provide(core));
  }).pipe(Effect.scoped),
);

it.effect("an archived chat gets no post until it is back", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const state = initial();
    const { core, live, advance } = yield* harness(yield* dbFile, state);
    yield* Effect.gen(function* () {
      yield* create(chiefId);
      yield* putMode("on");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* Effect.gen(function* () {
        yield* advance(0);
        const id = (yield* saved)!.threadId;
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive-between-posts"),
          threadId: id,
        });
        const merged = source([question, line(piece.key, "Review desk: merged.", "merged")]);
        state.source = merged;
        yield* advance(120 * minute);
        expect((yield* records(id)).messages).toHaveLength(1);
        expect(
          state.commands.filter((cmd) => cmd.type === "thread.external-history.append"),
        ).toHaveLength(1);
        yield* orchestrator.dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make("unarchive-between-posts"),
          threadId: id,
        });
        yield* advance(minute);
        expect((yield* records(id)).messages.map((msg) => msg.text)).toEqual([
          source([piece, question]).list.text + "\n\n" + closing,
          "20:53. Changed since 18:52:\n- Changed: Review desk: merged.\n\n" +
            merged.list.text +
            "\n\n" +
            closing,
        ]);
      }).pipe(Effect.provide(live));
    }).pipe(Effect.provide(core));
  }).pipe(Effect.scoped),
);

it.effect("a post that lands in an archived chat does not count", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const state = initial();
    const { core, live, advance } = yield* harness(yield* dbFile, state);
    yield* Effect.gen(function* () {
      yield* create(chiefId);
      yield* putMode("trial", iso(-minute));
      yield* Effect.gen(function* () {
        yield* advance(0);
        const first = (yield* saved)!;
        const id = first.threadId;
        state.source = source([question, line(piece.key, "Review desk: merged.", "merged")]);
        yield* putWarning("warning-during-archive", iso(minute));
        state.beforeDispatch = (cmd, real) =>
          cmd.type === "thread.external-history.append"
            ? real
                .dispatch({
                  type: "thread.archive",
                  commandId: CommandId.make("archive-live-view"),
                  threadId: id,
                })
                .pipe(Effect.asVoid)
            : Effect.void;
        yield* advance(30 * minute);
        const archived = (yield* saved)!;
        expect(archived.last).toEqual(first.last);
        expect(archived.pending).toBeNull();
        expect(archived.sleepAt).toBeNull();
        expect((yield* records(id)).messages).toHaveLength(2);
        yield* advance(15 * minute);
        expect((yield* records(id)).messages).toHaveLength(2);
        delete state.beforeDispatch;
        yield* Orchestrator.OrchestratorV2.use((o) =>
          o.dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make("unarchive-live-view"),
            threadId: id,
          }),
        );
        yield* advance(minute);
        const latest = (yield* saved)!;
        expect(latest.last).toMatchObject({
          at: iso(46 * minute),
          text: [
            "19:38. Changed since 18:52:",
            "- Changed: Review desk: merged.",
            "",
            "On trial, NOT sent to Chief:",
            "- 18:53: " + piece.text,
            "",
            source([question, line(piece.key, "Review desk: merged.", "merged")]).list.text,
            "",
            closing,
          ].join("\n"),
          warningId: "warning-during-archive",
        });
        expect((yield* records(id)).messages).toHaveLength(3);
      }).pipe(Effect.provide(live));
    }).pipe(Effect.provide(core));
  }).pipe(Effect.scoped),
);

const snoozeWindow = (action: "wake" | "retry" | "pin" | "settle" | "timed") =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const state = initial();
    const { core, live, advance } = yield* harness(yield* dbFile, state);
    yield* Effect.gen(function* () {
      yield* create(chiefId);
      yield* putMode("on");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* Effect.gen(function* () {
        yield* advance(0);
        const id = (yield* saved)!.threadId;
        yield* advance(minute);
        if (action === "settle")
          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("settle-view"),
            threadId: id,
          });
        else
          yield* orchestrator.dispatch({
            type: "thread.snooze",
            commandId: CommandId.make("user-snooze-view"),
            threadId: id,
            snoozedUntil: action === "timed" ? iso(120 * minute) : INDEFINITE_SNOOZE_UNTIL,
          });
        yield* advance(30 * minute);
        const quiet = (yield* saved)!;
        expect(quiet.last?.text).toBe("19:22: nothing changed since 18:52.");
        expect(quiet.sleepAt).toBeNull();
        if (action === "pin" || action === "retry") {
          state.beforeDispatch = (cmd, real) =>
            cmd.type === "thread.snooze"
              ? Effect.gen(function* () {
                  yield* TestClock.adjust(1);
                  yield* real.dispatch(
                    action === "pin"
                      ? {
                          type: "thread.pin",
                          commandId: CommandId.make("pin-view"),
                          threadId: id,
                        }
                      : {
                          type: "thread.metadata.update",
                          commandId: CommandId.make("rename-view"),
                          threadId: id,
                          title: "My list",
                        },
                  );
                })
              : Effect.void;
        }
        state.source = source([question, line(piece.key, "Review desk: merged.", "merged")]);
        yield* advance(29 * minute);
        const awake = (yield* records(id)).thread;
        const command = state.commands.find((cmd) => cmd.type === "thread.snooze");
        if (action === "wake") {
          expect(command).toMatchObject({
            snoozedUntil: iso(60 * minute + 1000),
            snapshotAt: DateTime.makeUnsafe(iso(60 * minute)),
          });
          expect(DateTime.formatIso(awake.snoozedUntil!)).toBe(iso(60 * minute + 1000));
          yield* advance(1000);
          const shell = (yield* orchestrator.getThreadShell(id))!;
          expect(
            threadWokeAt(presentThreadShell(EnvironmentId.make("biruk"), shell), {
              now: iso(60 * minute + 1000),
            }),
          ).toBe(iso(60 * minute + 1000));
          yield* advance(3 * minute);
          expect(DateTime.formatIso((yield* records(id)).thread.snoozedUntil!)).toBe(
            iso(60 * minute + 1000),
          );
          yield* advance(2 * minute);
          const snoozes = state.commands.filter((cmd) => cmd.type === "thread.snooze");
          expect(snoozes[1]).toMatchObject({
            snoozedUntil: INDEFINITE_SNOOZE_UNTIL,
            snapshotAt: DateTime.makeUnsafe(iso(65 * minute)),
          });
          expect(DateTime.formatIso((yield* records(id)).thread.snoozedUntil!)).toBe(
            INDEFINITE_SNOOZE_UNTIL,
          );
        } else if (action === "retry") {
          expect(DateTime.formatIso(awake.snoozedUntil!)).toBe(INDEFINITE_SNOOZE_UNTIL);
          delete state.beforeDispatch;
          yield* advance(minute);
          const [, retried] = state.commands.filter((cmd) => cmd.type === "thread.snooze");
          expect(retried).toMatchObject({
            snoozedUntil: iso(61 * minute + 1000),
            snapshotAt: DateTime.makeUnsafe(iso(61 * minute)),
          });
          expect(retried?.commandId).not.toBe(command?.commandId);
          const woken = (yield* records(id)).thread;
          expect(woken.title).toBe("My list");
          expect(DateTime.formatIso(woken.snoozedUntil!)).toBe(iso(61 * minute + 1000));
          yield* advance(4 * minute);
        } else {
          delete state.beforeDispatch;
          yield* advance(6 * minute);
          const protectedThread = (yield* records(id)).thread;
          expect(
            protectedThread.snoozedUntil ? DateTime.formatIso(protectedThread.snoozedUntil) : null,
          ).toBe(action === "timed" ? iso(120 * minute) : null);
          expect(protectedThread.settledOverride).toBe(action === "settle" ? "settled" : null);
          expect(protectedThread.pinnedAt ?? null).toEqual(
            action === "pin" ? DateTime.makeUnsafe(iso(60 * minute + 1)) : null,
          );
          expect(state.commands.filter((cmd) => cmd.type === "thread.snooze")).toHaveLength(
            action === "pin" ? 1 : 0,
          );
        }
        expect((yield* saved)?.sleepAt).toBeNull();
        expect((yield* records(id)).messages).toHaveLength(3);
      }).pipe(Effect.provide(live));
    }).pipe(Effect.provide(core));
  }).pipe(Effect.scoped);

it.effect("a post with changes wakes the chat with its mark", () => snoozeWindow("wake"));

describe("his own place for the chat is kept", () => {
  it.effect.each(["pin", "settle", "timed"] as const)("when he chose %s", snoozeWindow);
});

it.effect("a snooze refused because the chat changed is tried again", () => snoozeWindow("retry"));

it.effect("a post waits for a running turn and is not lost", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const state = initial();
    const { core, live, advance } = yield* harness(yield* dbFile, state);
    yield* Effect.gen(function* () {
      yield* create(chiefId);
      yield* putMode("on");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* Effect.gen(function* () {
        yield* advance(0);
        const first = (yield* saved)!;
        const id = first.threadId;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("person-writes-in-live-view"),
          threadId: id,
          messageId: MessageId.make("message-person-writes-in-live-view"),
          text: "Check once more",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const [run] = (yield* records(id)).runs;
        state.source = source([question, line(piece.key, "Review desk: building.", "building")]);
        yield* advance(30 * minute);
        const refused = (yield* saved)!;
        expect(refused.last).toEqual(first.last);
        expect(refused.pending?.at).toBe(iso(30 * minute));
        expect((yield* records(id)).messages.map((msg) => msg.role)).toEqual(["assistant", "user"]);
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            {
              id: EventId.make("list-view-finished-user-run"),
              type: "run.updated",
              threadId: id,
              runId: run!.id,
              providerInstanceId: run!.providerInstanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...run!, status: "completed" },
            },
          ],
        });
        const merged = source([question, line(piece.key, "Review desk: merged.", "merged")]);
        state.source = merged;
        yield* advance(minute);
        const { messages, runs } = yield* records(id);
        expect(runs.map(({ id }) => id)).toEqual([run!.id]);
        expect(messages.map((msg) => msg.text)).toEqual([
          source([piece, question]).list.text + "\n\n" + closing,
          "Check once more",
          "19:23. Changed since 18:52:\n- Changed: Review desk: merged.\n\n" +
            merged.list.text +
            "\n\n" +
            closing,
        ]);
        const attempts = state.commands.filter(
          (cmd) => cmd.type === "thread.external-history.append",
        );
        expect(attempts).toHaveLength(3);
        expect(new Set(attempts.map((cmd) => cmd.commandId)).size).toBe(3);
        expect(attempts[2]?.entries[0]?.uuid).not.toBe(attempts[1]?.entries[0]?.uuid);
        expect((yield* saved)?.last?.at).toBe(iso(31 * minute));
        expect((yield* saved)?.pending).toBeNull();
      }).pipe(Effect.provide(live));
    }).pipe(Effect.provide(core));
  }).pipe(Effect.scoped),
);

it.effect("a deleted chat is not made again while the list stays on", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const state = initial();
    const { core, live, advance } = yield* harness(yield* dbFile, state);
    yield* Effect.gen(function* () {
      yield* create(chiefId);
      yield* putMode("off");
      state.source = null;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* Effect.gen(function* () {
        yield* advance(minute);
        expect(yield* saved).toBeNull();
        expect(state.commands).toEqual([]);
        yield* putMode("on", iso(minute), iso(minute));
        yield* advance(minute);
        expect(yield* saved).toBeNull();
        expect(state.commands).toEqual([]);
        state.source = source([question]);
        yield* advance(minute);
        const first = (yield* saved)!;
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete-view"),
          threadId: first.threadId,
        });
        yield* advance(30 * minute);
        expect(yield* saved).toEqual(first);
        expect(state.commands.map((cmd) => cmd.type)).toEqual([
          "thread.create",
          "thread.external-history.append",
        ]);
        yield* putMode("off", iso(33 * minute), iso(minute));
        state.source = null;
        yield* advance(minute);
        expect(yield* saved).toEqual(first);
        yield* putMode("trial", iso(34 * minute), iso(34 * minute));
        state.expectedThread = undefined;
        state.source = source([piece, question]);
        yield* advance(minute);
        const replacement = (yield* saved)!;
        expect(replacement.threadId).not.toBe(first.threadId);
        expect(replacement.last?.at).toBe(iso(35 * minute));
        expect((yield* records(replacement.threadId)).messages.map((msg) => msg.text)).toEqual([
          source([piece, question]).list.text + "\n\n" + closing,
        ]);
      }).pipe(Effect.provide(live));
    }).pipe(Effect.provide(core));
  }).pipe(Effect.scoped),
);
