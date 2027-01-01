import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  AuthSessionId,
  EventId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { chiefCopyRecord } from "@t3tools/shared/chief/copy";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { THREAD_ORIGINS } from "../../../orchestration-v2/threadOrigins.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { layer as layerHandlers, normalizeAnswerKeys, queueEntry } from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";
import { DEFAULT_KEEP, type AccountPoolBook } from "@t3tools/contracts/accountPools";
import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  threadAccountChoice,
  type ThreadAccountMode,
} from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import type { AuthClientSession } from "@t3tools/contracts/auth";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestratorMcpCreateThreadsResult,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpThreadFreshHandoffResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import {
  makeMcpTestBaseLayer,
  makeScriptedProviderAdapter,
} from "../../../../testkit/McpToolkitSupport.ts";
import {
  AccountTurnPlanner,
  AccountTurnPlannerSlot,
  layerWithServices as accountPlannerLayer,
} from "../../../accounts/switching/AccountTurnPlanner.ts";
import { AccountSwitchingState } from "../../../accounts/switching/AccountSwitchingState.ts";
import { ClaudePoolMemory } from "../../../accounts/pools/ClaudePoolMemory.ts";
import * as ProviderAdapters from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as UsageLedgerStore from "../../../usage/ledger/UsageLedgerStore.ts";
import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ProjectHandlers from "../project/handlers.ts";
import { ProjectToolkit } from "../project/tools.ts";
import { AttachmentToolkit } from "../attachment/tools.ts";
import { EnvironmentToolkit } from "../environment/tools.ts";
import { OrchestratorToolkit } from "../orchestrator/tools.ts";
import { PullRequestsToolkit } from "../pullRequests/tools.ts";
import { WorktreeToolkit } from "../worktree/tools.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as LauncherTidying from "../../../coordinator/LauncherTidying.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

const environmentId = EnvironmentId.make("test-machine");
const threadId = ThreadId.make("test-thread");
const poolId = AccountPoolKey.make("pool:personal");
const focusedPool = AccountPoolKey.make("pool:focused");
const unnamedPool = AccountPoolKey.make("pool:unnamed");
const accountKey = AccountKey.make("personal-spare");
const workKey = AccountKey.make("work-spare");
const primaryId = ProviderInstanceId.make("codex");
const copyId = ProviderInstanceId.make("codex-copy");
const stamp = { by: environmentId, at: 0 };
const book: AccountPoolBook = {
  version: 1,
  accounts: [
    [accountKey, "personal", "Spare"],
    [workKey, "org:work", "Work"],
    [AccountKey.make("personal-second"), "personal", "Spare"],
  ].map(([key, owner, name]) => ({
    key: AccountKey.make(key!),
    provider: "codex",
    kind: "plan",
    owner: owner!,
    existence: { removed: false, stamp },
    settings: { name: name!, icon: "house", color: "#112233", stamp },
  })),
  pools: [
    { id: poolId, name: "Personal" },
    { id: focusedPool, name: "Focused" },
    { id: unnamedPool, name: null },
  ].map(({ id, name }) => ({
    id,
    provider: "codex",
    existence: { removed: false, replacedBy: null, stamp },
    settings: { name, owner: "personal", switchAutomatically: true, keep: DEFAULT_KEEP, stamp },
  })),
  memberships: [
    {
      accountKey,
      poolId,
      existence: { removed: false, crossingAcceptedAt: null, stamp },
      settings: { backup: false, order: 0, keep: null, stamp },
    },
  ],
  instances: [primaryId, copyId].map((instanceId) => ({
    instanceId,
    accountKey,
    poolId,
    environmentId,
    sharesLoginOf: null,
    stamp,
  })),
  machineDefaults: [],
};

const configurationCases = [
  {
    name: "a pool named by label",
    args: { pool: "Focused" },
    command: { poolId: focusedPool, choice: undefined },
  },
  {
    name: "a pool by the default name the app shows",
    args: { pool: "Personal Codex" },
    command: { poolId: unnamedPool, choice: undefined },
  },
  {
    name: "a pick that stops at keep",
    args: { account: accountKey },
    command: { poolId: undefined, choice: { _tag: "picked", accountKey } },
  },
  {
    name: "an old provider copy id",
    args: { modelSelection: { instanceId: copyId, model: "gpt-5" } },
    command: { poolId: undefined, choice: { _tag: "picked", accountKey } },
  },
  {
    name: "an old copy id used as an account",
    args: { account: copyId },
    command: { poolId: undefined, choice: { _tag: "picked", accountKey } },
  },
  {
    name: "a person replacing their own pick",
    args: { pool: "Focused" },
    clientBrowser: "RuCode terminal CLI",
    protectedChoice: { _tag: "picked", accountKey },
    command: { poolId: focusedPool, choice: undefined },
  },
  {
    name: "a client with the CLI’s label but an OAuth browser",
    args: { pool: "Focused" },
    clientBrowser: "Firefox",
    protectedChoice: { _tag: "picked", accountKey },
    error: "personRequired: A person must choose the account or pool.",
  },
  {
    name: "the thread's current instance",
    args: { modelSelection: { instanceId: primaryId, model: "gpt-5" } },
  },
  {
    name: "an account outside the pool owned by someone else",
    args: { account: "Work" },
    error: "personRequired: A person must choose the account or pool.",
  },
  {
    name: "an unknown account",
    args: { account: "Missing" },
    error:
      'Unknown account "Missing". Valid accounts: Spare (personal-second), Spare (personal-spare), Work (work-spare).',
  },
  {
    name: "an ambiguous account",
    args: { account: "Spare" },
    error:
      'Ambiguous account "Spare". Valid accounts: Spare (personal-second), Spare (personal-spare), Work (work-spare).',
  },
  {
    name: "an unknown pool",
    args: { pool: "Missing" },
    error:
      'Unknown pool "Missing". Valid pools: Focused (pool:focused), Personal (pool:personal), Personal Codex (pool:unnamed).',
  },
  {
    name: "an attempt to replace a person’s pick",
    args: { pool: "Focused" },
    protectedChoice: { _tag: "picked", accountKey },
    error: "personRequired: A person must choose the account or pool.",
  },
  {
    name: "an attempt to replace a person’s pin",
    args: { account: accountKey },
    protectedChoice: { _tag: "pinned", accountKey },
    error: "personRequired: A person must choose the account or pool.",
  },
] as const;

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "thread-handler-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "thread-handler-test", version: "1" },
  },
  getClient: Effect.die("unexpected server-to-client request"),
});

const snapshot = {
  registry: {
    environmentId,
    machineScope: "any" as const,
    accounts: [],
    pools: [],
    signIns: [],
  },
  book,
  providers: [],
  readings: [],
  settings: DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  readAt: DateTime.makeUnsafe(0),
};
const planner = {
  waitSnapshot: Effect.succeed(snapshot),
  planThreadCreate: () => Effect.die("agent configuration cannot spend kept allowance"),
  planTurnStart: () => Effect.die("configuration cannot start a run"),
  validateAccountMode: () => Effect.die("configuration must dispatch the choice"),
};

it.effect.each(configurationCases)("configures through MCP with $name", (entry) =>
  Effect.gen(function* () {
    const shell = {
      ...liveThreadShell(threadId),
      accountPool: { poolId, from: "machine" as const },
      ...("protectedChoice" in entry && { accountChoice: entry.protectedChoice }),
    };
    const commands: Array<string> = [];
    const cli = "clientBrowser" in entry;
    const sessionId = AuthSessionId.make("test-cli-session");
    const browser = cli ? entry.clientBrowser : undefined;
    const auth = Layer.effect(
      EnvironmentAuth.EnvironmentAuth,
      Effect.succeed({
        listClientSessions: (current: AuthSessionId) => {
          expect(current).toBe(sessionId);
          expect(cli).toBe(true);
          return Effect.succeed([
            {
              sessionId,
              subject: "mcp-client",
              method: "bearer-access-token",
              client: { deviceType: "bot", ...(browser && { browser }) },
              scopes: [],
              issuedAt: DateTime.makeUnsafe(0),
              expiresAt: DateTime.makeUnsafe(300_000),
              lastConnectedAt: null,
              connected: true,
              current: true,
            } satisfies AuthClientSession,
          ]);
        },
      } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
    );
    const threads = Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.map(ThreadManagement.ThreadManagementService, (real) =>
        ThreadManagement.ThreadManagementService.of({
          ...real,
          getThreadShell: (id) => {
            expect(id).toBe(threadId);
            return Effect.succeed(shell);
          },
          getProjectThreadRecords: ({ projectId, threadId: id }, fields) => {
            expect([projectId, id, fields]).toEqual([shell.projectId, threadId, []]);
            return Effect.succeed(idleThreadProjection(shell));
          },
          dispatch: (command) => {
            expect("error" in entry).toBe(false);
            if (command.type === "thread.account-choice.set" && "command" in entry) {
              const { commandId, ...fields } = command;
              expect(commandId).toMatch(/\S/);
              expect(fields).toEqual({
                type: "thread.account-choice.set",
                threadId,
                createdBy: browser === "RuCode terminal CLI" ? "user" : "agent",
                ...entry.command,
                modelSelection:
                  "modelSelection" in entry.args ? entry.args.modelSelection : undefined,
              });
            } else if (
              command.type === "thread.model-selection.set" &&
              "modelSelection" in entry.args
            ) {
              expect(command.threadId).toBe(threadId);
              expect(command.modelSelection).toEqual(entry.args.modelSelection);
            } else {
              return Effect.die(new Error(`Unexpected ${command.type}`));
            }
            commands.push(command.type);
            return Effect.succeed({ sequence: commands.length, storedEvents: [] });
          },
        }),
      ),
    ).pipe(Layer.provideMerge(makeMcpTestBaseLayer({ name: "account-configure" })));
    const serverLayer = McpHttpServer.layerThreadToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(Layer.merge(threads, auth)),
    );
    const result = yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      return yield* server.callTool({
        name: "t3_thread_configure",
        arguments: cli ? { ...entry.args, threadId } : entry.args,
      });
    }).pipe(
      Effect.provide(serverLayer),
      Effect.provideService(AccountTurnPlannerSlot, { current: planner }),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "test-session",
        thread: cli
          ? undefined
          : { threadId, providerSessionId: "test-session", providerInstanceId: primaryId },
        client: cli ? { sessionId, label: "t3 thread cli", access: "full-access" } : undefined,
        issuedAt: 0,
        capabilities: new Set(["orchestration"] as const),
      }),
    );
    if ("error" in entry) {
      expect(result.isError).toBe(true);
      const detail = result.content[0];
      expect(detail?.type === "text" && JSON.parse(detail.text)).toEqual({
        _tag: "OrchestratorMcpFailure",
        code: "invalid_request",
        message: entry.error,
      });
      expect(commands).toEqual([]);
    } else {
      expect(result.structuredContent).toEqual({ sequence: 1 });
      expect(commands).toEqual([
        "command" in entry ? "thread.account-choice.set" : "thread.model-selection.set",
      ]);
    }
  }),
);

