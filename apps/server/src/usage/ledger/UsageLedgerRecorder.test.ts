// oxlint-disable effecttsgo/node-builtin-import -- Each driver entry point is loaded by a fresh node process.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageTokenSplit } from "@t3tools/contracts/usageLedger";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as UsageService from "../UsageService.ts";
import * as UsageLedgerRecorder from "./UsageLedgerRecorder.ts";
import * as UsageLedgerStore from "./UsageLedgerStore.ts";

const AT = DateTime.makeUnsafe("2026-12-11T12:00:00.000Z");
const main = AccountKey.make("acct-main");
const claude = ProviderInstanceId.make("claude-main");
const codex = ProviderInstanceId.make("codex-main");

const testEnv = ServerConfig.layerTest(process.cwd(), { prefix: "t3-usage-recorder-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const start = Effect.fn("start")(function* (
  override: Partial<UsageLedgerStore.UsageLedgerStore["Service"]> = {},
) {
  const store = Context.get(
    yield* Layer.build(UsageLedgerStore.layer),
    UsageLedgerStore.UsageLedgerStore,
  );
  const priced: Array<unknown> = [];
  const context = yield* Layer.build(
    UsageLedgerRecorder.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(UsageLedgerStore.UsageLedgerStore, { ...store, ...override }),
          Layer.succeed(UsageService.UsageService, {
            readSummary: () => Effect.die("unexpected readSummary"),
            refreshRates: Effect.die("unexpected refreshRates"),
            readRates: Effect.die("unexpected readRates"),
            priceTokens: (input) =>
              Effect.sync(() => {
                priced.push(input);
                return {
                  costUsd: 0.25,
                  costSource: "modelPriced" as const,
                  categoryCostUsd: {
                    input: 0.0625,
                    cacheRead: 0.03125,
                    cacheWrite: 0.09375,
                    output: 0.0625,
                  },
                  speedPremiumUsd: 0,
                };
              }),
          }),
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("env-devbox")),
          }),
        ),
      ),
    ),
  );
  return {
    store,
    priced,
    recorder: Context.get(context, UsageLedgerRecorder.UsageLedgerRecorder),
  };
});

const rows = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filename = (yield* Path.Path).join(stateDir, "usage", "ledger.sqlite");
  return yield* SqlClient.SqlClient.pipe(
    Effect.flatMap(
      (sql) => sql<Record<string, unknown>>`SELECT * FROM usage_records ORDER BY provider`,
    ),
    Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })),
  );
});

const tokens: UsageTokenSplit = {
  input: 11,
  cacheWrite5m: 22,
  cacheWrite1h: 33,
  cacheRead: 44,
  output: 55,
  reasoning: 5,
};

const run = (
  fields: Partial<UsageLedgerRecorder.NoFileRun> = {},
): UsageLedgerRecorder.NoFileRun => ({
  provider: "claude",
  providerInstanceId: claude,
  model: "claude-haiku-4-5",
  tokens,
  reportedCostUsd: 0.0125,
  at: AT,
  ...fields,
});

const REQUEST_ID = /^rucode:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

it.effect("records a run with a reported cost under the account bound at its time", () =>
  Effect.gen(function* () {
    const { recorder, store, priced } = yield* start();
    yield* store.recordBinding({
      providerInstanceId: claude,
      accountKey: main,
      at: DateTime.subtract(AT, { hours: 1 }),
    });
    yield* store.recordBinding({
      providerInstanceId: claude,
      accountKey: AccountKey.make("acct-later"),
      at: DateTime.add(AT, { minutes: 1 }),
    });
    yield* recorder.recordNoFileRun(run());

    const [row, ...rest] = yield* rows;
    assert.lengthOf(rest, 0);
    const { request_id, ...fields } = row!;
    assert.match(String(request_id), REQUEST_ID);
    assert.deepStrictEqual(fields, {
      provider: "claude",
      at: DateTime.toEpochMillis(AT),
      model: "claude-haiku-4-5",
      rate_model: null,
      speed: "standard",
      session_id: null,
      account_key: "acct-main",
      provider_account_hash: null,
      provider_instance_id: "claude-main",
      environment_id: "env-devbox",
      origin: "sdkResult",
      source: "textGeneration",
      project_id: null,
      thread_id: null,
      initiative: null,
      folder: null,
      input_tokens: 11,
      cache_write_5m_tokens: 22,
      cache_write_1h_tokens: 33,
      cache_read_tokens: 44,
      output_tokens: 55,
      reasoning_tokens: 5,
      cost_usd: 0.0125,
      cost_source: "providerReported",
      cost_input_usd: null,
      cost_cache_read_usd: null,
      cost_cache_write_usd: null,
      cost_output_usd: null,
      model_calls: null,
    });
    assert.deepStrictEqual(priced, []);
  }).pipe(Effect.scoped, Effect.provide(testEnv)),
);

