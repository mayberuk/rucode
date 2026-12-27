import "../../../../index.css";

import {
  AccountKey,
  AccountPoolError,
  AccountPoolKey,
  AccountRegistryError,
  EnvironmentId,
  ProviderInstanceId,
  WS_METHODS,
  type AccountPoolEdit,
  type AccountPoolSnapshot,
  type AccountReadBack,
  type AccountRegistryEntry,
  type ProviderAuthState,
} from "@t3tools/contracts";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import {
  ENVIRONMENT_ID,
  addSecondEnvironment,
  answerRpc,
  installFakeDriver,
  installFakeEnvironment,
} from "../../../../../test/fakeEnvironment";
import { act, render } from "../../../../../test/render";

await installFakeDriver();
const { AddToAccountsDialog } = await import("./AddToAccountsDialog");
const { openApp, finishTestAfter } = await import("../../../../../test/openApp");
const { appAtomRegistry } = await import("../../../../rpc/atomRegistry");

const desktop = ENVIRONMENT_ID;
const work = EnvironmentId.make("work");
const personal = AccountKey.make("claudeAgent:1111111111111111:none");
const company = AccountKey.make("claudeAgent:2222222222222222:company");
const existingPool = AccountPoolKey.make("existing-pool");
const personalDerived = AccountPoolKey.make("claudeAgent:personal");
const companyDerived = AccountPoolKey.make("claudeAgent:org:company");
const inventedCode = "test-only-authorization-code";
const time = DateTime.makeUnsafe("2026-12-01T10:00:00Z");
const stamp = { at: 1, by: desktop };

