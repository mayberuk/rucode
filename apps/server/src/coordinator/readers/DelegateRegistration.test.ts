import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  ProcessRunner,
  ProcessSpawnError,
  ProcessTimeoutError,
  type ProcessRunInput,
  type ProcessRunOutput,
} from "../../processRunner.ts";
import { readDelegateRegistration } from "./DelegateRegistration.ts";

const HOME = "/home/fixture";
const coordinator = ThreadId.make("thread:coordinator");

const output = ({
  code = 0,
  ...overrides
}: Partial<Omit<ProcessRunOutput, "code">> & {
  readonly code?: number | null;
}): ProcessRunOutput => ({
  stdout: "",
  stderr: "",
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
  ...overrides,
  code: code === null ? null : ChildProcessSpawner.ExitCode(code),
});

type Reply = ProcessRunOutput | "timeout" | "no-dp";

/** Answers only the exact `dp config get decisionDelegates` call; anything else is a test failure. */
const runnerFor = (reply: Reply) => {
  const calls: Array<ProcessRunInput> = [];
  const layer = Layer.succeed(ProcessRunner, {
    run: (input: ProcessRunInput) => {
      calls.push(input);
      if (
        input.command !== "dp" ||
        input.args.join(" ") !== "config get decisionDelegates" ||
        input.cwd !== HOME ||
        input.timeout !== "15 seconds"
      ) {
        return Effect.die(`unexpected process call: ${input.command} ${input.args.join(" ")}`);
      }
      if (reply === "timeout") {
        return Effect.fail(
          new ProcessTimeoutError({ command: "dp", argumentCount: 3, timeoutMs: 15_000 }),
        );
      }
      if (reply === "no-dp") {
        return Effect.fail(
          new ProcessSpawnError({ command: "dp", argumentCount: 3, cause: new Error("ENOENT") }),
        );
      }
      return Effect.succeed(reply);
    },
  });
  return { calls, layer };
};

const read = (reply: Reply, thread: ThreadId | null = coordinator) => {
  const runner = runnerFor(reply);
  return readDelegateRegistration(thread).pipe(
    Effect.provide(runner.layer),
    Effect.provideService(HostProcess.HomeDirectory, HOME),
    Effect.map((fact) => ({ fact, calls: runner.calls })),
  );
};

const list = (...entries: ReadonlyArray<object>) =>
  output({ stdout: `${JSON.stringify(entries)}\n` });

