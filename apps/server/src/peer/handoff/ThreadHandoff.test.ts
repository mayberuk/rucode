// oxlint-disable effecttsgo/node-builtin-import -- each environment listens on a server of its own, which NodeHttpServer builds from node:http.
import * as NodeHttp from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AccountKey,
  AccountPoolKey,
  type AccountPoolBook,
  DEFAULT_KEEP,
  type ThreadAccountChoice,
  type AuthMcpClientAccess,
  CommandId,
  EnvironmentId,
  EventId,
  NodeId,
  linkOriginIsFenced,
  MessageId,
  EnvironmentHttpApi,
  type ExecutionEnvironmentDescriptor,
  OrchestratorMcpFailure,
  OrchestrationV2TurnItem,
  type OrchestrationV2ThreadProjection,
  type Project,
  type TaskFolder,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";
import * as Semaphore from "effect/Semaphore";
import * as PoolConversionRun from "../../accounts/pools/poolConversionRun.ts";
import * as AccountPoolStore from "../../accounts/pools/AccountPoolStore.ts";
import * as LinkUsageHttp from "../linkUsageHttp.ts";
import * as UsageFederation from "../../usage/ledger/UsageFederation.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../../assets/AttachmentUpload.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../../auth/http.ts";
import * as McpOAuth from "../../auth/McpOAuth.ts";
import * as McpOAuthHttp from "../../auth/mcpOAuthHttp.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { addNews } from "../../orchestration-v2/ThreadNewsStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../../testkit/CapturingCodexAdapter.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as PeerHttp from "../http.ts";
import * as PeerClientPairing from "../PeerClientPairing.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment } from "../PeerLinks.testkit.ts";
import * as PeerMcpClient from "../PeerMcpClient.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

// A thread on the laptop moves to the box: both are real orchestrators, the
// box behind its real /mcp, OAuth and upload route, the laptop linked to it,
// and both with a real clone of the same repository. The thread arrives with
// its conversation and its git work, and only one copy stays live.

const laptop = descriptorOf("environment-laptop", "Laptop", { threadAccountChoice: true });
const box = descriptorOf("environment-box", "Box", { threadAccountChoice: true });
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ThreadHandoff.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout),
    Effect.orDie,
  );

/** An origin and the laptop's and the box's clones of it. */
const makeRepos = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(seed);
  yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* git(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
  yield* git(seed, ["add", "."]);
  yield* git(seed, ["commit", "--quiet", "-m", "start"]);
  yield* git(seed, ["remote", "add", "origin", origin]);
  yield* git(seed, ["push", "--quiet", "origin", "main"]);
  const laptopRepo = path.join(root, "laptop");
  const boxRepo = path.join(root, "box");
  yield* git(root, ["clone", "--quiet", origin, laptopRepo]);
  yield* git(root, ["clone", "--quiet", origin, boxRepo]);
  // A local remote names no repository to match on, so each clone knows the origin by a
  // forge address that git rewrites to the local one.
  const forgeUrl = "https://github.com/acme/handoff-app.git";
  for (const repo of [laptopRepo, boxRepo]) {
    yield* git(repo, ["remote", "set-url", "origin", forgeUrl]);
    yield* git(repo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
  }
  return { root, laptopRepo, boxRepo, origin, forgeUrl };
});

const projectAt = (id: string, workspaceRoot: string): Project => ({
  id: ProjectId.make(id),
  title: "app",
  workspaceRoot,
  // Blank, as a cold enrichment cache leaves it: both sides resolve the
  // clones' shared origin themselves.
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deletedAt: null,
});

/** Seeds `projects` into the environment's real ProjectStore so ProjectService resolves them. */
const seedProjects = (projects: ReadonlyArray<Project>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      yield* Effect.forEach(projects, (project, index) =>
        store.apply({
          sequence: index + 1,
          eventId: EventId.make(`seed-project:${project.id}`),
          aggregateKind: "project",
          aggregateId: project.id,
          occurredAt: project.createdAt,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId: project.id,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            defaultModelSelection: project.defaultModelSelection,
            scripts: project.scripts,
            ...(project.trackedFolders === undefined
              ? {}
              : { trackedFolders: project.trackedFolders }),
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
          },
        }),
      );
    }),
  ).pipe(Layer.provide(ProjectStore.layer));

/** What each test runs on: git and Node. Each environment listens on a server of its own. */
const layerTestHost = VcsProcess.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/**
 * In memory, or in `file` so that building the same layer again over it is a restart. Each
 * database gets a file of its own: two clients writing one file would contend for its lock.
 */
const layerDatabase = (file: string | undefined) =>
  file === undefined
    ? SqlitePersistence.layerMemory
    : SqlitePersistence.layerFromPath(file).pipe(Layer.provide(NodeServices.layer));

/** A real orchestrator with a capturing provider, on `databaseFile` or in memory. */
const layerOrchestration = (
  name: string,
  workspace: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  options: {
    readonly holdTurn?: Effect.Effect<void> | undefined;
    readonly databaseFile: string | undefined;
  },
) => {
  const database = layerDatabase(options.databaseFile);
  const layerStores = Layer.mergeAll(
    database,
    EventStore.layer.pipe(Layer.provideMerge(database)),
    ProjectionStore.layer.pipe(Layer.provideMerge(database)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    {
      name,
      runtimePolicyOverride: {
        cwd: workspace,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      },
    },
    ProviderAdapterRegistry.layerSingle(
      makeCapturingCodexAdapter(captured, {
        response: `${name} replied.`,
        modelSelection,
        ...(options.holdTurn === undefined ? {} : { holdTurn: options.holdTurn }),
      }),
    ),
    { databaseLayer: database },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(database))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

class EnvironmentApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .add(EnvironmentHttpApi.groups.peerLink) {}

/**
 * `servePeer` from the peer testkit, with its sessions kept in `stateDir` and listening on
 * `port`: a link made to it still holds once it is built again there.
 */
const serve = <E, R, E2, R2, E3>(input: {
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly tools: Layer.Layer<never, E, R>;
  readonly routes: Layer.Layer<never, E2, R2>;
  readonly config: Layer.Layer<ServerConfig.ServerConfig, E3>;
  readonly databaseFile: string | undefined;
  readonly port: number;
}) =>
  Effect.gen(function* () {
    const authContext = yield* EnvironmentAuth.layer.pipe(
      Layer.provideMerge(ManagedPolicy.layerTest()),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provide(layerDatabase(input.databaseFile)),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerEnvironment.layerIdentity),
      Layer.provideMerge(input.config),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.fresh,
      Layer.build,
    );
    const layerEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(input.descriptor.environmentId),
      getDescriptor: Effect.succeed(input.descriptor),
    });
    const layerRoutes = Layer.mergeAll(
      HttpApiBuilder.layer(EnvironmentApi).pipe(
        Layer.provide(
          McpOAuthHttp.layerWithLinkState(() => Effect.succeed({ linked: false })).pipe(
            Layer.provide(McpOAuth.layer),
          ),
        ),
        Layer.provide(PeerHttp.layer.pipe(Layer.provide(PeerClientPairing.layerIssuer))),
        Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
      ),
      McpHttpServer.layerMcpTransport(input.tools).pipe(
        Layer.provide(McpSessionRegistryTestkit.layer),
        Layer.provide(McpOAuth.layerMcpClientAuthenticator),
      ),
      input.routes,
    ).pipe(Layer.provide(layerEnvironment), Layer.provide(Layer.succeedContext(authContext)));
    const listening = yield* HttpRouter.serve(layerRoutes, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(() => NodeHttp.createServer(), {
          port: input.port,
          host: "127.0.0.1",
        }),
      ),
      Layer.provide(Layer.succeedContext(authContext)),
      Layer.fresh,
      Layer.build,
    );
    const address = Context.get(listening, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
    return {
      url: `http://127.0.0.1:${address.port}`,
      port: address.port,
      auth: Context.get(authContext, EnvironmentAuth.EnvironmentAuth),
    };
  });

/** Wraps forwarding so the first `lost` import replies never arrive, after the import ran there. */
const layerLosingImportReplies = (
  lost: Ref.Ref<number>,
  firstFailure?: OrchestratorMcpFailure,
  stopBeforeContinuation = false,
) =>
  Layer.effect(
    PeerForwarding.PeerForwarding,
    Effect.gen(function* () {
      const peer = yield* PeerForwarding.PeerForwarding;
      return PeerForwarding.PeerForwarding.of({
        ...peer,
        call: (scope, tool, environmentId, input) => {
          if (firstFailure && tool.name === "t3_thread_import") {
            expect(environmentId).toBe(box.environmentId);
            expect(input).toMatchObject({
              source: { environmentId: laptop.environmentId, threadId },
              account: {
                poolId: custom,
                poolOwner: "personal",
                choice: { _tag: "automatic" },
                acceptedCrossings: [],
              },
            });
            if (firstFailure.message.includes('"news"')) {
              expect(input).toHaveProperty("news");
              if (firstFailure.message.includes('"group"')) expect(input).toHaveProperty("group");
            }
            const failure = firstFailure;
            firstFailure = undefined;
            return Effect.fail(failure);
          }
          const send =
            stopBeforeContinuation &&
            tool.name === "t3_thread_import" &&
            typeof input === "object" &&
            input !== null
              ? Ref.get(lost).pipe(
                  Effect.flatMap((count) =>
                    peer.call(
                      scope,
                      tool,
                      environmentId,
                      count > 0 ? { ...input, continuationPrompt: undefined } : input,
                    ),
                  ),
                )
              : peer.call(scope, tool, environmentId, input);
          return send.pipe(
            Effect.tap(() =>
              tool.name === "t3_thread_import"
                ? Ref.getAndUpdate(lost, (count) => Math.max(0, count - 1)).pipe(
                    Effect.flatMap((count) =>
                      count > 0
                        ? Effect.fail(
                            new OrchestratorMcpFailure({
                              code: "orchestration_error",
                              message: "The linked environment stopped answering.",
                            }),
                          )
                        : Effect.void,
                    ),
                  )
                : Effect.void,
            ),
          );
        },
      });
    }),
  ).pipe(Layer.provide(PeerForwarding.layer));

const layerPausingFirstPack = (pause: Effect.Effect<void>) =>
  Layer.effect(
    HandoffGit.HandoffGit,
    Effect.gen(function* () {
      const handoffGit = yield* HandoffGit.HandoffGit;
      const first = yield* Ref.make(true);
      return HandoffGit.HandoffGit.of({
        ...handoffGit,
        pack: (input) =>
          Ref.getAndSet(first, false).pipe(
            Effect.flatMap((paused) => (paused ? pause : Effect.void)),
            Effect.andThen(handoffGit.pack(input)),
          ),
      });
    }),
  ).pipe(Layer.provide(HandoffGit.layer));

const personal = AccountPoolKey.make("codex:personal");
const company = AccountPoolKey.make("codex:org:acme");
const custom = AccountPoolKey.make("custom");
const login = AccountKey.make("personal-login");
const work = AccountKey.make("work-login");
const stamp = { at: 1, by: laptop.environmentId };
const book: AccountPoolBook = {
  ...emptyPoolBook(),
  pools: [personal, company, custom].map((id) => ({
    id,
    provider: "codex",
    existence: { stamp, removed: false, replacedBy: null },
    settings: {
      name: null,
      owner: id === company ? "org:acme" : "personal",
      stamp,
      keep: DEFAULT_KEEP,
      switchAutomatically: true,
    },
  })),
  accounts: [login, work].map((key) => ({
    key,
    provider: "codex",
    kind: "plan",
    owner: key === login ? "personal" : "org:acme",
    existence: { stamp, removed: false },
    settings: { stamp, name: null, icon: "house", color: "#abcdef" },
  })),
  instances: [laptop, box].map(({ environmentId }) => ({
    environmentId,
    instanceId: modelSelection.instanceId,
    accountKey: environmentId === laptop.environmentId ? login : work,
    poolId: environmentId === laptop.environmentId ? personal : company,
    sharesLoginOf: null,
    stamp,
  })),
};

const usageRoute = (environmentId: EnvironmentId, keys: readonly AccountKey[]) =>
  LinkUsageHttp.layer.pipe(
    Layer.provide(
      Layer.succeed(UsageFederation.UsageFederation, {
        read: (input) => {
          expect(input).toEqual({ reach: "machine", request: { _tag: "accounts" } });
          const asOf = DateTime.makeUnsafe(1000);
          return Effect.succeed({
            asOf,
            machines: [],
            partial: false,
            answers: [
              {
                environmentId,
                asOf,
                status: { state: "ready", reason: null, lastIngestAt: null, otelReceiver: "off" },
                body: {
                  _tag: "accounts",
                  result: [
                    {
                      accountKey: login,
                      providerInstanceIds: [ProviderInstanceId.make("other")],
                      windows: [],
                      limitedUntil: null,
                      activeSessions: 0,
                      lastReadingAt: null,
                    },
                    ...keys.map((accountKey) => ({
                      accountKey,
                      providerInstanceIds: [modelSelection.instanceId],
                      windows: [],
                      limitedUntil: null,
                      activeSessions: 0,
                      lastReadingAt: null,
                    })),
                  ],
                },
              },
            ],
          });
        },
      }),
    ),
  );

