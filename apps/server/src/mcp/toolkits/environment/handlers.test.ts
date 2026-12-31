import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PeerRestartStatus } from "@t3tools/contracts/coordinator";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as BootService from "../../../cloud/bootService.ts";
import * as ServiceLauncherClient from "../../../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../../../config.ts";
import * as RestartGuard from "../../../restart/RestartGuard.ts";
import * as LaunchFence from "../../../launchFence/LaunchFence.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as SafeRestart from "../../../restart/SafeRestart.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");
const decodeRestartStatus = Schema.decodeUnknownEffect(PeerRestartStatus);

const seedState = (runtimeMode: RuntimeMode) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:preferences"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-10-18T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Preferences",
          workspaceRoot: "/workspace/preferences",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
        },
      });
      const eventSink = yield* EventSink.EventSinkV2;
      const shell = { ...liveThreadShell(threadId, { runtimeMode }), projectId };
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make("seed:thread:preferences"),
          type: "thread.created",
          threadId,
          occurredAt: DateTime.makeUnsafe(0),
          payload: idleThreadProjection(shell).thread,
        },
        {
          id: EventId.make("seed:run:preferences"),
          type: "run.created",
          threadId,
          runId,
          occurredAt: DateTime.makeUnsafe(0),
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make("msg:preferences:1"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: DateTime.makeUnsafe(0),
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ];
      yield* eventSink.write({ events });
    }),
  );

const busyThread: RestartGuard.RestartBlocker = {
  kind: "turn",
  threadId,
  title: "Preferences",
};

type Unreadable = Effect.Success<
  RestartGuard.RestartGuard["Service"]["restartBlockers"]
>["unreadable"];

const layerSafeRestart = (
  config: Partial<ServerConfig.ServerConfig["Service"]>,
  unreadable: Unreadable,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* ServerConfig.ServerConfig;
      const fence = yield* LaunchFence.make({
        dir: yield* fs.makeTempDirectoryScoped({ prefix: "environment-restart-fence-" }),
        account: "scratch",
        enforced: false,
      });
      const bootService = BootService.BootService.of(
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- The real service restarts this machine's RuCode, and no restart here gets past the running turn.
        {
          restart: Effect.die("unexpected restart"),
          install: () => Effect.die("unexpected install"),
          startAfterExit: () => Effect.die("unexpected startAfterExit"),
          setStartAtBoot: () => Effect.die("unexpected setStartAtBoot"),
          lingerCommand: Effect.die("unexpected lingerCommand"),
          runningInsideService: true,
          withStopped: () => Effect.die("unexpected withStopped"),
          uninstall: Effect.die("unexpected uninstall"),
          status: Effect.die("unexpected status"),
        },
      );
      const launcher = ServiceLauncherClient.ServiceLauncherClient.of({
        managed: true,
        protocol: undefined,
        requestUpdate: () => Effect.die("unexpected requestUpdate"),
        prepareTrial: () => Effect.undefined,
      });
      return SafeRestart.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(BootService.BootService, bootService),
            Layer.succeed(ServiceLauncherClient.ServiceLauncherClient, launcher),
            Layer.succeed(RestartGuard.RestartGuard, {
              ...RestartGuard.idle,
              restartBlockers: Effect.succeed({ blockers: [busyThread], unreadable }),
            }),
            Layer.succeed(LaunchFence.LaunchFence, fence),
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(ServerConfig.ServerConfig, { ...base, ...config }),
          ),
        ),
      );
    }),
  );

