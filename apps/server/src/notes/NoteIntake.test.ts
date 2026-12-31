import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import { type Note, NoteError } from "@t3tools/contracts/note";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as NotesDriver from "@t3tools/issue-tracker-notes/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type {
  NoteWriteUpGenerationInput,
  NoteWriteUpGenerationResult,
} from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as NoteIntake from "./NoteIntake.ts";

const projectId = ProjectId.make("project:notes");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4-mini",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("a note must never open a provider session"),
} as ProviderAdapter.ProviderAdapter["Service"];

const codexProvider = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-07-27T00:00:00.000Z",
  availability: "available",
  models: [],
  slashCommands: [],
  skills: [],
} satisfies ServerProvider;

const layerDatabase = SqlitePersistence.layerMemory;
const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
  { name: "note-intake" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: layerDatabase, runEffectWorker: false },
);
const recapModelSelection = { ...modelSelection, model: "gpt-5.4" };
const layerSettings = ServerSettings.layerTest({
  textGenerationModelSelection: modelSelection,
  threadRecapModelSelection: recapModelSelection,
});
const layerServer = Layer.mergeAll(
  layerOrchestrator,
  ThreadManagement.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(layerSettings),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  ),
  ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
  layerSettings,
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-note-intake-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
  Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
      ProviderRegistry.ProviderRegistry.of({
        ...empty,
        getProviders: Effect.succeed([codexProvider]),
      }),
    ),
  ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: (cwd) =>
      cwd === "/work/acme"
        ? Effect.succeed({
            canonicalKey: "github.com/acme/widgets",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:acme/widgets.git",
            },
            displayName: "acme/widgets",
          })
        : Effect.die(`asked for the repository of ${cwd}`),
  }),
  NodeServices.layer,
);

const problem: NoteWriteUpGenerationResult = {
  title: "Sidebar flickers when switching threads",
  kind: "problem",
  gist: "The list goes blank for a moment.",
  want: "The list stays still.",
  where: "RuCode, the left sidebar",
  done: ["Switch ten threads and nothing blinks.", "The list keeps its place."],
  ask: null,
  blocks: null,
  repository: null,
  repeatOf: null,
};
const {
  title: _title,
  ask: _ask,
  blocks: _blocks,
  repository: _repository,
  repeatOf: _repeatOf,
  ...problemLines
} = problem;

type Answer = (
  input: NoteWriteUpGenerationInput,
) => Effect.Effect<NoteWriteUpGenerationResult, TextGenerationError>;

/** A notes folder and a model that both outlive a restart of the service. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.join(
    yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-note-intake-notes-" })),
    "notes",
  );
  // Ahead of every real file time, which a note otherwise counts as its latest change.
  const time = { at: "2040-01-01T00:00:00.000Z" };
  const { notes } = yield* NotesDriver.make({
    directory: Effect.succeed(folder),
    now: () => DateTime.toDateUtc(DateTime.makeUnsafe(time.at)),
  });
  const written = yield* Queue.unbounded<Note>();
  const hooks: { beforeJoin?: (key: string) => Effect.Effect<unknown, NoteError> } = {};
  const observed: NotesDriver.NotesStore = {
    ...notes,
    update: (key, change) =>
      notes.update(key, change).pipe(Effect.tap((note) => Queue.offer(written, note))),
    join: (...args) =>
      Effect.suspend(() => hooks.beforeJoin?.(args[0]) ?? Effect.void).pipe(
        Effect.andThen(notes.join(...args)),
      ),
  };
  const calls: Array<NoteWriteUpGenerationInput> = [];
  const model: { answer: Answer | null } = { answer: () => Effect.succeed(problem) };
  const logs: Array<unknown> = [];

  const layerIntake = () =>
    NoteIntake.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers([], observed),
          ),
          Layer.sync(TextGeneration.TextGeneration, () => {
            const { generateNoteWriteUp: _unused, ...others } = TextGenerationOperations.fromRunner(
              "Test",
              ({ operation }) => Effect.die(`a note asked for ${operation}`),
            );
            const { answer } = model;
            if (answer === null) return others;
            return {
              ...others,
              generateNoteWriteUp: (input) => {
                calls.push(input);
                return Effect.suspend(() => (model.answer ?? answer)(input));
              },
            };
          }),
        ),
      ),
      Layer.fresh,
    );

  /** Starts the service and returns it with the call that stops the server it runs in. */
  const startServer = Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.buildWithScope(layerIntake(), scope);
    const intake = Context.get(context, NoteIntake.NoteIntake);
    yield* intake.start().pipe(Scope.provide(scope));
    return { ...intake, stop: Scope.close(scope, Exit.void) };
  });

  /** The note as it stands once its filling state has ended. */
  const filled = (key: string) =>
    Stream.fromQueue(written).pipe(
      Stream.filter((note) => note.key === key && !note.filling),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );

  /** A note from before, as if an earlier server had saved it. */
  const stored = (said: string, at: string, patch: NotesDriver.NotePatch = {}, filling = false) =>
    Effect.gen(function* () {
      const before = time.at;
      time.at = at;
      const note = yield* notes.add({
        said,
        flag: false,
        source: null,
        repository: null,
        attachments: [],
        filling,
      });
      const patched = yield* notes.update(note.key, () => patch);
      time.at = before;
      return patched;
    });

  const file = (key: string) => fs.readFileString(path.join(folder, `${key}.md`));
  return {
    fs,
    path,
    folder,
    notes,
    hooks,
    time,
    calls,
    model,
    logs,
    startServer,
    filled,
    stored,
    file,
    logger: Logger.layer([
      Logger.make<unknown, void>(({ message, logLevel }) => {
        logs.push([logLevel, message]);
      }),
    ]),
  };
});

const seedProject = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const at = "2026-06-20T00:00:00.000Z";
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make("project:notes:created"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Acme",
      workspaceRoot: "/work/acme",
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
});

const messageId = (index: number) => MessageId.make(`message:${index}`);

