import { useAtomValue } from "@effect/atom-react";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  AccountKey,
  AccountPoolKey,
  AccountRegistryError,
  type AccountReadBack,
  type AccountRegistryEntry,
  type AccountSignIn,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { AccountFleet, AccountFleetAccount } from "@t3tools/shared/accountRegistry";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { StrictMode, useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../../test/render";
import "../../index.css";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";

type Command = (request: {
  environmentId: EnvironmentId;
  input: Record<string, unknown>;
}) => Promise<AtomCommandResult<unknown, unknown>>;

const mocks = vi.hoisted(() => ({
  commands: {} as Record<string, Command>,
  onOpenChange: (_open: boolean) => {},
  manageable: new Set<string>(),
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label: string }) => {
    const double = mocks.commands[command.label];
    if (!double) throw new Error(`No double for ${command.label}`);
    return double;
  }) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    isReady: true,
    networkStatus: "online",
    environments: useAtomValue(environmentsAtom),
    presentationById: new Map(),
  })) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentsWithScope: ((targets: ReadonlyArray<{ environmentId: string }>) =>
    new Set(
      targets
        .map((target) => target.environmentId)
        .filter((environmentId) => mocks.manageable.has(environmentId)),
    )) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providerAuthState: ((target: {
        environmentId: EnvironmentId;
        input: { instanceId: string };
      }) => authAtom(refKey(target.environmentId, target.input.instanceId))) as never,
    },
  };
});
vi.mock(import("./providerSignInRouting"), async (original) => ({
  ...(await original()),
  readProviderAuthCallbackMode: () => "client",
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({ shell: { openExternal: async () => undefined } })) as never,
}));

import { AddAccountDialog, type AddAccountMode } from "./AddAccountDialog";

const devboxBiruk = EnvironmentId.make("devbox-biruk");
const devboxWork = EnvironmentId.make("devbox-work");
const macBook = EnvironmentId.make("macbook");
const ORGANIZATION_ID = "org-7f3a91";
const NEW_ORGANIZATION_ID = "org-new";
const personalClaude = AccountPoolKey.make("claudeAgent:personal");
const workClaude = AccountPoolKey.make(`claudeAgent:org:${ORGANIZATION_ID}`);
const personalCodex = AccountPoolKey.make("codex:personal");
const mainKey = AccountKey.make("claudeAgent:1111111111111111:none");
const spareKey = AccountKey.make("claudeAgent:2222222222222222:none");
const workKey = AccountKey.make(`claudeAgent:3333333333333333:${ORGANIZATION_ID}`);
const proKey = AccountKey.make("codex:6666666666666666:none");
const plusKey = AccountKey.make("codex:7777777777777777:none");
const newWorkKey = AccountKey.make(`claudeAgent:5555555555555555:${NEW_ORGANIZATION_ID}`);
const createdAt = DateTime.makeUnsafe("2026-12-01T10:00:00Z");

interface MachineRow {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: string };
}
const allMachines: ReadonlyArray<MachineRow> = [
  { environmentId: devboxBiruk, label: "devbox · biruk", connection: { phase: "connected" } },
  { environmentId: devboxWork, label: "devbox · work", connection: { phase: "connected" } },
  { environmentId: macBook, label: "MacBook", connection: { phase: "connected" } },
];
const environmentsAtom = Atom.make<ReadonlyArray<MachineRow>>(allMachines).pipe(Atom.keepAlive);

// Servers name their own instances, so one id can exist on two machines at once.
const refKey = (environmentId: EnvironmentId, instanceId: string) =>
  `${environmentId}|${instanceId}`;
const instanceOfKey = (key: string) => key.slice(key.indexOf("|") + 1);

function idle(instanceId: string): ProviderAuthState {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    interaction: null,
  };
}
const authAtom = Atom.family((key: string) =>
  Atom.make(AsyncResult.success<ProviderAuthState, never>(idle(instanceOfKey(key)))).pipe(
    Atom.keepAlive,
  ),
);

function entry(overrides: Partial<AccountRegistryEntry> & Pick<AccountRegistryEntry, "key">) {
  return {
    provider: "claudeAgent",
    organizationId: null,
    planKind: "individual",
    plan: "max",
    scope: "personal",
    label: null,
    icon: "house",
    color: "#9a5bd8",
    poolOverride: null,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  } satisfies AccountRegistryEntry;
}
function signIn(
  accountKey: AccountKey,
  environmentId: EnvironmentId,
  instance: string,
  status: AccountSignIn["status"] = "signedIn",
) {
  return {
    instanceId: ProviderInstanceId.make(instance),
    accountKey,
    origin: "adopted" as const,
    status,
    mismatchKind: status === "mismatch" ? ("otherOrganization" as const) : null,
    observedAccountKey: accountKey,
    loginExpiresAt: null,
    boundaryOverride: false,
    eligibleForAutomatic: status === "signedIn" || status === "expiring",
    checkedAt: null,
    environmentId,
  };
}
const accounts: ReadonlyArray<AccountFleetAccount> = [
  {
    ...entry({ key: mainKey, label: "Main", icon: "house", color: "#9a5bd8" }),
    signIns: [signIn(mainKey, devboxBiruk, "claudeAgent")],
  },
  {
    ...entry({
      key: spareKey,
      label: "Spare",
      icon: "leaf",
      color: "#4f7ee0",
      createdAt: DateTime.makeUnsafe("2026-12-02T10:00:00Z"),
    }),
    signIns: [signIn(spareKey, devboxBiruk, "claudeAgent_account_1")],
  },
  {
    ...entry({
      key: workKey,
      organizationId: ORGANIZATION_ID,
      planKind: "organization",
      plan: "team",
      scope: "work",
      label: "Work",
      icon: "briefcase",
      color: "#c2569a",
    }),
    signIns: [
      signIn(workKey, devboxWork, "claudeAgent"),
      signIn(workKey, macBook, "claudeAgent", "mismatch"),
    ],
  },
  {
    ...entry({
      key: proKey,
      provider: "codex",
      plan: "pro",
      label: "Pro",
      icon: "zap",
      color: "#1597a6",
    }),
    signIns: [signIn(proKey, devboxBiruk, "codex")],
  },
  {
    ...entry({
      key: plusKey,
      provider: "codex",
      plan: "plus",
      label: "Plus",
      icon: "feather",
      color: "#737a96",
    }),
    signIns: [signIn(plusKey, devboxBiruk, "codex_account_1", "expired")],
  },
];
const pool = (key: AccountPoolKey, provider: "claudeAgent" | "codex", keys: AccountKey[]) => ({
  key,
  provider,
  scope: key.includes(":org:") ? ("work" as const) : ("personal" as const),
  organizationId: key.includes(":org:") ? ORGANIZATION_ID : null,
  name: null,
  nameUpdatedAt: null,
  accountKeys: keys,
});
const fleet: AccountFleet = {
  machines: [
    { environmentId: devboxBiruk, machineScope: "personal" },
    { environmentId: devboxWork, machineScope: "work" },
    { environmentId: macBook, machineScope: "work" },
  ],
  accounts,
  pools: [
    pool(personalClaude, "claudeAgent", [mainKey, spareKey]),
    pool(workClaude, "claudeAgent", [workKey]),
    pool(personalCodex, "codex", [proKey, plusKey]),
  ],
};

