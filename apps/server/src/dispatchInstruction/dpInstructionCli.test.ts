import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as DispatchInstructions from "./DispatchInstructions.ts";
import { dispatchInstructionIds, instructionMessage } from "./dpInstructionCli.ts";

const output = (stdout: string, code = 0, stderr = ""): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr,
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const reply = (type: string, fields: Record<string, unknown>) =>
  output(JSON.stringify({ v: 1, type, ...fields }));

const refusal = (
  exit: number,
  code: string,
  reason: string,
  msg = "dp rejected this instruction.",
) =>
  output(
    JSON.stringify({ v: 1, type: "instruction-error", ok: false, code, reason, msg }),
    exit,
    "dp: " + msg + "\nERROR_CODE=" + code + "\n",
  );

const previewInput = {
  slug: "notes-ux",
  threadId: ThreadId.make("Thread:driver.1_alpha-9"),
  kind: "note",
  text: "  Wait for José's review.\n--operator=someone-else\n",
} as const;
const giveInput = {
  ...previewInput,
  requestId: "rq-9",
  confirm: "instruction give notes-ux  thread=Thread:driver.1_alpha-9 digest=sha256:4ca0",
};
const previewArgs = [
  "instruction",
  "preview",
  "notes-ux",
  "--thread=Thread:driver.1_alpha-9",
  "--kind=note",
  "--text-file=-",
  "--account=server.login",
  "--json",
];
const giveArgs = [
  "instruction",
  "give",
  "notes-ux",
  "--thread=Thread:driver.1_alpha-9",
  "--kind=note",
  "--text-file=-",
  "--account=server.login",
  "--request-id=rq-9",
  "--operator=rucode",
  "--confirm=instruction give notes-ux  thread=Thread:driver.1_alpha-9 digest=sha256:4ca0",
  "--json",
];
const listArgs = ["instruction", "list", "notes-ux", "--json"];
const addressedListArgs = [
  "instruction",
  "list",
  "notes-ux",
  "--thread=Thread:driver.1_alpha-9",
  "--json",
];
const instructionRow = {
  v: 1,
  type: "instruction",
  id: "ins-fedcba987654",
  run: "notes-ux",
  thread: "Thread:driver.1_alpha-9",
  kind: "note",
  text: "  Wait for José's review.\n--operator=someone-else\n",
  digest: "sha256:4ca0",
  account: "server.login",
  machine: "host-42",
  request_id: "rq-9",
  operator: "rucode",
  actor: "operator",
  confirm: "instruction give notes-ux  thread=Thread:driver.1_alpha-9 digest=sha256:4ca0",
  pair: "none",
  given_at: "2026-12-12T21:00:00Z",
};
const instruction = {
  id: "ins-fedcba987654",
  run: "notes-ux",
  threadId: "Thread:driver.1_alpha-9",
  kind: "note",
  text: "  Wait for José's review.\n--operator=someone-else\n",
  digest: "sha256:4ca0",
  account: "server.login",
  machine: "host-42",
  requestId: "rq-9",
  operator: "rucode",
  confirm: "instruction give notes-ux  thread=Thread:driver.1_alpha-9 digest=sha256:4ca0",
  givenAt: "2026-12-12T21:00:00Z",
};
const ackRow = {
  v: 1,
  type: "instruction-ack",
  id: "ins-fedcba987654",
  run: "notes-ux",
  outcome: "accepted",
  note: "Waiting now.",
  thread: "Thread:driver.1_alpha-9",
  session: "driver-session",
  actor: "driver",
  account: "driver.login",
  acked_at: "2026-12-12T21:02:00Z",
};
const ack = {
  id: "ins-fedcba987654",
  outcome: "accepted",
  note: "Waiting now.",
  threadId: "Thread:driver.1_alpha-9",
  session: "driver-session",
  account: "driver.login",
  ackedAt: "2026-12-12T21:02:00Z",
};
const dpPreview = {
  confirm: "instruction give notes-ux  thread=Thread:driver.1_alpha-9 digest=sha256:4ca0",
  digest: "sha256:4ca0",
  account: "server.login",
  pair: "none",
};

type ExpectedCall = {
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string;
  readonly result:
    | ProcessRunner.ProcessRunOutput
    | Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>;
};

