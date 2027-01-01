import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type IssueTrackerProjectBinding } from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  type OrchestratorMcpEnvironmentLink,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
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
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as TextGeneration from "../../../textGeneration/TextGeneration.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import { v2PullRequestThread } from "../../../../testkit/PullRequestFixtures.ts";
import * as IssueTrackerBindings from "../../../persistence/IssueTrackerBindings.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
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
const HERE = EnvironmentId.make("environment-1");
const LAPTOP = EnvironmentId.make("environment-laptop");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: HERE,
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

const projectLayer = (projects: ReadonlyArray<OrchestrationProjectShell>) =>
  Layer.mock(ProjectService.ProjectService)({
    getShell: (id) => Effect.succeed(Option.fromNullishOr(projects.find((one) => one.id === id))),
    listShells: () => Effect.succeed(projects),
  });

/** The project's repository, for whatever asks which one a note belongs to. */
const repositoryLayer = Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
  resolve: (cwd) =>
    cwd === project.workspaceRoot
      ? Effect.succeed(project.repositoryIdentity!)
      : Effect.die(`resolved the repository of ${cwd}`),
});

const message = (
  id: string,
  role: "user" | "assistant",
  createdBy: "user" | "agent",
  second: number,
  text: string,
) => ({
  id: MessageId.make(id),
  role,
  createdBy,
  text,
  attachments: [],
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 7, 1, 0, 0, second)),
});

// Mid-turn: the agent has spoken, and an automated message followed the user's newest one.
const messages = [
  message("user-newest", "user", "user", 2, "Look at the menu"),
  message(
    "user-first",
    "user",
    "user",
    1,
    "Look at the menu. Note that the sidebar\nflickers, then goes blank.",
  ),
  message("assistant-reply", "assistant", "agent", 3, "The dock overlaps"),
  message("automated", "user", "agent", 4, "The dock overlaps"),
  {
    ...message("guest", "user", "user", 0, "Make the header blue"),
    context: { records: [], guest: { name: "Sam" } },
  },
  {
    ...message("server-written", "user", "user", 0, "Work on this note: calm the sidebar"),
    creationSource: "server",
    runId: "run",
  },
  {
    ...message("scheduled", "user", "user", 0, "Check the nightly report"),
    scheduledTaskId: "nightly",
    runId: "run",
  },
  {
    ...message("imported", "user", "user", 0, "Rename the export button"),
    creationSource: "server",
    runId: null,
  },
  message("async-answer:theme", "user", "user", 0, "Keep dark mode?\nOnly in the editor"),
];

const turnItems = [
  {
    type: "user_input_request",
    questions: [],
    questionAnswer: {
      requestId: "theme",
      questionTextById: { theme: "Keep dark mode?" },
      answers: { theme: "Only in the editor" },
      attachmentsByQuestionId: {},
    },
  },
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
        turnItems: collections.includes("turnItems") ? turnItems : [],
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

type ProjectRow = Option.Option.Value<
  Effect.Success<ReturnType<ProjectStore.ProjectStoreV2["Service"]["get"]>>
>;

/** What the note services need but saving, reading and closing a note never call. */
const noteServiceDoubles = Layer.mergeAll(
  Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (id) =>
      id === PROJECT_ID
        ? Effect.succeedSome({ workspaceRoot: project.workspaceRoot } as ProjectRow)
        : Effect.die(`read project ${id}`),
  }),
  Layer.mock(TextGeneration.TextGeneration)({}),
  Layer.mock(T3ProjectFileLoader.T3ProjectFileLoader)({}),
  Layer.mock(GitWorkflow.GitWorkflowService)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
  Layer.mock(DocumentText.DocumentText)({}),
  ServerSettings.layerTest({}),
  NodeCrypto.layerSecureRandom,
);

type Peers = Pick<PeerForwarding.PeerForwarding["Service"], "call" | "links">;

/** The real issue service over a real notes folder, beside a git host that holds one issue. */
const makeHarness = Effect.fn("makeNotesToolkitHarness")(function* (
  notesDirectory?: string,
  binding?: IssueTrackerProjectBinding,
  runtimeMode: RuntimeMode = "full-access",
  options: {
    readonly peers?: Peers;
    readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  } = {},
) {
  const projectsHere = projectLayer(options.projects ?? [project]);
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
        projectsHere,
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
        projectsHere,
        threads,
        serverConfigLayer,
        noteServiceDoubles,
        repositoryLayer,
        SqlitePersistence.layerMemory,
      ),
    ),
  );
  const layerDependencies = Layer.mergeAll(
    issueLayer,
    projectsHere,
    threads,
    noteLayer,
    options.peers === undefined
      ? Layer.empty
      : Layer.mock(PeerForwarding.PeerForwarding)(options.peers),
  );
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
  return { call, folder, noteFiles, noteUrl, store: notes.notes };
});

