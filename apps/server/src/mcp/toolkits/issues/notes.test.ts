import {
  EnvironmentId,
  IssueTrackerKind,
  type IssueTrackerProjectBinding,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
  type OrchestrationProjectShell,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type {
  IssueTrackerApi,
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as NotesDriver from "@t3tools/issue-tracker-notes/server/driver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";

import * as ServerConfig from "../../../config.ts";
import * as IssueService from "../../../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../../../issue/IssueTrackerRegistry.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as GitWorkflow from "../../../git/GitWorkflowService.ts";
import * as NoteActions from "../../../notes/NoteActions.ts";
import * as NoteIntake from "../../../notes/NoteIntake.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as T3ProjectFileLoader from "../../../project/T3ProjectFileLoader.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as TextGeneration from "../../../textGeneration/TextGeneration.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import { v2PullRequestThread } from "../../../../testkit/PullRequestFixtures.ts";
import * as IssueTrackerBindings from "../../../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import * as IssuesHandlers from "./handlers.ts";
import { IssuesToolkit } from "./tools.ts";

const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-issue-notes-",
}).pipe(Layer.provideMerge(NodeServices.layer));

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const GITHUB = IssueTrackerKind.make("github");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: {
    canonicalKey: "github.com/t3tools/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:T3Tools/T3Code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "T3Tools/T3Code",
    owner: "T3Tools",
    name: "T3Code",
  },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

const githubIssue: TrackerIssueSummary = {
  key: "7",
  displayKey: "#7",
  title: "Invoice bug on GitHub",
  url: "https://github.com/T3Tools/T3Code/issues/7",
  author: null,
  state: { category: "open", name: "open" },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-02T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
};

const github: IssueTrackerApi = {
  kind: GITHUB,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  getViewer: () => Effect.succeed("user"),
  listIssues: () => Effect.succeed({ items: [githubIssue], nextCursor: null }),
  getIssue: () => Effect.die("A note was read from GitHub."),
  getComments: () => Effect.die("A note's comments were read from GitHub."),
  create: () => Effect.die("A note was filed on GitHub."),
};

const LINEAR = IssueTrackerKind.make("linear");

const linear: StandaloneIssueTrackerApi = {
  ...github,
  kind: LINEAR,
  create: () => Effect.die("A note was filed on Linear."),
  standalone: {
    tracker: LINEAR,
    displayName: "Linear",
    host: "linear.app",
    scopeNoun: "team",
    credential: { label: "Personal API key", helpUrl: null },
  },
  parseIssueUrl: () => null,
  probeCredential: () => Effect.succeed({ account: "user", scopes: [] }),
};

const projectLayer = Layer.mock(ProjectService.ProjectService)({
  getShell: (id) => Effect.succeed(id === PROJECT_ID ? Option.some(project) : Option.none()),
  listShells: () => Effect.succeed([project]),
});

const message = (
  id: string,
  role: "user" | "assistant",
  createdBy: "user" | "agent",
  second: number,
) => ({
  id: MessageId.make(id),
  role,
  createdBy,
  text: id,
  attachments: [],
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 7, 1, 0, 0, second)),
});

// Mid-turn: the agent has spoken, and an automated message followed the user's newest one.
const messages = [
  message("user-newest", "user", "user", 2),
  message("user-first", "user", "user", 1),
  message("assistant-reply", "assistant", "agent", 3),
  message("automated", "user", "agent", 4),
];

const getThreadRecords = ((
  id: ThreadId,
  collections: ReadonlyArray<string>,
  options?: { readonly messageRoles?: ReadonlyArray<string> },
) =>
  id === THREAD_ID
    ? Effect.succeed({
        thread: { projectId: PROJECT_ID, title: "Thread", deletedAt: null },
        messages: collections.includes("messages")
          ? messages.filter((entry) => options?.messageRoles?.includes(entry.role) ?? true)
          : [],
      })
    : Effect.die(`read the records of ${id}`)) as never;

const threadLayer = (runtimeMode: RuntimeMode) =>
  Layer.mergeAll(
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadRecords,
      getThreadShell: (id) =>
        Effect.succeed(
          id === THREAD_ID
            ? v2PullRequestThread({
                id: THREAD_ID,
                projectId: PROJECT_ID,
                title: "Thread",
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                pullRequests: [],
                createdAt: "2026-08-01T00:00:00.000Z",
                updatedAt: "2026-08-20T00:00:00.000Z",
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                latestUserMessageAt: "2026-08-20T00:00:00.000Z",
              })
            : null,
        ),
    }),
    Layer.mock(ThreadIssueService.ThreadIssueService)({}),
    Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.map(ThreadManagement.ThreadManagementService, (live) =>
        ThreadManagement.ThreadManagementService.of({
          ...live,
          getThreadRecords,
          getThreadShell: (id) =>
            Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { runtimeMode })),
        }),
      ),
    ).pipe(Layer.provide(McpToolAccessTestkit.liveThreadsLayer)),
  );

