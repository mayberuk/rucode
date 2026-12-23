<<<<<<< HEAD
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as ServerConfig from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import { baseDirFlag } from "./config.ts";

// Only the presence of a dev URL selects the `dev` state directory; its value is unused.
const DEV_STATE_PLACEHOLDER_URL = new URL("http://localhost");

const receiverNotStartedMessage =
  "The RuCode server has not started its usage receiver yet. Start the server, then run this again.";

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const otelEnvCommand = Command.make("otel-env", { baseDir: baseDirFlag }).pipe(
  Command.withDescription(
    "Print the environment lines that send outside Claude Code runs to this machine's usage receiver.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const receiver = yield* Effect.promise(() => import("../usage/ledger/OtlpUsageReceiver.ts"));
      const envHome = yield* Config.String("T3CODE_HOME").pipe(
        Config.option,
        Config.map(Option.filter((value) => value.trim().length > 0)),
      );
      const configuredBaseDir = Option.orElse(
        Option.filter(flags.baseDir, (value) => value.trim().length > 0),
        () => envHome,
      );
      const baseDir = yield* resolveBaseDir(Option.getOrUndefined(configuredBaseDir));
      const userdata = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
        baseDirIsExplicit: Option.isSome(configuredBaseDir),
      });
      // A dev server with an implicit home keeps its state in `dev`, the same fallback `t3 theme` uses.
      const stateDirs = Option.isSome(configuredBaseDir)
        ? [userdata.stateDir]
        : [
            userdata.stateDir,
            (yield* ServerConfig.deriveServerPaths(baseDir, DEV_STATE_PLACEHOLDER_URL)).stateDir,
          ];
      for (const stateDir of stateDirs) {
        const file = yield* receiver.readOtelReceiverFile(
          yield* receiver.otelReceiverFilePath(stateDir),
        );
        if (Option.isNone(file)) continue;
        return yield* Console.log(
          [
            "export CLAUDE_CODE_ENABLE_TELEMETRY=1",
            "export OTEL_LOGS_EXPORTER=otlp",
            "export OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json",
            `export OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=${receiver.otelReceiverEndpoint(file.value.port)}`,
            `export OTEL_EXPORTER_OTLP_HEADERS=${shellQuote(`Authorization=Bearer ${file.value.token}`)}`,
          ].join("\n"),
        );
      }
      return yield* new CliError.UserError({
        cause: receiverNotStartedMessage,
        userMessage: receiverNotStartedMessage,
      });
    }),