interface EnvironmentOptions {
  readonly book?: AccountPoolBook;
  readonly usage?: readonly AccountKey[];
  readonly firstImportFailure?: OrchestratorMcpFailure | undefined;
  /** The temp directory the test works in; the environment keeps its state under it. */
  readonly root: string;
  readonly repo: string;
  readonly captured: Ref.Ref<ReadonlyArray<CapturedTurn>>;
  /** Its projects; one at `repo`, `project:<name>`, by default. */
  readonly projects?: ReadonlyArray<Project>;
  /** Holds each turn open until this completes. */
  readonly holdTurn?: Effect.Effect<void>;
  /** While positive, an import reply is lost after the import ran there, and it counts down. */
  readonly lostImportReplies?: Ref.Ref<number> | undefined;
  readonly stopBeforeContinuation?: boolean;
  /** Runs before the first move is packaged, so a test can act mid-move. */
  readonly pauseFirstPack?: Effect.Effect<void>;
  /**
   * Keeps its databases on disk under `root`. Built again with the same `root` and the `port`
   * it listened on, it is the same environment after a restart, and its links still hold.
   */
  readonly durable?: boolean;
  readonly port?: number;
  readonly taskFolder?: TaskFolder;
  readonly afterSettleReadsTurns?: Effect.Effect<void>;
}

/**
 * An environment as a server runs it: a real orchestrator, its real tools on a real /mcp
 * with uploads, links of its own, and the ThreadHandoff that moves its threads.
 */
const makeEnvironment = (descriptor: ExecutionEnvironmentDescriptor, options: EnvironmentOptions) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const name = descriptor.label.toLowerCase();
    const stateDir = path.join(options.root, `${name}-state`);
    const databaseFile = (database: string) =>
      options.durable === true ? path.join(stateDir, `${database}.sqlite`) : undefined;
    const layerConfig = ServerConfig.layerTest(process.cwd(), stateDir).pipe(
      Layer.provide(NodeServices.layer),
    );
    // Uploads are signed, stored and read with the environment's own secrets and directories.
    const layerSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(NodeServices.layer),
    );
    const core = yield* Layer.merge(
      layerOrchestration(name, options.repo, options.captured, {
        holdTurn: options.holdTurn,
        databaseFile: databaseFile("orchestration"),
      }),
      VcsProcess.layer,
    ).pipe(
      Layer.provide(NodeCrypto.layer),
      Layer.provide(layerSecrets),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const layerCore = Layer.succeedContext(core);
    // One signer for the tool that signs an upload URL and the route that checks it.
    const layerUploads = Layer.succeedContext(
      yield* Layer.mergeAll(AssetSigner.layer, DocumentText.layer).pipe(
        Layer.provide(layerSecrets),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.build,
      ),
    );
    const linksFile = databaseFile("links");
    const linking = yield* layerLinkingEnvironment(
      descriptor,
      layerSecrets,
      linksFile === undefined ? SqlitePersistence.layerMemory : layerDatabase(linksFile),
    ).pipe(Layer.build);
    // Never the developer's own open initiatives: they would hold real checkouts.
    const initiativesDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-handoff-initiatives-",
    });
    const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(
        Layer.effect(
          AccountPoolStore.AccountPoolStore,
          Effect.gen(function* () {
            const storage = yield* PoolConversionRun.open();
            const { service } = yield* AccountPoolStore.open({
              environmentId: descriptor.environmentId,
              changes: yield* Semaphore.make(1),
              storage,
              registry: () => storage.initial,
              saveRegistry: () => Effect.die("Unexpected registry write"),
              onRestore: () => Effect.die("Unexpected restore"),
            });
            if (options.book) yield* service.merge(options.book);
            return service;
          }),
        ),
      ),
      Layer.provideMerge(
        seedProjects(options.projects ?? [projectAt(`project:${name}`, options.repo)]),
      ),
      // The links' own database stays out: the environment keeps its threads and projects in core's.
      Layer.provideMerge(
        Layer.succeedContext(
          Context.pick(
            PeerLinks.PeerLinks,
            PeerMcpClient.PeerMcpClient,
            ServerEnvironment.ServerEnvironment,
          )(linking),
        ),
      ),
      Layer.provideMerge(layerCore),
      Layer.provideMerge(layerSecrets),
      Layer.provideMerge(
        Layer.succeed(HostProcess.Environment, {
          ...process.env,
          DISPATCH_INITIATIVES_ROOT: initiativesDir,
        }),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerAttachmentToolkit,
    ).pipe(
      // Shares its upload owners with the attachment toolkit, as the server does.
      Layer.provide(HandoffImport.layer.pipe(Layer.provide(HandoffGit.layer))),
      Layer.provide(layerSupport),
      Layer.provide(layerUploads),
      Layer.provide(NodeCrypto.layer),
    );
    const served = yield* serve({
      descriptor,
      tools,
      routes: Layer.merge(
        ServerHttp.layerAttachmentUploadRoute,
        options.usage ? usageRoute(descriptor.environmentId, options.usage) : Layer.empty,
      ),
      config: layerConfig,
      databaseFile: databaseFile("auth"),
      port: options.port ?? 0,
    }).pipe(Effect.provide(Layer.merge(layerCore, layerUploads)));

    const afterSettleReadsTurns = options.afterSettleReadsTurns;
    const threadsHere =
      afterSettleReadsTurns === undefined
        ? Layer.empty
        : Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.gen(function* () {
              const threads = yield* ThreadManagement.ThreadManagementService;
              return ThreadManagement.ThreadManagementService.of({
                ...threads,
                getThreadRecords: (id, kinds, query) => {
                  const read: ReadonlyArray<string> = kinds;
                  return threads
                    .getThreadRecords(id, kinds, query)
                    .pipe(
                      Effect.tap(() =>
                        read.includes("runs") && read.includes("messages")
                          ? afterSettleReadsTurns
                          : Effect.void,
                      ),
                    );
                },
              });
            }),
          ).pipe(Layer.provide(layerCore));
    const { taskFolder } = options;
    const layerTaskFolders =
      taskFolder === undefined
        ? Layer.empty
        : Layer.effect(
            TaskFolders.TaskFolders,
            Effect.map(TaskFolders.TaskFolders, (real) =>
              TaskFolders.TaskFolders.of({
                ...real,
                find: (target) =>
                  Effect.succeed(target.startsWith(taskFolder.root) ? taskFolder : null),
              }),
            ),
          );
    const here = yield* ThreadHandoff.layer.pipe(
      Layer.provideMerge(
        options.lostImportReplies === undefined
          ? PeerForwarding.layer
          : layerLosingImportReplies(
              options.lostImportReplies,
              options.firstImportFailure,
              options.stopBeforeContinuation,
            ),
      ),
      Layer.provide(
        options.pauseFirstPack === undefined
          ? HandoffGit.layer
          : layerPausingFirstPack(options.pauseFirstPack),
      ),
      Layer.provide(layerTaskFolders),
      Layer.provide(threadsHere),
      Layer.provide(layerSupport),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(NodeServices.layer),
      Layer.fresh,
      Layer.build,
    );
    return {
      ...served,
      initiativesDir,
      sink: Context.get(core, EventSink.EventSinkV2),
      sql: Context.get(core, SqlClient.SqlClient),
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      threads: Context.get(core, ThreadManagement.ThreadManagementService),
      settings: Context.get(core, ServerSettings.ServerSettingsService),
      links: Context.get(linking, PeerLinks.PeerLinks),
      handoff: Context.get(here, ThreadHandoff.ThreadHandoff),
    };
  });

type Environment = Effect.Success<ReturnType<typeof makeEnvironment>>;

/** Links `from` to `to` with a fresh pairing code from `to`. */
const link = (from: Environment, to: Environment, access: AuthMcpClientAccess) =>
  to.auth
    .issuePairingCredential()
    .pipe(
      Effect.flatMap((pairing) =>
        from.links.link({ url: to.url, pairingCode: pairing.credential, access }),
      ),
    );

const threadId = ThreadId.make("thread:laptop-login");

/** The thread's projection once `done` holds, read after each of its events. */
const until = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: ThreadId,
  done: (projection: OrchestrationV2ThreadProjection) => boolean,
) =>
  orchestrator.streamStoredEvents.pipe(
    Stream.filter((stored) => stored.event.threadId === id),
    Stream.mapEffect(() => orchestrator.getThreadProjection(id)),
    Stream.filter(done),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.orDie,
  );