const layerEnvironment = (
  overrides: {
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
    readonly caller?:
      | Pick<McpInvocationContext.McpInvocationContext["Service"], "thread" | "client">
      | undefined;
    readonly threadMode?: RuntimeMode;
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly serverConfig?: Partial<ServerConfig.ServerConfig["Service"]>;
    readonly unreadable?: Unreadable;
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
    providerRegistry: Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (empty) => ({
        ...empty,
        getProviders: Effect.succeed(overrides.providers ?? []),
      })),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
  });
  const layerSupport = seedState(overrides.threadMode ?? "full-access").pipe(
    Layer.provideMerge(layerBase),
  );
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerSupport
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSupport));
  const layerSignIn = Layer.merge(
    layerSecrets,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerSecrets),
    ),
  );

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:preferences",
          ...(overrides.caller ?? {
            thread: {
              threadId,
              providerSessionId: "provider:preferences",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
          }),
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(layerSignIn),
        ),
        layerSafeRestart(overrides.serverConfig ?? {}, overrides.unreadable ?? []).pipe(
          Layer.provide(layerSignIn),
        ),
      ),
    ),
  );
};

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear: existing },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    const saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
      linear,
      docs: { enabled: false },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: {
            docs: {
              enabled: true,
              transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
            },
          },
          projectSettingsOverrides: {
            [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
          },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update sets how a command server starts, in its own scope", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = Effect.fnUntraced(function* (input: {
      readonly projectId?: typeof projectId;
      readonly server: { readonly command: string; readonly eager?: boolean };
    }) {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name: "watcher", ...input })
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result;
    });
    expect(yield* update({ server: { command: "watch", eager: true } })).toMatchObject({
      servers: { watcher: { command: "watch", eager: true } },
    });
    yield* update({ projectId, server: { command: "own", eager: false } });
    // Left out, the project's choice stays.
    yield* update({ projectId, server: { command: "own-2" } });
    const saved = yield* settings.getSettings;
    expect(saved.eagerMcpServers).toEqual(["watcher"]);
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers?.watcher).toMatchObject({
      transport: { command: "own-2" },
      eager: false,
    });
  }).pipe(Effect.provide(layerEnvironment())),
);

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});

it.live("t3_environment_read names the server's login to a linked environment only", () => {
  const read = (
    caller: NonNullable<Parameters<typeof layerEnvironment>[0]>["caller"],
    username: string | null = "work",
  ) =>
    Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const result = yield* toolkit
        .handle("t3_environment_read", {})
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result as Record<string, unknown> | undefined;
    }).pipe(
      Effect.provide(layerEnvironment({ caller })),
      Effect.provideService(HostProcess.Username, username),
    );
  const outsideClient = {
    sessionId: "session:outside",
    label: "Outside agent",
    access: "full-access" as const,
  };
  return Effect.gen(function* () {
    const linked = yield* read({ thread: undefined, client: { ...outsideClient, linked: true } });
    expect(linked).toMatchObject({ environmentId, label: "Test", login: "work" });

    for (const caller of [
      undefined,
      { thread: undefined, client: outsideClient },
      { thread: undefined, client: { ...outsideClient, linked: false } },
    ]) {
      const answered = yield* read(caller);
      expect(answered).toMatchObject({ environmentId, label: "Test" });
      expect(answered).not.toHaveProperty("login");
    }

    const unnamed = yield* read(
      { thread: undefined, client: { ...outsideClient, linked: true } },
      null,
    );
    expect(unnamed).toMatchObject({ environmentId });
    expect(unnamed).not.toHaveProperty("login");
  });
});

const workspace = (id: string) => ({
  id,
  name: id,
  icon: "briefcase" as const,
  iconColor: "blue" as const,
  theme: null,
  environmentIds: [environmentId],
  coordinatorEnvironmentId: null,
});

const readPreferences = Effect.gen(function* () {
  const toolkit = yield* EnvironmentToolkit;
  const results = yield* toolkit
    .handle("t3_environment_read", {})
    .pipe(Stream.unwrap, Stream.runCollect);
  return (results.at(-1)!.encodedResult as { preferences: Record<string, unknown> }).preferences;
});

const updatePreferences = (sidebarProfiles: ReadonlyArray<ReturnType<typeof workspace>>) =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const results = yield* toolkit
      .handle("t3_environment_preferences_update", { sidebarProfiles })
      .pipe(Stream.unwrap, Stream.runCollect);
    const { isFailure, encodedResult } = results.at(-1)!;
    return { isFailure, result: encodedResult };
  });

