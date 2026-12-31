import {
  AccountKey,
  AccountPoolKey,
  type AccountIconName,
  type AccountProvider,
  type AccountReadBack,
  type AccountRegistryEntry,
  type AccountRegistryErrorReason,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyPastedSignIn,
  discardOnClose,
  initialAccountSignInStep,
  reduceAccountSignIn,
  type AccountSignInEvent,
  type AccountSignInMode,
  type AccountSignInStep,
} from "./accountSignInFlow.ts";

const devbox = EnvironmentId.make("devbox-biruk");
const pending = ProviderInstanceId.make("pending");
const createdAt = DateTime.makeUnsafe("2026-12-01T09:00:00Z");

function entry(
  key: string,
  provider: AccountProvider,
  scope: "personal" | "work",
  label: string,
  icon: AccountIconName,
  color: string,
): AccountRegistryEntry {
  return {
    key: AccountKey.make(key),
    provider,
    organizationId: scope === "work" ? "org-1" : null,
    planKind: scope === "work" ? "organization" : "individual",
    plan: null,
    scope,
    label,
    icon,
    color,
    poolOverride: null,
    createdAt,
    updatedAt: createdAt,
  };
}

const main = entry("claudeAgent:main", "claudeAgent", "personal", "Main", "house", "#9a5bd8");
const spare = entry("claudeAgent:spare", "claudeAgent", "personal", "Spare", "leaf", "#4f7ee0");
const work = entry("claudeAgent:work", "claudeAgent", "work", "Work", "briefcase", "#c2569a");
const pro = entry("codex:pro", "codex", "personal", "Pro", "zap", "#1597a6");
const plus = entry("codex:plus", "codex", "personal", "Plus", "feather", "#737a96");

const fleetOf = (...entries: AccountRegistryEntry[]): AccountFleet => ({
  machines: [],
  accounts: entries.map((account) => ({ ...account, signIns: [] })),
  pools: [],
});

function readBackOf(
  account: AccountRegistryEntry,
  extra: Partial<AccountReadBack> = {},
): AccountReadBack {
  return {
    instanceId: pending,
    identity: {
      provider: account.provider,
      accountKey: account.key,
      organizationId: account.organizationId,
      planKind: account.planKind,
      plan: account.plan,
      loginExpiresAt: null,
    },
    registered: null,
    derivedPoolKey: AccountPoolKey.make(`${account.provider}:personal`),
    machineVerdict: "allowed",
    ...extra,
  };
}

const add: AccountSignInMode = { _tag: "add", provider: "claudeAgent", environmentId: devbox };
const again: AccountSignInMode = {
  _tag: "again",
  environmentId: devbox,
  instanceId: pending,
  accountKey: main.key,
};

function run(
  mode: AccountSignInMode,
  events: ReadonlyArray<AccountSignInEvent>,
  fleet: AccountFleet = fleetOf(main),
  from: AccountSignInStep = initialAccountSignInStep(mode),
): AccountSignInStep {
  return events.reduce((step, event) => reduceAccountSignIn(mode, step, event, fleet), from);
}

const prepared: AccountSignInEvent = { _tag: "prepared", instanceId: pending };
const authSettled: AccountSignInEvent = { _tag: "authSettled" };
const readBack = (value: AccountReadBack): AccountSignInEvent => ({
  _tag: "readBack",
  readBack: value,
});
const registryFailed = (reason: AccountRegistryErrorReason): AccountSignInEvent => ({
  _tag: "registryFailed",
  reason,
});
const reveal: AccountSignInEvent = { _tag: "revealOverride" };
const override = (boundaryOverride: boolean): AccountSignInEvent => ({
  _tag: "setBoundaryOverride",
  boundaryOverride,
});
const confirmed = (value: AccountRegistryEntry): AccountSignInEvent => ({
  _tag: "confirmed",
  entry: value,
});
const retry: AccountSignInEvent = { _tag: "retry" };

const signingIn: AccountSignInStep = { _tag: "signingIn", instanceId: pending };
const readingBack: AccountSignInStep = { _tag: "readingBack", instanceId: pending };
const confirming: AccountSignInStep = { _tag: "confirming", instanceId: pending };