/** What the note services need but saving, reading and closing a note never call. */
const noteServiceDoubles = Layer.mergeAll(
  Layer.mock(ProjectStore.ProjectStoreV2)({ get: () => Effect.succeedNone }),
  Layer.mock(TextGeneration.TextGeneration)({}),
  Layer.mock(T3ProjectFileLoader.T3ProjectFileLoader)({}),
  Layer.mock(GitWorkflow.GitWorkflowService)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
  Layer.mock(DocumentText.DocumentText)({}),
  ServerSettings.layerTest({}),
  NodeCrypto.layerSecureRandom,
);

/** The real issue service over a real notes folder, beside a git host that holds one issue. */
const makeHarness = Effect.fn("makeNotesToolkitHarness")(function* (
  notesDirectory?: string,
  binding?: IssueTrackerProjectBinding,
  runtimeMode: RuntimeMode = "full-access",
) {
  const threads = threadLayer(runtimeMode);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = notesDirectory ?? (yield* fs.makeTempDirectoryScoped({ prefix: "t3-notes-" }));
  const notes = yield* NotesDriver.make({ directory: Effect.succeed(folder) });
  const registry = Layer.succeed(
    IssueTrackerRegistry.IssueTrackerRegistry,
    IssueTrackerRegistry.fromTrackers([github, linear, notes], notes.notes),
  );
  const issueLayer = IssueService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        serverConfigLayer,
        projectLayer,
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
        Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
          list: () => Effect.succeed(new Map(binding ? [[PROJECT_ID, binding]] : [])),
        }),
        registry,
      ),
    ),
  );
  const noteLayer = Layer.merge(NoteIntake.layer, NoteActions.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        registry,
        issueLayer,
        projectLayer,
        threads,
        serverConfigLayer,
        noteServiceDoubles,
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
      ),
    ),
  );
  const layerDependencies = Layer.mergeAll(issueLayer, projectLayer, threads, noteLayer);
  const toolkit = yield* IssuesToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(IssuesHandlers.layer).pipe(
        Layer.provide(layerDependencies),
      ),
    ),
  );
  const call = <Name extends keyof typeof IssuesToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["issues"],
    scope: McpInvocationContext.McpInvocationScope = invocation(capabilities),
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof IssuesToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provide(layerDependencies),
    );
  const noteFiles = fs
    .readDirectory(folder)
    .pipe(Effect.map((names) => names.filter((name) => name.endsWith(".md"))));
  const noteUrl = (key: string) =>
    path.toFileUrl(path.join(folder, `${key}.md`)).pipe(Effect.map((url) => url.href));
  return { call, noteFiles, noteUrl, store: notes.notes };
});

