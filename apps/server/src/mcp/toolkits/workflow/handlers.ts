import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { WorkflowRun, WorkflowRunStatus } from "@t3tools/contracts/workflow";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as Tool from "effect/ai/Tool";

import * as Workflows from "../../../workflows/Workflows.ts";
import { fitList, LIST_ANSWER_MAX_CHARACTERS } from "../../listAnswer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { WORKFLOW_READ_ACTIONS, WorkflowToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(invalid(`This action needs \`${name}\`.`))
    : Effect.succeed(value);
const refused = (error: Workflows.WorkflowError) => invalid(error.message);
const isRead = (action: string): action is (typeof WORKFLOW_READ_ACTIONS)[number] =>
  (WORKFLOW_READ_ACTIONS as ReadonlyArray<string>).includes(action);

const RUNS_PER_READ = 500;
const RUN_ROW_ROOM =
  LIST_ANSWER_MAX_CHARACTERS -
  JSON.stringify({ runs: [], leftOut: 2 * RUNS_PER_READ, more: false }).length;

function shortenRun(run: WorkflowRun): WorkflowRun {
  const short = {
    ...run,
    result: null,
    detail: run.detail?.slice(0, 500) ?? null,
    title: run.title.slice(0, 500),
  };
  if (JSON.stringify(short).length <= RUN_ROW_ROOM) return short;

  // A workflow can declare arbitrarily large tags and subjects, which read returns whole.
  const { tags: _tags, subject: _subject, progress: _progress, ...rest } = short;
  if (JSON.stringify(rest).length <= RUN_ROW_ROOM) return rest;
  return {
    ...rest,
    workflow: rest.workflow.slice(0, 200),
    parentStep: rest.parentStep?.slice(0, 200) ?? null,
  };
}

const listRuns = Effect.fn("WorkflowToolkit.listRuns")(function* (
  workflows: Workflows.Workflows["Service"],
  {
    status,
    before,
    tag,
    subject,
    limit,
  }: Tool.Parameters<typeof WorkflowToolkit.tools.t3_workflow>,
) {
  const filter = {
    ...(tag === undefined ? {} : { tag }),
    ...(subject === undefined ? {} : { subject }),
    limit: RUNS_PER_READ + 1,
  };
  const read = (status: WorkflowRunStatus | undefined, before: string | undefined) =>
    workflows
      .list({
        ...filter,
        ...(status === undefined ? {} : { status }),
        ...(before === undefined ? {} : { before }),
      })
      .pipe(Effect.mapError(refused));
  const page = (rows: ReadonlyArray<WorkflowRun>, moreBeyond: boolean) =>
    fitList({
      rows,
      maxRows: limit,
      moreBeyond,
      render: (runs, leftOut, more) => ({
        runs,
        ...(leftOut === undefined ? {} : { leftOut }),
        more,
      }),
      shorten: shortenRun,
    });

  if (status !== undefined) {
    const runs = yield* read(status, before);
    return page(runs.slice(0, RUNS_PER_READ), runs.length > RUNS_PER_READ);
  }

  const inPaused =
    before === undefined ||
    (yield* workflows.get(before).pipe(Effect.mapError(refused))).run.status === "paused";
  const paused = inPaused ? yield* read("paused", before) : [];
  if (paused.length > RUNS_PER_READ) return page(paused.slice(0, RUNS_PER_READ), true);

  const pausedIds = new Set(paused.map((run) => run.runId));
  let boundary = inPaused ? undefined : before;
  while (true) {
    const runs = yield* read(undefined, boundary);
    const others = runs
      .slice(0, RUNS_PER_READ)
      .filter((run) => run.status !== "paused" && !pausedIds.has(run.runId));
    const more = runs.length > RUNS_PER_READ;
    if (others.length > 0 || !more) return page([...paused, ...others], more);

    // A full window of paused runs gives the caller no ordinary run to use as a cursor.
    boundary = runs[RUNS_PER_READ - 1]!.runId;
  }
});