describe("readDelegateRegistration", () => {
  it.effect(
    "reports registered with the recorded reason when the coordinator thread is listed",
    () =>
      Effect.gen(function* () {
        const { fact } = yield* read(
          list(
            { thread: "thread:other", reason: "someone else" },
            { thread: coordinator, reason: "answers decisions overnight" },
          ),
        );
        assert.deepStrictEqual(fact.value, {
          state: "registered",
          threadId: coordinator,
          reason: "answers decisions overnight",
        });
        assert.strictEqual(fact.source, "dispatch-cli");
        assert.strictEqual(fact.budgetSeconds, 600);
        assert.strictEqual(fact.observedAt, "1970-01-01T00:00:00.000Z");
        assert.deepStrictEqual(fact.sources, [
          {
            source: "dispatch-cli",
            state: "live",
            lastHeardAt: "1970-01-01T00:00:00.000Z",
            budgetSeconds: 600,
          },
        ]);
      }),
  );

  it.effect("reports not-registered when only another thread is listed", () =>
    Effect.gen(function* () {
      const { fact } = yield* read(list({ thread: "thread:other", reason: "someone else" }));
      assert.deepStrictEqual(fact.value, {
        state: "not-registered",
        threadId: coordinator,
        reason: null,
      });
    }),
  );

  it.effect("reports not-registered for an empty list", () =>
    Effect.gen(function* () {
      const { fact } = yield* read(list());
      assert.strictEqual(fact.value?.state, "not-registered");
    }),
  );

  it.effect("matches the whole thread id, not a prefix of it", () =>
    Effect.gen(function* () {
      const { fact } = yield* read(list({ thread: `${coordinator}-2`, reason: "different" }));
      assert.strictEqual(fact.value?.state, "not-registered");
    }),
  );

  it.effect(
    "uses the first entry for the coordinator thread and keeps a missing reason as null",
    () =>
      Effect.gen(function* () {
        const { fact } = yield* read(
          list({ thread: coordinator }, { thread: coordinator, reason: "later entry" }),
        );
        assert.deepStrictEqual(fact.value, {
          state: "registered",
          threadId: coordinator,
          reason: null,
        });
      }),
  );

  it.effect("cuts a recorded reason to the 500 characters the contract allows", () =>
    Effect.gen(function* () {
      const { fact } = yield* read(list({ thread: coordinator, reason: "r".repeat(600) }));
      assert.strictEqual(fact.value?.reason, "r".repeat(500));
    }),
  );

  it.effect("reports no-coordinator without running dp when no coordinator thread is set", () =>
    Effect.gen(function* () {
      const { fact, calls } = yield* read(list({ thread: coordinator, reason: "x" }), null);
      assert.deepStrictEqual(fact.value, { state: "no-coordinator", threadId: null, reason: null });
      assert.strictEqual(calls.length, 0);
    }),
  );

  it.effect("reports unknown with the source failed when dp exits non-zero", () =>
    Effect.gen(function* () {
      const { fact } = yield* read(output({ code: 2, stderr: "no such key\n", stdout: "[]" }));
      assert.strictEqual(fact.value, null);
      assert.strictEqual(fact.source, "dispatch-cli");
      assert.strictEqual(fact.sources.length, 1);
      const [health] = fact.sources;
      assert.strictEqual(health?.source, "dispatch-cli");
      assert.strictEqual(health?.state, "failed");
      assert.include(health?.detail ?? "", "code 2");
    }),
  );

  it.effect("reports the source failed when dp times out", () =>
    Effect.gen(function* () {
      for (const reply of ["timeout", output({ timedOut: true, code: null })] as const) {
        const { fact } = yield* read(reply);
        assert.strictEqual(fact.value, null);
        assert.strictEqual(fact.sources[0]?.state, "failed");
        assert.include(fact.sources[0]?.detail ?? "", "timed out");
      }
    }),
  );

  it.effect("reports the source failed when dp cannot be started", () =>
    Effect.gen(function* () {
      const { fact } = yield* read("no-dp");
      assert.strictEqual(fact.value, null);
      assert.strictEqual(fact.sources[0]?.state, "failed");
      assert.include(fact.sources[0]?.detail ?? "", "dp");
    }),
  );

  it.effect("reports the source failed for output that is not the delegate list", () =>
    Effect.gen(function* () {
      const notLists = [
        "",
        "not json",
        "null",
        '{"thread":"thread:coordinator","reason":"x"}',
        '"thread:coordinator"',
        JSON.stringify([{ reason: "no thread" }]),
        JSON.stringify([{ thread: 7, reason: "numeric thread" }]),
        JSON.stringify([{ thread: coordinator, reason: 5 }]),
        JSON.stringify(["thread:coordinator"]),
        JSON.stringify([null]),
      ];
      for (const stdout of notLists) {
        const { fact } = yield* read(output({ stdout }));
        assert.strictEqual(fact.value, null, stdout);
        assert.strictEqual(fact.sources[0]?.state, "failed", stdout);
        assert.strictEqual(fact.sources[0]?.source, "dispatch-cli", stdout);
      }
    }),
  );

  it.effect("keeps the failure detail on one line within 200 characters", () =>
    Effect.gen(function* () {
      const { fact } = yield* read(output({ code: 1 }));
      const detail = fact.sources[0]?.detail ?? "";
      assert.isAbove(detail.length, 0);
      assert.isAtMost(detail.length, 200);
      assert.notInclude(detail, "\n");
    }),
  );
});