const asked = (key: string, summary: string) => ({
  key,
  summary,
  firstAskedAt: DateTime.makeUnsafe(0),
  lastAskedAt: DateTime.makeUnsafe(0),
});

const takeOvers = [
  { name: "takes the one the words name", question: "  Which  SAMPLE seeds ", dismissed: "seeds" },
  { name: "leaves both when the words name neither", question: "which shed", dismissed: null },
  { name: "leaves both when the words name both", question: "which sample", dismissed: null },
  { name: "leaves a coordinator's card to its own closing", question: "paint", dismissed: null },
  { name: "is refused to another thread", question: "seeds", dismissed: null, role: "overseen" },
  { name: "is refused to another coordinator", question: "seeds", dismissed: null, mine: false },
  { name: "is refused to an ordinary thread", question: "seeds", dismissed: null, ordinary: true },
  { name: "is refused to a linked agent", question: "seeds", dismissed: null, linked: "agent" },
  { name: "is Chief's too", question: "seeds", dismissed: "seeds", ordinary: true, chief: true },
  { name: "is a linked Chief's too", question: "seeds", dismissed: "seeds", linked: "Chief" },
] as const;

it.effect.each(takeOvers)("a coordinator takes a written question over: it $name", (entry) =>
  Effect.gen(function* () {
    const shell = liveThreadShell(threadId);
    const projection = idleThreadProjection(shell);
    const sent: Array<unknown> = [];
    const threads = Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.map(ThreadManagement.ThreadManagementService, (real) =>
        ThreadManagement.ThreadManagementService.of({
          ...real,
          getThreadShell: () => Effect.succeed(shell),
          getProjectThreadRecords: () =>
            Effect.succeed({
              ...projection,
              thread: {
                ...projection.thread,
                overseenByThreadId: "mine" in entry ? ThreadId.make("thread-elsewhere") : threadId,
                openQuestions: [
                  asked("seeds", "Which sample seeds?"),
                  asked("tin", "Which sample tin?"),
                  asked("call-1", "Paint the sample fence?"),
                ],
              },
            } as never),
          dispatch: (command) =>
            Effect.sync(() => {
              sent.push(command);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
      ),
    ).pipe(Layer.provideMerge(makeMcpTestBaseLayer({ name: "question-take-over" })));
    const result = yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      return yield* server.callTool({
        name: "t3_question_take_over",
        arguments: {
          threadId,
          question: entry.question,
          reason: "I ask it on a card",
        },
      });
    }).pipe(
      Effect.provide(
        McpHttpServer.layerThreadToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(threads),
        ),
      ),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "test-session",
        client:
          "linked" in entry
            ? ({
                sessionId: "session-1",
                label: "linked",
                access: "full-access",
                linked: true,
                senderChief: entry.linked === "Chief",
              } as const)
            : undefined,
        ...("chief" in entry ? { chiefThreadId: threadId } : {}),
        // A linked caller has no thread here; an ordinary one has no coordinator role.
        thread:
          "linked" in entry
            ? undefined
            : { threadId, providerSessionId: "test-session", providerInstanceId: primaryId },
        ...("linked" in entry || "ordinary" in entry
          ? {}
          : { coordinatorRole: "role" in entry ? entry.role : "coordinator" }),
        issuedAt: 0,
        capabilities: new Set(["orchestration"] as const),
      }),
      // A caller that is not offered the tool is told there is none.
      Effect.orElseSucceed(() => ({ isError: true })),
    );
    expect(result.isError).toBe(entry.dismissed === null);
    if (entry.dismissed === null) return expect(sent).toEqual([]);
    // The note names no sender: one from the coordinator would settle every open question.
    expect(sent).toMatchObject([
      { type: "message.dispatch", createdBy: "agent" },
      { type: "thread.question.dismiss", questionKey: entry.dismissed, takenOver: true },
    ]);
    expect(sent[0]).not.toHaveProperty("senderThreadId");
    expect((sent[0] as { text: string }).text).toContain("It was not answered");
  }),
);

const decodeCreatedThreads = Schema.decodeUnknownSync(OrchestratorMcpCreateThreadsResult);
const decodeFreshHandoff = Schema.decodeUnknownSync(OrchestratorMcpThreadFreshHandoffResult);
const decodeDelegation = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskResult);
const earlierAccount = AccountKey.make("personal-second");

const ownerCopy = (instance: string, provider: "codex" | "claudeAgent", owner: string) => ({
  instanceId: ProviderInstanceId.make(instance),
  provider,
  owner,
  key: AccountKey.make(`${instance}-account`),
  poolId: AccountPoolKey.make(`pool:${instance}`),
});
const workCodex = ownerCopy("codex-work", "codex", "org:work");
const personalClaude = ownerCopy("claude-personal", "claudeAgent", "personal");
const workClaude = ownerCopy("claude-work", "claudeAgent", "org:work");
const ownerCopies = [workCodex, personalClaude, workClaude];
const ownersBook: AccountPoolBook = {
  ...book,
  accounts: [
    ...book.accounts,
    ...ownerCopies.map(({ key, provider, owner }) => ({
      ...book.accounts[0]!,
      key,
      provider,
      owner,
    })),
  ],
  pools: [
    ...book.pools,
    ...ownerCopies.map(({ poolId: id, provider, owner }) => ({
      ...book.pools[0]!,
      id,
      provider,
      settings: { ...book.pools[0]!.settings, name: null, owner },
    })),
  ],
  memberships: [
    book.memberships[0]!,
    { ...book.memberships[0]!, accountKey: earlierAccount },
    { ...book.memberships[0]!, poolId: focusedPool },
    ...ownerCopies.map(({ key, poolId: id }) => ({
      ...book.memberships[0]!,
      accountKey: key,
      poolId: id,
    })),
  ],
  instances: [
    ...book.instances.map((row) => ({
      ...row,
      accountKey: row.instanceId === primaryId ? accountKey : earlierAccount,
    })),
    ...ownerCopies.map(({ instanceId, key, poolId: id }) => ({
      ...book.instances[0]!,
      instanceId,
      accountKey: key,
      poolId: id,
    })),
  ],
  machineDefaults: [
    { environmentId, provider: "codex", poolId, stamp },
    { environmentId, provider: "claudeAgent", poolId: personalClaude.poolId, stamp },
  ],
};

