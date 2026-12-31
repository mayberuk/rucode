import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { Note } from "@t3tools/contracts/note";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  PullRequestOperationError,
  type PullRequestDetail,
  type PullRequestDiffResult,
} from "@t3tools/contracts/pullRequest";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as NotesDriver from "@t3tools/issue-tracker-notes/server/driver";
import type {
  NoteRepeatCheckGenerationInput,
  NoteRepeatCheckGenerationResult,
  NoteWriteUpGenerationResult,
} from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { pullRequestServiceTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import type * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as NoteActions from "./NoteActions.ts";
import * as NoteIntake from "./NoteIntake.ts";
import * as NoteRepeats from "./NoteRepeats.ts";
import * as NoteRepeatTry from "./NoteRepeatTry.ts";

type Launching = ThreadLaunch.ThreadLaunchService["Service"];
type Managing = ThreadManagement.ThreadManagementService["Service"];
type PullRequests = PullRequestService.PullRequestService["Service"];

const START = "2026-11-30T12:00:00.000Z";
const SECRET = "Acme launch";
const FIXED = `The widget flag is ignored on the ${SECRET} page`;
const REPORT = `The widget flag is ignored again on the ${SECRET} page`;
const MARKER = "Marker report about a lamp";
const MARKER_FIXED = "Marker note about a lamp";

const widgets = ProjectId.make("acme-widgets");
const gadgets = ProjectId.make("acme-gadgets");
const builder = ThreadId.make("widget-work");
const elsewhere = ThreadId.make("gadget-talk");
const model = { instanceId: ProviderInstanceId.make("codex"), model: "main-model" };
const light = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "light-model" };
const claude: ServerProvider = {
  instanceId: light.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: START,
  availability: "available",
  models: [],
  slashCommands: [],
  skills: [],
};
const pullRequest = { url: "https://github.com/acme/widgets/pull/95", label: "#95" };

const project = (id: ProjectId, name: string): Project => ({
  id,
  title: id,
  workspaceRoot: `/work/${id}`,
  repositoryIdentity: {
    canonicalKey: `github.com/acme/${name}`,
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: `acme/${name}` },
    owner: "acme",
    name,
  },
  defaultModelSelection: model,
  scripts: [],
  createdAt: START,
  updatedAt: START,
  deletedAt: null,
});

const problem: NonNullable<Note["writeUp"]> = {
  kind: "problem",
  gist: "The flag does nothing",
  want: "The flag hides the widget",
  where: "The widget settings",
  done: ["The widget hides", "It stays hidden"],
};

