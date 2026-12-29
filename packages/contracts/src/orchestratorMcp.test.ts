import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpCreateThreadsInput,
  OrchestratorMcpCreateThreadsResult,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpEnvironmentLink,
  OrchestratorMcpThreadFreshHandoffInput,
  OrchestratorMcpThreadImportInput,
  OrchestratorMcpThreadWaitResult,
} from "./orchestratorMcp.ts";

const decodeDelegateTaskInput = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);
const decodeDelegateTaskResult = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskResult);
const decodeFreshHandoffInput = Schema.decodeUnknownSync(OrchestratorMcpThreadFreshHandoffInput);
const decodeEnvironmentLink = Schema.decodeUnknownSync(OrchestratorMcpEnvironmentLink);
const decodeThreadWaitResult = Schema.decodeUnknownSync(OrchestratorMcpThreadWaitResult);
// A linked machine's answer is decoded from its JSON text with the plain schema, as PeerMcpClient does.
const decodePeerCapabilities = Schema.decodeUnknownSync(
  Schema.fromJsonString(OrchestratorMcpCapabilitiesResult),
);

const encodeImport = Schema.encodeSync(OrchestratorMcpThreadImportInput);
const decodeImport = Schema.decodeUnknownSync(OrchestratorMcpThreadImportInput);
const moved = {
  source: { environmentId: "laptop", threadId: "original", handoffId: "move" },
  title: "Moved",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  messages: [],
};
const at = "2026-12-01T10:00:00.000Z";
const account = {
  choice: { _tag: "returnAtReset", accountKey: "login", at },
  poolId: "opaque",
  poolOwner: "personal",
  acceptedCrossings: [
    {
      target: { _tag: "account", accountKey: "login" },
      fromOwner: "personal",
      toOwner: "org:a",
      at,
    },
  ],
};

it("round-trips a moved account and its dates over JSON while accepting an older move", () => {
  expect(decodeImport(moved)).toEqual(moved);
  const wire = { ...moved, account };
  expect(encodeImport(decodeImport(wire))).toEqual(wire);
});

it.each(["choice", "poolId", "poolOwner", "acceptedCrossings"])(
  "refuses a partial move without account.%s",
  (key) => {
    expect(() => decodeImport({ ...moved, account: { ...account, [key]: undefined } })).toThrow();
  },
);

const linkedTaskResult = {
  taskId: "node-task-remote",
  childThreadId: null,
  remoteChild: { environmentId: "environment-remote", threadId: "thread-remote", label: "Remote" },
  childRunId: null,
  childNodeId: "node-task-remote",
  status: "failed",
  workState: "result_available",
  hasPendingChildRuns: false,
  latestTerminalRunId: null,
  latestTerminalStatus: "failed",
  latestTerminalSummary: null,
  latestTerminalResultContextTransferId: null,
  providerInstanceId: "claudeAgent",
  model: "claude-sonnet-4-6",
  summary: null,
  resultContextTransferId: null,
  hasPendingQuestion: false,
  pendingApproval: null,
  waitTimedOut: false,
};

const taskUsage = {
  status: "partial",
  inputTokens: 100,
  cachedInputTokens: 30,
  cacheCreationTokens: 20,
  outputTokens: 15,
  reasoningTokens: 4,
  costUsd: null,
  costSource: "unpriced",
  models: ["claude-sonnet-4-6"],
  turns: 1,
};