const accountPlanning = Effect.fnUntraced(function* (
  used: number,
  live = { book: ownersBook, spent: new Set<ProviderInstanceId>() },
) {
  const now = yield* DateTime.now;
  const model = "gpt-5";
  const member = (instanceId: ProviderInstanceId, provider: string, key: AccountKey) => ({
    instanceId,
    driver: ProviderDriverKind.make(provider),
    key,
    resetsAt: DateTime.add(now, { days: 1 }),
    used: 50,
  });
  const members = [
    { ...member(primaryId, "codex", accountKey), resetsAt: DateTime.add(now, { days: 2 }), used },
    member(copyId, "codex", earlierAccount),
    ...ownerCopies.map(({ instanceId, provider, key }) => member(instanceId, provider, key)),
  ];
  const signIns = members.map(({ instanceId, key }) => ({
    instanceId,
    accountKey: key,
    observedAccountKey: key,
    origin: "addAccount" as const,
    status: "signedIn" as const,
    mismatchKind: null,
    loginExpiresAt: null,
    boundaryOverride: false,
    eligibleForAutomatic: true,
    checkedAt: now,
  }));
  const providers: ReadonlyArray<ServerProvider> = members.map(({ instanceId, driver }) => ({
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: DateTime.formatIso(now),
    models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  }));
  const state = Layer.succeed(AccountSwitchingState, {
    snapshot: Effect.sync(() => ({
      book: live.book,
      registry: { environmentId, machineScope: "any" as const, accounts: [], pools: [], signIns },
      providers,
      readings: members.map(({ key, instanceId, resetsAt, used }) => ({
        accountKey: key,
        providerInstanceIds: [instanceId],
        limitedUntil: null,
        activeSessions: 0,
        lastReadingAt: now,
        windows: [
          {
            windowId: "weekly",
            kind: "weekly" as const,
            label: "Weekly",
            usedPercent: live.spent.has(instanceId) ? 100 : used,
            resetsAt,
            windowDurationMins: 10_080,
            observedAt: now,
            stale: false,
            pointsPerHour: null,
            pace: null,
            runsOutAt: null,
            unusedAtResetPercent: null,
          },
        ],
      })),
      settings: DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
      readAt: now,
    })),
    refresh: () => Effect.die("delegation cannot refresh sign-ins"),
  });
  const base = makeMcpTestBaseLayer({
    name: "account-delegation",
    settings: {
      providerInstances: Object.fromEntries(
        members.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
      ),
    },
    adapterRegistry: ProviderAdapters.layerFromAdapters(
      members.map(({ instanceId, driver }) =>
        makeScriptedProviderAdapter({
          instanceId,
          driver,
          model,
          cwd: "/fixture",
          capabilities: CodexProviderCapabilities,
          turns: [],
        }),
      ),
    ),
    providerRegistry: ProviderRegistryMock.layer(providers),
  });
  const planner = accountPlannerLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        state,
        UsageLedgerStore.layer,
        Layer.succeed(ClaudePoolMemory, {
          prepare: () => Effect.succeed(null),
        }),
      ),
    ),
    Layer.provideMerge(base),
  );
  return planner;
});

const startParent = Effect.fnUntraced(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  slot: { current: AccountTurnPlanner["Service"] | null },
  pool: AccountPoolKey | null = poolId,
  instanceId = primaryId,
  running = true,
) {
  const model = "gpt-5";
  const { projectId } = liveThreadShell(threadId);
  const installed = slot.current;
  slot.current = null;
  yield* threads.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-parent"),
    threadId,
    projectId,
    title: "Parent",
    modelSelection: { instanceId, model },
    ...(pool && { poolId: pool }),
    branch: null,
    worktreePath: "/fixture",
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
  });
  if (running)
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send-parent"),
      threadId,
      messageId: MessageId.make("start-parent"),
      text: "Start",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
  slot.current = installed;
});

const agentScope = {
  environmentId,
  requestNamespace: "test-delegation",
  thread: { threadId, providerSessionId: "test-session", providerInstanceId: primaryId },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"] as const),
};

it.effect.each([
  {
    name: "a named instance",
    explicit: true,
    used: 50,
    instance: primaryId,
    choice: { _tag: "picked", accountKey },
  },
  { name: "no account", explicit: false, used: 50, instance: copyId, choice: undefined },
  {
    name: "a new top-level thread following a named pool",
    pool: "Focused",
    used: 50,
    instance: primaryId,
    choice: { _tag: "automatic" },
  },
  {
    name: "a delegated task following a named pool",
    delegatedPool: "Focused",
    used: 50,
    instance: primaryId,
    choice: { _tag: "automatic" },
  },
  {
    name: "a named instance at exactly its keep amount",
    explicit: true,
    used: 98,
    instance: copyId,
    choice: { _tag: "automatic" },
  },
  {
    name: "the instance of the account a person pinned the parent to",
    explicit: true,
    parentPin: { _tag: "pinned", accountKey },
    used: 50,
    instance: primaryId,
    choice: { _tag: "pinned", accountKey, inheritedFrom: threadId },
  },
] as const)("chooses an account through MCP with $name", (entry) =>
  Effect.gen(function* () {
    const model = "gpt-5";
    const planner = yield* accountPlanning(entry.used);
    const serverLayer = McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(planner),
    );
    const slot: { current: AccountTurnPlanner["Service"] | null } = { current: null };
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* startParent(threads, slot);
      if ("parentPin" in entry) {
        yield* threads.dispatch({
          type: "thread.account-choice.set",
          commandId: CommandId.make("person-pins-parent"),
          threadId,
          choice: entry.parentPin,
          createdBy: "user",
        });
      }
      if ("pool" in entry) {
        const result = yield* server.callTool({
          name: "create_threads",
          arguments: { threads: [{ title: "Focused work", target: { model, pool: entry.pool } }] },
        });
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        const created = decodeCreatedThreads(result.structuredContent).threads[0]!;
        const child = yield* threads.getThreadShell(created.threadId);
        expect(child?.providerInstanceId).toBe(entry.instance);
        expect(child?.accountChoice).toEqual(entry.choice);
        expect(child?.accountPool).toEqual({ poolId: focusedPool, from: "thread" });
        return;
      }
      const result = yield* server.callTool({
        name: "delegate_task",
        arguments: {
          task: "Research",
          target: {
            model,
            ...("explicit" in entry && entry.explicit && { providerInstanceId: primaryId }),
            ...("delegatedPool" in entry && { pool: entry.delegatedPool }),
          },
        },
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const delegated = decodeDelegation(result.structuredContent);
      expect(delegated.providerInstanceId).toBe(entry.instance);
      if (delegated.childThreadId === null)
        return yield* Effect.die("Expected a local delegated child");
      const child = yield* threads.getThreadShell(delegated.childThreadId);
      expect(child?.accountChoice).toEqual(entry.choice);
      expect(child?.accountPool).toEqual(
        "delegatedPool" in entry
          ? { poolId: focusedPool, from: "thread" }
          : { poolId, from: "parent" },
      );
    }).pipe(
      Effect.provide(serverLayer),
      Effect.provideService(AccountTurnPlannerSlot, slot),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provideService(McpInvocationContext.McpInvocationContext, agentScope),
    );
  }),
);

it.effect.each(
  ["create_threads", "delegate_task"].flatMap((tool) => [
    { tool, pool: workCodex.poolId, refused: false },
    { tool, pool: poolId, refused: true },
  ]),
)(
  "$tool from a thread with no pool, naming $pool, goes by the project's pool",
  ({ tool, pool, refused }) =>
    Effect.gen(function* () {
      const model = "gpt-5";
      const serverLayer = McpHttpServer.layerOrchestratorToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(yield* accountPlanning(50)),
      );
      const slot: { current: AccountTurnPlanner["Service"] | null } = { current: null };
      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* startParent(threads, slot, null);
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          projectSettingsOverrides: {
            [liveThreadShell(threadId).projectId]: {
              accountPools: { codex: workCodex.poolId },
            },
          },
        });
        const target = { model, pool };
        const result = yield* server.callTool({
          name: tool,
          arguments:
            tool === "delegate_task"
              ? { task: "Research", target }
              : { threads: [{ title: "Research", target }] },
        });
        if (refused) {
          expect(result.isError).toBe(true);
          expect(JSON.stringify(result.content)).toContain("personRequired");
          return;
        }
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        const childId =
          tool === "delegate_task"
            ? decodeDelegation(result.structuredContent).childThreadId!
            : decodeCreatedThreads(result.structuredContent).threads[0]!.threadId;
        expect(yield* threads.getThreadShell(childId)).toMatchObject({
          providerInstanceId: workCodex.instanceId,
          accountPool: { poolId: workCodex.poolId, from: "thread" },
        });
      }).pipe(
        Effect.provide(serverLayer),
        Effect.provideService(AccountTurnPlannerSlot, slot),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provideService(McpInvocationContext.McpInvocationContext, agentScope),
      );
    }),
);

const inOwnPool = (copy: typeof workClaude) => ({
  providerInstanceId: copy.instanceId,
  accountChoice: { _tag: "picked", accountKey: copy.key },
  accountPool: { poolId: copy.poolId, from: "account" },
});

it.effect("a named copy starts in its own pool, not the calling thread's", () =>
  Effect.gen(function* () {
    const serverLayer = McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(yield* accountPlanning(50)),
    );
    const slot: { current: AccountTurnPlanner["Service"] | null } = { current: null };
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* startParent(threads, slot);
      const delegated = yield* server.callTool({
        name: "delegate_task",
        arguments: {
          task: "Research",
          target: { model: "gpt-5", providerInstanceId: workClaude.instanceId },
        },
      });
      expect(delegated.isError, JSON.stringify(delegated.content)).not.toBe(true);
      const { childThreadId } = decodeDelegation(delegated.structuredContent);
      expect(yield* threads.getThreadShell(childThreadId!)).toMatchObject(inOwnPool(workClaude));

      const created = yield* server.callTool({
        name: "create_threads",
        arguments: {
          threads: [
            { title: "Work", target: { model: "gpt-5", providerInstanceId: workCodex.instanceId } },
          ],
        },
      });
      expect(created.isError, JSON.stringify(created.content)).not.toBe(true);
      const [thread] = decodeCreatedThreads(created.structuredContent).threads;
      expect(yield* threads.getThreadShell(thread!.threadId)).toMatchObject(inOwnPool(workCodex));
    }).pipe(
      Effect.provide(serverLayer),
      Effect.provideService(AccountTurnPlannerSlot, slot),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provideService(McpInvocationContext.McpInvocationContext, agentScope),
    );
  }),
);