export const layer = McpToolAccess.toLayer(WorkflowToolkit, {
  t3_workflow: McpToolAccess.either(
    (input) => isRead(input.action),
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        if (input.action === "questions") {
          const questions = yield* workflows.questions.pipe(Effect.mapError(refused));
          return {
            questions:
              input.kind === undefined
                ? questions
                : questions.filter((question) => question.kind === input.kind),
          };
        }
        if (input.action === "store") {
          return {
            entries: yield* workflows.stored(input.key ?? "").pipe(Effect.mapError(refused)),
          };
        }
        if (input.action === "list") return yield* listRuns(workflows, input);
        const runId = yield* required(input.runId, "runId");
        return yield* workflows.get(runId).pipe(Effect.mapError(refused));
      }),
    ),
    McpToolAccess.writesOwnerWork("start or change workflow runs, or read hook paths", (input) =>
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // A hook's path holds its secret, and posting to it starts a run.
        if (input.action === "hooks") {
          return { hooks: yield* workflows.hooks.pipe(Effect.mapError(refused)) };
        }
        if (input.action === "start") {
          const name = yield* required(input.workflow, "workflow");
          const idempotencyKey = yield* required(input.idempotencyKey, "idempotencyKey");
          const { runId } = yield* workflows
            .start(name, input.input === undefined ? {} : input.input, { idempotencyKey })
            .pipe(Effect.mapError(refused));
          return yield* workflows.get(runId).pipe(Effect.mapError(refused));
        }
        if (input.action === "signal") {
          const value = yield* required(input.value, "value");
          const byRun = input.runId !== undefined || input.wait !== undefined;
          const byChannel = input.workflow !== undefined || input.channel !== undefined;
          if (byRun && byChannel) {
            return yield* invalid(
              "Address a signal with `runId` and `wait`, or with `workflow` and `channel`, not both.",
            );
          }
          const address =
            input.runId !== undefined && input.wait !== undefined
              ? { runId: input.runId, wait: input.wait }
              : input.workflow !== undefined && input.channel !== undefined
                ? { workflow: input.workflow, channel: input.channel }
                : undefined;
          if (address === undefined) {
            return yield* invalid(
              "Address a signal with `runId` and `wait`, or `workflow` and `channel`.",
            );
          }
          const random = yield* SecureRandom.SecureRandom;
          const id = input.signalId ?? (yield* random.uuidV4());
          // The server refuses a thread's call to this tool, so the caller is a client. An agent
          // answers through the CLI, a client it names after its thread.
          const answeredBy = (yield* McpInvocationContext.McpInvocationContext).client?.label;
          const delivery = yield* workflows
            .signal(address, value, { id, ...(answeredBy === undefined ? {} : { answeredBy }) })
            .pipe(Effect.mapError(refused));
          // Older CLIs read only `delivered` and `buffered`.
          return delivery === "already_delivered"
            ? { delivery: "delivered", alreadyDelivered: true }
            : { delivery };
        }
        if (input.action === "withdraw") {
          const runId = yield* required(input.runId, "runId");
          const wait = yield* required(input.wait, "wait");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const by =
            scope.thread !== undefined
              ? `thread ${scope.thread.threadId}`
              : (scope.client?.label ?? "a person");
          const withdrawal = yield* workflows
            .withdraw(runId, wait, { by, reason: input.reason })
            .pipe(Effect.mapError(refused));
          return { withdrawal, ...(yield* workflows.get(runId).pipe(Effect.mapError(refused))) };
        }
        if (input.action === "store_set" || input.action === "store_delete") {
          const key = yield* required(input.key, "key");
          const value =
            input.action === "store_set" ? yield* required(input.value, "value") : undefined;
          yield* (
            value === undefined ? workflows.storeDelete(key) : workflows.storeSet(key, value)
          ).pipe(Effect.mapError(refused));
          return { entries: yield* workflows.stored(key).pipe(Effect.mapError(refused)) };
        }
        const runId = yield* required(input.runId, "runId");
        yield* (
          input.action === "resume"
            ? workflows.resume(runId)
            : workflows.cancel(runId, input.reason)
        ).pipe(Effect.mapError(refused));
        return yield* workflows.get(runId).pipe(Effect.mapError(refused));
      }),
    ),
  ),
});
