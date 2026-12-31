import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as CodexAdapterSupport from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ModelManifest from "../ModelManifest.ts";
import * as ProviderCredentialStore from "../ProviderCredentialStore.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import { CodexDriver } from "./CodexDriver.ts";

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-codex-managed-provider-",
}).pipe(
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(PortScanner.layerTest),
  Layer.provideMerge(
    Layer.succeed(
      CodexAdapterSupport.CodexAppServerClientFactory,
      CodexAdapterSupport.CodexAppServerClientFactory.of({
        open: () => Effect.die("Text generation must not open a Codex session"),
      }),
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      CodexManagedTokenBroker.CodexManagedTokenBroker,
      CodexManagedTokenBroker.CodexManagedTokenBroker.of({
        endpoint: Effect.succeed("unused-private-pipe"),
        awaitIdle: Effect.void,
      }),
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
    }),
  ),
  Layer.provideMerge(
    BackgroundPolicy.layer.pipe(
      Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(ResetCreditCoordinator.layerTest),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Text generation must not make an HTTP request")),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(
    CodexInstallation.CodexInstallation.layer.pipe(
      Layer.provide(Layer.succeed(HostProcess.Environment, {})),
    ),
  ),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const checks: ReadonlyArray<{
  readonly name: string;
  readonly promptText: string;
  readonly reply: object;
  readonly run: (
    textGeneration: ProviderInstance["textGeneration"],
    call: { readonly cwd: string; readonly modelSelection: ModelSelection },
  ) => Effect.Effect<object, TextGenerationError>;
}> = [
  {
    name: "compares a report with a fixed note",
    promptText: "the sidebar flickers again",
    reply: { verdict: "same", reason: "It blinks again.", tryIt: "Run the sidebar test." },
    run: (textGeneration, call) =>
      textGeneration.checkNoteRepeat!({
        ...call,
        report: { said: "the sidebar flickers again", at: "2026-12-25T10:00:00Z" },
        fixed: {
          title: "Sidebar flickers",
          said: "the sidebar flickers",
          gist: "The list blinks.",
          want: "It stays still.",
          where: "The sidebar",
          done: ["Nothing blinks."],
          closedAt: "2026-12-20T10:00:00Z",
        },
        built: { label: "#12", title: "Keep the list", description: "", files: [] },
      }),
  },
  {
    name: "checks a plan",
    promptText: "Invoice list, after Copy changes",
    reply: {
      findings: [
        {
          question: 2,
          found: "Invoice list waits for Copy changes.",
          change: "Start Invoice list first.",
          saves: { minutes: 40, dollars: null },
        },
      ],
    },
    run: (textGeneration, call) =>
      textGeneration.checkPlan!({
        ...call,
        plan: "Invoice list, after Copy changes",
        estimate: { v: 1, type: "plan-estimate" },
        otherWork: "",
      }),
  },
];

it.layer(layerTest)("CodexManagedProvider", (it) => {
  it.effect.each(checks)("$name through the managed sign-in", ({ promptText, reply, run }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const installation = yield* CodexInstallation.CodexInstallation;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-managed-text-" });
      const instanceId = ProviderInstanceId.make("managed-text-generation");
      const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
      const credentials = yield* encodeJson({
        clientId: "oaiapp_test",
        accessToken: "dummy-owned-access",
        refreshToken: "dummy-refresh",
        expiresAt: Number.MAX_SAFE_INTEGER,
        earliestRefreshAt: null,
        scopes: ["chatgpt.tokens.use.direct"],
        subject: "test-user",
        email: "account@example.test",
      });
      yield* store.set(new TextEncoder().encode(credentials));

      const output = yield* encodeJson(reply);
      const executable = {
        executablePath: writeFakeCli({
          directory: path.join(tempDir, "bin"),
          name: "codex",
          source: [
            'import * as NodeFS from "node:fs";',
            "const args = process.argv.slice(2);",
            'if (args.includes("mcp")) {',
            '  process.stdout.write("[]");',
            "  process.exit(0);",
            "}",
            'if (args[args.indexOf("--model") + 1] !== "gpt-5.4-mini") process.exit(2);',
            'let prompt = "";',
            "for await (const chunk of process.stdin) prompt += chunk;",
            `if (!prompt.includes(${JSON.stringify(promptText)})) process.exit(3);`,
            `NodeFS.writeFileSync(args[args.indexOf("--output-last-message") + 1], ${JSON.stringify(output)});`,
            "",
          ].join("\n"),
        }),
        managedVersionDirectory: null,
        source: "local" as const,
        version: "0.174.0",
      };
      const instance = yield* CodexDriver.create({
        instanceId,
        displayName: "Managed account",
        enabled: false,
        environment: [],
        config: {
          ...CodexDriver.defaultConfig(),
          setupMode: "managed",
          homePath: path.join(tempDir, "codex-home"),
        },
      }).pipe(
        Effect.provideService(
          CodexInstallation.CodexInstallation,
          CodexInstallation.CodexInstallation.of({
            ...installation,
            managedDirectory: "unused-managed-installation",
            resolve: () => Effect.succeed(executable),
            acquire: () => Effect.succeed(executable),
          }),
        ),
      );

      const check = yield* run(instance.textGeneration, {
        cwd: tempDir,
        modelSelection: { instanceId, model: "gpt-5.4-mini" },
      });

      expect(check).toEqual(reply);
    }).pipe(Effect.scoped),
  );
});