describe("Add account", () => {
  it.each([
    {
      added: spare,
      known: [main, work, pro],
      defaults: {
        scope: "personal",
        label: null,
        labelOrdinal: 2,
        icon: "leaf",
        color: "#4f7ee0",
        poolKey: "claudeAgent:personal",
      },
    },
    {
      added: plus,
      known: [main, spare, work, pro],
      defaults: {
        scope: "personal",
        label: null,
        labelOrdinal: 2,
        icon: "feather",
        color: "#737a96",
        poolKey: "codex:personal",
      },
    },
  ])("walks a $added.provider sign-in to done", ({ added, known, defaults }) => {
    const mode: AccountSignInMode = {
      _tag: "add",
      provider: added.provider,
      environmentId: devbox,
    };
    const fleet = fleetOf(...known);
    const read = readBackOf(added);
    const step = (events: AccountSignInEvent[]) => run(mode, events, fleet);

    expect(step([])).toEqual({ _tag: "preparing" });
    expect(step([prepared])).toEqual(signingIn);
    expect(step([prepared, authSettled])).toEqual(readingBack);
    const confirm = {
      _tag: "confirm",
      instanceId: pending,
      readBack: read,
      defaults,
      boundaryOverride: false,
      showOverride: false,
    };
    expect(step([prepared, authSettled, readBack(read)])).toEqual(confirm);
    expect(step([prepared, authSettled, readBack(read), confirmed(added)])).toEqual({
      _tag: "done",
      entry: added,
    });
  });

  it("blocks confirm outside the machine boundary until the override is revealed and chosen", () => {
    const read = readBackOf(spare, { machineVerdict: "outsideBoundary" });
    const atConfirm = run(add, [prepared, authSettled, readBack(read)]);
    const next = (...events: AccountSignInEvent[]) => run(add, events, fleetOf(main), atConfirm);

    expect(next(confirmed(spare))).toEqual(atConfirm);
    expect(next(override(true))).toEqual(atConfirm);
    expect(next(reveal)).toEqual({ ...atConfirm, showOverride: true });
    expect(next(reveal, confirmed(spare))).toEqual({ ...atConfirm, showOverride: true });
    expect(next(reveal, override(true))).toEqual({
      ...atConfirm,
      showOverride: true,
      boundaryOverride: true,
    });
    expect(next(reveal, override(true), override(false))).toEqual({
      ...atConfirm,
      showOverride: true,
    });
    expect(next(reveal, override(true), override(false), confirmed(spare))).toEqual({
      ...atConfirm,
      showOverride: true,
    });
    expect(next(reveal, override(true), confirmed(spare))).toEqual({
      _tag: "done",
      entry: spare,
    });
  });

  it.each([
    { added: spare, known: [main] },
    { added: plus, known: [pro] },
  ])("keeps an outside-boundary $added.provider account blocked", ({ added, known }) => {
    const mode: AccountSignInMode = {
      _tag: "add",
      provider: added.provider,
      environmentId: devbox,
    };
    const fleet = fleetOf(...known);
    const read = readBackOf(added, { machineVerdict: "outsideBoundary" });
    const atConfirm = run(mode, [prepared, authSettled, readBack(read)], fleet);
    expect(atConfirm).toMatchObject({ _tag: "confirm", showOverride: false });
    expect(run(mode, [reveal, override(true), confirmed(added)], fleet, atConfirm)).toEqual({
      _tag: "done",
      entry: added,
    });
  });

  it("finishes from the confirming step", () => {
    expect(run(add, [confirmed(spare)], fleetOf(main), confirming)).toEqual({
      _tag: "done",
      entry: spare,
    });
  });

  it("ignores every event once done", () => {
    const done: AccountSignInStep = { _tag: "done", entry: spare };
    for (const event of [prepared, authSettled, retry, confirmed(main), override(true)]) {
      expect(run(add, [event], fleetOf(main), done)).toEqual(done);
    }
  });

  it("offers no override for an account inside the boundary", () => {
    const atConfirm = run(add, [prepared, authSettled, readBack(readBackOf(spare))]);
    expect(run(add, [reveal, override(true)], fleetOf(main), atConfirm)).toEqual(atConfirm);
  });
});