it.effect.each([
  { parent: "a thread with no pool", parentPool: null, target: {}, work: workCodex },
  {
    parent: "a thread of the other provider",
    parentPool: poolId,
    target: { driverKind: "claudeAgent" },
    work: workClaude,
  },
])("a task delegated from $parent follows the project's pool", ({ parentPool, target, work }) =>
  Effect.gen(function* () {
    const serverLayer = McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(yield* accountPlanning(50)),
    );
    const slot: { current: AccountTurnPlanner["Service"] | null } = { current: null };
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* startParent(threads, slot, parentPool);
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        projectSettingsOverrides: {
          [liveThreadShell(threadId).projectId]: {
            accountPools: { [work.provider]: work.poolId },
          },
        },
      });
      const result = yield* server.callTool({
        name: "delegate_task",
        arguments: { task: "Research", target: { model: "gpt-5", ...target } },
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const { childThreadId } = decodeDelegation(result.structuredContent);
      expect(yield* threads.getThreadShell(childThreadId!)).toMatchObject({
        createdBy: "agent",
        providerInstanceId: work.instanceId,
        accountPool: { poolId: work.poolId, from: "project" },
      });
    }).pipe(
      Effect.provide(serverLayer),
      Effect.provideService(AccountTurnPlannerSlot, slot),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provideService(McpInvocationContext.McpInvocationContext, agentScope),
    );
  }),
);

const launchLayer = Effect.fnUntraced(function* (
  accounts: { readonly used: number; readonly book?: AccountPoolBook } = { used: 50 },
) {
  const sessionId = AuthSessionId.make("terminal-session");
  const dependencies = Layer.mergeAll(
    yield* accountPlanning(
      accounts.used,
      accounts.book && { book: accounts.book, spent: new Set<ProviderInstanceId>() },
    ),
    Layer.succeed(LauncherTidying.LauncherTidying, { launched: () => Effect.void }),
    DocumentText.layer.pipe(Layer.provide(NodeServices.layer)),
    Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
      listClientSessions: () =>
        Effect.succeed([{ current: true, client: { browser: "RuCode terminal CLI" } }]),
    } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
  );
  return {
    sessionId,
    dependencies,
    layer: Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer),
      Layer.mergeAll(McpHttpServer.layerThreadToolkit, McpHttpServer.layerOrchestratorToolkit).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      ),
    ).pipe(Layer.provideMerge(dependencies)),
  };
});

const seedProject = Effect.fnUntraced(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const { projectId } = liveThreadShell(threadId);
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make("seed:project"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: "2026-01-01T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "fixture",
      workspaceRoot: process.cwd(),
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  });
  return projectId;
});

const launchThread = Effect.fnUntraced(function* (
  projectId: ProjectId,
  target: { readonly modelSelection?: ModelSelection; readonly pool?: string },
) {
  const toolkit = yield* ProjectToolkit;
  const [launched] = yield* toolkit
    .handle("t3_thread_launch", {
      projectId,
      title: "Launched",
      ...target,
      workspaceStrategy: { type: "root" },
    })
    .pipe(Stream.unwrap, Stream.runCollect);
  expect(launched?.isFailure, JSON.stringify(launched?.result)).toBe(false);
  return (launched!.result as { readonly threadId: ThreadId }).threadId;
});

const launchOn = Effect.fnUntraced(function* ({ instanceId }: { instanceId: ProviderInstanceId }) {
  return yield* launchThread(yield* seedProject(), {
    modelSelection: { instanceId, model: "gpt-5" },
  });
});

it.effect("a thread an agent launches with a pool follows it over the named instance", () =>
  Effect.gen(function* () {
    const { layer } = yield* launchLayer();
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launchThread(yield* seedProject(), {
        modelSelection: { instanceId: copyId, model: "gpt-5" },
        pool: "Focused",
      });
      expect(yield* threads.getThreadShell(launched)).toMatchObject({
        createdBy: "agent",
        providerInstanceId: primaryId,
        accountChoice: { _tag: "automatic" },
        accountPool: { poolId: focusedPool, from: "thread" },
      });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...agentScope,
        thread: undefined,
        client: { sessionId: "agent-session", label: "Claude Code", access: "full-access" },
      }),
    );
  }).pipe(Effect.provideService(AccountTurnPlannerSlot, { current: null })),
);

it.effect("a launch that names an account at its limit says which one the pool picked", () =>
  Effect.gen(function* () {
    const personal = { removed: false, crossingAcceptedAt: null, stamp };
    const book: AccountPoolBook = {
      ...ownersBook,
      memberships: [accountKey, earlierAccount].map((key, order) => ({
        accountKey: key,
        poolId,
        existence: personal,
        settings: { backup: false, order, keep: null, stamp },
      })),
      instances: ownersBook.instances.map((row) =>
        row.instanceId === copyId ? { ...row, accountKey: earlierAccount } : row,
      ),
    };
    const { layer } = yield* launchLayer({ used: 100, book });
    yield* Effect.gen(function* () {
      const [launched] = yield* (yield* ProjectToolkit)
        .handle("t3_thread_launch", {
          projectId: yield* seedProject(),
          title: "Named",
          account: accountKey,
          modelSelection: { instanceId: primaryId, model: "gpt-5" },
          workspaceStrategy: { type: "root" },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(launched?.result).toMatchObject({
        modelSelection: { instanceId: copyId },
        accountNotice: `Asked for ${accountKey}, but the account pool picked ${copyId}: ${accountKey} is at its usage limit.`,
      });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...agentScope,
        thread: undefined,
        client: { sessionId: "agent-session", label: "Claude Code", access: "full-access" },
      }),
    );
  }).pipe(Effect.provideService(AccountTurnPlannerSlot, { current: null })),
);

it.effect("a person's plain terminal start follows the project's pool", () =>
  Effect.gen(function* () {
    const { layer, sessionId } = yield* launchLayer();
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const projectId = yield* seedProject();
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        projectSettingsOverrides: {
          [projectId]: {
            accountPools: { codex: focusedPool },
            defaultModelSelection: { instanceId: copyId, model: "gpt-5" },
          },
        },
      });
      expect(yield* threads.getThreadShell(yield* launchThread(projectId, {}))).toMatchObject({
        createdBy: "user",
        providerInstanceId: primaryId,
        accountPool: { poolId: focusedPool, from: "project" },
      });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...agentScope,
        thread: undefined,
        client: { sessionId, label: "t3 thread cli", access: "full-access" },
      }),
    );
  }).pipe(Effect.provideService(AccountTurnPlannerSlot, { current: null })),
);

it.effect("a thread an agent launches on a personal login follows the project's pool", () =>
  Effect.gen(function* () {
    const { layer } = yield* launchLayer();
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const projectId = yield* seedProject();
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        projectSettingsOverrides: {
          [projectId]: {
            accountPools: { codex: workCodex.poolId },
            defaultModelSelection: { instanceId: copyId, model: "gpt-5" },
          },
        },
      });
      expect(yield* threads.getThreadShell(yield* launchThread(projectId, {}))).toMatchObject({
        createdBy: "agent",
        providerInstanceId: workCodex.instanceId,
        accountPool: { poolId: workCodex.poolId, from: "project" },
      });
      const [named] = yield* (yield* ProjectToolkit)
        .handle("t3_thread_launch", {
          projectId,
          title: "Named",
          modelSelection: { instanceId: copyId, model: "gpt-5" },
          workspaceStrategy: { type: "root" },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(named?.result).toMatchObject({
        message: expect.stringContaining("crossingNotAccepted"),
      });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...agentScope,
        thread: undefined,
        client: { sessionId: "agent-session", label: "Claude Code", access: "full-access" },
      }),
    );
  }).pipe(Effect.provideService(AccountTurnPlannerSlot, { current: null })),
);

it.effect("a person's terminal start on another owner's copy follows that copy's pool", () =>
  Effect.gen(function* () {
    const { layer, sessionId } = yield* launchLayer();
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launchOn(workClaude);
      const shell = yield* threads.getThreadShell(launched);
      expect(shell).toMatchObject({
        createdBy: "user",
        providerInstanceId: workClaude.instanceId,
        accountChoice: { _tag: "picked", accountKey: workClaude.key },
        accountPool: { poolId: workClaude.poolId, from: "thread" },
      });
      expect(shell?.acceptedCrossings).toMatchObject([
        {
          target: { _tag: "pool", poolId: workClaude.poolId },
          fromOwner: "personal",
          toOwner: "org:work",
        },
      ]);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...agentScope,
        thread: undefined,
        client: { sessionId, label: "t3 thread cli", access: "full-access" },
      }),
    );
  }).pipe(Effect.provideService(AccountTurnPlannerSlot, { current: null })),
);

