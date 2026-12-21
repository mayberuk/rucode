import { useAtomValue } from "@effect/atom-react";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  AccountKey,
  AccountPoolKey,
  AccountRegistryError,
  EnvironmentId,
  ProviderInstanceId,
  type AccountReadBack,
  type AccountRegistryEntry,
  type AccountSignIn,
  type ProviderAuthState,
} from "@t3tools/contracts";
import type { AccountFleet, AccountFleetAccount } from "@t3tools/shared/accountRegistry";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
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
      providerAuthState: ((target: { input: { instanceId: string } }) =>
        authAtom(target.input.instanceId)) as never,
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
const newPersonalKey = AccountKey.make("claudeAgent:4444444444444444:none");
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
const authAtom = Atom.family((instanceId: string) =>
  Atom.make(AsyncResult.success<ProviderAuthState, never>(idle(instanceId))).pipe(Atom.keepAlive),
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
function setup(options: { readonly manageable?: ReadonlyArray<EnvironmentId> } = {}) {
  const calls: Record<string, Call[]> = {};
  const readBacks = new Map<string, AccountReadBack>();
  const prepared = new Map<string, { environmentId: EnvironmentId; provider: string }>();
  const flows = new Map<string, { flowId: string; provider: string }>();
  const touched = new Set<string>();
  const gates = { prepare: [] as Array<Promise<void>>, readBack: [] as Array<Promise<void>> };
  const prepareFailures: string[] = [];
  let instanceCounter = 1;
  let flowCounter = 0;
  const opened: boolean[] = [];
  const known = (instanceId: string) =>
    prepared.has(instanceId) || instanceId === "claudeAgent" || instanceId === "codex";
  const providerOf = (instanceId: string) =>
    prepared.get(instanceId)?.provider ??
    (instanceId.startsWith("codex") ? "codex" : "claudeAgent");
  const setAuth = (instanceId: string, state: Partial<ProviderAuthState>) => {
    touched.add(instanceId);
    appAtomRegistry.set(
      authAtom(instanceId),
      AsyncResult.success({ ...idle(instanceId), ...state }),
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
      instanceCounter += 1;
      const instanceId = `${provider}_account_${instanceCounter}`;
      prepared.set(instanceId, { environmentId: call.environmentId, provider });
      return success({
        instanceId: ProviderInstanceId.make(instanceId),
        homePath: `/home/biruk/.t3/accounts/homes/${instanceId}`,
      });
    },
    "environment-data:accounts.readBack": async (call) => {
      record("readBack", call);
      await gates.readBack.shift();
      const back = readBacks.get(call.input.instanceId as string);
      return back ? success(back) : failure("notSignedIn", "This login is not signed in.");
    },
    "environment-data:accounts.confirm": async (call) => {
      record("confirm", call);
      const back = readBacks.get(call.input.instanceId as string);
      if (!back || back.identity.accountKey !== call.input.accountKey)
        return failure("identityChanged", "The login changed.");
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
      return prepared.has(call.input.instanceId as string)
        ? success(undefined)
        : failure("notPending", "This instance has no pending sign-in.");
    },
    "environment-data:accounts.resolveMismatch": async (call) => {
      record("resolveMismatch", call);
      const back = readBacks.get(call.input.instanceId as string);
      return back && call.input.resolution === "registerAsNew"
        ? success(entry({ key: back.identity.accountKey }))
        : failure("unknownInstance", "Unknown instance.");
    },
    "environment-data:accounts.update": async (call) => {
      record("update", call);
      return success(entry({ key: call.input.accountKey as AccountKey }));
    },
    "environment-data:accounts.renamePool": async () => failure("unknownPool", "Unused."),
    "environment-data:provider:auth-start": async (call) => {
      record("start", call);
      const instanceId = call.input.instanceId as string;
      if (!known(instanceId)) return failure("unknownInstance", "Unknown instance.");
      flowCounter += 1;
      const flowId = `flow-${flowCounter}`;
      const provider = providerOf(instanceId);
      flows.set(instanceId, { flowId, provider });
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
                url: "https://claude.ai/oauth/authorize?code=true",
                requiresConsent: false,
                acceptsCallback: true,
              };
      const state = { phase: "waiting" as const, flowId, interaction };
      setAuth(instanceId, state);
      return success({ ...idle(instanceId), ...state });
    },
    "environment-data:provider:auth-complete": async (call) => {
      record("complete", call);
      const instanceId = call.input.instanceId as string;
      if (flows.get(instanceId)?.flowId !== call.input.flowId)
        return failure("notPending", "That sign-in already ended.");
      setAuth(instanceId, { phase: "verifying", flowId: call.input.flowId as string });
      return success(undefined);
    },
    "environment-data:provider:auth-cancel": async (call) => {
      record("cancel", call);
      const instanceId = call.input.instanceId as string;
      if (flows.get(instanceId)?.flowId !== call.input.flowId)
        return failure("notPending", "That sign-in already ended.");
      setAuth(instanceId, { phase: "cancelled", flowId: call.input.flowId as string });
      return success(undefined);
    },
  };

  return {
    calls: (name: string) => calls[name] ?? [],
    opened,
    readBacks,
    prepareFailures,
    holdPrepare: () => {
      const held = gate();
      gates.prepare.push(held.opened);
      return held.open;
    },
    holdReadBack: () => {
      const held = gate();
      gates.readBack.push(held.opened);
      return held.open;
    },
    flowOf: (instanceId: string) => flows.get(instanceId)?.flowId ?? null,
    succeed: (instanceId: string) =>
      act(() => setAuth(instanceId, { phase: "succeeded", flowId: flows.get(instanceId)!.flowId })),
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
      for (const instanceId of touched)
        appAtomRegistry.set(authAtom(instanceId), AsyncResult.success(idle(instanceId)));
      appAtomRegistry.set(environmentsAtom, allMachines);
    },
  };
}