const idle = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  until(
    orchestrator,
    id,
    (projection) =>
      projection.runs.length > 0 &&
      projection.runs.every(
        (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
      ),
  );

/** The laptop's thread, on the laptop's checkout, before any turn. */
const createThread = (
  laptopEnv: { readonly orchestrator: Orchestrator.OrchestratorV2["Service"] },
  laptopRepo: string,
  id = threadId,
) =>
  laptopEnv.orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:create:${id}`),
    threadId: id,
    projectId: ProjectId.make("project:laptop"),
    title: "Flaky login test",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: laptopRepo,
  });

/** The laptop's thread: one finished turn about the bug, on the laptop's checkout. */
const seedThread = (
  laptopEnv: { readonly orchestrator: Orchestrator.OrchestratorV2["Service"] },
  laptopRepo: string,
) =>
  Effect.gen(function* () {
    yield* createThread(laptopEnv, laptopRepo);
    yield* laptopEnv.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:laptop-login"),
      threadId,
      messageId: MessageId.make("message:laptop-login:1"),
      text: "LAPTOP_QUESTION: why does the login test flake?",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* idle(laptopEnv.orchestrator, threadId);
  });

it.live("finishes the original thread move after disconnecting during packaging", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const packaging = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        pauseFirstPack: Deferred.succeed(packaging, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        ),
      });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);

      const request = yield* a.handoff
        .start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(packaging);
      const source = yield* a.orchestrator.getThreadProjection(threadId);
      // A WebSocket disconnect interrupts its outstanding request.
      const disconnect = yield* Fiber.interrupt(request).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(disconnect);

      const after = yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "departed",
      );
      expect(after.thread.handoff?.handoffId).toBe(source.thread.handoff?.handoffId);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const movedNews = (waiting: boolean): NonNullable<Parameters<typeof addNews>[3]> => {
  const at = "2026-10-02T12:06:00Z";
  const subject = "example.org/acme/app#7";
  return {
    waiting: waiting
      ? [
          {
            item: {
              subject,
              happeningKey: "comment-7",
              sentence: "reviewer commented",
              link: "https://example.org/acme/app/pull/7",
              happenedAt: at,
              detail: {
                number: 7,
                kind: "remarks",
                outcome: "updated",
                summary: "new comments",
                startedAt: at,
                headSha: null,
              },
            },
            tries: 1,
            nextTry: 0,
            uncertain: true,
          },
        ]
      : [],
    told: [{ subject, happeningKey: "comment-1", finishedAt: 100 }],
  };
};
it.live.each([
  { group: false, waiting: false },
  { group: true, waiting: false },
  { group: true, waiting: true },
])("an older importer refuses news, group $group and pending $waiting", ({ group, waiting }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured,
        book,
        lostImportReplies: yield* Ref.make(0),
        firstImportFailure: new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Invalid parameters for tool 't3_thread_import': Unknown argument${group ? 's "group", "news"' : ' "news"'}. Accepted arguments: source.`,
        }),
      });
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured, book });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* choose(a, { _tag: "automatic" });
      if (group) {
        const { thread } = yield* a.orchestrator.getThreadProjection(threadId);
        yield* a.sink.write({
          events: [
            {
              type: "thread.metadata-updated",
              id: EventId.make("set-group"),
              threadId,
              occurredAt: thread.updatedAt,
              payload: { ...thread, group: { id: "example", name: "Example" } },
            },
          ],
        });
      }
      yield* addNews(a.sql, threadId, [], movedNews(waiting));
      const start = a.handoff.start({ threadId, environmentId: box.environmentId });
      if (waiting) {
        expect((yield* Effect.flip(start)).message).toContain("Update RuCode on the other machine");
        expect(yield* a.sql`SELECT 1 FROM thread_news WHERE state='waiting'`).toHaveLength(1);
        expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(0);
      } else {
        const move = yield* start;
        if (move.state !== "departed") throw new Error("Move did not land");
        expect(
          yield* b.sql`SELECT 1 FROM thread_news WHERE thread_id=${move.threadId}`,
        ).toHaveLength(0);
        expect((yield* b.orchestrator.getThreadProjection(move.threadId)).thread.group).toBeFalsy();
      }
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { lost: 0, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: true },
])(
  "a thread moves with its conversation and work after $lost lost import replies (checkout removed: $checkoutRemoved)",
  ({ lost, checkoutRemoved }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: boxTurns });
        const dropped = yield* Ref.make(lost);
        const a = yield* makeEnvironment(laptop, {
          root,
          repo: laptopRepo,
          captured: laptopTurns,
          lostImportReplies: dropped,
        });
        yield* link(a, b, "full-access");
        yield* seedThread(a, laptopRepo);

        yield* addNews(a.sql, threadId, [], movedNews(true));

        // The thread's work on the laptop: an unpushed commit, then uncommitted edits.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "unpushed fix"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 3;\n",
        );
        yield* fileSystem.writeFileString(path.join(laptopRepo, "notes.md"), "# findings\n");

        expect((yield* a.handoff.options(threadId)).options).toEqual([
          {
            environmentId: box.environmentId,
            label: "Box",
            projectId: "project:box",
            reason: null,
          },
        ]);
        const start = a.handoff.start({ threadId, environmentId: box.environmentId });
        if (lost > 0) {
          yield* Effect.flip(start);
          const before = yield* a.orchestrator.getThreadProjection(threadId);
          expect(before.thread.handoff?.state).toBe("departing");
          if (checkoutRemoved) {
            expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(1);
            yield* fileSystem.remove(laptopRepo, { recursive: true });
          }
          yield* a.handoff.settle(threadId);
        } else {
          yield* start;
        }
        const source = yield* a.orchestrator.getThreadProjection(threadId);
        const moved = source.thread.handoff;
        expect(moved?.state).toBe("departed");
        if (moved?.state !== "departed") return;

        const rows =
          yield* b.sql`SELECT happening_key,state,uncertain FROM thread_news WHERE thread_id=${moved.threadId} ORDER BY happening_key`;
        expect(rows).toEqual([
          { happening_key: "comment-1", state: "told", uncertain: 0 },
          { happening_key: "comment-7", state: "waiting", uncertain: 1 },
        ]);
        expect(yield* a.sql`SELECT 1 FROM thread_news WHERE thread_id=${threadId}`).toHaveLength(0);
        // On the box: the thread, its history, its first run with that context.
        const there = yield* idle(b.orchestrator, moved.threadId);
        expect(there.thread.historyOrigin).toBe("v1_import");
        expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(
          true,
        );
        const [firstTurn] = yield* Ref.get(boxTurns);
        expect(firstTurn?.text).toContain("LAPTOP_QUESTION");
        expect(firstTurn?.text).toContain("Continue where it left off.");
        // ...in a new worktree on the branch, with the commit and the edits.
        const worktree = there.thread.worktreePath!;
        expect(there.thread.branch).toBe("fix/login");
        expect((yield* git(worktree, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed fix");
        expect(yield* fileSystem.readFileString(path.join(worktree, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(worktree, "notes.md"))).toBe(
          "# findings\n",
        );

        // On the laptop: read-only, pointing at the box.
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "departed", threadId: moved.threadId });
        const refused = yield* a.orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:send:after-move"),
            threadId,
            messageId: MessageId.make("message:after-move"),
            text: "Still here?",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(Effect.flip);
        expect(refused.message).toBe("This thread moved to Box. Continue it there.");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread whose subagents were stopped moves with their task and their work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        holdTurn: Queue.take(releases),
      });
      yield* link(a, b, "full-access");
      const seeding = yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
      const asked = (yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      )).runs.at(-1)!;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:delegate:laptop-login"),
        parentThreadId: threadId,
        parentRunId: asked.id,
        parentNodeId: asked.rootNodeId!,
        task: "SUBAGENT_TASK: bisect the flake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      // The thread's own turn ends; its subagent is still at work.
      yield* Queue.offer(releases, undefined);
      yield* Fiber.join(seeding);
      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("subagents are still working");

      // Dispose before stopping so the completion cannot wake the parent during the move.
      const [task] = (yield* a.orchestrator.getThreadProjection(threadId)).subagents;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("command:delegate:laptop-login:dispose"),
        parentThreadId: threadId,
        taskId: task!.id,
      });
      yield* a.threads.stopDelegatedTasks({
        threadId,
        commandId: CommandId.make("command:delegate:laptop-login:stop"),
      });
      // The subagent worked in a checkout of its own, and left a file there.
      const child = task!.childThreadId!;
      const own = path.join(root, "laptop-subagent");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "sub/bisect", own]);
      // Only the subagent branch uses LFS.
      yield* fileSystem.writeFileString(
        path.join(own, "asset.bin"),
        `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
      );
      yield* git(own, ["add", "asset.bin"]);
      yield* git(own, ["commit", "--quiet", "-m", "Add LFS asset"]);
      yield* git(own, ["push", "--quiet", "--no-verify", "origin", "HEAD"]);
      yield* fileSystem.writeFileString(path.join(own, "bisect.md"), "# first bad commit\n");
      yield* a.orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:delegate:laptop-login:checkout"),
        threadId: child,
        branch: "sub/bisect",
        worktreePath: own,
      });
      const [stopped] = (yield* until(a.orchestrator, threadId, (projection) =>
        ["cancelled", "interrupted"].includes(projection.subagents[0]?.status ?? ""),
      )).subagents;
      // The newest result alone exceeds one report chunk. Older reports exhaust both budgets.
      const newest = "結果".repeat(3900) + " NEWEST_RESULT";
      yield* a.sink.write({
        events: [
          {
            type: "message.updated",
            threadId,
            runId: asked.id,
            id: EventId.make("event:laptop:answer"),
            occurredAt: stopped!.updatedAt,
            payload: {
              id: MessageId.make("message:laptop:answer"),
              threadId,
              runId: asked.id,
              nodeId: asked.rootNodeId,
              role: "assistant",
              text: "LAPTOP_ANSWER: retry race. " + "trace ".repeat(1000),
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: stopped!.updatedAt,
              updatedAt: stopped!.updatedAt,
            },
          },
          {
            type: "subagent.updated",
            threadId,
            id: EventId.make("event:report:latest"),
            occurredAt: stopped!.updatedAt,
            payload: { ...stopped!, startedAt: stopped!.updatedAt, result: newest },
          },
          ...Array.from({ length: 21 }, (_, index) => ({
            type: "subagent.updated" as const,
            threadId,
            id: EventId.make(`event:report:${index}`),
            occurredAt: stopped!.updatedAt,
            payload: {
              ...stopped!,
              id: NodeId.make(`node:report:${index}`),
              childThreadId: null,
              startedAt: null,
              origin: "provider_native" as const,
              status: "completed" as const,
              prompt: `Check log ${index} for retries`,
              result: `LOG_RESULT ${index} found retries ` + "x".repeat(7900),
            },
          })),
        ],
      });
      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* idle(b.orchestrator, moved.threadId);
      const reports = there.messages.find((message) =>
        message.text.includes("Task: SUBAGENT_TASK: bisect the flake"),
      );
      expect(reports?.role).toBe("assistant");
      expect(reports?.text).toContain("(interrupted)");
      const branch = `t3code/moved/${moved.handoffId.slice(0, 8)}/1-sub-bisect`;
      expect(there.thread.movedSubagentBranches).toEqual([branch]);
      const first = (yield* Ref.get(turns)).find((turn) => turn.threadId === moved.threadId);
      expect(first?.text).toContain(`${branch} (Git LFS pointers)`);
      expect(first?.text).toContain("LFS endpoint already trusted on this machine");
      expect(first?.text).toContain("LOG_RESULT");
      expect(first?.text).toContain("SUBAGENT_TASK");
      expect(first?.text).toContain("NEWEST_RESULT");
      expect(first?.text).toContain("LAPTOP_QUESTION");
      expect(first?.text).toContain("LAPTOP_ANSWER");
      const summary = there.contextHandoffs[0]?.summaryText;
      expect(summary).toContain("LAPTOP_QUESTION");
      expect(summary).toContain("LAPTOP_ANSWER");
      const history = there.messages.map((message) => message.text).join("\n");
      expect(history).toContain("Check log 0 for retries");
      expect(history).toContain("LOG_RESULT 0 found retries");
      expect(reports?.text).toContain(`here as the branch ${branch}, whose last commit holds`);
      expect((yield* git(boxRepo, ["show", `${branch}:bisect.md`])).trim()).toBe(
        "# first bad commit",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("moves only this No project folder and resumes once after a lost reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scratch-handoff-" });
      const scratch = path.join(root, "laptop-state", "scratch");
      const folder = path.join(scratch, "login");
      yield* fs.makeDirectory(path.join(folder, "results"), { recursive: true });
      yield* fs.writeFileString(path.join(folder, "results", "notes.md"), "# findings");
      yield* fs.writeFileString(path.join(folder, ".gitignore"), "private.txt");
      yield* fs.writeFileString(path.join(folder, "private.txt"), "private");
      yield* fs.writeFileString(path.join(scratch, "other-thread.txt"), "other");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxState = path.join(root, "box-state");
      const b = yield* makeEnvironment(box, { root, repo: root, captured: turns, projects: [] });
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: path.join(root, "laptop"),
        captured: turns,
        lostImportReplies: yield* Ref.make(2),
        projects: [projectAt("project:laptop", scratch)],
      });
      yield* seedThread(a, folder);
      // Link and move needs the transfer kind before the first machine is linked.
      expect(yield* a.handoff.options(threadId)).toEqual({ scratch: true, options: [] });
      const checkout = path.join(scratch, "checkout");
      yield* fs.makeDirectory(checkout);
      yield* git(checkout, ["init", "--quiet", "--initial-branch=main"]);
      yield* git(checkout, ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
      const checkoutId = ThreadId.make("thread:checkout");
      yield* createThread(a, checkout, checkoutId);
      expect((yield* a.handoff.options(checkoutId)).scratch).toBe(false);
      yield* link(a, b, "auto");
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        { environmentId: box.environmentId, label: "Box", projectId: null, reason: null },
      ]);
      const hardlink = path.join(folder, "hardlink");
      yield* fs.link(path.join(folder, "results", "notes.md"), hardlink);
      const refused = yield* Effect.flip(
        a.handoff.start({ threadId, environmentId: box.environmentId }),
      );
      expect(refused.reason).toBe("refused");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "failed",
      );
      yield* fs.remove(hardlink);
      yield* Effect.flip(a.handoff.start({ threadId, environmentId: box.environmentId }));
      yield* fs.remove(folder, { recursive: true });
      yield* a.handoff.settle(threadId);
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(moved?.state).toBe("departed");
      if (moved?.state !== "departed") return;
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.runtimeMode).toBe("auto");
      expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(true);
      const cwd = there.thread.worktreePath!;
      const destination = path.join(boxState, "scratch");
      expect(path.dirname(cwd)).toBe(destination);
      expect(yield* fs.readDirectory(destination)).toEqual([path.basename(cwd)]);
      expect(yield* fs.readFileString(path.join(cwd, "results", "notes.md"))).toBe("# findings");
      expect(yield* fs.exists(path.join(cwd, "private.txt"))).toBe(false);
      expect(yield* fs.exists(path.join(cwd, "other-thread.txt"))).toBe(false);
      expect(there.runs).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread outside git does not arrive without its files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxFolder, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopFolder, captured: turns });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopFolder);

      // The picker offers no destination it would refuse once accepted.
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        {
          environmentId: box.environmentId,
          label: "Box",
          projectId: null,
          reason: "This thread's folder is not a Git repository with a commit, so it cannot move.",
        },
      ]);
      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the thread arrives with the folder's files.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const there = yield* idle(b.orchestrator, moved.threadId);
      const cwd = there.thread.worktreePath ?? boxFolder;
      expect(yield* fileSystem.exists(path.join(cwd, "notes.md"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** A second repository each side's project tracks beside its root, cloned from one origin. */
const makeLib = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const libOrigin = path.join(root, "lib-origin.git");
    const libSeed = path.join(root, "lib-seed");
    const laptopLib = path.join(root, "laptop-lib");
    const boxLib = path.join(root, "box-lib");
    yield* fileSystem.makeDirectory(libSeed);
    yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", libOrigin]);
    yield* git(libSeed, ["init", "--quiet", "--initial-branch=main"]);
    yield* fileSystem.writeFileString(path.join(libSeed, "lib.ts"), "export const lib = 1;\n");
    yield* git(libSeed, ["add", "."]);
    yield* git(libSeed, ["commit", "--quiet", "-m", "start"]);
    yield* git(libSeed, ["push", "--quiet", libOrigin, "main"]);
    yield* git(root, ["clone", "--quiet", libOrigin, laptopLib]);
    yield* git(root, ["clone", "--quiet", libOrigin, boxLib]);
    return { laptopLib, boxLib };
  });

const trackLib = (project: Project, lib: string): Project => ({
  ...project,
  trackedFolders: [{ path: lib, name: "lib" }],
});

it.live("a thread does not arrive without the edits in its project's tracked repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, {
        root,
        repo: boxRepo,
        captured: turns,
        projects: [trackLib(projectAt("project:box", boxRepo), boxLib)],
      });
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        projects: [trackLib(projectAt("project:laptop", laptopRepo), laptopLib)],
      });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* fileSystem.writeFileString(
        path.join(laptopLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );

      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the sibling's edit reaches a checkout on the box.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const boxFiles = yield* fileSystem.readDirectory(root, { recursive: true });
      const carried = yield* Effect.forEach(
        boxFiles.filter(
          (file) => file.endsWith("lib.ts") && !file.startsWith("laptop") && !file.includes(".git"),
        ),
        (file) => fileSystem.readFileString(path.join(root, file)),
      );
      expect(carried.some((text) => text.includes("SIBLING_EDIT"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a worktree thread is held to its own task folder's repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);
      // The thread's task folder: a worktree of the project folder and one of the tracked lib.
      const taskRoot = path.join(root, "task");
      const taskApp = path.join(taskRoot, "app");
      const taskLib = path.join(taskRoot, "lib");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "t3/task", taskApp]);
      yield* git(laptopLib, ["worktree", "add", "--quiet", "-b", "t3/task", taskLib]);
      const taskFolder: TaskFolder = {
        root: taskRoot,
        projectId: ProjectId.make("project:laptop"),
        projectRoot: laptopRepo,
        anchor: root,
        projectPath: taskApp,
        projectIsWorktree: true,
        repositories: [{ repositoryPath: laptopLib, worktreePath: taskLib, name: "lib" }],
      };

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, {
        root,
        repo: boxRepo,
        captured: turns,
        projects: [trackLib(projectAt("project:box", boxRepo), boxLib)],
      });
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        projects: [trackLib(projectAt("project:laptop", laptopRepo), laptopLib)],
        taskFolder,
      });
      yield* link(a, b, "full-access");
      yield* seedThread(a, taskApp);
      // Someone else's work in the lib's own checkout is not this thread's to carry.
      yield* fileSystem.writeFileString(path.join(laptopLib, "notes.md"), "unrelated\n");
      yield* fileSystem.writeFileString(
        path.join(taskLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );
      const move = a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
      });

      const refused = yield* Effect.flip(move);
      expect(refused.message).toContain("Tracked repository lib has uncommitted changes");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).not.toBe(
        "departed",
      );

      // A stash is saved work, not a change left in the working tree.
      yield* git(taskLib, ["config", "status.showStash", "true"]);
      yield* git(taskLib, ["stash", "push", "--quiet"]);
      yield* move;
      const departed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      expect(departed.thread.handoff?.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved over a limited link stays fenced until its user there adopts it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "auto");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const origin = b.orchestrator
        .getThreadProjection(moved.threadId)
        .pipe(Effect.map((projection) => projection.thread.linkOrigin));
      // The box cannot tell that a person accepted the move, so the link's fence holds.
      const arrived = yield* origin;
      // The thread ran in full access on the laptop; here it gets the most its link allows.
      expect((yield* b.orchestrator.getThreadProjection(moved.threadId)).thread.runtimeMode).toBe(
        "auto",
      );
      expect(arrived?.access).toBe("auto");
      expect(arrived !== undefined && linkOriginIsFenced(arrived)).toBe(true);

      const adopt = b.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt"),
        threadId: moved.threadId,
      });
      yield* adopt;
      const adopted = yield* origin;
      expect(adopted).toMatchObject({ access: "auto", adopted: true });
      expect(adopted !== undefined && linkOriginIsFenced(adopted)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread still held to a limited link cannot be moved on until it is adopted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      // The link onward is broader than the one this thread came in over.
      yield* link(a, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:fenced"),
        threadId,
        projectId: ProjectId.make("project:laptop"),
        title: "Came over a limited link",
        modelSelection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: laptopRepo,
        linkOrigin: { sessionId: "session-elsewhere", label: "Elsewhere", access: "auto" },
      });

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("limited link");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();

      yield* a.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt:fenced"),
        threadId,
      });
      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(moved.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** The laptop's thread commits on fix/login, and the box has its own commit on that branch. */
const divergeFixLogin = (laptopRepo: string, boxRepo: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(
      path.join(laptopRepo, "app.ts"),
      "export const version = 2;\n",
    );
    yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
    yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
    yield* git(boxRepo, ["add", "."]);
    yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
    yield* git(boxRepo, ["checkout", "--quiet", "main"]);
  });

/** Points the box's worktrees at a file, so no checkout can be created there. */
const blockCheckouts = (b: Environment, root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkoutParent = path.join(root, "blocked-checkout");
    yield* fileSystem.writeFileString(checkoutParent, "not a directory");
    yield* b.settings.updateSettings({ worktreesDirectory: checkoutParent });
  });

it.live("a move onto a box whose branch moved on continues on a fresh branch there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* divergeFixLogin(laptopRepo, boxRepo);
      const laptopTip = yield* git(laptopRepo, ["rev-parse", "HEAD"]);
      const boxFix = yield* git(boxRepo, ["rev-parse", "fix/login"]);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const there = (yield* b.orchestrator.getThreadProjection(moved.threadId)).thread;
      expect(there.branch).toMatch(/^fix\/login-.{8}$/);
      expect(yield* git(there.worktreePath ?? "", ["rev-parse", "HEAD"])).toBe(laptopTip);
      // The box's own branch keeps its commit.
      expect(yield* git(boxRepo, ["rev-parse", "fix/login"])).toBe(boxFix);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move refused because the worktree is unavailable releases the source thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* blockCheckouts(b, root);

      const failed = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failed.message).toContain("A checkout already sits where this one would go.");
      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.thread.handoff).toMatchObject({ state: "failed" });
      // A move that will not happen keeps nothing for a return.
      expect(yield* git(laptopRepo, ["for-each-ref", "refs/t3code/"])).toBe("");
      // Released: the thread takes turns here again.
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:after-failure"),
        threadId,
        messageId: MessageId.make("message:after-failure"),
        text: "Keep going here then.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      // Nothing was created on the box.
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** What a server finds on restart after dying between sending an import and hearing back. */
const seedRestartedDeparture = (a: Environment) =>
  a.threads.dispatch({
    type: "thread.handoff.update",
    commandId: CommandId.make("command:restarted-departure-departure"),
    threadId,
    expected: null,
    handoff: {
      state: "departing",
      handoffId: "restarted-departure",
      environmentId: box.environmentId,
      label: "Box",
      projectId: ProjectId.make("project:box"),
      confirmingImport: true,
    },
  });

const flakyThreadsOn = (environment: Environment) =>
  environment.orchestrator
    .getShellSnapshot()
    .pipe(
      Effect.map((snapshot) =>
        snapshot.threads.filter((shell) => shell.title.includes("Flaky")).map((shell) => shell.id),
      ),
    );

const choose = (a: Environment, choice: ThreadAccountChoice) =>
  a.threads.dispatch({
    type: "thread.account-choice.set",
    commandId: CommandId.make("choose-account"),
    threadId,
    poolId: custom,
    choice,
    ...(choice._tag === "automatic"
      ? {}
      : {
          crossings: [
            {
              target: { _tag: "account", accountKey: work },
              fromOwner: "personal",
              toOwner: "org:acme",
            },
          ],
        }),
  });

it.live.each([
  {
    choice: { _tag: "picked", accountKey: work, spendKept: true },
    expected: { _tag: "picked", accountKey: work, spendKept: true },
  },
  {
    choice: { _tag: "pinned", accountKey: work, inheritedFrom: ThreadId.make("parent") },
    expected: { _tag: "pinned", accountKey: work },
  },
] as const)(
  "sends the $choice._tag account and saved permission without a local parent",
  ({ choice, expected }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured, book });
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured, book });
        yield* link(a, b, "full-access");
        yield* seedThread(a, laptopRepo);
        yield* choose(a, choice);
        const before = (yield* a.orchestrator.getThreadProjection(threadId)).thread;
        expect(before.acceptedCrossings).toHaveLength(1);
        const move = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
        if (move.state !== "departed") throw new Error("Move did not land");
        const { thread } = yield* idle(b.orchestrator, move.threadId);
        expect(thread.accountPool).toEqual({ poolId: custom, from: "thread" });
        expect(thread.accountChoice).toEqual(expected);
        expect(thread.acceptedCrossings).toEqual(before.acceptedCrossings);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move follows the replacement of the thread's recorded pool", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const replaced = {
        ...book,
        pools: book.pools.map((pool) =>
          pool.id === custom
            ? { ...pool, existence: { stamp, removed: true, replacedBy: personal } }
            : pool,
        ),
      };
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured,
        book: replaced,
      });
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured, book: replaced });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* choose(a, { _tag: "automatic" });
      const move = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (move.state !== "departed") throw new Error("Move did not land");
      const { thread } = yield* idle(b.orchestrator, move.threadId);
      expect(thread.accountPool).toEqual({ poolId: personal, from: "thread" });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("an older peer can confirm a lost import reply after its login changes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxKeys = [login];
      const laptopKeys = [login];
      const a = yield* makeEnvironment(
        descriptorOf("environment-laptop", "Laptop", { linkUsageRead: true }),
        {
          usage: laptopKeys,
          root,
          repo: laptopRepo,
          captured,
          book,
          lostImportReplies: yield* Ref.make(2),
          stopBeforeContinuation: true,
        },
      );
      const b = yield* makeEnvironment(
        descriptorOf("environment-box", "Box", { linkUsageRead: true }),
        {
          root,
          repo: boxRepo,
          captured,
          usage: boxKeys,
          book,
          lostImportReplies: yield* Ref.make(2),
        },
      );
      yield* link(a, b, "full-access");
      yield* link(b, a, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* choose(a, { _tag: "automatic" });
      yield* a.handoff.start({ threadId, environmentId: box.environmentId }).pipe(Effect.flip);
      const [landed] = yield* flakyThreadsOn(b);
      expect(landed).toBeDefined();
      expect((yield* b.orchestrator.getThreadProjection(landed!)).runs).toHaveLength(0);
      boxKeys[0] = work;
      yield* a.handoff.settle(threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departed",
        threadId: landed,
      });
      expect(yield* flakyThreadsOn(b)).toEqual([landed]);
      const continued = yield* b.orchestrator.getThreadProjection(landed!);
      expect(continued.runs).toHaveLength(1);
      expect(
        continued.messages.find((m) => m.id === continued.runs[0]?.userMessageId)?.text,
      ).toContain("with its conversation and its uncommitted work");
      yield* idle(b.orchestrator, landed!);

      yield* b.threads.dispatch({
        type: "thread.account-choice.set",
        commandId: CommandId.make("choose-return-account"),
        threadId: landed!,
        poolId: personal,
        choice: { _tag: "automatic" },
      });
      const lost = yield* b.handoff
        .start({
          threadId: landed!,
          environmentId: laptop.environmentId,
          projectId: ProjectId.make("project:laptop"),
        })
        .pipe(Effect.flip);
      expect(lost.message).toContain("stopped answering");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
      laptopKeys[0] = work;
      yield* b.handoff.settle(landed!);
      expect((yield* b.orchestrator.getThreadProjection(landed!)).thread.handoff).toMatchObject({
        state: "departed",
        threadId,
      });
      expect((yield* idle(a.orchestrator, threadId)).runs).toHaveLength(2);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { name: "same owner", keys: [login], choice: { _tag: "automatic" }, allowed: true },
  { name: "unknown derived pool", keys: [login], choice: { _tag: "automatic" }, allowed: false },
  { name: "no usage capability", keys: [login], choice: { _tag: "automatic" }, allowed: false },
  { name: "other owner", keys: [work], choice: { _tag: "automatic" }, allowed: false },
  { name: "missing instance", keys: [], choice: { _tag: "automatic" }, allowed: false },
  {
    name: "unrecognized login",
    keys: [AccountKey.make("unknown")],
    choice: { _tag: "automatic" },
    allowed: false,
  },
  { name: "ambiguous login", keys: [login, work], choice: { _tag: "automatic" }, allowed: false },
  { name: "usage read failed", keys: undefined, choice: { _tag: "automatic" }, allowed: false },
  { name: "picked", keys: [login], choice: { _tag: "picked", accountKey: login }, allowed: false },
  { name: "pinned", keys: [login], choice: { _tag: "pinned", accountKey: login }, allowed: false },
] as const)(
  "checks an older Box before packing or sending the conversation ($name)",
  ({ name, keys, choice, allowed }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const packed = yield* Ref.make(false);
        const a = yield* makeEnvironment(laptop, {
          root,
          repo: laptopRepo,
          captured,
          book:
            name === "unknown derived pool"
              ? { ...book, pools: book.pools.filter((p) => p.id !== personal) }
              : book,
          pauseFirstPack: Ref.set(packed, true),
        });
        const b = yield* makeEnvironment(
          descriptorOf("environment-box", "Box", { linkUsageRead: name !== "no usage capability" }),
          { root, repo: boxRepo, captured, ...(keys && { usage: keys }) },
        );
        yield* link(a, b, "full-access");
        yield* seedThread(a, laptopRepo);
        yield* choose(a, choice);
        const start = a.handoff.start({ threadId, environmentId: box.environmentId });
        if (allowed) {
          const move = yield* start;
          if (move.state !== "departed") throw new Error("Move did not land");
          const there = yield* idle(b.orchestrator, move.threadId);
          expect(there.thread.accountPool).toBeUndefined();
          expect(there.messages.map((m) => m.text)).toContain(
            "LAPTOP_QUESTION: why does the login test flake?",
          );
        } else {
          const error = yield* start.pipe(Effect.flip);
          expect(error.message).toMatch(/update .*Box/i);
          expect(yield* Ref.get(packed)).toBe(false);
          expect(yield* flakyThreadsOn(b)).toEqual([]);
          yield* sendAfterRestart(a);
          expect((yield* idle(a.orchestrator, threadId)).messages.map((m) => m.text)).toContain(
            "Are you still there?",
          );
        }
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  "first attempt",
  "lost request",
  "restart",
  "different owner",
  "deleted",
  "missing local pool",
])("a pool refusal releases the source (%s)", (when) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured,
        book: when === "missing local pool" ? emptyPoolBook() : book,
        lostImportReplies: yield* Ref.make(0),
        firstImportFailure:
          when === "lost request"
            ? new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Request lost.",
              })
            : undefined,
      });
      const remote =
        when === "deleted" || when === "different owner"
          ? {
              ...book,
              pools: book.pools.map((pool) =>
                pool.id !== custom
                  ? pool
                  : when === "deleted"
                    ? {
                        ...pool,
                        existence: { ...pool.existence, removed: true, replacedBy: personal },
                      }
                    : { ...pool, settings: { ...pool.settings, owner: "org:acme" } },
              ),
            }
          : emptyPoolBook();
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured, book: remote });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* choose(a, { _tag: "automatic" });
      const advice =
        when === "missing local pool"
          ? /choose an available account pool/i
          : /connect both machines to the app once/i;
      if (when === "restart") {
        yield* seedRestartedDeparture(a);
        yield* a.handoff.settle(threadId);
      } else {
        const error = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(error.message).toMatch(advice);
      }
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "failed",
        lastError: expect.stringMatching(advice),
      });
      expect(yield* flakyThreadsOn(b)).toEqual([]);
      yield* sendAfterRestart(a);
      expect((yield* idle(a.orchestrator, threadId)).messages.map((m) => m.text)).toContain(
        "Are you still there?",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("an unrelated missing thread on an account retry cannot release the source", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured,
        book,
        lostImportReplies: yield* Ref.make(0),
        firstImportFailure: new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: "Caller missing.",
        }),
      });
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured, book });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* choose(a, { _tag: "automatic" });
      yield* seedRestartedDeparture(a);
      yield* a.handoff.settle(threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departing",
        confirmingImport: true,
      });
      yield* sendAfterRestart(a).pipe(Effect.flip);
      expect(yield* flakyThreadsOn(b)).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a refused retry of a move whose import reply was lost releases the source thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* blockCheckouts(b, root);
      yield* seedRestartedDeparture(a);

      yield* a.handoff.settle(threadId);

      const refused = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(refused).toMatchObject({
        state: "failed",
        handoffId: "restarted-departure",
        lastError: expect.stringContaining("A checkout already sits where this one would go."),
      });
      expect(yield* git(laptopRepo, ["for-each-ref", "refs/t3code/"])).toBe("");
      // Forgotten: the next sweep has nothing to retry, and the thread takes turns again.
      yield* a.handoff.settle(threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toEqual(refused);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:after-restarted-refusal"),
        threadId,
        messageId: MessageId.make("message:after-restarted-refusal"),
        text: "Keep going here then.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      expect(yield* flakyThreadsOn(b)).toEqual([]);
      yield* a.handoff.cancel({ threadId, handoffId: "restarted-departure" });
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const sendAfterRestart = (a: Environment) =>
  a.orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("command:send:while-departing"),
    threadId,
    messageId: MessageId.make("message:while-departing"),
    text: "Are you still there?",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });

it.live(
  "an older peer missing the import releases the source when its login no longer matches",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured, book });
        const b = yield* makeEnvironment(
          descriptorOf("environment-box", "Box", { linkUsageRead: true }),
          { root, repo: boxRepo, captured, usage: [work] },
        );
        yield* link(a, b, "full-access");
        yield* seedThread(a, laptopRepo);
        yield* choose(a, { _tag: "automatic" });
        yield* seedRestartedDeparture(a);
        yield* a.handoff.settle(threadId);
        expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
          state: "failed",
          lastError: expect.stringMatching(/update .*Box/i),
        });
        yield* sendAfterRestart(a);
        expect(yield* flakyThreadsOn(b)).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a departure restarted mid-import and refused by the link stays departing and fenced", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "read-only");
      const outsideGit = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fileSystem) => fileSystem.makeTempDirectoryScoped()),
      );
      yield* seedThread(a, outsideGit);
      yield* seedRestartedDeparture(a);

      yield* a.handoff.settle(threadId);

      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departing",
        handoffId: "restarted-departure",
      });
      expect(yield* sendAfterRestart(a).pipe(Effect.flip)).toBeDefined();
      expect(yield* flakyThreadsOn(b)).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a departure restarted mid-import and refused as already imported stays departing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* seedRestartedDeparture(a);
      yield* a.handoff.settle(threadId);
      const departed = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(departed).toMatchObject({ state: "departed", handoffId: "restarted-departure" });
      const landed = yield* flakyThreadsOn(b);
      expect(landed).toHaveLength(1);

      // The same move comes again over a new link: the box holds it from the first one.
      yield* a.links.unlink(box.environmentId);
      yield* link(a, b, "full-access");
      yield* a.threads.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:restarted-departure-again"),
        threadId,
        expected: "departed",
        handoff: {
          state: "departing",
          handoffId: "restarted-departure",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });

      yield* a.handoff.settle(threadId);

      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departing",
        handoffId: "restarted-departure",
      });
      expect(yield* flakyThreadsOn(b)).toEqual(landed);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a departure restarted mid-import stays departing while the answer is unknown", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const silent = yield* Ref.make(2);
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        lostImportReplies: silent,
      });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* seedRestartedDeparture(a);

      yield* a.handoff.settle(threadId);

      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departing",
        handoffId: "restarted-departure",
      });
      // The sweep that follows asks again, and the answer that arrives settles the move.
      yield* a.handoff.settle(threadId);
      const after = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(after).toMatchObject({ state: "departed", handoffId: "restarted-departure" });
      expect(yield* flakyThreadsOn(b)).toEqual([after?.state === "departed" ? after.threadId : ""]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move a restart left on an archived thread settles once it is unarchived", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:archived"),
        threadId,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "archived-move",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });
      // A move to an environment that is gone fails at once, which marks the sweep's pass.
      const active = ThreadId.make("thread:laptop-active");
      yield* createThread(a, laptopRepo, active);
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:active"),
        threadId: active,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "active-move",
          environmentId: EnvironmentId.make("environment-gone"),
          label: "Gone",
        },
      });
      yield* a.orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive"),
        threadId,
      });

      yield* a.handoff.start_();
      yield* until(a.orchestrator, active, ({ thread }) => thread.handoff?.state !== "departing");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "departing",
      );
      yield* a.orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("command:unarchive"),
        threadId,
      });
      yield* until(a.orchestrator, threadId, ({ thread }) => thread.handoff?.state !== "departing");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a stalled upload does not block another thread's accepted move", () =>
  Effect.gen(function* () {
    const nativeFetch = yield* FetchHttpClient.Fetch;
    const uploadStarted = Promise.withResolvers<void>();
    let stalled = false;
    const fetch: typeof nativeFetch = (input, init) => {
      if (
        !stalled &&
        new URL(String(input)).pathname.startsWith(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`)
      ) {
        stalled = true;
        uploadStarted.resolve();
        return new Promise((_, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return nativeFetch(input, init);
    };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo, origin, forgeUrl } = yield* makeRepos;
        yield* git(laptopRepo, ["checkout", "-qb", "move-branch"]);
        const healthyRepo = path.join(root, "healthy");
        yield* git(root, ["clone", "--quiet", origin, healthyRepo]);
        yield* git(healthyRepo, ["remote", "set-url", "origin", forgeUrl]);
        yield* git(healthyRepo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
        const healthy = descriptorOf("environment-healthy", "Healthy box", {
          threadAccountChoice: true,
        });
        const c = yield* makeEnvironment(healthy, {
          root,
          repo: healthyRepo,
          captured: turns,
          projects: [projectAt("project:box", healthyRepo)],
        });
        const releases = yield* Queue.unbounded<void>();
        const a = yield* makeEnvironment(laptop, {
          root,
          repo: laptopRepo,
          captured: turns,
          holdTurn: Queue.take(releases),
        });
        yield* link(a, b, "full-access");
        yield* link(a, c, "full-access");
        yield* a.handoff.start_();

        const acceptDuringTurn = Effect.fnUntraced(function* (
          id: ThreadId,
          environmentId: EnvironmentId,
        ) {
          yield* createThread(a, laptopRepo, id);
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId: id,
            messageId: MessageId.make(`message:${id}`),
            text: "Move this thread after you finish.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* until(a.orchestrator, id, (p) => p.runs.some((run) => run.status === "running"));
          yield* a.handoff.propose(
            {
              environmentId: laptop.environmentId,
              requestNamespace: id,
              thread: {
                threadId: id,
                providerSessionId: id,
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            },
            { environmentId },
          );
          const { turnItems } = yield* a.orchestrator.getThreadProjection(id);
          const card = turnItems.find((item) => item.type === "handoff_request");
          if (card === undefined) return yield* Effect.die("No move card");
          const move = yield* a.handoff.start({
            threadId: id,
            environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId: card.id,
          });
          expect(move.state).toBe("pending");
          yield* Queue.offer(releases, undefined);
        });

        yield* acceptDuringTurn(threadId, box.environmentId);
        yield* Effect.promise(() => uploadStarted.promise);
        const second = ThreadId.make("thread:laptop-other");
        yield* acceptDuringTurn(second, healthy.environmentId);
        yield* idle(a.orchestrator, second);
        yield* until(a.orchestrator, second, (p) => p.thread.handoff?.state === "departed").pipe(
          Effect.timeoutOption("10 seconds"),
        );
        const { thread } = yield* a.orchestrator.getThreadProjection(second);
        expect(thread.handoff?.state).toBe("departed");
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "an agent's move waits for the user to accept and for its turn to end, and a message before then cancels it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        yield* git(boxRepo, ["remote", "remove", "origin"]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
        // The laptop's turns stay open until the test lets one finish; each
        // release lets exactly one waiting turn end.
        const releases = yield* Queue.unbounded<void>();
        const hold = Queue.take(releases);
        const releaseTurn = Queue.offer(releases, undefined);
        const a = yield* makeEnvironment(laptop, {
          root,
          repo: laptopRepo,
          captured: turns,
          holdTurn: hold,
        });
        yield* link(a, b, "full-access");
        yield* a.handoff.start_();
        yield* createThread(a, laptopRepo);
        expect((yield* a.handoff.options(threadId)).options).toMatchObject([
          { environmentId: box.environmentId, projectId: null, projectSelectionRequired: true },
        ]);
        const send = (id: string, text: string) =>
          a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
        const handoffState = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.thread.handoff?.state ?? null));
        // The agent only asks, with a card in its turn; the user answers it in a client.
        const askToMove = a.handoff.propose(
          {
            environmentId: laptop.environmentId,
            requestNamespace: "test",
            thread: {
              threadId,
              providerSessionId: "session",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          },
          {
            environmentId: EnvironmentId.make("unlinked-suggestion"),
            continuationPrompt: "SELF_HANDOFF_CONTINUE: run the e2e suite there.",
          },
        );
        const cards = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.flatMap((item) =>
                item.type === "handoff_request"
                  ? [{ id: item.id, status: item.handoffStatus }]
                  : [],
              ),
            ),
          );
        const openCard = cards.pipe(
          Effect.map((all) => all.filter((card) => card.status === "pending")),
          Effect.flatMap((open) =>
            open.length === 1 ? Effect.succeed(open[0]!.id) : Effect.die("not one open card"),
          ),
        );
        const accept = Effect.flatMap(openCard, (turnItemId) =>
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId,
          }),
        );
        const runTurn = (id: string, text: string) =>
          send(id, text).pipe(
            Effect.andThen(
              until(a.orchestrator, threadId, (projection) =>
                projection.runs.some((run) => run.status === "running"),
              ),
            ),
          );

        // Mid-turn, the agent asks to move: nothing moves yet.
        yield* runTurn("turn-1", "Wrap up and move this to the box.");
        expect(yield* askToMove).toMatchObject({ environmentId: "unlinked-suggestion" });
        expect(yield* handoffState).toBe(null);
        expect((yield* accept).state).toBe("pending");
        expect((yield* cards).map((card) => card.status)).toEqual(["accepted"]);
        const [accepted] = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
          (item) => item.type === "handoff_request",
        );
        if (accepted?.runId == null || accepted.nodeId == null) {
          return yield* Effect.die("The accepted card lost its run or node.");
        }
        const lateDecline = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "handoff_request.record",
            commandId: CommandId.make("command:handoff:late-decline"),
            threadId,
            runId: accepted.runId,
            nodeId: accepted.nodeId,
            turnItemId: accepted.id,
            handoffStatus: "declined",
          }),
        );
        expect(lateDecline).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        // An agent the user works through steers the same turn before it ends:
        // new instructions win.
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.providerTurns.some((turn) => turn.status === "running"),
        );
        const running = (yield* a.orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "running",
        );
        if (running === undefined) return yield* Effect.die("no running turn");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "web",
          commandId: CommandId.make("command:send:steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "Actually, stay here.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: running.id },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff === undefined,
        );
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);

        // A message queued behind the turn calls the move off too, and then gets its turn.
        yield* runTurn("turn-queued", "Ask once more.");
        yield* askToMove;
        expect((yield* accept).state).toBe("pending");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:queued"),
          threadId,
          messageId: MessageId.make("message:queued"),
          text: "Do this here instead.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) =>
            projection.thread.handoff === undefined &&
            projection.runs.some(
              (run) => run.userMessageId === "message:queued" && run.status === "running",
            ),
        );
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);

        // Declined, the thread stays and the card cannot be answered again. A newer ask
        // replaces one still open.
        yield* runTurn("turn-2", "Ask again.");
        yield* askToMove;
        const declined = yield* openCard;
        yield* a.handoff.cancel({ threadId, turnItemId: declined });
        const rejectedMove = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "thread.handoff.update",
            commandId: CommandId.make("command:handoff:declined"),
            threadId,
            expected: null,
            handoff: {
              state: "pending",
              handoffId: "declined-move",
              environmentId: box.environmentId,
              label: "Box",
              projectId: ProjectId.make("project:box"),
              acceptedAt: "2026-01-01T00:00:00.000Z",
            },
            acceptRequestId: declined,
          }),
        );
        expect(rejectedMove).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        expect(yield* handoffState).toBe(null);
        expect(
          yield* Effect.flip(a.handoff.cancel({ threadId, turnItemId: declined })),
        ).toMatchObject({ reason: "refused" });
        yield* askToMove;
        yield* askToMove;
        expect((yield* cards).map((card) => card.status)).toEqual([
          "accepted",
          "accepted",
          "declined",
          "cancelled",
          "pending",
        ]);
        // An unanswered ask moves nothing and holds nothing up: the thread still takes turns.
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);
        yield* runTurn("turn-3", "Now move it.");
        // Accepted with nothing after it: it moves once the turn ends.
        expect((yield* accept).state).toBe("pending");
        // Settling it while the turn still runs, as a restart's sweep does, leaves it waiting.
        yield* a.handoff.settle(threadId);
        expect(yield* handoffState).toBe("pending");
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff?.state === "departed",
        );
        const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        if (moved?.state !== "departed") return yield* Effect.die("not departed");
        yield* idle(b.orchestrator, moved.threadId);
        // The box's first turn is the agent's own continuation.
        expect((yield* Ref.get(turns)).at(-1)?.text).toContain("SELF_HANDOFF_CONTINUE");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

