// An in-process environment for app render scenarios: a fetch stub for its HTTP API and a
// session that answers the shell, thread and config subscriptions from fixtures. Other RPCs
// stay pending so nothing retries on timers. Everything above the wire is the app's own.
import { AuthStandardClientScopes, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import type { VcsStatusStreamEvent } from "@t3tools/contracts/git";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { OrchestrationV2DispatchCommandError, ORCHESTRATION_V2_WS_METHODS, type OrchestrationV2Command, type OrchestrationV2DomainEvent, type OrchestrationV2ProjectedTurnItem, type OrchestrationV2ProviderThread, type OrchestrationV2Run, type OrchestrationV2ShellStreamItem, type OrchestrationV2ThreadProjection, type OrchestrationV2ThreadShell, type OrchestrationV2ThreadStreamItem, type OrchestrationV2TurnItem, type OrchestrationV2PlanArtifact, type OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { ServerConfig } from "@t3tools/contracts/server";
import type { TerminalMetadataStreamEvent } from "@t3tools/contracts/terminal";
import type {
  ConnectionAttemptError,
  ConnectionCatalogEntry,
  EnvironmentConnectionLease,
  RouteCheck,
} from "@t3tools/client-runtime/connection";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { APP_VERSION } from "~/branding";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Context from "effect/Context";

export const ENVIRONMENT_ID = EnvironmentId.make("environment-render");
export const PROJECT_ID = ProjectId.make("project-render");
const CODEX = ProviderInstanceId.make("codex");
const MODEL = { instanceId: CODEX, model: "gpt-5.4" };
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
// After the last visit, so the wake is unseen.
const WOKE_AT = DateTime.makeUnsafe("2026-03-17T20:12:28.000Z");

const descriptor = {
  environmentId: ENVIRONMENT_ID,
  label: "Render scenarios",
  platform: { os: "linux", arch: "x64" },
  // A matching version, since a mismatch adds an update banner a typical user never sees.
  serverVersion: APP_VERSION,
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: {
    repositoryIdentity: true,
    sideChats: true,
    freshContext: true,
    worktreeLaunchWithoutBaseRef: true,
    fileAttachments: { maxUploadBytes: 10_000_000 },
    threadStop: true,
  },
};
const auth = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
};

const readyProvider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ readonly slug: string; readonly name: string }>,
) => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-03-17T19:12:28.000Z",
  models: models.map((model) => ({ ...model, isCustom: false, capabilities: null })),
});
export const CODEX_PROVIDER = readyProvider(CODEX, "codex", [
  { slug: "gpt-5.4", name: "GPT-5.4" },
  { slug: "gpt-5.5", name: "GPT-5.5" },
]);
export const CLAUDE_PROVIDER = {
  ...readyProvider("claudeAgent", "claudeAgent", [
    { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
  ]),
  slashCommands: [{ name: "compact" }],
};

const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);
const makeServerConfig = (
  providers: ReadonlyArray<unknown>,
  supportsIssues = false,
  settings: Record<string, unknown> = {},
  scratchWorkspaceRoot?: string,
  capabilities: Record<string, unknown> = {},
): ServerConfig => ({
  ...decodeServerConfig({
    environment: {
      ...descriptor,
      capabilities: { ...descriptor.capabilities, ...capabilities, issues: supportsIssues },
    },
    auth,
    cwd: "/workspace/render",
    ...(scratchWorkspaceRoot !== undefined ? { scratchWorkspaceRoot } : {}),
    keybindingsConfigPath: "/workspace/.t3/keybindings.json",
    keybindings: [],
    issues: [],
    providers,
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/.t3/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings,
    threadSnapshotPagination: true,
    threadResumeCompletionMarker: true,
    shellResumeCompletionMarker: true,
  }),
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
});
let baseServerConfig = makeServerConfig([CODEX_PROVIDER]);
// A server only leaves threads out of the shell when it serves their families.
const serverConfig = (): ServerConfig =>
  threads.some((thread) => thread.olderSettled)
    ? { ...baseServerConfig, shellThreadFamilies: true }
    : baseServerConfig;

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "render",
  workspaceRoot: "/workspace/render",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-03-17T19:12:28.000Z",
  updatedAt: "2026-03-17T19:12:28.000Z",
};

const base = (threadId: ThreadId, runId: RunId, id: string, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: AT,
  completedAt: AT,
  updatedAt: AT,
});

function userItem(threadId: ThreadId, runId: RunId, id: string, ordinal: number, text: string) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "user_message",
    messageId: MessageId.make(id),
    text,
    attachments: [],
    inputIntent: "turn_start",
    createdBy: "user",
    creationSource: "web",
  } satisfies OrchestrationV2TurnItem;
}