const filePatch = (file: string) =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n`;

const same = (tryIt: string | null): NoteRepeatCheckGenerationResult => ({
  verdict: "same",
  reason: `It is the fault on the ${SECRET} page.`,
  tryIt,
});
const LOOK = `Run the flag test of the ${SECRET} page.`;

type Compare = (
  input: NoteRepeatCheckGenerationInput,
) => Effect.Effect<NoteRepeatCheckGenerationResult, TextGenerationError>;

/** A notes folder, threads and a model that all outlive a stop of the server. */
const setup = Effect.fn("setup")(function* (
  options: {
    readonly compare?: Compare | "no model";
    /** What the helper finds, once it has looked. */
    readonly finds?: Effect.Effect<string>;
    readonly pullRequests?: Partial<PullRequests>;
    /** Runs when a thread that does the work is asked for, before it exists. */
    readonly onStart?: Effect.Effect<void>;
    /** Runs before a report takes the older note. */
    readonly beforeClaim?: Effect.Effect<void>;
  } = {},
) {
  yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(START)));
  const clock = yield* Clock.Clock;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.join(
    yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "note-repeats-" })),
    "notes",
  );
  const now = () => DateTime.toDateUtc(DateTime.makeUnsafe(clock.currentTimeMillisUnsafe()));

  const threads = new Map<string, { readonly projectId: ProjectId; readonly runs: unknown[] }>([
    [builder, { projectId: widgets, runs: [] }],
    [elsewhere, { projectId: gadgets, runs: [] }],
  ]);
  const launches: ThreadLaunch.ThreadLaunchInput[] = [];
  const archived: string[] = [];
  const interrupted: string[] = [];
  const compared: NoteRepeatCheckGenerationInput[] = [];
  const logs: string[] = [];
  /** Everything the servers stored, in order: a note's key, or what happened to a thread. */
  const steps: string[] = [];
  const changes = yield* Queue.unbounded<void>();
  /** Waits for a change that makes `holds` true. */
  const until = <E>(holds: Effect.Effect<boolean, E>) =>
    Effect.gen(function* () {
      while (!(yield* holds)) yield* Queue.take(changes);
    });

  const makeTracker = (rename: FileSystem.FileSystem["rename"]) =>
    NotesDriver.make({ directory: Effect.succeed(folder), now }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        rename,
        // A note's `updated` follows the file's own time, which has to be the test clock's.
        writeFileString: (file, text) =>
          fs
            .writeFileString(file, text)
            .pipe(Effect.andThen(Effect.suspend(() => fs.utimes(file, now(), now())))),
      }),
    );
  /** The test's own hand on the folder, which no stop of a server reaches. */
  const { notes } = yield* makeTracker(fs.rename);

  const fixed = Effect.fnUntraced(function* (
    said: string,
    fields: Pick<NotesDriver.NotePatch, "built" | "source" | "repository" | "trustedClose"> & {
      readonly picked?: ThreadId | null;
    } = {},
  ) {
    const { picked = builder, ...patch } = fields;
    const { key } = yield* notes.add({
      said,
      source: null,
      repository: "acme/widgets",
      filling: false,
      flag: true,
      trusted: true,
      attachments: [],
    });
    yield* notes.update(key, () => ({ writeUp: problem }));
    if (picked !== null) {
      yield* notes.update(key, () => ({ status: "picked-up", picked: { threadId: picked } }));
    }
    const closed = yield* notes.update(key, () => ({
      status: "closed",
      built: pullRequest,
      trustedClose: true,
      ...patch,
    }));
    yield* TestClock.adjust("1 hour");
    return closed;
  });
  /** A report as the server leaves it on disk while its check is still to come. */
  const reported = (said: string, older: Note, trusted = true) =>
    notes
      .add({
        said,
        source: null,
        repository: "acme/widgets",
        filling: false,
        flag: true,
        trusted,
        attachments: [],
      })
      .pipe(
        Effect.flatMap(({ key }) =>
          notes.update(key, () => ({
            writeUp: problem,
            repeatOf: { key: older.key, state: "checking" },
          })),
        ),
      );

  const startServer = Effect.fnUntraced(function* (stopAfter = Number.POSITIVE_INFINITY) {
    const scope = yield* Scope.make();
    const stopped = yield* Deferred.make<void>();
    let left = stopAfter;
    /** Nothing gets through any more once the server has stopped. */
    const alive = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.suspend((): Effect.Effect<A, E, R> => (left > 0 ? effect : Effect.never));
    const step = (name: string) =>
      Effect.suspend(() => {
        steps.push(name);
        left -= 1;
        return Queue.offer(changes, undefined).pipe(
          Effect.andThen(left > 0 ? Effect.void : Deferred.succeed(stopped, undefined)),
          Effect.andThen(alive(Effect.void)),
        );
      });
    const tracker = yield* makeTracker((from, to) =>
      alive(fs.rename(from, to)).pipe(Effect.andThen(step(path.basename(to, ".md")))),
    );
    const registry = (store: NotesDriver.NotesStore) =>
      Layer.succeed(
        IssueTrackerRegistry.IssueTrackerRegistry,
        IssueTrackerRegistry.fromTrackers([tracker], store),
      );

    const launch: Launching["launch"] = (input) =>
      alive(
        Effect.gen(function* () {
          const threadId = input.threadId!;
          const helper = input.interactionMode === "plan";
          launches.push(input);
          yield* Queue.offer(changes, undefined);
          if (!helper) yield* options.onStart ?? Effect.void;
          if (!threads.has(threadId)) {
            const run = {
              id: RunId.make(`run:${threadId}`),
              ordinal: 1,
              status: "running",
              userMessageId: input.initialMessage?.messageId,
            };
            threads.set(threadId, { projectId: input.projectId, runs: [run] });
            yield* step(helper ? "helper launched" : "thread launched");
          }
          return {
            threadId,
            resumed: false,
            projection: {
              messages: [input.initialMessage],
              runs: threads.get(threadId)?.runs,
            } as unknown as OrchestrationV2ThreadProjection,
          };
        }),
      );
    const managing = {
      getThreadShell: (id) =>
        Effect.sync(() => {
          const thread = threads.get(id);
          return thread === undefined
            ? null
            : ({
                id,
                projectId: thread.projectId,
                title: `Title of ${id}`,
                deletedAt: null,
              } as OrchestrationV2ThreadShell);
        }),
      listProjectThreads: ({ threadId }) =>
        Effect.sync(() =>
          [...threads].flatMap(([id, thread]) =>
            archived.includes(id) || (threadId !== undefined && threadId !== id)
              ? []
              : [
                  {
                    id: ThreadId.make(id),
                    projectId: thread.projectId,
                  } as OrchestrationV2ThreadShell,
                ],
          ),
        ),
      getThreadRecords: (id) => Effect.sync(() => ({ runs: threads.get(id)?.runs ?? [] }) as never),
      waitForThread: ({ threadId }) =>
        alive(options.finds ?? Effect.succeed("seen")).pipe(
          Effect.map(
            (result) =>
              ({
                threadId,
                run: { status: "completed", output: { value: { result } } },
                timedOut: false,
              }) as unknown as ThreadManagement.ThreadManagementWaitResult,
          ),
        ),
      streamStoredEventsFrom: () => Stream.never,
      interruptThread: ({ threadId }) =>
        alive(
          Effect.sync(() => {
            interrupted.push(threadId);
            return { type: "no_active_run" as const };
          }),
        ),
      dispatch: (command) =>
        command.type === "thread.archive"
          ? alive(Effect.sync(() => archived.push(command.threadId))).pipe(
              Effect.andThen(step("helper archived")),
              Effect.as({} as never),
            )
          : Effect.die(new Error(`Nothing here may send ${command.type}.`)),
    } satisfies Partial<Managing>;

    const deps = Layer.mergeAll(
      Layer.succeed(IssueService.IssueService, {
        linkMetadata: ({ key }: { readonly key: string }) =>
          Effect.succeed({ title: `Note ${key}`, url: `file:///notes/${key}.md`, displayKey: key }),
      } as unknown as IssueService.IssueService["Service"]),
      Layer.succeed(ThreadIssueService.ThreadIssueService, {
        link: () => Effect.succeed({ alreadyLinked: false }),
        unlink: () => Effect.succeed({ wasLinked: false }),
        linkedThreads: () => Effect.succeed({ threads: [] }),
      }),
      Layer.succeed(ThreadLaunch.ThreadLaunchService, { launch } as Launching),
      Layer.succeed(ThreadManagement.ThreadManagementService, managing as unknown as Managing),
      Layer.succeed(ProjectService.ProjectService, {
        getById: (id: ProjectId) => Effect.succeedSome(project(id, id.replace("acme-", ""))),
        listPage: () =>
          Effect.succeed({
            projects: [
              { ...project(ProjectId.make("acme-old"), "widgets"), archivedAt: START },
              project(gadgets, "gadgets"),
              project(widgets, "widgets"),
            ],
            nextCursor: null,
          }),
      } as unknown as ProjectService.ProjectService["Service"]),
      Layer.succeed(
        ProjectStore.ProjectStoreV2,
        {} as unknown as ProjectStore.ProjectStoreV2["Service"],
      ),
      Layer.succeed(
        RepositoryIdentityResolver.RepositoryIdentityResolver,
        {} as unknown as RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
      ),
      Layer.succeed(T3ProjectFileLoader.T3ProjectFileLoader, { load: () => Effect.succeedNone }),
      Layer.succeed(
        GitWorkflow.GitWorkflowService,
        {} as unknown as GitWorkflow.GitWorkflowService["Service"],
      ),
      Layer.succeed(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed([claude]),
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
      Layer.succeed(DocumentText.DocumentText, { ensure: () => Effect.undefined }),
      ServerSettings.layerTest({ threadRecapModelSelection: light }),
      Layer.sync(TextGeneration.TextGeneration, () => {
        const { checkNoteRepeat: _unused, ...others } = TextGenerationOperations.fromRunner(
          "Test",
          ({ operation }) => Effect.die(`a note asked for ${operation}`),
        );
        const { compare = () => Effect.succeed(same(LOOK)) } = options;
        return {
          ...others,
          generateNoteWriteUp: ({ said, candidates }) => {
            const older = said === MARKER ? MARKER_FIXED : FIXED;
            return alive(
              Effect.succeed({
                ...problem,
                title: said,
                ask: null,
                blocks: null,
                repository: null,
                repeatOf: candidates.find((candidate) => candidate.said === older)?.id ?? null,
              } satisfies NoteWriteUpGenerationResult),
            );
          },
          ...(compare === "no model"
            ? {}
            : {
                checkNoteRepeat: (input) => {
                  if (input.report.said === MARKER) {
                    return Effect.succeed({ verdict: "different", reason: "No.", tryIt: null });
                  }
                  compared.push(input);
                  return alive(compare(input));
                },
              }),
        } satisfies TextGeneration.TextGeneration["Service"];
      }),
      pullRequestServiceTestLayer({
        detail: ({ projectId, host, repository, number }) =>
          projectId === widgets &&
          host === "github.com" &&
          repository === "acme/widgets" &&
          number === 95
            ? Effect.succeed({
                title: `Honour the flag for the ${SECRET}`,
                body: "The settings page now reads the flag.",
              } as PullRequestDetail)
            : Effect.fail(unreadable),
        diff: ({ projectId, number, cursor }) =>
          projectId !== widgets || number !== 95
            ? Effect.fail(unreadable)
            : Effect.succeed(
                cursor === undefined
                  ? firstPage
                  : { patch: filePatch("src/page.ts"), truncated: false, nextCursor: null },
              ),
        ...options.pullRequests,
      }),
      NodeCrypto.layerDigest,
      NodeCrypto.layerSecureRandom,
      Logger.layer(
        [Logger.make<unknown, void>(({ message }) => logs.push(JSON.stringify(message)))],
        { mergeWithExisting: false },
      ),
    );
    const held = {
      ...tracker.notes,
      list: Effect.andThen(options.beforeClaim ?? Effect.void, tracker.notes.list),
    };
    const context = yield* Layer.buildWithScope(
      Layer.mergeAll(
        NoteIntake.layer.pipe(Layer.provide(registry(tracker.notes))),
        NoteActions.layer.pipe(Layer.provide(registry(held))),
        NoteRepeatTry.layer,
        registry(tracker.notes),
      ).pipe(Layer.provideMerge(deps), Layer.fresh),
      scope,
    );
    const intake = Context.get(context, NoteIntake.NoteIntake);
    yield* Effect.gen(function* () {
      yield* intake.start();
      yield* (yield* NoteRepeats.make).start();
    }).pipe(Effect.provideContext(context), Scope.provide(scope));
    return {
      intake,
      actions: Context.get(context, NoteActions.NoteActions),
      stopped: Deferred.await(stopped),
      /** Waits until every report saved so far is dealt with, and stops the server. */
      finish: Effect.gen(function* () {
        yield* fixed(MARKER_FIXED);
        const { key } = yield* intake.add({ said: MARKER, flag: true, by: "user", trusted: true });
        yield* until(notes.get(key).pipe(Effect.map((note) => note.repeatOf?.state === "unclear")));
        yield* Scope.close(scope, Exit.void);
      }),
    };
  });

  const inMode = (mode: "plan" | "default") =>
    launches.filter(({ interactionMode }) => interactionMode === mode);
  return {
    notes,
    folder,
    fixed,
    reported,
    startServer,
    until,
    isJoined: (key: string) => notes.get(key).pipe(Effect.map(({ joined }) => joined !== null)),
    threads,
    launches,
    /** Launches of threads that do the work, and of helpers that only look. */
    started: () => inMode("default"),
    helpers: () => inMode("plan"),
    archived,
    interrupted,
    compared,
    logs,
    steps,
  };
});