function readBackFor(
  instanceId: string,
  accountKey: AccountKey,
  overrides: Partial<AccountReadBack> = {},
): AccountReadBack {
  const organization = accountKey.endsWith(":none") ? null : accountKey.split(":")[2]!;
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    identity: {
      provider: "claudeAgent",
      accountKey,
      organizationId: organization,
      planKind: organization === null ? "individual" : "organization",
      plan: organization === null ? "max" : "team",
      loginExpiresAt: null,
    },
    registered: null,
    derivedPoolKey:
      organization === null
        ? personalClaude
        : AccountPoolKey.make(`claudeAgent:org:${organization}`),
    machineVerdict: "allowed",
    ...overrides,
  };
}

const success = <A,>(value: A) => AsyncResult.success(value) as AtomCommandResult<unknown, unknown>;
const failure = (reason: AccountRegistryError["reason"], message: string) =>
  AsyncResult.failure(
    Cause.fail(new AccountRegistryError({ reason, message })),
  ) as AtomCommandResult<unknown, unknown>;

interface Call {
  readonly environmentId: EnvironmentId;
  readonly input: Record<string, unknown>;
}

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/**
 * Doubles that act like one machine's registry and CLI sign-in. Each refuses arguments that do
 * not match what that machine knows, the way the server would.
 */