function fakeMachine(environmentId: EnvironmentId, progress: EnvironmentId[]) {
  const instanceId = ProviderInstanceId.make(`test-${environmentId}`);
  const flowId = `flow-${environmentId}`;
  const submitted = Promise.withResolvers<void>();
  const discarded = Promise.withResolvers<void>();
  const received = Promise.withResolvers<void>();
  const idle: ProviderAuthState = {
    instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    interaction: null,
  };
  let auth = idle;
  const authStreams = new Set<
    Queue.Enqueue<ProviderAuthState, AccountRegistryError | Cause.Done>
  >();
  let authSubscriptions = 0;
  let newAuthSubscription = Promise.withResolvers<void>();
  let pending = false;
  let observed: AccountReadBack | null = null;
  const confirmations: AccountRegistryEntry[] = [];
  const membership: AccountPoolEdit[] = [];
  const identity = () => {
    if (!observed) throw new Error("Login was not observed.");
    return observed;
  };
  const updateAuth = (state: Partial<ProviderAuthState>) => {
    auth = { ...idle, ...state };
    for (const stream of authStreams) Queue.offerUnsafe(stream, auth);
  };
  const answers = {
    [WS_METHODS.accountsSubscribe]: (input: unknown) => {
      expect(input).toEqual({});
      return Stream.concat(
        Stream.succeed({
          environmentId,
          machineScope: "any",
          accounts: [],
          pools: [],
          signIns: [],
        }),
        Stream.never,
      );
    },
    [WS_METHODS.accountsPrepareSignIn]: (input: unknown) => {
      expect(input).toEqual({ provider: "claudeAgent" });
      expect(pending).toBe(false);
      progress.push(environmentId);
      pending = true;
      return Effect.succeed({ instanceId, homePath: "/invented/home" });
    },
    [WS_METHODS.providerAuthSubscribe]: (input: unknown) => {
      expect(input).toEqual({ instanceId });
      return Stream.callback<ProviderAuthState, AccountRegistryError>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            authSubscriptions += 1;
            newAuthSubscription.resolve();
            newAuthSubscription = Promise.withResolvers<void>();
            authStreams.add(queue);
            Queue.offerUnsafe(queue, auth);
          }),
          () =>
            Effect.sync(() => {
              authStreams.delete(queue);
            }),
        ),
      );
    },
    [WS_METHODS.providerAuthStart]: (input: unknown) => {
      expect(input).toEqual({
        instanceId,
        callbackMode: environmentId === desktop ? "server" : "client",
      });
      expect(pending).toBe(true);
      updateAuth({
        phase: "waiting",
        flowId,
        interaction: {
          type: "browser",
          url: "https://example.test/login",
          acceptsCallback: true,
          id: "test-interaction",
          requiresConsent: false,
        },
      });
      return Effect.succeed(auth);
    },
    [WS_METHODS.providerAuthComplete]: (input: unknown) => {
      expect(input).toEqual({ instanceId, flowId, callbackUrl: inventedCode });
      expect(pending).toBe(true);
      received.resolve();
      return Effect.promise(() => submitted.promise.then(() => auth));
    },
    [WS_METHODS.accountsReadBack]: (input: unknown) => {
      expect(input).toEqual({ instanceId });
      expect(pending).toBe(true);
      return Effect.succeed(identity());
    },
    [WS_METHODS.accountsConfirm]: (input: unknown) => {
      const back = identity();
      expect(pending).toBe(true);
      expect(input).toEqual({
        instanceId,
        accountKey: back.identity.accountKey,
        label: back.identity.accountKey === personal ? "My account" : "Company login",
        poolKey: back.derivedPoolKey,
        icon: back.registered?.icon,
        color: back.registered?.color,
        poolOverride: false,
        boundaryOverride: false,
      });
      if (!back.registered) throw new Error("Expected a known login.");
      const entry = {
        ...back.registered,
        label: back.identity.accountKey === personal ? "My account" : "Company login",
      };
      pending = false;
      confirmations.push(entry);
      return Effect.succeed(entry);
    },
    [WS_METHODS.accountsDiscardSignIn]: (input: unknown) => {
      expect(input).toEqual({ instanceId });
      expect(pending).toBe(true);
      pending = false;
      discarded.resolve();
      return Effect.void;
    },
  };
  return {
    answers,
    confirmations,
    membership,
    discarded: discarded.promise,
    received: received.promise,
    authSubscriptions: () => authSubscriptions,
    nextAuthSubscription: () => newAuthSubscription.promise,
    finishSubmission: submitted.resolve,
    fail: () => updateAuth({ phase: "failed", flowId, message: "The browser sign-in expired." }),
    unknown() {
      const cause = Cause.fail(
        new AccountRegistryError({ reason: "probeFailed", message: "Connection lost." }),
      );
      for (const stream of authStreams) Queue.failCauseUnsafe(stream, cause);
    },
    signedIn(key: AccountKey, machineVerdict: AccountReadBack["machineVerdict"] = "allowed") {
      const isPersonal = key === personal;
      const identity = {
        accountKey: key,
        provider: "claudeAgent",
        loginExpiresAt: null,
        organizationId: isPersonal ? null : "company",
        planKind: isPersonal ? "individual" : "organization",
        plan: isPersonal ? "max" : "team",
      } as const;
      observed = {
        instanceId,
        identity,
        derivedPoolKey: isPersonal ? personalDerived : companyDerived,
        machineVerdict,
        registered: {
          ...identity,
          key,
          label: isPersonal ? "Personal login" : "Company login",
          scope: isPersonal ? "personal" : "work",
          color: "#9a5bd8",
          icon: "house",
          poolOverride: null,
          createdAt: time,
          updatedAt: time,
        },
      };
      updateAuth({ phase: "succeeded", flowId });
    },
  };
}