const noteCli: McpInvocationContext.McpInvocationScope = {
  ...invocation(["issues"]),
  thread: undefined,
  client: { sessionId: "session-cli", label: "t3 note cli", access: "full-access" },
};

/** How a call that this machine forwards arrives on a linked one. */
const overLink: McpInvocationContext.McpInvocationScope = {
  ...noteCli,
  environmentId: LAPTOP,
  client: { sessionId: "link", label: "Desktop", access: "full-access", linked: true },
};

const linkTo = (
  label: string,
  overrides: Partial<OrchestratorMcpEnvironmentLink> = {},
): OrchestratorMcpEnvironmentLink => ({
  environmentId: EnvironmentId.make(`environment-${label.toLowerCase()}`),
  label,
  status: "reachable",
  access: "full-access",
  expiresAt: "2027-01-01T00:00:00.000Z",
  lastError: null,
  ...overrides,
});

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const isFailure = Schema.is(OrchestratorMcpFailure);

interface PeerCall {
  readonly environmentId: EnvironmentId;
  readonly tool: string;
  readonly params: Record<string, unknown>;
}

/** Linked machines that answer with JSON, which is decoded as the real client decodes it. */
const makePeers = (
  links: ReadonlyArray<OrchestratorMcpEnvironmentLink> | OrchestratorMcpFailure,
  answer: (call: PeerCall) => Effect.Effect<unknown, OrchestratorMcpFailure>,
) => {
  const calls: Array<PeerCall> = [];
  const fromHere = (scope: McpInvocationContext.McpInvocationScope) =>
    scope.environmentId === HERE ? Effect.void : Effect.die("asked for another machine's links");
  const peers: Peers = {
    links: (scope) =>
      Effect.andThen(
        fromHere(scope),
        isFailure(links)
          ? Effect.fail(links)
          : Effect.succeed({ environmentId: HERE, links, notListed: "Not listed." }),
      ),
    call: (scope, tool, environmentId, params) => {
      const { environmentId: _target, ...sent } = params as Record<string, unknown>;
      const call = { environmentId, tool: tool.name, params: sent };
      calls.push(call);
      return fromHere(scope).pipe(
        Effect.andThen(answer(call)),
        Effect.flatMap((json) =>
          // oxlint-disable-next-line t3code/no-inline-schema-compile -- each tool call carries its own response schema
          Schema.decodeUnknownEffect(tool.successSchema as Schema.Decoder<never>)(json).pipe(
            Effect.orDie,
          ),
        ),
      );
    },
  };
  return { peers, calls };
};

const noLinksAsked: Peers = {
  links: () => Effect.die("asked for the links"),
  call: () => Effect.die("called another machine"),
};

/** A second machine with its own notes folder, linked as "Laptop", and this one beside it. */
const makeTwoMachines = Effect.fn("makeTwoMachines")(function* () {
  const laptop = yield* makeHarness(undefined, undefined, "full-access", { peers: noLinksAsked });
  const { peers, calls } = makePeers([linkTo("Laptop")], ({ environmentId, tool, params }) =>
    environmentId === LAPTOP
      ? laptop
          .call(tool as "list_notes", params as never, ["issues"], overLink)
          .pipe(Effect.mapError((error) => failure(error.message)))
      : Effect.die(`called ${environmentId}`),
  );
  const here = yield* makeHarness(undefined, undefined, "full-access", { peers });
  return { here, laptop, calls };
});

/** A note as a machine too old to say where it lives lists it. */
const listedNote = (key: string, updatedAt: string) => ({
  projectId: "project-there",
  tracker: "notes",
  host: "notes",
  scope: "notes",
  key,
  url: `file:///notes/${key}.md`,
  displayKey: key,
  title: key,
  state: { category: "open", name: "Open" },
  author: null,
  assignees: [],
  labels: [],
  updatedAt,
  commentCount: 0,
  status: "open",
  comesBack: null,
  someday: false,
  flag: false,
  built: null,
  created: "2026-08-01T00:00:00.000Z",
  closedAt: null,
  repeatOf: null,
  startedByItself: false,
});
const LATER = "2099-01-02T00:00:00.000Z";
const EARLIER = "2000-01-01T00:00:00.000Z";

