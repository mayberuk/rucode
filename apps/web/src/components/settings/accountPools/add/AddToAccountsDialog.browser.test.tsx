import "../../../../index.css";

import {
  AccountPoolError,
  type AccountPoolEdit,
  type AccountPoolSnapshot,
} from "@t3tools/contracts/accountPools";
import {
  AccountKey,
  AccountPoolKey,
  AccountRegistryError,
  type AccountReadBack,
  type AccountRegistryEntry,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { WS_METHODS } from "@t3tools/contracts/rpc";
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
import { coarsePointer } from "../testkit/phone";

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
  const identityFor = (key: AccountKey) => {
    const isPersonal = key === personal;
    return {
      accountKey: key,
      provider: "claudeAgent",
      loginExpiresAt: null,
      organizationId: isPersonal ? null : "company",
      planKind: isPersonal ? "individual" : "organization",
      plan: isPersonal ? "max" : "team",
    } as const;
  };
  const entryFor = (key: AccountKey): AccountRegistryEntry => ({
    ...identityFor(key),
    key,
    label: key === personal ? "Personal login" : "Company login",
    scope: key === personal ? "personal" : "work",
    color: "#9a5bd8",
    icon: "house",
    poolOverride: null,
    createdAt: time,
    updatedAt: time,
  });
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
      const label = back.registered?.label ?? "My account";
      expect(input).toEqual({
        instanceId,
        accountKey: back.identity.accountKey,
        label,
        poolKey: back.derivedPoolKey,
        icon: back.registered?.icon ?? expect.any(String),
        color: back.registered?.color ?? expect.any(String),
        poolOverride: false,
        boundaryOverride: back.machineVerdict === "outsideBoundary",
      });
      const entry = { ...(back.registered ?? entryFor(back.identity.accountKey)), label };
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
    entry: entryFor,
    signIn: (accountKey: AccountKey) => ({
      instanceId,
      accountKey,
      origin: "rucode" as const,
      status: "signedIn" as const,
      mismatchKind: null,
      observedAccountKey: null,
      loginExpiresAt: null,
      boundaryOverride: false,
      eligibleForAutomatic: true,
      checkedAt: null,
    }),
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
    signedIn(
      key: AccountKey,
      machineVerdict: AccountReadBack["machineVerdict"] = "allowed",
      known = true,
    ) {
      observed = {
        instanceId,
        identity: identityFor(key),
        derivedPoolKey: key === personal ? personalDerived : companyDerived,
        machineVerdict,
        registered: known ? entryFor(key) : null,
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
const codeField = () =>
  dialog().getByRole("textbox", { name: "Code from the browser", exact: true });
const enterName = (name = "My account") =>
  userEvent.fill(dialog().getByRole("textbox", { name: "Name" }), name);
async function start(machines: string[]) {
  await enterName();
  for (const name of machines) {
    const box = dialog().getByRole("checkbox", { name, exact: true });
    // The only machine starts ticked.
    if (box.element().getAttribute("aria-checked") !== "true") await userEvent.click(box);
  }
  await userEvent.click(action("Sign in"));
}

async function emulateTouch() {
  const session = cdp();
  const pointer = coarsePointer();
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  return {
    async [Symbol.asyncDispose]() {
      pointer[Symbol.dispose]();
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
    expect(window.matchMedia("(pointer: coarse)").matches).toBe(true);
    await start(["Render scenarios", "Work box"]);
    await expect.element(codeField()).toBeVisible();
    expect(codeField().element().getBoundingClientRect().height).toBeGreaterThanOrEqual(36);
    expect(test.progress).toEqual([desktop]);
    await userEvent.fill(codeField(), inventedCode);
    const visual = window.visualViewport!;
    const keyboard = vi.spyOn(visual, "height", "get").mockReturnValue(460);
    await act(() => visual.dispatchEvent(new Event("resize")));
    const viewportBottom = 460;
    expect(codeField().element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      viewportBottom,
    );
    expect(action("Continue").element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      viewportBottom,
    );
    await userEvent.click(action("Continue"));
    await test.first.received;
    await expect.element(codeField()).toHaveValue("");
    keyboard.mockRestore();
    await act(() => visual.dispatchEvent(new Event("resize")));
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
      await userEvent.click(action("Skip this machine"));
      await test.second.discarded;
      await expect.element(dialog().getByText("Skipped")).toBeVisible();
      await expect.element(action("Done")).toBeVisible();
      expect(test.second.confirmations).toEqual([]);
    }
    expect(test.first.confirmations.map(({ key }) => key)).toEqual([personal]);
  },
);

it.each(["Use as a new account", "Skip this machine", "Escape"] as const)(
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
    if (choice === "Escape") await userEvent.keyboard("{Escape}");
    else await userEvent.click(action(choice));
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

it("names a just-added account by its saved name when the next machine differs", async () => {
  await using test = await setup({ second: "connected" });
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness />
    </AppAtomRegistryProvider>,
  );
  await start(["Render scenarios", "Work box"]);
  await expect.element(codeField()).toBeVisible();
  await act(() => test.first.signedIn(personal, "allowed", false));
  await expect.element(codeField()).toBeVisible();
  await act(() => test.second.signedIn(company, "allowed", false));
  await expect
    .element(dialog().getByRole("alert"))
    .toHaveTextContent("Signed in asWork org · TeamExpectedMy account");
});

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

it("adds an account outside the machine's boundary only after the risk is accepted", async () => {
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
    .element(dialog().getByText("Its login would sit on work machines", { exact: false }))
    .toBeVisible();
  expect(test.first.confirmations).toEqual([]);
  await userEvent.click(action("Add anyway"));
  await expect.element(action("Done")).toBeVisible();
  expect(test.first.confirmations.map(({ key }) => key)).toEqual([personal]);
});

it("discards a login outside the machine's boundary when it is skipped", async () => {
  await using test = await setup();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness />
    </AppAtomRegistryProvider>,
  );
  await start(["Render scenarios"]);
  await expect.element(codeField()).toBeVisible();
  await act(() => test.first.signedIn(personal, "outsideBoundary"));
  await userEvent.click(action("Skip this machine"));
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
  await userEvent.click(action("Skip this machine"));
  await expect.element(codeField()).toBeVisible();
  await act(() => test.second.signedIn(company));
  await expect.element(dialog().getByRole("heading", { name: "Different account" })).toBeVisible();
  await expect.element(dialog().getByText("Expected", { exact: true })).toBeVisible();
  expect(test.first.confirmations.map(({ key }) => key)).toEqual([personal]);
  expect(test.second.confirmations).toEqual([]);
  await userEvent.click(action("Skip this machine"));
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

it("keeps the name of an account that is already saved, and says so", async () => {
  await using test = await setup();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness />
    </AppAtomRegistryProvider>,
  );
  await start(["Render scenarios"]);
  await expect.element(codeField()).toBeVisible();
  await act(() => test.first.signedIn(personal));
  await expect
    .element(
      dialog().getByText("This account is already saved as Personal login. It keeps that name."),
    )
    .toBeVisible();
  await expect.element(action("Done")).toBeVisible();
  expect(test.first.confirmations.map(({ label }) => label)).toEqual(["Personal login"]);
});

it("saves a new account under the typed name", async () => {
  await using test = await setup();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness />
    </AppAtomRegistryProvider>,
  );
  await start(["Render scenarios"]);
  await expect.element(codeField()).toBeVisible();
  await act(() => test.first.signedIn(personal, "allowed", false));
  await expect.element(action("Done")).toBeVisible();
  await expect.element(dialog().getByText(/already saved as/)).not.toBeInTheDocument();
  expect(test.first.confirmations.map(({ label }) => label)).toEqual(["My account"]);
});

it("starts the sign-in again after a lost answer to starting it", async () => {
  await using test = await setup();
  let attempts = 0;
  using _lost = answerRpc(WS_METHODS.accountsPrepareSignIn, (input: unknown) => {
    attempts += 1;
    return attempts === 1
      ? Effect.die(new Error("Connection lost."))
      : test.first.answers[WS_METHODS.accountsPrepareSignIn](input);
  });
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness />
    </AppAtomRegistryProvider>,
  );
  await start(["Render scenarios"]);
  await expect.element(dialog().getByText("The change may not have been saved.")).toBeVisible();
  await userEvent.click(action("Check again"));
  await expect.element(codeField()).toBeVisible();
  expect(attempts).toBe(2);
});

it("reads the sign-in again after a lost answer to submitting the code", async () => {
  await using test = await setup();
  using _lost = answerRpc(WS_METHODS.providerAuthComplete, () =>
    Effect.die(new Error("Connection lost.")),
  );
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness />
    </AppAtomRegistryProvider>,
  );
  await start(["Render scenarios"]);
  await userEvent.fill(codeField(), inventedCode);
  await userEvent.click(action("Continue"));
  await expect.element(dialog().getByText("The change may not have been saved.")).toBeVisible();
  const before = test.first.authSubscriptions();
  await userEvent.click(action("Check again"));
  await expect.element(codeField()).toBeVisible();
  expect(test.first.authSubscriptions()).toBe(before + 1);
});