it.effect("prices a run without a reported cost and leaves an unbound one without account", () =>
  Effect.gen(function* () {
    const { recorder, priced } = yield* start();
    yield* recorder.recordNoFileRun(run({ reportedCostUsd: null }));
    yield* recorder.recordNoFileRun(
      run({
        provider: "codex",
        providerInstanceId: codex,
        model: "gpt-6-mini",
        reportedCostUsd: null,
      }),
    );

    const written = yield* rows;
    assert.deepStrictEqual(
      written.map((row) => [row.provider, row.account_key, row.cost_usd, row.cost_source]),
      [
        ["claude", null, 0.25, "modelPriced"],
        ["codex", null, 0.25, "modelPriced"],
      ],
    );
    assert.notStrictEqual(written[0]?.request_id, written[1]?.request_id);
    assert.deepStrictEqual(
      written.map((row) => [
        row.cost_input_usd,
        row.cost_cache_read_usd,
        row.cost_cache_write_usd,
        row.cost_output_usd,
      ]),
      [
        [0.0625, 0.03125, 0.09375, 0.0625],
        [0.0625, 0.03125, 0.09375, 0.0625],
      ],
    );
    const totals = {
      uncachedInputTokens: 11,
      cachedInputTokens: 44,
      cacheCreationTokens: 55,
      outputTokens: 55,
      reasoningTokens: 5,
    };
    assert.deepStrictEqual(priced, [
      { driver: "claudeAgent", model: "claude-haiku-4-5", totals, cacheCreation1hTokens: 33 },
      { driver: "codex", model: "gpt-6-mini", totals, cacheCreation1hTokens: 33 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(testEnv)),
);

it.effect("logs a failed write and succeeds", () =>
  Effect.gen(function* () {
    const logged: Array<unknown> = [];
    const logger = Logger.make(({ message }) => void logged.push(message));
    yield* Effect.gen(function* () {
      const { recorder } = yield* start({
        insertRecords: () =>
          Effect.fail(
            new UsageLedgerStore.UsageLedgerStoreError({
              operation: "insertRecords",
              cause: "disk full",
            }),
          ),
      });
      yield* recorder.recordNoFileRun(run());
    }).pipe(Effect.provide(Logger.layer([logger])));
    assert.include(JSON.stringify(logged), "Could not record a text generation run");
    assert.deepStrictEqual(yield* rows, []);
  }).pipe(Effect.scoped, Effect.provide(testEnv)),
);

const DRIVER_ENTRY_POINTS = [
  "provider/Drivers/ClaudeDriver.ts",
  "provider/Drivers/CodexDriver.ts",
  "provider/builtInDrivers.ts",
  "provider/ProviderInstanceRegistryHydration.ts",
];

// Each entry point is the first import of a fresh process: a module cycle only throws for the
// import order that enters it from the wrong side, and vitest's shared registry hides that.
it.each(DRIVER_ENTRY_POINTS)("%s loads as the first import", (entry) => {
  const url = new URL(`../../${entry}`, import.meta.url).href;
  NodeChildProcess.execFileSync(
    process.execPath,
    ["--input-type=module", "-e", `await import(${JSON.stringify(url)})`],
    {
      stdio: "pipe",
    },
  );
});