const notesAnswer = (
  issues: ReadonlyArray<unknown>,
  nextCursors: Record<string, string> = {},
  errors: ReadonlyArray<unknown> = [],
) => ({ issues, nextCursors, errors });

const placed = (notes: ReadonlyArray<{ key: string; environmentId?: string; machine?: string }>) =>
  notes.map((note) => [note.key, note.environmentId, note.machine]);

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
      const names = (yield* exposure.search("session", "note")).tools.map((tool) => tool.name);
      expect(names).toContain("create_note");
      expect(names).toContain("edit_note");
      expect(names).toContain("list_notes");
    }),
  );

  // A tool marked read-only is not refused to a Jarvis caller.
  it.each([
    ["create_note", false],
    ["edit_note", false],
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

  it.effect("reads a note's files with a path that holds each one's bytes", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const created = yield* harness.call("create_note", { title: "Cut the invoice" });
        expect(yield* harness.call("read_issue", { key: created.key })).toMatchObject({
          attachments: [],
        });
        const folder = path.join(harness.folder, "attachments", created.key);
        yield* fs.makeDirectory(folder, { recursive: true });
        yield* fs.writeFileString(path.join(folder, "crash.log"), "boom");

        const read = yield* harness.call("read_issue", { key: created.key });

        expect(read.attachments).toMatchObject([
          { name: "crash.log", mimeType: "text/plain", sizeBytes: 4 },
        ]);
        expect(yield* fs.readFileString(read.attachments![0]!.path)).toBe("boom");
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
          environmentId: HERE,
          machine: "this machine",
        });
        expect(listed.notSearched).toEqual([]);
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
        expect(page).toMatchObject({ leftOut: 1, more: true });
        const rest = yield* harness.call("list_notes", { limit: 1, cursors: page.nextCursors });
        expect(rest).toMatchObject({ leftOut: 0, more: false });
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

  it.effect.each([
    { said: saidWords, by: "user", messageId: "user-first" },
    { said: "\u201clook at  the menu\u201d", by: "user", messageId: "user-newest" },
    { said: "The dock overlaps", by: "agent", messageId: "user-newest" },
    { said: "Make the header blue", by: "agent", messageId: "user-newest" },
    { said: "calm the sidebar", by: "agent", messageId: "user-newest" },
    { said: "Check the nightly report", by: "agent", messageId: "user-newest" },
    { said: "Keep dark mode?", by: "agent", messageId: "user-newest" },
    { said: "Only in the editor", by: "user", messageId: "async-answer:theme" },
    { said: "Rename the export button", by: "user", messageId: "imported" },
    { said: "The user wants a calmer sidebar", by: "agent", messageId: "user-newest" },
  ])("saves $said unchanged as said by the $by, linked to $messageId", ({ said, by, messageId }) =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        const { key } = yield* harness.call("create_note", {
          said,
          title: "Not stored",
          body: "Nor this",
          threadId: ThreadId.make("thread-other"),
        });

        const note = yield* harness.store.get(key);
        expect(note.said).toBe(said);
        expect(note.body).not.toContain("Nor this");
        expect(note.title).not.toBe("Not stored");
        expect(note.flag).toBe(false);
        expect(note.source).toEqual({
          threadId: THREAD_ID,
          messageId,
          threadTitle: "Thread",
          at: expect.any(String),
          by,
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

  it.effect("names who wrote each note it lists and reads", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const theirs = yield* harness.call("create_note", { said: saidWords });
        const mine = yield* harness.call("create_note", { title: "Cut the invoice" });

        const { issues } = yield* harness.call("list_notes", {});
        expect(Object.fromEntries(issues.map((note) => [note.key, note.author]))).toEqual({
          [theirs.key]: "user",
          [mine.key]: "agent",
        });
        expect(yield* harness.call("read_issue", { key: theirs.key })).toMatchObject({
          author: "user",
        });
        expect(yield* harness.call("read_issue", { key: mine.key })).toMatchObject({
          author: "agent",
        });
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
        expect(note.source).toMatchObject({
          threadId: THREAD_ID,
          messageId: "user-first",
          by: "user",
        });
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

  it.effect.each([
    { from: "no project and no thread", scope: noteCli, params: {}, repository: null },
    {
      from: "a named project",
      scope: noteCli,
      params: { projectId: PROJECT_ID },
      repository: "T3Tools/T3Code",
    },
    {
      from: "a named thread",
      scope: noteCli,
      params: { threadId: THREAD_ID },
      repository: "T3Tools/T3Code",
    },
    {
      from: "the calling thread",
      scope: invocation(["issues"]),
      params: {},
      repository: "T3Tools/T3Code",
    },
  ])("files a note from $from under $repository", ({ scope, params, repository }) =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        const created = yield* harness.call(
          "create_note",
          { said: saidWords, ...params },
          ["issues"],
          scope,
        );

        expect(created.projectId).toBe(PROJECT_ID);
        expect((yield* harness.store.get(created.key)).repository).toBe(repository);
      }),
    ),
  );

  it.effect("lists nothing and refuses every change on a machine with no project", () =>
    scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness(undefined, undefined, "full-access", { projects: [] });
        const key = "2026-12-01-ab12cd34";

        expect(yield* harness.call("list_notes", {}, ["issues"], noteCli)).toEqual({
          issues: [],
          nextCursors: {},
          errors: [],
          notSearched: [],
          leftOut: 0,
          more: false,
        });
        const refusals = [
          yield* harness
            .call("create_note", { said: "lost" }, ["issues"], noteCli)
            .pipe(Effect.flip),
          yield* harness
            .call("edit_note", { key, title: "Lost" }, ["issues"], noteCli)
            .pipe(Effect.flip),
          yield* harness
            .call("set_issue_state", { key, state: "Closed" }, ["issues"], noteCli)
            .pipe(Effect.flip),
        ];
        for (const refusal of refusals) {
          expect(refusal).toMatchObject({
            _tag: "NoteError",
            reason: "invalid",
            detail: "RuCode has no project on that machine yet. Add one, then retry.",
          });
        }
        expect(yield* harness.noteFiles).toEqual([]);
      }),
    ),
  );

  describe("edit_note", () => {
    // A tracker scoped "NOTES" would take the edit if the note's tracker were not pinned.
    const binding = { tracker: LINEAR, scope: "NOTES" };

    it.effect("changes only the title, and keeps the body, the words and the history", () =>
      scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness(undefined, binding);
          const { key } = yield* harness.call("create_note", { said: saidWords });
          yield* harness.store.update(key, () => ({ status: "closed" }));
          const before = yield* harness.store.get(key);

          const edited = yield* harness.call(
            "edit_note",
            { key, title: "Sidebar goes blank" },
            ["issues"],
            noteCli,
          );

          expect(edited).toEqual({
            projectId: PROJECT_ID,
            tracker: "notes",
            host: "notes",
            scope: "notes",
            key,
          });
          expect(before.history).toHaveLength(2);
          expect(yield* harness.store.get(key)).toEqual({
            ...before,
            title: "Sidebar goes blank",
            updated: expect.any(String),
          });
        }),
      ),
    );

    it.effect("replaces the whole body and keeps the title", () =>
      scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness(undefined, binding);
          const { key } = yield* harness.call("create_note", { said: saidWords });
          const before = yield* harness.store.get(key);

          yield* harness.call("edit_note", { key, body: "Only on the phone." });

          expect(yield* harness.store.get(key)).toMatchObject({
            title: before.title,
            body: "Only on the phone.",
          });
        }),
      ),
    );

    it.effect.each([
      {
        refused: "an edit of nothing",
        params: {},
        scope: invocation(["issues"]),
        error: { _tag: "IssueOperationError", detail: "Nothing to change." },
      },
      {
        refused: "a read-only client",
        params: { title: "No" },
        scope: { ...noteCli, client: { ...noteCli.client!, access: "read-only" as const } },
        error: { _tag: "OrchestratorMcpFailure", code: "capability_denied" },
      },
    ])("refuses $refused and changes nothing", ({ params, scope, error }) =>
      scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const { key } = yield* harness.call("create_note", { said: saidWords });
          const before = yield* harness.store.get(key);

          const refusal = yield* harness
            .call("edit_note", { key, ...params }, ["issues"], scope)
            .pipe(Effect.flip);

          expect(refusal).toMatchObject(error);
          expect(yield* harness.store.get(key)).toEqual(before);
        }),
      ),
    );
  });

  describe("on linked machines", () => {
    it.effect("lists every machine's notes, newest first, each with where it lives", () =>
      scoped(
        Effect.gen(function* () {
          const { peers, calls } = makePeers(
            [linkTo("Laptop"), linkTo("Box")],
            ({ environmentId }) =>
              Effect.succeed(
                environmentId === LAPTOP
                  ? notesAnswer(
                      [
                        // The link that answered decides, not what the answer claims.
                        {
                          ...listedNote("laptop-b", LATER),
                          environmentId: HERE,
                          machine: "this machine",
                        },
                        listedNote("laptop-a", LATER),
                        listedNote("laptop-old", EARLIER),
                      ],
                      {},
                      [{ projectId: "project-there", message: "damaged: Could not be read." }],
                    )
                  : notesAnswer([listedNote("box-newest", "2099-01-03T00:00:00.000Z")]),
              ),
          );
          const harness = yield* makeHarness(undefined, undefined, "full-access", { peers });
          const { key } = yield* harness.call("create_note", { said: "here" });

          const filter = { state: "all", query: "e", limit: 7 } as const;
          const listed = yield* harness.call("list_notes", filter);

          expect(placed(listed.issues)).toEqual([
            ["box-newest", "environment-box", "Box"],
            ["laptop-b", LAPTOP, "Laptop"],
            ["laptop-a", LAPTOP, "Laptop"],
            [key, HERE, "this machine"],
            ["laptop-old", LAPTOP, "Laptop"],
          ]);
          expect(listed.nextCursors).toEqual({});
          expect(listed.errors).toEqual([
            {
              projectId: "project-there",
              environmentId: LAPTOP,
              message: "Laptop: damaged: Could not be read.",
            },
          ]);
          expect(listed.notSearched).toEqual([]);
          expect(calls).toEqual([
            { environmentId: LAPTOP, tool: "list_notes", params: filter },
            { environmentId: "environment-box", tool: "list_notes", params: filter },
          ]);
        }),
      ),
    );

    it.effect("names each machine it could not search, and still lists the others", () =>
      scoped(
        Effect.gen(function* () {
          const asked = yield* Deferred.make<void>();
          const { peers, calls } = makePeers(
            [
              linkTo("Limited", { access: "auto-accept-edits" }),
              linkTo("Expired", { status: "expired", lastError: "Not shown." }),
              linkTo("Off", { status: "unreachable", lastError: "Off did not answer at home." }),
              linkTo("Silent", { status: "unreachable" }),
              linkTo("Old"),
              linkTo("Broken"),
              linkTo("Late"),
              linkTo("Slow"),
            ],
            ({ environmentId }) => {
              switch (environmentId) {
                case "environment-old":
                  return Effect.fail(
                    failure(
                      "Pass projectId: this MCP client is not running inside a RuCode thread.",
                    ),
                  );
                case "environment-broken":
                  return Effect.fail(failure("The linked environment answered HTTP 400."));
                case "environment-late":
                  return Effect.sleep("9999 millis").pipe(
                    Effect.as(notesAnswer([listedNote("late", LATER)])),
                  );
                case "environment-slow":
                  return Effect.andThen(Deferred.succeed(asked, undefined), Effect.never);
                default:
                  return Effect.die(`called ${environmentId}`);
              }
            },
          );
          const harness = yield* makeHarness(undefined, undefined, "full-access", { peers });
          const { key } = yield* harness.call("create_note", { said: "here" });

          const listing = yield* harness.call("list_notes", {}).pipe(Effect.forkScoped);
          yield* Deferred.await(asked);
          yield* TestClock.adjust("9999 millis");
          yield* TestClock.adjust("1 millis");
          const listed = yield* Fiber.join(listing);

          expect(placed(listed.issues)).toEqual([
            ["late", "environment-late", "Late"],
            [key, HERE, "this machine"],
          ]);
          expect(listed.nextCursors).toEqual({});
          expect(listed.notSearched).toEqual([
            {
              environmentId: "environment-limited",
              machine: "Limited",
              reason: "Its link does not have full access.",
            },
            {
              environmentId: "environment-expired",
              machine: "Expired",
              reason: "Its link expired. Link it again.",
            },
            {
              environmentId: "environment-off",
              machine: "Off",
              reason: "Off did not answer at home.",
            },
            {
              environmentId: "environment-silent",
              machine: "Silent",
              reason: "It did not answer.",
            },
            {
              environmentId: "environment-old",
              machine: "Old",
              reason: "It runs an older RuCode version. Update it to search its notes.",
            },
            {
              environmentId: "environment-broken",
              machine: "Broken",
              reason: "The linked environment answered HTTP 400.",
            },
            {
              environmentId: "environment-slow",
              machine: "Slow",
              reason: "It did not answer within 10 seconds.",
            },
          ]);
          expect(calls.map((call) => call.environmentId).toSorted()).toEqual([
            "environment-broken",
            "environment-late",
            "environment-old",
            "environment-slow",
          ]);
        }),
      ),
    );

    it.effect("asks four machines at a time", () =>
      scoped(
        Effect.gen(function* () {
          let running = 0;
          let mostRunning = 0;
          const { peers } = makePeers(
            ["A", "B", "C", "D", "E", "F"].map((name) => linkTo(name)),
            () =>
              Effect.gen(function* () {
                mostRunning = Math.max(mostRunning, ++running);
                // Every machine asked together is counted before the first one answers.
                yield* Effect.yieldNow;
                running--;
                return notesAnswer([]);
              }),
          );
          const harness = yield* makeHarness(undefined, undefined, "full-access", { peers });
          yield* harness.call("list_notes", {});
          expect(mostRunning).toBe(4);
        }),
      ),
    );

    it.effect.each([
      { when: "the call came through a link", scope: overLink, params: {}, peers: noLinksAsked },
      {
        when: "a project is named",
        scope: invocation(["issues"]),
        params: { projectId: PROJECT_ID },
        peers: noLinksAsked,
      },
      {
        when: "a policy turns links off",
        scope: { ...invocation(["issues"]), linkedEnvironments: false },
        params: {},
        peers: noLinksAsked,
      },
      {
        when: "the caller may not use the links",
        scope: invocation(["issues"]),
        params: {},
        peers: makePeers(failure("It cannot use this environment's links."), () =>
          Effect.die("called another machine"),
        ).peers,
      },
    ])("lists only this machine's notes when $when", ({ scope, params, peers }) =>
      scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-notes-" });
          const harness = yield* makeHarness(folder, undefined, "full-access", { peers });
          const { key } = yield* harness.call("create_note", { said: "here" });
          const title = "x".repeat(20_000);
          yield* fs.writeFileString(
            path.join(folder, `${key}.md`),
            `---\ntitle: ${title}\n---\nhere\n`,
          );

          const listed = yield* harness.call("list_notes", params, ["issues"], scope);

          expect(placed(listed.issues)).toEqual([[key, scope.environmentId, "this machine"]]);
          expect(listed).toMatchObject({
            nextCursors: {},
            errors: [],
            notSearched: [],
            leftOut: 0,
            more: false,
          });
          expect(listed.issues[0]?.title).toBe(
            scope.client?.linked === true ? title : `${"x".repeat(199)}…`,
          );
        }),
      ),
    );

    const laptopCursor = `${LAPTOP}/notes notes`;

    it.effect("goes on only with the machines the cursors name, each with its own", () =>
      scoped(
        Effect.gen(function* () {
          const { peers, calls } = makePeers(
            [linkTo("Laptop"), linkTo("Box")],
            ({ environmentId, params }) =>
              Effect.succeed(
                environmentId !== LAPTOP
                  ? notesAnswer([listedNote("box", LATER)])
                  : params.cursors === undefined
                    ? notesAnswer([listedNote("laptop-1", LATER)], { "notes notes": "1" })
                    : notesAnswer([listedNote("laptop-2", EARLIER)]),
              ),
          );
          const harness = yield* makeHarness(undefined, undefined, "full-access", { peers });
          yield* harness.call("create_note", { said: "one" });
          yield* harness.call("create_note", { said: "two" });

          const first = yield* harness.call("list_notes", { limit: 1 });
          expect(first).not.toHaveProperty("leftOut");
          expect(first.more).toBe(true);
          expect(first.nextCursors).toEqual({
            "notes notes": expect.any(String),
            [laptopCursor]: "1",
          });
          const { [laptopCursor]: laptopNext, ...hereNext } = first.nextCursors;
          calls.length = 0;

          const laptop = yield* harness.call("list_notes", {
            limit: 1,
            cursors: { [laptopCursor]: laptopNext! },
          });
          expect(placed(laptop.issues)).toEqual([["laptop-2", LAPTOP, "Laptop"]]);
          expect(laptop.nextCursors).toEqual({});
          expect(calls).toEqual([
            {
              environmentId: LAPTOP,
              tool: "list_notes",
              params: { limit: 1, cursors: { "notes notes": "1" } },
            },
          ]);
          calls.length = 0;

          const here = yield* harness.call("list_notes", { limit: 1, cursors: hereNext });
          expect(here.issues.map((note) => note.machine)).toEqual(["this machine"]);
          expect(here.nextCursors).toEqual({});
          expect(calls).toEqual([]);
        }),
      ),
    );

    it.effect.each([
      {
        why: "does not answer",
        links: [linkTo("Laptop")],
        machine: "Laptop",
        reason: "Gone to sleep.",
        called: 1,
      },
      {
        why: "is off",
        links: [linkTo("Laptop", { status: "unreachable" })],
        machine: "Laptop",
        reason: "It did not answer.",
        called: 0,
      },
      { why: "is not linked now", links: [], machine: LAPTOP, reason: "Gone to sleep.", called: 1 },
      {
        why: "cannot be looked up",
        links: failure("The links could not be read."),
        machine: LAPTOP,
        reason: "The links could not be read.",
        called: 0,
      },
    ])("keeps the cursor of a machine that $why", ({ links, machine, reason, called }) =>
      scoped(
        Effect.gen(function* () {
          const { peers, calls } = makePeers(links, () => Effect.fail(failure("Gone to sleep.")));
          const harness = yield* makeHarness(undefined, undefined, "full-access", { peers });
          yield* harness.call("create_note", { said: "not asked for" });
          const cursors = { [laptopCursor]: "1" };

          expect(yield* harness.call("list_notes", { cursors })).toEqual({
            issues: [],
            nextCursors: cursors,
            errors: [],
            notSearched: [{ environmentId: LAPTOP, machine, reason }],
            more: true,
          });
          expect(calls).toHaveLength(called);
        }),
      ),
    );

    it.effect("says no linked machine was searched when the links cannot be listed", () =>
      scoped(
        Effect.gen(function* () {
          const { peers } = makePeers(failure("The links could not be read."), () =>
            Effect.die("called another machine"),
          );
          const harness = yield* makeHarness(undefined, undefined, "full-access", { peers });
          const { key } = yield* harness.call("create_note", { said: "kept here" });

          const listed = yield* harness.call("list_notes", {});

          expect(listed.linksNotListed).toBe("The links could not be read.");
          expect(listed.issues.map((note) => note.key)).toEqual([key]);
        }),
      ),
    );

    it.effect.each([
      { between: "the listed ones are closed", change: "close" },
      { between: "new ones are saved", change: "save" },
    ])("repeats and drops no note when $between between pages", ({ change }) =>
      scoped(
        Effect.gen(function* () {
          const { here, laptop } = yield* makeTwoMachines();
          const saved: Array<string> = [];
          for (const machine of [here, laptop]) {
            for (const said of ["one", "two", "three"]) {
              saved.push((yield* machine.call("create_note", { said })).key);
            }
          }

          const seen: Array<string> = [];
          let page = yield* here.call("list_notes", { limit: 1 });
          for (let pages = 1; ; pages += 1) {
            expect(pages).toBeLessThanOrEqual(3);
            seen.push(...page.issues.map((note) => note.key));
            if (Object.keys(page.nextCursors).length === 0) break;
            for (const note of page.issues) {
              const environmentId = note.environmentId!;
              if (change === "close") {
                yield* here.call("set_issue_state", {
                  environmentId,
                  key: note.key,
                  state: "Closed",
                });
              } else {
                yield* here.call("create_note", { said: "new", environmentId });
              }
            }
            page = yield* here.call("list_notes", { limit: 1, cursors: page.nextCursors });
          }

          expect(seen.toSorted()).toEqual(saved.toSorted());
        }),
      ),
    );

    /** One note on the laptop, and a file with the same key here. */
    const makeTwins = Effect.fn("makeTwins")(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const machines = yield* makeTwoMachines();
      const { key } = yield* machines.laptop.call("create_note", { said: saidWords });
      const twin = path.join(machines.here.folder, `${key}.md`);
      yield* fs.copyFile(path.join(machines.laptop.folder, `${key}.md`), twin);
      const text = yield* fs.readFileString(twin);
      const expectUnchangedHere = Effect.gen(function* () {
        expect(yield* machines.here.noteFiles).toEqual([`${key}.md`]);
        expect(yield* fs.readFileString(twin)).toBe(text);
      });
      return { ...machines, key, expectUnchangedHere };
    });

    it.effect("reads, edits, closes and reopens a note on its own machine only", () =>
      scoped(
        Effect.gen(function* () {
          const { here, laptop, calls, key, expectUnchangedHere } = yield* makeTwins();
          const target = { environmentId: LAPTOP, key };

          yield* here.call("edit_note", { ...target, title: "Edited there" });
          expect(yield* here.call("read_issue", target)).toMatchObject({
            key,
            title: "Edited there",
          });

          yield* here.call("set_issue_state", { ...target, state: "Closed", fixedBy: "4f2a9c1" });
          expect(yield* laptop.store.get(key)).toMatchObject({
            title: "Edited there",
            status: "closed",
            built: { url: "4f2a9c1", label: "4f2a9c1" },
          });

          yield* here.call("set_issue_state", { ...target, state: "Open" });
          expect((yield* laptop.store.get(key)).status).toBe("open");

          expect(calls.map((call) => [call.environmentId, call.tool])).toEqual([
            [LAPTOP, "edit_note"],
            [LAPTOP, "read_issue"],
            [LAPTOP, "set_issue_state"],
            [LAPTOP, "set_issue_state"],
          ]);
          yield* expectUnchangedHere;
        }),
      ),
    );

    it.effect("saves a note on the named machine only", () =>
      scoped(
        Effect.gen(function* () {
          const { here, laptop, key, expectUnchangedHere } = yield* makeTwins();

          const created = yield* here.call("create_note", {
            environmentId: LAPTOP,
            said: "the backup ran twice",
          });

          expect((yield* laptop.store.get(created.key)).said).toBe("the backup ran twice");
          expect((yield* laptop.noteFiles).toSorted()).toEqual(
            [`${key}.md`, `${created.key}.md`].toSorted(),
          );
          yield* expectUnchangedHere;
        }),
      ),
    );

    it.effect.each([
      ["create_note", { said: "written there" }],
      ["edit_note", { key: "note", title: "Changed there" }],
      ["set_issue_state", { key: "note", state: "Closed" }],
      ["comment_on_issue", { key: "note", body: "Said there" }],
      ["read_issue", { key: "note" }],
    ] as const)("refuses %s on another machine to a client refused it here", ([tool, params]) =>
      scoped(
        Effect.gen(function* () {
          const { peers, calls } = makePeers([linkTo("Laptop")], () =>
            Effect.die("called another machine"),
          );
          const harness = yield* makeHarness(undefined, undefined, "full-access", { peers });
          const approvalClient: McpInvocationContext.McpInvocationScope = {
            ...invocation(["orchestration"]),
            thread: undefined,
            client: { sessionId: "session", label: "Outside", access: "approval-required" },
          };

          const failed = yield* harness
            .call(
              tool,
              { environmentId: LAPTOP, ...params } as never,
              ["orchestration"],
              approvalClient,
            )
            .pipe(Effect.flip);

          expect(failed).toMatchObject({ code: "capability_denied" });
          expect(calls).toEqual([]);
        }),
      ),
    );

    it.effect.each([
      ["create_note", { said: "lost" }],
      ["edit_note", { title: "Lost" }],
      ["comment_on_issue", { body: "Lost" }],
      ["set_issue_state", { state: "Closed", fixedBy: "4f2a9c1" }],
    ] as const)(
      "fails %s with the machine's own failure, and changes nothing here",
      ([tool, change]) =>
        scoped(
          Effect.gen(function* () {
            const refusal = failure("Laptop did not answer. The call did not run there.");
            const { peers, calls } = makePeers([], () => Effect.fail(refusal));
            const harness = yield* makeHarness(undefined, undefined, "full-access", { peers });
            const { key } = yield* harness.call("create_note", { said: saidWords });
            const before = yield* harness.store.get(key);
            const params = tool === "create_note" ? change : { key, ...change };

            const failed = yield* harness
              .call(tool, { environmentId: LAPTOP, ...params } as never)
              .pipe(Effect.flip);

            expect(failed).toEqual(refusal);
            expect(calls).toEqual([{ environmentId: LAPTOP, tool, params }]);
            expect(yield* harness.store.get(key)).toEqual(before);
            expect(yield* harness.noteFiles).toEqual([`${key}.md`]);
          }),
        ),
    );
  });

  it("offers agents no tool that starts a thread from a note", () => {
    expect(Object.keys(IssuesToolkit.tools).toSorted()).toEqual([
      "comment_on_issue",
      "create_issue",
      "create_note",
      "edit_note",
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