const otherThreadId = ThreadId.make("thread:laptop-other");

/** A second thread of the laptop's project, in `worktreePath`, whose turn stays open. */
const startOtherThread = (laptopEnv: Environment, worktreePath: string) =>
  Effect.gen(function* () {
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-other"),
      threadId: otherThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Other work",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
    });
    yield* laptopEnv.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:laptop-other"),
      threadId: otherThreadId,
      messageId: MessageId.make("message:laptop-other:1"),
      text: "Keep going.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* until(laptopEnv.orchestrator, otherThreadId, (projection) =>
      projection.runs.some((run) => run.status === "running"),
    );
  });

/** A laptop whose turns each wait for one release, with the first turn already released. */
const makeHeldLaptop = (
  root: string,
  laptopRepo: string,
  turns: Ref.Ref<ReadonlyArray<CapturedTurn>>,
) =>
  Effect.gen(function* () {
    const releases = yield* Queue.unbounded<void>();
    const releaseTurn = Queue.offer(releases, undefined);
    const a = yield* makeEnvironment(laptop, {
      root,
      repo: laptopRepo,
      captured: turns,
      holdTurn: Queue.take(releases),
    });
    return { a, releaseTurn };
  });

it.live("a move is refused while another thread runs in the same checkout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const { a, releaseTurn } = yield* makeHeldLaptop(root, laptopRepo, turns);
      yield* link(a, b, "full-access");
      yield* releaseTurn;
      yield* seedThread(a, laptopRepo);
      yield* startOtherThread(a, laptopRepo);

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused).toMatchObject({ reason: "refused" });
      expect(refused.message).toContain("Other work");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);

      // The other thread's turn ending frees the checkout.
      yield* releaseTurn;
      yield* idle(a.orchestrator, otherThreadId);
      expect((yield* a.handoff.start({ threadId, environmentId: box.environmentId })).state).toBe(
        "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread running in another checkout does not stop a move", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const { a, releaseTurn } = yield* makeHeldLaptop(root, laptopRepo, turns);
      yield* link(a, b, "full-access");
      yield* releaseTurn;
      yield* seedThread(a, laptopRepo);
      const elsewhere = path.join(root, "laptop-elsewhere");
      yield* fileSystem.makeDirectory(elsewhere);
      yield* startOtherThread(a, elsewhere);

      expect((yield* a.handoff.start({ threadId, environmentId: box.environmentId })).state).toBe(
        "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each(["a dispatch wave run", "an open initiative"] as const)(
  "a move is refused while %s uses the checkout",
  (running) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
        const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
        yield* link(a, b, "full-access");
        yield* seedThread(a, laptopRepo);
        if (running === "a dispatch wave run") {
          yield* fileSystem.makeDirectory(path.join(laptopRepo, ".claude", "work"), {
            recursive: true,
          });
          yield* fileSystem.writeFileString(
            path.join(laptopRepo, ".claude", "work", "wave-run-1.json.alive"),
            JSON.stringify({ pid: process.pid }),
          );
        } else {
          yield* fileSystem.makeDirectory(path.join(a.initiativesDir, ".live"), {
            recursive: true,
          });
          yield* fileSystem.writeFileString(
            path.join(a.initiativesDir, ".live", "big-refactor.json"),
            JSON.stringify({
              orchestratorPid: process.pid,
              orchestratorCwd: laptopRepo,
              closed: false,
            }),
          );
        }

        const refused = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ reason: "refused" });
        expect(refused.message).toContain(
          running === "a dispatch wave run" ? "dispatch step is running" : "big-refactor",
        );
        expect(
          (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff,
        ).toBeUndefined();
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move waiting for its turn is released when a wave run appears in the checkout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const { a, releaseTurn } = yield* makeHeldLaptop(root, laptopRepo, turns);
      yield* link(a, b, "full-access");
      yield* a.handoff.start_();
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:wave-turn"),
        threadId,
        messageId: MessageId.make("message:wave-turn"),
        text: "Wrap up and move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        {},
      );
      const [card] = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
        (item) => item.type === "handoff_request",
      );
      const accepted = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        turnItemId: card!.id,
      });
      expect(accepted.state).toBe("pending");

      // The wave starts after the user accepted, so only the check at departure can see it.
      yield* fileSystem.makeDirectory(path.join(laptopRepo, ".claude", "work"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(laptopRepo, ".claude", "work", "wave-run-1.json.alive"),
        JSON.stringify({ pid: process.pid }),
      );
      yield* releaseTurn;
      const after = yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "failed",
      );
      expect(after.thread.handoff).toMatchObject({ state: "failed" });
      expect(
        after.thread.handoff?.state === "failed" ? after.thread.handoff.lastError : "",
      ).toContain("dispatch step is running");

      // Released: its agent hears of the failure, and the thread takes turns here again.
      yield* releaseTurn;
      yield* until(
        a.orchestrator,
        threadId,
        (projection) =>
          projection.runs.length === 2 &&
          projection.runs.every((run) => run.status === "completed"),
      );
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:after-wave-refusal"),
        threadId,
        messageId: MessageId.make("message:after-wave-refusal"),
        text: "Keep going here.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** The laptop and the box, each served on its own socket and linked to the other. */
