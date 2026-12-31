import type { HookCallback, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { assert, expect, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ToolCallGate from "../ToolCallGate.ts";
import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import { ClaudeSdkFrames, makeFakeClaudeQueryRunner } from "./ClaudeQueryFake.ts";

const threadId = ThreadId.make("tool-gate-thread");
const runId = RunId.make("tool-gate-run");
const toolInput = { file_path: "/workspace/notes.md" };
const checkInput = {
  threadId,
  runId,
  toolName: "Read",
  toolInput,
  fromHelper: false,
  cwd: "/workspace",
};
const allow = { allow: true } as const;
const settings = Schema.decodeSync(ClaudeSettings)({});

const openThread = Effect.fn("ClaudeAdapter.toolGateTest.openThread")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-tool-gate-" });
  const fake = yield* makeFakeClaudeQueryRunner({ manual: true });
  const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    settings,
    environment: {},
    attachmentsDir: cwd,
    fileSystem,
    path,
    random,
    idAllocator,
    queryRunner: fake.runner,
    resolveSettings: async () => ({ effective: {}, provenance: {}, sources: [] }),
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    cwd,
    runtimeMode: "full-access",
    model: "claude-sonnet-4-6",
  });
  const thread = yield* harness.ensureThread();
  return { thread, claude: fake.controller };
});

const planModeSource = (interactionMode: Effect.Effect<"default" | "plan">) =>
  Effect.flatMap(McpProviderSessions.McpProviderSessions, (sessions) =>
    sessions.set({
      environmentId: EnvironmentId.make("tool-gate-environment"),
      threadId,
      providerSessionId: "tool-gate-mcp-session",
      providerInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer test-token",
      browserToolsAvailable: false,
      interactionMode,
    }),
  );

const queryHook = (options: ClaudeAdapter.ClaudeAgentSdkQueryOptions | undefined) => {
  const hooks = options?.hooks?.PreToolUse;
  assert.lengthOf(hooks ?? [], 1);
  assert.lengthOf(hooks?.[0]?.hooks ?? [], 1);
  return hooks![0]!.hooks[0]!;
};

const ask = (hook: HookCallback, overrides: Partial<PreToolUseHookInput> = {}) =>
  Effect.promise((signal) =>
    hook(
      {
        hook_event_name: "PreToolUse",
        session_id: "test-session",
        cwd: "/workspace",
        transcript_path: "/workspace/session.jsonl",
        tool_use_id: "toolu_test",
        tool_name: "Read",
        tool_input: toolInput,
        ...overrides,
      },
      "toolu_test",
      { signal },
    ),
  );

const denial = (reason: string) =>
  ({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  }) as const;

const gatedThread = (id: ThreadId) => {
  assert.strictEqual(id, threadId);
  return Effect.succeed(true);
};

const withGate = (gate: (typeof ToolCallGate.ToolCallGate)["Service"]) =>
  Effect.provideService(ToolCallGate.ToolCallGate, gate);

const testLayer = AdapterHarness.testLayer();