const scoped = <A, E>(test: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  test.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("note tools", () => {
  it.effect("are found by searching for a note", () =>
    Effect.gen(function* () {
      const exposure = McpToolExposure.make(
        () =>
          Object.values(IssuesToolkit.tools).map((tool) => ({
            name: tool.name,
            description: tool.description ?? "",
            inputSchema: {},
          })),
        () => Effect.void,
      );
      const names = (yield* exposure.search("session", "note")).map((tool) => tool.name);
      expect(names).toContain("create_note");
      expect(names).toContain("list_notes");
    }),
  );

  // A tool marked read-only is not refused to a Jarvis caller.
  it.each([
    ["create_note", false],
    ["list_notes", true],
  ] as const)("%s declares whether it writes", (name, readonly) => {
    expect(Context.get(IssuesToolkit.tools[name].annotations, Tool.Readonly)).toBe(readonly);
  });

  it.effect("creates a note in this thread's project and returns its key and link", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        const created = yield* harness.call("create_note", {
          title: "Cut the invoice",
          body: "Send it on Friday",
        });

        expect(created).toEqual({
          projectId: PROJECT_ID,
          tracker: "notes",
          host: "notes",
          scope: "notes",
          key: created.key,
          url: yield* harness.noteUrl(created.key),
          displayKey: created.key,
        });
        expect(yield* harness.noteFiles).toEqual([`${created.key}.md`]);
        expect(yield* harness.call("read_issue", { key: created.key })).toMatchObject({
          title: "Cut the invoice",
          body: "Cut the invoice\n\nSend it on Friday",
        });
      }),
    ),
  );

  it.effect("creates a note even when a bound tracker has a scope called notes", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness(undefined, { tracker: LINEAR, scope: "NOTES" });

        const created = yield* harness.call("create_note", { title: "Keep this" });

        expect(created).toMatchObject({ tracker: "notes", host: "notes", scope: "notes" });
        expect(yield* harness.noteFiles).toEqual([`${created.key}.md`]);
      }),
    ),
  );

  it.effect("creates a note with an empty body in a named project", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        const created = yield* harness.call("create_note", {
          projectId: PROJECT_ID,
          title: "Title only",
        });

        expect(yield* harness.call("read_issue", { key: created.key })).toMatchObject({
          title: "Title only",
          body: "",
        });
      }),
    ),
  );

  it.effect("lists only the project's notes, filtered and paged as list_issues does", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const first = yield* harness.call("create_note", { title: "Invoice follow-up" });
        const second = yield* harness.call("create_note", { title: "Backup idea" });

        const listed = yield* harness.call("list_notes", {});
        expect(listed.issues.map((note) => note.key).toSorted()).toEqual(
          [first.key, second.key].toSorted(),
        );
        expect(listed.issues.find((note) => note.key === first.key)).toMatchObject({
          projectId: PROJECT_ID,
          tracker: "notes",
          host: "notes",
          scope: "notes",
          url: first.url,
          displayKey: first.key,
          title: "Invoice follow-up",
          state: { category: "open", name: "Open" },
        });
        expect(listed.nextCursors).toEqual({});
        expect(listed.errors).toEqual([]);
        // The git host's issue is there to be left out.
        expect((yield* harness.call("list_issues", {})).issues.map((issue) => issue.key)).toContain(
          "7",
        );

        const matching = yield* harness.call("list_notes", { query: "invoice" });
        expect(matching.issues.map((note) => note.key)).toEqual([first.key]);

        const page = yield* harness.call("list_notes", { limit: 1 });
        expect(page.issues).toHaveLength(1);
        const rest = yield* harness.call("list_notes", { limit: 1, cursors: page.nextCursors });
        expect([...page.issues, ...rest.issues].map((note) => note.key).toSorted()).toEqual(
          [first.key, second.key].toSorted(),
        );

        yield* harness.call("set_issue_state", { key: first.key, state: "Done" });
        const open = yield* harness.call("list_notes", {});
        expect(open.issues.map((note) => note.key)).toEqual([second.key]);
        const closed = yield* harness.call("list_notes", { state: "closed" });
        expect(closed.issues.map((note) => note.key)).toEqual([first.key]);
      }),
    ),
  );

  it.effect("reports a notes folder it cannot read as the project's error", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness("relative/notes");

        const listed = yield* harness.call("list_notes", {});

        expect(listed.issues).toEqual([]);
        expect(listed.errors).toEqual([
          {
            projectId: PROJECT_ID,
            message:
              "The notes folder setting must be an absolute path that is not a filesystem root.",
          },
        ]);
      }),
    ),
  );

  it.effect("lists the other notes when one cannot be read, and names that one", () =>
    scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-notes-" });
        const harness = yield* makeHarness(folder);
        const readable = yield* harness.call("create_note", { title: "Invoice follow-up" });
        const damaged = yield* harness.call("create_note", { title: "Backup idea" });
        const repeat = yield* harness.call("create_note", { title: "Backup idea again" });
        yield* harness.store.join(repeat.key, damaged.key);
        // Listing a note skips its repeats' attachments; opening it reads them.
        yield* fs.makeDirectory(path.join(folder, "attachments"), { recursive: true });
        yield* fs.writeFileString(path.join(folder, "attachments", repeat.key), "");

        const listed = yield* harness.call("list_notes", {});

        expect(listed.issues.map((note) => note.key)).toEqual([readable.key]);
        expect(listed.errors).toEqual([
          { projectId: PROJECT_ID, message: expect.stringContaining(damaged.key) },
        ]);
      }),
    ),
  );

  it.effect("refuses an unknown project as create_issue does, and creates nothing", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const projectId = ProjectId.make("project-missing");

        const asIssue = yield* harness
          .call("create_issue", { projectId, scope: "notes", title: "Lost" })
          .pipe(Effect.flip);
        const asNote = yield* harness
          .call("create_note", { projectId, title: "Lost" })
          .pipe(Effect.flip);
        const listing = yield* harness.call("list_notes", { projectId }).pipe(Effect.flip);

        const refusal = { _tag: "IssueProjectNotFoundError", projectId };
        expect(asIssue).toMatchObject(refusal);
        expect(asNote).toEqual(asIssue);
        expect(listing).toEqual(asIssue);
        expect(yield* harness.noteFiles).toEqual([]);
      }),
    ),
  );

  it.effect("refuses a credential without the issues capability", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const refused = { _tag: "McpCapabilityUnavailableError", capability: "issues" };

        expect(
          yield* harness
            .call("create_note", { projectId: PROJECT_ID, title: "No" }, ["pull-requests"])
            .pipe(Effect.flip),
        ).toMatchObject(refused);
        expect(
          yield* harness
            .call("list_notes", { projectId: PROJECT_ID }, ["pull-requests"])
            .pipe(Effect.flip),
        ).toMatchObject(refused);
        expect(yield* harness.noteFiles).toEqual([]);
      }),
    ),
  );

  const commandLine: McpInvocationContext.McpInvocationScope = {
    ...invocation(["issues"]),
    thread: undefined,
  };
  const saidWords = "note that the sidebar flickers,\nthen goes  blank";

  it.effect("saves the user's words unchanged, linked to their newest message", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        const { key } = yield* harness.call("create_note", {
          said: saidWords,
          title: "Not stored",
          body: "Nor this",
          threadId: ThreadId.make("thread-other"),
        });

        const note = yield* harness.store.get(key);
        expect(note.said).toBe(saidWords);
        expect(note.body).not.toContain("Nor this");
        expect(note.title).not.toBe("Not stored");
        expect(note.flag).toBe(false);
        expect(note.source).toEqual({
          threadId: THREAD_ID,
          messageId: "user-newest",
          threadTitle: "Thread",
          at: expect.any(String),
          by: "user",
        });
      }),
    ),
  );

  it.effect("saves a note without the user's words as said by an agent", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        const { key } = yield* harness.call("create_note", {
          title: "Cut the invoice",
          body: "Send it on Friday",
        });

        const note = yield* harness.store.get(key);
        expect(note.said).toBe("Cut the invoice\n\nSend it on Friday");
        expect(note.source).toMatchObject({ messageId: "user-newest", by: "agent" });
      }),
    ),
  );

  it.effect.each([
    { caller: "an agent", scope: invocation(["issues"]), params: {} },
    { caller: "the command line", scope: commandLine, params: { threadId: THREAD_ID } },
  ])("stores a flag from $caller, linked to the thread", ({ scope, params }) =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        const created = yield* harness.call(
          "create_note",
          { said: saidWords, flag: true, ...params },
          ["issues"],
          scope,
        );

        expect(created.projectId).toBe(PROJECT_ID);
        const note = yield* harness.store.get(created.key);
        expect(note.flag).toBe(true);
        expect(note.source).toMatchObject({ threadId: THREAD_ID, messageId: "user-newest" });
      }),
    ),
  );

  it.effect.each([
    {
      refused: "a command-line thread that does not exist",
      scope: commandLine,
      params: { said: "lost", threadId: ThreadId.make("thread-missing") },
      error: { _tag: "IssueThreadNotFoundError", threadId: "thread-missing" },
    },
    {
      refused: "a command-line call with neither project nor thread",
      scope: commandLine,
      params: { said: "lost" },
      error: { _tag: "IssueProjectRequiredError" },
    },
    {
      refused: "a note with no words",
      scope: invocation(["issues"]),
      params: {},
      error: { _tag: "NoteError", reason: "invalid" },
    },
  ])("refuses $refused and creates nothing", ({ scope, params, error }) =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        const refusal = yield* harness
          .call("create_note", params, ["issues"], scope)
          .pipe(Effect.flip);

        expect(refusal).toMatchObject(error);
        expect(yield* harness.noteFiles).toEqual([]);
      }),
    ),
  );

  it.effect.each([
    { runtimeMode: "full-access", trusted: true },
    { runtimeMode: "auto-accept-edits", trusted: undefined },
    { runtimeMode: "approval-required", trusted: undefined },
  ] as const)("marks what a $runtimeMode agent reported and closed: $trusted", (row) =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness(undefined, undefined, row.runtimeMode);
        const { key } = yield* harness.call("create_note", { said: saidWords });
        yield* harness.call("set_issue_state", { key, state: "Closed", fixedBy: "4f2a9c1" });

        const note = yield* harness.store.get(key);
        expect(note.status).toBe("closed");
        expect(note.trustedReport).toBe(row.trusted);
        expect(note.trustedClose).toBe(row.trusted);
      }),
    ),
  );

  const noteCli: McpInvocationContext.McpInvocationScope = {
    ...commandLine,
    client: { sessionId: "session-cli", label: "t3 note cli", access: "full-access" },
  };

  it.effect("does not trust a report made with no calling thread", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        const { key } = yield* harness.call(
          "create_note",
          { said: saidWords, flag: true, threadId: THREAD_ID },
          ["issues"],
          noteCli,
        );

        expect((yield* harness.store.get(key)).trustedReport).toBeUndefined();
      }),
    ),
  );

  it.effect("does not trust a close made with no calling thread", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const { key } = yield* harness.call("create_note", { said: saidWords });

        yield* harness.call(
          "set_issue_state",
          { projectId: PROJECT_ID, key, state: "Closed", fixedBy: "4f2a9c1" },
          ["issues"],
          noteCli,
        );

        const note = yield* harness.store.get(key);
        expect(note.status).toBe("closed");
        expect(note.trustedClose).toBeUndefined();
      }),
    ),
  );

  it.effect.each(["Closed", "Done"])("stores what fixed a note moved to %s", (state) =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const { key } = yield* harness.call("create_note", { said: saidWords });
        const { created } = yield* harness.store.get(key);

        yield* harness.call("set_issue_state", { key, state, fixedBy: "4f2a9c1" });

        const note = yield* harness.store.get(key);
        expect(note.status).toBe("closed");
        expect(note.built).toEqual({ url: "4f2a9c1", label: "4f2a9c1" });
        expect((yield* harness.call("list_notes", { state: "closed" })).issues[0]).toMatchObject({
          status: "closed",
          built: { url: "4f2a9c1", label: "4f2a9c1" },
          created,
          closedAt: note.closedAt,
        });
      }),
    ),
  );

  it.effect.each([
    { refused: "a move that does not close", target: "note", state: "Picked up" },
    { refused: "an issue that is not a note", target: "7", state: "Closed" },
  ])("refuses fixedBy on $refused and changes nothing", ({ target, state }) =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const { key } = yield* harness.call("create_note", { said: saidWords });
        const before = yield* harness.store.get(key);

        const refusal = yield* harness
          .call("set_issue_state", {
            key: target === "note" ? key : target,
            state,
            fixedBy: "4f2a9c1",
          })
          .pipe(Effect.flip);

        expect(refusal).toMatchObject({ _tag: "NoteError", reason: "invalid" });
        expect(yield* harness.store.get(key)).toEqual(before);
      }),
    ),
  );

  it.effect("lists each note's reminder, Someday and whether it started by itself", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const later = yield* harness.call("create_note", { said: "later" });
        const broke = yield* harness.call("create_note", { said: "broke", flag: true });
        const comesBack = { type: "date" as const, day: "2026-12-31" };
        yield* harness.store.update(later.key, () => ({ comesBack, someday: true }));
        yield* harness.store.update(broke.key, () => ({
          status: "picked-up",
          picked: { threadId: THREAD_ID },
          brokeAgain: { key: later.key, at: "2026-08-01T00:00:00.000Z" },
        }));

        const listed = (yield* harness.call("list_notes", {})).issues;

        const plain = { built: null, closedAt: null, repeatOf: null };
        expect(listed.find((note) => note.key === later.key)).toMatchObject({
          ...plain,
          status: "open",
          comesBack,
          someday: true,
          flag: false,
          startedByItself: false,
        });
        expect(listed.find((note) => note.key === broke.key)).toMatchObject({
          ...plain,
          status: "picked-up",
          comesBack: null,
          someday: false,
          flag: true,
          startedByItself: true,
        });
      }),
    ),
  );

  it("offers agents no tool that starts a thread from a note", () => {
    expect(Object.keys(IssuesToolkit.tools).toSorted()).toEqual([
      "comment_on_issue",
      "create_issue",
      "create_note",
      "link_issue",
      "list_issues",
      "list_notes",
      "list_thread_issues",
      "read_issue",
      "set_issue_state",
      "unlink_issue",
    ]);
  });
});