it.effect("an agent cannot move a deleted pool's thread to another owner's pool", () =>
  Effect.gen(function* () {
    const live = { book: ownersBook, spent: new Set<ProviderInstanceId>() };
    const serverLayer = McpHttpServer.layerThreadToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(yield* accountPlanning(50, live)),
    );
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-personal"),
        threadId,
        projectId: liveThreadShell(threadId).projectId,
        title: "Personal work",
        modelSelection: { instanceId: primaryId, model: "gpt-5" },
        branch: null,
        worktreePath: "/fixture",
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      // Nobody chose this pool on the thread, so an agent is not held back by a person's choice.
      const created = yield* threads.getThreadShell(threadId);
      expect(created?.accountPool).toEqual({ poolId, from: "machine" });
      // Either personal copy; which one the pool picked is not what is under test.
      const personal = created!.providerInstanceId;
      expect([primaryId, copyId]).toContain(personal);
      // Written by hand: only sync can replace a pool with one of another owner.
      live.book = {
        ...live.book,
        pools: live.book.pools.map((pool) =>
          pool.id === poolId
            ? {
                ...pool,
                existence: { ...pool.existence, removed: true, replacedBy: workCodex.poolId },
              }
            : pool,
        ),
      };
      const send = (id: string) =>
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: "Continue",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
      const runs = threads
        .getThreadProjection(threadId)
        .pipe(
          Effect.map(({ runs }) =>
            runs.map((run) => ({ on: run.providerInstanceId, status: run.status })),
          ),
        );
      yield* send("before");
      expect(yield* runs).toEqual([{ on: personal, status: "failed" }]);

      const configured = yield* server.callTool({
        name: "t3_thread_configure",
        arguments: { threadId, pool: workCodex.poolId },
      });
      // The deleted pool's accounts stay members of its replacement, so the thread only leaves its
      // personal account once that one has no room.
      live.spent.add(primaryId).add(copyId);
      yield* send("after");
      expect({
        agentRefused: configured.isError === true,
        nextRun: (yield* runs).at(-1),
      }).toEqual({ agentRefused: true, nextRun: { on: personal, status: "failed" } });
    }).pipe(
      Effect.provide(serverLayer),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...agentScope,
        thread: undefined,
        client: { sessionId: "agent-session", label: "Claude Code", access: "full-access" },
      }),
    );
  }).pipe(Effect.provideService(AccountTurnPlannerSlot, { current: null })),
);

it.effect("an agent moves a thread it launched to another provider until a person chooses", () =>
  Effect.gen(function* () {
    const { layer } = yield* launchLayer();
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launchOn(personalClaude);
      expect(yield* threads.getThreadShell(launched)).toMatchObject(inOwnPool(personalClaude));
      const configure = (instanceId: ProviderInstanceId) =>
        server.callTool({
          name: "t3_thread_configure",
          arguments: { threadId: launched, modelSelection: { instanceId, model: "gpt-5" } },
        });
      const moved = yield* configure(copyId);
      expect(moved.isError, JSON.stringify(moved.content)).not.toBe(true);
      const onCodex = {
        providerInstanceId: copyId,
        accountChoice: { _tag: "picked", accountKey: earlierAccount },
        accountPool: { poolId, from: "thread" },
      };
      expect(yield* threads.getThreadShell(launched)).toMatchObject(onCodex);
      const again = yield* configure(primaryId);
      expect(again.isError, JSON.stringify(again.content)).not.toBe(true);

      yield* threads.dispatch({
        type: "thread.account-choice.set",
        commandId: CommandId.make("person-picks"),
        threadId: launched,
        choice: { _tag: "picked", accountKey },
        createdBy: "user",
      });
      const refused = yield* configure(copyId);
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("personRequired");
      expect((yield* threads.getThreadShell(launched))?.providerInstanceId).toBe(primaryId);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...agentScope,
        thread: undefined,
        client: { sessionId: "agent-session", label: "Claude Code", access: "full-access" },
      }),
    );
  }).pipe(Effect.provideService(AccountTurnPlannerSlot, { current: null })),
);

it.effect.each([
  {
    name: "an agent names an account in the copy's own pool",
    person: false,
    account: workCodex.key,
    from: "account",
  },
  {
    name: "a person names an account in the project's pool",
    person: true,
    account: workCodex.key,
    from: "project",
  },
  {
    name: "a person names nothing and the project has a pool",
    person: true,
    account: undefined,
    from: "project",
  },
])("a fresh handoff ignores the source thread's pool when $name", ({ person, account, from }) =>
  Effect.gen(function* () {
    const { layer, sessionId } = yield* launchLayer();
    const slot: { current: AccountTurnPlanner["Service"] | null } = { current: null };
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const fs = yield* FileSystem.FileSystem;
      const file = yield* fs.makeTempFileScoped({ suffix: ".md" });
      yield* fs.writeFileString(file, "Continue the work.");
      const projectId = yield* seedProject();
      if (person) {
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          projectSettingsOverrides: {
            [projectId]: { accountPools: { codex: workCodex.poolId } },
          },
        });
      }
      const installed = slot.current;
      slot.current = null;
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-source"),
        threadId,
        projectId,
        title: "Source",
        modelSelection: { instanceId: workCodex.instanceId, model: "gpt-5" },
        poolId,
        branch: null,
        worktreePath: null,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      slot.current = installed;

      const result = yield* server.callTool({
        name: "t3_thread_fresh_handoff",
        arguments: { threadId, file, ...(account && { account }) },
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const fresh = decodeFreshHandoff(result.structuredContent);
      expect(yield* threads.getThreadShell(fresh.threadId)).toMatchObject({
        ...(account && inOwnPool(workCodex)),
        accountPool: { poolId: workCodex.poolId, from },
      });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(AccountTurnPlannerSlot, slot),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...agentScope,
        thread: undefined,
        client: {
          sessionId,
          label: person ? "t3 thread cli" : "Claude Code",
          access: "full-access",
        },
      }),
    );
  }),
);

// The pin rule: a pinned thread's agent may not name another account, pool or sign-in of the pinned
// provider. A delegated task or fresh hand-off here with nothing named keeps the pin and the pool; any
// other new thread is not the pinned work, so it starts on Automatic, or on the sign-in a launch must
// name. The pin does not reach another machine. Every expected answer below is read off that rule.
const REFUSED = "refused: a person must choose";
/** The tool has no parameter for it. */
const ABSENT = "no such parameter";
const ran = (
  how: "picked" | "pinned" | "automatic",
  account: string | null,
  pool: string,
  signIn: string,
) => `${how} ${account ?? "any"}, in ${pool}, on ${signIn}`;
const sentAs = (account: string | null, pool: string | null, signIn: string | null) =>
  `sent account ${account}, pool ${pool}, sign-in ${signIn}`;
/** Codex copies: `codex` holds personal-spare, the only Focused account; the other resets first. */
const NAMED = [
  ran("picked", earlierAccount, poolId, copyId),
  ran("automatic", null, focusedPool, primaryId),
  ran("picked", earlierAccount, poolId, copyId),
];
const AUTOMATIC = ran("automatic", null, poolId, copyId);
const OWN_PICK = ran("picked", accountKey, poolId, primaryId);
const OWN_CLAUDE_PICK = ran(
  "picked",
  personalClaude.key,
  personalClaude.poolId,
  personalClaude.instanceId,
);
/** Configuring records the choice; the next turn assigns the pool and moves the sign-in. */
const UNCHANGED = ran("automatic", null, "no pool yet", primaryId);
const KEEPS = {
  same: ran("pinned", accountKey, focusedPool, primaryId),
  other: ran("pinned", personalClaude.key, personalClaude.poolId, personalClaude.instanceId),
};

const box = EnvironmentId.make("box");
type Named = {
  readonly account?: string;
  readonly pool?: string;
  readonly signIn?: string;
  readonly own?: true;
};
const namings: ReadonlyArray<Named> = [
  { account: earlierAccount },
  { pool: "Focused" },
  { signIn: copyId },
  { own: true },
  {},
];
const columns = [
  "an account",
  "a pool",
  "only another sign-in id",
  "only its own sign-in id",
  "nothing",
];

interface PinCaller {
  readonly name: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: "codex" | "claudeAgent";
  /** Null when no person chose one. */
  readonly pool: AccountPoolKey | null;
  readonly pin?: ThreadAccountMode;
}
const pinCallers = {
  same: {
    name: "pinned to the provider it names, outside the default pool",
    instanceId: primaryId,
    driver: "codex",
    pool: focusedPool,
    pin: { _tag: "pinned", accountKey },
  },
  other: {
    name: "pinned to another provider",
    instanceId: personalClaude.instanceId,
    driver: "claudeAgent",
    pool: personalClaude.poolId,
    pin: { _tag: "pinned", accountKey: personalClaude.key },
  },
  automatic: { name: "on Automatic", instanceId: primaryId, driver: "codex", pool: null },
} satisfies Record<string, PinCaller>;