it("continues when checking a registration whose answer was lost finds it saved", async () => {
  await using test = await setup();
  let saved = false;
  using _lost = answerRpc(WS_METHODS.accountsConfirm, () => {
    saved = true;
    return Effect.die(new Error("Connection lost."));
  });
  using _snapshot = answerRpc(WS_METHODS.accountsSubscribe, () =>
    Stream.concat(
      Stream.sync(() => {
        const entry = test.first.entry(personal);
        return {
          environmentId: desktop,
          machineScope: "any",
          accounts: saved ? [entry] : [],
          pools: [],
          signIns: saved ? [test.first.signIn(personal)] : [],
        };
      }),
      Stream.never,
    ),
  );
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness />
    </AppAtomRegistryProvider>,
  );
  await start(["Render scenarios"]);
  await expect.element(codeField()).toBeVisible();
  await act(() => test.first.signedIn(personal, "allowed", false));
  await expect.element(dialog().getByText("The change may not have been saved.")).toBeVisible();
  await userEvent.click(action("Check again"));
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
  const pool = dialog().getByRole("combobox", { name: "Pool", exact: true });
  await expect.element(pool).toHaveTextContent("RuCode picks the pool after you sign in.");
  for (const element of pool
    .element()
    .querySelectorAll("[data-slot=select-value], [data-slot=select-value] *")) {
    expect(element.scrollWidth, element.outerHTML).toBeLessThanOrEqual(element.clientWidth);
  }
  expect(test.progress).toEqual([]);
});

it("offers Retry when no machine is connected", async () => {
  appAtomRegistry.reset();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Harness />
    </AppAtomRegistryProvider>,
  );
  await expect.element(dialog().getByText("No machine is connected.")).toBeVisible();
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
  await expect.element(dialog().getByText("This pool has no accounts yet.")).toBeVisible();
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
