import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DispatchInstructionList } from "@t3tools/contracts/dispatchInstruction";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import { layerRuntimeCoreDependenciesBase } from "../server.ts";
import * as DispatchInstructions from "./DispatchInstructions.ts";

const SLUG = "notes-ux";
const DRIVER = ThreadId.make("thread:driver-notes-ux");
const OTHER = ThreadId.make("mcp:launch:feedface");
const GIVEN_AT = "2026-12-12T21:00:00Z";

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

const refusal = (exit: number, code: string, reason: string, msg: string) =>
  output(
    JSON.stringify({ v: 1, type: "instruction-error", ok: false, code, reason, msg }),
    exit,
    `dp: ${msg}\nERROR_CODE=${code}\n`,
  );

const instructionRow = (id: string, thread: ThreadId, kind: "stop" | "note" = "stop") => ({
  v: 1,
  type: "instruction",
  id,
  run: SLUG,
  thread,
  kind,
  text: kind === "note" ? "Wait for the review." : "",
  digest: "sha256:4ca0",
  account: "server.login",
  machine: "host-42",
  request_id: `rq-${id}`,
  operator: "rucode",
  actor: "operator",
  confirm: `instruction give ${SLUG} ${id}`,
  pair: "none",
  given_at: GIVEN_AT,
});

const wireInstruction = (id: string, thread: ThreadId, kind: "stop" | "note" = "stop") => ({
  id,
  run: SLUG,
  threadId: thread,
  kind,
  text: kind === "note" ? "Wait for the review." : "",
  digest: "sha256:4ca0",
  account: "server.login",
  machine: "host-42",
  requestId: `rq-${id}`,
  operator: "rucode",
  confirm: `instruction give ${SLUG} ${id}`,
  givenAt: GIVEN_AT,
});

const listRow = (id: string, thread: ThreadId) => ({
  instruction: instructionRow(id, thread),
  state: "pending",
  ack: null,
  verified: true,
  problem: "",
});

const wireEntry = (id: string, thread: ThreadId) => ({
  instruction: wireInstruction(id, thread),
  state: "pending",
  ack: null,
  verified: true,
  problem: "",
});

const INS_A = "ins-0123456789ab";
const INS_B = "ins-fedcba987654";
const INS_C = "ins-00aa11bb22cc";

type Delivery = "started" | "queued" | "steered" | "restarted" | "failed";

interface Script {
  rows: ReadonlyArray<ReturnType<typeof listRow>>;
  listFails: boolean;
  give: ProcessRunner.ProcessRunOutput;
  delivery: { delivery: Delivery; message: string | null };
}