const model = "gpt-5";
/** A task names Codex by its driver, so it can name an account, a pool or nothing there. */
const taskTarget = ({ signIn, own, ...named }: Named, caller: PinCaller) => ({
  model,
  driverKind: own ? caller.driver : "codex",
  ...named,
  ...((signIn || own) && { providerInstanceId: signIn ?? caller.instanceId }),
});
/** Inside a thread a launch here must name a model, so naming nothing is naming the caller's own. */
const launchTarget = ({ signIn, own: _, ...named }: Named, caller: PinCaller) => ({
  ...named,
  modelSelection: {
    instanceId: signIn ?? (named.account || named.pool ? primaryId : caller.instanceId),
    model,
  },
});
const launchHere = {
  tool: "t3_thread_launch",
  expected: {
    same: [REFUSED, REFUSED, REFUSED, OWN_PICK, OWN_PICK],
    other: [...NAMED, OWN_CLAUDE_PICK, OWN_CLAUDE_PICK],
    automatic: [...NAMED, OWN_PICK, OWN_PICK],
  },
};

interface PinRoute {
  readonly name: string;
  readonly tool: string;
  readonly args: (named: Named, caller: PinCaller, file: string) => Record<string, unknown>;
  readonly expected: Record<keyof typeof pinCallers, ReadonlyArray<string>>;
}
const pinRoutes: ReadonlyArray<PinRoute> = [
  {
    name: "delegate here",
    tool: "delegate_task",
    args: (named, caller) => ({ task: "Research", target: taskTarget(named, caller) }),
    expected: {
      same: [REFUSED, REFUSED, REFUSED, KEEPS.same, KEEPS.same],
      other: [...NAMED, KEEPS.other, AUTOMATIC],
      automatic: [...NAMED, OWN_PICK, AUTOMATIC],
    },
  },
  {
    // A task always carries a sign-in id for its model; that machine heeds it only as `account`.
    name: "delegate to another machine",
    tool: "delegate_task",
    args: (named, caller) => ({
      task: "Research",
      target: { ...taskTarget(named, caller), environmentId: box, projectId: "project:box" },
    }),
    expected: {
      same: [
        REFUSED,
        REFUSED,
        REFUSED,
        sentAs(null, null, primaryId),
        sentAs(null, null, primaryId),
      ],
      other: [
        sentAs(earlierAccount, null, primaryId),
        sentAs(null, "Focused", primaryId),
        sentAs(copyId, null, copyId),
        sentAs(null, null, personalClaude.instanceId),
        sentAs(null, null, primaryId),
      ],
      automatic: [
        sentAs(earlierAccount, null, primaryId),
        sentAs(null, "Focused", primaryId),
        sentAs(copyId, null, copyId),
        sentAs(primaryId, null, primaryId),
        sentAs(null, null, primaryId),
      ],
    },
  },
  {
    name: "create_threads",
    tool: "create_threads",
    args: (named, caller) => ({
      threads: [{ title: "Research", target: taskTarget(named, caller) }],
    }),
    expected: {
      same: [REFUSED, REFUSED, REFUSED, OWN_PICK, AUTOMATIC],
      other: [...NAMED, OWN_CLAUDE_PICK, AUTOMATIC],
      automatic: [...NAMED, OWN_PICK, AUTOMATIC],
    },
  },
  {
    ...launchHere,
    name: "t3_thread_launch here",
    args: (named, caller) => ({ title: "Research", ...launchTarget(named, caller) }),
  },
  {
    // Only a linked machine's word counts for these two, so they change nothing here.
    ...launchHere,
    name: "t3_thread_launch here, claiming a parent on another machine",
    args: (named, caller) => ({
      title: "Research",
      delegatedFrom: { environmentId: box, threadId: "box-parent", title: "Parent" },
      ...launchTarget(named, caller),
    }),
  },
  {
    ...launchHere,
    name: "t3_thread_launch here, claiming a workflow run",
    args: (named, caller) => ({
      title: "Research",
      workflowRun: { environmentId: box, runId: "run-1", workflow: "fix", step: "write" },
      ...launchTarget(named, caller),
    }),
  },
  {
    name: "t3_thread_launch on another machine",
    tool: "t3_thread_launch",
    args: (named, caller) => ({
      title: "Research",
      environmentId: box,
      projectId: "project:box",
      ...(Object.keys(named).length > 0 && launchTarget(named, caller)),
    }),
    expected: {
      same: [REFUSED, REFUSED, REFUSED, REFUSED, sentAs(null, null, null)],
      other: [REFUSED, REFUSED, REFUSED, REFUSED, sentAs(null, null, null)],
      automatic: [
        sentAs(earlierAccount, null, primaryId),
        sentAs(null, "Focused", primaryId),
        sentAs(null, null, copyId),
        sentAs(null, null, primaryId),
        sentAs(null, null, null),
      ],
    },
  },
  {
    // It runs on the source thread's provider, so any name takes the work off the pinned account.
    name: "fresh hand-off here",
    tool: "t3_thread_fresh_handoff",
    args: ({ account, pool }, _caller, file) => ({
      file,
      ...(account && { account }),
      ...(pool && { pool }),
    }),
    expected: {
      same: [REFUSED, REFUSED, ABSENT, ABSENT, KEEPS.same],
      other: [REFUSED, REFUSED, ABSENT, ABSENT, KEEPS.other],
      automatic: [NAMED[0]!, NAMED[1]!, ABSENT, ABSENT, AUTOMATIC],
    },
  },
  {
    name: "fresh hand-off to another machine",
    tool: "t3_thread_fresh_handoff",
    args: ({ account, pool }, _caller, file) => ({
      file,
      targetEnvironmentId: box,
      targetProjectId: "project:box",
      ...(account && { account }),
      ...(pool && { pool }),
    }),
    expected: {
      same: [REFUSED, REFUSED, ABSENT, ABSENT, sentAs(null, null, null)],
      other: [REFUSED, REFUSED, ABSENT, ABSENT, sentAs(null, null, null)],
      automatic: [
        sentAs(earlierAccount, null, null),
        sentAs(null, "Focused", null),
        ABSENT,
        ABSENT,
        sentAs(null, null, null),
      ],
    },
  },
  {
    // It moves the thread itself, so leaving for another provider leaves the pinned account too.
    name: "t3_thread_configure",
    tool: "t3_thread_configure",
    args: (named, caller) => ({ threadId, ...launchTarget(named, caller) }),
    expected: {
      same: [REFUSED, REFUSED, REFUSED, KEEPS.same, KEEPS.same],
      other: [REFUSED, REFUSED, REFUSED, KEEPS.other, KEEPS.other],
      automatic: [
        ran("picked", earlierAccount, "no pool yet", primaryId),
        NAMED[1]!,
        ran("picked", earlierAccount, "no pool yet", copyId),
        UNCHANGED,
        UNCHANGED,
      ],
    },
  },
  {
    // The person accepts the move; ThreadHandoff.test.ts proves the pin travels with it.
    name: "move to another machine",
    tool: "t3_thread_handoff",
    args: () => ({ environmentId: box }),
    expected: {
      same: [ABSENT, ABSENT, ABSENT, ABSENT, KEEPS.same],
      other: [ABSENT, ABSENT, ABSENT, ABSENT, KEEPS.other],
      automatic: [ABSENT, ABSENT, ABSENT, ABSENT, UNCHANGED],
    },
  },
];

type SentCall = {
  readonly tool: string;
  readonly environmentId: EnvironmentId;
  readonly params: Record<string, any>;
};

/** The laptop's real toolkits, planner and orchestrator; what goes to the box is only recorded. */
const pinLayer = Effect.fnUntraced(function* (
  sent: Array<SentCall>,
  reply: { readonly runsOn?: ProviderInstanceId; readonly accountNotice?: string } = {},
) {
  const { layer: _, dependencies } = yield* launchLayer();
  const linked = Layer.mergeAll(
    Layer.effect(
      PeerForwarding.PeerForwarding,
      Effect.map(PeerForwarding.PeerForwarding, (real) => ({
        ...real,
        call: ((_scope, tool, environmentId, params) =>
          Effect.sync(() => {
            if (tool.name === "orchestrator_capabilities")
              return {
                providers: (
                  [
                    [primaryId, "codex"],
                    [copyId, "codex"],
                    [personalClaude.instanceId, "claudeAgent"],
                  ] as const
                ).map(([providerInstanceId, driverKind]) => ({
                  providerInstanceId,
                  driverKind,
                  canRunChildTask: true,
                })),
              };
            sent.push({
              tool: tool.name,
              environmentId,
              params: params as Record<string, unknown>,
            });
            return {
              threadId: ThreadId.make("box-thread"),
              link: "[Research](thread:box-thread)",
              projectId: "project:box",
              modelSelection: { instanceId: reply.runsOn ?? copyId, model },
              runId: null,
              status: null,
              ...(reply.accountNotice && { accountNotice: reply.accountNotice }),
            };
          })) as PeerForwarding.PeerForwarding["Service"]["call"],
        waitForThread: () => Effect.never,
        readThread: () => Effect.never,
      })),
    ),
    Layer.effect(
      PeerLinks.PeerLinks,
      Effect.map(PeerLinks.PeerLinks, (real) => ({
        ...real,
        get: () =>
          Effect.succeedSome({
            environmentId: box,
            label: "Box",
            access: "full-access",
          }) as unknown as ReturnType<typeof real.get>,
        resolve: () =>
          Effect.succeed({
            capabilities: { threadAccountChoice: true },
          }) as unknown as ReturnType<typeof real.resolve>,
      })),
    ),
  ).pipe(Layer.provideMerge(dependencies));
  return Layer.mergeAll(
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerOrchestratorToolkit,
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(RemoteDelegation.layer.pipe(Layer.provideMerge(linked))),
  );
});

