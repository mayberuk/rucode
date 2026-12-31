import type {
  AccountPoolBook,
  PoolBookAccount,
  PoolBookMembership,
} from "@t3tools/contracts/accountPools";
import {
  AccountKey,
  AccountPoolKey,
  type AccountSignIn,
  type MachineAccountScope,
} from "@t3tools/contracts/accounts";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageAccountReading } from "@t3tools/contracts/usageLedger";
import "~/index.css";
import { accountMenuModel } from "@t3tools/client-runtime/state/accountMenu";
import { syncPoolBooks } from "@t3tools/client-runtime/state/accountPools";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { PoolTurnInput } from "@t3tools/shared/accountPools";
import * as DateTime from "effect/DateTime";
import { it, expect, onTestFinished, vi } from "vite-plus/test";
import { mSource } from "gt-react";
import { page, userEvent } from "vite-plus/test/browser";
import { createStore } from "zustand";
import { render } from "../../../test/render";
import { ComposerAccountMenu, type ComposerAccount } from "./ComposerAccountMenu";
import * as Cause from "effect/Cause";
import {
  pinRefusal,
  saveThreadAccountChoice,
  useComposerAccounts,
} from "../../state/accountSwitching";
import { DraftId, useComposerDraftStore, type DraftAccount } from "../../composerDraftStore";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { RegistryContext } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { accountEnvironment } from "../../state/accounts";
import { accountPools } from "../../state/accountPools";
import { environmentPresentations } from "../../state/presentation";
import { useState } from "react";
import { AccountWaitingLine, accountWaitNames, useAccountPoolNotice } from "./accountPoolNotices";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { AccountMoveMarker } from "./AccountMoveMarker";
import { ThreadDetailsUsage } from "./ThreadDetailsUsage";
import { environmentThreadShells } from "../../state/threads";
import { makeThreadFixture } from "../../test-fixtures";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ComposerControlsBar } from "./ComposerControlsBar";
import { composerControlsProps } from "./composerControlsTestProps";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import { phone, tap } from "../settings/accountPools/testkit/phone";
const now = DateTime.makeUnsafe("2026-12-26T12:00:00Z");
const reset = DateTime.add(now, { hours: 5 });
const environmentId = EnvironmentId.make("laptop");
const stamp = { by: environmentId, at: 1 };
const poolId = AccountPoolKey.make("1");
const office = AccountPoolKey.make("2");
const home = AccountKey.make("a");
const spare = AccountKey.make("b");
const work = AccountKey.make("c");
const instance = (key: AccountKey) => ProviderInstanceId.make(key);
const account = (key: AccountKey, name: string, owner = "personal"): PoolBookAccount => ({
  key,
  provider: "claudeAgent",
  kind: "plan",
  owner,
  existence: { removed: false, stamp },
  settings: { name, icon: "house", color: "#aaaaaa", stamp },
});
const member = (accountKey: AccountKey, backup = false): PoolBookMembership => ({
  accountKey,
  poolId,
  existence: { removed: false, crossingAcceptedAt: null, stamp },
  settings: { backup, order: 0, keep: backup ? { _tag: "percent", left: 10 } : null, stamp },
});
const book: AccountPoolBook = {
  version: 1,
  accounts: [account(home, "Home"), account(spare, "Spare"), account(work, "Acme", "org:acme")],
  pools: [
    {
      id: poolId,
      provider: "claudeAgent",
      existence: { removed: false, replacedBy: null, stamp },
      settings: {
        name: "Personal",
        owner: "personal",
        switchAutomatically: true,
        keep: { _tag: "percent", left: 2 },
        stamp,
      },
    },
  ],
  memberships: [member(home), member(spare, true)],
  machineDefaults: [{ environmentId, provider: "claudeAgent", poolId, stamp }],
  instances: [],
};
const signIn = (
  accountKey: AccountKey,
  status: AccountSignIn["status"] = "signedIn",
): AccountSignIn => ({
  accountKey,
  instanceId: instance(accountKey),
  origin: "addAccount",
  status,
  mismatchKind: null,
  observedAccountKey: accountKey,
  loginExpiresAt: null,
  boundaryOverride: false,
  eligibleForAutomatic: true,
  checkedAt: now,
});
const reading = (accountKey: AccountKey, usedPercent: number): UsageAccountReading => ({
  accountKey,
  providerInstanceIds: [instance(accountKey)],
  activeSessions: 0,
  lastReadingAt: now,
  limitedUntil: null,
  windows: [
    {
      windowId: "seven_day",
      kind: "weekly",
      label: "Week",
      usedPercent,
      resetsAt: reset,
      windowDurationMins: 10080,
      observedAt: now,
      stale: false,
      pointsPerHour: null,
      pace: null,
      runsOutAt: null,
      unusedAtResetPercent: null,
    },
  ],
});
const input: PoolTurnInput = {
  environmentId,
  book,
  provider: "claudeAgent",
  signIns: [signIn(home), signIn(spare), signIn(work)],
  readings: [reading(home, 40), reading(spare, 20)],
  model: "opus",
  turnedOff: new Set(),
  withoutModel: new Set(),
  withoutMemory: new Set(),
  now,
  thread: {},
  currentAccountKey: home,
  projectPoolId: null,
  parentPoolId: null,
  choiceMadeAt: null,
  lastRunEndedAt: now,
  backgroundWork: false,
  midTurnLimit: null,
};