const setup = Effect.fnUntraced(function* (
  expected: ReadonlyArray<ExpectedCall>,
  username: string | null = "server.login",
  installed = true,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "dispatch-instructions-" });
  const win32 = (yield* HostProcess.Platform) === "win32";
  const dp = path.join(home, win32 ? "dp.exe" : "dp");
  if (installed) {
    yield* fs.writeFileString(dp, "");
    if (!win32) yield* fs.chmod(dp, 0o755);
  }

  const environment = {
    PATH: home,
    CLAUDECODE: "1",
    FP_AGENT_ID: "agent-1",
    T3CODE_THREAD_ID: "thread:server-parent",
    DISPATCH_INITIATIVES_ROOT: "/initiatives",
  };
  const calls: ProcessRunner.ProcessRunInput[] = [];
  const runner: ProcessRunner.ProcessRunner["Service"] = {
    run: (input) =>
      Effect.suspend(() => {
        const step = expected[calls.length];
        calls.push(input);
        if (step === undefined) return Effect.die("Unexpected dp call");
        expect(input.command).toBe(dp);
        expect(input.cwd).toBe(home);
        expect(input.args).toEqual(step.args);
        expect(input.stdin).toBe(step.stdin);
        expect(input.inheritEnv).toBe(false);
        expect(input.env).toStrictEqual({ PATH: home, DISPATCH_INITIATIVES_ROOT: "/initiatives" });
        return Effect.isEffect(step.result) ? step.result : Effect.succeed(step.result);
      }),
  };
  const layer = DispatchInstructions.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ProcessRunner.ProcessRunner, runner),
        Layer.succeed(
          ThreadManagement.ThreadManagementService,
          {} as unknown as ThreadManagement.ThreadManagementService["Service"],
        ),
        Layer.succeed(HostProcess.HomeDirectory, home),
        Layer.succeed(HostProcess.Environment, environment),
        Layer.succeed(HostProcess.Username, username),
      ),
    ),
  );
  const actions = yield* DispatchInstructions.DispatchInstructions.pipe(Effect.provide(layer));
  return {
    actions,
    expectComplete: () => {
      expect(calls).toHaveLength(expected.length);
      expect(environment).toStrictEqual({
        PATH: home,
        CLAUDECODE: "1",
        FP_AGENT_ID: "agent-1",
        T3CODE_THREAD_ID: "thread:server-parent",
        DISPATCH_INITIATIVES_ROOT: "/initiatives",
      });
    },
  };
});

const giveCall = (result: ExpectedCall["result"]) => ({
  args: giveArgs,
  stdin: giveInput.text,
  result,
});

const giveReply = (duplicate: boolean) =>
  reply("instruction-give", { ok: true, duplicate, instruction: instructionRow });

