import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { Note } from "@t3tools/contracts/note";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { PullRequestOperationError, type PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as NotesDriver from "@t3tools/issue-tracker-notes/server/driver";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { pullRequestServiceTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { automaticSettlementCommandId } from "../orchestration-v2/ThreadSettlementService.ts";
import type { PullRequestMergeEvent } from "../pullRequest/PullRequestService.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as NoteCompletion from "./NoteCompletion.ts";

const BEFORE = "2026-11-30T11:00:00.000Z";
const PICKED_UP = "2026-11-30T12:00:00.000Z";
const LATER = "2026-11-30T13:00:00.000Z";
const SECRET = "Widgets for the Acme launch";

const work = ThreadId.make("widget-work");
const projectId = ProjectId.make("acme-widgets");
const byHand = CommandId.make("8bdfb785-97f5-4a88-a014-5164db712f6e");
const automatic = automaticSettlementCommandId(work, "uuid");
const threadAddress = "t3-thread://v2/this-server/widget-work";
const pullUrl = (number: number) => `https://github.com/acme/widgets/pull/${number}`;

const pull = (
  number: number,
  state: "open" | "merged" | "closed" | "never synced",
  extra: Partial<ThreadPullRequestLink> & { readonly mergedAt?: string } = {},
): ThreadPullRequestLink => {
  const { mergedAt = LATER, ...link } = extra;
  return {
    host: "github.com",
    repository: "acme/widgets",
    number,
    url: pullUrl(number),
    source: "agent",
    linkedAt: PICKED_UP,
    stack: null,
    snapshot:
      state === "never synced"
        ? null
        : {
            state,
            title: "Fix the widget",
            headBranch: "fix-widget",
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: LATER,
            ...(state === "merged" ? { mergedAt } : {}),
          },
    ...link,
  };
};

const thread = (
  id: ThreadId,
  fields: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => {
  const providerInstanceId = ProviderInstanceId.make("codex");
  const at = DateTime.makeUnsafe(PICKED_UP);
  return {
    id,
    createdBy: "user",
    creationSource: "web",
    projectId,
    title: "Widget work",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...fields,
  };
};
const settled = { settledOverride: "settled", settledAt: DateTime.makeUnsafe(LATER) } as const;

const merge = (
  number: number,
  extra: Partial<PullRequestMergeEvent> = {},
): PullRequestMergeEvent => ({
  projectId,
  repository: "acme/widgets",
  number,
  mergedAt: LATER,
  ...extra,
});

const MARKER = "marker";
/** After any time a test moves its clock to, so that a marker always counts as finished since. */
const MARKER_DONE = "2026-12-31T12:00:00.000Z";

const setup = Effect.fn("setup")(function* (
  options: {
    /** What the git host says now of pull requests whose stored copy is not final. */
    readonly host?: Readonly<Record<number, "open" | "merged" | "closed">>;
    readonly unreadableThread?: ThreadId;
    readonly failingUpdate?: string;
    readonly activation?: Effect.Effect<void>;
  } = {},
) {
  yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(PICKED_UP)));
  const clock = yield* Clock.Clock;
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "note-completion-" });
  const now = () => DateTime.toDateUtc(DateTime.makeUnsafe(clock.currentTimeMillisUnsafe()));
  const tracker = yield* NotesDriver.make({ directory: Effect.succeed(directory), now }).pipe(
    // A note's `updated` follows the file's own time, which has to be the test clock's.
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      writeFileString: (file, text) =>
        fs
          .writeFileString(file, text)
          .pipe(Effect.andThen(Effect.suspend(() => fs.utimes(file, now(), now())))),
    }),
  );
  const threads = new Map<string, OrchestrationV2AppThread>();
  const stored: OrchestrationV2StoredEvent[] = [];
  const events = yield* PubSub.unbounded<OrchestrationV2StoredEvent>({ replay: 1_000 });
  const merges = yield* PubSub.unbounded<PullRequestMergeEvent>();
  const closing = new Map<string, Deferred.Deferred<void>>();
  const warnings: string[] = [];

  const notes: NotesDriver.NotesStore = {
    ...tracker.notes,
    // The marker goes last, so that once it is closed the others have been looked at.
    list: tracker.notes.list.pipe(
      Effect.map((all) =>
        all.toSorted((a, b) => Number(a.said === MARKER) - Number(b.said === MARKER)),
      ),
    ),
    update: (key, change) =>
      tracker.notes
        .update(key, (note) => {
          if (note.said === options.failingUpdate) throw new Error("The disk is full.");
          return change(note);
        })
        .pipe(
          Effect.tap((note) => {
            const waiting = note.status === "closed" ? closing.get(key) : undefined;
            return waiting === undefined ? Effect.void : Deferred.succeed(waiting, undefined);
          }),
        ),
  };

  const latestSequence: EventSink.EventSinkV2["Service"]["latestSequence"] = () =>
    Effect.succeed(stored.length);
  const stream: EventSink.EventSinkV2["Service"]["stream"] = (input) => {
    const { threadId, eventType, afterSequence = 0, throughSequence } = input ?? {};
    return (
      throughSequence === undefined
        ? Stream.fromPubSub(events)
        : Stream.fromIterable(stored.filter(({ sequence }) => sequence <= throughSequence))
    ).pipe(
      Stream.filter(
        ({ sequence, event }) =>
          sequence > afterSequence &&
          (threadId === undefined || event.threadId === threadId) &&
          (eventType === undefined || event.type === eventType),
      ),
    );
  };
  const findThread: ProjectionStore.ProjectionStoreV2["Service"]["findThread"] = (threadId) =>
    threadId === options.unreadableThread
      ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }))
      : Effect.sync(() => threads.get(threadId) ?? null);

  const deps = Layer.mergeAll(
    Layer.succeed(
      IssueTrackerRegistry.IssueTrackerRegistry,
      IssueTrackerRegistry.fromTrackers([tracker], notes),
    ),
    Layer.succeed(EventSink.EventSinkV2, {
      latestSequence,
      stream,
    } as EventSink.EventSinkV2["Service"]),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      findThread,
    } as ProjectionStore.ProjectionStoreV2["Service"]),
    pullRequestServiceTestLayer({
      subscribeMerges: PubSub.subscribe(merges).pipe(Effect.map(Stream.fromSubscription)),
      summary: ({ projectId: project, host, repository, number }) => {
        const state = options.host?.[number];
        return state === undefined ||
          project !== projectId ||
          host !== "github.com" ||
          repository !== "acme/widgets"
          ? Effect.fail(
              new PullRequestOperationError({ operation: "summary", detail: "The host is down." }),
            )
          : Effect.succeed({
              state,
              mergedAt: state === "merged" ? LATER : null,
            } as PullRequestSummary);
      },
    }),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("this-server")),
    } as ServerEnvironment.ServerEnvironment["Service"]),
    Layer.succeed(ServerActivation, options.activation),
    Logger.layer(
      [
        Logger.make<unknown, void>(({ message, logLevel }) => {
          if (logLevel === "Warn") warnings.push(JSON.stringify(message));
        }),
      ],
      { mergeWithExisting: false },
    ),
  );

  const add = (said: string, source: ThreadId | null = null) =>
    tracker.notes.add({
      said,
      source:
        source === null
          ? null
          : {
              threadId: source,
              messageId: null,
              threadTitle: "Widget work",
              at: PICKED_UP,
              by: "user",
            },
      repository: null,
      filling: false,
      flag: false,
      attachments: [],
    });
  const pick = Effect.fnUntraced(function* (said: string, threadId: ThreadId) {
    const { key } = yield* add(said);
    return yield* tracker.notes.update(key, () => ({ status: "picked-up", picked: { threadId } }));
  });
  const store = (
    type: "thread.settled" | "thread.pull-request-synced",
    payload: OrchestrationV2AppThread,
    commandId: CommandId = byHand,
    occurredAt = LATER,
  ) => {
    threads.set(payload.id, payload);
    const sequence = stored.length + 1;
    const entry: OrchestrationV2StoredEvent = {
      commandId,
      sequence,
      event: {
        type,
        id: EventId.make(`event:${sequence}`),
        threadId: payload.id,
        occurredAt: DateTime.makeUnsafe(occurredAt),
        payload,
      },
    };
    stored.push(entry);
    return PubSub.publish(events, entry);
  };

  const marker = Effect.fnUntraced(function* (name: string, number: number) {
    const id = ThreadId.make(name);
    const work = thread(id, {
      ...settled,
      pullRequests: [pull(number, "merged", { mergedAt: MARKER_DONE })],
    });
    threads.set(id, work);
    const note = yield* pick(MARKER, id);
    const closed = yield* Deferred.make<void>();
    closing.set(note.key, closed);
    return { work, closed: Deferred.await(closed) };
  });

  return {
    notes: tracker.notes,
    add,
    pick,
    threads,
    store,
    warnings,
    /** Starts the worker and waits until it has looked through every note. */
    start: Effect.gen(function* () {
      const swept = yield* marker("marker-sweep", 900);
      const service = yield* NoteCompletion.make;
      yield* service.start();
      yield* swept.closed;
    }).pipe(Effect.provide(deps)),
    startParked: NoteCompletion.make.pipe(
      Effect.flatMap((service) => service.start()),
      Effect.provide(deps),
    ),
    marker,
    /** Publishes merges and waits until they are handled. */
    report: Effect.fnUntraced(function* (...reported: ReadonlyArray<PullRequestMergeEvent>) {
      const last = yield* marker("marker-merge", 901);
      yield* PubSub.publishAll(merges, [...reported, merge(901, { mergedAt: MARKER_DONE })]);
      yield* last.closed;
    }),
    /** Waits until every event stored so far is handled. */
    settle: Effect.gen(function* () {
      const bySettle = yield* marker("marker-settle", 902);
      const bySync = yield* marker("marker-sync", 903);
      const settledMarker = { ...bySettle.work, pullRequests: [] };
      yield* store("thread.settled", settledMarker, byHand, MARKER_DONE);
      yield* store("thread.pull-request-synced", { ...bySync.work, settledOverride: null });
      yield* Effect.all([bySettle.closed, bySync.closed]);
    }),
  };
});

