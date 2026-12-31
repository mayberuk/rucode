import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { DEFAULT_SPEECH_POST_PROCESSING_PROMPT } from "@t3tools/contracts/speech";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelSelection } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { withTraceText } from "../testUtils/traceText.ts";
import * as UsageLedgerRecorder from "../usage/ledger/UsageLedgerRecorder.ts";
import * as UsageLedgerStore from "../usage/ledger/UsageLedgerStore.ts";
import * as UsageService from "../usage/UsageService.ts";
import {
  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
  SYNTHETIC_CLAUDE_STANDARD_MODEL,
} from "../provider/ClaudeModelCatalog.testFixtures.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { sanitizeThreadTitle } from "@t3tools/provider-core/server/textGenerationUtils";
import { makeClaudeTextGeneration } from "./ClaudeTextGeneration.ts";
import { buildTranscriptionPostProcessingPrompt } from "./TranscriptionPostProcessing.ts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const layerClaudeTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-claude-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

// The stub behaviour lives in Node so the same implementation runs on Windows,
// where a shebang file is not executable and would fall through to the real
// Claude CLI on PATH; `writeFakeCli` picks the launcher shape per host.
function makeFakeClaudeBinary(dir: string) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const binDir = path.join(dir, "bin");
    const fixturePath = yield* path.fromFileUrl(
      new URL("./testing/ClaudeTextGeneration.fixture.mjs", import.meta.url),
    );
    const source = yield* fs.readFileString(fixturePath);
    writeFakeCli({
      directory: binDir,
      name: "claude",
      platform,
      source,
    });
    return binDir;
  });
}

