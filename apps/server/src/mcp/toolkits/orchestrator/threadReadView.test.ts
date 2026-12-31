import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { threadReadPageFor } from "../../OrchestratorMcpService.ts";
import { threadReadView } from "./threadReadView.ts";

const threadId = ThreadId.make("thread:old-copy");
const at = "2026-10-01T00:00:00.000Z";
const movedTo = {
  environmentId: EnvironmentId.make("environment:box"),
  label: "Box",
  threadId: ThreadId.make("thread:new-copy"),
};

const item = {
  visibility: "local",
  sourceThreadId: threadId,
  runId: RunId.make("run:one"),
  messageId: null,
  createdBy: null,
  creationSource: null,
  status: "completed",
  title: null,
  textTruncated: false,
  updatedAt: at,
} as const;

const read: OrchestratorMcpThreadReadResult = {
  thread: {
    threadId,
    projectId: ProjectId.make("project:one"),
    title: "Old copy",
    createdBy: "user",
    creationSource: "web",
    status: "waiting",
    latestRunId: RunId.make("run:one"),
    activeRunId: RunId.make("run:one"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
    runtimeMode: "full-access",
    interactionMode: "default",
    linkedPullRequest: null,
    titleRegeneration: null,
    branch: null,
    worktreePath: null,
    parentThreadId: ThreadId.make("thread:parent"),
    relationshipToParent: "subagent",
    readOnly: true,
    movedTo,
    runCount: 1,
    itemCount: 2,
    pendingRequestCount: 1,
    pendingQuestionRequestIds: [RuntimeRequestId.make("request:question")],
    archived: false,
    settled: false,
    settledAt: null,
    snoozed: false,
    snoozedUntil: null,
    createdAt: at,
    updatedAt: at,
  },
  recentRuns: [],
  items: [
    {
      ...item,
      position: 0,
      itemId: TurnItemId.make("item:file"),
      type: "file_change",
      fileOperation: "delete",
      text: "old.ts\n+0 -12",
    },
    {
      ...item,
      position: 1,
      itemId: TurnItemId.make("item:command"),
      subagentId: NodeId.make("node:one"),
      type: "command_execution",
      text: "$ ls\nold.ts",
      commandInput: "ls",
      commandOutput: "old.ts",
    },
  ],
  nextPosition: null,
  hasMore: false,
};

const agent = {
  thread: {
    threadId,
    providerSessionId: "session",
    providerInstanceId: read.thread.providerInstanceId,
  },
};

it("keeps in an agent's short read what it needs to act", () => {
  const view = threadReadView(agent, {}, read);
  const [fileChange, command] = view.items;

  assert.deepStrictEqual(view.thread.pendingQuestionRequestIds, [
    RuntimeRequestId.make("request:question"),
  ]);
  assert.strictEqual(view.thread.readOnly, true);
  assert.deepStrictEqual(view.thread.movedTo, movedTo);
  assert.notProperty(view.thread, "runtimeMode");
  assert.strictEqual(fileChange?.fileOperation, "delete");
  assert.strictEqual(command?.text, "$ ls\nold.ts");
  assert.notProperty(command, "commandInput");
  assert.notProperty(command, "commandOutput");
});

it("shows an agent a command and its output once", () => {
  const view = threadReadView(agent, {}, threadReadPageFor(agent, {}, read));
  const command = view.items[1];
  assert.strictEqual(command?.commandInput, "ls");
  assert.strictEqual(command?.commandOutput, "old.ts");
  assert.notProperty(command, "text");
});
