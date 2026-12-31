// What RuCode's own records say a coordinator did and left behind. Its messages and grant checks have
// no record of their own, so both are read from its tool calls.
import { RuntimeRequestId, ThreadId, type IsoDateTime } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorSentMessage } from "@t3tools/contracts/coordinator";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import { pendingTaskRosters } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveT3McpToolName } from "@t3tools/shared/t3McpToolPresentation";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { rosterTaskWork } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ProcessRunner } from "../processRunner.ts";
import { pullRequestFact } from "./CoordinatorRegistry.ts";
import { optionLine } from "./questionBlock.ts";

export interface SentRecord extends CoordinatorSentMessage {
  readonly threadId: ThreadId;
}

export interface AllowedRecord {
  readonly at: IsoDateTime;
  readonly what: string;
}

export interface LeftRunning {
  readonly kind: string;
  readonly label: string;
  /** Absent for a helper, which has no command to run again. */
  readonly command?: { readonly text: string | null; readonly outputFile: string | null };
}

const SENDS = ["coordinator_message", "t3_thread_send"] as const;
const CALLS_MAX = 500;

interface CallRow {
  readonly at: string;
  readonly toolName: string | null;
  readonly input: string | null;
  readonly output: string | null;
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
const parsed = (text: string | null) =>
  text === null ? {} : record(Option.getOrNull(decodeJson(text)));
const string = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

function sentOf(row: CallRow, tool: string): SentRecord | null {
  const input = parsed(row.input);
  const threadId = string(input.threadId);
  if (threadId === null) return null;
  const message = (kind: CoordinatorSentMessage["kind"], text: string | null) =>
    text === null
      ? null
      : { threadId: ThreadId.make(threadId), kind, at: row.at as IsoDateTime, text };
  if (tool === "t3_thread_send") return message("message", string(input.message));
  const answers = Object.values(record(input.answers)).flat().join(", ");
  switch (input.kind) {
    case "answer":
      return message("answer", answers === "" ? string(input.text) : answers);
    case "directive":
    case "heads-up":
      return message(input.kind, string(input.text));
    default:
      return null;
  }
}

/** A grant check is allowed only when its result says so, however the provider wraps it. */
function allowedOf(row: CallRow): AllowedRecord | null {
  const output = parsed(row.output);
  const result =
    typeof output.content === "string"
      ? parsed(output.content)
      : record(output.structuredContent ?? output);
  if (result.allowed !== true) return null;
  const request = record(parsed(row.input).request);
  const action = string(request.action);
  if (action === null) return null;
  const target = record(request.target);
  const about = [
    string(request.repository),
    typeof request.pullRequest === "number" ? `#${request.pullRequest}` : null,
    string(request.briefPath)?.split("/").at(-1) ?? null,
    string(request.run),
    string(request.dir)?.split("/").at(-1) ?? null,
    string(request.decisionId),
    typeof request.pid === "number" ? `pid ${request.pid}` : null,
    string(request.kind),
    string(request.environmentId),
    typeof request.newUsd === "number" ? `from $${request.currentUsd} to $${request.newUsd}` : null,
    string(request.target) ?? string(target.kind),
    string(target.path) ?? string(request.path),
  ].filter((part) => part !== null);
  return { at: row.at as IsoDateTime, what: [action, ...about].join(" ") };
}

const cardText = (
  requestId: RuntimeRequestId,
  questions: ReadonlyArray<{
    readonly id: string;
    readonly question: string;
    readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
  }>,
) =>
  [
    // The first question takes the block's own "Question:" label; every later line brings its own.
    ...questions.flatMap(({ question, options }, index) => [
      index === 0 ? question : `Question ${index + 1}: ${question}`,
      ...options.map(({ label, description }, option) =>
        optionLine(description === label ? label : `${label} (${description})`, option),
      ),
    ]),
    `Answer with: requestId ${requestId}, answers keyed ${questions.map(({ id }) => id).join(", ")}`,
  ].join("\n");

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const runner = yield* ProcessRunner;

  /** Newest first. */
  const calls = (threadId: ThreadId, since: IsoDateTime, tools: ReadonlyArray<string>) =>
    sql<CallRow>`
      SELECT updated_at AS "at",
        json_extract(payload_json, '$.toolName') AS "toolName",
        json_extract(payload_json, '$.input') AS "input",
        json_extract(payload_json, '$.output') AS "output"
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND type = 'dynamic_tool' AND status = 'completed'
        AND updated_at >= ${since}
        AND EXISTS (
          SELECT 1 FROM json_each(${JSON.stringify(tools)})
          WHERE instr(json_extract(payload_json, '$.toolName'), value) > 0
        )
      ORDER BY ordinal DESC
      LIMIT ${CALLS_MAX}
    `;

  const sent = Effect.fn("CoordinatorRecords.sent")(
    function* (coordinator: ThreadId, since: IsoDateTime) {
      const rows = yield* calls(coordinator, since, SENDS);
      return rows.flatMap((row) => {
        const tool = row.toolName === null ? null : resolveT3McpToolName(row.toolName);
        const message = tool === null ? null : sentOf(row, tool);
        return message === null ? [] : [message];
      });
    },
    Effect.orElseSucceed((): ReadonlyArray<SentRecord> | null => null),
  );