const setup = Effect.fnUntraced(function* (
  options: { readonly instructionsDirExists?: boolean; readonly dpInstalled?: boolean } = {},
) {
  const realFs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* realFs.makeTempDirectoryScoped({ prefix: "dispatch-instruction-rpc-" });
  const root = path.join(home, "initiatives");
  const instructionsDir = path.join(root, ".instructions");
  yield* realFs.makeDirectory(options.instructionsDirExists === false ? root : instructionsDir, {
    recursive: true,
  });
  if (options.dpInstalled !== false) {
    const command = path.join(home, "dp");
    yield* realFs.writeFileString(command, "");
    yield* realFs.chmod(command, 0o755);
  }

  const script: Script = {
    rows: [listRow(INS_A, DRIVER)],
    listFails: false,
    give: reply("instruction-give", {
      ok: true,
      duplicate: false,
      instruction: instructionRow(INS_A, DRIVER),
    }),
    delivery: { delivery: "steered", message: null },
  };
  const events: Array<string> = [];
  const runs: Array<{ readonly args: ReadonlyArray<string>; readonly stdin: string | undefined }> =
    [];
  const delivered: Array<ThreadManagement.ThreadManagementSendInput> = [];
  let listCalls = 0;
  let awaitedReads = 0;
  const listed = yield* Queue.unbounded<number>();

  const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) =>
    Effect.suspend(() => {
      runs.push({ args: input.args, stdin: input.stdin });
      const [noun, verb] = input.args;
      if (noun !== "instruction") return Effect.die(`Unexpected dp call: ${input.args.join(" ")}`);
      if (verb === "list") {
        listCalls += 1;
        Queue.offerUnsafe(listed, listCalls);
        if (script.listFails) {
          return Effect.succeed(refusal(1, "arg_error", "unreadable", "Could not read."));
        }
        const flag = input.args.find((arg) => arg.startsWith("--thread="));
        const rows =
          flag === undefined
            ? script.rows
            : script.rows.filter(
                (row) => row.instruction.thread === flag.slice("--thread=".length),
              );
        return Effect.succeed(reply("instruction-list", { instructions: rows }));
      }
      events.push(`dp ${verb}`);
      if (verb === "give") return Effect.succeed(script.give);
      return Effect.succeed(
        reply("instruction-preview", {
          ok: true,
          confirm: `instruction give ${SLUG} thread=${DRIVER} digest=sha256:4ca0`,
          digest: "sha256:4ca0",
          account: "server.login",
          pair: "none",
        }),
      );
    });

  const threads = Layer.succeed(ThreadManagement.ThreadManagementService, {
    getThreadShell: (threadId) =>
      Effect.sync(() =>
        script.delivery.delivery === "failed"
          ? null
          : ({
              id: threadId,
              projectId: ProjectId.make("project-notes-ux"),
              deletedAt: null,
            } as OrchestrationV2ThreadShell),
      ),
    sendToThread: (input) =>
      Effect.sync(() => {
        events.push("deliver");
        delivered.push(input);
        return {
          delivery: script.delivery.delivery,
        } as ThreadManagement.ThreadManagementSendResult;
      }),
  } satisfies Partial<
    ThreadManagement.ThreadManagementService["Service"]
  > as unknown as ThreadManagement.ThreadManagementService["Service"]);

  const watchQueues = new Map<string, Queue.Queue<FileSystem.WatchEvent>>();
  const watches: Array<string> = [];
  const queueFor = Effect.fnUntraced(function* (dir: string) {
    const existing = watchQueues.get(dir);
    if (existing !== undefined) return existing;
    const created = yield* Queue.unbounded<FileSystem.WatchEvent>();
    watchQueues.set(dir, created);
    return created;
  });
  const fs = FileSystem.FileSystem.of({
    ...realFs,
    watch: (dir, watchOptions) =>
      Stream.fromEffect(
        Effect.sync(() => {
          watches.push(dir);
          watchOptions?.onReady?.();
        }),
      ).pipe(
        Stream.drain,
        Stream.concat(Stream.unwrap(Effect.map(queueFor(dir), Stream.fromQueue))),
      ),
  });

  const base = Layer.mergeAll(
    Layer.succeed(ProcessRunner.ProcessRunner, { run }),
    Layer.succeed(FileSystem.FileSystem, fs),
    Layer.succeed(HostProcess.HomeDirectory, home),
    Layer.succeed(HostProcess.Environment, { PATH: home, DISPATCH_INITIATIVES_ROOT: root }),
    Layer.succeed(HostProcess.Username, "server.login"),
  );
  const context = yield* Layer.build(
    DispatchInstructions.layer.pipe(Layer.provide(threads), Layer.provideMerge(base)),
  );
  const service = Context.get(context, DispatchInstructions.DispatchInstructions);
  const handlers = DispatchInstructions.rpcHandlers(Option.some(service));

  const emissions = yield* Queue.unbounded<DispatchInstructionList>();
  const subscribe = (threadId: ThreadId | null) =>
    service.lists(SLUG, threadId).pipe(
      Stream.runForEach((list) => Queue.offer(emissions, list)),
      Effect.forkScoped,
    );
  const flush = Effect.forEach(Array.from({ length: 25 }), () => Effect.yieldNow, {
    discard: true,
  });
  const signalFile = Effect.fnUntraced(function* (name = ".signal") {
    const queue = yield* queueFor(instructionsDir);
    yield* Queue.offer(queue, { _tag: "Update", path: path.join(instructionsDir, name) });
    yield* flush;
  });
  /** One dp rewrite of the signal file and the debounce window that follows it. */
  const signalAndDebounce = signalFile().pipe(
    Effect.andThen(TestClock.adjust("250 millis")),
    Effect.andThen(flush),
  );
  // dp is located through real filesystem calls, so a read finishes on the event loop rather than
  // on the fiber scheduler; waiting on the runner's own signal is what keeps the count exact.
  const reads = Effect.fnUntraced(function* (count: number) {
    while (awaitedReads < count) awaitedReads = yield* Queue.take(listed);
    yield* flush;
    return listCalls;
  });
  const emitted = Queue.clear(emissions);

  return {
    script,
    handlers,
    events,
    runs,
    delivered,
    watches,
    instructionsDir,
    signalFile,
    signalAndDebounce,
    subscribe,
    emissions,
    emitted,
    flush,
    reads,
  };
});