async function setup(
  options: {
    companyPool?: boolean;
    second?: "connected" | "offline";
    secondLabel?: string;
    refuseMembership?: boolean;
    create?: boolean;
  } = {},
) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());
  stack.use(installFakeEnvironment([]));
  const progress: EnvironmentId[] = [];
  const first = fakeMachine(desktop, progress);
  const second = fakeMachine(work, progress);
  const pools: AccountPoolSnapshot = {
    state: "ready",
    conversion: null,
    book: {
      ...emptyPoolBook(),
      pools: [
        {
          id: existingPool,
          provider: "claudeAgent",
          existence: { removed: false, replacedBy: null, stamp },
          settings: {
            name: options.companyPool ? "Company pool" : "Personal pool",
            owner: options.companyPool ? "org:company" : "personal",
            keep: { _tag: "percent", left: 2 },
            switchAutomatically: true,
            stamp,
          },
        },
      ],
    },
  };
  const poolAnswers = {
    [WS_METHODS.accountsPoolsSubscribe]: (input: unknown) => {
      expect(input).toEqual({});
      return Stream.concat(Stream.succeed(pools), Stream.never);
    },
    [WS_METHODS.accountsPoolsEdit]: (input: { edit: AccountPoolEdit }) => {
      const { edit } = input;
      first.membership.push(edit);
      if (options.create && edit._tag === "createPool") {
        expect(edit).toEqual({
          _tag: "createPool",
          provider: "claudeAgent",
          poolId: expect.any(String),
          name: "Weekend",
        });
        expect(edit.poolId).not.toBe(existingPool);
        return Effect.void;
      }
      expect(first.confirmations.map(({ key }) => key)).toEqual([personal]);
      expect(input).toEqual({
        edit: {
          _tag: "addMember",
          accountKey: personal,
          poolId: existingPool,
          crossingAccepted: true,
        },
      });
      if (options.refuseMembership) {
        return Effect.fail(
          new AccountPoolError({ reason: "bookReadOnly", message: "This pool is read-only." }),
        );
      }
      return Effect.void;
    },
  };
  for (const [method, handler] of Object.entries({ ...first.answers, ...poolAnswers })) {
    stack.use(answerRpc(method, handler));
  }
  stack.use(await openApp("/settings/general"));
  if (options.second) {
    const machine = stack.use(
      await addSecondEnvironment([], {
        environmentId: work,
        label: options.secondLabel ?? "Work box",
        answers: {
          ...second.answers,
          [WS_METHODS.accountsPoolsSubscribe]: poolAnswers[WS_METHODS.accountsPoolsSubscribe],
        },
      }),
    );
    if (options.second === "offline") machine.drop();
  }
  const owned = stack.move();
  return { first, second, progress, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

function Harness(props: Omit<Parameters<typeof AddToAccountsDialog>[0], "open" | "onOpenChange">) {
  const [open, setOpen] = useState(true);
  return <AddToAccountsDialog {...props} open={open} onOpenChange={setOpen} />;
}

const { AppAtomRegistryProvider } = await import("../../../../rpc/atomRegistry");
const dialog = () =>
  page.getByRole("dialog", {
    name: /Add a Claude account|Sign in to My account|Different account|New pool|Weekend/,
  });
const action = (name: string) => dialog().getByRole("button", { name, exact: true }).first();
const codeField = () => dialog().getByRole("textbox", { name: "Paste the code", exact: true });
const enterName = (name = "My account") =>
  userEvent.fill(dialog().getByRole("textbox", { name: "Name" }), name);
async function start(machines: string[]) {
  await enterName();
  for (const name of machines)
    await userEvent.click(dialog().getByRole("checkbox", { name, exact: true }));
  await userEvent.click(action("Sign in"));
}

async function emulateTouch() {
  const session = cdp();
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  return {
    async [Symbol.asyncDispose]() {
      await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    },
  };
}

it.each(["retry", "skip"] as const)(
  "can %s a failed phone sign-in after keeping the first login",
  async (recovery) => {
    await page.viewport(390, 844);
    await using _touch = await emulateTouch();
    await using test = await setup({ second: "connected" });
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Harness />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(
        dialog().getByText(
          "A new Claude account will use this computer's plugins, rules and settings.",
        ),
      )
      .toBeVisible();
    expect(window.matchMedia("(pointer: coarse)").matches).toBe(true);
    await start(["Render scenarios", "Work box"]);
    await expect.element(codeField()).toBeVisible();
    expect(test.progress).toEqual([desktop]);
    await userEvent.fill(codeField(), inventedCode);
    await page.viewport(390, 460);
    const viewportBottom = window.visualViewport?.height ?? window.innerHeight;
    expect(codeField().element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      viewportBottom,
    );
    expect(action("Continue").element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      viewportBottom,
    );
    await userEvent.click(action("Continue"));
    await test.first.received;
    await expect.element(codeField()).toHaveValue("");
    await page.viewport(390, 844);
    await act(() => {
      test.first.finishSubmission();
      test.first.signedIn(personal);
    });
    await expect.element(dialog().getByText("Personal login", { exact: true })).toBeVisible();
    await expect.element(codeField()).toBeVisible();
    expect(test.progress).toEqual([desktop, work]);
    await act(() => test.second.fail());
    await expect.element(dialog().getByText("The browser sign-in expired.")).toBeVisible();
    if (recovery === "retry") {
      await userEvent.click(action("Try again"));
      await expect.element(codeField()).toBeVisible();
      await act(() => test.second.signedIn(personal));
      await expect.element(action("Done")).toBeVisible();
      expect(test.second.confirmations.map(({ key }) => key)).toEqual([personal]);
    } else {
      await userEvent.click(action("Skip"));
      await test.second.discarded;
      await expect.element(dialog().getByText("Skipped")).toBeVisible();
      await expect.element(action("Done")).toBeVisible();
      expect(test.second.confirmations).toEqual([]);
    }
    expect(test.first.confirmations.map(({ key }) => key)).toEqual([personal]);
  },
);

it.each(["Use as a new account", "Skip", "Finish later"] as const)(
  "handles a different login with %s",
  async (choice) => {
    await page.viewport(1280, 800);
    await using test = await setup({ second: "connected" });
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Harness />
      </AppAtomRegistryProvider>,
    );
    await start(["Render scenarios", "Work box"]);
    await expect.element(codeField()).toBeVisible();
    await act(() => test.first.signedIn(personal));
    await expect.element(dialog().getByText("Personal login")).toBeVisible();
    await expect.element(codeField()).toBeVisible();
    await act(() => test.second.signedIn(company));
    await expect.element(dialog().getByText("Different account", { exact: true })).toBeVisible();
    await expect.element(dialog().getByText("Company login", { exact: true })).toBeVisible();
    expect(test.second.confirmations).toEqual([]);
    await userEvent.click(action(choice));
    if (choice === "Use as a new account") {
      await expect.element(action("Done")).toBeVisible();
      expect(test.second.confirmations.map(({ key, label }) => [key, label])).toEqual([
        [company, "Company login"],
      ]);
    } else {
      await test.second.discarded;
      expect(test.second.confirmations).toEqual([]);
    }
    expect(test.first.confirmations.map(({ key }) => key)).toEqual([personal]);
  },
);

