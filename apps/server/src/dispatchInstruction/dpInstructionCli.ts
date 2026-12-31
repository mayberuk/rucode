import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DispatchInstructionAck,
  type DispatchInstruction,
  DispatchInstructionEntry,
  type DispatchInstructionErrorReason,
  DispatchInstructionKind,
  DispatchInstructionPreview,
  DispatchInstructionRpcError,
} from "@t3tools/contracts/dispatchInstruction";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { decodeVersionedDpJson, dpErrorCode, locateDp } from "../pluginCards/runs/dpCommand.ts";
import * as ProcessRunner from "../processRunner.ts";

const OPERATOR = "rucode";

export function dispatchInstructionIds(id: string) {
  return {
    commandId: CommandId.make(`command:dp-instruction:${id}`),
    messageId: MessageId.make(`message:dp-instruction:${id}`),
  };
}

export function instructionMessage(
  slug: string,
  id: string,
  kind: DispatchInstructionKind,
): string {
  return [
    `Operator instruction ${id} for run ${slug}: ${kind}.`,
    `Check it before acting: dp instruction check ${slug} ${id}`,
    `Then record your answer: dp instruction ack ${slug} ${id} --outcome=accepted|declined [--note=<text>]`,
  ].join("\n");
}

const DpInstructionErrorEnvelope = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("instruction-error"),
  ok: Schema.Literal(false),
  code: Schema.String,
  reason: Schema.String,
  msg: Schema.String,
});

const DpInstructionRow = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.String,
  id: Schema.String,
  run: Schema.String,
  thread: ThreadId,
  kind: DispatchInstructionKind,
  text: Schema.String,
  digest: Schema.String,
  account: Schema.String,
  machine: Schema.String,
  request_id: Schema.String,
  operator: Schema.String,
  actor: Schema.String,
  confirm: Schema.String,
  given_at: Schema.String,
});

const DpInstructionAckRow = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.String,
  id: Schema.String,
  run: Schema.String,
  outcome: DispatchInstructionAck.fields.outcome,
  note: Schema.String,
  thread: ThreadId,
  session: Schema.String,
  actor: Schema.String,
  account: Schema.String,
  acked_at: Schema.String,
});

export const DpInstructionPreview = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("instruction-preview"),
  ok: Schema.Literal(true),
  ...DispatchInstructionPreview.fields,
});

export const DpInstructionGive = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("instruction-give"),
  ok: Schema.Literal(true),
  duplicate: Schema.Boolean,
  instruction: DpInstructionRow,
});

export const DpInstructionList = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("instruction-list"),
  instructions: Schema.Array(
    Schema.Struct({
      instruction: DpInstructionRow,
      state: DispatchInstructionEntry.fields.state,
      ack: Schema.NullOr(DpInstructionAckRow),
      verified: Schema.Boolean,
      problem: Schema.String,
    }),
  ),
});

export function toDispatchInstruction(row: typeof DpInstructionRow.Type): DispatchInstruction {
  return {
    id: row.id,
    run: row.run,
    threadId: row.thread,
    kind: row.kind,
    text: row.text,
    digest: row.digest,
    account: row.account,
    machine: row.machine,
    requestId: row.request_id,
    operator: row.operator,
    confirm: row.confirm,
    givenAt: row.given_at,
  };
}

export function toDispatchInstructionPreview({
  confirm,
  digest,
  account,
}: typeof DpInstructionPreview.Type): DispatchInstructionPreview {
  return { confirm, digest, account };
}

function toDispatchInstructionAck(row: typeof DpInstructionAckRow.Type): DispatchInstructionAck {
  return {
    id: row.id,
    outcome: row.outcome,
    note: row.note,
    threadId: row.thread,
    session: row.session,
    account: row.account,
    ackedAt: row.acked_at,
  };
}