function setup() {
  const onChange = vi.fn(),
    onRetry = vi.fn(),
    onManage = vi.fn();
  const props = (
    facts: Partial<ComposerAccount["input"]> = {},
    options: Partial<ComposerAccount> = {},
  ) => {
    const source = { ...input, ...facts };
    return {
      input: source,
      menu: accountMenuModel(source),
      machine: "Laptop",
      offline: false,
      disabled: false,
      error: null,
      onChange,
      onManage,
      onRetry,
      onChooseModel: vi.fn(),
      onSettings: vi.fn(),
      ...options,
    } satisfies ComposerAccount;
  };
  const view = (...args: Parameters<typeof props>) => (
    <ComposerAccountMenu account={props(...args)} />
  );
  return { onChange, onRetry, onManage, view, props };
}

const button = (name: string | RegExp) => page.getByRole("button", { name });
const picked = { _tag: "picked", accountKey: spare } as const;
const pinned = { _tag: "pinned", accountKey: spare } as const;
it("marks Automatic's next turn, then checks the confirmed pick and exposes Pin and Automatic", async () => {
  const { view, onChange } = setup();
  await using screen = await render(view());
  await button(/Home/).click();
  // The account already in use is not marked as the next one.
  await expect.element(button(/^Home/).getByText("Runs next")).not.toBeInTheDocument();
  await screen.rerender(view({ readings: [reading(home, 98), reading(spare, 20)] }));
  await expect.element(button(/^Spare/).getByText("Runs next")).toBeInTheDocument();
  await screen.rerender(view());
  await expect.element(page.getByRole("switch")).not.toBeInTheDocument();
  await expect.element(page.getByText("Runs on Home until 2% is left, then Spare.")).toBeVisible();
  const row = button(/^Spare/);
  await row.click();
  expect(onChange.mock.calls).toEqual([[{ choice: picked }]]);
  await screen.rerender(view({ thread: { accountChoice: picked } }));
  await expect.element(row).toHaveAttribute("aria-pressed", "true");
  expect(row.element().querySelectorAll(".lucide-check")).toHaveLength(1);
  await expect
    .element(page.getByText("Stays on Spare until 10% is left, then Automatic."))
    .toBeVisible();
  const pin = page.getByRole("switch", { name: "Pin to Spare" });
  await pin.click();
  expect(onChange).toHaveBeenLastCalledWith({ choice: pinned });
  await screen.rerender(view({ thread: { accountChoice: pinned } }));
  await expect.element(pin).toHaveAttribute("aria-checked", "true");
  await expect.element(page.getByText("Uses all of Spare, then waits for it.")).toBeVisible();
  await pin.click();
  expect(onChange).toHaveBeenLastCalledWith({ choice: picked });
  await button("Automatic").click();
  expect(onChange).toHaveBeenLastCalledWith({ choice: { _tag: "automatic" } });
});