function setup(
  options: {
    readonly manageable?: ReadonlyArray<EnvironmentId>;
    readonly claudeRedirect?: "loopback" | "none";
    readonly hideStartedFlow?: boolean;
  } = {},
) {
  const calls: Record<string, Call[]> = {};
  const readBacks = new Map<string, AccountReadBack>();
  const prepared = new Map<string, { environmentId: EnvironmentId; provider: string }>();
  const counters = new Map<EnvironmentId, number>();
  const flows = new Map<string, { flowId: string; provider: string }>();
  const touched = new Set<string>();
  const gates = {
    cancel: [] as Array<Promise<void>>,
    prepare: [] as Array<Promise<void>>,
    start: [] as Array<Promise<void>>,
  };
  const prepareFailures: string[] = [];
  let flowCounter = 0;
  const opened: boolean[] = [];
  const known = (key: string) =>
    prepared.has(key) || instanceOfKey(key) === "claudeAgent" || instanceOfKey(key) === "codex";
  const providerOf = (key: string) =>
    prepared.get(key)?.provider ??
    (instanceOfKey(key).startsWith("codex") ? "codex" : "claudeAgent");
  const setAuth = (key: string, state: Partial<ProviderAuthState>) => {
    touched.add(key);
    appAtomRegistry.set(
      authAtom(key),
      AsyncResult.success({ ...idle(instanceOfKey(key)), ...state }),
    );
  };
  const record = (name: string, call: Call) => {
    (calls[name] ??= []).push(call);
  };

  mocks.manageable = new Set(options.manageable ?? allMachines.map((m) => m.environmentId));
  mocks.onOpenChange = (open) => opened.push(open);
  appAtomRegistry.set(environmentsAtom, allMachines);
  mocks.commands = {
    "environment-data:accounts.prepareSignIn": async (call) => {
      record("prepare", call);
      const provider = call.input.provider as string;
      if (!allMachines.some((machine) => machine.environmentId === call.environmentId))
        return failure("unknownInstance", "No such machine.");
      if (provider !== "claudeAgent" && provider !== "codex")
        return failure("unsupportedLogin", "Unsupported provider.");
      await gates.prepare.shift();
      const refusal = prepareFailures.shift();
      if (refusal) return failure("probeFailed", refusal);
      const count = (counters.get(call.environmentId) ?? 1) + 1;
      counters.set(call.environmentId, count);
      const instanceId = `${provider}_account_${count}`;
      prepared.set(refKey(call.environmentId, instanceId), {
        environmentId: call.environmentId,
        provider,
      });
      return success({
        instanceId: ProviderInstanceId.make(instanceId),
        homePath: `/home/biruk/.t3/accounts/homes/${instanceId}`,
      });
    },
    "environment-data:accounts.readBack": async (call) => {
      record("readBack", call);
      const key = refKey(call.environmentId, call.input.instanceId as string);
      const back = readBacks.get(key);
      return back ? success(back) : failure("notSignedIn", "This login is not signed in.");
    },
    "environment-data:accounts.confirm": async (call) => {
      record("confirm", call);
      const back = readBacks.get(refKey(call.environmentId, call.input.instanceId as string));
      if (!back || back.identity.accountKey !== call.input.accountKey)
        return failure("identityChanged", "The login changed.");
      if (back.machineVerdict === "outsideBoundary" && !call.input.boundaryOverride)
        return failure("outsideMachineBoundary", "This machine does not hold that account.");
      return success(
        entry({
          key: back.identity.accountKey,
          label: call.input.label as string | null,
          icon: call.input.icon as AccountRegistryEntry["icon"],
          color: call.input.color as string,
          plan: back.identity.plan,
          planKind: back.identity.planKind,
          organizationId: back.identity.organizationId,
          scope: (call.input.poolKey as string).includes(":org:") ? "work" : "personal",
          poolOverride: call.input.poolOverride ? (call.input.poolKey as AccountPoolKey) : null,
        }),
      );
    },
    "environment-data:accounts.discardSignIn": async (call) => {
      record("discard", call);
      return prepared.has(refKey(call.environmentId, call.input.instanceId as string))
        ? success(undefined)
        : failure("notPending", "This instance has no pending sign-in.");
    },
    "environment-data:accounts.resolveMismatch": async (call) => {
      record("resolveMismatch", call);
      const back = readBacks.get(refKey(call.environmentId, call.input.instanceId as string));
      return back && call.input.resolution === "registerAsNew"
        ? success(entry({ key: back.identity.accountKey }))
        : failure("unknownInstance", "Unknown instance.");
    },
    "environment-data:accounts.renamePool": async () => failure("unknownPool", "Unused."),
    "environment-data:provider:auth-start": async (call) => {
      record("start", call);
      await gates.start.shift();
      const instanceId = call.input.instanceId as string;
      const key = refKey(call.environmentId, instanceId);
      if (!known(key)) return failure("unknownInstance", "Unknown instance.");
      flowCounter += 1;
      const flowId = `flow-${flowCounter}`;
      const provider = providerOf(key);
      flows.set(key, { flowId, provider });
      const interaction: ProviderAuthState["interaction"] =
        provider === "codex" && call.input.callbackMode === "client"
          ? {
              type: "deviceCode",
              id: "device",
              url: "https://auth.openai.com/codex/device",
              userCode: "QX7M-4KD2",
            }
          : provider === "codex"
            ? {
                type: "browser",
                id: "browser",
                url: "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback",
                requiresConsent: false,
                acceptsCallback: true,
              }
            : {
                type: "browser",
                id: flowId,
                url:
                  options.claudeRedirect === "none" && call.input.callbackMode === "client"
                    ? "https://claude.ai/oauth/authorize?code=true"
                    : "https://claude.ai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback",
                requiresConsent: false,
                acceptsCallback: true,
              };
      const state = { phase: "waiting" as const, flowId, interaction };
      if (!options.hideStartedFlow) setAuth(key, state);
      return success({ ...idle(instanceId), ...state });
    },
    "environment-data:provider:auth-complete": async (call) => {
      record("complete", call);
      const key = refKey(call.environmentId, call.input.instanceId as string);
      if (flows.get(key)?.flowId !== call.input.flowId)
        return failure("notPending", "That sign-in already ended.");
      setAuth(key, { phase: "verifying", flowId: call.input.flowId as string });
      return success(undefined);
    },
    "environment-data:provider:auth-cancel": async (call) => {
      record("cancel", call);
      await gates.cancel.shift();
      const key = refKey(call.environmentId, call.input.instanceId as string);
      if (flows.get(key)?.flowId !== call.input.flowId)
        return failure("notPending", "That sign-in already ended.");
      setAuth(key, { phase: "cancelled", flowId: call.input.flowId as string });
      return success(undefined);
    },
  };

  return {
    calls: (name: string) => calls[name] ?? [],
    opened,
    setReadBack: (
      instanceId: string,
      back: AccountReadBack,
      environmentId: EnvironmentId = devboxBiruk,
    ) => readBacks.set(refKey(environmentId, instanceId), back),
    prepareFailures,
    startElsewhere: (instanceId: string, environmentId: EnvironmentId = devboxBiruk) => {
      const key = refKey(environmentId, instanceId);
      flowCounter += 1;
      const flowId = `flow-${flowCounter}`;
      flows.set(key, { flowId, provider: providerOf(key) });
      return act(() =>
        setAuth(key, {
          phase: "waiting",
          flowId,
          interaction: {
            type: "browser",
            id: flowId,
            url: "https://claude.ai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback",
            requiresConsent: false,
            acceptsCallback: true,
          },
        }),
      );
    },
    holdPrepare: () => {
      const held = gate();
      gates.prepare.push(held.opened);
      return held.open;
    },
    holdStart: () => {
      const held = gate();
      gates.start.push(held.opened);
      return held.open;
    },
    holdCancel: () => {
      const held = gate();
      gates.cancel.push(held.opened);
      return held.open;
    },
    flowOf: (instanceId: string, environmentId: EnvironmentId = devboxBiruk) =>
      flows.get(refKey(environmentId, instanceId))?.flowId ?? null,
    succeed: (instanceId: string, environmentId: EnvironmentId = devboxBiruk) => {
      const key = refKey(environmentId, instanceId);
      return act(() => setAuth(key, { phase: "succeeded", flowId: flows.get(key)!.flowId }));
    },
    fail: (instanceId: string, environmentId: EnvironmentId = devboxBiruk) => {
      const key = refKey(environmentId, instanceId);
      return act(() =>
        setAuth(key, {
          phase: "failed",
          flowId: flows.get(key)!.flowId,
          message: "The sign-in did not finish.",
        }),
      );
    },
    resetAuth: (instanceId: string, environmentId: EnvironmentId = devboxBiruk) =>
      act(() => setAuth(refKey(environmentId, instanceId), {})),
    disconnect: (environmentId: EnvironmentId) =>
      act(() =>
        appAtomRegistry.set(
          environmentsAtom,
          allMachines.map((machine) =>
            machine.environmentId === environmentId
              ? { ...machine, connection: { phase: "disconnected" } }
              : machine,
          ),
        ),
      ),
    [Symbol.dispose]: () => {
      for (const key of touched)
        appAtomRegistry.set(authAtom(key), AsyncResult.success(idle(instanceOfKey(key))));
      appAtomRegistry.set(environmentsAtom, allMachines);
    },
  };
}

function Owner({
  mode,
  fleet: shownFleet = fleet,
}: {
  readonly mode: AddAccountMode;
  readonly fleet?: AccountFleet;
}) {
  const [open, setOpen] = useState(true);
  return (
    <AppAtomRegistryProvider>
      <AddAccountDialog
        open={open}
        mode={mode}
        fleet={shownFleet}
        onOpenChange={(next) => {
          mocks.onOpenChange(next);
          setOpen(next);
        }}
      />
    </AppAtomRegistryProvider>
  );
}