describe("Sign in again", () => {
  it.each([main, pro])("finishes on the same $provider account without a confirm step", (known) => {
    const mode: AccountSignInMode = { ...again, accountKey: known.key };
    expect(initialAccountSignInStep(mode)).toEqual(signingIn);
    expect(run(mode, [authSettled])).toEqual(readingBack);
    expect(run(mode, [authSettled, readBack(readBackOf(known, { registered: known }))])).toEqual({
      _tag: "done",
      entry: known,
    });
    expect(run(mode, [authSettled, readBack(readBackOf(known))])).toEqual({
      _tag: "done",
      entry: null,
    });
  });

  it.each([
    { expected: main, observed: spare },
    { expected: pro, observed: plus },
  ])("offers a new account or a retry on another $expected.provider account", (row) => {
    const mode: AccountSignInMode = { ...again, accountKey: row.expected.key };
    const mismatch = run(mode, [authSettled, readBack(readBackOf(row.observed))]);
    expect(mismatch).toEqual({
      _tag: "mismatch",
      instanceId: pending,
      observedAccountKey: row.observed.key,
    });
    expect(run(mode, [confirmed(row.observed)], fleetOf(), mismatch)).toEqual({
      _tag: "done",
      entry: row.observed,
    });
    expect(run(mode, [retry], fleetOf(), mismatch)).toEqual(signingIn);
  });
});

describe("failures", () => {
  it.each<{ reason: AccountRegistryErrorReason; retryable: boolean }>([
    { reason: "notSignedIn", retryable: true },
    { reason: "probeFailed", retryable: true },
    { reason: "identityChanged", retryable: true },
    { reason: "unsupportedLogin", retryable: false },
    { reason: "outsideMachineBoundary", retryable: false },
    { reason: "outsidePoolBoundary", retryable: false },
    { reason: "notPending", retryable: false },
    { reason: "unknownInstance", retryable: false },
    { reason: "unknownAccount", retryable: false },
    { reason: "unknownPool", retryable: false },
  ])("says whether $reason can be retried", ({ reason, retryable }) => {
    expect(run(add, [prepared, authSettled, registryFailed(reason)])).toEqual({
      _tag: "failed",
      reason,
      retryable,
      instanceId: pending,
    });
  });

  it.each<{
    name: string;
    events: AccountSignInEvent[];
    resumes: AccountSignInStep;
  }>([
    {
      name: "a failed prepare",
      events: [registryFailed("probeFailed")],
      resumes: { _tag: "preparing" },
    },
    { name: "authFailed", events: [prepared, { _tag: "authFailed" }], resumes: signingIn },
    {
      name: "notSignedIn",
      events: [prepared, authSettled, registryFailed("notSignedIn")],
      resumes: signingIn,
    },
    {
      name: "probeFailed",
      events: [prepared, authSettled, registryFailed("probeFailed")],
      resumes: readingBack,
    },
    {
      name: "identityChanged at confirm",
      events: [
        prepared,
        authSettled,
        readBack(readBackOf(spare)),
        registryFailed("identityChanged"),
      ],
      resumes: readingBack,
    },
  ])("retries from $name", ({ events, resumes }) => {
    expect(run(add, events)).toMatchObject({ _tag: "failed", retryable: true });
    expect(run(add, [...events, retry])).toEqual(resumes);
  });

  it("reports a failed sign-in as retryable", () => {
    const failed = run(again, [{ _tag: "authFailed" }]);
    expect(failed).toEqual({
      _tag: "failed",
      reason: "authFailed",
      retryable: true,
      instanceId: pending,
    });
    expect(run(again, [retry], fleetOf(main), failed)).toEqual(signingIn);
  });

  it.each<{ reason: AccountRegistryErrorReason; resumes: AccountSignInStep }>([
    { reason: "notSignedIn", resumes: signingIn },
    { reason: "probeFailed", resumes: readingBack },
    { reason: "identityChanged", resumes: readingBack },
  ])("retries a Sign in again $reason failure", ({ reason, resumes }) => {
    const failed = run(again, [authSettled, registryFailed(reason)]);
    expect(failed).toMatchObject({ _tag: "failed", reason, retryable: true });
    expect(run(again, [retry], fleetOf(main), failed)).toEqual(resumes);
  });

  it("finishes a Sign in again after a failed read back is retried", () => {
    expect(
      run(again, [
        authSettled,
        registryFailed("probeFailed"),
        retry,
        readBack(readBackOf(main, { registered: main })),
      ]),
    ).toEqual({ _tag: "done", entry: main });
  });

  it("stays failed when retry is not possible", () => {
    const failed = run(add, [prepared, authSettled, registryFailed("unsupportedLogin")]);
    expect(run(add, [retry], fleetOf(), failed)).toEqual(failed);
  });
});