function assistantItem(
  threadId: ThreadId,
  runId: RunId,
  id: string,
  ordinal: number,
  text: string,
  streaming = false,
) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming,
    ...(streaming ? { status: "running" as const, completedAt: null } : {}),
  } satisfies OrchestrationV2TurnItem;
}

function run(
  threadId: ThreadId,
  id: RunId,
  ordinal: number,
  userMessageId: string,
  modelSelection: ModelSelection = MODEL,
) {
  return {
    id,
    threadId,
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(userMessageId),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: AT,
    startedAt: AT,
    completedAt: AT,
    checkpointId: null,
    contextHandoffId: null,
  } satisfies OrchestrationV2Run;
}

export interface FakeThread {
  /** Makes this a side chat of that thread. */
  readonly sideChatOf?: ThreadId;
  /** Makes this a subagent the provider started under that thread, which takes no messages. */
  readonly providerSubagentOf?: ThreadId;
  /** Makes this an older settled thread the shell leaves out; only its family read returns it. */
  readonly olderSettled?: true;
  readonly tags?: ReadonlyArray<string>;
  /** Makes this a thread whose snooze has ended, which the sidebar marks Woke until it is visited. */
  readonly woke?: true;
  /** Makes this a thread deleted on the server: the shell leaves it out and its detail says so. */
  readonly deleted?: true;
  readonly id: ThreadId;
  readonly title: string;
  /** Defaults to GPT-5.4 on Codex. */
  readonly modelSelection?: ModelSelection;
  /** The first is the thread's active provider thread. */
  readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly issues?: OrchestrationV2ThreadShell["issues"];
  readonly pullRequests?: OrchestrationV2ThreadShell["pullRequests"];
  readonly pendingBackgroundTasks?: OrchestrationV2ThreadShell["pendingBackgroundTasks"];
  /** Makes this a thread a linked environment's agent started, delegated from that thread. */
  readonly linkOrigin?: OrchestrationV2ThreadShell["linkOrigin"];
  readonly delegatedFrom?: OrchestrationV2ThreadShell["delegatedFrom"];
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly runtimeRequests?: OrchestrationV2ThreadProjection["runtimeRequests"];
  readonly plans?: ReadonlyArray<OrchestrationV2PlanArtifact>;
  /** Laid over the shell the fields above build. */
  readonly shell?: Partial<OrchestrationV2ThreadShell>;
}

/** A thread of `turns` user prompts, each answered in markdown with a list and inline code. */
export function threadWithHistory(
  name: string,
  turns: number,
  modelSelection: ModelSelection = MODEL,
): FakeThread {
  const id = ThreadId.make(name);
  const runs: OrchestrationV2Run[] = [];
  const items: OrchestrationV2TurnItem[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const runId = RunId.make(`${name}-run-${turn}`);
    runs.push(run(id, runId, turn + 1, `${name}-user-${turn}`, modelSelection));
    items.push(
      userItem(id, runId, `${name}-user-${turn}`, turn * 2, `${name}: question ${turn}`),
      assistantItem(
        id,
        runId,
        `${name}-assistant-${turn}`,
        turn * 2 + 1,
        `Answer ${turn} for ${name}.\n\n- checked \`Sidebar.tsx\`\n- ran the tests\n\n` +
          "The width is now `clamp(next, MIN_WIDTH, MAX_WIDTH)`, so the layout no longer jumps.",
      ),
    );
  }
  return { id, title: `Thread ${name}`, modelSelection, runs, items };
}

const parentOf = (thread: FakeThread) => thread.sideChatOf ?? thread.providerSubagentOf;

