import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { WorkflowRun } from "@t3tools/contracts/workflow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";

import type { McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { ThreadToolSessionConnector } from "./thread.ts";
import { workflowCommand } from "./workflow.ts";

const makeRun = (status: WorkflowRun["status"]): WorkflowRun => ({
  runId: "run-1",
  workflow: "review",
  version: 1,
  title: "review pr-1",
  status,
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
  endedAt: ["running", "waiting", "paused"].includes(status) ? null : "2026-11-20T00:00:00.000Z",
});

/** Runs `t3 workflow <args>` against a live-looking server whose t3_workflow is `call`. */
const runCli = (args: ReadonlyArray<string>, call: McpToolSession["call"]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-cli-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<Readonly<Record<string, unknown>>> = [];
    const error = yield* Command.runWith(workflowCommand, { version: "0.0.0" })([
      ...args,
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provideService(ThreadToolSessionConnector, () =>
        Effect.succeed({
          call: (tool, input) => {
            calls.push(input);
            return call(tool, input);
          },
        }),
      ),
      Effect.flip,
      Effect.orElseSucceed(() => undefined),
    );
    return {
      error,
      calls,
      errors: yield* TestConsole.errorLines,
      output: yield* TestConsole.logLines,
    };
  }).pipe(
    Effect.scoped,
    // Not this process's own: a test run inside an agent's thread would answer as that thread.
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

/** Answers each action with the run in `status`, as the server does. */
const serving =
  (status: WorkflowRun["status"]): McpToolSession["call"] =>
  () =>
    Effect.succeed({ structuredContent: { run: makeRun(status), steps: [] } });

it.effect("cancel sends --reason, and steers nothing when the run cannot take it", () =>
  Effect.gen(function* () {
    const cancelled = yield* runCli(
      ["cancel", "run-1", "--reason", "superseded"],
      serving("running"),
    );
    assert.deepStrictEqual(cancelled.calls.at(-1), {
      action: "cancel",
      runId: "run-1",
      reason: "superseded",
    });

    for (const [command, status, said] of [
      ["cancel", "completed", "Run run-1 is completed; nothing to cancel."],
      ["resume", "waiting", "Run run-1 is waiting; nothing to resume."],
      ["resume", "cancelled", "Run run-1 is cancelled; nothing to resume."],
    ] as const) {
      const { error, calls, errors } = yield* runCli([command, "run-1"], serving(status));
      assert.isUndefined(error, command);
      assert.deepStrictEqual(
        calls.map((input) => input.action),
        ["read"],
      );
      assert.include(errors, said);
    }
  }),
);

it.effect("list pages with --limit and --before, and says on stderr when more runs follow", () =>
  Effect.gen(function* () {
    const run = makeRun("completed");
    const next = { ...run, runId: "run-2" };
    const listed = (
      pages: ReadonlyArray<{
        request: Record<string, string | number>;
        runs: ReadonlyArray<WorkflowRun>;
        more: boolean;
      }>,
    ): McpToolSession["call"] => {
      let index = 0;
      return (tool, input) => {
        assert.strictEqual(tool, "t3_workflow");
        const page = pages[index++];
        assert.isDefined(page, "Unexpected list call");
        assert.deepStrictEqual(input, page.request);
        return Effect.succeed({ structuredContent: { runs: page.runs, more: page.more } });
      };
    };
    const requests = [
      { action: "list", limit: 3, before: "run-0" },
      { action: "list", limit: 2, before: "run-1" },
    ];
    const last = yield* runCli(
      ["list", "--limit", "3", "--before", "run-0"],
      listed([
        { request: requests[0]!, runs: [run], more: true },
        { request: requests[1]!, runs: [next], more: false },
      ]),
    );
    assert.isUndefined(last.error);
    assert.deepStrictEqual(last.calls, requests);
    assert.deepStrictEqual(last.errors, []);
    assert.deepStrictEqual(last.output.slice(-2), [
      "run-1  completed  review  review pr-1",
      "run-2  completed  review  review pr-1",
    ]);

    const firstRequest = { action: "list", limit: 1 };
    const first = yield* runCli(
      ["list", "--limit", "1"],
      listed([{ request: firstRequest, runs: [run], more: true }]),
    );
    assert.deepStrictEqual(first.calls, [firstRequest]);
    assert.include(first.errors, "More runs follow: pass --before run-1 for the next page.");
  }),
);

it.effect("list without --limit reads two pages and stops at 500 runs", () =>
  Effect.gen(function* () {
    const runs = Array.from({ length: 500 }, (_, index) => ({
      ...makeRun(index === 0 ? "paused" : "completed"),
      runId: `run-${index + 1}`,
    }));
    const result = yield* runCli(["list", "--json"], (tool, input) => {
      assert.strictEqual(tool, "t3_workflow");
      const first = input.before === undefined;
      assert.deepStrictEqual(
        input,
        first ? { action: "list" } : { action: "list", before: "run-250", limit: 250 },
      );
      return Effect.succeed({
        structuredContent: { runs: first ? runs.slice(0, 250) : runs.slice(250), more: true },
      });
    });
    assert.isUndefined(result.error);
    assert.deepStrictEqual(result.calls, [
      { action: "list" },
      { action: "list", before: "run-250", limit: 250 },
    ]);
    assert.deepStrictEqual(JSON.parse(String(result.output.at(-1))), runs);
    assert.include(result.errors, "More runs follow: pass --before run-500 for the next page.");
  }),
);