it.layer(NodeServices.layer)("DispatchInstructions dp calls", (it) => {
  it.effect("previews the exact text under the server's login and returns dp's confirmation", () =>
    Effect.gen(function* () {
      const { actions, expectComplete } = yield* setup([
        {
          args: previewArgs,
          stdin: previewInput.text,
          result: reply("instruction-preview", { ok: true, ...dpPreview }),
        },
      ]);
      expect(yield* actions.preview(previewInput)).toStrictEqual({
        confirm: dpPreview.confirm,
        digest: dpPreview.digest,
        account: dpPreview.account,
      });
      expectComplete();
    }),
  );

  it.effect("gives the exact confirmed instruction and returns a newly recorded row", () =>
    Effect.gen(function* () {
      const { actions, expectComplete } = yield* setup([giveCall(giveReply(false))]);
      expect(yield* actions.record(giveInput)).toEqual({ instruction, duplicate: false });
      expectComplete();
    }),
  );

  it.effect("returns the original instruction when the same request is retried", () =>
    Effect.gen(function* () {
      const { actions, expectComplete } = yield* setup([
        giveCall(giveReply(false)),
        giveCall(giveReply(true)),
      ]);
      expect(yield* actions.record(giveInput)).toEqual({ instruction, duplicate: false });
      expect(yield* actions.record(giveInput)).toEqual({ instruction, duplicate: true });
      expectComplete();
    }),
  );

  it.effect("returns dp's duplicate and original when concurrent replies arrive out of order", () =>
    Effect.gen(function* () {
      const firstStarted = yield* Deferred.make<void>();
      const firstReply = yield* Deferred.make<ProcessRunner.ProcessRunOutput>();
      const { actions, expectComplete } = yield* setup([
        giveCall(
          Deferred.succeed(firstStarted, undefined).pipe(
            Effect.andThen(Deferred.await(firstReply)),
          ),
        ),
        giveCall(giveReply(true)),
      ]);
      const first = yield* Effect.forkChild(actions.record(giveInput));
      yield* Deferred.await(firstStarted);
      expect(yield* actions.record(giveInput)).toEqual({ instruction, duplicate: true });
      yield* Deferred.succeed(firstReply, giveReply(false));
      expect(yield* Fiber.join(first)).toEqual({ instruction, duplicate: false });
      expectComplete();
    }),
  );

  it.effect("lists all entries in dp order and maps both an acknowledgement and a null ack", () =>
    Effect.gen(function* () {
      const { actions, expectComplete } = yield* setup(
        [
          {
            args: listArgs,
            result: reply("instruction-list", {
              instructions: [
                {
                  instruction: instructionRow,
                  state: "accepted",
                  ack: ackRow,
                  verified: true,
                  problem: "",
                },
                {
                  instruction: {
                    ...instructionRow,
                    id: "ins-0123456789ab",
                    thread: "thread:other",
                    given_at: "2026-12-12T21:01:00Z",
                  },
                  state: "pending",
                  ack: null,
                  verified: false,
                  problem: "unverified",
                },
              ],
            }),
          },
        ],
        null,
      );
      expect(yield* actions.list("notes-ux", null)).toEqual([
        { instruction, state: "accepted", ack, verified: true, problem: "" },
        {
          instruction: {
            ...instruction,
            id: "ins-0123456789ab",
            threadId: "thread:other",
            givenAt: "2026-12-12T21:01:00Z",
          },
          state: "pending",
          ack: null,
          verified: false,
          problem: "unverified",
        },
      ]);
      expectComplete();
    }),
  );

  it.effect("lists an empty result for one addressed thread", () =>
    Effect.gen(function* () {
      const { actions, expectComplete } = yield* setup([
        { args: addressedListArgs, result: reply("instruction-list", { instructions: [] }) },
      ]);
      expect(yield* actions.list("notes-ux", previewInput.threadId)).toEqual([]);
      expectComplete();
    }),
  );

  it.effect.each(["preview", "record"] as const)(
    "refuses %s before running dp when the server has no login",
    (method) =>
      Effect.gen(function* () {
        const { actions, expectComplete } = yield* setup([], null, false);
        const error =
          method === "preview"
            ? yield* Effect.flip(actions.preview(giveInput))
            : yield* Effect.flip(actions.record(giveInput));
        expect(error).toMatchObject({
          _tag: "DispatchInstructionRpcError",
          reason: "failed",
          dpCode: "",
          dpReason: "",
          message: "Could not determine this machine's login.",
        });
        expectComplete();
      }),
  );

  it.effect.each([
    [1, "arg_error", "invalid_kind", "failed"],
    [2, "instruction_not_found", "instruction_not_found", "not-found"],
    [4, "actor_unbound", "actor_unbound", "operator-unbound"],
    [29, "instruction_refused", "account_mismatch", "refused"],
    [29, "instruction_refused", "thread_not_driver", "refused"],
    [29, "instruction_refused", "request_id_reused", "refused"],
  ] as const)(
    "maps dp exit %s (%s / %s) to %s without retrying",
    ([exit, code, dpReason, reason]) =>
      Effect.gen(function* () {
        const { actions, expectComplete } = yield* setup([giveCall(refusal(exit, code, dpReason))]);
        expect(yield* Effect.flip(actions.record(giveInput))).toMatchObject({
          _tag: "DispatchInstructionRpcError",
          reason,
          dpCode: code,
          dpReason,
          message: "dp rejected this instruction.",
        });
        expectComplete();
      }),
  );

  it.effect("passes a stale confirmation unchanged and preserves dp's exit 7 refusal", () =>
    Effect.gen(function* () {
      const args = [...giveArgs.slice(0, -2), "--confirm=  stale confirmation  ", "--json"];
      const { actions, expectComplete } = yield* setup([
        {
          args,
          stdin: giveInput.text,
          result: refusal(7, "operator_unconfirmed", "confirm_mismatch"),
        },
      ]);
      expect(
        yield* Effect.flip(actions.record({ ...giveInput, confirm: "  stale confirmation  " })),
      ).toMatchObject({
        _tag: "DispatchInstructionRpcError",
        reason: "refused",
        dpCode: "operator_unconfirmed",
        dpReason: "confirm_mismatch",
        message: "dp rejected this instruction.",
      });
      expectComplete();
    }),
  );

  it.effect("passes empty note text to dp and preserves its text_required refusal", () =>
    Effect.gen(function* () {
      const { actions, expectComplete } = yield* setup([
        { args: giveArgs, stdin: "", result: refusal(29, "instruction_refused", "text_required") },
      ]);
      expect(yield* Effect.flip(actions.record({ ...giveInput, text: "" }))).toMatchObject({
        _tag: "DispatchInstructionRpcError",
        reason: "refused",
        dpCode: "instruction_refused",
        dpReason: "text_required",
        message: "dp rejected this instruction.",
      });
      expectComplete();
    }),
  );

  it.effect("retries a lock once with the same text and confirmation", () =>
    Effect.gen(function* () {
      const firstAttempted = yield* Deferred.make<void>();
      const { actions, expectComplete } = yield* setup([
        giveCall(
          Deferred.succeed(firstAttempted, undefined).pipe(
            Effect.as(refusal(5, "locked", "ledger_busy")),
          ),
        ),
        giveCall(giveReply(false)),
      ]);
      const give = yield* Effect.forkChild(actions.record(giveInput));
      yield* Deferred.await(firstAttempted);
      yield* TestClock.adjust("250 millis");
      expect(yield* Fiber.join(give)).toEqual({ instruction, duplicate: false });
      expectComplete();
    }),
  );

  it.effect("returns the second locked error after two total give attempts", () =>
    Effect.gen(function* () {
      const firstAttempted = yield* Deferred.make<void>();
      const { actions, expectComplete } = yield* setup([
        giveCall(
          Deferred.succeed(firstAttempted, undefined).pipe(
            Effect.as(refusal(5, "locked", "ledger_busy")),
          ),
        ),
        giveCall(refusal(5, "locked", "ledger_still_busy", "The ledger is still locked.")),
      ]);
      const give = yield* Effect.forkChild(Effect.flip(actions.record(giveInput)));
      yield* Deferred.await(firstAttempted);
      yield* TestClock.adjust("250 millis");
      expect(yield* Fiber.join(give)).toMatchObject({
        _tag: "DispatchInstructionRpcError",
        reason: "locked",
        dpCode: "locked",
        dpReason: "ledger_still_busy",
        message: "The ledger is still locked.",
      });
      expectComplete();
    }),
  );

  it.effect("marks an older dp incompatible from its stderr error code", () =>
    Effect.gen(function* () {
      const stderr = 'dp: unknown command "instruction"\nERROR_CODE=unknown_command\n';
      const { actions, expectComplete } = yield* setup([
        { args: listArgs, result: output("", 1, stderr) },
      ]);
      expect(yield* Effect.flip(actions.list("notes-ux", null))).toMatchObject({
        _tag: "DispatchInstructionRpcError",
        reason: "dp-incompatible",
        dpCode: "unknown_command",
        dpReason: "",
        message: 'unknown command "instruction"',
      });
      expectComplete();
    }),
  );

  it.effect("marks dp incompatible from an instruction-error envelope alone", () =>
    Effect.gen(function* () {
      const { actions, expectComplete } = yield* setup([
        {
          args: previewArgs,
          stdin: previewInput.text,
          result: output(
            JSON.stringify({
              v: 1,
              type: "instruction-error",
              ok: false,
              code: "unknown_command",
              reason: "unsupported_noun",
              msg: "Instruction commands are unavailable.",
            }),
            1,
          ),
        },
      ]);
      expect(yield* Effect.flip(actions.preview(previewInput))).toMatchObject({
        _tag: "DispatchInstructionRpcError",
        reason: "dp-incompatible",
        dpCode: "unknown_command",
        dpReason: "unsupported_noun",
        message: "Instruction commands are unavailable.",
      });
      expectComplete();
    }),
  );

  it.effect.each([
    ["names a pair", { pair: "native" }],
    ["sends an empty pair", { pair: "" }],
    ["sends no pair", {}],
  ] as const)("reads replies when dp %s", ([, pair]) =>
    Effect.gen(function* () {
      const { pair: _, ...row } = instructionRow;
      const { pair: __, ...preview } = dpPreview;
      const { actions, expectComplete } = yield* setup([
        {
          args: previewArgs,
          stdin: previewInput.text,
          result: reply("instruction-preview", { ok: true, ...preview, ...pair }),
        },
        giveCall(
          reply("instruction-give", {
            ok: true,
            duplicate: false,
            instruction: { ...row, ...pair },
          }),
        ),
      ]);
      expect(yield* actions.preview(previewInput)).toStrictEqual(preview);
      expect(yield* actions.record(giveInput)).toStrictEqual({ instruction, duplicate: false });
      expectComplete();
    }),
  );

  it.effect("reports a missing dp before attempting to spawn it", () =>
    Effect.gen(function* () {
      const { actions, expectComplete } = yield* setup([], "server.login", false);
      expect(yield* Effect.flip(actions.record(giveInput))).toMatchObject({
        _tag: "DispatchInstructionRpcError",
        reason: "dp-missing",
        dpCode: "",
        dpReason: "",
        message: "Could not find dp.",
      });
      expectComplete();
    }),
  );

  it.effect.each([
    [{ v: 2 }, "dp printed instruction-preview v2; expected instruction-preview v1."],
    [{ type: "pair-state" }, "dp printed pair-state v1; expected instruction-preview v1."],
    [{ ok: false }, "dp printed a instruction-preview this server cannot read."],
  ] as const)("fails on a malformed preview reply %j", ([override, message]) =>
    Effect.gen(function* () {
      const { actions, expectComplete } = yield* setup([
        {
          args: previewArgs,
          stdin: previewInput.text,
          result: reply("instruction-preview", { ok: true, ...dpPreview, ...override }),
        },
      ]);
      expect(yield* Effect.flip(actions.preview(previewInput))).toMatchObject({
        _tag: "DispatchInstructionRpcError",
        reason: "failed",
        dpCode: "",
        dpReason: "",
        message,
      });
      expectComplete();
    }),
  );

  it.effect("fails if give returns an instruction without its request id", () =>
    Effect.gen(function* () {
      const { actions, expectComplete } = yield* setup([
        giveCall(
          reply("instruction-give", {
            ok: true,
            duplicate: false,
            instruction: { ...instructionRow, request_id: undefined },
          }),
        ),
      ]);
      expect(yield* Effect.flip(actions.record(giveInput))).toMatchObject({
        _tag: "DispatchInstructionRpcError",
        reason: "failed",
        dpCode: "",
        dpReason: "",
        message: "dp printed a instruction-give this server cannot read.",
      });
      expectComplete();
    }),
  );

  it.effect("fails if list returns a malformed acknowledgement", () =>
    Effect.gen(function* () {
      const { actions, expectComplete } = yield* setup([
        {
          args: listArgs,
          result: reply("instruction-list", {
            instructions: [
              {
                instruction: instructionRow,
                state: "accepted",
                ack: { ...ackRow, outcome: "pending" },
                verified: true,
                problem: "",
              },
            ],
          }),
        },
      ]);
      expect(yield* Effect.flip(actions.list("notes-ux", null))).toMatchObject({
        _tag: "DispatchInstructionRpcError",
        reason: "failed",
        dpCode: "",
        dpReason: "",
        message: "dp printed a instruction-list this server cannot read.",
      });
      expectComplete();
    }),
  );

  it("matches dp's three-line driver message byte for byte", () => {
    expect(instructionMessage("notes-ux", "ins-fedcba987654", "hold")).toBe(
      "Operator instruction ins-fedcba987654 for run notes-ux: hold.\n" +
        "Check it before acting: dp instruction check notes-ux ins-fedcba987654\n" +
        "Then record your answer: dp instruction ack notes-ux ins-fedcba987654 --outcome=accepted|declined [--note=<text>]",
    );
  });

  it("keys both delivery ids by the instruction id", () => {
    expect(dispatchInstructionIds("ins-fedcba987654")).toEqual({
      commandId: "command:dp-instruction:ins-fedcba987654",
      messageId: "message:dp-instruction:ins-fedcba987654",
    });
  });
});