const makeRoundTrip = (laptopToBox: AuthMcpClientAccess = "full-access") =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { root, laptopRepo, boxRepo } = yield* makeRepos;
    const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: laptopTurns });
    const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: boxTurns });
    yield* link(a, b, laptopToBox);
    yield* link(b, a, "full-access");
    yield* seedThread(a, laptopRepo);
    // The thread's work on the laptop: an unpushed commit, then an uncommitted edit.
    const fileSystem = yield* FileSystem.FileSystem;
    yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(
      path.join(laptopRepo, "app.ts"),
      "export const version = 2;\n",
    );
    yield* git(laptopRepo, ["commit", "--quiet", "-am", "unpushed fix"]);
    yield* fileSystem.writeFileString(
      path.join(laptopRepo, "app.ts"),
      "export const version = 3;\n",
    );
    const tip = (yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim();

    const moved = yield* a.handoff.start({
      threadId,
      environmentId: box.environmentId,
      projectId: ProjectId.make("project:box"),
    });
    if (moved.state !== "departed") return yield* Effect.die("not departed");
    const boxThreadId = moved.threadId;
    const there = yield* idle(b.orchestrator, boxThreadId);
    const boxCheckout = there.thread.worktreePath!;
    // Work on the box: a message and its reply, and a change to the checkout.
    yield* b.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:on-the-box"),
      threadId: boxThreadId,
      messageId: MessageId.make("message:on-the-box"),
      text: "BOX_FOLLOWUP: also fix the logout test.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* until(
      b.orchestrator,
      boxThreadId,
      (projection) =>
        projection.runs.length === 2 && projection.runs.every((run) => run.status === "completed"),
    );
    yield* fileSystem.writeFileString(
      path.join(boxCheckout, "app.ts"),
      "export const version = 4;\n",
    );
    yield* fileSystem.writeFileString(
      path.join(boxCheckout, "logout.ts"),
      "export const logout = 1;\n",
    );
    return { root, laptopRepo, tip, laptopTurns, a, b, boxThreadId, boxCheckout };
  });