describe("orchestrator MCP contracts", () => {
  it("round-trips create_threads requests and results with or without launch work fields", () => {
    const decodeInput = Schema.decodeUnknownSync(OrchestratorMcpCreateThreadsInput);
    const encodeInput = Schema.encodeSync(OrchestratorMcpCreateThreadsInput);
    const decodeResult = Schema.decodeUnknownSync(OrchestratorMcpCreateThreadsResult);
    const encodeResult = Schema.encodeSync(OrchestratorMcpCreateThreadsResult);
    const thread = {
      threadId: "thread:result",
      runId: null,
      status: "idle",
      title: "A report",
      createdBy: "agent",
      creationSource: "mcp",
      providerInstanceId: "claude",
      model: "opus",
    };
    const modelFromPerson = "  Please use Opus.  ";
    const request = { threads: [{}, { work: "agreed-plan" }, { modelFromPerson }] };
    const result = {
      threads: [
        thread,
        { ...thread, modelReason: "Used sonnet to carry out an agreed plan." },
        {
          ...thread,
          modelReason: "Used opus because the caller quoted the person's model choice.",
          modelFromPerson,
        },
      ],
    };
    expect(encodeInput(decodeInput(request))).toEqual(request);
    expect(encodeResult(decodeResult(result))).toEqual(result);
    expect(() => decodeInput({ threads: [{ modelFromPerson: "x".repeat(201) }] })).toThrow();
  });

  it("decodes cross-provider delegated task requests and durable results", () => {
    const request = decodeDelegateTaskInput({
      task: "Inspect the workspace and report the result.",
      target: {
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-4-6",
      },
      mode: "wait",
      timeoutMs: 5_000,
      clientRequestId: "delegate-1",
      runtimeMode: "inherit",
      interactionMode: "inherit",
    });
    const result = decodeDelegateTaskResult({
      taskId: "node-task-1",
      childThreadId: "thread-child-1",
      childRunId: "run-child-1",
      childNodeId: "node-task-1",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      providerInstanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
      summary: "Workspace inspected.",
      resultContextTransferId: "context-transfer-result-1",
      latestTerminalRunId: "run-child-1",
      latestTerminalStatus: "completed",
      latestTerminalSummary: "Workspace inspected.",
      latestTerminalResultContextTransferId: "context-transfer-result-1",
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
    });

    expect(request.target?.providerInstanceId).toBe("claudeAgent");
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Workspace inspected.");
    expect(result.pendingApproval).toBeNull();
    expect(result).not.toHaveProperty("usage");
    expect(result).not.toHaveProperty("failure");
    const pendingApproval = {
      requestId: "request-approval-1",
      kind: "command",
      runId: "run-child-1",
    };
    expect(
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, input: { command: "private command" } },
      }).pendingApproval,
    ).toEqual(pendingApproval);
    expect(() =>
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, kind: "user_input" },
      }),
    ).toThrow();
  });

  it("decodes an older linked task result without usage or failure", () => {
    expect(decodeDelegateTaskResult(linkedTaskResult)).toEqual(linkedTaskResult);
  });

  it("preserves usage and a structured failure on the wire", () => {
    const payload = {
      ...linkedTaskResult,
      usage: taskUsage,
      failure: {
        class: "usage_limit",
        message: "Usage limit reached.",
        resetAt: "2026-10-03T12:00:00Z",
      },
    };
    expect(decodeDelegateTaskResult(payload)).toEqual(payload);
  });

  it("accepts a null failure or a failure with no reset time", () => {
    expect(decodeDelegateTaskResult({ ...linkedTaskResult, failure: null }).failure).toBeNull();
    const failure = { class: "transport_error", message: "Provider disconnected." };
    expect(decodeDelegateTaskResult({ ...linkedTaskResult, failure }).failure).toEqual(failure);
  });

  it.each([
    { usage: { ...taskUsage, inputTokens: "100" } },
    { usage: { ...taskUsage, models: ["claude-sonnet-4-6", 2] } },
    { usage: { ...taskUsage, status: "unknown" } },
    { usage: { ...taskUsage, costSource: "unknown" } },
    { usage: {} },
    { failure: { class: "rate_limit", message: "Usage limit reached." } },
    { failure: { class: "usage_limit", message: "Usage limit reached.", resetAt: 100 } },
    { failure: { class: "usage_limit" } },
  ])("rejects malformed delegated task fields %#", (fields) => {
    expect(() => decodeDelegateTaskResult({ ...linkedTaskResult, ...fields })).toThrow();
  });

  it("decodes a running-task next written by another version", () => {
    const next = "Completion wakes this thread, so end your turn. Do not wait on it or poll it.";
    expect(
      decodeThreadWaitResult({
        threadId: "thread-child-1",
        runId: "run-child-1",
        status: "running",
        timedOut: true,
        next,
      }).next,
    ).toBe(next);
  });

  it.each([
    { name: "from a peer without the key", wire: {}, expected: undefined },
    { name: "not limited", wire: { limitedUntil: null }, expected: null },
    {
      name: "limited",
      wire: { limitedUntil: "2026-10-03T15:30:00.000Z" },
      expected: "2026-10-03T15:30:00.000Z",
    },
  ])("decodes a linked machine's capabilities $name", ({ wire, expected }) => {
    const answer = JSON.stringify({
      parentThreadId: null,
      inheritedProviderInstanceId: null,
      inheritedModel: null,
      runtimeMode: "full-access",
      interactionMode: "default",
      providers: [
        {
          providerInstanceId: "claudeAgent",
          driverKind: "claudeAgent",
          displayName: null,
          models: [],
          orchestrationRuntimeAvailable: true,
          providerAvailable: true,
          canRunChildTask: true,
          canRunCrossProviderChildTask: true,
          constraints: [],
          ...wire,
        },
      ],
      features: {
        appOwnedSubagents: true,
        asyncPolling: true,
        cancellation: true,
        batchThreadCreation: true,
        threadManagement: true,
        incrementalThreadRead: true,
        scheduledTasks: true,
        maxBatchThreads: 20,
      },
    });

    expect(decodePeerCapabilities(answer).providers[0]?.limitedUntil).toBe(expected);
  });

  it("decodes a link from a server that names no reason", () => {
    const link = {
      environmentId: "environment-remote",
      label: "Remote",
      status: "unreachable",
      access: "auto",
      expiresAt: "2026-12-01T00:00:00.000Z",
      lastError: null,
    };

    expect(decodeEnvironmentLink(link)).toStrictEqual(link);
  });

  it.each([
    { name: "empty", input: { file: "" } },
    { name: "blank", input: { file: " \t " } },
    { name: "missing", input: {} },
    { name: "numeric", input: { file: 42 } },
    { name: "null", input: { file: null } },
    { name: "overlong", input: { file: "a".repeat(4097) } },
  ])("rejects a fresh-handoff request when the file path is $name", ({ input }) => {
    expect(() => decodeFreshHandoffInput(input)).toThrow();
  });

  it.each([
    { length: 1, file: "a" },
    { length: 4096, file: "a".repeat(4096) },
  ])("decodes a fresh-handoff file path of length $length", ({ file }) => {
    expect(decodeFreshHandoffInput({ file })).toStrictEqual({ file });
  });
});