=======
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthOrchestrationReadScope,
  AuthDiagnosticsReadScope,
  CLIENT_CAPABILITIES_QUERY_PARAM,
  HTTP_USAGE_LIMIT_SOURCES_CAPABILITY,
  UsageDay,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  WS_METHODS,
  WsRpcGroup,
  type ServerConfig as ServerConfigSnapshot,
  type ServerProviderUsageWindow,
  type UsageSummary,
} from "@t3tools/contracts";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { collectLimitNotices } from "@t3tools/shared/usageLimitsCopy";
import { CacheSavings } from "@t3tools/shared/usageMerge";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { Command, Flag, GlobalFlag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { RpcClient, RpcSerialization } from "effect/rpc";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { baseDirFlag, resolveCliAuthConfig, type CliAuthLocationFlags } from "./config.ts";

class UsageCommandError extends Schema.TaggedError<UsageCommandError>()("UsageCommandError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override readonly [Runtime.errorReported] = false;
}

const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isUsageCommandError = Schema.is(UsageCommandError);
const CalendarDay = UsageDay.check(
  Schema.makeFilter(
    (day) => {
      const date = DateTime.make(`${day}T00:00:00Z`);
      return Option.isSome(date) && DateTime.formatIsoDate(date.value) === day;
    },
    { message: "Expected a valid calendar date (YYYY-MM-DD)." },
  ),
);

const reportWindow = (window: ServerProviderUsageWindow) => ({
  ...window,
  remainingPercent: remainingPercent(window),
});

function limitsReport(snapshot: ServerConfigSnapshot, readAt: string) {
  const presentations = new Map([
    [
      snapshot.environment.environmentId,
      {
        entry: { target: { label: snapshot.environment.label } },
        serverConfig: snapshot,
      },
    ],
  ]);
  return {
    readAt,
    cached: true,
    accounts: collectLimitAccounts(presentations).map((account) => ({
      id: account.key,
      driver: account.driver,
      displayName: account.displayName,
      email: account.email,
      plan: account.plan,
      sourceLabel: account.sourceLabel,
      limits: {
        checkedAt: account.limits.checkedAt,
        windows: account.limits.windows.map(reportWindow),
        ...(account.limits.resetCredits
          ? {
              resetCredits: {
                availableCount: account.limits.resetCredits.availableCount,
                nextExpiresAt: account.limits.resetCredits.nextExpiresAt,
              },
            }
          : {}),
      },
    })),
    quotaSources: collectHttpQuotaSources(presentations).map((source) => ({
      id: source.id,
      label: source.label,
      checkedAt: source.checkedAt,
      accounts: source.quotaAccounts?.map((account) => ({
        ...account,
        windows: account.windows.map(reportWindow),
      })),
    })),
    notices: collectLimitNotices(presentations),
  };
}

function usageReport(name: "tokens" | "cost", summary: UsageSummary) {
  if (name === "cost") {
    const savings = new CacheSavings();
    for (const bucket of summary.buckets) savings.add(bucket);
    return {
      ...summary,
      costKind: "api-equivalent",
      costUsd: summary.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
      cacheSavingsUsd: savings.amount,
      cacheSavingsStatus: savings.status,
      unpricedRecords: summary.buckets.reduce((sum, bucket) => sum + bucket.unpricedRecords, 0),
    };
  }
  const totals = {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
  for (const bucket of summary.buckets) {
    totals.uncachedInputTokens += bucket.totals.uncachedInputTokens;
    totals.cachedInputTokens += bucket.totals.cachedInputTokens;
    totals.cacheCreationTokens += bucket.totals.cacheCreationTokens;
    totals.outputTokens += bucket.totals.outputTokens;
    totals.reasoningTokens += bucket.totals.reasoningTokens;
  }
  return {
    ...summary,
    totals,
    totalTokens:
      totals.uncachedInputTokens +
      totals.cachedInputTokens +
      totals.cacheCreationTokens +
      totals.outputTokens,
  };
}

const runUsage = Effect.fn("cli.usage")(
  function* (
    name: "limits" | "tokens" | "cost",
    flags: CliAuthLocationFlags & {
      readonly since?: Option.Option<UsageDay>;
      readonly until?: Option.Option<UsageDay>;
    },
  ) {
    const today = UsageDay.make(DateTime.formatIsoDate(yield* DateTime.now));
    const sinceDay = flags.since ? Option.getOrElse(flags.since, () => today) : today;
    const untilDay = flags.until ? Option.getOrElse(flags.until, () => today) : today;
    if (name !== "limits" && sinceDay > untilDay) {
      return yield* new UsageCommandError({ message: "--since must not be after --until." });
    }
    const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
      quietLogs: true,
      prepareDirectories: false,
    });
    const state = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(state)) {
      return yield* new UsageCommandError({
        message: "Usage requires a running RuCode server. Start t3 or select its --base-dir.",
      });
    }
    const url = new URL("/ws", state.value.origin);
    url.searchParams.set(
      ORCHESTRATION_PROTOCOL_QUERY_PARAM,
      String(ORCHESTRATION_PROTOCOL_VERSION),
    );
    url.searchParams.set(CLIENT_CAPABILITIES_QUERY_PARAM, HTTP_USAGE_LIMIT_SOURCES_CAPABILITY);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

    const report = yield* Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      return yield* Effect.acquireUseRelease(
        auth.issueSession({
          scopes: [name === "limits" ? AuthOrchestrationReadScope : AuthDiagnosticsReadScope],
          subject: "cli",
          label: "t3 usage cli",
          ttl: Duration.minutes(1),
        }),
        (session) =>
          Effect.gen(function* () {
            const protocolLayer = RpcClient.layerProtocolSocket().pipe(
              Layer.provide(
                Socket.layerWebSocket(url.toString(), {
                  headers: { authorization: `Bearer ${session.token}` },
                }).pipe(Layer.provide(NodeWS.layerWebSocketConstructor)),
              ),
              Layer.provide(RpcSerialization.layerJson),
            );
            return yield* Effect.gen(function* () {
              const client = yield* RpcClient.make(WsRpcGroup);
              if (name === "limits") {
                // Hub limits are only on the opted-in config stream, not getConfig.
                const result = yield* client[WS_METHODS.subscribeServerConfig]({
                  usageLimitSources: true,
                }).pipe(
                  Stream.scan(
                    () => undefined as ServerConfigSnapshot | undefined,
                    (snapshot, event) => {
                      if (event.type === "snapshot") return event.config;
                      if (!snapshot) return snapshot;
                      if (event.type === "settingsUpdated")
                        return { ...snapshot, settings: event.payload.settings };
                      if (event.type === "providerStatuses")
                        return { ...snapshot, providers: event.payload.providers };
                      if (event.type === "usageLimitSourcesUpdated")
                        return { ...snapshot, usageLimitSources: event.payload.sources };
                      return snapshot;
                    },
                  ),
                  Stream.filter(
                    (snapshot) =>
                      snapshot !== undefined &&
                      (!snapshot.environment.capabilities.usageLimitSources ||
                        (snapshot.usageLimitSources !== undefined &&
                          Object.entries(snapshot.settings.usageLimitSources).every(
                            ([id, source]) =>
                              !source.enabled ||
                              snapshot.usageLimitSources?.some((value) => value.id === id),
                          ))),
                  ),
                  Stream.runHead,
                );
                const snapshot = Option.getOrUndefined(result);
                if (!snapshot)
                  return yield* new UsageCommandError({
                    message: "The server did not return a limits snapshot.",
                  });
                return limitsReport(snapshot, DateTime.formatIso(yield* DateTime.now));
              }
              const summary = yield* client[WS_METHODS.serverGetUsageSummary]({
                sinceDay,
                untilDay,
                timeZone: "UTC",
              });
              return usageReport(name, summary);
            }).pipe(
              Effect.scoped,
              Effect.provide(protocolLayer),
              Effect.timeout("30 seconds"),
              Effect.mapError((cause) =>
                isUsageCommandError(cause)
                  ? cause
                  : new UsageCommandError({
                      cause,
                      message:
                        "Could not read usage from the running RuCode server. Check that it is running and up to date.",
                    }),
              ),
            );
          }),
        (session) => auth.revokeSession(session.sessionId).pipe(Effect.ignore({ log: true })),
      );
    }).pipe(
      Effect.provide(
        EnvironmentAuth.layerRuntime.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerConfig.layer(config)),
        ),
      ),
      Effect.provideService(Logger.LogToStderr, true),
    );
    yield* Console.log(yield* encodeReport(report));
  },
  Effect.tapError((error) =>
    isUsageCommandError(error) ? Console.error(error.message) : Effect.void,
>>>>>>> refs/upstream-sync/pin
  ),
);

