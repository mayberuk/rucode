// oxlint-disable effecttsgo/node-builtin-import -- each environment listens on a server of its own, which NodeHttpServer builds from node:http.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect } from "@effect/vitest";
import { type AccountPoolBook, DEFAULT_KEEP } from "@t3tools/contracts/accountPools";
import type { ThreadAccountChoice } from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { TaskFolder } from "@t3tools/contracts/workspaceFolders";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as AccountPoolStore from "../src/accounts/pools/AccountPoolStore.ts";
import * as PoolConversionRun from "../src/accounts/pools/poolConversionRun.ts";
import * as AssetSigner from "../src/assets/AssetSigner.ts";
import * as EnvironmentAuth from "../src/auth/EnvironmentAuth.ts";
import * as AuthHttp from "../src/auth/http.ts";
import * as McpOAuth from "../src/auth/McpOAuth.ts";
import * as McpOAuthHttp from "../src/auth/mcpOAuthHttp.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ServerHttp from "../src/http.ts";
import * as McpHttpServer from "../src/mcp/McpHttpServer.ts";
import * as McpSessionRegistryTestkit from "../src/mcp/McpSessionRegistry.testkit.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import type { addNews } from "../src/orchestration-v2/ThreadNewsStore.ts";
import * as HandoffGit from "../src/peer/handoff/HandoffGit.ts";
import * as HandoffImport from "../src/peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../src/peer/handoff/ThreadHandoff.ts";
import * as PeerHttp from "../src/peer/http.ts";
import * as LinkUsageHttp from "../src/peer/linkUsageHttp.ts";
import * as PeerClientPairing from "../src/peer/PeerClientPairing.ts";
import * as PeerForwarding from "../src/peer/PeerForwarding.ts";
import { descriptorOf, layerLinkingEnvironment } from "../src/peer/PeerLinks.testkit.ts";
import * as PeerLinks from "../src/peer/PeerLinks.ts";
import * as PeerMcpClient from "../src/peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as DocumentText from "../src/provider/DocumentText.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as UsageFederation from "../src/usage/ledger/UsageFederation.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as TaskFolders from "../src/workspace/TaskFolders.ts";
import { type CapturedTurn, makeCapturingCodexAdapter } from "./CapturingCodexAdapter.ts";
import * as McpToolkitSupport from "./McpToolkitSupport.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

export const movedNews = (waiting: boolean): NonNullable<Parameters<typeof addNews>[3]> => {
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

export interface EnvironmentOptions {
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
  /** While positive, an import reply, a refusal included, is lost after the import ran there, and it counts down. */
  readonly lostImportReplies?: Ref.Ref<number> | undefined;
  readonly stopBeforeContinuation?: boolean;
  /** An import argument the other machine is too old to know. */
  readonly unknownImportArgument?: string;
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
      yield* Effect.forEach(
        projects.filter((project) => project.archivedAt != null),
        (project, index) =>
          store.apply({
            sequence: projects.length + index + 1,
            eventId: EventId.make(`archive-project:${project.id}`),
            aggregateKind: "project",
            aggregateId: project.id,
            occurredAt: project.updatedAt,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.meta-updated",
            payload: {
              projectId: project.id,
              archivedAt: project.archivedAt,
              updatedAt: project.updatedAt,
            },
          }),
      );
    }),
  ).pipe(Layer.provide(ProjectStore.layer));

/**
 * In memory, or in `file` so that building the same layer again over it is a restart. Each
 * database gets a file of its own: two clients writing one file would contend for its lock.
 */
const layerDatabase = (file: string | undefined) =>
  file === undefined
    ? SqlitePersistence.layerMemory
    : SqlitePersistence.layerFromPath(file).pipe(Layer.provide(NodeServices.layer));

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

export function makeThreadHandoffHarness() {
  const laptop = descriptorOf("environment-laptop", "Laptop", { threadAccountChoice: true });

  const box = descriptorOf("environment-box", "Box", { threadAccountChoice: true });

  const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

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

  /** What each test runs on: git and Node. Each environment listens on a server of its own. */
  const layerTestHost = VcsProcess.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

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
    unknownArgument?: string,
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
            if (
              unknownArgument !== undefined &&
              tool.name === "t3_thread_import" &&
              Predicate.hasProperty(input, unknownArgument)
            ) {
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `Invalid parameters for tool 't3_thread_import': Unknown argument "${unknownArgument}". Accepted arguments: source, messages.`,
                }),
              );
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
              Effect.result,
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
              Effect.flatMap(Effect.fromResult),
            );
          },
        });
      }),
    ).pipe(Layer.provide(PeerForwarding.layer));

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

  /**
   * An environment as a server runs it: a real orchestrator, its real tools on a real /mcp
   * with uploads, links of its own, and the ThreadHandoff that moves its threads.
   */
  const makeEnvironment = (
    descriptor: ExecutionEnvironmentDescriptor,
    options: EnvironmentOptions,
  ) =>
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
          options.lostImportReplies === undefined && options.unknownImportArgument === undefined
            ? PeerForwarding.layer
            : layerLosingImportReplies(
                options.lostImportReplies ?? Ref.makeUnsafe(0),
                options.firstImportFailure,
                options.stopBeforeContinuation,
                options.unknownImportArgument,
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

  const flakyThreadsOn = (environment: Environment) =>
    environment.orchestrator
      .getShellSnapshot()
      .pipe(
        Effect.map((snapshot) =>
          snapshot.threads
            .filter((shell) => shell.title.includes("Flaky"))
            .map((shell) => shell.id),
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

  return {
    book,
    boot,
    box,
    choose,
    company,
    createThread,
    custom,
    flakyThreadsOn,
    git,
    idle,
    laptop,
    layerTestHost,
    link,
    login,
    makeEnvironment,
    makeRepos,
    modelSelection,
    personal,
    projectAt,
    restartBoth,
    seedThread,
    sendTo,
    stamp,
    statusOf,
    threadId,
    until,
    work,
    workOnLaptop,
  };
}

export type Environment = Effect.Success<
  ReturnType<ReturnType<typeof makeThreadHandoffHarness>["makeEnvironment"]>
>;