export function toDispatchInstructionEntry(
  entry: (typeof DpInstructionList.Type.instructions)[number],
): DispatchInstructionEntry {
  return {
    instruction: toDispatchInstruction(entry.instruction),
    state: entry.state,
    ack: entry.ack === null ? null : toDispatchInstructionAck(entry.ack),
    verified: entry.verified,
    problem: entry.problem,
  };
}

export function operatorArgs(confirm: string): ReadonlyArray<string> {
  return [`--operator=${OPERATOR}`, `--confirm=${confirm}`];
}

const reasonsByExitCode: Readonly<Partial<Record<number, DispatchInstructionErrorReason>>> = {
  2: "not-found",
  4: "operator-unbound",
  5: "locked",
  7: "refused",
  24: "refused",
  25: "deferred",
  26: "degraded",
  27: "incomplete",
  29: "refused",
};

function dispatchInstructionErrorFromExit(
  exitCode: number | null,
  stdout: string,
  stderr: string,
): DispatchInstructionRpcError {
  const decoded = decodeVersionedDpJson(stdout, "instruction-error", DpInstructionErrorEnvelope);
  const dpCode = decoded.kind === "ok" ? decoded.value.code : (dpErrorCode(stderr) ?? "");
  const reason =
    dpCode === "unknown_command"
      ? "dp-incompatible"
      : ((exitCode === null ? undefined : reasonsByExitCode[exitCode]) ?? "failed");
  if (decoded.kind === "ok") {
    return new DispatchInstructionRpcError({
      reason,
      dpCode,
      dpReason: decoded.value.reason,
      message: decoded.value.msg,
    });
  }

  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("ERROR_CODE="));
  // dp prints `dp: warning:` lines before the failure's own `dp:` line.
  const detail = lines.findLast((line) => line.startsWith("dp:")) ?? lines[0];
  return new DispatchInstructionRpcError({
    reason,
    dpCode,
    dpReason: "",
    message:
      detail?.replace(/^dp:\s*/, "") ??
      (exitCode === null ? "dp did not exit." : `dp exited with code ${exitCode}.`),
  });
}

export const instructionFailure = (reason: DispatchInstructionErrorReason, message: string) =>
  new DispatchInstructionRpcError({ reason, dpCode: "", dpReason: "", message });

export const runDpInstruction = Effect.fn("DispatchInstructions.runDp")(function* <A>(input: {
  readonly args: ReadonlyArray<string>;
  readonly type: string;
  readonly schema: Schema.Decoder<A>;
  readonly stdin?: string;
}): Effect.fn.Return<
  A,
  DispatchInstructionRpcError,
  ProcessRunner.ProcessRunner | FileSystem.FileSystem | Path.Path
> {
  const dp = yield* locateDp;
  if (dp === null) return yield* instructionFailure("dp-missing", "Could not find dp.");

  const runner = yield* ProcessRunner.ProcessRunner;
  const path = yield* Path.Path;
  const env = { ...(yield* HostProcess.Environment) };
  // dp requires an operator environment even when an agent launched RuCode.
  delete env.CLAUDECODE;
  delete env.FP_AGENT_ID;
  delete env.T3CODE_THREAD_ID;
  const output = yield* runner
    .run({
      command: path.resolve(dp),
      args: input.args,
      cwd: yield* HostProcess.HomeDirectory,
      timeout: Duration.seconds(30),
      env,
      inheritEnv: false,
      stdin: input.stdin,
    })
    .pipe(Effect.result);
  if (Result.isFailure(output)) {
    const error = output.failure;
    return yield* instructionFailure(
      error._tag === "ProcessSpawnError" ? "dp-missing" : "failed",
      error.message,
    );
  }

  const { code, stdout, stderr } = output.success;
  if (code !== 0) return yield* dispatchInstructionErrorFromExit(code, stdout, stderr);

  const decoded = decodeVersionedDpJson(stdout, input.type, input.schema);
  if (decoded.kind === "ok") return decoded.value;
  return yield* instructionFailure(
    "failed",
    decoded.kind === "missing" ? "Could not find dp." : decoded.detail,
  );
});