it("keeps the warning and both decisions inside the phone sheet and sends only on Use", async () => {
  await page.viewport(390, 844);
  const { view, onChange } = setup();
  await using _screen = await render(view());
  await button(/Home/).click();
  const sheet = page.getByRole("dialog");
  await expect.element(sheet).toHaveAttribute("data-slot", "sheet-popup");
  await expect.element(page.getByText("Runs on Home until 2% is left, then Spare.")).toBeVisible();
  const acme = button(/^Acme/);
  expect(acme.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  await acme.click();
  const warning = page.getByText(
    "Acme's admins may be able to read this conversation, and Personal's project memory. Acme may also get usage records for that work.",
    { exact: true },
  );
  await expect.element(warning).toBeVisible();
  await expect.element(button("Automatic")).not.toBeInTheDocument();
  await expect.element(warning).toHaveFocus();
  expect(sheet.element().scrollWidth).toBeLessThanOrEqual(390);
  expect(warning.element().scrollHeight).toBeLessThanOrEqual(warning.element().clientHeight);
  await button("Cancel").click();
  await expect.element(warning).not.toBeInTheDocument();
  await acme.click();
  expect(onChange).not.toHaveBeenCalled();
  await button("Use Acme").click();
  expect(onChange.mock.calls).toEqual([
    [
      {
        choice: { _tag: "picked", accountKey: work },
        crossings: [
          {
            target: { _tag: "account", accountKey: work },
            fromOwner: "personal",
            toOwner: "org:acme",
          },
        ],
      },
    ],
  ]);
});
it("fits the confirmation for a long company name inside the sheet", async () => {
  await page.viewport(390, 844);
  const { view } = setup();
  const name = "Acme Software Engineering International";
  await using _screen = await render(
    view({
      book: {
        ...book,
        accounts: [account(home, "Home"), account(spare, "Spare"), account(work, name, "org:acme")],
      },
    }),
  );
  await button(/Home/).click();
  await button(/^Acme/).click();
  const confirm = button("Use " + name);
  await expect.element(confirm).toBeVisible();
  const rect = confirm.element().getBoundingClientRect();
  expect(rect.left).toBeGreaterThanOrEqual(12);
  expect(rect.right).toBeLessThanOrEqual(378);
  expect(confirm.element().scrollWidth).toBeLessThanOrEqual(confirm.element().clientWidth);
});

it("confirms a different owner's pool and sends only its target, without the old pick", async () => {
  const { view, onChange } = setup();
  const personal = book.pools[0]!;
  await using _screen = await render(
    view({
      thread: { accountChoice: picked, accountPool: { poolId, from: "thread" } },
      book: {
        ...book,
        pools: [
          personal,
          {
            ...personal,
            id: office,
            settings: { ...personal.settings, name: "Office", owner: "org:office" },
          },
        ],
        memberships: [...book.memberships, { ...member(spare), poolId: office }],
      },
    }),
  );
  await button(/Spare/).click();
  await button(/Pool.*Personal/).click();
  await button("Office").click();
  expect(onChange).not.toHaveBeenCalled();
  await button("Use Office").click();
  expect(onChange.mock.calls).toEqual([
    [
      {
        poolId: office,
        crossings: [
          {
            target: { _tag: "pool", poolId: office },
            fromOwner: "personal",
            toOwner: "org:office",
          },
        ],
      },
    ],
  ]);
});

it("keeps signed out rows and sign-in reachable, and hides the chip with one possible account", async () => {
  const { view, onManage } = setup();
  await using screen = await render(view({ signIns: [signIn(home)] }));
  await expect.element(button(/Home/)).not.toBeInTheDocument();
  await screen.rerender(view({ signIns: [signIn(home), signIn(work)] }));
  await button(/Home/).click();
  await expect.element(button(/^Spare/)).not.toBeInTheDocument();
  await expect.element(page.getByText("Not signed in", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Spare is not signed in on Laptop.")).toBeInTheDocument();
  await button(/Sign in/).click();
  expect(onManage.mock.calls).toEqual([[spare]]);
});
it("retains Home during loading and failure, retries, then offers Add account for an empty book", async () => {
  const { view, onManage, onRetry } = setup();
  await using screen = await render(view({ state: "loading" }));
  await button(/Home/).click();
  await expect.element(page.getByText("Loading accounts…")).toBeVisible();
  await screen.rerender(view());
  await expect.element(button(/^Spare/)).toBeVisible();
  await screen.rerender(view({ state: "failed" }));
  await expect.element(page.getByText("Could not load accounts.")).toBeVisible();
  await button("Retry").click();
  expect(onRetry.mock.calls).toEqual([[]]);
  await screen.rerender(view({ book: { ...book, accounts: [] } }));
  await button("Add account").click();
  expect(onManage.mock.calls).toEqual([[null]]);
});

it("says where each pool leads before a tap", async () => {
  await page.viewport(390, 844);
  const { view } = setup();
  const [personal] = book.pools;
  await using _screen = await render(
    view({
      book: {
        ...book,
        pools: [
          personal!,
          { ...personal!, id: office, settings: { ...personal!.settings, name: null } },
        ],
        memberships: [...book.memberships, { ...member(spare), poolId: office }],
      },
    }),
  );
  await button(/Home/).click();
  await button(/Pool.*Personal/).click();
  await expect
    .element(page.getByText("This thread will use the accounts in the pool you choose."))
    .toBeVisible();
  await expect.element(button("Claude 2")).toHaveAccessibleDescription("Next turn runs on Spare");
});

it.each([390, 1280])("gives long names room and one type size at %i px", async (width) => {
  await page.viewport(width, 844);
  const { view } = setup();
  const [personal] = book.pools;
  await using _screen = await render(
    view({
      book: {
        ...book,
        accounts: [
          account(home, "Genevieve Okonkwo-Bright personal Max"),
          account(spare, "Weekend experiments and open source work"),
          account(work, "Northwind Research Platform team seat 04"),
        ],
        pools: [
          {
            ...personal!,
            settings: { ...personal!.settings, name: "Northwind Research Platform shared seats" },
          },
          { ...personal!, id: office, settings: { ...personal!.settings, name: null } },
        ],
      },
      readings: [reading(home, 100), reading(spare, 99), reading(work, 35)],
    }),
  );
  await button(/Genevieve/).click();
  await expect.element(page.getByText(/^back /).first()).toBeVisible();
  const sheet = page.getByRole("dialog").element();
  const edge = sheet.getBoundingClientRect();
  const outside = Array.from(sheet.querySelectorAll<HTMLElement>("span, p, button")).filter(
    (element) => {
      const box = element.getBoundingClientRect();
      return box.width > 0 && (box.left < edge.left - 1 || box.right > edge.right + 1);
    },
  );
  expect(outside).toEqual([]);
  const names = [
    "Genevieve Okonkwo-Bright personal Max",
    "Northwind Research Platform team seat 04",
  ];
  const styles = names.map((name) => {
    const element = page.getByRole("dialog").getByText(name, { exact: true }).element();
    const { fontSize, lineHeight } = getComputedStyle(element);
    expect(element.getBoundingClientRect().height).toBeLessThanOrEqual(
      2 * Number.parseFloat(lineHeight) + 1,
    );
    return fontSize;
  });
  expect(new Set(styles).size).toBe(1);
});
it("names no pool for the kept amount of an account outside it", async () => {
  const { view } = setup();
  const readings = [reading(home, 40), reading(spare, 20), reading(work, 98)];
  await using _screen = await render(view({ readings }));
  await button(/Home/).click();
  const kept = page.getByText("This uses the 2% left that is kept back.", { exact: true });
  await expect.element(kept).toBeVisible();
  await expect.element(page.getByText(/that Personal keeps/)).not.toBeInTheDocument();
});
it("says that picking an account at its kept amount uses the rest, and sends that on a tap", async () => {
  await using _phone = await phone();
  const send = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
  await using _screen = await render(
    <ThreadMenu
      send={send}
      facts={{ readings: [reading(home, 98), reading(spare, 20)], currentAccountKey: spare }}
    />,
  );
  await button(/Spare/).click();
  await expect.element(page.getByText("This uses the 2% left that Personal keeps.")).toBeVisible();
  await Promise.all(document.getAnimations().map((animation) => animation.finished));
  await tap(button(/^Home Paused with 2% of the week left\. Back /));
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  expect(send.mock.calls).toEqual([
    [
      {
        environmentId,
        input: { threadId, choice: { _tag: "picked", accountKey: home, spendKept: true } },
      },
    ],
  ]);
});

it("keeps the last pick visible offline and prevents changing it", async () => {
  const { view } = setup();
  await using _screen = await render(
    view({ thread: { accountChoice: picked } }, { offline: true }),
  );
  await button(/Spare/).click();
  await expect.element(button(/^Spare/)).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByText("This machine is offline, so its account can’t be changed now."))
    .toBeVisible();
  await expect.element(button("Automatic")).toBeDisabled();
  await expect.element(page.getByRole("switch")).toBeDisabled();
});

it.each([390, 1080])("opens the same choices from overflow at %i", async (width) => {
  await page.viewport(width, 844);
  const { props, onChange } = setup();
  await using _screen = await render(
    <CompactComposerControlsMenu
      account={props()}
      runtimeMode="full-access"
      runtimeModeOptions={[]}
      showPermissions={false}
      onRuntimeModeChange={() => {
        throw new Error("permissions changed");
      }}
    />,
  );
  await button("More composer controls").click();
  await page.getByRole("menuitem", { name: "Home" }).click();
  await expect.element(button("Automatic")).toBeVisible();
  expect(document.querySelector('[data-slot="sheet-popup"]') !== null).toBe(width === 390);
  await button(/^Spare/).click();
  expect(onChange.mock.calls).toEqual([[{ choice: picked }]]);
});

const gone = AccountKey.make("gone");
const threadId = ThreadId.make("thread");
function ThreadMenu({
  send,
  facts = { thread: { accountChoice: picked } },
}: {
  send: Parameters<typeof saveThreadAccountChoice>[2];
  facts?: Partial<ComposerAccount["input"]>;
}) {
  const [error, setError] = useState<string | null>(null);
  const { view } = setup();
  return view(facts, {
    error,
    onChange: async (update) => {
      setError(await saveThreadAccountChoice({ environmentId, threadId }, update, send));
    },
  });
}
it.each([
  [
    "refused",
    AsyncResult.fail(new Error("Review the warning and confirm again.")),
    "Review the warning and confirm again.",
  ],
  [
    "unknown",
    AsyncResult.failure(Cause.die(new Error("Lost connection"))),
    "The change may not have been saved.",
  ],
] as const)(
  "keeps the confirmed choice when the command result is %s",
  async (_, result, reason) => {
    const send = vi.fn().mockResolvedValueOnce(result);
    await using _screen = await render(<ThreadMenu send={send} />);
    await button(/Spare/).click();
    (button("Automatic").element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText(reason, { exact: true })).toBeVisible();
    expect(send.mock.calls).toEqual([
      [{ environmentId, input: { threadId, choice: { _tag: "automatic" } } }],
    ]);
    await expect.element(button(/^Spare/)).toHaveAttribute("aria-pressed", "true");
  },
);

it("words the refusal to move a pinned thread itself, and leaves every other failure alone", async () => {
  const facts = {
    ...input,
    book: {
      ...book,
      pools: [book.pools[0]!, namedPool(office, "Office")],
      memberships: [...book.memberships, { ...member(spare), poolId: office }],
    },
    thread: { accountChoice: pinned },
  };
  const move = { poolId: office };
  expect(pinRefusal(facts, move)).toBe("Spare is pinned to this thread. Unpin it first.");
  const forgotten = { accountChoice: { ...pinned, accountKey: gone } };
  expect(pinRefusal({ ...facts, thread: forgotten }, move)).toBe(
    "Account is pinned to this thread. Unpin it first.",
  );
  // The pool this machine starts a thread in is the one it is already on.
  expect(pinRefusal(facts, { poolId })).toBeNull();
  expect(pinRefusal(facts, { ...move, choice: picked })).toBeNull();
  expect(pinRefusal({ ...facts, thread: { accountChoice: picked } }, move)).toBeNull();
  const save = (result: unknown, refusal: string | null) =>
    saveThreadAccountChoice(
      { environmentId, threadId },
      move,
      () => Promise.resolve(result as never),
      undefined,
      refusal,
    );
  const failed = AsyncResult.fail(new Error("From the server."));
  expect(await save(failed, "Here.")).toBe("Here.");
  expect(await save(failed, null)).toBe("From the server.");
  expect(await save(AsyncResult.failure(Cause.die(new Error("Lost"))), "Here.")).toBe(
    "The change may not have been saved.",
  );
  expect(await save(AsyncResult.success(undefined), "Here.")).toBeNull();
});

function Notice({
  account,
  usedTokens,
  compact,
}: {
  account: ComposerAccount;
  usedTokens: number;
  compact: (message: "/compact") => void;
}) {
  const notice = useAccountPoolNotice(account, { usedTokens }, false, compact);
  return <ComposerBannerStack items={notice ? [notice] : []} />;
}

it("offers shortening at the token boundary only while the old account can run", async () => {
  const { props, onChange } = setup();
  const compact = vi.fn();
  const view = (used: number, tokens: number) => (
    <Notice
      account={props({ readings: [reading(home, used), reading(spare, 20)] })}
      usedTokens={tokens}
      compact={compact}
    />
  );
  await using screen = await render(view(98, 199999));
  const shorten = button("Shorten first");
  await expect.element(shorten).not.toBeInTheDocument();
  await screen.rerender(view(98, 200000));
  await shorten.click();
  expect(compact.mock.calls).toEqual([["/compact"]]);
  await screen.rerender(view(100, 200000));
  await expect.element(shorten).not.toBeInTheDocument();
  expect(onChange).not.toHaveBeenCalled();
});
it.each([{ signIns: [] }, { signIns: [signIn(spare, "mismatch"), signIn(home, "mismatch")] }])(
  "signs in the first member in order when the wait names no account (%#)",
  async (facts) => {
    const { props, onManage } = setup();
    await using _screen = await render(
      <Notice
        account={props(facts)}
        usedTokens={0}
        compact={() => {
          throw new Error("unexpected compact");
        }}
      />,
    );
    await button("Sign in").click();
    expect(onManage.mock.calls).toEqual([[home]]);
  },
);
it("does not call the signed-out account used up in the menu or above a waiting message", async () => {
  const { props, view } = setup();
  const facts = {
    signIns: [signIn(home)],
    readings: [reading(home, 100)],
    book: { ...book, pools: [...book.pools, { ...book.pools[0]!, id: office }] },
  };
  const account = props(facts);
  const wait = { reason: "limit", accountKey: home, until: reset, canSpendKept: false } as const;
  const said = /^No account in Personal can run on Laptop now\. Sends when Home is back/;
  await using _screen = await render(
    <>
      <AccountWaitingLine wait={wait} names={accountWaitNames(account, mSource)} />
      {view(facts)}
    </>,
  );
  await expect.element(page.getByRole("status").getByText(said)).toBeInTheDocument();
  await button(/^Choose account/).click();
  await expect.element(page.getByText(said).last()).toBeVisible();
  await expect.element(page.getByText(/at its limit\. Sends/)).not.toBeInTheDocument();
});
it("opens account settings for a machine restriction and the model picker for a missing model", async () => {
  const { view } = setup();
  const onSettings = vi.fn(),
    onChooseModel = vi.fn();
  await using _screen = await render(
    view(
      {
        turnedOff: new Set([instance(work)]),
        withoutModel: new Set([instance(spare)]),
        book: { ...book, pools: [...book.pools, { ...book.pools[0]!, id: office }] },
      },
      { onSettings, onChooseModel },
    ),
  );
  await button(/Home/).click();
  await expect.element(page.getByText("Not allowed here", { exact: true })).toBeVisible();
  await button("Accounts").click();
  expect(onSettings.mock.calls).toEqual([[]]);
  await button("Choose account · Home").click();
  await expect.element(page.getByText("Can't use this model", { exact: true })).toBeVisible();
  await button("Choose model").click();
  expect(onChooseModel.mock.calls).toEqual([[]]);
});

it("lets a local move pick the previous account or pin the destination", async () => {
  const { props, onChange } = setup();
  const record = {
    switchId: "move",
    environmentId,
    threadId,
    runId: null,
    threadTitle: null,
    provider: "claudeAgent",
    poolKey: poolId,
    fromAccountKey: home,
    toAccountKey: spare,
    fromInstanceId: instance(home),
    toInstanceId: instance(spare),
    at: now,
    reason: "pinned",
    cause: "picked",
    trigger: null,
    method: "nativeResume",
    contextTokens: null,
    compactedFromTokens: null,
    savedMinutes: null,
    firstTurnCacheWriteTokens: null,
    settledAt: null,
  } as const;
  await using screen = await render(
    <AccountMoveMarker record={record} book={book} account={props()} />,
  );
  await screen.getByText("Moved from Home to Spare").click();
  await button("Use Home").click();
  await button("Pin to Spare").click();
  expect(onChange.mock.calls).toEqual([
    [{ choice: { _tag: "picked", accountKey: home } }],
    [{ choice: pinned }],
  ]);

  onChange.mockClear();
  await screen.rerender(
    <AccountMoveMarker
      record={record}
      book={book}
      account={props({ readings: [reading(home, 98), reading(spare, 20)] })}
    />,
  );
  await button("Use Home").click();
  expect(onChange.mock.calls).toEqual([
    [{ choice: { _tag: "picked", accountKey: home, spendKept: true } }],
  ]);
});

/** One machine, fed into the atoms the account hooks read. */
function mockMachine(
  phase: "connected" | "offline",
  fleet: object,
  signIns: ReadonlyArray<AccountSignIn>,
  machineScope: MachineAccountScope = "any",
) {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  vi.spyOn(environmentPresentations.presentationsAtom, "read").mockReturnValue(
    new Map([
      [
        environmentId,
        {
          entry: {
            enabled: true,
            target: { _tag: "PrimaryConnectionTarget", label: "Laptop", httpBaseUrl: "" },
          },
          connection: { phase },
        },
      ],
    ]) as never,
  );
  vi.spyOn(accountEnvironment, "snapshot").mockReturnValue(
    Atom.make(
      AsyncResult.success({
        environmentId,
        accounts: book.accounts.map(({ key, provider, settings }) => ({
          key,
          provider,
          label: settings.name,
          updatedAt: now,
        })),
        pools: [],
        signIns,
        machineScope,
      }),
    ) as never,
  );
  vi.spyOn(accountPools.fleetAtom, "read").mockReturnValue(fleet as never);
}

const pickedShell = {
  source: {},
  providerInstanceId: instance(spare),
  accountChoice: picked,
  accountPool: { poolId, from: "thread" },
  pendingBackgroundTasks: [],
  latestRun: null,
} as unknown as EnvironmentThreadShell;
function ShellMenu({ shell }: { shell: EnvironmentThreadShell }) {
  const account = useComposerAccounts({
    ref: { environmentId, threadId },
    threadKey: threadId,
    draftId: null,
    draft: null,
    shell,
    provider: "claudeAgent",
    entries: [],
    model: null,
    projectPools: undefined,
    canOperate: true,
    onManage: () => {},
    onSettings: () => {},
    onChooseModel: () => {},
  });
  return account ? <ComposerAccountMenu account={account} /> : null;
}
const renderShellMenu = (shell = pickedShell) =>
  render(
    <RegistryContext value={AtomRegistry.make()}>
      <ShellMenu shell={shell} />
    </RegistryContext>,
  );

it("shows an unopened thread's saved pick from the offline machine's last pool book", async () => {
  await page.viewport(1080, 844);
  const lastBook: AccountPoolBook = {
    ...book,
    instances: [home, spare, work].map((key) => ({
      environmentId,
      instanceId: instance(key),
      accountKey: key,
      poolId,
      sharesLoginOf: null,
      stamp,
    })),
  };
  mockMachine("offline", syncPoolBooks([{ environmentId, snapshot: "offline", lastBook }]), []);
  await using _screen = await renderShellMenu();
  await button(/Choose account.*Spare/).click();
  await expect.element(button(/^Spare/)).toHaveAttribute("aria-pressed", "true");
  await expect.element(button("Automatic")).toHaveAttribute("aria-pressed", "false");
  await expect.element(button("Automatic")).toBeDisabled();
  await expect.element(page.getByRole("switch", { name: "Pin to Spare" })).toBeDisabled();
  await expect.element(button("Sign in")).not.toBeInTheDocument();
});

it("still lets a thread be moved and pinned while the pool book is read-only", async () => {
  await page.viewport(1080, 844);
  mockMachine(
    "connected",
    { book, knownBook: book, machines: [{ environmentId, snapshot: { state: "readOnly", book } }] },
    [signIn(home), signIn(spare)],
  );
  await using _screen = await renderShellMenu();
  await button(/Choose account/).click();
  await expect.element(button("Automatic")).toBeEnabled();
  await expect.element(button(/^Home/)).toBeEnabled();
  await expect.element(page.getByRole("switch", { name: "Pin to Spare" })).toBeEnabled();
});

const connectedWith = (
  shown: AccountPoolBook,
  signIns: ReadonlyArray<AccountSignIn>,
  machineScope?: MachineAccountScope,
) =>
  mockMachine(
    "connected",
    { book: shown, knownBook: shown, machines: [{ environmentId, snapshot: { book: shown } }] },
    signIns,
    machineScope,
  );

it.each([
  ["whose account left its last pool", [member(home)], undefined],
  ["whose account is in a pool", [member(home), { ...member(spare), poolId: office }], undefined],
  ["pinned to its account", [member(home)], pinned],
])(
  "offers no pool and no other account to a started thread with no recorded pool, %s",
  async (_name, memberships, accountChoice) => {
    await page.viewport(1080, 844);
    const personal = book.pools[0]!;
    connectedWith({ ...book, pools: [personal, { ...personal, id: office }], memberships }, [
      signIn(home),
      signIn(spare),
    ]);
    await using _screen = await renderShellMenu({
      ...pickedShell,
      accountChoice,
      accountPool: undefined,
    });
    await button(/Choose account.*Spare/).click();
    await expect.element(button(/^Spare/)).toBeVisible();
    await expect.element(button("Automatic")).toBeEnabled();
    await expect.element(button(/^Home/)).not.toBeInTheDocument();
    await expect.element(button(/^Pool/)).not.toBeInTheDocument();
    await expect.element(page.getByText("Runs next")).not.toBeInTheDocument();
    if (accountChoice)
      await expect.element(page.getByRole("switch", { name: "Pin to Spare" })).toBeEnabled();
  },
);

it.each([
  ["personal", false, "Waits until Home is back."],
  ["personal", true, "Acme"],
  ["any", false, "Acme"],
] as const)(
  "on a machine for %s accounts, with an exception: %s, Thread Details says what follows is %s",
  async (machineScope, boundaryOverride, following) => {
    const accepted = { removed: false, crossingAcceptedAt: 1, stamp };
    connectedWith(
      { ...book, memberships: [member(home), { ...member(work), existence: accepted }] },
      [signIn(home), { ...signIn(work), boundaryOverride }],
      machineScope,
    );
    const shell = environmentThreadShells.quietThreadShellAtom({ environmentId, threadId });
    const thread = makeThreadFixture({
      environmentId,
      id: threadId,
      accountPool: { poolId, from: "thread" },
    });
    const registry = AtomRegistry.make({ initialValues: [[shell, thread]] });
    await using screen = await render(
      <RegistryContext value={registry}>
        <ThreadDetailsUsage
          {...{ threadId, environmentId }}
          cwd={null}
          providerInstanceId={instance(home)}
          model={null}
          sources={[]}
          showLimits={false}
        />
      </RegistryContext>,
    );
    await expect.element(screen.getByText("After that")).toBeVisible();
    const row = [...screen.container.querySelectorAll("dl > div")][1]!;
    expect(row.querySelector("dd > span")?.textContent).toBe(following);
  },
);

it("keeps a former pool member picked again after its removal", async () => {
  await page.viewport(1080, 844);
  // The server dates the pick by its command, so a removal older than the pick does not end it.
  const shell = { ...pickedShell, accountChoiceAt: DateTime.makeUnsafe(10) };
  const removed = {
    ...member(spare),
    existence: { removed: true, crossingAcceptedAt: null, stamp: { by: environmentId, at: 5 } },
  };
  connectedWith({ ...book, memberships: [member(home), removed] }, [signIn(home), signIn(spare)]);
  await using _screen = await renderShellMenu(shell);
  await button(/Choose account/).click();
  await expect.element(button(/^Spare/)).toHaveAttribute("aria-pressed", "true");
  await expect.element(button("Automatic")).toHaveAttribute("aria-pressed", "false");
});

it("lets a thread of a deleted pool say yes to a replacement with another owner", async () => {
  await page.viewport(1080, 844);
  const personal = book.pools[0]!;
  connectedWith(
    {
      ...book,
      pools: [
        { ...personal, existence: { removed: true, replacedBy: office, stamp } },
        {
          ...personal,
          id: office,
          settings: { ...personal.settings, name: "Office", owner: "org:acme" },
        },
      ],
      memberships: [{ ...member(work), poolId: office }],
    },
    [signIn(home), signIn(work)],
  );
  await using _screen = await renderShellMenu({
    ...pickedShell,
    providerInstanceId: instance(home),
    accountChoice: { _tag: "automatic" },
  });
  await button(/Choose account/).click();
  await button(/Pool.*Office/).click();
  await expect.element(button("Office")).toBeEnabled();
  await button("Office").click();
  await expect.element(button("Use Office")).toBeVisible();
});

const draftId = DraftId.make("menu-draft");
function DraftMenu({
  provider,
  launch,
  onAccount,
}: {
  provider: "claudeAgent" | "codex";
  launch: (account: DraftAccount | undefined) => void;
  onAccount?: (onChange: ComposerAccount["onChange"]) => void;
}) {
  const draft = useComposerDraftStore((state) => state.draftThreadsByThreadKey[draftId] ?? null);
  const account = useComposerAccounts({
    ref: { environmentId, threadId },
    threadKey: draftId,
    draftId,
    draft,
    shell: null,
    provider,
    entries: [],
    model: null,
    projectPools: undefined,
    canOperate: true,
    onManage: () => {},
    onSettings: () => {},
    onChooseModel: () => {},
  });
  // ChatView spreads this into thread.create.
  launch(account?.draftAccount);
  if (account) onAccount?.(account.onChange);
  return account ? <ComposerAccountMenu account={account} /> : null;
}

it("launches a draft with both yeses, and with none of another provider's choices", async () => {
  await page.viewport(1080, 844);
  const codexPool = AccountPoolKey.make("3");
  const codex = AccountKey.make("d");
  const codexSpare = AccountKey.make("e");
  const codexAccount = (key: AccountKey, name: string): PoolBookAccount => ({
    ...account(key, name),
    provider: "codex",
  });
  const personal = book.pools[0]!;
  const full: AccountPoolBook = {
    ...book,
    accounts: [...book.accounts, codexAccount(codex, "Plus"), codexAccount(codexSpare, "Pro")],
    pools: [
      personal,
      {
        ...personal,
        id: office,
        settings: { ...personal.settings, name: "Office", owner: "org:acme" },
      },
      { ...personal, id: codexPool, provider: "codex" },
    ],
    memberships: [
      ...book.memberships,
      { ...member(work), poolId: office },
      { ...member(codex), poolId: codexPool },
      { ...member(codexSpare), poolId: codexPool },
    ],
    machineDefaults: [
      ...book.machineDefaults,
      { environmentId, provider: "codex", poolId: codexPool, stamp },
    ],
  };
  const signIns = [home, spare, work, codex, codexSpare].map((key) => signIn(key));
  mockMachine(
    "connected",
    { book: full, knownBook: full, machines: [{ environmentId, snapshot: { book: full } }] },
    signIns,
  );
  const registry = AtomRegistry.make();
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(environmentId, ProjectId.make("project")), draftId, {
      threadId,
    });

  const launch = vi.fn();
  const menu = (provider: "claudeAgent" | "codex") => (
    <RegistryContext value={registry}>
      <DraftMenu provider={provider} launch={launch} />
    </RegistryContext>
  );
  const launched = () => launch.mock.lastCall?.[0];
  await using screen = await render(menu("claudeAgent"));
  await button(/Choose account/).click();
  await button(/Pool.*Personal/).click();
  await button("Office").click();
  await button("Use Office").click();
  await button(/^Home/).click();
  await button("Use Home").click();
  const chosen = {
    poolId: office,
    choice: { _tag: "picked", accountKey: home },
    crossings: [
      { target: { _tag: "pool", poolId: office }, fromOwner: "personal", toOwner: "org:acme" },
      { target: { _tag: "account", accountKey: home }, fromOwner: "org:acme", toOwner: "personal" },
    ],
  };
  await expect.poll(launched).toEqual(chosen);

  await screen.rerender(menu("codex"));
  await expect.poll(launched).toEqual({});
  await button(/^Pro/).click();
  await expect.poll(launched).toEqual({ choice: { _tag: "picked", accountKey: codexSpare } });
});

const namedPool = (id: AccountPoolKey, name: string) => ({
  ...book.pools[0]!,
  id,
  settings: { ...book.pools[0]!.settings, name },
});

it("previews another pool as Automatic for a picked thread and a picked draft", async () => {
  const { view } = setup();
  const facts = {
    thread: { accountChoice: picked, accountPool: { poolId, from: "thread" } },
    book: {
      ...book,
      pools: [book.pools[0]!, namedPool(office, "Office")],
      memberships: [...book.memberships, { ...member(home), poolId: office }],
    },
  } satisfies Partial<ComposerAccount["input"]>;
  await using screen = await render(view(facts));
  await button(/Spare/).click();
  await button(/Pool.*Personal/).click();
  await expect.element(button("Office")).toHaveAccessibleDescription("Next turn runs on Home");
  await screen.rerender(view({ ...facts, draft: true, currentAccountKey: null }));
  await expect.element(button("Office")).toHaveAccessibleDescription("Next turn runs on Home");
  await screen.rerender(view({ ...facts, thread: { ...facts.thread, accountChoice: pinned } }));
  await expect
    .element(page.getByText("Spare is pinned to this thread. Unpin it first.", { exact: true }))
    .toBeVisible();
  await expect.element(button("Office")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Personal", exact: true }))
    .not.toBeInTheDocument();
});

it("keeps a draft's pin when its own pool is named, and refuses every other pool", async () => {
  await page.viewport(1080, 844);
  const full: AccountPoolBook = {
    ...book,
    pools: [book.pools[0]!, namedPool(office, "Office")],
    memberships: [...book.memberships, { ...member(spare), poolId: office }],
  };
  mockMachine(
    "connected",
    { book: full, knownBook: full, machines: [{ environmentId, snapshot: { book: full } }] },
    [home, spare].map((key) => signIn(key)),
  );
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("project")),
    draftId,
    { threadId },
  );
  store.setDraftAccountChoice(draftId, { poolId, choice: pinned });
  const launch = vi.fn();
  let change: ComposerAccount["onChange"] | undefined;
  await using _screen = await render(
    <RegistryContext value={AtomRegistry.make()}>
      <DraftMenu provider="claudeAgent" launch={launch} onAccount={(next) => (change = next)} />
    </RegistryContext>,
  );
  const launched = () => launch.mock.lastCall?.[0];
  await button(/Choose account/).click();
  change?.({ poolId: office });
  await expect
    .element(page.getByText("Spare is pinned to this thread. Unpin it first.", { exact: true }))
    .toBeVisible();
  expect(launched()).toEqual({ poolId, choice: pinned });
  change?.({ poolId });
  expect(store.getDraftSession(draftId)?.account).toEqual({ poolId, choice: pinned });
});

it.each([
  { place: "beside the account chip", facts: {}, hidden: false, badge: false },
  { place: "with the chip folded away", facts: {}, hidden: true, badge: true },
  {
    place: "on a thread with no account",
    facts: { currentAccountKey: null, book: { ...book, memberships: [] } },
    hidden: false,
    badge: false,
  },
])("shows the account's letter on the model picker $place: $badge", async (expected) => {
  const { props } = setup();
  const menu = props(expected.facts);
  const entries = deriveProviderInstanceEntries([
    {
      instanceId: composerControlsProps.selectedInstanceId,
      driver: composerControlsProps.selectedProvider,
      displayName: "Zebra",
      accentColor: "#9a5bd8",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ]);
  await using screen = await render(
    <ComposerControlsBar
      {...composerControlsProps}
      composerControlsHidden={expected.hidden}
      providerInstanceEntries={entries}
      account={menu}
      modelPickerOpen={createStore(() => false)}
    />,
  );
  await expect
    .element(screen.getByRole("button", { name: composerControlsProps.selectedModel, exact: true }))
    .toBeInTheDocument();
  expect(screen.getByText("ZE", { exact: true }).elements()).toHaveLength(expected.badge ? 1 : 0);
});