  const allowed = Effect.fn("CoordinatorRecords.allowed")(
    function* (coordinator: ThreadId, since: IsoDateTime) {
      const rows = yield* calls(coordinator, since, ["coordinator_check_grant"]);
      return rows.flatMap((row) => allowedOf(row) ?? []);
    },
    Effect.orElseSucceed((): ReadonlyArray<AllowedRecord> | null => null),
  );

  const commandOf = Effect.fnUntraced(function* (itemId: string | undefined) {
    if (itemId === undefined) return { text: null, outputFile: null };
    const [row] = yield* sql<{ readonly input: string | null; readonly output: string | null }>`
      SELECT json_extract(payload_json, '$.input') AS "input",
        json_extract(payload_json, '$.output') AS "output"
      FROM orchestration_v2_projection_turn_items
      WHERE turn_item_id = ${itemId} AND type = 'command_execution'
    `;
    const output = row?.output ?? "";
    return {
      text: row?.input || null,
      outputFile: /Output is being written to: (\S+?\.output)\b/.exec(output)?.[1] ?? null,
    };
  });

  /** The background work of the session that is about to end, or null while unreadable. */
  const leftRunning = Effect.fn("CoordinatorRecords.leftRunning")(
    function* (threadId: ThreadId) {
      const activeId =
        (yield* projections.getThreadShell(threadId))?.activeProviderThreadId ?? null;
      if (activeId === null) return [];
      const { providerThreads, runs, subagents } = yield* projections.getThreadRecords(
        threadId,
        ["providerThreads", "runs", "subagents"],
        { omitSettledSubagents: true },
      );
      const tasks = pendingTaskRosters(providerThreads, activeId).flatMap(
        (providerThread) => providerThread.pendingBackgroundTasks ?? [],
      );
      const listed = new Set(tasks.map(({ taskId }) => taskId));
      // Claude keeps its own background agents out of the task list.
      const agents = subagents.filter(
        ({ origin, status, runId, nativeTaskRef }) =>
          origin === "provider_native" &&
          isOrchestrationV2WorkActive(status) &&
          runs.some((run) => run.id === runId && run.providerThreadId === activeId) &&
          !listed.has(nativeTaskRef?.nativeId ?? ""),
      );
      const commands: LeftRunning[] = [];
      for (const task of tasks) {
        const { kind, label } = rosterTaskWork(task);
        commands.push({
          kind,
          label,
          ...(task.kind === "subagent" ? {} : { command: yield* commandOf(task.itemId) }),
        });
      }
      return [
        ...agents.map(({ title, prompt }): LeftRunning => ({
          kind: "helper",
          label: title ?? prompt,
        })),
        ...commands,
      ];
    },
    Effect.orElseSucceed((): ReadonlyArray<LeftRunning> | null => null),
  );

  const cardQuestion = Effect.fn("CoordinatorRecords.cardQuestion")(
    function* (threadId: ThreadId, requestId: RuntimeRequestId) {
      const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemRequestIds: [requestId],
      });
      const card = turnItems.find((item) => item.type === "user_input_request");
      return card === undefined || card.questions.length === 0
        ? null
        : cardText(requestId, card.questions);
    },
    Effect.orElseSucceed(() => null),
  );

  /** The chat's own checkout only: the project's folder says nothing about what it committed. */
  const latestCommit = Effect.fn("CoordinatorRecords.latestCommit")(
    function* (threadId: ThreadId) {
      const worktree = (yield* projections.findThread(threadId))?.worktreePath;
      if (worktree == null) return null;
      const result = yield* runner.run({
        command: "git",
        args: ["-C", worktree, "log", "-1", "--format=%h %s"],
        timeout: "5 seconds",
      });
      return result.code === 0 ? result.stdout.trim() || null : null;
    },
    Effect.orElseSucceed(() => null),
  );

  /** Undefined without an open pull request. */
  const failingCheck = Effect.fn("CoordinatorRecords.failingCheck")(
    function* (threadId: ThreadId) {
      const links = (yield* projections.findThread(threadId))?.pullRequests ?? [];
      const open = links
        .map((link) => ({ link, fact: pullRequestFact(link) }))
        .filter(({ fact }) => fact.state === "open");
      if (open.length === 0) return undefined;
      const failing = open.filter(({ fact }) => fact.checks === "failing");
      if (failing.length > 0) {
        return failing
          .map(({ link, fact }) => {
            const names = (link.watch ?? link.endedWatch)?.failedChecks ?? [];
            return `${names.join(", ") || "unnamed check"} (#${fact.number})`;
          })
          .join("; ");
      }
      return open.every(({ fact }) => fact.checks === "passing") ? "none" : "unknown";
    },
    Effect.orElseSucceed(() => "unknown"),
  );

  return { sent, allowed, leftRunning, cardQuestion, latestCommit, failingCheck };
});

export type CoordinatorRecords = Effect.Success<typeof make>;

/** For a test that reads none of them. */
export const none: CoordinatorRecords = {
  sent: () => Effect.succeed([]),
  allowed: () => Effect.succeed([]),
  leftRunning: () => Effect.succeed([]),
  cardQuestion: () => Effect.succeed(null),
  latestCommit: () => Effect.succeed(null),
  failingCheck: () => Effect.undefined,
};