/** The thread there moving back to the laptop. */
const moveBack = (trip: Effect.Success<ReturnType<typeof makeRoundTrip>>) =>
  trip.b.handoff.start({
    threadId: trip.boxThreadId,
    environmentId: laptop.environmentId,
    projectId: ProjectId.make("project:laptop"),
  });

it.live("a thread moved back continues as itself in the checkout it left", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const trip = yield* makeRoundTrip();
      const { a, b, laptopRepo } = trip;
      yield* addNews(b.sql, trip.boxThreadId, [], movedNews(true));
      const back = yield* moveBack(trip);
      expect(
        yield* a.sql`SELECT happening_key,state FROM thread_news WHERE thread_id=${threadId} ORDER BY happening_key`,
      ).toEqual([
        { happening_key: "comment-1", state: "told" },
        { happening_key: "comment-7", state: "waiting" },
      ]);
      expect(back).toMatchObject({ state: "departed", threadId });

      // The laptop's own thread is live again, and its next run starts from the box's work.
      const here = yield* until(
        a.orchestrator,
        threadId,
        (projection) =>
          projection.thread.handoff === undefined &&
          projection.runs.length === 2 &&
          projection.runs.every((run) => run.status === "completed"),
      );
      expect(here.thread.worktreePath).toBe(laptopRepo);
      const [, returned, ...more] = yield* Ref.get(trip.laptopTurns);
      expect(more).toEqual([]);
      expect(returned?.threadId).toBe(threadId);
      expect(returned?.text).toContain("BOX_FOLLOWUP");
      // The box's opening is not part of what was written there; the prompt closes the message.
      expect(returned?.text.split(ThreadImportService.DEFAULT_CONTINUATION).length).toBe(2);
      expect(returned?.text.endsWith(ThreadImportService.DEFAULT_CONTINUATION)).toBe(true);
      expect(returned?.text).not.toContain("LAPTOP_QUESTION");
      expect(
        (yield* a.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toMatchObject([{ id: threadId }]);

      // The same checkout, on the same commit, with the box's changes still uncommitted.
      expect((yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim()).toBe(trip.tip);
      expect((yield* git(laptopRepo, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(
        "fix/login",
      );
      expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
        "export const version = 4;\n",
      );
      expect(yield* fileSystem.readFileString(path.join(laptopRepo, "logout.ts"))).toBe(
        "export const logout = 1;\n",
      );
      expect(
        (yield* git(laptopRepo, ["status", "--porcelain", "--untracked-files=all"]))
          .split("\n")
          .filter((line) => line !== "")
          .toSorted(),
      ).toEqual([" M app.ts", "?? logout.ts"]);

      // The box's copy only reads now, pointing back at the laptop's thread.
      expect(
        (yield* b.orchestrator.getThreadProjection(trip.boxThreadId)).thread.handoff,
      ).toMatchObject({
        state: "departed",
        threadId,
      });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved back to a checkout changed since it left lands on a fresh branch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const trip = yield* makeRoundTrip();
      const { a, b, laptopRepo } = trip;
      // Someone kept working in the laptop's checkout while the thread was away.
      yield* fileSystem.writeFileString(
        path.join(laptopRepo, "app.ts"),
        "export const version = 9;\n",
      );

      const back = yield* moveBack(trip);
      if (back.state !== "departed") return yield* Effect.die("not departed");
      expect(back.threadId).not.toBe(threadId);
      const returning = (yield* b.orchestrator.getThreadProjection(trip.boxThreadId)).thread
        .handoff;
      const freshBranch = `fix/login-${returning?.handoffId.slice(0, 8)}`;

      const landed = yield* a.orchestrator.getThreadProjection(back.threadId);
      expect(landed.thread.branch).toBe(freshBranch);
      expect(landed.thread.worktreePath).not.toBe(laptopRepo);
      const reason = landed.messages.find((message) =>
        message.text.includes("changed after this thread left"),
      );
      expect(reason?.text).toContain(laptopRepo);
      expect(reason?.text).toContain(freshBranch);
      expect(
        yield* fileSystem.readFileString(path.join(landed.thread.worktreePath!, "app.ts")),
      ).toBe("export const version = 4;\n");

      // The original stays departed, and the laptop's checkout keeps its own edit.
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departed",
        threadId: trip.boxThreadId,
      });
      expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
        "export const version = 9;\n",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved back over a limited link comes down to that link's modes and runs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // The laptop's thread runs in full access; the box got it at the link's `auto`.
      const trip = yield* makeRoundTrip("auto");
      const { a, b } = trip;
      yield* b.handoff.adopt(trip.boxThreadId);
      yield* b.orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("command:box-plan"),
        threadId: trip.boxThreadId,
        interactionMode: "plan",
      });

      const back = yield* moveBack(trip);
      expect(back).toMatchObject({ state: "departed", threadId });

      // The message carrying the box's work started a run under what the box's copy had.
      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.thread.handoff).toBeUndefined();
      expect(here.runs).toHaveLength(2);
      expect(here.thread.runtimeMode).toBe("auto");
      expect(here.thread.interactionMode).toBe("plan");
      yield* idle(a.orchestrator, threadId);
      const [, returned] = yield* Ref.get(trip.laptopTurns);
      expect(returned?.text).toContain("BOX_FOLLOWUP");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved back on a rewritten branch lands on a fresh branch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const trip = yield* makeRoundTrip();
      const { a, b, laptopRepo } = trip;
      // On the box the laptop's commit was amended, so the box's branch no longer descends from it.
      yield* git(trip.boxCheckout, [
        "commit",
        "--quiet",
        "--amend",
        "-m",
        "unpushed fix, reworded",
      ]);

      const back = yield* moveBack(trip);
      if (back.state !== "departed") return yield* Effect.die("not departed");
      expect(back.threadId).not.toBe(threadId);
      const returning = (yield* b.orchestrator.getThreadProjection(trip.boxThreadId)).thread
        .handoff;
      const freshBranch = `fix/login-${returning?.handoffId.slice(0, 8)}`;
      const landed = yield* a.orchestrator.getThreadProjection(back.threadId);
      expect(landed.thread.branch).toBe(freshBranch);
      expect(
        yield* fileSystem.readFileString(path.join(landed.thread.worktreePath!, "app.ts")),
      ).toBe("export const version = 4;\n");
      const reason = landed.messages.find((message) => message.text.includes(freshBranch));
      expect(reason?.text).toContain(laptopRepo);
      expect(reason?.text).toContain("no longer builds on");

      // The original and its checkout are as the thread left them.
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departed",
        threadId: trip.boxThreadId,
      });
      expect((yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim()).toBe(trip.tip);
      expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
        "export const version = 3;\n",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a move back restarted mid-import and refused before any write releases the box's copy",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const trip = yield* makeRoundTrip();
        const { a, b, laptopRepo } = trip;
        // The box's work builds on a commit the box believes origin has, which the laptop cannot fetch.
        yield* git(trip.boxCheckout, ["add", "--all"]);
        yield* git(trip.boxCheckout, ["commit", "--quiet", "-m", "box work"]);
        yield* git(trip.boxCheckout, ["update-ref", "refs/remotes/origin/never-pushed", "HEAD"]);
        // What the box finds after dying between sending the import and hearing back.
        yield* b.threads.dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make("command:restarted-return"),
          threadId: trip.boxThreadId,
          expected: null,
          handoff: {
            state: "departing",
            handoffId: "restarted-return",
            environmentId: laptop.environmentId,
            label: "Laptop",
            projectId: ProjectId.make("project:laptop"),
            confirmingImport: true,
          },
        });

        yield* b.handoff.settle(trip.boxThreadId);

        const released = (yield* b.orchestrator.getThreadProjection(trip.boxThreadId)).thread
          .handoff;
        expect(released).toMatchObject({ state: "failed", handoffId: "restarted-return" });
        expect(released?.state === "failed" ? released.lastError : "").toContain(
          "lacks the commits",
        );
        // Nothing changed on the laptop: its thread stays departed, its checkout as it was left.
        expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
          state: "departed",
          threadId: trip.boxThreadId,
        });
        expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move accepted while startup recovery runs departs when its turn ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      yield* git(boxRepo, ["remote", "remove", "origin"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const turnEnds = yield* Deferred.make<void>();
      // The startup sweep stops once it has seen the turn still running.
      const sweepSawTurn = yield* Deferred.make<void>();
      const sweepResumes = yield* Deferred.make<void>();
      const pauseSweep = yield* Ref.make(false);
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        holdTurn: Deferred.await(turnEnds),
        afterSettleReadsTurns: Ref.getAndSet(pauseSweep, false).pipe(
          Effect.flatMap((pause) =>
            pause
              ? Deferred.succeed(sweepSawTurn, undefined).pipe(
                  Effect.andThen(Deferred.await(sweepResumes)),
                )
              : Effect.void,
          ),
        ),
      });
      yield* link(a, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:startup"),
        threadId,
        messageId: MessageId.make("message:startup"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
      );
      const card = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "handoff_request",
      );
      if (card === undefined) return yield* Effect.die("no card");
      const accepted = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        turnItemId: card.id,
      });
      expect(accepted.state).toBe("pending");

      yield* Ref.set(pauseSweep, true);
      // The turn ends after the sweep looked and before the server watches turns end.
      yield* a.handoff.start_();
      yield* Deferred.await(sweepSawTurn);
      yield* Deferred.succeed(turnEnds, undefined);
      // Its checkpoint lands too: that settles the run once more, and a watcher would see it.
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every((run) => run.checkpointId != null),
      );
      yield* Deferred.succeed(sweepResumes, undefined);
      yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const encodeTurnItem = Schema.encodeUnknownEffect(OrchestrationV2TurnItem);