const give = (requestId = "rq-1") => ({
  slug: SLUG,
  threadId: DRIVER,
  kind: "stop" as const,
  text: "",
  requestId,
  confirm: `instruction give ${SLUG} thread=${DRIVER} digest=sha256:4ca0`,
});

it.layer(NodeServices.layer)("DispatchInstructions RPC handlers", (it) => {
  it.effect("previews through dp with the exact text on stdin and returns dp's confirmation", () =>
    Effect.gen(function* () {
      const { handlers, runs, delivered } = yield* setup();

      const preview = yield* handlers[WS_METHODS.dispatchInstructionPreview]({
        slug: SLUG,
        threadId: DRIVER,
        kind: "note",
        text: "Wait for the review.",
      });

      expect(preview).toEqual({
        confirm: `instruction give ${SLUG} thread=${DRIVER} digest=sha256:4ca0`,
        digest: "sha256:4ca0",
        account: "server.login",
      });
      expect(runs).toEqual([
        {
          args: [
            "instruction",
            "preview",
            SLUG,
            `--thread=${DRIVER}`,
            "--kind=note",
            "--text-file=-",
            "--account=server.login",
            "--json",
          ],
          stdin: "Wait for the review.",
        },
      ]);
      expect(delivered).toEqual([]);
    }),
  );

  // `ws.ts` looks the service up optionally, so a server composed without it still typechecks.
  it("is provided by the composed server's runtime layer", () => {
    expectTypeOf<
      Extract<
        Layer.Success<typeof layerRuntimeCoreDependenciesBase>,
        DispatchInstructions.DispatchInstructions
      >
    >().not.toBeNever();
  });

  describe("give", () => {
    it.effect("delivers dp's recorded instruction to its thread after dp recorded it", () =>
      Effect.gen(function* () {
        const { handlers, delivered, events } = yield* setup();

        const result = yield* handlers[WS_METHODS.dispatchInstructionGive](give());

        expect(result).toEqual({
          instruction: wireInstruction(INS_A, DRIVER),
          duplicate: false,
          delivery: "steered",
          deliveryMessage: null,
        });
        expect(delivered.map(({ commandId, threadId }) => ({ commandId, threadId }))).toEqual([
          { commandId: `command:dp-instruction:${INS_A}`, threadId: DRIVER },
        ]);
        expect(events).toEqual(["dp give", "deliver"]);
      }),
    );

    it.effect.each([
      ["started", null],
      ["queued", null],
      ["steered", null],
      ["restarted", null],
      ["failed", "thread_missing"],
    ] as const)(
      "returns the %s delivery outcome beside the recorded instruction",
      ([delivery, message]) =>
        Effect.gen(function* () {
          const { handlers, script } = yield* setup();
          script.delivery = { delivery, message };

          const result = yield* handlers[WS_METHODS.dispatchInstructionGive](give());

          expect(result.delivery).toBe(delivery);
          expect(result.deliveryMessage).toBe(message);
          expect(result.instruction).toEqual(wireInstruction(INS_A, DRIVER));
        }),
    );

    it.effect("a duplicate give delivers again with the same instruction id", () =>
      Effect.gen(function* () {
        const { handlers, script, delivered } = yield* setup();

        const first = yield* handlers[WS_METHODS.dispatchInstructionGive](give());
        script.give = reply("instruction-give", {
          ok: true,
          duplicate: true,
          instruction: instructionRow(INS_A, DRIVER),
        });
        const second = yield* handlers[WS_METHODS.dispatchInstructionGive](give());

        expect(first.duplicate).toBe(false);
        expect(second.duplicate).toBe(true);
        expect(second.instruction).toEqual(first.instruction);
        expect(delivered).toHaveLength(2);
        expect(delivered[1]).toStrictEqual(delivered[0]);
        expect(delivered[0]).toMatchObject({
          commandId: `command:dp-instruction:${INS_A}`,
          messageId: `message:dp-instruction:${INS_A}`,
          threadId: DRIVER,
        });
      }),
    );

    it.effect.each([
      [7, "operator_unconfirmed", "text_changed", "refused"],
      [29, "instruction_refused", "run_closed", "refused"],
      [2, "instruction_not_found", "no_such_run", "not-found"],
      [4, "actor_unbound", "operator_unbound", "operator-unbound"],
      [1, "arg_error", "bad_thread", "failed"],
    ] as const)(
      "delivers nothing and fails with dp's code when dp exits %i (%s)",
      ([exit, code, reason, expectedReason]) =>
        Effect.gen(function* () {
          const { handlers, script, delivered, events } = yield* setup();
          script.give = refusal(exit, code, reason, `dp says ${reason}`);

          const failure = yield* handlers[WS_METHODS.dispatchInstructionGive](give()).pipe(
            Effect.flip,
          );

          expect(failure).toMatchObject({
            _tag: "DispatchInstructionRpcError",
            reason: expectedReason,
            dpCode: code,
            dpReason: reason,
            message: `dp says ${reason}`,
          });
          expect(delivered).toEqual([]);
          expect(events).toEqual(["dp give"]);
        }),
    );

    it.effect("delivers nothing when the ledger stays locked through the retry", () =>
      Effect.gen(function* () {
        const { handlers, script, delivered, events } = yield* setup();
        script.give = refusal(5, "locked", "ledger_locked", "The ledger is locked.");

        // dp is located through real filesystem calls, so when the retry delay begins varies.
        const clock = yield* Clock.Clock;
        const delayed = yield* Deferred.make<void>();
        const fiber = yield* handlers[WS_METHODS.dispatchInstructionGive](give()).pipe(
          Effect.flip,
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              clock.sleep(duration).pipe(
                Effect.forkChild({ startImmediately: true }),
                Effect.tap(() => Deferred.succeed(delayed, undefined)),
                Effect.flatMap(Fiber.join),
              ),
          }),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(delayed);
        yield* TestClock.adjust("250 millis");
        const failure = yield* Fiber.join(fiber);

        expect(failure).toMatchObject({ reason: "locked", dpCode: "locked" });
        expect(delivered).toEqual([]);
        expect(events).toEqual(["dp give", "dp give"]);
      }),
    );

    it.effect("delivers nothing when dp is not installed", () =>
      Effect.gen(function* () {
        const { handlers, delivered, events } = yield* setup({ dpInstalled: false });

        const failure = yield* handlers[WS_METHODS.dispatchInstructionGive](give()).pipe(
          Effect.flip,
        );

        expect(failure).toMatchObject({
          _tag: "DispatchInstructionRpcError",
          reason: "dp-missing",
        });
        expect(delivered).toEqual([]);
        expect(events).toEqual([]);
      }),
    );
  });

  describe("instruction subscription", () => {
    it.effect("emits dp's list for the whole run when subscribed without a thread", () =>
      Effect.gen(function* () {
        const { script, subscribe, emissions, runs } = yield* setup();
        script.rows = [listRow(INS_A, DRIVER), listRow(INS_B, OTHER)];

        yield* subscribe(null);

        expect(yield* Queue.take(emissions)).toEqual({
          slug: SLUG,
          entries: [wireEntry(INS_A, DRIVER), wireEntry(INS_B, OTHER)],
        });
        expect(runs.map(({ args }) => args)).toEqual([["instruction", "list", SLUG, "--json"]]);
      }),
    );

    it.effect("emits only the subscribed thread's instructions", () =>
      Effect.gen(function* () {
        const { script, subscribe, emissions, runs } = yield* setup();
        script.rows = [listRow(INS_A, DRIVER), listRow(INS_B, OTHER)];

        yield* subscribe(OTHER);

        expect(yield* Queue.take(emissions)).toEqual({
          slug: SLUG,
          entries: [wireEntry(INS_B, OTHER)],
        });
        expect(runs.map(({ args }) => args)).toEqual([
          ["instruction", "list", SLUG, `--thread=${OTHER}`, "--json"],
        ]);
      }),
    );

    it.effect("re-reads once the signal file's debounce window has passed, not before", () =>
      Effect.gen(function* () {
        const { script, subscribe, emissions, emitted, signalFile, flush, reads } = yield* setup();
        yield* subscribe(null);
        yield* Queue.take(emissions);
        script.rows = [listRow(INS_A, DRIVER), listRow(INS_C, DRIVER)];

        yield* signalFile();
        yield* TestClock.adjust("249 millis");
        yield* flush;
        expect(yield* reads(1)).toBe(1);
        expect(yield* emitted).toEqual([]);

        yield* TestClock.adjust("1 millis");
        expect(yield* Queue.take(emissions)).toEqual({
          slug: SLUG,
          entries: [wireEntry(INS_A, DRIVER), wireEntry(INS_C, DRIVER)],
        });
        expect(yield* reads(2)).toBe(2);
      }),
    );

    it.effect("reads once for several signal rewrites inside one debounce window", () =>
      Effect.gen(function* () {
        const { script, subscribe, emissions, emitted, signalFile, flush, reads } = yield* setup();
        yield* subscribe(null);
        yield* Queue.take(emissions);
        script.rows = [listRow(INS_B, DRIVER)];

        yield* signalFile();
        yield* TestClock.adjust("100 millis");
        yield* signalFile();
        yield* TestClock.adjust("100 millis");
        yield* signalFile();
        yield* TestClock.adjust("250 millis");
        yield* Queue.take(emissions);
        yield* flush;

        expect(yield* reads(2)).toBe(2);
        expect(yield* emitted).toEqual([]);
      }),
    );

    it.effect("ignores other files written in the instructions directory", () =>
      Effect.gen(function* () {
        const {
          script,
          subscribe,
          emissions,
          emitted,
          signalFile,
          signalAndDebounce,
          flush,
          reads,
        } = yield* setup();
        yield* subscribe(null);
        yield* Queue.take(emissions);
        script.rows = [listRow(INS_B, DRIVER)];

        yield* signalFile("instructions.jsonl");
        yield* TestClock.adjust("250 millis");
        yield* flush;
        expect(yield* reads(1)).toBe(1);
        expect(yield* emitted).toEqual([]);

        yield* signalAndDebounce;
        expect(yield* Queue.take(emissions)).toEqual({
          slug: SLUG,
          entries: [wireEntry(INS_B, DRIVER)],
        });
        expect(yield* reads(2)).toBe(2);
      }),
    );

    it.effect("does not push a list equal to the one last pushed", () =>
      Effect.gen(function* () {
        const { script, subscribe, emissions, emitted, signalAndDebounce, reads } = yield* setup();
        yield* subscribe(null);
        yield* Queue.take(emissions);

        yield* signalAndDebounce;
        yield* TestClock.adjust("60 seconds");
        script.rows = [listRow(INS_A, DRIVER), listRow(INS_B, DRIVER)];
        yield* signalAndDebounce;

        expect(yield* Queue.take(emissions)).toEqual({
          slug: SLUG,
          entries: [wireEntry(INS_A, DRIVER), wireEntry(INS_B, DRIVER)],
        });
        expect(yield* reads(4)).toBe(4);
        expect(yield* emitted).toEqual([]);
      }),
    );

    it.effect("re-reads every 60 seconds without a signal", () =>
      Effect.gen(function* () {
        const { script, subscribe, emissions, flush, reads } = yield* setup();
        yield* subscribe(null);
        yield* Queue.take(emissions);
        script.rows = [listRow(INS_B, DRIVER)];

        yield* TestClock.adjust("59999 millis");
        yield* flush;
        expect(yield* reads(1)).toBe(1);

        yield* TestClock.adjust("1 millis");
        expect(yield* Queue.take(emissions)).toEqual({
          slug: SLUG,
          entries: [wireEntry(INS_B, DRIVER)],
        });
        expect(yield* reads(2)).toBe(2);

        script.rows = [listRow(INS_C, DRIVER)];
        yield* TestClock.adjust("60 seconds");
        expect(yield* Queue.take(emissions)).toEqual({
          slug: SLUG,
          entries: [wireEntry(INS_C, DRIVER)],
        });
        expect(yield* reads(3)).toBe(3);
      }),
    );

    it.effect(
      "a failed read emits nothing and the last good list is what later reads compare to",
      () =>
        Effect.gen(function* () {
          const { script, subscribe, emissions, emitted, signalAndDebounce, reads } =
            yield* setup();
          yield* subscribe(null);
          const lastGood = yield* Queue.take(emissions);

          script.listFails = true;
          yield* signalAndDebounce;
          expect(yield* reads(2)).toBe(2);
          expect(yield* emitted).toEqual([]);

          script.listFails = false;
          yield* signalAndDebounce;
          expect(yield* reads(3)).toBe(3);
          expect(yield* emitted).toEqual([]);

          script.rows = [listRow(INS_A, DRIVER), listRow(INS_B, DRIVER)];
          yield* signalAndDebounce;
          const fresh = yield* Queue.take(emissions);
          expect(fresh).not.toEqual(lastGood);
          expect(fresh.entries).toEqual([wireEntry(INS_A, DRIVER), wireEntry(INS_B, DRIVER)]);
          expect(yield* emitted).toEqual([]);
        }),
    );

    it.effect("a failed first read emits nothing, and the next good read emits", () =>
      Effect.gen(function* () {
        const { script, subscribe, emissions, emitted, flush, reads } = yield* setup();
        script.listFails = true;

        yield* subscribe(null);
        yield* flush;
        expect(yield* reads(1)).toBe(1);
        expect(yield* emitted).toEqual([]);

        script.listFails = false;
        yield* TestClock.adjust("60 seconds");
        expect(yield* Queue.take(emissions)).toEqual({
          slug: SLUG,
          entries: [wireEntry(INS_A, DRIVER)],
        });
      }),
    );

    it.effect(
      "re-reads every 60 seconds while the instructions directory is missing, and watches it once it appears",
      () =>
        Effect.gen(function* () {
          const {
            script,
            subscribe,
            emissions,
            emitted,
            signalFile,
            flush,
            watches,
            instructionsDir,
            reads,
          } = yield* setup({ instructionsDirExists: false });
          yield* subscribe(null);
          expect(yield* Queue.take(emissions)).toEqual({
            slug: SLUG,
            entries: [wireEntry(INS_A, DRIVER)],
          });
          expect(watches).toEqual([]);

          script.rows = [listRow(INS_B, DRIVER)];
          yield* TestClock.adjust("59999 millis");
          yield* flush;
          expect(yield* reads(1)).toBe(1);
          yield* TestClock.adjust("1 millis");
          expect((yield* Queue.take(emissions)).entries).toEqual([wireEntry(INS_B, DRIVER)]);
          expect(yield* reads(2)).toBe(2);
          expect(watches).toEqual([]);

          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(instructionsDir);
          script.rows = [listRow(INS_C, DRIVER)];
          yield* TestClock.adjust("60 seconds");
          expect((yield* Queue.take(emissions)).entries).toEqual([wireEntry(INS_C, DRIVER)]);
          expect(yield* reads(3)).toBe(3);
          expect(watches).toEqual([instructionsDir]);

          script.rows = [listRow(INS_A, DRIVER), listRow(INS_C, DRIVER)];
          yield* signalFile();
          yield* TestClock.adjust("250 millis");
          expect((yield* Queue.take(emissions)).entries).toEqual([
            wireEntry(INS_A, DRIVER),
            wireEntry(INS_C, DRIVER),
          ]);
          expect(yield* reads(4)).toBe(4);
          expect(yield* emitted).toEqual([]);
        }),
    );
  });
});