it.live.each([
  { name: "none saved", settings: {}, expected: [] },
  {
    name: "a saved list",
    settings: { sidebarProfiles: [workspace("personal"), workspace("work")] },
    expected: [workspace("personal"), workspace("work")],
  },
])("t3_environment_read returns the sidebar workspaces: $name", ({ settings, expected }) =>
  Effect.gen(function* () {
    expect((yield* readPreferences).sidebarProfiles).toEqual(expected);
  }).pipe(Effect.provide(layerEnvironment({ settings }))),
);

it.live("t3_environment_preferences_update replaces the workspace list and nothing else", () =>
  Effect.gen(function* () {
    const before = yield* readPreferences;
    const saved = yield* updatePreferences([workspace("school")]);
    const expected = { ...before, sidebarProfiles: [workspace("school")] };
    expect(saved).toEqual({ isFailure: false, result: expected });
    expect(yield* readPreferences).toEqual(expected);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          environmentName: "Box",
          sidebarProfiles: [workspace("personal"), workspace("work")],
        },
      }),
    ),
  ),
);

it.effect("t3_environment_preferences_update refuses a list with a repeated id", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const refused = yield* updatePreferences([workspace("work"), workspace("work")]);
    expect(refused).toMatchObject({
      isFailure: true,
      result: {
        reason: {
          description: expect.stringContaining(
            "Workspace ids and coordinator logins must not repeat.",
          ),
        },
      },
    });
    expect((yield* settings.getSettings).sidebarProfiles).toEqual([workspace("personal")]);
  }).pipe(
    Effect.provide(layerEnvironment({ settings: { sidebarProfiles: [workspace("personal")] } })),
  ),
);

it.effect("t3_environment_preferences_update keeps the workspaces without full access", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const refused = yield* updatePreferences([workspace("work")]);
    expect(refused).toMatchObject({ isFailure: true, result: { code: "capability_denied" } });
    expect((yield* settings.getSettings).sidebarProfiles).toEqual([workspace("personal")]);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        threadMode: "auto",
        settings: { sidebarProfiles: [workspace("personal")] },
      }),
    ),
  ),
);

const outsideCaller = (
  client: Pick<McpInvocationContext.McpClientCaller, "access"> &
    Partial<McpInvocationContext.McpClientCaller>,
) => ({
  thread: undefined,
  client: { sessionId: "session:outside", label: "Outside agent", ...client },
});

const callTool = Effect.fn("EnvironmentToolkitTest.callTool")(function* (
  name: "t3_environment_diagnose" | "t3_provider_status" | "t3_environment_restart",
  params: Record<string, string | number> = {},
) {
  const toolkit = yield* EnvironmentToolkit;
  const results = yield* toolkit.handle(name, params).pipe(Stream.unwrap, Stream.runCollect);
  const { isFailure, encodedResult } = results.at(-1)!;
  return { isFailure, result: encodedResult };
});

const linkedId = EnvironmentId.make("environment:box");