const seedThread = Effect.fnUntraced(function* (
  name: string,
  messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "role" | "text"> & { readonly by?: "agent" }
  >,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const eventSink = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make(name);
  yield* threads.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`${name}:create`),
    threadId,
    projectId,
    title: "Fix the sidebar",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const now = yield* DateTime.now;
  yield* eventSink.write({
    events: messages.map(({ role, text, by }, index) => {
      const at = DateTime.add(now, { seconds: index });
      return {
        id: EventId.make(`${name}:message:${index}`),
        type: "message.updated" as const,
        threadId,
        occurredAt: at,
        payload: {
          id: messageId(index),
          threadId,
          runId: null,
          nodeId: null,
          role,
          text,
          attachments: [],
          streaming: false,
          createdBy: by ?? "user",
          creationSource: "web",
          createdAt: at,
          updatedAt: at,
        } satisfies OrchestrationV2ConversationMessage,
      };
    }),
  });
  return threadId;
});

describe("NoteIntake", () => {
  it.effect("saves his words first, then stores the write-up beside them", () =>
    Effect.gen(function* () {
      const { model, calls, notes, startServer, filled, file, fs } = yield* setup;
      yield* seedProject;
      const threadId = yield* seedThread("thread:sidebar", [
        { role: "user", text: "Why is the list slow?" },
        { role: "assistant", text: "It loads every row." },
        { role: "user", text: "It also flickers." },
      ]);
      const intake = yield* startServer;
      const said =
        "also the sidebar flickers whenever I switch between threads, that is distracting to me\n  second line  ";
      const onDisk = yield* Deferred.make<string>();
      const release = yield* Deferred.make<void>();
      model.answer = ({ cwd }) =>
        Effect.gen(function* () {
          assert.isTrue(yield* fs.exists(cwd));
          const [only] = yield* notes.list;
          yield* Deferred.succeed(onDisk, yield* file(only!.key));
          yield* Deferred.await(release);
          return {
            ...problem,
            gist: "g".repeat(700),
            want: "Keep the list still. ".repeat(40),
            where: "word ".repeat(150),
            ask: {
              question: "Does it happen on your phone too?",
              line: "where" as const,
              answers: [
                { label: "Yes", sentence: "RuCode, on the phone and the desktop" },
                { label: "No", sentence: "RuCode, on the desktop only" },
              ],
            },
            blocks: "the release",
          };
        }).pipe(Effect.orDie);

      const added = yield* intake.add({
        said,
        flag: false,
        by: "user",
        threadId,
        messageId: messageId(1),
      });

      const source = {
        threadId,
        messageId: messageId(1),
        threadTitle: "Fix the sidebar",
        at: "1970-01-01T00:00:00.000Z",
        by: "user",
      } as const;
      assert.deepInclude(added, {
        said,
        body: said,
        title: "also the sidebar flickers whenever I switch between threads, that is…",
        status: "open",
        filling: true,
        writeUp: null,
        source,
        repository: "acme/widgets",
      });
      const text = yield* Deferred.await(onDisk);
      assert.isTrue(text.endsWith(said));
      assert.include(text, "filling: true");
      yield* Deferred.succeed(release, undefined);

      const done = yield* filled(added.key);
      assert.deepStrictEqual(done, {
        ...added,
        title: "Sidebar flickers when switching threads",
        filling: false,
        writeUp: {
          ...problemLines,
          gist: "g".repeat(600),
          want: "Keep the list still. ".repeat(28).trimEnd(),
          where: "word ".repeat(120).trimEnd(),
        },
        ask: {
          question: "Does it happen on your phone too?",
          line: "where",
          answers: [
            { label: "Yes", text: "RuCode, on the phone and the desktop" },
            { label: "No", text: "RuCode, on the desktop only" },
          ],
        },
        blocks: "the release",
      });
      assert.deepStrictEqual(yield* notes.get(added.key), done);
      assert.strictEqual(calls.length, 1);
      const { cwd: _cwd, today, ...input } = calls[0]!;
      assert.match(today, /^\d{4}-\d{2}-\d{2}$/u);
      assert.deepStrictEqual(input, {
        said,
        flag: false,
        threadTitle: "Fix the sidebar",
        threadContext:
          "USER:\nWhy is the list slow?\n\nASSISTANT (THE NOTE WAS SAVED HERE):\nIt loads every row.\n\nUSER:\nIt also flickers.",
        repository: "acme/widgets",
        repositories: [],
        candidates: [],
        modelSelection: recapModelSelection,
      });
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect.each([
    { name: "until the words change", byHand: false, kept: null },
    { name: "and keeps it once he confirms it", byHand: true, kept: "acme/widgets" },
  ])("files a note under the repository its words name, $name", ({ byHand, kept }) =>
    Effect.gen(function* () {
      const { startServer, stored, filled, model, calls, notes } = yield* setup;
      yield* seedProject;
      // Written up already, or the backlog could retitle it before the new note reads it.
      yield* stored("Export is slow", "2026-06-20T00:00:00.000Z", {
        repository: "acme/widgets",
        writeUp: problemLines,
      });
      model.answer = () =>
        Effect.succeed({
          ...problem,
          repository: { name: "acme/widgets", quote: "the widgets page" },
        });
      const { add, edit } = yield* startServer;

      const added = yield* add({ said: "the  Widgets page jumps", flag: false, by: "user" });
      assert.strictEqual(added.repository, null);
      const done = yield* filled(added.key);
      assert.deepStrictEqual(calls.at(-1)!.repositories, [
        { name: "acme/widgets", about: ["Export is slow"] },
      ]);
      assert.deepInclude(done, {
        repository: "acme/widgets",
        filledRepository: { name: "acme/widgets", quote: "the widgets page" },
      });

      if (byHand) yield* notes.update(added.key, () => ({ repositoryChosen: true }));
      model.answer = () => Effect.succeed(problem);
      const reworded = yield* edit({ key: added.key, said: "the footer jumps" });
      assert.strictEqual(reworded.repository, kept);
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect.each([
    {
      name: "quotes words the note lacks",
      quote: "the widgets page",
      byHand: null,
      expected: null,
    },
    {
      name: "meets a repository set while it ran",
      quote: "the footer",
      byHand: { repository: "acme/other" },
      expected: "acme/other",
    },
    {
      name: "meets one he cleared",
      quote: "the footer",
      byHand: { repositoryChosen: true },
      expected: null,
    },
    {
      name: "meets one he deleted from the file",
      quote: "the footer",
      byHand: { filledRepository: { name: "acme/widgets", quote: "the footer" } },
      expected: null,
    },
  ])("keeps the repository when the write-up $name", ({ quote, byHand, expected }) =>
    Effect.gen(function* () {
      const { startServer, filled, model, notes } = yield* setup;
      yield* seedProject;
      model.answer = () =>
        Effect.gen(function* () {
          const [only] = yield* notes.list;
          if (byHand !== null) yield* notes.update(only!.key, () => byHand);
          return { ...problem, repository: { name: "acme/widgets", quote } };
        }).pipe(Effect.orDie);
      const { add } = yield* startServer;

      const added = yield* add({ said: "the footer jumps", flag: false, by: "user" });
      const done = yield* filled(added.key);
      assert.strictEqual(done.repository, expected);
      assert.deepStrictEqual(done.filledRepository, byHand?.filledRepository);
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("links a save to his newest message, an agent's save to the last thing he wrote", () =>
    Effect.gen(function* () {
      const { startServer } = yield* setup;
      yield* seedProject;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const threadId = yield* seedThread("thread:links", [
        { role: "user", text: "First" },
        { role: "user", text: "Flag that for later" },
        { role: "assistant", text: "Will do." },
        { role: "user", text: "A helper finished", by: "agent" },
        { role: "assistant", text: "Saving it now." },
        { role: "assistant", text: "  " },
      ]);
      const helperId = ThreadId.make("thread:helper");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("thread:helper:create"),
        threadId: helperId,
        projectId,
        title: "Gone",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("thread:helper:delete"),
        threadId: helperId,
      });
      const intake = yield* startServer;
      const save = (by: "user" | "agent", thread: ThreadId) =>
        intake
          .add({ said: "Look into this", flag: false, by, threadId: thread })
          .pipe(Effect.map(({ source, said }) => [said, source?.messageId, source?.by]));

      assert.deepStrictEqual(
        [
          yield* save("user", threadId),
          yield* save("agent", threadId),
          yield* save("user", helperId),
          yield* save("user", ThreadId.make("thread:never")),
        ],
        [
          ["Look into this", messageId(4), "user"],
          ["Look into this", messageId(1), "agent"],
          ["Look into this", undefined, undefined],
          ["Look into this", undefined, undefined],
        ],
      );
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("writes up an agent's note from the chat before the save, not the linked message", () =>
    Effect.gen(function* () {
      const { calls, startServer, filled } = yield* setup;
      yield* seedProject;
      const threadId = yield* seedThread("thread:agent-note", [
        { role: "user", text: "Raise the budget to 500 dollars." },
        ...Array.from({ length: 8 }, () => ({
          role: "assistant" as const,
          text: "y".repeat(1_900),
        })),
        { role: "assistant", text: "The restart message reached the wrong thread." },
      ]);
      yield* TestClock.adjust("1 minute");
      const intake = yield* startServer;

      const added = yield* intake.add({
        said: "A message went astray.",
        flag: true,
        by: "agent",
        threadId,
      });
      yield* filled(added.key);

      const context = calls[0]!.threadContext!;
      assert.include(context, "reached the wrong thread");
      assert.notInclude(context, "THE NOTE WAS SAVED HERE");
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("sends at most 12,000 characters of thread around the linked message", () =>
    Effect.gen(function* () {
      const { calls, startServer, filled } = yield* setup;
      yield* seedProject;
      const threadId = yield* seedThread(
        "thread:long",
        Array.from({ length: 41 }, (_, index) => ({
          role: "user" as const,
          text: `<${index}>${"x".repeat(1_900)}`,
        })),
      );
      const intake = yield* startServer;
      const { key } = yield* intake.add({
        said: "Remember this",
        flag: false,
        by: "user",
        threadId,
        messageId: messageId(20),
      });
      yield* filled(key);

      const context = calls[0]!.threadContext!;
      assert.isAtMost(context.length, 12_000);
      assert.isAbove(context.length, 11_000);
      assert.deepStrictEqual(context.match(/<\d+>/gu), [
        "<17>",
        "<18>",
        "<19>",
        "<20>",
        "<21>",
        "<22>",
        "<23>",
      ]);
      assert.include(context, "USER (THE NOTE WAS SAVED HERE):\n<20>");
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect.each([
    { name: "an Open note", patch: {}, status: "open" as const },
    { name: "a Someday note", patch: { someday: true }, status: "open" as const },
    {
      name: "a Picked up note",
      patch: { status: "picked-up" as const, picked: { threadId: ThreadId.make("thread:work") } },
      status: "picked-up" as const,
    },
  ])("adds a repeat to $name and leaves its file marked as joined", ({ patch, status }) =>
    Effect.gen(function* () {
      const { model, calls, notes, startServer, filled, stored } = yield* setup;
      yield* seedProject;
      const threadId = yield* seedThread("thread:repeat", [{ role: "user", text: "Again!" }]);
      const older = yield* stored("The sidebar flickers", "2039-12-01T00:00:00.000Z", {
        ...patch,
        writeUp: problemLines,
      });
      const alias = yield* stored("Sidebar flickers a lot", "2039-12-02T00:00:00.000Z", {
        writeUp: problemLines,
      });
      const intake = yield* startServer;
      model.answer = () =>
        // The candidate itself joins the other note while the model is still answering.
        notes
          .join(alias.key, older.key)
          .pipe(Effect.orDie, Effect.as({ ...problem, repeatOf: alias.key }));

      const added = yield* intake.add({
        said: "sidebar still flickers",
        flag: false,
        by: "agent",
        threadId,
      });
      const repeat = yield* filled(added.key);

      const now = yield* notes.get(older.key);
      assert.deepStrictEqual(now, {
        ...older,
        updated: now.updated,
        also: [
          { key: alias.key, text: "Sidebar flickers a lot", source: null, at: alias.created },
          {
            key: added.key,
            text: "sidebar still flickers",
            source: added.source,
            at: "2040-01-01T00:00:00.000Z",
          },
        ],
      });
      assert.strictEqual(now.status, status);
      assert.deepInclude(repeat, { joined: older.key, filling: false, repeatOf: null });
      assert.strictEqual(repeat.said, "sidebar still flickers");
      assert.deepStrictEqual(
        (yield* notes.list).map(({ key }) => key),
        [older.key],
      );
      assert.deepStrictEqual(
        calls[0]!.candidates.map(({ id }) => id),
        [alias.key, older.key],
      );
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("keeps a repeat visible when it is picked up during an automatic join", () =>
    Effect.gen(function* () {
      const { model, notes, hooks, startServer, filled, stored } = yield* setup;
      const older = yield* stored("The sidebar flickers", "2039-12-01T00:00:00.000Z", {
        writeUp: problemLines,
      });
      const picked = { threadId: ThreadId.make("thread:work") };
      hooks.beforeJoin = (key) => notes.update(key, () => ({ status: "picked-up", picked }));
      model.answer = () => Effect.succeed({ ...problem, repeatOf: older.key });
      const intake = yield* startServer;
      const said = "The sidebar flickers again";
      const { key, created } = yield* intake.add({ said, flag: false, by: "user" });

      assert.deepInclude(yield* filled(key), {
        said,
        status: "picked-up",
        picked,
        joined: null,
        writeUp: problemLines,
      });
      assert.sameMembers(
        (yield* notes.list).map((note) => note.key),
        [key, older.key],
      );
      assert.deepStrictEqual((yield* notes.get(older.key)).also, [
        { key, text: said, source: null, at: created },
      ]);
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("marks only a fixed problem reported after it was closed for the check", () =>
    Effect.gen(function* () {
      const { model, notes, time, startServer, filled, stored } = yield* setup;
      yield* seedProject;
      const built = { url: "https://github.com/acme/widgets/pull/7", label: "#7" };
      const closed = (patch: NotesDriver.NotePatch) =>
        stored("The sidebar flickers", "2039-12-01T00:00:00.000Z", {
          status: "closed",
          built,
          writeUp: problemLines,
          ...patch,
        });
      const fixed = yield* closed({});
      const nothingBuilt = yield* closed({ built: null });
      const idea = yield* closed({ writeUp: { ...problemLines, kind: "idea" } });
      const neverWrittenUp = yield* closed({ writeUp: null });
      const stillOpen = yield* closed({ status: "picked-up" });
      const intake = yield* startServer;
      const reports = yield* intake.subscribeRepeats;

      const report = (
        repeatOf: string,
        kind: "problem" | "idea" = "problem",
        meanwhile: Effect.Effect<unknown, NoteError> = Effect.void,
      ) =>
        Effect.gen(function* () {
          model.answer = () =>
            meanwhile.pipe(Effect.orDie, Effect.as({ ...problem, kind, repeatOf }));
          const { key } = yield* intake.add({
            said: "the sidebar flickers again",
            flag: true,
            by: "user",
          });
          return yield* filled(key);
        });
      const alone = [
        yield* report(nothingBuilt.key),
        yield* report(idea.key),
        yield* report(neverWrittenUp.key),
        yield* report(fixed.key, "idea"),
        yield* report(
          stillOpen.key,
          "problem",
          // Closed in the same instant the report was saved, which is not after it.
          notes.update(stillOpen.key, () => ({ status: "closed", built })),
        ),
      ];
      time.at = "2040-01-01T00:00:00.001Z";
      const again = yield* report(fixed.key);

      const closing = yield* closed({ status: "picked-up" });
      const writtenUpLate = yield* report(
        closing.key,
        "problem",
        Effect.gen(function* () {
          time.at = "2040-01-01T00:00:01.000Z";
          yield* notes.update(closing.key, () => ({ status: "closed", built }));
          time.at = "2040-01-01T00:00:02.000Z";
        }),
      );
      assert.deepInclude(writtenUpLate, { status: "open", joined: null, repeatOf: null });

      assert.deepStrictEqual(
        alone.map(({ status, joined, repeatOf }) => ({ status, joined, repeatOf })),
        alone.map(() => ({ status: "open" as const, joined: null, repeatOf: null })),
      );
      assert.deepInclude(again, {
        status: "open",
        joined: null,
        repeatOf: { key: fixed.key, state: "checking" },
        writeUp: problemLines,
      });
      assert.deepStrictEqual(yield* notes.get(fixed.key), fixed);
      assert.deepStrictEqual(yield* Stream.runHead(reports), Option.some(again.key));

      const joiner = yield* stored("The sidebar flickers", "2039-12-05T00:00:00.000Z", {
        writeUp: problemLines,
      });
      const followed = yield* report(joiner.key, "problem", notes.join(joiner.key, fixed.key));
      assert.deepInclude(followed, {
        joined: null,
        repeatOf: { key: fixed.key, state: "checking" },
      });
      assert.deepStrictEqual(
        (yield* notes.get(fixed.key)).also.map(({ key }) => key),
        [joiner.key],
      );
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect.each([
    { status: "closed" as const, history: "closed" },
    { status: "picked-up" as const, history: "picked-up" },
  ])("keeps a note he made $status during its write-up on its own", ({ status, history }) =>
    Effect.gen(function* () {
      const { model, notes, startServer, filled, stored } = yield* setup;
      const older = yield* stored("The sidebar flickers", "2039-12-01T00:00:00.000Z", {
        writeUp: problemLines,
      });
      const intake = yield* startServer;
      model.answer = ({ said }) =>
        Effect.gen(function* () {
          const fresh = (yield* notes.list).find((note) => note.said === said);
          yield* notes.update(fresh!.key, () => ({ status }));
          return { ...problem, repeatOf: older.key };
        }).pipe(Effect.orDie);

      const { key } = yield* intake.add({ said: "sidebar flickers", flag: false, by: "user" });
      const note = yield* filled(key);

      assert.deepInclude(note, {
        status,
        writeUp: problemLines,
        title: "Sidebar flickers when switching threads",
        joined: null,
        repeatOf: null,
      });
      assert.deepStrictEqual(
        note.history.map(({ event }) => event),
        ["opened", history],
      );
      assert.deepStrictEqual(yield* notes.get(older.key), older);
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("joins the later of two alike notes to the earlier one, never the other way", () =>
    Effect.gen(function* () {
      const { model, calls, notes, startServer, filled, stored } = yield* setup;
      const later = yield* stored("menu is cut off", "2039-12-02T00:00:00.000Z");
      const earlier = yield* stored("menu is cut off", "2039-12-01T00:00:00.000Z");
      model.answer = () =>
        Effect.succeed({ ...problem, repeatOf: calls.length === 1 ? later.key : earlier.key });

      yield* startServer;
      yield* filled(later.key);

      assert.deepStrictEqual(
        calls.map(({ candidates }) => candidates.map(({ id }) => id)),
        [[], [earlier.key]],
      );
      assert.strictEqual((yield* notes.get(later.key)).joined, earlier.key);
      assert.deepInclude(yield* notes.get(earlier.key), { joined: null, writeUp: problemLines });
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect.each([
    { name: "was deleted meanwhile", text: null },
    { name: "cannot be written", text: "---\ntitle: [half\n---\nThe sidebar flickers\n" },
  ])("keeps the write-up of a repeat whose older note $name", ({ text }) =>
    Effect.gen(function* () {
      const { fs, path, folder, model, startServer, filled, stored } = yield* setup;
      const older = yield* stored("The sidebar flickers", "2039-12-01T00:00:00.000Z", {
        writeUp: problemLines,
      });
      const olderFile = path.join(folder, `${older.key}.md`);
      const intake = yield* startServer;
      model.answer = () =>
        (text === null ? fs.remove(olderFile) : fs.writeFileString(olderFile, text)).pipe(
          Effect.orDie,
          Effect.as({ ...problem, repeatOf: older.key }),
        );

      const { key } = yield* intake.add({ said: "sidebar flickers", flag: false, by: "user" });

      assert.deepInclude(yield* filled(key), {
        said: "sidebar flickers",
        status: "open",
        joined: null,
        writeUp: problemLines,
      });
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("drops an answer for a note that is no longer filling", () =>
    Effect.gen(function* () {
      const { model, notes, startServer, filled } = yield* setup;
      const intake = yield* startServer;
      model.answer = () =>
        Effect.gen(function* () {
          const [only] = yield* notes.list;
          yield* notes.update(only!.key, () => ({ filling: false, title: "His own title" }));
          return problem;
        }).pipe(Effect.orDie);

      const { key } = yield* intake.add({ said: "sidebar flickers", flag: false, by: "user" });

      assert.deepInclude(yield* filled(key), { title: "His own title", writeUp: null });
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect.each<{ name: string; late: (olderKey: string) => ReturnType<Answer> }>([
    {
      name: "answers",
      late: (olderKey) => Effect.succeed({ ...problem, title: "Old words", repeatOf: olderKey }),
    },
    {
      name: "fails",
      late: () =>
        Effect.fail(
          new TextGenerationError({ operation: "generateNoteWriteUp", detail: "Too slow." }),
        ),
    },
  ])("writes up the new words when the write-up of the old ones $name after an edit", ({ late }) =>
    Effect.gen(function* () {
      const { model, calls, notes, startServer, filled, stored } = yield* setup;
      const older = yield* stored("The sidebar flickers", "2039-12-01T00:00:00.000Z", {
        writeUp: problemLines,
      });
      const asked = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const now = "The sidebar flickers\n\nonly on the phone  ";
      model.answer = ({ said }) =>
        said === now
          ? Effect.succeed({ ...problem, title: "New words", kind: "idea", repeatOf: older.key })
          : Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(late(older.key)),
            );
      const intake = yield* startServer;
      const added = yield* intake.add({ said: "sidebar flickers", flag: false, by: "user" });
      yield* Deferred.await(asked);
      assert.deepInclude(yield* intake.edit({ key: added.key, said: now }), {
        said: now,
        filling: true,
        writeUp: null,
      });
      yield* Deferred.succeed(release, undefined);

      const done = yield* filled(added.key);
      assert.deepStrictEqual(done, {
        ...added,
        title: "New words",
        said: now,
        body: now,
        filling: false,
        writeUp: { ...problemLines, kind: "idea" },
        chosen: ["said"],
      });
      assert.deepStrictEqual(
        calls.map(({ said, candidates }) => [said, candidates.map(({ id }) => id)]),
        [
          ["sidebar flickers", [older.key]],
          [now, []],
        ],
      );
      assert.deepStrictEqual(yield* notes.get(older.key), older);
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect.each([
    { name: "to other words", edits: ["The dock overlaps"] },
    { name: "and back again", edits: ["The dock overlaps", "The sidebar flickers again"] },
  ])("keeps a note apart when it is edited $name while it joins another", ({ edits }) =>
    Effect.gen(function* () {
      const { model, notes, hooks, startServer, filled, stored } = yield* setup;
      const older = yield* stored("The sidebar flickers", "2039-12-01T00:00:00.000Z", {
        writeUp: problemLines,
      });
      const intake = yield* startServer;
      const copies: Array<ReadonlyArray<string>> = [];
      hooks.beforeJoin = (key) =>
        Effect.gen(function* () {
          copies.push((yield* notes.get(older.key)).also.map(({ text }) => text));
          yield* Effect.forEach(edits, (said) => intake.edit({ key, said }));
        });
      model.answer = () => Effect.succeed({ ...problem, repeatOf: older.key });
      const said = "The sidebar flickers again";
      const { key } = yield* intake.add({ said, flag: false, by: "user" });

      assert.deepInclude(yield* filled(key), {
        said: edits.at(-1)!,
        joined: null,
        repeatOf: null,
        writeUp: problemLines,
      });
      assert.deepStrictEqual(copies, [[said]]);
      assert.deepStrictEqual((yield* notes.get(older.key)).also, []);
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("keeps an edited note apart after a restart that stopped its join", () =>
    Effect.gen(function* () {
      const { model, calls, notes, startServer, filled, stored } = yield* setup;
      const older = yield* stored("The sidebar flickers", "2039-12-01T00:00:00.000Z", {
        writeUp: problemLines,
      });
      const asked = yield* Deferred.make<void>();
      model.answer = () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never));
      const first = yield* startServer;
      const said = "The sidebar flickers again";
      const { key, created } = yield* first.add({ said, flag: false, by: "user" });
      yield* Deferred.await(asked);
      yield* notes.update(older.key, () => ({
        also: [{ key, text: said, source: null, at: created }],
      }));
      yield* first.edit({ key, said: "The sidebar flickers less" });
      yield* first.stop;

      model.answer = () => Effect.succeed({ ...problem, repeatOf: older.key });
      yield* startServer;

      assert.deepInclude(yield* filled(key), {
        said: "The sidebar flickers less",
        joined: null,
        writeUp: problemLines,
      });
      assert.deepStrictEqual((yield* notes.get(older.key)).also, []);
      assert.deepStrictEqual(calls.at(-1)!.candidates, []);
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("changes a title or kind alone, and keeps both through a later write-up", () =>
    Effect.gen(function* () {
      const { model, calls, notes, time, startServer, filled, stored } = yield* setup;
      const before = yield* stored("The sidebar flickers", "2039-12-01T00:00:00.000Z", {
        writeUp: problemLines,
        repeatOf: { key: "fixed", state: "checking" },
      });
      const { key } = before;
      const intake = yield* startServer;
      const same = { key, title: before.title, said: before.said, kind: problemLines.kind };
      assert.deepStrictEqual(yield* intake.edit(same), before);

      const renamed = { title: "My title", chosen: ["title"], updated: time.at } as const;
      assert.deepStrictEqual(yield* intake.edit({ key, title: "My title" }), {
        ...before,
        ...renamed,
      });
      const chosen = {
        ...renamed,
        chosen: ["title", "kind"],
        writeUp: { ...problemLines, kind: "idea" },
      } as const;
      assert.deepStrictEqual(yield* intake.edit({ key, kind: "idea" }), { ...before, ...chosen });
      assert.isFalse(yield* intake.requestFill(key));
      assert.deepStrictEqual(calls, []);

      model.answer = () => Effect.succeed({ ...problem, gist: "New gist." });
      yield* intake.edit({ key, said: "It flickers less" });
      assert.deepStrictEqual(yield* filled(key), {
        ...before,
        ...chosen,
        chosen: ["title", "kind", "said"],
        said: "It flickers less",
        body: "It flickers less",
        writeUp: { ...problemLines, kind: "idea", gist: "New gist." },
        repeatOf: null,
      });
      assert.deepStrictEqual((yield* notes.get(key)).history, before.history);
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect.each(["open", "picked-up"] as const)(
    "keeps the new words of a note that is %s when their write-up fails, and tries again an hour later",
    (status) =>
      Effect.gen(function* () {
        const { model, calls, startServer, filled, stored } = yield* setup;
        const { key } = yield* stored("Old words", "2039-12-01T00:00:00.000Z", {
          status,
          writeUp: problemLines,
        });
        const other = yield* stored("Not written up", "2039-11-01T00:00:00.000Z");
        const intake = yield* startServer;
        // An edit during the scan at startup can be written up twice.
        yield* filled(other.key);
        calls.length = 0;
        model.answer = () =>
          Effect.fail(
            new TextGenerationError({ operation: "generateNoteWriteUp", detail: "No model." }),
          );
        // The second edit comes within the hour, which limits only what nobody asked for.
        for (const said of ["First edit", "Second edit"]) {
          yield* intake.edit({ key, said });
          assert.deepInclude(yield* filled(key), {
            said,
            filling: false,
            outdated: true,
            writeUp: problemLines,
          });
        }

        model.answer = () => Effect.succeed({ ...problem, gist: "New gist." });
        yield* TestClock.adjust("3599 seconds");
        assert.isFalse(yield* intake.requestFill(key));
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* intake.requestFill(key));
        const done = yield* filled(key);
        assert.deepInclude(done, {
          said: "Second edit",
          writeUp: { ...problemLines, gist: "New gist." },
        });
        assert.isUndefined(done.outdated);
        assert.deepStrictEqual(
          calls.map(({ said }) => said),
          ["First edit", "Second edit", "Second edit"],
        );
      }).pipe(Effect.provide(layerServer)),
  );

  it.effect("refuses an edit it cannot make, and leaves the file as it was", () =>
    Effect.gen(function* () {
      const { notes, startServer, stored, file } = yield* setup;
      const at = "2039-12-01T00:00:00.000Z";
      const open = yield* stored("Open", at, { writeUp: problemLines });
      const closed = yield* stored("Closed", at, { status: "closed", writeUp: problemLines });
      const joined = yield* stored("Joined", at, { writeUp: problemLines });
      yield* notes.join(joined.key, open.key);
      const bare = yield* stored("Bare", at, { status: "picked-up" });
      const intake = yield* startServer;
      const keys = [open, closed, joined, bare].map(({ key }) => key);
      const before = yield* Effect.forEach(keys, file);

      const refused = yield* Effect.forEach(
        [
          { key: closed.key, title: "New" },
          { key: joined.key, said: "New" },
          { key: open.key, title: "New", said: " \n" },
          { key: open.key, said: "x".repeat(65_537) },
          { key: bare.key, title: "New", kind: "idea" as const },
        ],
        (input) => intake.edit(input).pipe(Effect.flip),
      );

      assert.deepStrictEqual(
        refused.map(({ reason, detail }) => [reason, detail]),
        [
          ["invalid", "Reopen the note to change it."],
          ["invalid", "This note joined another."],
          ["invalid", "The note is empty."],
          ["invalid", "The note is too long."],
          ["invalid", "The note has no label yet."],
        ],
      );
      assert.deepStrictEqual(yield* Effect.forEach(keys, file), before);
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("finishes a flag after a restart that stopped its write-up", () =>
    Effect.gen(function* () {
      const { model, calls, notes, startServer, filled } = yield* setup;
      const asked = yield* Deferred.make<void>();
      model.answer = () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never));
      const first = yield* startServer;
      const added = yield* first.add({ said: "it broke", flag: true, by: "user" });
      yield* Deferred.await(asked);
      yield* first.stop;
      assert.deepStrictEqual(yield* notes.get(added.key), added);

      model.answer = () => Effect.succeed(problem);
      yield* startServer;

      assert.deepInclude(yield* filled(added.key), {
        said: "it broke",
        flag: true,
        writeUp: problemLines,
      });
      assert.deepStrictEqual(
        calls.map(({ said, flag }) => ({ said, flag })),
        [
          { said: "it broke", flag: true },
          { said: "it broke", flag: true },
        ],
      );
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("finishes a join the last server left half done, without asking the model", () =>
    Effect.gen(function* () {
      const { calls, notes, startServer, filled, stored } = yield* setup;
      const older = yield* stored("The sidebar flickers", "2039-12-01T00:00:00.000Z", {
        writeUp: problemLines,
      });
      const repeat = yield* stored("flickers again", "2039-12-02T00:00:00.000Z", {}, true);
      const hidden = yield* stored("flickers too", "2039-12-03T00:00:00.000Z", {}, true);
      const dismissed = yield* stored(
        "never mind",
        "2039-12-04T00:00:00.000Z",
        { status: "closed" },
        true,
      );
      const picked = yield* stored(
        "flickers some more",
        "2039-12-05T00:00:00.000Z",
        { status: "picked-up", picked: { threadId: ThreadId.make("thread:work") } },
        true,
      );
      const entry = (note: Note) => ({
        key: note.key,
        text: note.said,
        source: null,
        at: note.created,
      });
      const collected = [entry(repeat), entry(hidden), entry(picked)];
      yield* notes.update(older.key, () => ({ also: collected }));
      yield* notes.update(hidden.key, () => ({ joined: older.key }));

      yield* startServer;
      yield* filled(repeat.key);
      yield* filled(picked.key);

      assert.deepStrictEqual((yield* notes.get(older.key)).also, collected);
      const left = yield* Effect.forEach([repeat, hidden, dismissed, picked], ({ key }) =>
        notes.get(key),
      );
      assert.deepStrictEqual(
        left.map(({ said, joined, filling, status }) => ({ said, joined, filling, status })),
        [
          { said: "flickers again", joined: older.key, filling: false, status: "open" },
          { said: "flickers too", joined: older.key, filling: false, status: "open" },
          { said: "never mind", joined: null, filling: false, status: "closed" },
          { said: "flickers some more", joined: null, filling: false, status: "picked-up" },
        ],
      );
      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect.each([
    {
      name: "fails",
      answer: () =>
        Effect.fail(
          new TextGenerationError({
            operation: "generateNoteWriteUp",
            detail: "Codex CLI command failed: could not read 'my secret words'",
          }),
        ),
      reason: "Codex CLI command failed",
    },
    {
      name: "crashes",
      answer: () => Effect.die(new TypeError("my secret words")),
      reason: "The write-up stopped unexpectedly (TypeError).",
    },
    {
      name: "is missing",
      answer: null,
      reason: "This server has no model that can write up notes.",
    },
  ])("keeps his words and no agent part when the model $name", ({ answer, reason }) =>
    Effect.gen(function* () {
      const { model, logs, logger, startServer, filled } = yield* setup;
      model.answer = answer;
      const intake = yield* startServer.pipe(Effect.provide(logger));
      const added = yield* intake.add({ said: "my secret words", flag: false, by: "user" });

      assert.deepStrictEqual(yield* filled(added.key), { ...added, filling: false });
      assert.deepStrictEqual(logs, [
        ["Warn", ["A note was not written up", { key: added.key, reason }]],
      ]);
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("ends a write-up after 60 seconds and tries again an hour later, on request", () =>
    Effect.gen(function* () {
      const { model, calls, notes, startServer, filled } = yield* setup;
      const asked = yield* Queue.unbounded<string>();
      model.answer = ({ said }) => Queue.offer(asked, said).pipe(Effect.andThen(Effect.never));
      const intake = yield* startServer;
      const added = yield* intake.add({ said: "it broke", flag: false, by: "user" });
      yield* Queue.take(asked);
      yield* TestClock.adjust("59 seconds");
      assert.isTrue((yield* notes.get(added.key)).filling);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* filled(added.key), { ...added, filling: false });

      model.answer = () => Effect.succeed(problem);
      // The hour runs from the call, a minute of which has passed.
      yield* TestClock.adjust("3539 seconds");
      assert.isFalse(yield* intake.requestFill(added.key));
      const other = yield* intake.add({ said: "other thing", flag: false, by: "user" });
      yield* filled(other.key);
      assert.deepStrictEqual(
        calls.map(({ said }) => said),
        ["it broke", "other thing"],
      );
      yield* TestClock.adjust("1 second");
      assert.isTrue(yield* intake.requestFill(added.key));

      assert.deepInclude(yield* filled(added.key), { said: "it broke", writeUp: problemLines });
      assert.strictEqual(calls.length, 3);
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect(
    "writes up what was left at the start, the longest waiting first, after new saves",
    () =>
      Effect.gen(function* () {
        const { fs, path, folder, model, calls, startServer, filled, stored } = yield* setup;
        yield* stored("recent", "2039-12-03T00:00:00.000Z");
        yield* stored("oldest", "2039-12-01T00:00:00.000Z");
        yield* stored("later", "2039-12-02T00:00:00.000Z", { someday: true });
        yield* stored("closed", "2039-11-01T00:00:00.000Z", { status: "closed" });
        yield* stored("written up", "2039-11-01T00:00:00.000Z", { writeUp: problemLines });
        yield* stored("picked up", "2039-11-01T00:00:00.000Z", { status: "picked-up" });
        yield* stored("started early", "2039-12-04T00:00:00.000Z", { status: "picked-up" }, true);
        const asked = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        model.answer = () =>
          Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(problem),
          );
        const intake = yield* startServer;
        yield* Deferred.await(asked);
        yield* intake.add({ said: "brand new", flag: false, by: "user" });
        yield* fs.writeFileString(path.join(folder, "dropped-in.md"), "from another program\n");
        const closed = yield* stored("closed too", "2039-11-01T00:00:00.000Z", {
          status: "closed",
        });
        assert.isFalse(yield* intake.requestFill(closed.key));
        assert.isTrue(yield* intake.requestFill("dropped-in"));
        assert.isTrue(yield* intake.requestFill("dropped-in"));
        yield* Deferred.succeed(release, undefined);

        assert.deepInclude(yield* filled("dropped-in"), {
          title: "Sidebar flickers when switching threads",
          said: "from another program\n",
          writeUp: problemLines,
        });
        const last = yield* intake.add({ said: "the end", flag: false, by: "user" });
        yield* filled(last.key);
        assert.deepStrictEqual(
          calls.map(({ said }) => said),
          [
            "oldest",
            "brand new",
            "later",
            "recent",
            "started early",
            "from another program\n",
            "the end",
          ],
        );
      }).pipe(Effect.provide(layerServer)),
  );

  it.effect("sends 20 of 7,000 notes to the model", () =>
    Effect.gen(function* () {
      const { fs, path, folder, calls, startServer, filled } = yield* setup;
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* Effect.forEach(
        Array.from({ length: 7_000 }, (_, index) => index),
        (index) =>
          fs.writeFileString(
            path.join(folder, `note-${index}.md`),
            `---\ntitle: Sidebar ${index}\nstate: done\n---\nThe sidebar flickers\n`,
          ),
        { concurrency: 64, discard: true },
      );
      const intake = yield* startServer;
      const { key } = yield* intake.add({ said: "sidebar flickers", flag: false, by: "user" });
      yield* filled(key);

      assert.deepStrictEqual(
        calls.map(({ candidates }) => candidates.length),
        [20],
      );
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("refuses words that are empty or too long, and uploads that are not pending", () =>
    Effect.gen(function* () {
      const { fs, folder, startServer } = yield* setup;
      const intake = yield* startServer;
      const input = { said: "words", flag: false, by: "user" } as const;
      const refused = yield* Effect.forEach(
        [
          { ...input, said: "" },
          { ...input, said: " \n\t" },
          { ...input, said: "x".repeat(65_537) },
          { ...input, attachmentIds: [createPendingAttachmentId(".txt")] },
          { ...input, attachmentIds: ["../../etc/passwd"] },
          { ...input, attachmentIds: [], attachmentNames: ["a.txt"] },
        ],
        (bad) => intake.add(bad).pipe(Effect.flip),
      );

      assert.deepStrictEqual(
        refused.map(({ _tag, reason }) => [_tag, reason]),
        refused.map(() => ["NoteError", "invalid"]),
      );
      assert.isFalse(yield* fs.exists(folder));
      const longest = yield* intake.add({ ...input, said: "x".repeat(65_536) });
      assert.strictEqual(longest.said.length, 65_536);
      assert.strictEqual(longest.title, `${"x".repeat(79)}…`);
      const trailing = yield* intake.add({ ...input, said: `${"x".repeat(78)}…${"y".repeat(20)}` });
      assert.strictEqual(trailing.title, `${"x".repeat(78)}…`);
    }).pipe(Effect.provide(layerServer)),
  );

  it.effect("copies his uploads into the note, which then needs no words", () =>
    Effect.gen(function* () {
      const { fs, path, folder, calls, startServer, filled } = yield* setup;
      yield* seedProject;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const id = createPendingAttachmentId(".txt");
      yield* fs.makeDirectory(attachmentsDir, { recursive: true });
      yield* fs.writeFileString(path.join(attachmentsDir, `${id}.txt`), "trace");
      const intake = yield* startServer;

      const note = yield* intake.add({
        said: "",
        flag: false,
        by: "agent",
        projectId,
        attachmentIds: [id],
        attachmentNames: ["../.trace.txt"],
      });

      assert.deepInclude(note, { said: "", filling: false, repository: "acme/widgets" });
      assert.deepStrictEqual(note.attachments, [
        { key: note.key, name: "trace.txt", mimeType: "text/plain", sizeBytes: 5 },
      ]);
      assert.strictEqual(
        yield* fs.readFileString(path.join(folder, "attachments", note.key, "trace.txt")),
        "trace",
      );
      const named = yield* intake.add({
        said: "words",
        flag: false,
        by: "user",
        projectId,
        repository: "acme/other",
      });
      assert.strictEqual(named.repository, "acme/other");
      yield* filled(named.key);
      assert.deepInclude(yield* intake.edit({ key: note.key, said: "  " }), {
        said: "  ",
        filling: false,
        writeUp: null,
      });
      // A note with nothing to go on would only make the model invent something.
      assert.deepStrictEqual(
        calls.map(({ said }) => said),
        ["words"],
      );
    }).pipe(Effect.provide(layerServer)),
  );
});
