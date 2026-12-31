import {
  AccountSwitchListInput,
  type AccountSwitchList,
  type AccountSwitchRecord,
} from "@t3tools/contracts/accountSwitching";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { mergeSwitchLists, SWITCH_LOG_RETENTION_DAYS } from "@t3tools/shared/accountSwitching";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

const STALE_TIME_MS = 60_000;
const IDLE_TTL_MS = 30 * 60_000;
const MINUTE_MS = 60_000;
const RETENTION_MS = SWITCH_LOG_RETENTION_DAYS * 24 * 60 * MINUTE_MS;

const decodeInput = Schema.decodeUnknownSync(Schema.toCodecJson(AccountSwitchListInput));

export function createAccountSwitchingAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const switches = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:account-switching:switches",
    tag: WS_METHODS.switchingListSwitches,
    staleTimeMs: STALE_TIME_MS,
    idleTtlMs: IDLE_TTL_MS,
    // The family key is JSON, which hands `since` back as a string the wire codec refuses.
    execute: Effect.fn("AccountSwitching.listSwitches")(function* (input) {
      const decoded = decodeInput(input);
      // The server refuses a start older than its retention; the key rounds down by up to a minute.
      const earliest = (yield* Clock.currentTimeMillis) - RETENTION_MS + MINUTE_MS;
      const since =
        DateTime.toEpochMillis(decoded.since) < earliest
          ? DateTime.makeUnsafe(earliest)
          : decoded.since;
      return yield* request(WS_METHODS.switchingListSwitches, { ...decoded, since });
    }),
  });

  return {
    switches: (key: {
      readonly environmentId: EnvironmentId;
      readonly input: AccountSwitchListInput;
    }) =>
      switches({
        environmentId: key.environmentId,
        input: JSON.parse(accountSwitchListKey(key.input)),
      }),
  };
}

// `since` is usually derived from the current time, so it is rounded down to keep the key stable.
export function accountSwitchListKey(input: AccountSwitchListInput): string {
  const sinceMs = DateTime.toEpochMillis(input.since);
  return JSON.stringify({
    since: DateTime.formatIso(DateTime.makeUnsafe(sinceMs - (sinceMs % MINUTE_MS))),
    accountKeys: input.accountKeys && [...input.accountKeys].sort(),
    threadId: input.threadId,
    limit: input.limit,
  });
}

export function combineSwitchLists<E>(
  entries: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly result: AsyncResult.AsyncResult<AccountSwitchList, E>;
  }>,
): {
  readonly switches: ReadonlyArray<AccountSwitchRecord>;
  readonly pending: boolean;
  readonly failedEnvironments: ReadonlyArray<EnvironmentId>;
} {
  return {
    switches: mergeSwitchLists(
      entries.flatMap(({ result }) =>
        AsyncResult.isSuccess(result) ? [result.value.switches] : [],
      ),
    ),
    pending: entries.some(({ result }) => AsyncResult.isInitial(result) || result.waiting),
    failedEnvironments: entries.flatMap(({ environmentId, result }) =>
      AsyncResult.isFailure(result) ? [environmentId] : [],
    ),
  };
}