const dialog = () => page.getByRole("dialog");
const button = (name: string) => dialog().getByRole("button", { name, exact: true });

async function expectNothingPrivate() {
  const text = dialog().element().textContent ?? "";
  expect(text).not.toContain(ORGANIZATION_ID);
  expect(text).not.toContain(NEW_ORGANIZATION_ID);
  expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
}

const instance = "claudeAgent_account_2";
const workOnMacBook = {
  kind: "signInElsewhere",
  accountKey: workKey,
  environmentId: macBook,
} as const;

const toSignIn = () => expect.element(button("Open claude.ai")).toBeVisible();

describe("AddAccountDialog", () => {
  it("forwards a pasted localhost address to the machine running the sign-in", async () => {
    using harness = setup();
    await using _screen = await render(<Owner mode={workOnMacBook} />);
    await toSignIn();

    const address = "http://localhost/callback?code=abc&state=xyz";
    await userEvent.fill(
      dialog().getByLabelText("Paste the code, or the address the browser ended on"),
      address,
    );
    await expect
      .element(dialog().getByText("Callback link · finishing sign-in on MacBook"))
      .toBeVisible();
    expect(harness.calls("complete")).toEqual([
      {
        environmentId: macBook,
        input: {
          instanceId: instance,
          flowId: harness.flowOf(instance, macBook),
          callbackUrl: address,
        },
      },
    ]);
    await harness.succeed(instance, macBook);
    await expect
      .element(dialog().getByText("Callback link · finishing sign-in on MacBook"))
      .not.toBeInTheDocument();
  });

  it("sends a pasted code only on Continue, without the callback line", async () => {
    using harness = setup();
    await using _screen = await render(<Owner mode={workOnMacBook} />);
    await toSignIn();

    await userEvent.fill(
      dialog().getByLabelText("Paste the code, or the address the browser ended on"),
      "abc123#state",
    );
    expect(harness.calls("complete")).toEqual([]);
    await userEvent.click(button("Continue"));
    await vi.waitFor(() =>
      expect(harness.calls("complete")).toEqual([
        {
          environmentId: macBook,
          input: {
            instanceId: instance,
            flowId: harness.flowOf(instance, macBook),
            callbackUrl: "abc123#state",
          },
        },
      ]),
    );
    await expect.element(dialog().getByText(/Callback link/)).not.toBeInTheDocument();
  });

  it("discards the sign-in it created once when closed", async () => {
    using harness = setup();
    await using _screen = await render(<Owner mode={workOnMacBook} />);
    await toSignIn();

    await userEvent.click(dialog().getByRole("button", { name: "Close" }));
    await vi.waitFor(() =>
      expect(harness.calls("discard")).toEqual([
        { environmentId: macBook, input: { instanceId: instance } },
      ]),
    );
    expect(harness.opened).toEqual([false]);
  });

  it("shows that the machine is not connected and closes without reaching it", async () => {
    using harness = setup();
    await using _screen = await render(
      <Owner
        mode={{
          kind: "signInAgain",
          environmentId: macBook,
          instanceId: ProviderInstanceId.make("claudeAgent"),
          accountKey: workKey,
        }}
      />,
    );
    await expect.element(button("Open claude.ai")).toBeVisible();

    await harness.disconnect(macBook);
    await expect.element(dialog().getByText("MacBook is not connected.")).toBeVisible();
    await userEvent.click(button("Cancel"));
    expect(harness.opened).toEqual([false]);
    expect(harness.calls("discard")).toEqual([]);
  });

  it("discards a sign-in whose start finishes after the dialog was closed", async () => {
    using harness = setup();
    const finishPrepare = harness.holdPrepare();
    await using _screen = await render(<Owner mode={workOnMacBook} />);

    await expect.element(dialog().getByText("Starting sign-in…")).toBeVisible();
    await userEvent.click(dialog().getByRole("button", { name: "Close" }));
    expect(harness.opened).toEqual([false]);
    expect(harness.calls("discard")).toEqual([]);

    finishPrepare();
    await vi.waitFor(() =>
      expect(harness.calls("discard")).toEqual([
        { environmentId: macBook, input: { instanceId: instance } },
      ]),
    );
  });

  it("shows a dropped machine on its own row and keeps the other rows usable", async () => {
    using harness = setup();
    await using _screen = await render(
      <Owner mode={{ kind: "signInElsewhere", accountKey: spareKey }} />,
    );

    await userEvent.click(button("Sign in there anyway…"));
    await userEvent.click(button("Sign in on MacBook anyway"));
    await expect.element(button("Open claude.ai")).toBeVisible();

    await harness.disconnect(macBook);
    await expect.element(dialog().getByText("MacBook is not connected.")).toBeVisible();
    await expect.element(button("Open claude.ai")).not.toBeInTheDocument();
    await expect.element(button("Sign in on devbox · work anyway")).toBeVisible();
    await expect.element(button("Done")).toBeVisible();
  });

  it("settles a failed start or read-back on its message with Try again", async () => {
    using harness = setup();
    harness.prepareFailures.push("MacBook could not make the folder.");
    await using _screen = await render(<Owner mode={workOnMacBook} />);

    await expect.element(dialog().getByText("MacBook could not make the folder.")).toBeVisible();
    await userEvent.click(button("Try again"));
    await userEvent.click(button("Sign in on MacBook"));
    await expect.element(button("Open claude.ai")).toBeVisible();
    expect(harness.calls("prepare")).toHaveLength(2);

    await harness.succeed(instance, macBook);
    await expect.element(dialog().getByText("This login is not signed in.")).toBeVisible();
    harness.setReadBack(instance, readBackFor(instance, workKey), macBook);
    await userEvent.click(button("Try again"));
    await expect.element(button("Open claude.ai")).toBeVisible();
    await harness.succeed(instance, macBook);
    await expect.element(dialog().getByText("Signed in just now")).toBeVisible();
    expect(harness.calls("readBack")).toHaveLength(2);
  });

  it("confirms the same account on another machine, and discards a different one on Done", async () => {
    using harness = setup();
    const withoutWorkOnDevbox: AccountFleet = {
      ...fleet,
      accounts: fleet.accounts.map((account) =>
        account.key === workKey ? { ...account, signIns: [] } : account,
      ),
    };
    await using _screen = await render(<Owner mode={workOnMacBook} fleet={withoutWorkOnDevbox} />);
    harness.setReadBack(instance, readBackFor(instance, workKey), macBook);
    harness.setReadBack(instance, readBackFor(instance, newWorkKey), devboxWork);

    await expect.element(button("Open claude.ai")).toBeVisible();
    await harness.succeed(instance, macBook);
    await expect.element(dialog().getByText("Signed in just now")).toBeVisible();
    expect(harness.calls("confirm")).toEqual([
      {
        environmentId: macBook,
        input: {
          instanceId: instance,
          accountKey: workKey,
          label: "Work",
          icon: "briefcase",
          color: "#c2569a",
          poolKey: workClaude,
          poolOverride: false,
          boundaryOverride: false,
        },
      },
    ]);

    await userEvent.click(button("Sign in on devbox · work"));
    await expect.element(button("Open claude.ai")).toBeVisible();
    await harness.succeed(instance, devboxWork);
    await expect.element(dialog().getByText("Signed in to a different account")).toBeVisible();
    expect(harness.calls("confirm")).toHaveLength(1);

    await expectNothingPrivate();
    await userEvent.click(button("Done"));
    await vi.waitFor(() =>
      expect(harness.calls("discard")).toEqual([
        { environmentId: devboxWork, input: { instanceId: instance } },
      ]),
    );
  });

  it("offers machines outside a personal account's boundary only after Sign in there anyway", async () => {
    using harness = setup();
    await using _screen = await render(
      <Owner mode={{ kind: "signInElsewhere", accountKey: mainKey }} />,
    );

    await expect.element(dialog().getByText("Main · Max")).toBeVisible();
    await expect.element(button("Sign in on MacBook anyway")).not.toBeInTheDocument();
    await userEvent.click(button("Sign in there anyway…"));
    await expect
      .element(
        dialog().getByText(
          "Its login would sit on work machines, where your employer may be able to read it. Work threads still never use it.",
        ),
      )
      .toBeVisible();
    harness.setReadBack(instance, readBackFor(instance, mainKey), macBook);
    await userEvent.click(button("Sign in on MacBook anyway"));
    await expect.element(button("Open claude.ai")).toBeVisible();
    await harness.succeed(instance, macBook);
    await vi.waitFor(() => expect(harness.calls("confirm")).toHaveLength(1));
    expect(harness.calls("confirm")[0]).toEqual({
      environmentId: macBook,
      input: {
        instanceId: instance,
        accountKey: mainKey,
        label: "Main",
        icon: "house",
        color: "#9a5bd8",
        poolKey: personalClaude,
        poolOverride: false,
        boundaryOverride: true,
      },
    });
    await expect.element(dialog().getByText("Signed in just now")).toBeVisible();
  });

  it("starts the sign-in on the machine the caller named, with the override already accepted", async () => {
    using harness = setup();
    await using _screen = await render(
      <Owner
        mode={{
          kind: "signInElsewhere",
          accountKey: mainKey,
          environmentId: macBook,
          boundaryOverride: true,
        }}
      />,
    );

    await expect.element(button("Open claude.ai")).toBeVisible();
    expect(harness.calls("prepare")).toEqual([
      { environmentId: macBook, input: { provider: "claudeAgent" } },
    ]);
    harness.setReadBack(instance, readBackFor(instance, mainKey), macBook);
    await harness.succeed(instance, macBook);
    await vi.waitFor(() => expect(harness.calls("confirm")).toHaveLength(1));
    expect(harness.calls("confirm")[0]).toMatchObject({
      environmentId: macBook,
      input: { instanceId: instance, accountKey: mainKey, boundaryOverride: true },
    });
  });

  it("starts nothing on a machine outside the boundary when the caller gave no override", async () => {
    using harness = setup();
    await using _screen = await render(
      <Owner mode={{ kind: "signInElsewhere", accountKey: mainKey, environmentId: macBook }} />,
    );

    await expect.element(button("Sign in there anyway…")).toBeVisible();
    await expect.element(button("Open claude.ai")).not.toBeInTheDocument();
    expect(harness.calls("prepare")).toEqual([]);
  });

  it("offers no sign-in on a machine whose account policy has not loaded", async () => {
    using harness = setup();
    const withoutMacBook: AccountFleet = {
      ...fleet,
      machines: fleet.machines.filter((machine) => machine.environmentId !== macBook),
    };
    await using _screen = await render(
      <Owner mode={{ kind: "signInElsewhere", accountKey: workKey }} fleet={withoutMacBook} />,
    );

    await expect.element(dialog().getByText("Account policy not loaded yet")).toBeVisible();
    await expect.element(button("Sign in on MacBook")).not.toBeInTheDocument();
    await userEvent.click(button("Sign in there anyway…"));
    await expect.element(button("Sign in on devbox · biruk anyway")).toBeVisible();
    await expect.element(button("Sign in on MacBook anyway")).not.toBeInTheDocument();
    await expect.element(dialog().getByText(/MacBook holds/)).not.toBeInTheDocument();
    expect(harness.calls("prepare")).toEqual([]);
  });

  it("preserves an attempt but hides retry while the machine's policy is unavailable", async () => {
    using harness = setup();
    const mode = { kind: "signInElsewhere", accountKey: workKey } as const;
    const withoutMacBook: AccountFleet = {
      ...fleet,
      machines: fleet.machines.filter((machine) => machine.environmentId !== macBook),
    };
    harness.setReadBack(instance, readBackFor(instance, newWorkKey), macBook);
    await using screen = await render(<Owner mode={mode} />);

    await userEvent.click(button("Sign in on MacBook"));
    await expect.element(button("Open claude.ai")).toBeVisible();
    await screen.rerender(<Owner mode={mode} fleet={withoutMacBook} />);
    await expect.element(button("Open claude.ai")).toBeVisible();
    expect(harness.calls("start")).toHaveLength(1);
    expect(harness.calls("cancel")).toEqual([]);

    await harness.succeed(instance, macBook);
    await expect.element(dialog().getByText("Signed in to a different account")).toBeVisible();
    await expect.element(button("Try again")).not.toBeInTheDocument();
    await expect.element(dialog().getByText("Account policy not loaded yet")).toBeVisible();
    await expect.element(button("Sign in on MacBook")).not.toBeInTheDocument();
    await expect.element(button("Sign in on MacBook anyway")).not.toBeInTheDocument();

    await screen.rerender(<Owner mode={mode} />);
    await expect.element(button("Try again")).toBeVisible();
  });

  it("restarts a Codex device sign-in in callback mode to paste the address instead", async () => {
    using harness = setup();
    // The desktop shell opens links itself, so no reserved browser tab opens during the test.
    using _bridge = stubGlobal("desktopBridge", {});
    await using _screen = await render(
      <Owner
        mode={{
          kind: "signInElsewhere",
          accountKey: proKey,
          environmentId: macBook,
          boundaryOverride: true,
        }}
      />,
    );

    await expect.element(dialog().getByText("QX7M-4KD2")).toBeVisible();
    await expect.element(button("Open auth.openai.com/codex/device")).toBeVisible();
    const codexInstance = "codex_account_2";
    const deviceFlow = harness.flowOf(codexInstance, macBook);
    await userEvent.click(button("Browser ended on localhost:1455? Paste the address instead"));
    await expect.element(dialog().getByLabelText("Address the browser ended on")).toBeVisible();
    expect(harness.calls("cancel")).toEqual([
      { environmentId: macBook, input: { instanceId: codexInstance, flowId: deviceFlow } },
    ]);
    expect(harness.calls("start").map((call) => call.input.callbackMode)).toEqual([
      "client",
      "server",
    ]);
  });

  it("restarts a remote Claude sign-in in callback mode to paste the address instead", async () => {
    using harness = setup({ claudeRedirect: "none" });
    using _bridge = stubGlobal("desktopBridge", {});
    await using _screen = await render(<Owner mode={workOnMacBook} />);

    await toSignIn();
    await expect.element(dialog().getByLabelText("Paste the code", { exact: true })).toBeVisible();
    const codeFlow = harness.flowOf(instance, macBook);
    await userEvent.click(button("Browser ended on localhost? Paste the address instead"));
    await expect.element(dialog().getByLabelText("Address the browser ended on")).toBeVisible();
    await expect.element(dialog().getByText(/copy its address from the address bar/)).toBeVisible();
    expect(harness.calls("cancel")).toEqual([
      { environmentId: macBook, input: { instanceId: instance, flowId: codeFlow } },
    ]);
    expect(harness.calls("start").map((call) => call.input.callbackMode)).toEqual([
      "client",
      "server",
    ]);
  });

  it("offers the paste-address switch and the code label again when a failed paste attempt is retried", async () => {
    using harness = setup({ claudeRedirect: "none" });
    using _bridge = stubGlobal("desktopBridge", {});
    await using _screen = await render(<Owner mode={workOnMacBook} />);

    await toSignIn();
    await userEvent.click(button("Browser ended on localhost? Paste the address instead"));
    await expect.element(dialog().getByLabelText("Address the browser ended on")).toBeVisible();
    await harness.fail(instance, macBook);
    await userEvent.click(button("Try again"));

    await expect.element(dialog().getByLabelText("Paste the code", { exact: true })).toBeVisible();
    await expect
      .element(button("Browser ended on localhost? Paste the address instead"))
      .toBeVisible();
    expect(harness.calls("start").map((call) => call.input.callbackMode)).toEqual([
      "client",
      "server",
      "client",
    ]);
  });

  it("stops the Claude paste-address restart when policy disappears during cancellation", async () => {
    using harness = setup({ claudeRedirect: "none" });
    const mode = { kind: "signInElsewhere", accountKey: workKey } as const;
    const withoutMacBook: AccountFleet = {
      ...fleet,
      machines: fleet.machines.filter((machine) => machine.environmentId !== macBook),
    };
    await using screen = await render(<Owner mode={mode} />);
    const close = vi.fn();
    using _open = stubGlobal("open", () => ({ close, location: { href: "" }, opener: window }));
    const releaseCancel = harness.holdCancel();

    await userEvent.click(button("Sign in on MacBook"));
    await userEvent.click(button("Browser ended on localhost? Paste the address instead"));
    expect(harness.calls("cancel")).toHaveLength(1);
    expect(harness.calls("start")).toHaveLength(1);
    await screen.rerender(<Owner mode={mode} fleet={withoutMacBook} />);
    await expect.element(dialog().getByText("Account policy not loaded yet")).toBeVisible();

    await act(releaseCancel);
    expect(harness.calls("start")).toHaveLength(1);
    expect(close).toHaveBeenCalledOnce();
    await expect.element(dialog().getByText("The sign-in did not finish.")).toBeVisible();
  });

  it("returns a running sign-in to the override prompt when its machine moves outside the boundary", async () => {
    using harness = setup({ claudeRedirect: "none" });
    const mode = { kind: "signInElsewhere", accountKey: workKey } as const;
    const macBookNowPersonal: AccountFleet = {
      ...fleet,
      machines: fleet.machines.map((machine) =>
        machine.environmentId === macBook
          ? { ...machine, machineScope: "personal" as const }
          : machine,
      ),
    };
    await using screen = await render(<Owner mode={mode} />);

    await userEvent.click(button("Sign in on MacBook"));
    await expect
      .element(button("Browser ended on localhost? Paste the address instead"))
      .toBeVisible();
    await screen.rerender(<Owner mode={mode} fleet={macBookNowPersonal} />);
    await userEvent.click(button("Sign in there anyway…"));

    await expect.element(button("Sign in on MacBook anyway")).toBeVisible();
    await expect
      .element(button("Browser ended on localhost? Paste the address instead"))
      .not.toBeInTheDocument();
    expect(harness.calls("start")).toHaveLength(1);
  });

  it("gives two machines their own sign-in when both name it claudeAgent_account_2", async () => {
    using harness = setup();
    await using _screen = await render(
      <Owner mode={{ kind: "signInElsewhere", accountKey: mainKey }} />,
    );

    await userEvent.click(button("Sign in there anyway…"));
    await userEvent.click(button("Sign in on MacBook anyway"));
    await userEvent.click(button("Sign in on devbox · work anyway"));
    await vi.waitFor(() =>
      expect(harness.calls("start").map((call) => call.environmentId)).toEqual([
        macBook,
        devboxWork,
      ]),
    );

    await userEvent.click(dialog().getByRole("button", { name: "Close" }));
    await vi.waitFor(() =>
      expect(harness.calls("discard")).toEqual([
        { environmentId: macBook, input: { instanceId: instance } },
        { environmentId: devboxWork, input: { instanceId: instance } },
      ]),
    );
  });

  it("discards its pending sign-in when it unmounts without Close", async () => {
    using harness = setup();
    const screen = await render(<Owner mode={workOnMacBook} />);
    await toSignIn();

    await screen.unmount();
    await vi.waitFor(() =>
      expect(harness.calls("discard")).toEqual([
        { environmentId: macBook, input: { instanceId: instance } },
      ]),
    );
  });

  it("keeps a prepared sign-in under React StrictMode's simulated unmount", async () => {
    using harness = setup();
    await using screen = await render(null, { router: false });
    await screen.rerender(
      <StrictMode>
        <Owner mode={workOnMacBook} />
      </StrictMode>,
    );
    await toSignIn();

    expect(harness.calls("discard")).toEqual([]);
    await expect.element(button("Open claude.ai")).toBeVisible();
  });

  it("judges a moved account's machines by its own plan, not its pool override", async () => {
    using harness = setup();
    const movedKey = AccountKey.make("claudeAgent:8888888888888888:none");
    const moved: AccountFleetAccount = {
      ...entry({
        key: movedKey,
        label: "Moved",
        scope: "work",
        poolOverride: workClaude,
        icon: "leaf",
        color: "#e0a040",
      }),
      signIns: [signIn(movedKey, devboxWork, "claudeAgent_account_1")],
    };
    const movedFleet: AccountFleet = {
      ...fleet,
      accounts: [...accounts, moved],
      pools: fleet.pools.map((candidate) =>
        candidate.key === workClaude
          ? { ...candidate, accountKeys: [...candidate.accountKeys, movedKey] }
          : candidate,
      ),
    };
    await using _screen = await render(
      <Owner mode={{ kind: "signInElsewhere", accountKey: movedKey }} fleet={movedFleet} />,
    );

    await expect.element(button("Sign in on devbox · biruk")).toBeVisible();
    await expect.element(button("Sign in on MacBook")).not.toBeInTheDocument();
    await expect
      .element(
        dialog().getByText(
          "MacBook holds work accounts only, so Personal Claude is not offered there.",
        ),
      )
      .toBeVisible();
    await userEvent.click(button("Sign in there anyway…"));
    await expect
      .element(
        dialog().getByText(
          "Its login would sit on work machines, where your employer may be able to read it. Work threads still never use it.",
        ),
      )
      .toBeVisible();
    await expect.element(button("Sign in on MacBook anyway")).toBeVisible();
    expect(harness.calls("prepare")).toEqual([]);
  });

  it("asks for the code only when the sign-in does not end on a localhost page", async () => {
    using harness = setup({ claudeRedirect: "none" });
    await using _screen = await render(<Owner mode={workOnMacBook} />);
    await toSignIn();

    const field = dialog().getByLabelText("Paste the code", { exact: true });
    await expect.element(field).toBeVisible();
    await expect
      .element(
        dialog().getByText(
          "If the page didn't load (localhost:…), copy its address from the address bar.",
        ),
      )
      .not.toBeInTheDocument();
    await userEvent.fill(field, "http://localhost/callback?code=abc&state=xyz");
    expect(harness.calls("complete")).toEqual([]);
  });

  it("waits for Continue on a pasted address that carries no code", async () => {
    using harness = setup();
    await using _screen = await render(<Owner mode={workOnMacBook} />);
    await toSignIn();

    await userEvent.fill(
      dialog().getByLabelText("Paste the code, or the address the browser ended on"),
      "http://localhost/callback?code=&state=xyz",
    );
    expect(harness.calls("complete")).toEqual([]);
  });

  it("confirms Sign in again without further steps when it is the same account", async () => {
    using harness = setup();
    const workInstance = "claudeAgent";
    harness.setReadBack(workInstance, readBackFor(workInstance, workKey), macBook);
    await using _screen = await render(
      <Owner
        mode={{
          kind: "signInAgain",
          environmentId: macBook,
          instanceId: ProviderInstanceId.make(workInstance),
          accountKey: workKey,
        }}
      />,
    );

    await expect
      .element(dialog().getByRole("heading", { name: "Sign in again · Work" }))
      .toBeVisible();
    await expect
      .element(dialog().getByRole("list", { name: "Setup progress" }))
      .not.toBeInTheDocument();
    await expect.element(button("Done")).toBeDisabled();
    await expect.element(button("Open claude.ai")).toBeVisible();
    await harness.succeed(workInstance, macBook);
    await expect.element(dialog().getByText("Signed in again")).toBeVisible();
    expect(harness.calls("confirm")).toEqual([
      {
        environmentId: macBook,
        input: {
          instanceId: workInstance,
          accountKey: workKey,
          label: "Work",
          icon: "briefcase",
          color: "#c2569a",
          poolKey: workClaude,
          poolOverride: false,
          boundaryOverride: false,
        },
      },
    ]);
    await expectNothingPrivate();
    await userEvent.click(button("Done"));
    expect(harness.opened).toEqual([false]);
    expect(harness.calls("discard")).toEqual([]);
  });

  it("cancels the running sign-in once when Sign in again is closed mid-flow", async () => {
    using harness = setup();
    const workInstance = "claudeAgent";
    await using _screen = await render(
      <Owner
        mode={{
          kind: "signInAgain",
          environmentId: macBook,
          instanceId: ProviderInstanceId.make(workInstance),
          accountKey: workKey,
        }}
      />,
    );

    await expect.element(button("Open claude.ai")).toBeVisible();
    const flowId = harness.flowOf(workInstance, macBook);
    expect(flowId).not.toBeNull();
    expect(harness.calls("cancel")).toEqual([]);
    await userEvent.click(dialog().getByRole("button", { name: "Close" }));
    await vi.waitFor(() =>
      expect(harness.calls("cancel")).toEqual([
        { environmentId: macBook, input: { instanceId: workInstance, flowId } },
      ]),
    );
  });

  it("cancels a flow whose start finishes after Sign in again was closed", async () => {
    using harness = setup();
    const workInstance = "claudeAgent";
    const releaseStart = harness.holdStart();
    await using _screen = await render(
      <Owner
        mode={{
          kind: "signInAgain",
          environmentId: macBook,
          instanceId: ProviderInstanceId.make(workInstance),
          accountKey: workKey,
        }}
      />,
    );

    await vi.waitFor(() => expect(harness.calls("start")).toHaveLength(1));
    await userEvent.click(dialog().getByRole("button", { name: "Close" }));
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(harness.calls("cancel")).toEqual([]);
    releaseStart();
    await vi.waitFor(() =>
      expect(harness.calls("cancel")).toEqual([
        {
          environmentId: macBook,
          input: { instanceId: workInstance, flowId: harness.flowOf(workInstance, macBook) },
        },
      ]),
    );
    expect(harness.flowOf(workInstance, macBook)).not.toBeNull();
  });

  it("cancels the flow it started when Sign in again closes before the flow shows up", async () => {
    using harness = setup({ hideStartedFlow: true });
    const workInstance = "claudeAgent";
    await using _screen = await render(
      <Owner
        mode={{
          kind: "signInAgain",
          environmentId: macBook,
          instanceId: ProviderInstanceId.make(workInstance),
          accountKey: workKey,
        }}
      />,
    );

    await vi.waitFor(() => expect(harness.flowOf(workInstance, macBook)).not.toBeNull());
    await userEvent.click(dialog().getByRole("button", { name: "Close" }));
    await vi.waitFor(() =>
      expect(harness.calls("cancel")).toEqual([
        {
          environmentId: macBook,
          input: { instanceId: workInstance, flowId: harness.flowOf(workInstance, macBook) },
        },
      ]),
    );
  });

  it("does not start another sign-in after an adopted flow succeeds", async () => {
    using harness = setup();
    const workInstance = "claudeAgent";
    harness.setReadBack(workInstance, readBackFor(workInstance, workKey), macBook);
    await harness.startElsewhere(workInstance, macBook);
    await using _screen = await render(
      <Owner
        mode={{
          kind: "signInAgain",
          environmentId: macBook,
          instanceId: ProviderInstanceId.make(workInstance),
          accountKey: workKey,
        }}
      />,
    );

    await expect.element(button("Open claude.ai")).toBeVisible();
    expect(harness.calls("start")).toEqual([]);
    await harness.succeed(workInstance, macBook);
    await expect.element(dialog().getByText("Signed in again")).toBeVisible();
    expect(harness.calls("start")).toEqual([]);
  });

  it("offers Try again when an adopted flow disappears because the provider was rebuilt", async () => {
    using harness = setup();
    const workInstance = "claudeAgent";
    await harness.startElsewhere(workInstance, macBook);
    await using _screen = await render(
      <Owner
        mode={{
          kind: "signInAgain",
          environmentId: macBook,
          instanceId: ProviderInstanceId.make(workInstance),
          accountKey: workKey,
        }}
      />,
    );

    await expect.element(button("Open claude.ai")).toBeVisible();
    await harness.resetAuth(workInstance, macBook);
    await expect.element(button("Try again")).toBeVisible();
    expect(harness.calls("start")).toEqual([]);
    await userEvent.click(button("Try again"));
    await expect.element(button("Open claude.ai")).toBeVisible();
    expect(harness.calls("start")).toHaveLength(1);
  });

  it("never cancels a flow Sign in again did not start", async () => {
    using harness = setup();
    const workInstance = "claudeAgent";
    await harness.startElsewhere(workInstance, macBook);
    await using _screen = await render(
      <Owner
        mode={{
          kind: "signInAgain",
          environmentId: macBook,
          instanceId: ProviderInstanceId.make(workInstance),
          accountKey: workKey,
        }}
      />,
    );

    await expect.element(button("Open claude.ai")).toBeVisible();
    await userEvent.click(dialog().getByRole("button", { name: "Close" }));
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(harness.calls("start")).toEqual([]);
    expect(harness.calls("cancel")).toEqual([]);
  });

  it("leaves Sign in again's flow running under React StrictMode's simulated unmount", async () => {
    using harness = setup();
    const workInstance = "claudeAgent";
    harness.setReadBack(workInstance, readBackFor(workInstance, workKey), macBook);
    await using screen = await render(null, { router: false });
    await screen.rerender(
      <StrictMode>
        <Owner
          mode={{
            kind: "signInAgain",
            environmentId: macBook,
            instanceId: ProviderInstanceId.make(workInstance),
            accountKey: workKey,
          }}
        />
      </StrictMode>,
    );

    await expect.element(button("Open claude.ai")).toBeVisible();
    await harness.succeed(workInstance, macBook);
    await expect.element(dialog().getByText("Signed in again")).toBeVisible();
    expect(harness.calls("cancel")).toEqual([]);
  });

  it("offers Use as a new account when Sign in again reads back a different account", async () => {
    using harness = setup();
    const workInstance = "claudeAgent";
    harness.setReadBack(workInstance, readBackFor(workInstance, newWorkKey), macBook);
    await using _screen = await render(
      <Owner
        mode={{
          kind: "signInAgain",
          environmentId: macBook,
          instanceId: ProviderInstanceId.make(workInstance),
          accountKey: workKey,
        }}
      />,
    );

    await expect.element(button("Open claude.ai")).toBeVisible();
    await harness.succeed(workInstance, macBook);
    await expect.element(dialog().getByText("This is a different account")).toBeVisible();
    expect(harness.calls("confirm")).toEqual([]);
    await expect.element(button("Try again")).toBeVisible();
    await userEvent.click(button("Use as a new account"));
    await expect.element(dialog().getByText("Added as a new account")).toBeVisible();
    expect(harness.calls("resolveMismatch")).toEqual([
      { environmentId: macBook, input: { instanceId: workInstance, resolution: "registerAsNew" } },
    ]);
    await expectNothingPrivate();
  });
});
