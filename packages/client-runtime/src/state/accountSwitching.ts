import {
  AccountSwitchListInput,
  WS_METHODS,
  type AccountSwitchList,
  type AccountSwitchRecord,
  type EnvironmentId,
} from "@t3tools/contracts";
import { mergeSwitchLists } from "@t3tools/shared/accountSwitching";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { AsyncResult, type Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

const STALE_TIME_MS = 60_000;
const IDLE_TTL_MS = 30 * 60_000;
const MINUTE_MS = 60_000;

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
    execute: (input) => request(WS_METHODS.switchingListSwitches, decodeInput(input)),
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