it("makes the observed owner crossing explicit after the pre-sign-in warning", async () => {
  await page.viewport(390, 844);
  await using test = await setup({ companyPool: true });
  const warning = "Conversations in this pool can run on your personal plan.";
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness poolId={existingPool} />
    </AppAtomRegistryProvider>,
  );
  await expect.element(dialog().getByText(warning)).toBeVisible();
  await start(["Render scenarios"]);
  await expect.element(codeField()).toBeVisible();
  await act(() => test.first.signedIn(personal));
  await expect.element(dialog().getByText(warning)).toBeVisible();
  expect(test.first.confirmations).toEqual([]);
  expect(test.first.membership).toEqual([]);
  await userEvent.click(action("Add anyway"));
  await expect.element(action("Done")).toBeVisible();
  expect(test.first.membership).toEqual([
    {
      _tag: "addMember",
      accountKey: personal,
      poolId: existingPool,
      crossingAccepted: true,
    },
  ]);
});

it("respects the machine's account boundary and discards the refused login", async () => {
  await using test = await setup();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness />
    </AppAtomRegistryProvider>,
  );
  await start(["Render scenarios"]);
  await expect.element(codeField()).toBeVisible();
  await act(() => test.first.signedIn(personal, "outsideBoundary"));
  await expect
    .element(dialog().getByText("This account cannot run on this machine."))
    .toBeVisible();
  await expect.element(action("Add anyway")).not.toBeInTheDocument();
  await userEvent.click(action("Skip"));
  await test.first.discarded;
  expect(test.first.confirmations).toEqual([]);
});

it("remembers the first login when joining its pool fails and the machine is skipped", async () => {
  await using test = await setup({
    companyPool: true,
    second: "connected",
    refuseMembership: true,
  });
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness poolId={existingPool} />
    </AppAtomRegistryProvider>,
  );
  await start(["Render scenarios", "Work box"]);
  await expect.element(codeField()).toBeVisible();
  await act(() => test.first.signedIn(personal));
  await userEvent.click(action("Add anyway"));
  await expect.element(action("Retry")).toBeEnabled();
  await userEvent.click(action("Skip"));
  await expect.element(codeField()).toBeVisible();
  await act(() => test.second.signedIn(company));
  await expect.element(dialog().getByRole("heading", { name: "Different account" })).toBeVisible();
  await expect.element(dialog().getByText("Expected", { exact: true })).toBeVisible();
  expect(test.first.confirmations.map(({ key }) => key)).toEqual([personal]);
  expect(test.second.confirmations).toEqual([]);
  await userEvent.click(action("Skip"));
  await expect.element(action("Done")).toBeVisible();
});

