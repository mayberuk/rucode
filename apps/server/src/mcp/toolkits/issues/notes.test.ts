import {
  EnvironmentId,
  IssueTrackerKind,
  type IssueTrackerProjectBinding,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationProjectShell,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type {
  IssueTrackerApi,
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as NotesDriver from "@t3tools/issue-tracker-notes/server/driver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";

import * as ServerConfig from "../../../config.ts";
import * as IssueService from "../../../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../../../issue/IssueTrackerRegistry.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import { v2PullRequestThread } from "../../../orchestration-v2/testkit/pullRequestFixtures.ts";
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

const threadLayer = Layer.mergeAll(
  Layer.mock(Orchestrator.OrchestratorV2)({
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
  McpToolAccessTestkit.liveThreadsLayer,
);

/** The real issue service over a real notes folder, beside a git host that holds one issue. */
const makeHarness = Effect.fn("makeNotesToolkitHarness")(function* (
  notesDirectory?: string,
  binding?: IssueTrackerProjectBinding,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = notesDirectory ?? (yield* fs.makeTempDirectoryScoped({ prefix: "t3-notes-" }));
  const notes = yield* NotesDriver.make({ directory: Effect.succeed(folder) });
  const issueLayer = IssueService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        serverConfigLayer,
        projectLayer,
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
        Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
          list: () => Effect.succeed(new Map(binding ? [[PROJECT_ID, binding]] : [])),
        }),
        Layer.succeed(
          IssueTrackerRegistry.IssueTrackerRegistry,
          IssueTrackerRegistry.fromTrackers([github, linear, notes]),
        ),
      ),
    ),
  );
  const layerDependencies = Layer.mergeAll(issueLayer, projectLayer, threadLayer);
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
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof IssuesToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities)),
      Effect.provide(layerDependencies),
    );
  const noteFiles = fs
    .readDirectory(folder)
    .pipe(Effect.map((names) => names.filter((name) => name.endsWith(".md"))));
  const noteUrl = (key: string) =>
    path.toFileUrl(path.join(folder, `${key}.md`)).pipe(Effect.map((url) => url.href));
  return { call, noteFiles, noteUrl };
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

  it.each([
    ["create_issue", /RuCode Notes/u, /\bnotes scope\b/u],
    ["list_issues", /RuCode Notes/u, /\bnotes scope\b/u],
  ] as const)("%s names RuCode Notes and the notes scope", (name, product, scope) => {
    expect(IssuesToolkit.tools[name].description).toMatch(product);
    expect(IssuesToolkit.tools[name].description).toMatch(scope);
  });

  it.each([
    [
      "create_note",
      "Save a RuCode Note in a project: an idea, a finding or a follow-up to keep. Same as create_issue with scope notes.",
      false,
    ],
    ["list_notes", "List a project's RuCode Notes, newest updated first.", true],
  ] as const)("%s describes itself and declares whether it writes", (name, text, readonly) => {
    const tool = IssuesToolkit.tools[name];
    expect(tool.description).toBe(text);
    expect(Context.get(tool.annotations, Tool.Readonly)).toBe(readonly);
  });

  it.each([
    ["create_note", { title: "t".repeat(1024) }, true],
    ["create_note", { title: "t".repeat(1025) }, false],
    ["create_note", { title: "  " }, false],
    ["create_note", {}, false],
    ["create_note", { title: "t", body: "b".repeat(65_536) }, true],
    ["create_note", { title: "t", body: "b".repeat(65_537) }, false],
    ["list_notes", { limit: 1 }, true],
    ["list_notes", { limit: 0 }, false],
    ["list_notes", { limit: 100 }, true],
    ["list_notes", { limit: 101 }, false],
    ["list_notes", { query: "q".repeat(200) }, true],
    ["list_notes", { query: "q".repeat(201) }, false],
  ] as const)("%s checks its input (case %#)", (name, input, accepted) => {
    const decode = Schema.decodeUnknownOption(
      IssuesToolkit.tools[name].parametersSchema as Schema.Codec<unknown>,
    );
    expect(Option.isSome(decode(input))).toBe(accepted);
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
          body: "Send it on Friday",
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
});