/** A move card as clients built before `failure` decode it. */
const decodeBeforeFailure = Schema.decodeUnknownEffect(
  Schema.Struct({
    type: Schema.Literal("handoff_request"),
    handoffStatus: Schema.Literals(["pending", "accepted", "declined", "cancelled"]),
  }),
);

it.live("an agent's accepted move that then fails does not read as accepted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      // A folder with no commit: the move is refused only once it departs.
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* git(laptopFolder, ["init", "--quiet", "--initial-branch=main"]);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxFolder, captured: turns });
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopFolder,
        captured: turns,
        holdTurn: Queue.take(releases),
      });
      yield* link(a, b, "full-access");
      yield* a.handoff.start_();
      yield* createThread(a, laptopFolder);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:move-fails"),
        threadId,
        messageId: MessageId.make("message:move-fails"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId },
      );
      const card = a.orchestrator.getThreadProjection(threadId).pipe(
        Effect.map((projection) =>
          projection.turnItems.find((item) => item.type === "handoff_request"),
        ),
        Effect.filterOrElse(
          (item) => item !== undefined,
          () => Effect.die("no card"),
        ),
      );
      expect(
        (yield* a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
          turnItemId: (yield* card).id,
        })).state,
      ).toBe("pending");
      yield* Queue.offer(releases, undefined);
      const failed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "failed",
      );
      expect(failed.thread.handoff).toMatchObject({ state: "failed" });
      // The agent that asked reads the card, not the thread's move: it must carry the failure.
      const lastError =
        failed.thread.handoff?.state === "failed" ? failed.thread.handoff.lastError : "";
      expect(yield* card).toMatchObject({ handoffStatus: "accepted", failure: lastError });
      // Clients built before `failure` existed still decode the card: they knew only these statuses.
      const encoded = yield* encodeTurnItem(yield* card);
      expect(yield* decodeBeforeFailure(encoded)).toEqual({
        type: "handoff_request",
        handoffStatus: "accepted",
      });
      // The agent ended its turn waiting for the move, so the failure wakes it.
      const woken = yield* until(a.orchestrator, threadId, (projection) =>
        projection.messages.some((message) => message.notification?.outcome === "failed"),
      );
      expect(
        woken.messages.find((message) => message.notification?.outcome === "failed")?.text,
      ).toContain(lastError);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

// A move whose import commits on the other side while its reply is lost, followed by both
// servers restarting, must still end with one writable copy of the thread.

/** One server: the environment and the scope that closing stops it with, as a restart does. */
interface Server {
  readonly environment: Environment;
  readonly scope: Scope.Closeable;
}

const boot = (descriptor: ExecutionEnvironmentDescriptor, options: EnvironmentOptions) =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Scope.Scope, "sequential");
    const environment = yield* makeEnvironment(descriptor, { ...options, durable: true }).pipe(
      Scope.provide(scope),
    );
    return { environment, scope } satisfies Server;
  });

/** Stops both servers, then starts both again over the same files and addresses. */
const restartBoth = (
  servers: ReadonlyArray<{
    readonly server: Server;
    readonly descriptor: ExecutionEnvironmentDescriptor;
    readonly options: EnvironmentOptions;
  }>,
) =>
  Effect.gen(function* () {
    for (const { server } of servers) yield* Scope.close(server.scope, Exit.void);
    const restarted = yield* Effect.forEach(servers, ({ server, descriptor, options }) =>
      boot(descriptor, { ...options, port: server.environment.port }),
    );
    for (const server of restarted) {
      yield* server.environment.handoff.start_().pipe(Scope.provide(server.scope));
    }
    return restarted;
  });

/**
 * The thread's work on the laptop: a commit no remote has, an uncommitted edit, an untracked
 * file and a plan under a git-ignored `.claude/`. Returns the commit.
 */
const workOnLaptop = (laptopRepo: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(path.join(laptopRepo, ".gitignore"), ".claude/\n");
    yield* fileSystem.writeFileString(path.join(laptopRepo, "lib.ts"), "export const lib = 1;\n");
    yield* git(laptopRepo, ["add", ".gitignore", "lib.ts"]);
    yield* git(laptopRepo, ["commit", "--quiet", "-m", "unpushed fix"]);
    yield* fileSystem.writeFileString(
      path.join(laptopRepo, "app.ts"),
      "export const version = 3;\n",
    );
    yield* fileSystem.writeFileString(path.join(laptopRepo, "notes.md"), "# findings\n");
    yield* fileSystem.makeDirectory(path.join(laptopRepo, ".claude", "plans"), {
      recursive: true,
    });
    yield* fileSystem.writeFileString(
      path.join(laptopRepo, ".claude", "plans", "x.md"),
      "# the plan\n",
    );
    return (yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim();
  });