it.effect("t3_environment_diagnose names the broken check of a link here, not over it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO peer_environment_links (
        environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced
      ) VALUES (
        ${linkedId}, 'peer-link-gone', 'Box', '["https://box.example"]', 'full-access',
        '1970-01-01T00:00:00.000Z', '1970-02-01T00:00:00.000Z', 1
      )
    `;
    expect(yield* callTool("t3_environment_diagnose", { environmentId: linkedId })).toEqual({
      isFailure: false,
      result: {
        environmentId: linkedId,
        label: "Box",
        reachableOrigin: null,
        serverVersion: "0.0.0",
        linkedServerVersion: null,
        savedLogin: false,
        reason: "no_saved_login",
        check: "the stored login",
        detail: "The link to Box lost its credential. Link it again.",
        lastRefusal: null,
      },
    });
  }).pipe(Effect.provide(layerEnvironment({ caller: outsideCaller({ access: "read-only" }) }))),
);

it.effect(
  "t3_environment_diagnose does not lend this server's links to a link below full access",
  () =>
    Effect.gen(function* () {
      expect(yield* callTool("t3_environment_diagnose", { environmentId: linkedId })).toMatchObject(
        {
          isFailure: true,
          result: {
            code: "capability_denied",
            message: expect.stringContaining("it cannot use this environment's links"),
          },
        },
      );
    }).pipe(
      Effect.provide(layerEnvironment({ caller: outsideCaller({ access: "auto", linked: true }) })),
    ),
);

it.effect("only t3_environment_diagnose is hidden while links are off", () => {
  const offered = (linkedEnvironments: boolean) =>
    Effect.sync(() =>
      Object.values(EnvironmentToolkit.tools)
        .filter((tool) => {
          const enabledWhen = Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen);
          return (
            enabledWhen?.({
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1" },
            }) ?? true
          );
        })
        .map((tool) => tool.name),
    ).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "test",
        ...outsideCaller({ access: "full-access" }),
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
        linkedEnvironments,
      }),
    );
  return Effect.gen(function* () {
    const whileOn = yield* offered(true);
    const whileOff = yield* offered(false);
    expect(whileOn.filter((name) => !whileOff.includes(name))).toEqual(["t3_environment_diagnose"]);
  });
});

const provider = (
  instanceId: string,
  fields: Pick<ServerProvider, "status" | "auth"> & Partial<ServerProvider>,
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.2.3",
  checkedAt: "2026-12-10T11:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...fields,
});

it.effect(
  "t3_provider_status reads each account and last error, without tokens or endpoints",
  () => {
    const failing = (instanceId: string, message: string) =>
      provider(instanceId, {
        status: "error",
        auth: { status: "unknown", endpoint: "https://llm.internal.example:8443" },
        message,
      });
    const read = {
      driver: "codex",
      displayName: null,
      enabled: true,
      checkedAt: "2026-12-10T11:00:00.000Z",
    };
    const failed = (instanceId: string, lastError: string) => ({
      ...read,
      instanceId,
      status: "error",
      authStatus: "unknown",
      account: null,
      lastError,
    });
    return Effect.gen(function* () {
      expect(yield* callTool("t3_provider_status")).toEqual({
        isFailure: false,
        result: {
          providers: [
            {
              ...read,
              instanceId: "codex",
              displayName: "Codex work",
              status: "ready",
              authStatus: "authenticated",
              account: "dev@example.com",
              lastError: null,
            },
            {
              ...read,
              instanceId: "codex-key",
              enabled: false,
              status: "disabled",
              authStatus: "unauthenticated",
              account: "API key",
              lastError: "Turned off in settings.",
            },
            failed("url", "Couldn't reach the server at [address]. Check the URL."),
            failed("host", "getaddrinfo ENOTFOUND [address]"),
            failed("ports", "ECONNREFUSED [address], [address], [address], [address]"),
            failed("token", "The key [redacted] was refused at 12:30."),
          ],
        },
      });
    }).pipe(
      Effect.provide(
        layerEnvironment({
          caller: outsideCaller({ access: "read-only" }),
          providers: [
            provider("codex", {
              displayName: "Codex work",
              status: "ready",
              auth: {
                status: "authenticated",
                email: "dev@example.com",
                label: "ChatGPT Pro",
                workspaceId: "workspace-1",
                endpoint: "https://llm.internal.example",
              },
              message: "Signed in.",
            }),
            provider("codex-key", {
              enabled: false,
              status: "disabled",
              auth: { status: "unauthenticated", label: "API key" },
              message: "Turned off in settings.",
            }),
            failing(
              "url",
              "Couldn't reach the server at http://user:pass@10.0.0.8:4096/v1?key=abc. Check the URL.",
            ),
            failing("host", "getaddrinfo ENOTFOUND llm.internal.example"),
            failing(
              "ports",
              "ECONNREFUSED ::1:4096, 127.0.0.1:4096, localhost:4096, llm.internal.example:8443",
            ),
            failing("token", "The key sk-abcdefgh12345678 was refused at 12:30."),
          ],
        }),
      ),
    );
  },
);

const hostErrors: ReadonlyArray<readonly [message: string, lastError: string]> = [
  ["getaddrinfo ENOTFOUND llm.internal.example", "getaddrinfo ENOTFOUND [address]"],
  ["getaddrinfo EAI_AGAIN llm.internal.example", "getaddrinfo EAI_AGAIN [address]"],
  ["getaddrinfo ENOTFOUND modelbox", "getaddrinfo ENOTFOUND [address]"],
  [
    "Hostname/IP does not match certificate's altnames: Host: llm.internal.example. is not in the cert's altnames: DNS:*.gateway.corp",
    "Hostname/IP does not match certificate's altnames: Host: [address]. is not in the cert's altnames: DNS:*.[address]",
  ],
  ["ssh: connect to host build.internal.example failed", "ssh: connect to host [address] failed"],
  ["Request to api.vendor-example.com timed out.", "Request to [address] timed out."],
  ["The account dev@llm.example.com was refused.", "The account [redacted] was refused."],
  [
    "Version 1.2.3 could not read auth.status from settings.json.",
    "Version 1.2.3 could not read auth.status from settings.json.",
  ],
];

it.effect("t3_provider_status hides bare hostnames when no endpoint is known", () =>
  Effect.gen(function* () {
    expect(yield* callTool("t3_provider_status")).toMatchObject({
      result: { providers: hostErrors.map(([, lastError]) => ({ lastError })) },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        caller: outsideCaller({ access: "read-only" }),
        providers: hostErrors.map(([message], index) =>
          provider(`failing-${index}`, {
            status: "error",
            auth: { status: "unknown" },
            message,
          }),
        ),
      }),
    ),
  ),
);

const restartIdle = {
  state: "idle",
  waitingFor: [],
  unreadable: [],
  deadline: null,
  serverStartedAt: "1970-01-01T00:00:00.000Z",
  lastOutcome: null,
};
const cutOff = {
  blockers: [{ kind: "turn", threadId, title: "Preferences" }],
  unreadable: [],
};
const restartWaiting = (deadline: string) => ({
  ...restartIdle,
  state: "waiting",
  waitingFor: [{ kind: "turn", threadId, title: "Preferences" }],
  deadline,
});

it.effect("t3_environment_restart starts a wait, reports it and cancels it", () =>
  Effect.gen(function* () {
    const waiting = {
      isFailure: false,
      result: {
        ...restartWaiting("1970-01-01T00:30:00.000Z"),
        next: expect.stringMatching(/^End your turn, because your own turn is one .*`status`\.$/),
      },
    };
    const idle = expect.stringMatching(/^No restart is under way/);

    expect(yield* callTool("t3_environment_restart", { action: "status" })).toEqual({
      isFailure: false,
      result: { ...restartIdle, cutOff, next: idle },
    });
    expect(yield* callTool("t3_environment_restart")).toEqual(waiting);
    expect(yield* callTool("t3_environment_restart", { action: "status" })).toEqual({
      ...waiting,
      result: { ...waiting.result, cutOff },
    });
    expect(yield* callTool("t3_environment_restart", { action: "cancel" })).toEqual({
      isFailure: false,
      result: {
        ...restartIdle,
        lastOutcome: {
          kind: "cancelled",
          message:
            "The restart was cancelled. Nothing was stopped, and new launches are allowed again.",
          blockers: [{ kind: "turn", threadId, title: "Preferences" }],
          unreadable: [],
        },
        next: idle,
      },
    });
  }).pipe(Effect.provide(layerEnvironment())),
);

it.effect("decodes the restart status an older linked server answers with", () =>
  Effect.gen(function* () {
    const blockers = [{ kind: "dispatch_part", threadId: null, title: "run" }];
    const answer = {
      state: "waiting",
      waitingFor: blockers,
      unreadable: ["dispatch_parts"],
      deadline: null,
      serverStartedAt: "2026-12-10T11:00:00.000Z",
      lastOutcome: null,
      cutOff: { blockers, unreadable: ["dispatch_parts"] },
      next: "End your turn.",
    };
    const { successSchema } = EnvironmentToolkit.tools.t3_environment_restart;
    expect(yield* Schema.decodeUnknownEffect(successSchema)(answer)).toEqual(answer);
  }),
);

it.effect("t3_environment_restart status tells a linked server's grant what it would cut off", () =>
  Effect.gen(function* () {
    const { result } = yield* callTool("t3_environment_restart", { action: "status" });
    const read = yield* decodeRestartStatus(result);
    expect(read.cutOff?.blockers).toEqual([busyThread]);
    expect(read.cutOff?.unreadable).toEqual(["scheduled_tasks"]);
  }).pipe(Effect.provide(layerEnvironment({ unreadable: ["scheduled_tasks"] }))),
);

it.effect("t3_environment_restart names what it cannot read, in the status and the next step", () =>
  Effect.gen(function* () {
    expect(yield* callTool("t3_environment_restart")).toMatchObject({
      result: {
        unreadable: ["scheduled_tasks"],
        next: expect.stringMatching(
          /^Some running work cannot be read \(scheduled_tasks\), .* End your turn/,
        ),
      },
    });
  }).pipe(Effect.provide(layerEnvironment({ unreadable: ["scheduled_tasks"] }))),
);

it.effect.each([
  [1, "1970-01-01T00:01:00.000Z"],
  [240, "1970-01-01T04:00:00.000Z"],
] as const)(
  "a full-access link can restart this server, waiting %s minutes",
  ([minutes, deadline]) =>
    Effect.gen(function* () {
      const started = yield* callTool("t3_environment_restart", {
        action: "start",
        waitMinutes: minutes,
      });
      expect(started).toEqual({
        isFailure: false,
        result: {
          ...restartWaiting(deadline),
          // The calling agent's turn runs on the other machine, so nothing here waits for it.
          next: expect.not.stringContaining("your turn"),
        },
      });
    }).pipe(
      Effect.provide(
        layerEnvironment({ caller: outsideCaller({ access: "full-access", linked: true }) }),
      ),
    ),
);

it.effect.each([0, 241, 1.5])("t3_environment_restart refuses to wait %s minutes", (waitMinutes) =>
  Effect.gen(function* () {
    expect(yield* callTool("t3_environment_restart", { waitMinutes })).toMatchObject({
      isFailure: true,
      result: { reason: { _tag: "ToolParameterValidationError" } },
    });
    const restarts = yield* SafeRestart.SafeRestart;
    expect(yield* restarts.status).toEqual(restartIdle);
  }).pipe(Effect.provide(layerEnvironment())),
);

it.effect.each([
  {
    who: "a read-only client",
    overrides: { caller: outsideCaller({ access: "read-only" }) },
    code: "capability_denied",
    message: "approved for read-only access",
  },
  {
    who: "a supervised thread",
    overrides: { threadMode: "approval-required" as const },
    code: "capability_denied",
    message: "needs a live full-access/default calling thread",
  },
  {
    who: "a link below full access",
    overrides: { caller: outsideCaller({ access: "auto", linked: true }) },
    code: "capability_denied",
    message: "has that link's auto access, which is below the full access needed",
  },
  {
    who: "a server the service does not run",
    overrides: { serverConfig: { devUrl: new URL("http://localhost:5733") } },
    code: "invalid_request",
    message: "A development server is not run by the RuCode service, so it cannot be restarted.",
  },
])("t3_environment_restart refuses $who and starts nothing", ({ overrides, code, message }) =>
  Effect.gen(function* () {
    expect(yield* callTool("t3_environment_restart")).toMatchObject({
      isFailure: true,
      result: { code, message: expect.stringContaining(message) },
    });
    const restarts = yield* SafeRestart.SafeRestart;
    expect(yield* restarts.status).toEqual(restartIdle);
  }).pipe(Effect.provide(layerEnvironment(overrides))),
);

it.effect.each(["t3_provider_status", "t3_environment_restart"] as const)(
  "%s acts in the linked environment it names, not here",
  (name) =>
    Effect.gen(function* () {
      expect(yield* callTool(name, { environmentId: linkedId })).toMatchObject({
        isFailure: true,
        result: {
          code: "invalid_request",
          message: expect.stringContaining(`This environment is not linked to ${linkedId}.`),
        },
      });
      const restarts = yield* SafeRestart.SafeRestart;
      expect(yield* restarts.status).toEqual(restartIdle);
    }).pipe(Effect.provide(layerEnvironment())),
);