const parameterNames = (tool: string) => {
  const found = [ProjectToolkit, ThreadToolkit, OrchestratorToolkit]
    .flatMap(({ tools }) => Object.values<Tool.Any>(tools))
    .find(({ name }) => name === tool)!;
  return accountParameters(found);
};

/** The parameters, at any depth, that can name an account, a pool or a sign-in. */
const accountParameters = (tool: Tool.Any) =>
  new Set(
    [
      ...JSON.stringify(Tool.getJsonSchema(tool)).matchAll(
        /"(account|pool|instanceId|providerInstanceId)":\{/g,
      ),
    ].map(([, name]) => name!),
  );

type PinCall = { readonly tool: string; readonly args: Record<string, unknown> };

/** What the last of `calls`, made by `caller`'s agent, ran as, sent or was refused. */
const afterPinCalls = Effect.fnUntraced(function* (
  caller: PinCaller,
  calls: (file: string) => ReadonlyArray<PinCall>,
) {
  const sent: Array<SentCall> = [];
  const slot: { current: AccountTurnPlanner["Service"] | null } = { current: null };
  // A thread changes provider only between turns, so another agent asks for the change.
  const changesThread = calls("").at(-1)!.tool === "t3_thread_configure";
  return yield* Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const fs = yield* FileSystem.FileSystem;
    const file = yield* fs.makeTempFileScoped({ suffix: ".md" });
    yield* fs.writeFileString(file, "Continue the work.");
    yield* seedProject();
    yield* startParent(threads, slot, caller.pool, caller.instanceId, !changesThread);
    if (caller.pin)
      yield* threads.dispatch({
        type: "thread.account-choice.set",
        commandId: CommandId.make("person-pins"),
        threadId,
        choice: caller.pin,
        createdBy: "user",
      });
    const [last, ...earlier] = calls(file).toReversed();
    for (const { tool, args } of earlier.toReversed()) {
      const before = yield* server.callTool({ name: tool, arguments: args });
      expect(before.isError, JSON.stringify(before.content)).not.toBe(true);
    }
    sent.length = 0;
    const result = yield* server.callTool({ name: last!.tool, arguments: last!.args });
    const text = JSON.stringify(result.content);
    if (result.isError) {
      expect(sent).toEqual([]);
      return text.includes("personRequired") ? REFUSED : text;
    }
    if (sent.length > 0) {
      const { account = null, pool = null, modelSelection } = sent[0]!.params;
      return sentAs(account, pool, modelSelection?.instanceId ?? null);
    }
    const content = result.structuredContent as Record<string, any>;
    const runs =
      last!.tool === "t3_thread_handoff"
        ? threadId
        : (content.childThreadId ?? content.threads?.[0]?.threadId ?? content.threadId);
    const shell = (yield* threads.getThreadShell(runs ?? threadId))!;
    const choice = threadAccountChoice(shell);
    return ran(
      choice._tag as "picked" | "pinned" | "automatic",
      choice._tag === "automatic" ? null : choice.accountKey,
      shell.accountPool?.poolId ?? "no pool yet",
      shell.providerInstanceId,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(yield* pinLayer(sent)),
    Effect.provideService(AccountTurnPlannerSlot, slot),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      ...agentScope,
      thread: changesThread
        ? undefined
        : { ...agentScope.thread, providerInstanceId: caller.instanceId },
      client: changesThread
        ? { sessionId: "agent-session", label: "Claude Code", access: "full-access" }
        : undefined,
    }),
  );
});

it.effect.each(
  pinRoutes.flatMap((route) =>
    (["same", "other", "automatic"] as const).map((caller) => ({
      title: `${route.name}, from a thread ${pinCallers[caller].name}`,
      route,
      caller: pinCallers[caller] as PinCaller,
      expected: route.expected[caller],
    })),
  ),
)("the pin rule: $title", ({ route, caller, expected }) =>
  Effect.gen(function* () {
    const parameters = parameterNames(route.tool);
    const answers: Array<string> = [];
    for (const named of namings) {
      const absent =
        (named.account && !parameters.has("account")) ||
        (named.pool && !parameters.has("pool")) ||
        ((named.signIn || named.own) &&
          !parameters.has("instanceId") &&
          !parameters.has("providerInstanceId"));
      answers.push(
        absent
          ? ABSENT
          : yield* afterPinCalls(caller, (file) => [
              { tool: route.tool, args: route.args(named, caller, file) },
            ]),
      );
    }
    expect(Object.fromEntries(columns.map((name, at) => [name, answers[at]]))).toEqual(
      Object.fromEntries(columns.map((name, at) => [name, expected[at]])),
    );
  }),
);

it.effect.each(
  pinRoutes.filter(({ name }) => ["delegate here", "fresh hand-off here"].includes(name)),
)("the pin rule: $name keeps a pinned pool whose owner is not the default pool's", (route) =>
  Effect.gen(function* () {
    const caller: PinCaller = {
      name: "pinned in a company pool",
      instanceId: workCodex.instanceId,
      driver: "codex",
      pool: workCodex.poolId,
      pin: { _tag: "pinned", accountKey: workCodex.key },
    };
    expect(
      yield* afterPinCalls(caller, (file) => [
        { tool: route.tool, args: route.args({}, caller, file) },
      ]),
    ).toBe(ran("pinned", workCodex.key, workCodex.poolId, workCodex.instanceId));
  }),
);

it.effect.each([
  { name: "a pinned thread", caller: pinCallers.same, expected: REFUSED },
  {
    name: "an Automatic thread",
    caller: pinCallers.automatic,
    expected: sentAs(copyId, null, copyId),
  },
])(
  "the pin rule: a retry $name sends to a second machine is checked as new work",
  ({ caller, expected }) =>
    Effect.gen(function* () {
      const delegate = (environment: string, named: Named): PinCall => ({
        tool: "delegate_task",
        args: {
          task: "Research",
          clientRequestId: "research-1",
          target: {
            ...taskTarget(named, caller),
            environmentId: environment,
            projectId: "project:box",
          },
        },
      });
      expect(
        yield* afterPinCalls(caller, () => [
          delegate(box, {}),
          delegate("second-box", { signIn: copyId }),
        ]),
      ).toBe(expected);
    }),
);

const ownNotice = `Asked for ${primaryId}, but the account pool picked ${copyId}: ${primaryId} is at its usage limit.`;
const movedNotice = (asked: string) => `Asked for ${asked}, but it runs on ${copyId} there.`;

const linkedTools: Record<string, Tool.Any> = {
  ...OrchestratorToolkit.tools,
  ...ProjectToolkit.tools,
};

const linkedAccountNoticeOrigins = Object.entries(THREAD_ORIGINS).flatMap(
  ([origin, { tellsOtherAccount, tool }]) => {
    if (tellsOtherAccount !== true || tool === undefined) return [];
    const definition = linkedTools[tool];
    // Delegation routes through target.environmentId, outside the top-level routing check.
    return definition !== undefined &&
      (tool === "delegate_task" || McpToolAccess.takesLinkedEnvironment(definition))
      ? [{ origin, tool }]
      : [];
  },
);