const sendTo = (environment: Environment, id: ThreadId, text: string) =>
  environment.orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:send:${id}:${text}`),
    threadId: id,
    messageId: MessageId.make(`message:${id}:${text}`),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });

const statusOf = (checkout: string) =>
  git(checkout, ["status", "--porcelain", "--untracked-files=all"]).pipe(
    Effect.map((status) =>
      status
        .split("\n")
        .filter((line) => line !== "")
        .toSorted(),
    ),
  );

const excludeLines = (checkout: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const common = (yield* git(checkout, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ])).trim();
    const exclude = yield* fileSystem
      .readFileString(path.join(common, "info", "exclude"))
      .pipe(Effect.orElseSucceed(() => ""));
    return exclude.split("\n").filter((line) => line.startsWith("/.claude"));
  });

it.live(
  "a return whose reply is lost, then two restarts, leaves only the original thread writable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const laptopOptions: EnvironmentOptions = {
          book,
          root,
          repo: laptopRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
        };
        const boxReplies = yield* Ref.make(0);
        const boxOptions: EnvironmentOptions = {
          book,
          root,
          repo: boxRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
          lostImportReplies: boxReplies,
        };
        const a = yield* boot(laptop, laptopOptions);
        const b = yield* boot(box, boxOptions);
        yield* link(a.environment, b.environment, "full-access");
        yield* link(b.environment, a.environment, "full-access");
        yield* seedThread(a.environment, laptopRepo);
        const tip = yield* workOnLaptop(laptopRepo);

        const moved = yield* a.environment.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        });
        if (moved.state !== "departed") return yield* Effect.die("not departed");
        const boxThreadId = moved.threadId;
        const there = yield* idle(b.environment.orchestrator, boxThreadId);
        yield* sendTo(b.environment, boxThreadId, "BOX_FOLLOWUP: also fix the logout test.");
        yield* until(
          b.environment.orchestrator,
          boxThreadId,
          ({ runs }) => runs.length === 2 && runs.every((run) => run.status === "completed"),
        );
        yield* fileSystem.writeFileString(
          path.join(there.thread.worktreePath!, "lib.ts"),
          "export const lib = 2;\n",
        );

        // The laptop takes the thread back, and both the reply and its retry are lost.
        yield* b.environment.threads.dispatch({
          type: "thread.account-choice.set",
          threadId: boxThreadId,
          commandId: CommandId.make("choose-return-account"),
          poolId: company,
          choice: { _tag: "picked", accountKey: work },
        });
        yield* Ref.set(boxReplies, 2);
        yield* Effect.flip(
          b.environment.handoff.start({
            threadId: boxThreadId,
            environmentId: laptop.environmentId,
            projectId: ProjectId.make("project:laptop"),
          }),
        );
        const cut = yield* b.environment.orchestrator.getThreadProjection(boxThreadId);
        expect(cut.thread.handoff).toMatchObject({ state: "departing", confirmingImport: true });
        yield* until(
          a.environment.orchestrator,
          threadId,
          ({ thread, runs }) =>
            thread.handoff === undefined &&
            runs.length === 2 &&
            runs.every((run) => run.status === "completed"),
        );

        const changed = {
          ...book,
          pools: book.pools.map((pool) =>
            pool.id === company
              ? {
                  ...pool,
                  settings: { ...pool.settings, owner: "personal", stamp: { ...stamp, at: 2 } },
                }
              : pool,
          ),
        };
        const [a2, b2] = yield* restartBoth([
          { server: a, descriptor: laptop, options: { ...laptopOptions, book: changed } },
          { server: b, descriptor: box, options: { ...boxOptions, lostImportReplies: undefined } },
        ]);
        const laptopEnv = a2!.environment;
        const boxEnv = b2!.environment;
        const settled = yield* until(
          boxEnv.orchestrator,
          boxThreadId,
          ({ thread }) => thread.handoff?.state === "departed",
        );
        expect(settled.thread.handoff).toMatchObject({ state: "departed", threadId });
        const returned = (yield* laptopEnv.orchestrator.getThreadProjection(threadId)).thread;
        expect(returned.accountPool).toEqual({ poolId: company, from: "thread" });
        expect(returned.accountChoice).toEqual({ _tag: "picked", accountKey: work });
        yield* sendTo(laptopEnv, threadId, "LAPTOP_AGAIN: carry on.");
        const refused = yield* Effect.flip(sendTo(boxEnv, boxThreadId, "Still here?"));
        expect(refused.message).toBe("This thread moved to Laptop. Continue it there.");
        expect(yield* flakyThreadsOn(laptopEnv)).toEqual([threadId]);
        expect((yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim()).toBe(tip);
        expect((yield* git(laptopRepo, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(
          "fix/login",
        );
        expect(yield* statusOf(laptopRepo)).toEqual([" M app.ts", " M lib.ts", "?? notes.md"]);
        expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(laptopRepo, "lib.ts"))).toBe(
          "export const lib = 2;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(laptopRepo, "notes.md"))).toBe(
          "# findings\n",
        );
        expect(
          yield* fileSystem.readFileString(path.join(laptopRepo, ".claude", "plans", "x.md")),
        ).toBe("# the plan\n");
        expect(yield* excludeLines(laptopRepo)).toEqual(["/.claude/plans/"]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a first move whose reply is lost, then two restarts, leaves only the moved thread writable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const laptopReplies = yield* Ref.make(0);
        const laptopOptions: EnvironmentOptions = {
          book,
          root,
          repo: laptopRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
          lostImportReplies: laptopReplies,
        };
        const boxOptions: EnvironmentOptions = {
          book,
          root,
          repo: boxRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
        };
        const a = yield* boot(laptop, laptopOptions);
        const b = yield* boot(box, boxOptions);
        yield* link(a.environment, b.environment, "full-access");
        yield* link(b.environment, a.environment, "full-access");
        yield* seedThread(a.environment, laptopRepo);
        yield* workOnLaptop(laptopRepo);

        yield* choose(a.environment, { _tag: "pinned", accountKey: work });
        yield* Ref.set(laptopReplies, 2);
        yield* Effect.flip(
          a.environment.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
          }),
        );
        const cut = yield* a.environment.orchestrator.getThreadProjection(threadId);
        expect(cut.thread.handoff).toMatchObject({ state: "departing", confirmingImport: true });
        const arrived = yield* flakyThreadsOn(b.environment);
        expect(arrived).toHaveLength(1);
        const boxThreadId = arrived[0]!;
        const imported = yield* idle(b.environment.orchestrator, boxThreadId);
        expect(imported.thread.accountChoice).toEqual({ _tag: "pinned", accountKey: work });
        const deleted = {
          ...book,
          pools: book.pools.map((pool) =>
            pool.id === custom
              ? {
                  ...pool,
                  existence: { removed: true, replacedBy: personal, stamp: { ...stamp, at: 2 } },
                }
              : pool,
          ),
        };

        const [a2, b2] = yield* restartBoth([
          {
            server: a,
            descriptor: laptop,
            options: { ...laptopOptions, book: deleted, lostImportReplies: undefined },
          },
          { server: b, descriptor: box, options: { ...boxOptions, book: deleted } },
        ]);
        const laptopEnv = a2!.environment;
        const boxEnv = b2!.environment;
        const settled = yield* until(
          laptopEnv.orchestrator,
          threadId,
          ({ thread }) => thread.handoff?.state === "departed",
        );
        expect(settled.thread.handoff).toMatchObject({ state: "departed", threadId: boxThreadId });

        // Only the box's thread takes messages, and the retry made no second copy there.
        yield* sendTo(boxEnv, boxThreadId, "BOX_AGAIN: carry on.");
        const refused = yield* Effect.flip(sendTo(laptopEnv, threadId, "Still here?"));
        expect(refused.message).toBe("This thread moved to Box. Continue it there.");
        expect(yield* flakyThreadsOn(boxEnv)).toEqual([boxThreadId]);

        const worktree = (yield* boxEnv.orchestrator.getThreadProjection(boxThreadId)).thread
          .worktreePath!;
        expect((yield* git(worktree, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed fix");
        expect(yield* statusOf(worktree)).toEqual([" M app.ts", "?? notes.md"]);
        expect(
          yield* fileSystem.readFileString(path.join(worktree, ".claude", "plans", "x.md")),
        ).toBe("# the plan\n");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

/** A nested repository at `relative` with one commit; returns that commit. */
const nestedRepository = (checkout: string, relative: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(checkout, relative);
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    yield* git(directory, ["init", "--quiet", "--initial-branch=main"]);
    yield* fileSystem.writeFileString(path.join(directory, "README.md"), `# ${relative}\n`);
    yield* git(directory, ["add", "."]);
    yield* git(directory, ["commit", "--quiet", "-m", "nested start"]);
    return (yield* git(directory, ["rev-parse", "HEAD"])).trim();
  });

const shellOf = (environment: Environment, id: ThreadId) =>
  environment.orchestrator
    .getShellSnapshot()
    .pipe(Effect.map((snapshot) => snapshot.threads.find((shell) => shell.id === id)));

it.live(
  "a move leaves nested repositories on the laptop and names them, and the return stays in place",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const a = yield* boot(laptop, {
          root,
          repo: laptopRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
        });
        const b = yield* boot(box, {
          root,
          repo: boxRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
        });
        yield* link(a.environment, b.environment, "full-access");
        yield* link(b.environment, a.environment, "full-access");
        yield* seedThread(a.environment, laptopRepo);
        yield* workOnLaptop(laptopRepo);
        const vendorHead = yield* nestedRepository(laptopRepo, "vendor/lib");
        const runbooksHead = yield* nestedRepository(laptopRepo, ".claude/docs/runbooks");

        const moved = yield* a.environment.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        });
        if (moved.state !== "departed") return yield* Effect.die("not departed");
        const boxThreadId = moved.threadId;
        const there = yield* idle(b.environment.orchestrator, boxThreadId);

        expect((yield* shellOf(b.environment, boxThreadId))?.handoffLeftOut).toEqual({
          paths: [".claude/docs/runbooks", "vendor/lib"],
          total: 2,
        });
        const worktree = there.thread.worktreePath!;
        for (const left of ["vendor/lib", ".claude/docs/runbooks"]) {
          expect(yield* fileSystem.exists(path.join(worktree, left))).toBe(false);
        }
        expect(
          yield* fileSystem.readFileString(path.join(worktree, ".claude", "plans", "x.md")),
        ).toBe("# the plan\n");
        expect(
          (yield* git(path.join(laptopRepo, "vendor/lib"), ["rev-parse", "HEAD"])).trim(),
        ).toBe(vendorHead);
        expect(
          (yield* git(path.join(laptopRepo, ".claude/docs/runbooks"), [
            "rev-parse",
            "HEAD",
          ])).trim(),
        ).toBe(runbooksHead);

        yield* b.environment.handoff.start({
          threadId: boxThreadId,
          environmentId: laptop.environmentId,
          projectId: ProjectId.make("project:laptop"),
        });
        yield* until(
          a.environment.orchestrator,
          threadId,
          ({ thread, runs }) =>
            thread.handoff === undefined &&
            runs.length === 2 &&
            runs.every((run) => run.status === "completed"),
        );
        expect(yield* flakyThreadsOn(a.environment)).toEqual([threadId]);
        expect((yield* shellOf(a.environment, threadId))?.handoffLeftOut).toBeUndefined();
        expect(yield* statusOf(laptopRepo)).toEqual([" M app.ts", "?? notes.md", "?? vendor/lib/"]);
        expect(
          (yield* git(path.join(laptopRepo, "vendor/lib"), ["rev-parse", "HEAD"])).trim(),
        ).toBe(vendorHead);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move with nothing left out leaves the moved thread without a left-out list", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const a = yield* boot(laptop, {
        root,
        repo: laptopRepo,
        captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
      });
      const b = yield* boot(box, {
        root,
        repo: boxRepo,
        captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
      });
      yield* link(a.environment, b.environment, "full-access");
      yield* link(b.environment, a.environment, "full-access");
      yield* seedThread(a.environment, laptopRepo);
      yield* workOnLaptop(laptopRepo);

      const moved = yield* a.environment.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
      });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      yield* idle(b.environment.orchestrator, moved.threadId);
      const shell = yield* shellOf(b.environment, moved.threadId);
      expect(shell).toBeDefined();
      expect(shell?.handoffLeftOut).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);