export const usageCommand = Command.make("usage").pipe(
<<<<<<< HEAD
  Command.withDescription("Usage ledger tools."),
  Command.withSubcommands([otelEnvCommand]),
=======
  Command.withDescription(
    "Read usage and subscription limits as JSON from the running local server.",
  ),
  Command.withSubcommands([
    Command.make("limits", { baseDir: baseDirFlag }).pipe(
      Command.withDescription(
        "Read cached subscription limits, including their checked/reset times. Never consumes resets.",
      ),
      Command.withHandler((flags) => runUsage("limits", flags)),
    ),
    ...(["tokens", "cost"] as const).map((name) =>
      Command.make(name, {
        baseDir: baseDirFlag,
        since: Flag.String("since").pipe(
          Flag.withSchema(CalendarDay),
          Flag.withDescription("Inclusive first UTC day (YYYY-MM-DD). Defaults to today."),
          Flag.optional,
        ),
        until: Flag.String("until").pipe(
          Flag.withSchema(CalendarDay),
          Flag.withDescription("Inclusive last UTC day (YYYY-MM-DD). Defaults to today."),
          Flag.optional,
        ),
      }).pipe(
        Command.withDescription(
          name === "tokens"
            ? "Read token totals and per-model daily buckets."
            : "Read estimated API-equivalent cost, not subscription charges.",
        ),
        Command.withHandler((flags) => runUsage(name, flags)),
      ),
    ),
  ]),
>>>>>>> refs/upstream-sync/pin
);