it("checks an unknown sign-in again and refreshes on return to the app", async () => {
  await using test = await setup();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness />
    </AppAtomRegistryProvider>,
  );
  await start(["Render scenarios"]);
  await expect.element(codeField()).toBeVisible();
  await act(() => test.first.unknown());
  await expect.element(action("Check again")).toBeVisible();
  const before = test.first.authSubscriptions();
  await userEvent.click(action("Check again"));
  await expect.element(codeField()).toBeVisible();
  expect(test.first.authSubscriptions()).toBe(before + 1);
  const resumed = test.first.nextAuthSubscription();
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  await resumed;
  expect(test.first.authSubscriptions()).toBe(before + 2);
  await act(() => test.first.signedIn(personal));
  await expect.element(action("Done")).toBeVisible();
});

it("lists an offline machine and continues without preparing a login on it", async () => {
  await using test = await setup({ second: "offline" });
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness />
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(dialog().getByRole("checkbox", { name: "Work box" }))
    .toHaveAccessibleDescription("Offline");
  await start(["Render scenarios", "Work box"]);
  await expect.element(codeField()).toBeVisible();
  await act(() => test.first.signedIn(personal));
  await expect.element(dialog().getByText("When it’s back online")).toBeVisible();
  await expect.element(action("Done")).toBeVisible();
  expect(test.progress).toEqual([desktop]);
});

it("keeps a full-length account name and a long machine label inside the phone dialog", async () => {
  await page.viewport(390, 844);
  const label =
    "Research Workstation with Remote Builds and a Project Name That Needs Several Lines";
  const name = "Personal planning and accessibility work";
  await using _touch = await emulateTouch();
  await using test = await setup({ second: "connected", secondLabel: label });
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness />
    </AppAtomRegistryProvider>,
  );
  await expect.element(dialog().getByRole("checkbox", { name: label, exact: true })).toBeVisible();
  await enterName(name);
  await userEvent.click(dialog().getByText(label, { exact: true }));
  await expect
    .element(dialog().getByRole("checkbox", { name: label, exact: true }))
    .toHaveAttribute("aria-checked", "true");
  const viewport = dialog().element().querySelector('[data-slot="scroll-area-viewport"]');
  if (!viewport) throw new Error("The phone dialog has no scroll viewport.");
  expect(viewport.scrollWidth).toBe(viewport.clientWidth);
  expect(test.progress).toEqual([]);
});

it("offers Retry when no machine is connected", async () => {
  appAtomRegistry.reset();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness />
    </AppAtomRegistryProvider>,
  );
  await expect.element(dialog().getByText("No machine here can add accounts.")).toBeVisible();
  await expect.element(action("Retry")).toBeEnabled();
  await expect.element(action("Sign in")).toBeDisabled();
});

it("creates an empty pool and offers to add an account to it", async () => {
  await using test = await setup({ create: true });
  const created = vi.fn();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness mode="pool" onPoolCreated={created} />
    </AppAtomRegistryProvider>,
  );
  await enterName("Weekend");
  await userEvent.click(action("Create pool"));
  await expect.element(dialog().getByText("No accounts in this pool yet")).toBeVisible();
  expect(test.first.membership).toEqual([
    {
      _tag: "createPool",
      provider: "claudeAgent",
      poolId: expect.any(String),
      name: "Weekend",
    },
  ]);
  const edit = test.first.membership[0];
  expect(created).toHaveBeenCalledWith(edit?._tag === "createPool" ? edit.poolId : undefined);
  await userEvent.click(action("Add"));
  await expect
    .element(dialog().getByRole("combobox", { name: "Pool" }))
    .toHaveTextContent("Weekend");
  expect(test.progress).toEqual([]);
});