const outcome = ({ status, built, picked }: Note) => ({ status, built, picked });
const stillPickedUp = { status: "picked-up", built: null, picked: { threadId: work } };
const closedWith = (built: Note["built"]) => ({
  status: "closed",
  built,
  picked: { threadId: work },
});
const events = (note: Note) => note.history.map(({ event }) => event);

it.layer(NodeServices.layer)("NoteCompletion", (it) => {
  describe("when a pull request merges", () => {
    it.effect.each([
      {
        name: "closes with the only pull request",
        links: [pull(95, "open")],
        expected: closedWith({ url: pullUrl(95), label: "#95" }),
      },
      {
        name: "closes when another one was closed without merging",
        links: [pull(95, "open"), pull(96, "closed")],
        expected: closedWith({ url: pullUrl(95), label: "#95" }),
      },
      {
        name: "closes when another one merged since it was last synced",
        links: [pull(95, "open"), pull(96, "open")],
        host: { 96: "merged" },
        expected: closedWith({ url: pullUrl(95), label: "#95" }),
      },
      {
        name: "closes when the open one was removed from the thread",
        links: [pull(95, "open"), pull(96, "open", { source: "stack-dismissed" })],
        expected: closedWith({ url: pullUrl(95), label: "#95" }),
      },
      {
        name: "closes whatever the repository's letter case",
        links: [pull(95, "open", { repository: "Acme/Widgets" })],
        expected: closedWith({ url: pullUrl(95), label: "#95" }),
      },
      {
        name: "waits for another open one",
        links: [pull(95, "open"), pull(96, "open")],
        host: { 96: "open" },
        expected: stillPickedUp,
      },
      {
        name: "waits for one that was never read, while the host cannot say",
        links: [pull(95, "open"), pull(96, "never synced")],
        expected: stillPickedUp,
      },
      {
        name: "ignores the same number in another repository",
        links: [pull(95, "open", { repository: "acme/gadgets" })],
        expected: stillPickedUp,
      },
      {
        name: "ignores the same number on another host",
        links: [pull(95, "open")],
        reported: { host: "github.acme.dev" },
        expected: stillPickedUp,
      },
    ] as const)("$name", (row) =>
      Effect.gen(function* () {
        const app = yield* setup({ host: { 95: "open", ...("host" in row ? row.host : {}) } });
        app.threads.set(work, thread(work, { pullRequests: row.links }));
        const { key } = yield* app.pick("Fix the widget", work);
        yield* app.start;
        yield* app.report(merge(95, "reported" in row ? row.reported : {}));
        expect(outcome(yield* app.notes.get(key))).toEqual(row.expected);
      }),
    );

    it.effect("closes on a merge made outside this app, once the thread is synced", () =>
      Effect.gen(function* () {
        const app = yield* setup({ host: { 95: "open" } });
        app.threads.set(work, thread(work, { pullRequests: [pull(95, "open")] }));
        const { key } = yield* app.pick("Fix the widget", work);
        yield* app.start;
        yield* app.store(
          "thread.pull-request-synced",
          thread(work, { pullRequests: [pull(95, "open")] }),
        );
        yield* app.settle;
        expect(outcome(yield* app.notes.get(key))).toEqual(stillPickedUp);

        yield* app.store(
          "thread.pull-request-synced",
          thread(work, { pullRequests: [pull(95, "merged")] }),
        );
        yield* app.settle;
        expect(outcome(yield* app.notes.get(key))).toEqual(
          closedWith({ url: pullUrl(95), label: "#95" }),
        );
      }),
    );
  });

  describe("whose closing may start a repeat by itself", () => {
    it.effect.each([
      { name: "a merge for an agent with full access", runtimeMode: "full-access", trusted: true },
      {
        name: "a merge for an agent below it",
        runtimeMode: "approval-required",
        trusted: undefined,
      },
    ] as const)("$name: $trusted", ({ runtimeMode, trusted }) =>
      Effect.gen(function* () {
        const app = yield* setup({ host: { 95: "open" } });
        app.threads.set(work, thread(work, { runtimeMode, pullRequests: [pull(95, "open")] }));
        const { key } = yield* app.pick("Fix the widget", work);
        yield* app.start;
        yield* app.report(merge(95));
        const note = yield* app.notes.get(key);
        expect(note.status).toBe("closed");
        expect(note.trustedClose).toBe(trusted);
      }),
    );

    it.effect.each([
      { by: "the user", commandId: "by-hand", runtimeMode: "approval-required", trusted: true },
      {
        by: "an agent with full access",
        commandId: "mcp:1",
        runtimeMode: "full-access",
        trusted: true,
      },
      {
        by: "an agent below it",
        commandId: "mcp:1",
        runtimeMode: "approval-required",
        trusted: undefined,
      },
      {
        by: "an agent below it, on itself",
        commandId: "server:settle-after-run:run-1:4",
        runtimeMode: "approval-required",
        trusted: undefined,
      },
    ] as const)("settled by $by: $trusted", ({ commandId, runtimeMode, trusted }) =>
      Effect.gen(function* () {
        const app = yield* setup();
        app.threads.set(work, thread(work, { runtimeMode }));
        const { key } = yield* app.pick("Fix the widget", work);
        yield* app.start;
        yield* app.store(
          "thread.settled",
          thread(work, { ...settled, runtimeMode }),
          CommandId.make(commandId),
        );
        yield* app.settle;
        const note = yield* app.notes.get(key);
        expect(note.status).toBe("closed");
        expect(note.trustedClose).toBe(trusted);
      }),
    );
  });

  describe("when a thread is settled", () => {
    it.effect("closes the note it works on, with a link to the thread", () =>
      Effect.gen(function* () {
        const app = yield* setup();
        app.threads.set(work, thread(work));
        const { key } = yield* app.pick("Fix the widget", work);
        yield* app.start;
        yield* app.store("thread.settled", thread(work, settled));
        yield* app.settle;
        const note = yield* app.notes.get(key);
        expect(outcome(note)).toEqual(closedWith({ url: threadAddress, label: "Widget work" }));
        expect(events(note)).toEqual(["opened", "picked-up", "closed"]);
      }),
    );

    it.effect.each([
      { name: "it settled by itself", commandId: automatic, now: settled },
      { name: "the settling was undone at once", commandId: byHand, now: {} },
    ])("leaves the note Picked up when $name", ({ commandId, now }) =>
      Effect.gen(function* () {
        const app = yield* setup();
        app.threads.set(work, thread(work));
        const { key } = yield* app.pick("Fix the widget", work);
        yield* app.start;
        yield* app.store("thread.settled", thread(work, settled), commandId);
        app.threads.set(work, thread(work, now));
        yield* app.settle;
        expect(outcome(yield* app.notes.get(key))).toEqual(stillPickedUp);
      }),
    );

    it.effect("leaves the notes that only came from the thread", () =>
      Effect.gen(function* () {
        const app = yield* setup();
        const elsewhere = ThreadId.make("gadget-work");
        app.threads.set(work, thread(work, { pullRequests: [pull(95, "open")] }));
        app.threads.set(elsewhere, thread(elsewhere));
        const open = yield* app.add("Said in the widget thread", work);
        const { key } = yield* app.add("Also said there", work);
        const picked = yield* app.notes.update(key, () => ({
          status: "picked-up",
          picked: { threadId: elsewhere },
        }));
        yield* app.start;
        yield* app.report(merge(95));
        yield* app.store(
          "thread.settled",
          thread(work, { ...settled, pullRequests: [pull(95, "merged")] }),
        );
        yield* app.settle;
        expect(yield* app.notes.get(open.key)).toEqual(open);
        expect(yield* app.notes.get(key)).toEqual(picked);
      }),
    );

    it.effect("closes the other notes when one fails, and logs no words of it", () =>
      Effect.gen(function* () {
        const app = yield* setup({ failingUpdate: SECRET });
        app.threads.set(work, thread(work));
        const failing = yield* app.pick(SECRET, work);
        const other = yield* app.pick("Fix the widget", work);
        yield* app.start;
        yield* app.store("thread.settled", thread(work, settled));
        yield* app.settle;
        expect(yield* app.notes.get(failing.key)).toEqual(failing);
        expect((yield* app.notes.get(other.key)).status).toBe("closed");
        const logs = app.warnings.join("\n");
        expect(logs).toContain(failing.key);
        expect(logs).not.toContain(SECRET);
      }),
    );
  });

  describe("when the server starts", () => {
    const reopened = { status: "open", built: null, picked: null };

    it.effect.each([
      {
        name: "closes a note whose pull request merged while it was off",
        now: thread(work, { pullRequests: [pull(95, "open")] }),
        expected: closedWith({ url: pullUrl(95), label: "#95" }),
      },
      {
        name: "names the pull request that merged last",
        now: thread(work, {
          pullRequests: [
            pull(95, "open"),
            pull(97, "merged", { mergedAt: "2026-11-30T14:00:00.000Z" }),
            pull(98, "merged", { mergedAt: "2026-11-30T12:30:00.000Z" }),
          ],
        }),
        expected: closedWith({ url: pullUrl(97), label: "#97" }),
      },
      {
        name: "keeps a note whose pull request is still open",
        now: thread(work, { pullRequests: [pull(95, "open"), pull(96, "open")] }),
        expected: stillPickedUp,
      },
      {
        name: "keeps a note whose pull request was closed without merging",
        now: thread(work, { pullRequests: [pull(95, "closed")] }),
        expected: stillPickedUp,
      },
      {
        name: "does not count a merge from before the thread took the note",
        now: thread(work, { pullRequests: [pull(97, "merged", { mergedAt: BEFORE })] }),
        expected: stillPickedUp,
      },
      {
        name: "closes a note whose thread was settled by hand",
        now: thread(work, settled),
        settledBy: byHand,
        expected: closedWith({ url: threadAddress, label: "Widget work" }),
      },
      {
        name: "keeps a note whose thread settled by itself",
        now: thread(work, settled),
        settledBy: automatic,
        expected: stillPickedUp,
      },
      {
        name: "keeps a note whose thread was settled before it took the note",
        now: thread(work, settled),
        settledBy: byHand,
        settledAt: BEFORE,
        expected: stillPickedUp,
      },
      { name: "reopens a note whose thread does not exist", now: null, expected: reopened },
      {
        name: "reopens a note whose thread was deleted",
        now: thread(work, { deletedAt: DateTime.makeUnsafe(LATER) }),
        expected: reopened,
      },
    ])("$name, and changes nothing the second time", (row) =>
      Effect.gen(function* () {
        const app = yield* setup({ host: { 95: "merged", 96: "open" } });
        const { key } = yield* app.pick("Fix the widget", work);
        if (row.now !== null) app.threads.set(work, row.now);
        if (row.now !== null && row.settledBy !== undefined) {
          yield* app.store("thread.settled", row.now, row.settledBy, row.settledAt);
        }
        yield* TestClock.adjust("1 hour");
        yield* app.start;
        const once = yield* app.notes.get(key);
        expect(outcome(once)).toEqual(row.expected);

        yield* TestClock.adjust("1 hour");
        yield* app.start;
        expect(yield* app.notes.get(key)).toEqual(once);
      }),
    );

    it.effect("leaves work that started by itself for its own restart", () =>
      Effect.gen(function* () {
        const app = yield* setup();
        const { key } = yield* app.add("Fix the widget");
        yield* app.notes.update(key, () => ({ status: "closed" }));
        const claimed = yield* app.notes.update(key, () => ({
          status: "picked-up",
          cause: "broke-again",
          brokeAgain: { key: "the-report", at: PICKED_UP },
          picked: { threadId: work },
        }));
        yield* TestClock.adjust("1 hour");
        yield* app.start;
        expect(yield* app.notes.get(key)).toEqual(claimed);
      }),
    );

    it.effect("leaves a note that older apps moved to In progress, which names no thread", () =>
      Effect.gen(function* () {
        const app = yield* setup();
        const { key } = yield* app.add("Fix the widget");
        const moved = yield* app.notes.update(key, () => ({ status: "picked-up" }));
        yield* TestClock.adjust("1 hour");
        yield* app.start;
        expect(yield* app.notes.get(key)).toEqual(moved);
      }),
    );

    it.effect("leaves a note whose thread cannot be read, and still does the others", () =>
      Effect.gen(function* () {
        const unreadable = ThreadId.make("unreadable");
        const app = yield* setup({ unreadableThread: unreadable });
        const kept = yield* app.pick("Fix the gadget", unreadable);
        const { key } = yield* app.pick("Fix the widget", work);
        yield* TestClock.adjust("1 hour");
        yield* app.start;
        expect(yield* app.notes.get(kept.key)).toEqual(kept);
        expect((yield* app.notes.get(key)).status).toBe("open");
      }),
    );

    it.effect("does not reopen a note picked up since, whose thread is still to be stored", () =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const app = yield* setup({ activation: Deferred.await(ready) });
        const crashed = yield* app.pick("Fix the gadget", ThreadId.make("never-stored"));
        yield* TestClock.adjust("1 hour");
        yield* app.startParked;
        const starting = yield* app.pick("Fix the widget", work);
        const swept = yield* app.marker("marker-late", 904);
        yield* Deferred.succeed(ready, undefined);
        yield* swept.closed;
        expect(yield* app.notes.get(starting.key)).toEqual(starting);
        expect((yield* app.notes.get(crashed.key)).status).toBe("open");
      }),
    );
  });
});
