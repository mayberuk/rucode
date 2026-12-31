import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  UsageReadRequest,
  type UsageFleetRead,
  type UsageReach,
} from "@t3tools/contracts/usageLedger";
import { mergeUsageFleetReads } from "@t3tools/shared/usageInsights";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

const LIVE_STALE_TIME_MS = 30_000;
const LEDGER_STALE_TIME_MS = 2 * 60_000;
const IDLE_TTL_MS = 30 * 60_000;

const decodeRequest = Schema.decodeUnknownSync(Schema.toCodecJson(UsageReadRequest));

export function createUsageInsightsAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  // A family has one stale time, so ledger reads get their own.
  const family = (label: string, staleTimeMs: number) =>
    createEnvironmentRpcQueryAtomFamily(runtime, {
      label,
      tag: WS_METHODS.usageRead,
      staleTimeMs,
      idleTtlMs: IDLE_TTL_MS,
      // The family key is JSON, which hands a ledger query's dates back as strings that the
      // wire codec refuses to encode.
      execute: (input) =>
        request(WS_METHODS.usageRead, { ...input, request: decodeRequest(input.request) }),
    });
  const live = family("environment-data:usage-insights:read", LIVE_STALE_TIME_MS);
  const ledger = family("environment-data:usage-insights:ledger", LEDGER_STALE_TIME_MS);

  return {
    read: (key: {
      readonly environmentId: EnvironmentId;
      readonly request: UsageReadRequest;
      readonly reach: UsageReach;
    }) =>
      (key.request._tag === "ledger" ? ledger : live)({
        environmentId: key.environmentId,
        input: { request: JSON.parse(usageReadKey(key.request)), reach: key.reach },
      }),
  };
}

export function usageReadKey(request: UsageReadRequest): string {
  return JSON.stringify(request, (_, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  );
}

export function combineFleetReads<E>(
  entries: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly result: AsyncResult.AsyncResult<UsageFleetRead, E>;
  }>,
): {
  readonly read: UsageFleetRead | null;
  readonly pending: boolean;
  readonly failedEnvironments: ReadonlyArray<EnvironmentId>;
} {
  const reads = entries.flatMap(({ result }) =>
    AsyncResult.isSuccess(result) ? [result.value] : [],
  );
  return {
    read: reads.length === 0 ? null : mergeUsageFleetReads(reads),
    pending: entries.some(({ result }) => AsyncResult.isInitial(result) || result.waiting),
    failedEnvironments: entries.flatMap(({ environmentId, result }) =>
      AsyncResult.isFailure(result) ? [environmentId] : [],
    ),
  };
}