function Owner({ mode }: { readonly mode: AddAccountMode }) {
  const [open, setOpen] = useState(true);
  return (
    <AppAtomRegistryProvider>
      <AddAccountDialog
        open={open}
        mode={mode}
        fleet={fleet}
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

async function toSignIn() {
  await expect.element(page.getByRole("radio", { name: /^devbox · biruk/ })).toBeChecked();
  await userEvent.click(button("Next"));
  await expect.element(button("Open claude.ai")).toBeVisible();
}
const instance = "claudeAgent_account_2";

async function toConfirm(
  harness: ReturnType<typeof setup>,
  back = readBackFor(instance, newPersonalKey),
) {
  harness.readBacks.set(instance, back);
  await toSignIn();
  await harness.succeed(instance);
  await userEvent.click(button("Next"));
  await expect.element(dialog().getByLabelText("Label")).toBeVisible();
}

describe("AddAccountDialog", () => {
  it("walks Claude through sign-in, confirm and other machines, and back", async () => {
    using harness = setup();
    harness.readBacks.set(instance, readBackFor(instance, newPersonalKey));
    await using _screen = await render(<Owner mode={{ kind: "add" }} />);

    await expect.element(page.getByRole("radio", { name: "Claude" })).toBeChecked();
    await expect
      .element(page.getByRole("radio", { name: /^devbox · work/ }).getByText("Work accounts only"))
      .toBeVisible();
    await expectNothingPrivate();
    const releasePrepare = harness.holdPrepare();
    await userEvent.click(button("Next"));
    await expect.element(dialog().getByText("Starting sign-in on devbox · biruk…")).toBeVisible();
    expect(harness.calls("prepare")).toEqual([
      { environmentId: devboxBiruk, input: { provider: "claudeAgent" } },
    ]);
    releasePrepare();

    await expect.element(button("Open claude.ai")).toBeVisible();
    await expect
      .element(dialog().getByLabelText("Paste the code, or the address the browser ended on"))
      .toBeVisible();
    await expect
      .element(dialog().getByText(`/home/biruk/.t3/accounts/homes/${instance}`))
      .toBeVisible();
    expect(harness.calls("start")).toEqual([
      { environmentId: devboxBiruk, input: { instanceId: instance, callbackMode: "client" } },
    ]);
    await expect.element(button("Next")).toBeDisabled();
    await harness.succeed(instance);
    await expect.element(dialog().getByText("Signed in on devbox · biruk")).toBeVisible();

    const releaseReadBack = harness.holdReadBack();
    await userEvent.click(button("Next"));
    await expect.element(dialog().getByText("Reading the account…")).toBeVisible();
    releaseReadBack();
    await expect.element(dialog().getByText("Claude · Max")).toBeVisible();
    await expect.element(dialog().getByText("Personal account")).toBeVisible();
    await expect.element(dialog().getByLabelText("Label")).toHaveValue("Personal 3");
    await expectNothingPrivate();

    await userEvent.click(button("Add account"));
    await expect.element(dialog().getByText("added to Personal Claude")).toBeVisible();
    expect(harness.calls("confirm")).toEqual([
      {
        environmentId: devboxBiruk,
        input: {
          instanceId: instance,
          accountKey: newPersonalKey,
          label: "Personal 3",
          icon: "house",
          color: "#d0802b",
          poolKey: personalClaude,
          poolOverride: false,
          boundaryOverride: false,
        },
      },
    ]);
    await expect.element(dialog().getByText("Personal 3 · Max")).toBeVisible();
    await expect.element(dialog().getByText("Signed in just now")).toBeVisible();
    await expect
      .element(
        dialog().getByText(
          "devbox · work and MacBook hold work accounts only, so Personal Claude is not offered there.",
        ),
      )
      .toBeVisible();
    await expect.element(dialog().getByText("Override")).not.toBeInTheDocument();
    await expectNothingPrivate();

    await userEvent.click(button("Back"));
    await expect.element(button("Add account")).toBeVisible();
    await userEvent.click(button("Back"));
    await expect.element(dialog().getByText("Signed in on devbox · biruk")).toBeVisible();
    await userEvent.click(button("Back"));
    await expect.element(page.getByRole("radio", { name: "Codex" })).toBeVisible();
    await userEvent.click(button("Next"));
    await expect.element(dialog().getByText("Signed in on devbox · biruk")).toBeVisible();
    expect(harness.calls("prepare")).toHaveLength(1);
    expect(harness.calls("discard")).toEqual([]);
  });

  it("forwards a pasted localhost address to the machine running the sign-in", async () => {
    using harness = setup();
    await using _screen = await render(<Owner mode={{ kind: "add" }} />);
    await toSignIn();

    const address = "http://localhost:54545/callback?code=abc&state=xyz";
    await userEvent.fill(
      dialog().getByLabelText("Paste the code, or the address the browser ended on"),
      address,
    );
    await expect
      .element(dialog().getByText("Callback link · finishing sign-in on devbox · biruk"))
      .toBeVisible();
    expect(harness.calls("complete")).toEqual([
      {
        environmentId: devboxBiruk,
        input: { instanceId: instance, flowId: harness.flowOf(instance), callbackUrl: address },
      },
    ]);
    await harness.succeed(instance);
    await expect.element(dialog().getByText("Signed in on devbox · biruk")).toBeVisible();
    await expect
      .element(dialog().getByText("Callback link · finishing sign-in on devbox · biruk"))
      .not.toBeInTheDocument();
  });

  it("sends a pasted code only on Continue, without the callback line", async () => {
    using harness = setup();
    await using _screen = await render(<Owner mode={{ kind: "add" }} />);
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
          environmentId: devboxBiruk,
          input: {
            instanceId: instance,
            flowId: harness.flowOf(instance),
            callbackUrl: "abc123#state",
          },
        },
      ]),
    );
    await expect.element(dialog().getByText(/Callback link/)).not.toBeInTheDocument();
  });

  it("keeps a personal account out of Work Claude until Add anyway", async () => {
    using harness = setup();
    await using _screen = await render(<Owner mode={{ kind: "add" }} />);
    await toConfirm(harness);

    await userEvent.click(dialog().getByRole("combobox", { name: "Pool" }));
    await userEvent.click(page.getByRole("option", { name: "Work Claude" }));
    await expect.element(button("Add account")).toBeDisabled();
    await expect.element(dialog().getByText("This is a personal account")).toBeVisible();
    await expect
      .element(
        dialog().getByText(
          "Work Claude only holds work accounts, so threads never move between work and personal sign-ins.",
        ),
      )
      .toBeVisible();
    await userEvent.click(button("Use Personal Claude"));
    await expect.element(button("Add account")).toBeEnabled();
    await expect.element(dialog().getByText("This is a personal account")).not.toBeInTheDocument();

    await userEvent.click(dialog().getByRole("combobox", { name: "Pool" }));
    await userEvent.click(page.getByRole("option", { name: "Work Claude" }));
    await userEvent.click(button("Add to Work Claude anyway…"));
    await expect
      .element(
        dialog().getByText(
          "Work threads could then move onto this personal account, taking their history with them.",
        ),
      )
      .toBeVisible();
    await expect.element(button("Add account")).not.toBeInTheDocument();
    await userEvent.click(button("Add anyway"));

    await expect.element(dialog().getByText("added to Work Claude")).toBeVisible();
    await expect.element(dialog().getByText("Override")).toBeVisible();
    expect(harness.calls("confirm").map((call) => call.input)).toEqual([
      {
        instanceId: instance,
        accountKey: newPersonalKey,
        label: "Personal 3",
        icon: "house",
        color: "#d0802b",
        poolKey: workClaude,
        poolOverride: true,
        boundaryOverride: false,
      },
    ]);
    await expectNothingPrivate();
  });

  it("discards the sign-in it created once when closed at step 2", async () => {
    using harness = setup();
    await using _screen = await render(<Owner mode={{ kind: "add" }} />);
    await toSignIn();

    await userEvent.click(dialog().getByRole("button", { name: "Close" }));
    await vi.waitFor(() =>
      expect(harness.calls("discard")).toEqual([
        { environmentId: devboxBiruk, input: { instanceId: instance } },
      ]),
    );
    expect(harness.opened).toEqual([false]);
  });

  it("shows that the machine is not connected and closes without reaching it", async () => {
    using harness = setup();
    await using _screen = await render(<Owner mode={{ kind: "add" }} />);
    await toSignIn();

    await harness.disconnect(devboxBiruk);
    await expect.element(dialog().getByText("devbox · biruk is not connected.")).toBeVisible();
    await userEvent.click(button("Cancel"));
    expect(harness.opened).toEqual([false]);
    expect(harness.calls("discard")).toEqual([]);
  });

  it("discards a sign-in whose start finishes after the dialog was closed", async () => {
    using harness = setup();
    const finishPrepare = harness.holdPrepare();
    await using _screen = await render(<Owner mode={{ kind: "add" }} />);

    await expect.element(page.getByRole("radio", { name: /^devbox · biruk/ })).toBeChecked();
    await userEvent.click(button("Next"));
    await expect.element(dialog().getByText("Starting sign-in on devbox · biruk…")).toBeVisible();
    await userEvent.click(dialog().getByRole("button", { name: "Close" }));
    expect(harness.opened).toEqual([false]);
    expect(harness.calls("discard")).toEqual([]);

    finishPrepare();
    await vi.waitFor(() =>
      expect(harness.calls("discard")).toEqual([
        { environmentId: devboxBiruk, input: { instanceId: instance } },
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

  it("says no machine here can add accounts when none lets this session manage providers", async () => {
    using harness = setup({ manageable: [] });
    await using _screen = await render(<Owner mode={{ kind: "add" }} />);

    await expect.element(dialog().getByText("No machine here can add accounts.")).toBeVisible();
    await expect.element(button("Next")).toBeDisabled();
    await userEvent.click(button("Cancel"));
    expect(harness.opened).toEqual([false]);
    expect(harness.calls("prepare")).toEqual([]);
  });

  it("settles a failed start or read-back on its message with Try again", async () => {
    using harness = setup();
    harness.prepareFailures.push("devbox · biruk could not make the folder.");
    await using _screen = await render(<Owner mode={{ kind: "add" }} />);

    await userEvent.click(button("Next"));
    await expect
      .element(dialog().getByText("devbox · biruk could not make the folder."))
      .toBeVisible();
    await userEvent.click(button("Try again"));
    await expect.element(button("Open claude.ai")).toBeVisible();
    expect(harness.calls("prepare")).toHaveLength(2);

    await harness.succeed(instance);
    await userEvent.click(button("Next"));
    await expect.element(dialog().getByText("This login is not signed in.")).toBeVisible();
    harness.readBacks.set(instance, readBackFor(instance, newPersonalKey));
    await userEvent.click(button("Try again"));
    await expect.element(dialog().getByLabelText("Label")).toHaveValue("Personal 3");
    expect(harness.calls("readBack")).toHaveLength(2);
  });

  it("adds a work account on a personal machine only after Sign in anyway, then signs in elsewhere", async () => {
    using harness = setup();
    await using _screen = await render(<Owner mode={{ kind: "add" }} />);
    await toConfirm(
      harness,
      readBackFor(instance, newWorkKey, { machineVerdict: "outsideBoundary" }),
    );

    await expect.element(dialog().getByText("Work org")).toBeVisible();
    await expect.element(dialog().getByLabelText("Label")).toHaveValue("Work 2");
    await expect
      .element(dialog().getByText("devbox · biruk holds personal accounts only"))
      .toBeVisible();
    await expect.element(button("Add account")).toBeDisabled();
    await userEvent.click(button("Sign in anyway…"));
    await expect
      .element(
        dialog().getByText(
          "Its login would sit in your personal home folder. Personal threads still never use it.",
        ),
      )
      .toBeVisible();
    await userEvent.click(button("Sign in anyway"));
    await expect.element(dialog().getByText("added to Work Claude 2")).toBeVisible();
    expect(harness.calls("confirm").map((call) => call.input.boundaryOverride)).toEqual([true]);

    harness.readBacks.set(
      "claudeAgent_account_3",
      readBackFor("claudeAgent_account_3", newWorkKey),
    );
    await userEvent.click(button("Sign in on MacBook"));
    await expect.element(button("Open claude.ai")).toBeVisible();
    await harness.succeed("claudeAgent_account_3");
    await vi.waitFor(() => expect(harness.calls("confirm")).toHaveLength(2));
    expect(harness.calls("confirm")[1]).toEqual({
      environmentId: macBook,
      input: {
        instanceId: "claudeAgent_account_3",
        accountKey: newWorkKey,
        label: "Work 2",
        icon: "briefcase",
        color: "#d0802b",
        poolKey: AccountPoolKey.make(`claudeAgent:org:${NEW_ORGANIZATION_ID}`),
        poolOverride: false,
        boundaryOverride: false,
      },
    });

    harness.readBacks.set("claudeAgent_account_4", readBackFor("claudeAgent_account_4", workKey));
    await userEvent.click(button("Sign in on devbox · work"));
    await expect.element(button("Open claude.ai")).toBeVisible();
    await harness.succeed("claudeAgent_account_4");
    await expect.element(dialog().getByText("Signed in to a different account")).toBeVisible();
    expect(harness.calls("confirm")).toHaveLength(2);

    await userEvent.click(button("Done"));
    await vi.waitFor(() =>
      expect(harness.calls("discard")).toEqual([
        { environmentId: devboxWork, input: { instanceId: "claudeAgent_account_4" } },
      ]),
    );
    await expectNothingPrivate();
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
    harness.readBacks.set(instance, readBackFor(instance, mainKey));
    await userEvent.click(button("Sign in on MacBook anyway"));
    await expect.element(button("Open claude.ai")).toBeVisible();
    await harness.succeed(instance);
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

  it("restarts a Codex device sign-in in callback mode to paste the address instead", async () => {
    using harness = setup();
    // The desktop shell opens links itself, so no reserved browser tab opens during the test.
    using _bridge = stubGlobal("desktopBridge", {});
    await using _screen = await render(<Owner mode={{ kind: "add", provider: "codex" }} />);

    await userEvent.click(button("Next"));
    await expect.element(dialog().getByText("QX7M-4KD2")).toBeVisible();
    await expect.element(button("Open auth.openai.com/codex/device")).toBeVisible();
    const codexInstance = "codex_account_2";
    const deviceFlow = harness.flowOf(codexInstance);
    await userEvent.click(button("Browser ended on localhost:1455? Paste the address instead"));
    await expect.element(dialog().getByLabelText("Address the browser ended on")).toBeVisible();
    expect(harness.calls("cancel")).toEqual([
      { environmentId: devboxBiruk, input: { instanceId: codexInstance, flowId: deviceFlow } },
    ]);
    expect(harness.calls("start").map((call) => call.input.callbackMode)).toEqual([
      "client",
      "server",
    ]);
  });

  it("confirms Sign in again without further steps when it is the same account", async () => {
    using harness = setup();
    const workInstance = "claudeAgent";
    harness.readBacks.set(workInstance, readBackFor(workInstance, workKey));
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
    await harness.succeed(workInstance);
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
    await userEvent.click(button("Done"));
    expect(harness.opened).toEqual([false]);
    expect(harness.calls("discard")).toEqual([]);
    await expectNothingPrivate();
  });

  it("offers Use as a new account when Sign in again reads back a different account", async () => {
    using harness = setup();
    const workInstance = "claudeAgent";
    harness.readBacks.set(workInstance, readBackFor(workInstance, newWorkKey));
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
    await harness.succeed(workInstance);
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