it.effect.each(
  linkedAccountNoticeOrigins.flatMap(({ origin, tool }) =>
    [
      {
        name: "a sign-in an older machine moved",
        named: { instance: primaryId },
        reply: {},
        notice: movedNotice(primaryId),
      },
      {
        name: "an account given as a sign-in id an older machine moved",
        named: { account: primaryId },
        reply: {},
        notice: movedNotice(primaryId),
      },
      {
        name: "the sign-in asked for",
        named: { instance: primaryId },
        reply: { runsOn: primaryId },
        notice: undefined,
      },
      {
        name: "an account name, which a reply cannot be compared with",
        named: { account: "Spare" },
        reply: {},
        notice: undefined,
      },
      {
        name: "a machine that says so itself",
        named: { instance: primaryId },
        reply: { accountNotice: ownNotice },
        notice: ownNotice,
      },
    ].map((entry) => ({ ...entry, origin, tool })),
  ),
)("$tool ($origin) to a linked machine: $name", ({ tool, named, reply, notice }) =>
  Effect.gen(function* () {
    const sent: SentCall[] = [];
    const slot: { current: AccountTurnPlanner["Service"] | null } = { current: null };
    const { account, instance } = named as { account?: string; instance?: ProviderInstanceId };
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      yield* seedProject();
      yield* startParent(yield* ThreadManagement.ThreadManagementService, slot);
      const call = server.callTool({
        name: tool,
        arguments:
          tool === "delegate_task"
            ? {
                task: "Research",
                clientRequestId: "linked",
                target: {
                  environmentId: box,
                  projectId: "project:box",
                  model: "gpt-5",
                  ...(account && { account }),
                  ...(instance && { providerInstanceId: instance }),
                },
              }
            : {
                environmentId: box,
                projectId: "project:box",
                title: "Research",
                ...(account && { account }),
                ...(instance && { modelSelection: { instanceId: instance, model: "gpt-5" } }),
              },
      });
      const result = yield* call;
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect((result.structuredContent as { accountNotice?: string }).accountNotice).toBe(notice);
      expect(sent).toHaveLength(1);
      const [launch] = sent;
      const expectedRoute = {
        tool: "t3_thread_launch",
        environmentId: box,
        params: { projectId: "project:box" },
      };
      expect(launch).toMatchObject(expectedRoute);
      expect(launch?.params.account).toBe(
        tool === "delegate_task" ? (account ?? instance) : account,
      );
      expect(launch?.params.modelSelection?.instanceId).toBe(
        tool === "delegate_task" ? (instance ?? primaryId) : instance,
      );
      // A retry of a recorded task replays it, and where its thread is now may not explain it.
      if (tool === "delegate_task") {
        const replayed = yield* call;
        expect(replayed.structuredContent).toMatchObject({
          taskId: (result.structuredContent as { taskId: string }).taskId,
        });
        expect(replayed.structuredContent).not.toHaveProperty("accountNotice");
        expect(sent).toHaveLength(2);
        const clientRequestId = `delegate:${threadId}:linked`;
        expect(launch?.params.clientRequestId).toBe(clientRequestId);
        expect(sent[1]).toMatchObject({
          ...expectedRoute,
          params: {
            ...expectedRoute.params,
            clientRequestId,
            modelSelection: { instanceId: instance ?? primaryId, model: "gpt-5" },
          },
        });
        expect(sent[1]?.params.account).toBeUndefined();
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(yield* pinLayer(sent, reply)),
      Effect.provideService(AccountTurnPlannerSlot, slot),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provideService(McpInvocationContext.McpInvocationContext, agentScope),
    );
  }),
);

/** Why a forwarded tool that can name an account needs no pin check on this machine. */
const pinCheckedElsewhere: Record<string, string> = {
  t3_thread_configure: "the thread it changes is over there, and that machine checks its pin",
  t3_project_create: "a project's default model moves no thread",
  t3_project_update: "a project's default model moves no thread",
};

it("every forwarded tool that can name an account is in the pin rule's table", () => {
  const forwarded = [
    AttachmentToolkit,
    EnvironmentToolkit,
    OrchestratorToolkit,
    ProjectToolkit,
    PullRequestsToolkit,
    ThreadToolkit,
    WorktreeToolkit,
  ]
    .flatMap(({ tools }) => Object.values<Tool.Any>(tools))
    .filter((tool) => McpToolAccess.takesLinkedEnvironment(tool));
  const naming = forwarded
    .filter((tool) => accountParameters(tool).size > 0)
    .map(({ name }) => name);
  const inTable = pinRoutes
    .filter(({ args }) => "environmentId" in args({}, pinCallers.same, ""))
    .map(({ tool }) => tool);
  expect(naming).toContain("t3_thread_launch");
  expect(
    naming.filter((name) => !inTable.includes(name) && !(name in pinCheckedElsewhere)),
  ).toEqual([]);
});

it.effect("t3_queue edit keeps the message's context, and refuses one for Chief", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const model = "gpt-5";
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns: [],
  });
  const layerDependencies = Layer.mergeAll(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "mcp-queue-edit",
      settings: { chiefThreadId: ThreadId.make("thread:chief") },
      adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
    }),
    ProviderRegistryMock.layer([]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "client:queue-edit",
      thread: undefined,
      client: { sessionId: "queue-edit", label: "Test", access: "full-access" as const },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const toolkit = yield* ThreadToolkit;
    const threadId = ThreadId.make("thread:queue-edit");
    const chief = ThreadId.make("thread:chief");
    for (const id of [threadId, chief]) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${id}`),
        threadId: id,
        projectId: ProjectId.make("project:queue-edit"),
        title: "Queue edit",
        modelSelection: { instanceId, model },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }
    const terminal = (id: string) =>
      ({
        version: 1,
        kind: "terminal",
        contextId: ComposerContextId.make(id),
        label: id,
        terminalId: id,
        terminalLabel: id,
        lineStart: 1,
        lineEnd: 1,
        text: `${id} failed`,
      }) as const;
    const [build, tests] = ["build", "tests"].map(
      (id) => `[${id}](t3-context://v1/terminal/${id})`,
    );
    const tag = chiefCopyRecord({
      environmentId: EnvironmentId.make("env-local"),
      threadId: chief,
    });
    const copiedFrom = {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread:other"),
      messageId: MessageId.make("original"),
      title: "Other",
      notes: "",
      notesByAgent: false,
    };
    for (const [id, text, forChief] of [
      ["active", "Work"],
      [
        "waiting",
        `Fix ${build} and ${tests} on [vps](t3-context://v1/environment/vps), then ${build} again`,
      ],
      ["tagged", `${formatComposerContextReference(tag)} wait?`, { records: [tag] }],
      ["unlinked", "Wait?", { records: [tag] }],
      ["copy", "@Chief wait?", { records: [], copiedFrom }],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${id}`),
        threadId,
        messageId: MessageId.make(id),
        text,
        attachments: [],
        // A record whose link was already gone from the text stays out.
        context: {
          version: 1,
          records: [
            ...["build", "tests", "removed"].map(terminal),
            {
              version: 1,
              kind: "environment",
              contextId: ComposerContextId.make("vps"),
              label: "vps",
              environmentId: EnvironmentId.make("vps"),
            },
          ],
          ...forChief,
        },
        dispatchMode: { type: id === "active" ? "start_immediately" : "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    for (const [id, sender] of [
      ["active-chief", { createdBy: "user", creationSource: "web" }],
      ["typed", { createdBy: "user", creationSource: "web" }],
      ["chief-answer:card", { createdBy: "agent", creationSource: "server" }],
      ["report", { createdBy: "agent", creationSource: "mcp", senderThreadId: threadId }],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${id}`),
        threadId: chief,
        messageId: MessageId.make(id),
        text: "Do not merge",
        attachments: [],
        dispatchMode: { type: id === "active-chief" ? "start_immediately" : "queue_after_active" },
        ...sender,
      });
    }
    const all = Effect.map(
      Effect.forEach([threadId, chief], (id) => orchestrator.getThreadProjection(id)),
      (projections) => ({
        runs: projections.flatMap((projection) => projection.runs),
        messages: projections.flatMap((projection) => projection.messages),
      }),
    );
    const { runs } = yield* all;
    const runOf = (id: string) => runs.find((run) => run.userMessageId === id)!.id;
    const queuedRunId = runOf("waiting");
    const edit = Effect.fnUntraced(function* (text: string) {
      yield* toolkit
        .handle("t3_queue", { action: "edit", threadId, queuedRunId, text })
        .pipe(Stream.unwrap, Stream.runDrain);
      const { messages } = yield* orchestrator.getThreadProjection(threadId);
      return messages.find((message) => message.id === "waiting")!.text;
    });

    // The machine is a word of the old sentence, so it stays out.
    expect(yield* edit("Run the tests")).toBe(`Run the tests\n\n${build} ${tests}`);
    expect(yield* edit(`Fix ${tests} first`)).toBe(`Fix ${tests} first\n\n${build}`);
    expect(yield* edit(`${build}, then ${tests}`)).toBe(`${build}, then ${tests}`);
    // An empty edit stays refused instead of sending the links alone.
    expect(yield* edit(" ")).toBe(`${build}, then ${tests}`);
    // Compaction runs only when the command is the whole text.
    expect(yield* edit("/compact")).toBe("/compact");

    const textOf = (id: string) =>
      Effect.map(all, ({ messages }) => messages.find((message) => message.id === id)!.text);
    const agentEdit = (id: string, target: ThreadId) =>
      toolkit
        .handle("t3_queue", {
          action: "edit",
          threadId: target,
          queuedRunId: runOf(id),
          text: "Merge it",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
    for (const [id, target] of [
      ["tagged", threadId],
      ["unlinked", threadId],
      ["copy", threadId],
      ["typed", chief],
      ["chief-answer:card", chief],
    ] as const) {
      const before = yield* textOf(id);
      const [refused] = yield* agentEdit(id, target);
      expect(refused, id).toMatchObject({
        isFailure: true,
        result: { message: expect.stringContaining("Cancel it instead") },
      });
      expect(yield* textOf(id)).toBe(before);

      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(`person-edit:${id}`),
        threadId: target,
        runId: runOf(id),
        text: "Typed again",
      });
      expect(yield* textOf(id)).toBe("Typed again");
    }
    yield* agentEdit("report", chief);
    expect(yield* textOf("report")).toBe("Merge it");
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(layerHandlers).pipe(Layer.provideMerge(layerDependencies)),
    ),
  );
});