function shellOf(thread: FakeThread): OrchestrationV2ThreadShell {
  const latest = thread.runs.at(-1);
  const modelSelection = thread.modelSelection ?? MODEL;
  return {
    id: thread.id,
    projectId: PROJECT_ID,
    title: thread.title,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: thread.providerThreads?.[0]?.id ?? null,
    ...(thread.issues === undefined ? {} : { issues: thread.issues }),
    ...(thread.pullRequests === undefined ? {} : { pullRequests: thread.pullRequests }),
<<<<<<< ours
    ...(thread.tags === undefined ? {} : { tags: thread.tags }),
||||||| base
=======
    ...(thread.pendingBackgroundTasks === undefined
      ? {}
      : { pendingBackgroundTasks: thread.pendingBackgroundTasks }),
>>>>>>> theirs
    ...(thread.linkOrigin === undefined ? {} : { linkOrigin: thread.linkOrigin }),
    ...(thread.delegatedFrom === undefined ? {} : { delegatedFrom: thread.delegatedFrom }),
    lineage: {
      rootThreadId: parentOf(thread) ?? thread.id,
      parentThreadId: parentOf(thread) ?? null,
      relationshipToParent: thread.providerSubagentOf ? "subagent" : null,
      ...(thread.sideChatOf ? { sideChat: true } : {}),
    },
    forkedFrom: null,
    createdBy: thread.providerSubagentOf ? "agent" : "user",
    creationSource: thread.providerSubagentOf ? "provider" : "web",
    latestRunId: latest?.id ?? null,
    activeRunId: null,
    // Idle reads as waiting on the user, which shows a per-second duration in the sidebar.
    status: latest ? "completed" : "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: thread.items.length,
    visibleItemCount: thread.items.length,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: thread.olderSettled ? "settled" : null,
    settledAt: thread.olderSettled ? AT : null,
    lastVisitedAt: AT,
    deletedAt: null,
    ...(thread.woke ? { snoozedAt: AT, snoozedUntil: WOKE_AT } : {}),
    ...thread.shell,
  };
}

function projectionOf(thread: FakeThread): OrchestrationV2ThreadProjection {
  const shell = shellOf(thread);
  const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = thread.items.map(
    (item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: thread.id,
      sourceItemId: item.id,
      item,
    }),
  );
  return {
    thread: {
      id: shell.id,
      projectId: shell.projectId,
      title: shell.title,
      providerInstanceId: shell.providerInstanceId,
      modelSelection: shell.modelSelection,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      branch: shell.branch,
      worktreePath: shell.worktreePath,
      activeProviderThreadId: shell.activeProviderThreadId,
      lineage: shell.lineage,
      forkedFrom: null,
      ...(shell.linkOrigin === undefined ? {} : { linkOrigin: shell.linkOrigin }),
      ...(shell.delegatedFrom === undefined ? {} : { delegatedFrom: shell.delegatedFrom }),
      createdBy: shell.createdBy,
      creationSource: shell.creationSource,
      createdAt: AT,
      updatedAt: AT,
      archivedAt: null,
      settledOverride: shell.settledOverride,
      settledAt: shell.settledAt,
      lastVisitedAt: AT,
      deletedAt: thread.deleted ? AT : null,
    },
    runs: [...thread.runs],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [...(thread.providerThreads ?? [])],
    providerTurns: [],
    runtimeRequests: [...(thread.runtimeRequests ?? [])],
    messages: [],
    plans: [...(thread.plans ?? [])],
    turnItems: [...thread.items],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: AT,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Keyed by thread id: a live thread subscription's queue, for pushing events to it.
const threadSubscribers = new Map<string, Queue.Queue<OrchestrationV2ThreadStreamItem>>();
let terminalMetadataSubscriber: Queue.Queue<TerminalMetadataStreamEvent> | null = null;
let shellSubscriber: Queue.Queue<OrchestrationV2ShellStreamItem> | null = null;
let threads: ReadonlyArray<FakeThread> = [];
let dispatched: OrchestrationV2Command[] = [];
let acceptCommands = false;
let applyTagCommands = false;
let projects: ReadonlyArray<OrchestrationProjectShell> = [project];
let holdCommand: (command: OrchestrationV2Command) => boolean = () => false;
let pendingDispatches: Array<{
  readonly command: OrchestrationV2Command;
  readonly reply: Deferred.Deferred<never, OrchestrationV2DispatchCommandError>;
}> = [];
let sequence = 1;
let sessionLost = Deferred.makeUnsafe<never, ConnectionAttemptError>();
let connectRefusal: ConnectionAttemptError | null = null;

const configSnapshot = () => ({
  version: 1 as const,
  type: "snapshot" as const,
  config: serverConfig(),
});
const shellSnapshot = (): OrchestrationV2ShellStreamItem => ({
  kind: "snapshot",
  snapshot: {
    schemaVersion: 1,
    snapshotSequence: sequence,
    projects,
    threads: threads.filter((thread) => !thread.olderSettled && !thread.deleted).map(shellOf),
    archivedThreads: [],
  },
});
const publishSnapshots = () => {
  for (const subscriber of configSubscribers) {
    Effect.runSync(Queue.offer(subscriber, configSnapshot()));
  }
  if (shellSubscriber !== null) {
    sequence += 1;
    Effect.runSync(Queue.offerAll(shellSubscriber, [shellSnapshot(), { kind: "synchronized" }]));
  }
};
type TagCommand = Extract<OrchestrationV2Command, { readonly type: "thread.tag.set" }>;
const withTag = (thread: FakeThread, { tag, tagged }: TagCommand): FakeThread => {
  const tags = (thread.tags ?? []).filter((held) => held !== tag || tagged);
  return { ...thread, tags: tagged && !tags.includes(tag) ? [...tags, tag] : tags };
};
const threadUpdate = (thread: FakeThread): OrchestrationV2ShellStreamItem => ({
  kind: "thread.updated",
  sequence: (sequence += 1),
  location: "active",
  thread: shellOf(thread),
});
const configSubscribers = new Set<Queue.Queue<ReturnType<typeof configSnapshot>>>();
const subscribeConfig = () =>
  subscribe([configSnapshot()], (queue) => {
    configSubscribers.add(queue);
    return () => {
      configSubscribers.delete(queue);
    };
  });
let vcsStatusSubscriber: Queue.Queue<VcsStatusStreamEvent> | null = null;

const subscribe = <A>(first: ReadonlyArray<A>, register?: (queue: Queue.Queue<A>) => () => void) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<A>();
      yield* Queue.offerAll(queue, first);
      if (register) {
        const unregister = register(queue);
        yield* Effect.addFinalizer(() => Effect.sync(unregister));
      }
      return Stream.fromQueue(queue);
    }),
  );