function withFakeClaudeEnv<A, E, R>(
  input: {
    output: string;
    exitCode?: number;
    stderr?: string;
    argsMustContain?: string;
    expectedTools?: string;
    argsMustNotContain?: string;
    rejectsNoSessionPersistence?: boolean;
    stdinMustContain?: string;
    stdinMustNotContain?: string;
    imageRejection?: string;
    imageAttemptLog?: string;
    configDirMustBe?: string;
    cwdMustNotBe?: string;
    settingsLog?: string;
    claudeConfig?: Partial<ClaudeSettings>;
    instanceId?: ProviderInstanceId;
    environment?: NodeJS.ProcessEnv | undefined;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-text-" });
    const binDir = yield* makeFakeClaudeBinary(tempDir);
    const pathDelimiter = (yield* HostProcess.isWindows) ? ";" : ":";
    const hostEnv = yield* HostProcess.Environment;
    const fakeClaudeEnv: Record<string, string | undefined> = {
      T3_FAKE_CLAUDE_OUTPUT: input.output,
      T3_FAKE_CLAUDE_EXIT_CODE: input.exitCode === undefined ? undefined : String(input.exitCode),
      T3_FAKE_CLAUDE_STDERR: input.stderr,
      T3_FAKE_CLAUDE_EXPECTED_TOOLS: input.expectedTools,
      T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN: input.argsMustContain,
      T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN: input.argsMustNotContain,
      T3_FAKE_CLAUDE_REJECTS_NO_SESSION_PERSISTENCE: input.rejectsNoSessionPersistence
        ? "1"
        : undefined,
      T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN: input.stdinMustContain,
      T3_FAKE_CLAUDE_STDIN_MUST_NOT_CONTAIN: input.stdinMustNotContain,
      T3_FAKE_CLAUDE_IMAGE_REJECTION: input.imageRejection,
      T3_FAKE_CLAUDE_IMAGE_ATTEMPT_LOG: input.imageAttemptLog,
      T3_FAKE_CLAUDE_CWD_MUST_NOT_BE: input.cwdMustNotBe,
      T3_FAKE_CLAUDE_SETTINGS_LOG: input.settingsLog,
      T3_FAKE_CLAUDE_CONFIG_DIR_MUST_BE: input.configDirMustBe,
    };
    const environment: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(hostEnv).filter(([name]) => !name.startsWith("T3_FAKE_CLAUDE_")),
      ),
      ...Object.fromEntries(
        Object.entries(fakeClaudeEnv).filter(([, value]) => value !== undefined),
      ),
      PATH: `${binDir}${pathDelimiter}${hostEnv.PATH ?? ""}`,
      ...input.environment,
    };

    const config = decodeClaudeSettings(input.claudeConfig ?? {});
    const textGeneration = yield* makeClaudeTextGeneration(
      config,
      environment,
      Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
      Effect.succeed,
      input.instanceId,
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

const reviewGuideInput = {
  number: 12,
  title: "Review a change",
  description: "",
  baseBranch: "main",
  baseCommit: "base",
  settledReview: "",
  modelSelection: createModelSelection(
    ProviderInstanceId.make("claudeAgent"),
    SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  ),
};

it.layer(layerClaudeTextGenerationTest)("ClaudeTextGeneration", (it) => {
  it.effect("gives a review guide the user's settings without their pre-approved tools", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-guide-" });
      const home = path.join(root, "home");
      yield* fs.makeDirectory(home);
      yield* fs.writeFileString(
        path.join(home, "settings.json"),
        JSON.stringify({
          env: { ENDPOINT: "user", SHARED: "user" },
          permissions: { allow: ["Bash(touch:*)"], deny: ["Read(./private/**)"] },
        }),
      );
      const settingsLog = path.join(root, "settings.json");
      const launchSettings = JSON.stringify({
        env: { SHARED: "launch" },
        permissions: { allow: ["Bash(npm test:*)"], deny: ["Read(./keys/**)"] },
      });
      yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ structured_output: { stops: [] } }),
          // The CLI loads no settings file of its own.
          argsMustContain: "--setting-sources  --disable-slash-commands",
          argsMustNotContain: "ENDPOINT",
          expectedTools: "Read,Grep,Glob,Bash",
          settingsLog,
          claudeConfig: { homePath: home, launchArgs: `--settings '${launchSettings}'` },
        },
        (textGeneration) =>
          textGeneration.generateReviewGuide({
            ...reviewGuideInput,
            cwd: process.cwd(),
            projectCwd: process.cwd(),
          }),
      );
      expect(JSON.parse(yield* fs.readFileString(settingsLog))).toEqual({
        env: { ENDPOINT: "user", SHARED: "launch" },
        permissions: { deny: ["Read(./private/**)", "Read(./keys/**)"] },
        disableAllHooks: true,
      });
    }),
  );

  it.effect(
    "generates thread titles outside the project with tools, skills, and hooks disabled",
    () =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title:
                '  "Reconnect failures after restart because the session state does not recover"  ',
            },
          }),
          cwdMustNotBe: process.cwd(),
          stdinMustContain: "/call-script",
          environment: {
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0",
            T3_FAKE_CLAUDE_EXPECT_DISABLE_MEMORY: "0",
          },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "/call-script",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(
              sanitizeThreadTitle(
                '"Reconnect failures after restart because the session state does not recover"',
              ),
            );
          }),
      ),
  );

  // With --json-schema enforcing the shape, also asking for a JSON object makes Haiku put
  // a JSON string inside the "transcription" field.
  it.effect("does not ask for a JSON object in voice cleanup when the schema enforces it", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: { transcription: "Did anything cause this reboot?" },
        }),
        argsMustContain: "--json-schema",
        stdinMustContain: "did anything cause this reboot",
        stdinMustNotContain: "Return only a JSON object",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateTranscriptionPostProcessing({
            cwd: process.cwd(),
            prompt: buildTranscriptionPostProcessingPrompt(
              DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
              "did anything cause this reboot",
              { text: "", selection: { start: 0, end: 0 } },
            ),
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });
          expect(generated.transcription).toBe("Did anything cause this reboot?");
        }),
    ),
  );

  it.effect("writes up a note outside the project", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: "Sidebar flickers",
            kind: "problem",
            gist: "The list blinks.",
            want: "It stays still.",
            where: "The sidebar",
            done: ["Nothing blinks.", "The list keeps its place."],
            ask: null,
            blocks: null,
            repository: null,
            repeatOf: null,
          },
        }),
        cwdMustNotBe: process.cwd(),
        stdinMustContain: "the sidebar flickers",
        argsMustContain: "--setting-sources  --disable-slash-commands",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const writeUp = yield* textGeneration.generateNoteWriteUp!({
            cwd: process.cwd(),
            said: "the sidebar flickers",
            flag: false,
            today: "2026-12-25",
            threadTitle: null,
            threadContext: null,
            repository: null,
            repositories: [],
            candidates: [],
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });
          expect(writeUp.title).toBe("Sidebar flickers");
          expect(writeUp.done).toEqual(["Nothing blinks.", "The list keeps its place."]);
        }),
    ),
  );

  it.effect("compares a report with a fixed note outside the project", () => {
    const reply = { verdict: "same", reason: "It blinks again.", tryIt: "Run the sidebar test." };
    return withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: reply }),
        cwdMustNotBe: process.cwd(),
        stdinMustContain: "the sidebar flickers again",
        argsMustContain: "--setting-sources  --disable-slash-commands",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const check = yield* textGeneration.checkNoteRepeat!({
            cwd: process.cwd(),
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
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });
          expect(check).toEqual(reply);
        }),
    );
  });

  it.effect("checks a plan outside the project and without the user's instructions", () => {
    const reply = {
      findings: [
        {
          question: 2,
          found: "Invoice list waits for Copy changes.",
          change: "Start Invoice list first.",
          saves: { minutes: 40, dollars: null },
        },
      ],
    };
    return withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: reply }),
        cwdMustNotBe: process.cwd(),
        stdinMustContain: "Invoice list, after Copy changes",
        argsMustContain: "--setting-sources  --disable-slash-commands",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const check = yield* textGeneration.checkPlan!({
            cwd: process.cwd(),
            plan: "Invoice list, after Copy changes",
            estimate: { v: 1, type: "plan-estimate" },
            otherWork: "",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });
          expect(check).toEqual(reply);
        }),
    );
  });

  // A rejection of this request's images says nothing about the model.
  it.effect("still generates text when images are rejected", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const logDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-image-log-" });
      const imageAttemptLog = path.join(logDir, "image-attempts.log");
      return yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ structured_output: { branch: "fix/login-button" } }),
          imageRejection:
            "At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels",
          imageAttemptLog,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const { attachmentsDir } = yield* ServerConfig.ServerConfig;
            const attachmentId = "thread-1-claude-text-only-attachment";
            const imagePath = path.join(attachmentsDir, `${attachmentId}.png`);
            yield* fs.makeDirectory(attachmentsDir, { recursive: true });
            yield* fs.writeFile(imagePath, Buffer.from("hello"));
            const generate = textGeneration.generateBranchName({
              cwd: process.cwd(),
              message: "fix this",
              attachments: [
                {
                  type: "image",
                  id: attachmentId,
                  name: "screen.png",
                  mimeType: "image/png",
                  sizeBytes: 5,
                },
              ],
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            const [first, second] = yield* Effect.all([generate, generate]).pipe(
              Effect.ensuring(fs.remove(imagePath).pipe(Effect.ignore)),
            );

            expect(first.branch).toBe("fix/login-button");
            expect(second.branch).toBe("fix/login-button");
            const attempts = yield* fs.readFileString(imageAttemptLog);
            expect(attempts.trim().split("\n")).toHaveLength(2);
          }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("runs Claude text generation with the configured CLAUDE_CONFIG_DIR", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const claudeConfigDir = path.join(process.cwd(), ".claude-work-test");
      return yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title: "Use Claude home",
            },
          }),
          configDirMustBe: claudeConfigDir,
          claudeConfig: { homePath: claudeConfigDir },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "thread title",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(sanitizeThreadTitle("Use Claude home"));
          }),
      );
    }),
  );

  it.effect("passes --settings from the instance launch args to Claude text generation", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: "Use instance settings",
          },
        }),
        argsMustContain: `"env":{"ANTHROPIC_VERTEX_PROJECT_ID":"vertex-project-a"}`,
        claudeConfig: {
          launchArgs: `--settings '{"env":{"ANTHROPIC_VERTEX_PROJECT_ID":"vertex-project-a"}}'`,
        },
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "thread title",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe(sanitizeThreadTitle("Use instance settings"));
        }),
    ),
  );

  it.effect("reads the result from verbose Claude output when generating a title", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify([
          { type: "system", subtype: "init" },
          { type: "assistant", message: { content: [] } },
          { type: "user", message: { content: [] } },
          { type: "rate_limit_event" },
          {
            type: "result",
            subtype: "success",
            result: '{"title":"Refresh ev-stg APP ASG Instances"}',
            structured_output: { title: "Refresh ev-stg APP ASG Instances" },
          },
        ]),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Refresh ev-stg APP ASG instances",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe("Refresh ev-stg APP ASG Instances");
        }),
    ),
  );

  it.effect("reports the stdout error over a stderr notice when the Claude CLI fails", () => {
    const apiError = "API Error: 400 Model blocked by guardrail: 4 endpoints excluded";
    const wrapperNotice = "Using the OpenRouter credential from the global credential file.";
    return withFakeClaudeEnv(
      {
        output: JSON.stringify({ is_error: true, api_error_status: 400, result: apiError }),
        stderr: wrapperNotice,
        exitCode: 1,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Name this thread",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            }),
          );

          expect(error.detail).toBe(`Claude CLI command failed: ${apiError}`);
        }),
    );
  });

  const titleInput = {
    cwd: process.cwd(),
    message: "Name this thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
    },
  };
  const instanceId = ProviderInstanceId.make("claude-main");

  it.effect(
    "keeps stderr, which can repeat the conversation, out of a failed handoff summary",
    () =>
      withFakeClaudeEnv({ output: "", stderr: "PRIVATE", exitCode: 1 }, (textGeneration) =>
        Effect.gen(function* () {
          const { result, trace } = yield* textGeneration.generateHandoffSummary!({
            cwd: process.cwd(),
            transcript: "USER:\nPRIVATE",
            maxWords: 100,
            modelSelection: titleInput.modelSelection,
          }).pipe(Effect.flip, withTraceText);
          expect(trace).toContain("generateHandoffSummary");
          expect(`${trace}${Cause.pretty(Cause.fail(result))}`).not.toContain("PRIVATE");
        }),
      ),
  );

  it.effect.each([
    { file: "project/.claude/settings.json", settings: { model: "opus" }, writes: true },
    {
      file: "project/.claude/settings.json",
      settings: { env: { ANTHROPIC_BASE_URL: "https://gateway.example" } },
      writes: false,
    },
    {
      file: "project/.claude/settings.local.json",
      settings: { env: { CLAUDE_CODE_USE_BEDROCK: "1" } },
      writes: false,
    },
    { file: "home/settings.json", settings: { apiKeyHelper: "./key.sh" }, writes: false },
    {
      file: "project/.claude/settings.json",
      settings: { env: { AWS_PROFILE: "project" } },
      environment: { CLAUDE_CODE_USE_BEDROCK: "1" },
      writes: false,
    },
  ])(
    "sends a handoff summary only where the session must go too: $file $settings",
    ({ file, settings, environment, writes }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-summary-" });
        const cwd = path.join(root, "project");
        yield* fs.makeDirectory(path.join(cwd, ".claude"), { recursive: true });
        yield* fs.makeDirectory(path.join(root, "home"));
        yield* fs.writeFileString(path.join(root, file), JSON.stringify(settings));
        const settingsLog = path.join(root, "called.json");
        const summary = {
          goal: "Ship it",
          standingRules: [],
          standingApprovals: [],
          usedApprovals: [],
          decisions: [],
          done: [],
          inProgress: [],
          blocked: [],
          errorsAndFixes: [],
          openItems: [],
          nextStep: "",
        };
        const written = yield* withFakeClaudeEnv(
          {
            output: JSON.stringify({ structured_output: summary }),
            argsMustContain: "--setting-sources  --disable-slash-commands",
            settingsLog,
            cwdMustNotBe: cwd,
            claudeConfig: {
              homePath: path.join(root, "home"),
              launchArgs: `--settings '{"env":{"KEEP":"yes","CLAUDE_CODE_DISABLE_AUTO_MEMORY":"0"}}'`,
            },
            environment: {
              ...environment,
              CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0",
              T3_FAKE_CLAUDE_EXPECT_DISABLE_MEMORY: "1",
            },
          },
          (textGeneration) =>
            textGeneration.generateHandoffSummary!({
              cwd,
              transcript: "USER:\nShip it",
              maxWords: 100,
              modelSelection: titleInput.modelSelection,
            }).pipe(Effect.option),
        );
        expect(Option.isSome(written)).toBe(writes);
        expect(yield* fs.exists(settingsLog)).toBe(writes);
        if (writes) {
          expect(JSON.parse(yield* fs.readFileString(settingsLog))).toEqual({
            disableAllHooks: true,
            env: { KEEP: "yes", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
          });
        }
      }),
  );

  /** Collects what a text generation hands the usage ledger. */
  function recording<A, E, R>(effect: Effect.Effect<A, E, R>) {
    const runs: Array<UsageLedgerRecorder.NoFileRun> = [];
    return effect.pipe(
      Effect.provideService(UsageLedgerRecorder.UsageLedgerRecorder, {
        recordNoFileRun: (run) => Effect.sync(() => void runs.push(run)),
      }),
      Effect.map((result) => ({ result, runs })),
    );
  }

  it.effect("records a title run once with its token split, costliest model and cost", () =>
    Effect.gen(function* () {
      const { runs } = yield* recording(
        withFakeClaudeEnv(
          {
            output: JSON.stringify({
              type: "result",
              structured_output: { title: "Name it" },
              total_cost_usd: 0.0125,
              usage: {
                input_tokens: 11,
                cache_creation_input_tokens: 55,
                cache_creation: { ephemeral_5m_input_tokens: 22, ephemeral_1h_input_tokens: 33 },
                cache_read_input_tokens: 44,
                output_tokens: 66,
              },
              modelUsage: {
                "claude-side-model": { costUSD: 0.0005 },
                "claude-main-model": { costUSD: 0.012 },
              },
            }),
            instanceId,
          },
          (textGeneration) => textGeneration.generateThreadTitle(titleInput),
        ),
      );

      expect(runs).toEqual([
        {
          provider: "claude",
          providerInstanceId: instanceId,
          model: "claude-main-model",
          tokens: {
            input: 11,
            cacheWrite5m: 22,
            cacheWrite1h: 33,
            cacheRead: 44,
            output: 66,
            reasoning: 0,
          },
          reportedCostUsd: 0.0125,
          at: yield* DateTime.now,
        },
      ]);
    }),
  );

  it.effect("records a commit message run from verbose output without split, models or cost", () =>
    Effect.gen(function* () {
      const { runs } = yield* recording(
        withFakeClaudeEnv(
          {
            output: JSON.stringify([
              { type: "system", subtype: "init" },
              {
                type: "result",
                structured_output: { subject: "Fix it", body: "" },
                usage: { input_tokens: 7, cache_creation_input_tokens: 9, output_tokens: 3 },
              },
            ]),
            instanceId,
          },
          (textGeneration) =>
            textGeneration.generateCommitMessage({
              cwd: process.cwd(),
              branch: "main",
              stagedSummary: "M a.ts",
              stagedPatch: "diff",
              modelSelection: titleInput.modelSelection,
            }),
        ),
      );

      expect(runs).toEqual([
        {
          provider: "claude",
          providerInstanceId: instanceId,
          // The id passed to `--model`, context window included.
          model: `${SYNTHETIC_CLAUDE_STANDARD_MODEL}[expanded]`,
          tokens: {
            input: 7,
            cacheWrite5m: 9,
            cacheWrite1h: 0,
            cacheRead: 0,
            output: 3,
            reasoning: 0,
          },
          reportedCostUsd: null,
          at: yield* DateTime.now,
        },
      ]);
    }),
  );

  const usage = { input_tokens: 1, output_tokens: 1 };
  it.effect.each([
    ["the output has no usage", { structured_output: { title: "Name it" } }, instanceId],
    ["no instance is named", { structured_output: { title: "Name it" }, usage }, undefined],
    ["the generation fails", { structured_output: {}, usage }, instanceId],
  ] as const)("records nothing when %s", ([, output, named]) =>
    Effect.gen(function* () {
      const { runs } = yield* recording(
        withFakeClaudeEnv(
          { output: JSON.stringify(output), ...(named ? { instanceId: named } : {}) },
          (textGeneration) => Effect.exit(textGeneration.generateThreadTitle(titleInput)),
        ),
      );

      expect(runs).toEqual([]);
    }),
  );

  it.effect("records nothing for a run made without --no-session-persistence", () =>
    Effect.gen(function* () {
      const { result, runs } = yield* recording(
        withFakeClaudeEnv(
          {
            output: JSON.stringify({ structured_output: { title: "Name it" }, usage }),
            rejectsNoSessionPersistence: true,
            instanceId,
          },
          (textGeneration) => textGeneration.generateThreadTitle(titleInput),
        ),
      );

      expect(result.title).toBe(sanitizeThreadTitle("Name it"));
      expect(runs).toEqual([]);
    }),
  );

  it.effect("returns the title and logs when the usage ledger cannot be written", () =>
    Effect.gen(function* () {
      const logged: Array<unknown> = [];
      const context = yield* Layer.build(
        UsageLedgerRecorder.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(UsageLedgerStore.UsageLedgerStore)({
                bindingAt: () => Effect.succeed(null),
                insertRecords: () =>
                  Effect.fail(
                    new UsageLedgerStore.UsageLedgerStoreError({
                      operation: "insertRecords",
                      cause: "disk full",
                    }),
                  ),
              }),
              Layer.mock(UsageService.UsageService)({}),
              Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env-devbox")),
              }),
            ),
          ),
        ),
      );
      const generated = yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: { title: "Name it" },
            total_cost_usd: 0.01,
            usage,
          }),
          instanceId,
        },
        (textGeneration) => textGeneration.generateThreadTitle(titleInput),
      ).pipe(
        Effect.provideService(
          UsageLedgerRecorder.UsageLedgerRecorder,
          Context.get(context, UsageLedgerRecorder.UsageLedgerRecorder),
        ),
        Effect.provide(Logger.layer([Logger.make(({ message }) => void logged.push(message))])),
      );

      expect(generated.title).toBe(sanitizeThreadTitle("Name it"));
      expect(JSON.stringify(logged)).toContain("Could not record a text generation run");
    }).pipe(Effect.scoped),
  );
});