it.each<{ name: string; from: AccountSignInStep; event: AccountSignInEvent }>([
  {
    name: "a second prepared",
    from: signingIn,
    event: { _tag: "prepared", instanceId: ProviderInstanceId.make("other") },
  },
  { name: "authSettled before prepared", from: { _tag: "preparing" }, event: authSettled },
  { name: "authFailed after auth settled", from: readingBack, event: { _tag: "authFailed" } },
  { name: "a read back during sign-in", from: signingIn, event: readBack(readBackOf(spare)) },
  { name: "confirmed before confirming", from: readingBack, event: confirmed(spare) },
  { name: "retry while signing in", from: signingIn, event: retry },
  {
    name: "a late registry failure after done",
    from: { _tag: "done", entry: main },
    event: registryFailed("probeFailed"),
  },
])("ignores $name", ({ from, event }) => {
  expect(reduceAccountSignIn(add, from, event, fleetOf(main))).toEqual(from);
});

describe("closing the sheet", () => {
  const atConfirm = run(add, [prepared, authSettled, readBack(readBackOf(spare))]);
  it.each<{ step: AccountSignInStep; discards: ProviderInstanceId | null }>([
    { step: { _tag: "preparing" }, discards: null },
    { step: signingIn, discards: pending },
    { step: readingBack, discards: pending },
    { step: atConfirm, discards: pending },
    { step: confirming, discards: pending },
    { step: run(add, [prepared, { _tag: "authFailed" }]), discards: pending },
    { step: run(add, [registryFailed("probeFailed")]), discards: null },
    {
      step: run(add, [prepared, authSettled, registryFailed("identityChanged")]),
      discards: pending,
    },
    {
      step: run(add, [prepared, authSettled, registryFailed("unsupportedLogin")]),
      discards: pending,
    },
    {
      step: run(add, [prepared, authSettled, readBack(readBackOf(spare)), confirmed(spare)]),
      discards: null,
    },
    { step: { _tag: "done", entry: spare }, discards: null },
  ])("names what to discard at $step._tag", ({ step, discards }) => {
    expect(discardOnClose(add, step)).toBe(discards);
    expect(discardOnClose(again, step)).toBeNull();
  });

  it("names nothing at any Sign in again step", () => {
    const mismatch = run(again, [authSettled, readBack(readBackOf(spare))]);
    expect(mismatch._tag).toBe("mismatch");
    expect(discardOnClose(again, mismatch)).toBeNull();
    expect(discardOnClose(again, initialAccountSignInStep(again))).toBeNull();
    expect(
      discardOnClose(again, run(again, [authSettled, registryFailed("probeFailed")])),
    ).toBeNull();
    expect(discardOnClose(again, run(again, [authSettled, readBack(readBackOf(main))]))).toBeNull();
  });
});

describe("classifyPastedSignIn", () => {
  it.each([
    { text: "abc123#state456", expected: { _tag: "code" } },
    {
      text: "  http://localhost:1455/auth/callback?code=abc \n",
      expected: { _tag: "callback", host: "localhost:1455" },
    },
    {
      text: "http://127.0.0.1:54545/callback?code=abc",
      expected: { _tag: "callback", host: "127.0.0.1:54545" },
    },
    { text: "http://[::1]:1455/auth/callback", expected: { _tag: "callback", host: "[::1]:1455" } },
    { text: "http://example.com/auth/callback?code=abc", expected: { _tag: "code" } },
    { text: "http://localhost.example.com/callback", expected: { _tag: "code" } },
    { text: "https://localhost:1455/auth/callback", expected: { _tag: "code" } },
    { text: "http://localhost", expected: { _tag: "callback", host: "localhost" } },
    { text: "ftp://localhost/callback", expected: { _tag: "code" } },
    { text: "http://192.168.1.5:1455/callback", expected: { _tag: "code" } },
    { text: "", expected: { _tag: "empty" } },
    { text: "  \n ", expected: { _tag: "empty" } },
  ])("reads $text", ({ text, expected }) => {
    expect(classifyPastedSignIn(text)).toEqual(expected);
  });
});