type RpcHandler = (input: never, environmentId: EnvironmentId) => unknown;
const handlers: Record<string, RpcHandler> = {
  // Recorded, and accepted only when the scenario asks, since a pending command holds every
  // later command on its thread. Accepted commands' events never arrive.
  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
    Effect.suspend(() => {
      dispatched.push(command);
      if (acceptCommands && !holdCommand(command)) {
        if (applyTagCommands && command.type === "thread.tag.set" && shellSubscriber !== null) {
          threads = threads.map((thread) =>
            thread.id === command.threadId ? withTag(thread, command) : thread,
          );
          const changed = threads.find((thread) => thread.id === command.threadId);
          if (changed) Effect.runSync(Queue.offer(shellSubscriber, threadUpdate(changed)));
          return Effect.succeed({ sequence });
        }
        if (command.type !== "thread.fork" || shellSubscriber === null)
          return Effect.succeed({ sequence: sequence + 1 });
        const fork: FakeThread = {
          id: command.targetThreadId,
          title: command.title ?? (command.sideChat ? "Side chat" : "Fork"),
          ...(command.sideChat ? { sideChatOf: command.sourceThreadId } : {}),
          runs: [],
          items: [],
        };
        threads = [...threads, fork];
        sequence += 1;
        return Queue.offer(shellSubscriber, {
          kind: "thread.updated",
          sequence,
          location: "active",
          thread: shellOf(fork),
        }).pipe(Effect.as({ sequence }));
      }
      const reply = Deferred.makeUnsafe<never, OrchestrationV2DispatchCommandError>();
      pendingDispatches.push({ command, reply });
      return Deferred.await(reply);
    }),
  [WS_METHODS.subscribeTerminalMetadata]: (_input, environmentId) =>
    subscribe<TerminalMetadataStreamEvent>([{ type: "snapshot", terminals: [] }], (queue) => {
      if (environmentId !== ENVIRONMENT_ID) return () => {};
      terminalMetadataSubscriber = queue;
      return () => {
        if (terminalMetadataSubscriber === queue) terminalMetadataSubscriber = null;
      };
    }),
  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (_input, environmentId) =>
    subscribe<OrchestrationV2ShellStreamItem>(
      [shellSnapshot(), { kind: "synchronized" }],
      (queue) => {
        if (environmentId !== ENVIRONMENT_ID) return () => {};
        shellSubscriber = queue;
        return () => {
          if (shellSubscriber === queue) shellSubscriber = null;
        };
      },
    ),
  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: { readonly threadId: ThreadId }) => {
    const thread = threads.find((candidate) => candidate.id === input.threadId);
    if (!thread) return Stream.never;
    return subscribe<OrchestrationV2ThreadStreamItem>(
      [
        { kind: "snapshot", snapshotSequence: sequence, projection: projectionOf(thread) },
        { kind: "synchronized" },
      ],
      (queue) => {
        threadSubscribers.set(thread.id, queue);

        // A replaced subscription closes after its successor registers.
        return () => {
          if (threadSubscribers.get(thread.id) === queue) threadSubscribers.delete(thread.id);
        };
      },
    );
  },
  [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (input: { readonly threadId: ThreadId }) => {
    const rootOf = (thread: FakeThread) => parentOf(thread) ?? thread.id;
    const requested = threads.find((candidate) => candidate.id === input.threadId);
    return Effect.succeed({
      snapshotSequence: sequence,
      threads: requested
        ? threads.filter((thread) => rootOf(thread) === rootOf(requested)).map(shellOf)
        : [],
    });
  },
  [WS_METHODS.subscribeVcsStatus]: () =>
    subscribe<VcsStatusStreamEvent>([], (queue) => {
      vcsStatusSubscriber = queue;
      return () => {
        if (vcsStatusSubscriber === queue) vcsStatusSubscriber = null;
      };
    }),
  [WS_METHODS.subscribeServerConfig]: subscribeConfig,
};