const unreadable = new PullRequestOperationError({
  operation: "detail",
  detail: `The host hides the ${SECRET}.`,
});
const firstPage: PullRequestDiffResult = {
  patch: filePatch("src/flag.ts"),
  truncated: true,
  nextCursor: "page-2",
  omittedFileStats: [{ path: "src/large.ts", additions: 9_000, deletions: 0 }],
};

const events = (note: Note) => note.history.map(({ event }) => event);

const layer = SqlitePersistence.layerMemory.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "note-repeats-config-" })),
  Layer.provideMerge(NodeServices.layer),
);

it.layer(layer)("NoteRepeats", (it) => {
  it.effect.each([
    { verdict: "same", tried: "seen", clear: true },
    { verdict: "same", tried: "could-not-try", clear: true },
    { verdict: "same", tried: "not-seen", clear: false },
    { verdict: "different", tried: "seen", clear: false },
    { verdict: "unsure", tried: "seen", clear: false },
  ] as const)("takes $verdict and $tried as clear: $clear", ({ verdict, tried, clear }) =>
    Effect.sync(() => {
      expect(NoteRepeats.isClearRepeat({ ...same(LOOK), verdict }, tried)).toBe(clear);
    }),
  );

  describe("a clear repeat", () => {
    it.effect.each([
      { name: "the fault is seen", tryIt: LOOK, finds: "seen", helpers: 1 },
      { name: "it could not be tried", tryIt: LOOK, finds: "could-not-try", helpers: 1 },
      { name: "there is no cheap way to try", tryIt: null, finds: "not-seen", helpers: 0 },
    ])("starts one thread by itself when $name", ({ tryIt, finds, helpers }) =>
      Effect.gen(function* () {
        const app = yield* setup({
          compare: () => Effect.succeed(same(tryIt)),
          finds: Effect.succeed(finds),
        });
        const older = yield* app.fixed(FIXED);
        const server = yield* app.startServer();
        const report = yield* server.intake.add({
          said: REPORT,
          flag: true,
          by: "user",
          trusted: true,
        });
        yield* app.until(app.isJoined(report.key));
        yield* server.finish;

        expect(app.started()).toHaveLength(1);
        const [launch] = app.started();
        const note = yield* app.notes.get(older.key);
        expect(note).toMatchObject({
          status: "picked-up",
          picked: { threadId: launch?.threadId },
          brokeAgain: { key: report.key, earlier: pullRequest },
        });
        expect(events(note)).toEqual(["opened", "picked-up", "closed", "broke-again"]);
        expect(note.also.map(({ key, text }) => ({ key, text }))).toEqual([
          { key: report.key, text: REPORT },
        ]);
        expect((yield* app.notes.get(report.key)).joined).toBe(older.key);

        expect(app.helpers()).toHaveLength(helpers);
        expect(app.archived).toEqual(app.helpers().map(({ threadId }) => threadId));
        for (const { projectId, initialMessage } of app.helpers()) {
          expect(projectId).toBe(widgets);
          expect(initialMessage?.text).toContain(`BEGIN HOW TO LOOK\n${LOOK}\n`);
          expect(initialMessage?.text).toContain(`BEGIN REPORT\n${REPORT}\n`);
        }

        expect(app.compared).toHaveLength(1);
        const [{ cwd, ...input } = { cwd: "" }] = app.compared;
        expect(cwd).toContain("t3-note-repeat-");
        expect(input).toEqual({
          report: { said: REPORT, at: report.created },
          fixed: {
            title: FIXED,
            said: FIXED,
            gist: "The flag does nothing",
            want: "The flag hides the widget",
            where: "The widget settings",
            done: ["The widget hides", "It stays hidden"],
            closedAt: START,
          },
          built: {
            label: "#95",
            title: `Honour the flag for the ${SECRET}`,
            description: "The settings page now reads the flag.",
            files: ["src/flag.ts", "src/large.ts", "src/page.ts"],
          },
          modelSelection: light,
        });

        const logs = app.logs.join("\n");
        expect(logs).toContain(
          JSON.stringify({
            key: report.key,
            verdict: "same",
            tried: tryIt === null ? "could-not-try" : finds,
          }),
        );
        expect(logs).not.toContain(SECRET);
      }),
    );

    it.effect("compares with the title alone when a thread was the fix", () =>
      Effect.gen(function* () {
        const app = yield* setup();
        const older = yield* app.fixed(FIXED, {
          built: { url: "t3-thread://v2/this-server/widget-work", label: "Widget work" },
        });
        const report = yield* app.reported(REPORT, older);
        const server = yield* app.startServer();
        yield* app.until(app.isJoined(report.key));
        yield* server.finish;
        expect(app.compared.map(({ built }) => built)).toEqual([
          { label: "Widget work", title: "Widget work", description: "", files: [] },
        ]);
        expect(app.started()).toHaveLength(1);
      }),
    );

    it.effect("looks in the project that holds the note's repository", () =>
      Effect.gen(function* () {
        const app = yield* setup();
        const older = yield* app.fixed(FIXED, {
          picked: null,
          source: {
            threadId: elsewhere,
            messageId: null,
            threadTitle: "Gadgets",
            at: START,
            by: "user",
          },
        });
        const report = yield* app.reported(REPORT, older);
        const server = yield* app.startServer();
        yield* app.until(app.isJoined(report.key));
        yield* server.finish;
        expect(app.compared[0]?.built.title).toBe(`Honour the flag for the ${SECRET}`);
        expect(app.helpers().map(({ projectId }) => projectId)).toEqual([widgets]);
      }),
    );
  });

  describe("a report that is not clearly the same fault", () => {
    const failing = (detail: string) =>
      Effect.fail(new TextGenerationError({ operation: "checkNoteRepeat", detail }));
    it.effect.each<{
      name: string;
      options?: Parameters<typeof setup>[0];
      older?: Parameters<Effect.Success<ReturnType<typeof setup>>["fixed"]>[1];
      helpers?: number;
    }>([
      {
        name: "another fault",
        options: { compare: () => Effect.succeed({ ...same(LOOK), verdict: "different" }) },
      },
      {
        name: "not sure",
        options: { compare: () => Effect.succeed({ ...same(LOOK), verdict: "unsure" }) },
      },
      { name: "not seen", options: { finds: Effect.succeed("not-seen") }, helpers: 1 },
      { name: "a failed comparison", options: { compare: () => failing(`Codex: ${SECRET}`) } },
      { name: "a crashed comparison", options: { compare: () => Effect.die(new Error(SECRET)) } },
      { name: "no model that compares", options: { compare: "no model" } },
      {
        name: "an unreadable pull request",
        options: { pullRequests: { detail: () => Effect.fail(unreadable) } },
      },
      {
        name: "an unreadable list of files",
        options: { pullRequests: { diff: () => Effect.fail(unreadable) } },
      },
      {
        name: "a fix behind an unknown address",
        older: { built: { url: "https://example.com/fixes/95", label: "#95" } },
      },
      { name: "a pull request of no known project", older: { picked: null, repository: null } },
    ])("keeps $name as its own Open note and starts nothing", ({ options, older, helpers = 0 }) =>
      Effect.gen(function* () {
        const app = yield* setup(options);
        const fixed = yield* app.fixed(FIXED, older);
        const server = yield* app.startServer();
        const { key } = yield* server.intake.add({
          said: REPORT,
          flag: true,
          by: "user",
          trusted: true,
        });
        yield* app.until(
          app.notes.get(key).pipe(Effect.map(({ repeatOf }) => repeatOf?.state === "unclear")),
        );
        yield* server.finish;

        const report = yield* app.notes.get(key);
        expect(report).toMatchObject({
          status: "open",
          said: REPORT,
          joined: null,
          repeatOf: { key: fixed.key, state: "unclear" },
        });
        expect(events(report)).toEqual(["opened"]);
        expect(yield* app.notes.get(fixed.key)).toEqual(fixed);
        expect(app.started()).toEqual([]);
        expect(app.helpers()).toHaveLength(helpers);
        expect(app.logs.join("\n")).toContain(key);
        expect(app.logs.join("\n")).not.toContain(SECRET);
      }),
    );

    it.effect.each([
      { who: "wrote the report", report: false, close: true },
      { who: "closed the older note", report: true, close: false },
    ])("waits for the user when an agent below full access $who", ({ report, close }) =>
      Effect.gen(function* () {
        const app = yield* setup();
        const fixed = yield* app.fixed(FIXED, { trustedClose: close });
        // Saved before this server started, so only the files can say who did what.
        const left = yield* app.reported(REPORT, fixed, report);
        const server = yield* app.startServer();
        const live = yield* server.intake.add({
          said: `${REPORT}, on a phone`,
          flag: true,
          by: "user",
          trusted: report,
        });
        for (const { key } of [left, live]) {
          yield* app.until(
            app.notes.get(key).pipe(Effect.map(({ repeatOf }) => repeatOf?.state === "unclear")),
          );
          expect(yield* app.notes.get(key)).toMatchObject({ status: "open", joined: null });
        }
        yield* server.finish;

        expect(app.started()).toEqual([]);
        expect(app.helpers()).toEqual([]);
        expect(yield* app.notes.get(fixed.key)).toEqual(fixed);
      }),
    );

    it.effect.each([
      { takes: "59999 millis", starts: 1 },
      { takes: "60001 millis", starts: 0 },
    ] as const)("gives the comparison 60 seconds: $takes starts $starts", ({ takes, starts }) =>
      Effect.gen(function* () {
        const comparing = yield* Deferred.make<void>();
        const app = yield* setup({
          compare: () =>
            Deferred.succeed(comparing, undefined).pipe(
              Effect.andThen(Effect.sleep(takes)),
              Effect.as(same(null)),
            ),
        });
        const report = yield* app.reported(REPORT, yield* app.fixed(FIXED));
        const server = yield* app.startServer();
        yield* Deferred.await(comparing);
        yield* TestClock.adjust(takes);
        yield* app.until(
          app.notes
            .get(report.key)
            .pipe(Effect.map(({ repeatOf }) => repeatOf?.state !== "checking")),
        );
        yield* server.finish;
        expect((yield* app.notes.get(report.key)).repeatOf?.state).toBe(
          starts === 1 ? "same" : "unclear",
        );
        expect(app.started()).toHaveLength(starts);
      }),
    );
  });

  describe("two reports of one fixed fault", () => {
    it.effect("start one thread when both pass the check before either takes the note", () =>
      Effect.gen(function* () {
        const claiming = yield* Deferred.make<void>();
        const app = yield* setup({ beforeClaim: Deferred.await(claiming) });
        const older = yield* app.fixed(FIXED);
        const reports = [
          yield* app.reported(REPORT, older),
          yield* app.reported(`${REPORT}, on a phone`, older),
        ];
        const server = yield* app.startServer();
        yield* app.until(
          Effect.forEach(reports, ({ key }) => app.notes.get(key)).pipe(
            Effect.map((all) => all.every(({ repeatOf }) => repeatOf?.state === "same")),
          ),
        );
        expect(app.started()).toEqual([]);
        yield* Deferred.succeed(claiming, undefined);
        yield* app.until(
          Effect.forEach(reports, ({ key }) => app.isJoined(key)).pipe(
            Effect.map((joined) => joined.every(Boolean)),
          ),
        );
        yield* server.finish;

        expect(app.started()).toHaveLength(1);
        const note = yield* app.notes.get(older.key);
        expect(note.picked).toEqual({ threadId: app.started()[0]?.threadId });
        expect(events(note)).toEqual(["opened", "picked-up", "closed", "broke-again"]);
        expect(note.also.map(({ text }) => text).toSorted()).toEqual([
          REPORT,
          `${REPORT}, on a phone`,
        ]);
      }),
    );

    it.effect("start one thread and leave the unclear one alone", () =>
      Effect.gen(function* () {
        const app = yield* setup({
          compare: ({ report }) =>
            Effect.succeed({ ...same(null), verdict: report.said === REPORT ? "same" : "unsure" }),
        });
        const older = yield* app.fixed(FIXED);
        const unclear = yield* app.reported("The widget flag is odd", older);
        const clear = yield* app.reported(REPORT, older);
        const server = yield* app.startServer();
        yield* app.until(app.isJoined(clear.key));
        yield* server.finish;

        expect(app.started()).toHaveLength(1);
        expect((yield* app.notes.get(older.key)).also.map(({ key }) => key)).toEqual([clear.key]);
        expect(yield* app.notes.get(unclear.key)).toMatchObject({
          status: "open",
          joined: null,
          repeatOf: { key: older.key, state: "unclear" },
        });
      }),
    );

    it.effect("join a note already worked on again, compared with the fix that did not hold", () =>
      Effect.gen(function* () {
        const app = yield* setup();
        const older = yield* app.fixed(FIXED);
        const first = yield* app.reported(REPORT, older);
        const second = yield* app.reported(`${REPORT}, on a phone`, older);
        yield* app.notes.update(first.key, () => ({ repeatOf: { key: older.key, state: "same" } }));
        yield* app.notes.update(older.key, () => ({
          status: "picked-up",
          cause: "broke-again",
          brokeAgain: { key: first.key, at: START, earlier: pullRequest },
          picked: { threadId: builder },
        }));
        yield* app.notes.join(first.key, older.key);
        const server = yield* app.startServer();
        yield* app.until(app.isJoined(second.key));
        yield* server.finish;

        expect(app.compared.map(({ built, fixed }) => [built.label, fixed.closedAt])).toEqual([
          ["#95", START],
        ]);
        expect(app.started()).toEqual([]);
        expect((yield* app.notes.get(older.key)).also.map(({ key }) => key)).toEqual([
          first.key,
          second.key,
        ]);
      }),
    );
  });

  describe("while a report is being checked", () => {
    it.effect("is an ordinary Open note, and only the helper runs", () =>
      Effect.gen(function* () {
        const found = yield* Deferred.make<string>();
        const app = yield* setup({ finds: Deferred.await(found) });
        const report = yield* app.reported(REPORT, yield* app.fixed(FIXED));
        const server = yield* app.startServer();
        yield* app.until(Effect.sync(() => app.helpers().length > 0));
        expect(yield* app.notes.get(report.key)).toEqual(report);
        expect(app.started()).toEqual([]);

        yield* Deferred.succeed(found, "seen");
        yield* app.until(app.isJoined(report.key));
        yield* server.finish;
        expect(app.started()).toHaveLength(1);
      }),
    );

    it.effect.each([
      { act: "Start it", during: "the comparison", helpers: 0 },
      { act: "Start it", during: "the try", helpers: 1 },
      { act: "Close it", during: "the comparison", helpers: 0 },
      { act: "Close it", during: "the try", helpers: 1 },
    ])("drops the outcome when he presses $act during $during", ({ act, during, helpers }) =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const pressed = yield* Deferred.make<void>();
        const hold = Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(pressed)),
        );
        const inTry = during === "the try";
        const app = yield* setup({
          compare: () => (inTry ? Effect.void : hold).pipe(Effect.as(same(LOOK))),
          finds: (inTry ? hold : Effect.void).pipe(Effect.as("seen")),
        });
        const older = yield* app.fixed(FIXED);
        const { key } = yield* app.reported(REPORT, older);
        const server = yield* app.startServer();
        yield* Deferred.await(reached);
        const own =
          act === "Start it"
            ? yield* server.actions.start({ key })
            : yield* server.actions.setStatus({ key, status: "closed" });
        const { undo: _, ...kept } = { undo: null, ...own };
        yield* Deferred.succeed(pressed, undefined);
        yield* server.finish;

        expect(yield* app.notes.get(key)).toEqual(kept);
        expect(yield* app.notes.get(older.key)).toEqual(older);
        expect(app.started().map(({ threadId }) => threadId)).toEqual(
          own.picked === null ? [] : [own.picked.threadId],
        );
        expect(app.started()).toHaveLength(act === "Start it" ? 1 : 0);
        expect(app.helpers()).toHaveLength(helpers);
        expect(app.archived).toHaveLength(helpers);
      }),
    );
  });

  it.effect("stops the one thread when he presses Stop it while it is still being launched", () =>
    Effect.gen(function* () {
      const launching = yield* Deferred.make<void>();
      const pressed = yield* Deferred.make<void>();
      const app = yield* setup({
        onStart: Deferred.succeed(launching, undefined).pipe(
          Effect.andThen(Deferred.await(pressed)),
        ),
      });
      const older = yield* app.fixed(FIXED);
      const report = yield* app.reported(REPORT, older);
      const server = yield* app.startServer();
      yield* Deferred.await(launching);
      yield* server.actions.stop({ key: older.key });
      yield* Deferred.succeed(pressed, undefined);
      yield* server.finish;

      expect(app.started()).toHaveLength(1);
      expect(app.interrupted).toEqual([app.started()[0]?.threadId]);
      expect(yield* app.notes.get(older.key)).toMatchObject({ status: "open", picked: null });
      expect((yield* app.notes.get(report.key)).joined).toBe(older.key);
    }),
  );

  describe("a stop of the server", () => {
    const stepsOf = (older: string, report: string) => [
      "helper launched",
      "helper archived",
      report,
      older,
      older,
      report,
      "thread launched",
    ];

    it.effect("can come after each of 7 stored steps", () =>
      Effect.gen(function* () {
        const app = yield* setup();
        const older = yield* app.fixed(FIXED);
        const report = yield* app.reported(REPORT, older);
        const server = yield* app.startServer();
        yield* app.until(Effect.sync(() => app.steps.includes("thread launched")));
        expect(app.steps).toEqual(stepsOf(older.key, report.key));
        yield* server.finish;
      }),
    );

    it.effect.each([1, 2, 3, 4, 5, 6, 7])(
      "after step %i leaves one thread, started once, after the next start",
      (stopAfter) =>
        Effect.gen(function* () {
          const app = yield* setup();
          const older = yield* app.fixed(FIXED);
          const report = yield* app.reported(REPORT, older);
          const before = yield* app.startServer(stopAfter);
          yield* before.stopped;
          expect(app.steps).toEqual(stepsOf(older.key, report.key).slice(0, stopAfter));
          expect(app.started()).toHaveLength(stopAfter === 7 ? 1 : 0);

          const server = yield* app.startServer();
          yield* app.until(Effect.sync(() => app.steps.includes("thread launched")));
          yield* server.finish;

          expect(app.started()).toHaveLength(1);
          const note = yield* app.notes.get(older.key);
          expect(note).toMatchObject({
            status: "picked-up",
            picked: { threadId: app.started()[0]?.threadId },
            brokeAgain: { key: report.key, earlier: pullRequest },
          });
          expect(events(note)).toEqual(["opened", "picked-up", "closed", "broke-again"]);
          expect(note.also.map(({ key }) => key)).toEqual([report.key]);
          expect((yield* app.notes.get(report.key)).joined).toBe(older.key);
          const helpers = new Set(app.helpers().map(({ threadId }) => threadId));
          expect(helpers.size).toBe(1);
          expect(new Set(app.archived)).toEqual(helpers);
          expect(app.interrupted).toEqual([]);
        }),
    );

    it.effect.each([1, 2])(
      "after step %i keeps the helper's not-seen when the next comparison names nothing to try",
      (stopAfter) =>
        Effect.gen(function* () {
          let tryIt: string | null = LOOK;
          const app = yield* setup({
            compare: () => Effect.sync(() => same(tryIt)),
            finds: Effect.succeed("not-seen"),
          });
          const report = yield* app.reported(REPORT, yield* app.fixed(FIXED));
          const before = yield* app.startServer(stopAfter);
          yield* before.stopped;

          tryIt = null;
          yield* (yield* app.startServer()).finish;

          expect(app.started()).toEqual([]);
          expect((yield* app.notes.get(report.key)).repeatOf?.state).toBe("unclear");
          expect(app.helpers()).toHaveLength(1);
        }),
    );

    it.effect.each<{
      name: string;
      meanwhile?: NotesDriver.NotePatch;
      next: "same" | "unsure" | "fails" | "started during it";
    }>([
      { name: "the next comparison is not sure", next: "unsure" },
      { name: "the next comparison fails", next: "fails" },
      { name: "he starts the report during the next comparison", next: "started during it" },
      {
        name: "he started the report before the stop",
        meanwhile: { status: "picked-up", picked: { threadId: elsewhere } },
        next: "same",
      },
      {
        name: "he closed the report before the stop",
        meanwhile: { status: "closed" },
        next: "same",
      },
    ])("ends the helper it left running when $name", ({ meanwhile, next }) =>
      Effect.gen(function* () {
        let duringNext: Effect.Effect<NoteRepeatCheckGenerationResult, TextGenerationError> | null =
          null;
        const app = yield* setup({
          compare: () => Effect.suspend(() => duringNext ?? Effect.succeed(same(LOOK))),
        });
        const report = yield* app.reported(REPORT, yield* app.fixed(FIXED));
        const before = yield* app.startServer(1);
        yield* before.stopped;
        const helper = app.helpers()[0]?.threadId;
        expect(app.archived).toEqual([]);

        if (meanwhile !== undefined) yield* app.notes.update(report.key, () => meanwhile);
        const start = app.notes.update(report.key, () => ({
          status: "picked-up",
          picked: { threadId: elsewhere },
        }));
        duringNext = {
          same: null,
          unsure: Effect.succeed({ ...same(LOOK), verdict: "unsure" as const }),
          fails: Effect.fail(
            new TextGenerationError({ operation: "checkNoteRepeat", detail: "Offline." }),
          ),
          "started during it": start.pipe(Effect.orDie, Effect.as(same(LOOK))),
        }[next];
        yield* (yield* app.startServer()).finish;

        expect(app.interrupted).toEqual([helper]);
        expect(app.archived).toEqual([helper]);
        expect(app.helpers()).toHaveLength(1);
        expect(app.started()).toEqual([]);
      }),
    );
  });

  it.effect("compares a report with one note only in a folder of 7,000", () =>
    Effect.gen(function* () {
      const app = yield* setup();
      const fs = yield* FileSystem.FileSystem;
      const older = yield* app.fixed(FIXED);
      const text = yield* fs.readFileString(`${app.folder}/${older.key}.md`);
      yield* Effect.forEach(
        Array.from({ length: 6_998 }, (_, index) => `other-${index}`),
        (key) => fs.writeFileString(`${app.folder}/${key}.md`, text.replaceAll(older.key, key)),
        { concurrency: 64, discard: true },
      );
      const report = yield* app.reported(REPORT, older);
      expect(yield* app.notes.list).toHaveLength(7_000);
      yield* app.startServer();
      yield* app.until(Effect.sync(() => app.steps.includes("thread launched")));

      expect(app.compared).toHaveLength(1);
      expect(app.started()).toHaveLength(1);
      expect((yield* app.notes.get(report.key)).joined).toBe(older.key);
    }),
  );
});
