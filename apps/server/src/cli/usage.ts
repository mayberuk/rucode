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
  ),
);

export const usageCommand = Command.make("usage").pipe(
  Command.withDescription("Usage ledger tools."),
  Command.withSubcommands([otelEnvCommand]),
);