it.effect.each([
  { interactionMode: "default", permissionMode: "bypassPermissions" },
  { interactionMode: "plan", permissionMode: "plan" },
] as const)(
  "passes the gate's denial to Claude in $permissionMode",
  ({ interactionMode, permissionMode }) =>
    Effect.gen(function* () {
      const reason = "Read limit reached. Ask a helper.";
      const { thread, claude } = yield* openThread().pipe(
        withGate({
          gates: gatedThread,
          check: (input) => {
            assert.deepStrictEqual(input, checkInput);
            return Effect.succeed({ allow: false, reason });
          },
        }),
      );

      yield* thread.startTurn("Read the notes.", { runId, runtimePolicy: { interactionMode } });
      const options = claude.latestOptions();
      assert.strictEqual(options?.permissionMode, permissionMode);
      assert.deepStrictEqual(yield* ask(queryHook(options)), denial(reason));
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "distinguishes helpers from the main agent and uses the current run of a warm query",
  () =>
    Effect.gen(function* () {
      const nextRunId = RunId.make("next-tool-gate-run");
      const expectedCalls = [
        checkInput,
        { ...checkInput, fromHelper: true },
        { ...checkInput, fromHelper: true, runId: null },
        { ...checkInput, runId: nextRunId },
      ];
      let calls = 0;
      const { thread, claude } = yield* openThread().pipe(
        withGate({
          gates: gatedThread,
          check: (input) => {
            assert.deepStrictEqual(input, expectedCalls[calls++]);
            return Effect.succeed(allow);
          },
        }),
      );

      const turn = yield* thread.startTurn("Read the notes.", { runId });
      const hook = queryHook(claude.latestOptions());
      assert.deepStrictEqual(yield* ask(hook, { agent_type: "reviewer" }), {});
      assert.deepStrictEqual(
        yield* ask(hook, { agent_id: "helper-id", agent_type: "reviewer" }),
        {},
      );

      yield* claude.emitAndWait(ClaudeSdkFrames.result());
      yield* turn.awaitTerminal();
      assert.deepStrictEqual(yield* ask(hook, { agent_id: "helper-id" }), {});
      yield* thread.startTurn("Read the notes again.", { runId: nextRunId });
      assert.strictEqual(claude.processCount(), 1);
      assert.deepStrictEqual(yield* ask(hook), {});
      assert.strictEqual(calls, 4);
    }).pipe(Effect.provide(testLayer)),
);

const gateFailure = new Error("gate fixture failed");

it.effect.each([
  { name: "a failed check", operation: "check", fail: () => Effect.fail(gateFailure) },
  { name: "a defective check", operation: "check", fail: () => Effect.die(gateFailure) },
  {
    name: "a thrown check",
    operation: "check",
    fail: () => {
      throw gateFailure;
    },
  },
  { name: "a failed thread lookup", operation: "gates", fail: () => Effect.fail(gateFailure) },
  {
    name: "a failed check on an ungated thread",
    operation: "check",
    ungated: true,
    fail: () => Effect.fail(gateFailure),
  },
] as const)("handles and logs $name inside the hook", (testCase) => {
  const { operation, fail } = testCase;
  const ungated = "ungated" in testCase;
  const warnings: unknown[] = [];
  const logger = Logger.layer([
    Logger.make(({ logLevel, message }) => {
      if (logLevel !== "Warn" || !Array.isArray(message)) return;
      const [event, detail] = message;
      if (event === "orchestration-v2.claude-tool-gate-failed" && Cause.isCause(detail?.cause)) {
        warnings.push({ ...detail, cause: Cause.squash(detail.cause) });
      }
    }),
  ]);
  return Effect.gen(function* () {
    const { thread, claude } = yield* openThread().pipe(
      withGate({
        gates: (id) => {
          assert.strictEqual(id, threadId);
          return operation === "gates" ? fail() : Effect.succeed(!ungated);
        },
        check: (input) => {
          assert.strictEqual(operation, "check");
          assert.deepStrictEqual(input, checkInput);
          return fail();
        },
      }),
    );

    if (ungated) yield* planModeSource(Effect.succeed("default"));
    yield* thread.startTurn("Read the notes.", { runId });
    assert.deepStrictEqual(
      yield* ask(queryHook(claude.latestOptions())),
      ungated ? {} : denial("RuCode could not check this tool call. Try again."),
    );
    expect(warnings).toEqual([{ threadId, operation, cause: gateFailure }]);
  }).pipe(Effect.provide(Layer.merge(testLayer, logger)));
});

it.effect.each([
  { name: "the mode is plan", mode: Effect.succeed("plan" as const) },
  { name: "the mode lookup fails", mode: Effect.die("mode unavailable") },
])("runs the leftover plan rule before the gate when $name", ({ mode }) =>
  Effect.gen(function* () {
    let checks = 0;
    const { thread, claude } = yield* openThread().pipe(
      withGate({
        gates: gatedThread,
        check: (input) => {
          assert.deepStrictEqual(input, { ...checkInput, runId: null, fromHelper: true });
          checks++;
          return Effect.succeed({ allow: false, reason: "No more reads." });
        },
      }),
    );
    yield* planModeSource(mode);
    const turn = yield* thread.startTurn("Read the notes.", { runId });
    const hook = queryHook(claude.latestOptions());
    yield* claude.emitAndWait(ClaudeSdkFrames.result());
    yield* turn.awaitTerminal();

    assert.deepStrictEqual(
      yield* ask(hook, { tool_name: "Bash", agent_id: "helper-id" }),
      denial(
        "This thread is now in Plan mode, so work started before the switch cannot change anything. Report what you found and stop.",
      ),
    );
    assert.strictEqual(checks, 0);
    assert.deepStrictEqual(yield* ask(hook, { agent_id: "helper-id" }), denial("No more reads."));
    assert.strictEqual(checks, 1);
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  { name: "no plan-mode source", planMode: false, eventNames: ["SessionStart", "Stop"] },
  {
    name: "a plan-mode source",
    planMode: true,
    eventNames: ["PreToolUse", "SessionStart", "Stop"],
  },
])("keeps the original hooks with $name and the default gate", ({ planMode, eventNames }) =>
  Effect.gen(function* () {
    const { thread, claude } = yield* openThread();
    if (planMode) yield* planModeSource(Effect.succeed("default"));
    yield* thread.startTurn("Read the notes.", { runId });
    const options = claude.latestOptions();
    assert.deepStrictEqual(Object.keys(options?.hooks ?? {}).toSorted(), eventNames);
    if (planMode) assert.deepStrictEqual(yield* ask(queryHook(options)), {});
  }).pipe(Effect.provide(testLayer)),
);
