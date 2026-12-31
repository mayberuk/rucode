import {
  AccountKey,
  AccountPoolKey,
  type AccountReadBack,
  type AccountRegistryEntry,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { AccountSignInEvent } from "./accountSignInFlow.ts";
import { nextSignInStep } from "./accountSignInSequence.ts";

const laptop = EnvironmentId.make("laptop");
const desk = EnvironmentId.make("desk");
const third = EnvironmentId.make("third");
const instanceId = ProviderInstanceId.make("codex");
const accountKey = AccountKey.make("original");
const other = AccountKey.make("other");
const at = DateTime.makeUnsafe(100);
const mode = (environmentId: EnvironmentId) =>
  ({ _tag: "again", environmentId, accountKey, instanceId }) as const;
const first = { environmentId: laptop, accountKey };
const fleet = { accounts: [], machines: [], pools: [] };
const readBack = (key: AccountKey): AccountReadBack => ({
  instanceId,
  identity: {
    accountKey: key,
    provider: "codex",
    plan: null,
    planKind: "individual",
    organizationId: null,
    loginExpiresAt: null,
  },
  machineVerdict: "allowed",
  registered: null,
  derivedPoolKey: AccountPoolKey.make("personal"),
});
const entry: AccountRegistryEntry = {
  key: other,
  provider: "codex",
  plan: null,
  planKind: "individual",
  organizationId: null,
  scope: "personal",
  label: "Other",
  icon: "leaf",
  color: "#9a5bd8",
  poolOverride: null,
  createdAt: at,
  updatedAt: at,
};
type Sequence = ReturnType<typeof nextSignInStep>;
const send = (
  sequence: Sequence,
  environmentId: EnvironmentId,
  event: AccountSignInEvent | { _tag: "skip" },
) => nextSignInStep({ sequence, environmentId, event, fleet });
function finishFirst() {
  const start = nextSignInStep({ machines: [mode(laptop), mode(desk), mode(third)] });
  expect(start).toMatchObject({
    _tag: "running",
    mode: mode(laptop),
    step: { _tag: "signingIn", instanceId },
    finished: [],
  });
  const reading = send(start, laptop, { _tag: "authSettled" });
  return send(reading, laptop, { _tag: "readBack", readBack: readBack(accountKey) });
}

describe("sign-in across machines", () => {
  it.each([
    { event: { _tag: "authFailed" }, reason: "authFailed" },
    { event: { _tag: "registryFailed", reason: "unsupportedLogin" }, reason: "unsupportedLogin" },
  ] as const)("retains the first login across $reason, retry and skip", ({ event, reason }) => {
    const second = finishFirst();
    expect(send(second, laptop, event)).toEqual(second);
    expect(send(second, desk, { _tag: "skip" })).toEqual(second);
    const failed = send(second, desk, event);
    expect(failed).toMatchObject({
      _tag: "failed",
      mode: mode(desk),
      step: { _tag: "failed", reason, instanceId },
      actions: ["retry", "skip"],
      finished: [first],
      skipped: [],
    });
    const retry = send(failed, desk, { _tag: "retry" });
    expect(retry).toEqual(second);
    const skipped = send(send(retry, desk, event), desk, { _tag: "skip" });
    expect(skipped).toMatchObject({ mode: mode(third), finished: [first], skipped: [desk] });
    const last = send(skipped, third, { _tag: "authSettled" });
    const done = send(last, third, { _tag: "readBack", readBack: readBack(accountKey) });
    expect(done).toEqual({
      _tag: "done",
      finished: [first, { environmentId: third, accountKey }],
      skipped: [desk],
    });
    expect(send(done, third, event)).toEqual(done);
  });

  it("waits for mismatch resolution and records the other login separately", () => {
    const reading = send(finishFirst(), desk, { _tag: "authSettled" });
    const mismatch = send(reading, desk, { _tag: "readBack", readBack: readBack(other) });
    expect(mismatch).toMatchObject({
      mode: mode(desk),
      step: { _tag: "mismatch", instanceId, observedAccountKey: other },
      finished: [first],
    });
    expect(send(mismatch, desk, { _tag: "skip" })).toMatchObject({
      mode: mode(third),
      finished: [first],
      skipped: [desk],
    });
    expect(send(mismatch, desk, { _tag: "confirmed", entry })).toMatchObject({
      mode: mode(third),
      finished: [first, { environmentId: desk, accountKey: other }],
    });
  });

  it("does not advance a new login until it is confirmed", () => {
    const start = nextSignInStep({
      machines: [{ _tag: "add", provider: "codex", environmentId: laptop }, mode(desk)],
    });
    expect(start).toMatchObject({ step: { _tag: "preparing" } });
    const failure = send(start, laptop, { _tag: "registryFailed", reason: "unsupportedLogin" });
    expect(failure).toMatchObject({
      _tag: "failed",
      actions: ["retry", "skip"],
      step: { reason: "unsupportedLogin", instanceId: null },
    });
    const retry = send(failure, laptop, { _tag: "retry" });
    expect(retry).toEqual(start);
    const prepared = send(retry, laptop, { _tag: "prepared", instanceId });
    const reading = send(prepared, laptop, { _tag: "authSettled" });
    for (const reason of ["unknownInstance", "notPending"] as const) {
      const discarded = send(reading, laptop, { _tag: "registryFailed", reason });
      expect(send(discarded, laptop, { _tag: "retry" })).toEqual(start);
    }
    const confirm = send(reading, laptop, { _tag: "readBack", readBack: readBack(other) });
    expect(confirm).toMatchObject({
      step: { _tag: "confirm", readBack: readBack(other) },
      finished: [],
    });
    expect(send(confirm, laptop, { _tag: "confirmed", entry })).toMatchObject({
      mode: mode(desk),
      finished: [{ environmentId: laptop, accountKey: other }],
    });
  });
});
