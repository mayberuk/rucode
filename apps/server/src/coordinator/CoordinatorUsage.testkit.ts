import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { UsageLedgerIngest } from "../usage/ledger/UsageLedgerIngest.ts";
import * as UsageLedgerStore from "../usage/ledger/UsageLedgerStore.ts";
import { UsageService } from "../usage/UsageService.ts";
import { createOverrideRateTable, parseRateTable, priceUsage } from "../usage/usagePricing.ts";

/** Per-million-token rates a spend test can compute its expected cost from. */
export const TEST_RATES = {
  "model-a": {
    inputCostPerMillionTokens: 3,
    outputCostPerMillionTokens: 15,
    cacheReadCostPerMillionTokens: 0.3,
    cacheWriteCostPerMillionTokens: 3.75,
  },
} as const;

const rates = createOverrideRateTable(TEST_RATES);
/** A model billed at a higher rate for a request above 272,000 prompt tokens. */
const tieredRates = parseRateTable({
  "gpt-6.2-sol": {
    input_cost_per_token: 2e-6,
    cache_read_input_token_cost: 0.1e-6,
    output_cost_per_token: 10e-6,
    input_cost_per_token_above_272k_tokens: 4e-6,
    cache_read_input_token_cost_above_272k_tokens: 0.2e-6,
    output_cost_per_token_above_272k_tokens: 15e-6,
  },
});

const ledgerTestLayer = UsageLedgerStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-coordinator-ledger-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

/** Where the ledger's last pass began, which a test moves; null until it has made one. */
export const ledgerPass: { at: DateTime.Utc | null } = { at: null };

const ledgerIngestTestLayer = Layer.sync(UsageLedgerIngest, () => {
  ledgerPass.at = null;
  return UsageLedgerIngest.of({
    ingestNow: () => Effect.void,
    status: () =>
      Effect.sync(() => ({ state: "ready", reason: null, lastIngestAt: ledgerPass.at })),
  });
});

/**
 * A pricing service that prices from `TEST_RATES`, so a model it does not list is unpriced, and an
 * empty usage ledger.
 */
export const usageTestLayer = Layer.mergeAll(
  Layer.mock(UsageService)({
    priceTokens: (input) =>
      Effect.succeed(
        priceUsage(
          tieredRates,
          { ...input, speed: input.speed ?? "standard", reportedCostUsd: null },
          rates,
        ),
      ),
  }),
  ledgerTestLayer,
  ledgerIngestTestLayer,
);

let requests = 0;

/** One usage record: a chat's when it has a thread, otherwise only its folder says whose it is. */
export const recordUsage = (
  usd: number,
  {
    threadId = null,
    folder = null,
    at,
    unpriced = false,
  }: { threadId?: string | null; folder?: string | null; at: string; unpriced?: boolean },
) =>
  Effect.flatMap(UsageLedgerStore.UsageLedgerStore, (ledger) =>
    ledger.insertRecords([
      {
        provider: "claude",
        requestId: `request-${++requests}`,
        at: DateTime.makeUnsafe(at),
        model: "claude-sonnet-4-5",
        sessionId: null,
        accountKey: null,
        providerAccountHash: null,
        providerInstanceId: null,
        environmentId: EnvironmentId.make("env"),
        origin: "transcript",
        source: threadId === null ? "dispatch" : "thread",
        projectId: null,
        threadId: threadId === null ? null : ThreadId.make(threadId),
        initiative: null,
        folder,
        tokens: {
          input: 0,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
          cacheRead: 0,
          output: 0,
          reasoning: 0,
        },
        costUsd: usd,
        costSource: unpriced ? "unpriced" : "modelPriced",
        rateModel: null,
        speed: "standard",
      },
    ]),
  );