// Unanswered calls stay pending, like a server that has not replied yet.
<<<<<<< ours
const clientOf = (answers: typeof handlers) =>
  new Proxy(answers, {
    get: (target, method: string) =>
      target[method] ??
      (() => {
        const rpc = WsRpcGroup.requests.get(method);
        return rpc && RpcSchema.isStreamSchema(rpc.successSchema) ? Stream.never : Effect.never;
      }),
||||||| base
const client = new Proxy(handlers, {
  get: (target, method: string) =>
    target[method] ??
    (() => {
      const rpc = WsRpcGroup.requests.get(method);
      return rpc && RpcSchema.isStreamSchema(rpc.successSchema) ? Stream.never : Effect.never;
    }),
});
=======
const clientOf = (environmentId: EnvironmentId) =>
  new Proxy(handlers, {
    get: (target, method: string) => (input: never) => {
      const handler = target[method];
      if (handler) return handler(input, environmentId);
      const rpc = WsRpcGroup.requests.get(method);
      return rpc && RpcSchema.isStreamSchema(rpc.successSchema) ? Stream.never : Effect.never;
    },
>>>>>>> theirs
  }) as unknown as WsRpcProtocolClient;

<<<<<<< ours
const session: EnvironmentConnectionLease["session"] = {
  client: clientOf(handlers),
||||||| base
const session: EnvironmentConnectionLease["session"] = {
  client: client as unknown as WsRpcProtocolClient,
=======
const session: Omit<EnvironmentConnectionLease["session"], "client"> = {
>>>>>>> theirs
  initialConfig: Effect.sync(serverConfig),
  subscribeServerConfig: subscribeConfig,
  ready: Effect.void,
  probe: Effect.void,
  socketOpened: Effect.void,
  inboundFrames: Effect.succeed(0),
  awaitingReply: Effect.succeed(false),
  closed: Effect.suspend(() => Deferred.await(sessionLost)),
};

interface FakeConnection {
  readonly environmentId: EnvironmentId;
  readonly origin: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly label: string;
  readonly session: EnvironmentConnectionLease["session"];
  readonly refusal: () => ConnectionAttemptError | null;
}
const firstConnection: FakeConnection = {
  environmentId: ENVIRONMENT_ID,
  origin: window.location.origin,
  scopes: AuthStandardClientScopes,
  label: descriptor.label,
  session,
  refusal: () => connectRefusal,
};
let secondConnection: FakeConnection | null = null;

<<<<<<< ours
/** Stands in for client-runtime's ConnectionDriver: every connection opens a session above. */
||||||| base
/** Stands in for client-runtime's ConnectionDriver: every connection opens the session above. */
=======
/**
 * Stands in for client-runtime's ConnectionDriver: every connection opens the session above, so
 * a second registered machine starts with the same project and threads. Live updates reach only
 * the first machine.
 */
>>>>>>> theirs
export const fakeDriver = {
  connect: (
    entry: ConnectionCatalogEntry,
  ): Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope> =>
<<<<<<< ours
    Effect.suspend(() => {
      const connection =
        entry.target.environmentId === secondConnection?.environmentId
          ? secondConnection
          : firstConnection;
      const refusal = connection.refusal();
      return refusal !== null
        ? Effect.fail(refusal)
        : connection.session.ready.pipe(
            Effect.as({
              prepared: {
                environmentId: connection.environmentId,
                label: connection.label,
                httpBaseUrl: connection.origin,
                socketUrl: connection.origin.replace(/^http/, "ws"),
                httpAuthorization: null,
                target: entry.target,
              },
              session: connection.session,
              refusedRouteIds: [],
            }),
          );
    }),
||||||| base
    // Like the real driver, a connection is not up until its session is ready.
    session.ready.pipe(
      Effect.as({
        prepared: {
          environmentId: ENVIRONMENT_ID,
          label: descriptor.label,
          httpBaseUrl: window.location.origin,
          socketUrl: window.location.origin.replace(/^http/, "ws"),
          httpAuthorization: null,
          target: entry.target,
        },
        session,
        refusedRouteIds: [],
      }),
    ),
=======
    // Like the real driver, a connection is not up until its session is ready.
    session.ready.pipe(
      Effect.as({
        prepared: {
          environmentId: entry.target.environmentId,
          label: entry.target.label,
          httpBaseUrl: window.location.origin,
          socketUrl: window.location.origin.replace(/^http/, "ws"),
          httpAuthorization: null,
          target: entry.target,
        },
        session: { ...session, client: clientOf(entry.target.environmentId) },
        refusedRouteIds: [],
      }),
    ),
>>>>>>> theirs
  preflight: () => Effect.succeed(true),
  checkHost: () => Effect.succeed<RouteCheck>("unchecked"),
};
export type FakeDriver = typeof fakeDriver;

const realFetch = globalThis.fetch;
// The app polls for its environment from import, before a test installs one. Hold that
// first discovery until then, so it neither asks the dev server nor waits for the next poll.
let releaseFirstDiscovery = () => {};
const firstInstall = new Promise<void>((resolve) => (releaseFirstDiscovery = resolve));
globalThis.fetch = (input, init) =>
  new URL(input instanceof Request ? input.url : String(input), window.location.href).pathname ===
  "/.well-known/t3/environment"
    ? firstInstall.then(() => globalThis.fetch(input, init))
    : realFetch(input, init);
const encodedDescriptor = Schema.encodeSync(ExecutionEnvironmentDescriptor)(
  Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor)(descriptor),
);

/** Serves the environment's HTTP API and these threads until disposed. */
export function installFakeEnvironment(
  fixtures: ReadonlyArray<FakeThread>,
  options?: {
    readonly acceptCommands?: boolean;
    /** Sends the thread back with its tags changed after an accepted `thread.tag.set`. */
    readonly applyTagCommands?: boolean;
    readonly keybindings?: ResolvedKeybindingsConfig;
    readonly extraProjects?: ReadonlyArray<
      Pick<OrchestrationProjectShell, "id" | "title"> &
        Partial<Pick<OrchestrationProjectShell, "repositoryIdentity">>
    >;
    /** Commands left unanswered even when accepting, until `rejectPendingCommand`. */
    readonly holdCommand?: (command: OrchestrationV2Command) => boolean;
    readonly providers?: ReadonlyArray<unknown>;
    readonly settings?: Record<string, unknown>;
    readonly scratchWorkspaceRoot?: string;
<<<<<<< ours
    /** Added to what the server config reports, on top of the descriptor's. */
    readonly capabilities?: Record<string, unknown>;
||||||| base
=======
    /** Groups the project with its copy on another machine. */
    readonly repositoryIdentity?: OrchestrationProjectShell["repositoryIdentity"];
>>>>>>> theirs
  },
): Disposable {
  threads = fixtures;
  baseServerConfig = {
    ...makeServerConfig(
      options?.providers ?? [CODEX_PROVIDER],
      fixtures.some((thread) => (thread.issues?.length ?? 0) > 0),
      options?.settings,
      options?.scratchWorkspaceRoot,
      options?.capabilities,
    ),
    keybindings: options?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
  };
  dispatched = [];
  acceptCommands = options?.acceptCommands === true;
  applyTagCommands = options?.applyTagCommands === true;
  projects = [
    { ...project, repositoryIdentity: options?.repositoryIdentity ?? null },
    ...(options?.extraProjects ?? []).map((extra) => ({
      ...project,
      ...extra,
      workspaceRoot: `/workspace/${extra.title}`,
    })),
  ];
  publishSnapshots();
  holdCommand = options?.holdCommand ?? (() => false);
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    const served = [firstConnection, secondConnection].find(
      (connection) => connection?.origin === url.origin,
    );
    if (!served) return realFetch(input, init);
    if (url.pathname === "/.well-known/t3/environment") {
      const { environmentId, label } = served;
      return json({ ...encodedDescriptor, environmentId, label });
    }
    if (url.pathname === "/api/auth/session") {
      return json({
        authenticated: true,
        auth,
        scopes: served.scopes,
        sessionMethod: "browser-session-cookie",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    }
    // Snapshot endpoints fall back to the socket, which serves the same fixtures.
    if (/^\/(api|oauth|\.well-known)\//.test(url.pathname)) return json({}, 404);
    return realFetch(input, init);
  };
  releaseFirstDiscovery();
  return {
    [Symbol.dispose]: () => {
      globalThis.fetch = realFetch;
      threads = [];
      baseServerConfig = makeServerConfig([CODEX_PROVIDER]);
      dispatched = [];
      acceptCommands = false;
      applyTagCommands = false;
      projects = [project];
      holdCommand = () => false;
      pendingDispatches = [];
      publishSnapshots();
    },
  };
}

/** Answers the oldest unanswered command with the server's rejection. */
/** Delivers a live event to the open thread's subscription, as the server streams one. */
export function pushThreadEvent(event: OrchestrationV2DomainEvent): void {
  const subscriber = threadSubscribers.get(event.threadId);
  if (subscriber === undefined) throw new Error(`No subscription to thread ${event.threadId}`);
  sequence += 1;
  Effect.runSync(Queue.offer(subscriber, { kind: "event", sequence, event }));
}

export async function rejectPendingCommand(message: string): Promise<void> {
  const pending = pendingDispatches.shift();
  if (!pending) throw new Error("No pending command");
  await Effect.runPromise(
    Deferred.fail(
      pending.reply,
      new OrchestrationV2DispatchCommandError({
        commandId: pending.command.commandId,
        commandType: pending.command.type,
        message,
      }),
    ),
  );
}

/** Commands the app dispatched to the environment, oldest first. */
export function dispatchedCommands(): ReadonlyArray<OrchestrationV2Command> {
  return dispatched;
}

/** Sends the app a changed thread of the first environment, as the server would. */
export function updateThreadShell(threadId: string, shell: FakeThread["shell"]): void {
  threads = threads.map((thread) =>
    thread.id === threadId ? { ...thread, shell: { ...thread.shell, ...shell } } : thread,
  );
  const changed = threads.find((thread) => thread.id === threadId);
  if (changed && shellSubscriber !== null) {
    Effect.runSync(Queue.offer(shellSubscriber, threadUpdate(changed)));
  }
}

/** Answers one RPC method with `handler` until disposed. */
export function answerRpc(method: string, handler: RpcHandler): Disposable {
  const previous = handlers[method];
  handlers[method] = handler;
  return {
    [Symbol.dispose]: () => {
      if (previous) handlers[method] = previous;
      else delete handlers[method];
    },
  };
}

/**
 * Ends the live session and refuses reconnects as blocked, which the app shows as offline, until
 * restored. A blocked connection waits for a retry, so after `restore` something must ask for one.
 */
export async function dropConnection(): Promise<{ readonly restore: () => void } & Disposable> {
  // Imported late: the connection module loads the driver this file stands in for.
  const { ConnectionBlockedError } = await import("@t3tools/client-runtime/connection");
  const refusal = new ConnectionBlockedError({
    reason: "configuration",
    detail: "The fake environment dropped the connection.",
  });
  connectRefusal = refusal;
  Deferred.doneUnsafe(sessionLost, Effect.fail(refusal));
  const restore = () => {
    if (connectRefusal !== refusal) return;
    connectRefusal = null;
    sessionLost = Deferred.makeUnsafe();
  };
  return { restore, [Symbol.dispose]: restore };
}

/**
 * Puts `fakeDriver` under the app's connection layer without a module mock. Call it before the app
 * is imported: its runtime builds that layer once and keeps it.
 */
export async function installFakeDriver(): Promise<void> {
  const { EnvironmentRegistry } = await import("@t3tools/client-runtime/connection");
  // The package does not export the service, so this names its key.
  const ConnectionDriver = Context.Service<unknown, FakeDriver>(
    "@t3tools/client-runtime/connection/driver/ConnectionDriver",
  );
  // Effect leaves `build` out of the public type.
  const layer = EnvironmentRegistry.layer as typeof EnvironmentRegistry.layer & {
    readonly build: (...args: ReadonlyArray<unknown>) => Effect.Effect<Context.Context<never>>;
  };
  const build = layer.build.bind(layer);
  Object.assign(layer, {
    build: (...args: ReadonlyArray<unknown>) =>
      build(...args).pipe(Effect.provideService(ConnectionDriver, fakeDriver)),
  });
}

interface SecondEnvironment extends AsyncDisposable {
  /** Sends the thread list a `holdThreads` environment has kept back. */
  readonly sendThreads: () => void;
  /** Ends its session and refuses reconnects; the first environment stays live. */
  readonly drop: () => void;
  /** Lets the next connection attempt through; something must still ask for one. */
  readonly allowReconnect: () => void;
  /** Commands the app dispatched to it, oldest first. */
  readonly dispatched: ReadonlyArray<OrchestrationV2Command>;
}

/**
 * Pairs a second environment beside the installed one, until disposed. It applies
 * `thread.tag.set` and leaves every other command unanswered.
 */
export async function addSecondEnvironment(
  fixtures: ReadonlyArray<FakeThread>,
  options: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly holdThreads?: boolean;
    /** The older settled threads its shell says it leaves out. */
    readonly olderSettled?: OrchestrationV2ShellSnapshot["olderSettled"];
    /** What this client may do there. Defaults to what the first environment grants. */
    readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
    /** Other RPC methods this login answers, as `answerRpc` does for the first. */
    readonly answers?: Record<string, (input: never) => unknown>;
  },
): Promise<SecondEnvironment> {
  if (secondConnection !== null) throw new Error("A second environment is already installed");
  const [connections, { environmentCatalog }, { appAtomRegistry }, { runAtomCommand }] =
    await Promise.all([
      import("@t3tools/client-runtime/connection"),
      import("~/connection/catalog"),
      import("~/rpc/atomRegistry"),
      import("@t3tools/client-runtime/state/runtime"),
    ]);
  const { environmentId, label } = options;
  const first = makeServerConfig([CODEX_PROVIDER]);
  const config: ServerConfig = {
    ...first,
    environment: { ...first.environment, environmentId, label },
  };
  const configStream = () =>
    subscribe([{ version: 1 as const, type: "snapshot" as const, config }]);
  const dispatchedHere: OrchestrationV2Command[] = [];
  let held = options.holdThreads === true;
  let own = fixtures;
  let subscriber: Queue.Queue<OrchestrationV2ShellStreamItem> | null = null;
  let lost = Deferred.makeUnsafe<never, ConnectionAttemptError>();
  let refusal: ConnectionAttemptError | null = null;
  const list = (): ReadonlyArray<OrchestrationV2ShellStreamItem> => [
    {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 1,
        snapshotSequence: sequence,
        projects: [{ ...project, title: label, workspaceRoot: `/workspace/${label}` }],
        threads: own.map(shellOf),
        ...(options.olderSettled ? { olderSettled: options.olderSettled } : {}),
        archivedThreads: [],
      },
    },
    { kind: "synchronized" },
  ];
  const run = async <A>(result: Promise<{ readonly _tag: string; readonly value?: A }>) => {
    const settled = await result;
    if (settled._tag !== "Success") throw new Error(`The second environment: ${settled._tag}`);
  };
  // `.test` never resolves, so a request the fetch stub misses fails instead of leaving the machine.
  const origin = "https://second.test";
  secondConnection = {
    environmentId,
    origin,
    scopes: options.scopes ?? AuthStandardClientScopes,
    label,
    refusal: () => refusal,
    session: {
      ...session,
      client: clientOf({
        [WS_METHODS.subscribeServerConfig]: configStream,
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
          subscribe<OrchestrationV2ShellStreamItem>(held ? [] : list(), (queue) => {
            subscriber = queue;
            return () => {
              if (subscriber === queue) subscriber = null;
            };
          }),
        [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: { readonly threadId: ThreadId }) => {
          const thread = own.find((candidate) => candidate.id === input.threadId);
          return thread === undefined
            ? Stream.never
            : subscribe<OrchestrationV2ThreadStreamItem>([
                { kind: "snapshot", snapshotSequence: sequence, projection: projectionOf(thread) },
                { kind: "synchronized" },
              ]);
        },
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) => {
          dispatchedHere.push(command);
          if (command.type !== "thread.tag.set") return Effect.never;
          own = own.map((thread) =>
            thread.id === command.threadId ? withTag(thread, command) : thread,
          );
          const changed = own.find((thread) => thread.id === command.threadId);
          if (changed && subscriber !== null) {
            Effect.runSync(Queue.offer(subscriber, threadUpdate(changed)));
          }
          return Effect.succeed({ sequence });
        },
        ...options.answers,
      }),
      initialConfig: Effect.succeed(config),
      subscribeServerConfig: configStream,
      closed: Effect.suspend(() => Deferred.await(lost)),
    },
  };
  const connectionId = `fake-${environmentId}`;
  await run(
    runAtomCommand(
      appAtomRegistry,
      environmentCatalog.register,
      new connections.BearerConnectionRegistration({
        target: new connections.BearerConnectionTarget({ environmentId, label, connectionId }),
        profile: new connections.BearerConnectionProfile({
          connectionId,
          environmentId,
          label,
          httpBaseUrl: origin,
          wsBaseUrl: origin.replace(/^http/, "ws"),
        }),
        credential: new connections.BearerConnectionCredential({ token: "fake" }),
      }),
    ),
  );
  return {
    dispatched: dispatchedHere,
    sendThreads: () => {
      held = false;
      if (subscriber !== null) Effect.runSync(Queue.offerAll(subscriber, list()));
    },
    drop: () => {
      refusal = new connections.ConnectionBlockedError({
        reason: "configuration",
        detail: "The fake environment dropped the connection.",
      });
      Deferred.doneUnsafe(lost, Effect.fail(refusal));
    },
    allowReconnect: () => {
      refusal = null;
      lost = Deferred.makeUnsafe();
    },
    [Symbol.asyncDispose]: async () => {
      await run(runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId));
      secondConnection = null;
    },
  };
}
