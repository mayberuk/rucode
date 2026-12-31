import {
  AccountPoolError,
  type AccountPoolBook,
  type AccountPoolEdit,
  type AccountPoolSnapshot,
} from "@t3tools/contracts/accountPools";
import {
  AccountRegistryError,
  type AccountKey,
  type AccountSignInStatus,
} from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { UsageReadError } from "@t3tools/contracts/usage";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import {
  ENVIRONMENT_ID,
  addSecondEnvironment,
  answerRpc,
  installFakeDriver,
  installFakeEnvironment,
} from "../../../test/fakeEnvironment";
import { act, fakeTimers } from "../../../test/render";
import { fits, phone, tap } from "./accountPools/testkit/phone";
import {
  blue,
  book,
  green,
  laptop,
  main,
  now,
  office,
  personal,
  pool,
  pro,
  spare,
  stamp,
  studio,
  team,
  tools,
  values,
} from "./accountPools/testkit/pools";
import "~/index.css";

await installFakeDriver();
const { openApp, finishTestAfter } = await import("../../../test/openApp");
const { refreshUsageRead } = await import("~/state/usageInsights");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");

const liveBook: AccountPoolBook = {
  ...book,
  machineDefaults: book.machineDefaults.map((d) =>
    d.environmentId === studio ? { ...d, environmentId: ENVIRONMENT_ID } : d,
  ),
};
const switchedOff: AccountPoolBook = {
  ...liveBook,
  pools: liveBook.pools.map((row) =>
    row.id === team
      ? {
          ...row,
          settings: { ...row.settings, switchAutomatically: false, stamp: { ...stamp, at: 20 } },
        }
      : row,
  ),
};
const readyPools = (held: AccountPoolBook = liveBook): AccountPoolSnapshot => ({
  state: "ready",
  book: held,
  conversion: null,
});

type Answers = Record<string, (input: never) => unknown>;

interface MachineOptions {
  readonly status?: readonly [AccountKey, AccountSignInStatus];
  /** Account snapshots wait for this, as when pools arrive first. */
  readonly accounts?: Promise<void>;
  readonly usageFails?: boolean;
  readonly readings?: typeof values;
  readonly withoutLaptop?: boolean;
  readonly onPhone?: boolean;
  /** RPC methods a machine answers its own way. */
  readonly studioAnswers?: Answers;
  readonly laptopAnswers?: Answers;
}

function fakeMachine(
  environmentId: EnvironmentId,
  keys: ReadonlyArray<AccountKey>,
  options: MachineOptions,
  usage: { fails: boolean },
) {
  let latest: AccountPoolSnapshot | null = null;
  let send: ((snapshot: AccountPoolSnapshot) => void) | null = null;
  const answers = {
    [WS_METHODS.usageRead]: () =>
      Effect.suspend(() => {
        if (usage.fails) {
          return Effect.fail(
            new UsageReadError({ reason: "scanFailed", detail: "The scan failed." }),
          );
        }
        return Effect.succeed({
          asOf: now,
          partial: false,
          machines: [{ environmentId, label: environmentId, state: "answered", lastSeenAt: now }],
          answers: [
            {
              environmentId,
              asOf: now,
              status: {
                state: "ready",
                reason: null,
                lastIngestAt: null,
                otelReceiver: "off",
              },
              body: { _tag: "accounts", result: options.readings ?? values },
            },
          ],
        });
      }),
    [WS_METHODS.accountsSubscribe]: () =>
      Stream.concat(
        Stream.fromEffect(
          Effect.promise(async () => options.accounts).pipe(
            Effect.as({
              environmentId,
              machineScope: "any",
              accounts: keys.map((key) => ({
                key,
                provider: key === pro ? "codex" : "claudeAgent",
                organizationId: null,
                planKind: "individual",
                plan: "max",
                label: key,
                scope: "personal",
                color: "#9a5bd8",
                icon: "house",
                poolOverride: null,
                createdAt: now,
                updatedAt: now,
              })),
              pools: [],
              signIns: keys.map((accountKey) => ({
                accountKey,
                instanceId: ProviderInstanceId.make(accountKey),
                status: options.status?.[0] === accountKey ? options.status[1] : "signedIn",
                origin: "rucode",
                mismatchKind:
                  options.status?.[0] === accountKey && options.status[1] === "mismatch"
                    ? "otherAccount"
                    : null,
                observedAccountKey: accountKey,
                loginExpiresAt: null,
                checkedAt: now,
                boundaryOverride: false,
                eligibleForAutomatic: true,
              })),
            }),
          ),
        ),
        Stream.never,
      ),
    [WS_METHODS.accountsPoolsMerge]: () => Effect.void,
    [WS_METHODS.accountsPoolsSubscribe]: () =>
      Stream.callback<AccountPoolSnapshot>((queue) =>
        Effect.sync(() => {
          send = (snapshot) => Queue.offerUnsafe(queue, snapshot);
          if (latest) send(latest);
        }),
      ),
  };
  return {
    answers,
    sendPools(snapshot: AccountPoolSnapshot) {
      latest = snapshot;
      send?.(snapshot);
    },
    /** Holds a snapshot its open subscription never hears of; only a new one reads it. */
    keepPools(snapshot: AccountPoolSnapshot) {
      latest = snapshot;
    },
    /** A new subscription hears nothing, as from a machine that has gone quiet. */
    silence() {
      latest = null;
    },
  };
}

/** Usage is still being read while Add is off. */
const settled = () => expect.element(button("Add")).toBeEnabled();

/** The settings page over a connected studio and laptop that send no pools until a test says so. */
async function openAccounts(options: MachineOptions = {}) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  if (options.onPhone) stack.use(await phone());
  else await page.viewport(1280, 800);
  vi.setSystemTime(DateTime.toDate(now));
  stack.defer(() => void vi.useRealTimers());
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());
  stack.use(installFakeEnvironment([]));
  const usage = { fails: options.usageFails === true };
  const desk = fakeMachine(ENVIRONMENT_ID, [office], options, usage);
  const portable = fakeMachine(laptop, [main, spare, blue, green, pro], options, usage);
  for (const [method, handler] of Object.entries({ ...desk.answers, ...options.studioAnswers })) {
    stack.use(answerRpc(method, handler));
  }
  stack.use(await openApp("/settings/accounts"));
  const second = options.withoutLaptop
    ? null
    : stack.use(
        await addSecondEnvironment([], {
          environmentId: laptop,
          label: "Laptop",
          answers: { ...portable.answers, ...options.laptopAnswers },
        }),
      );
  const owned = stack.move();
  return {
    studio: desk,
    laptop: portable,
    usage,
    /** The app's own periodic re-read. */
    readUsageAgain: () => refreshUsageRead([ENVIRONMENT_ID, laptop], { _tag: "accounts" }),
    dropLaptop: () => second?.drop(),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

const button = (name: string) => page.getByRole("button", { name, exact: true });
const panel = () => page.getByRole("complementary", { name: "Details" });
const line = () =>
  document.querySelector('path[data-machine="laptop"][data-provider="claudeAgent"]');
const order = () =>
  Array.from(
    page
      .getByRole("group", { name: "Personal", exact: true })
      .element()
      .querySelectorAll("[data-member]"),
    (row) => row.getAttribute("aria-label"),
  );

const notice = { at: 10, notes: [], canUndo: true, dismissed: false, setupHomes: [] };
const undonePools = { state: "undone", book: emptyPoolBook(), conversion: null } as const;

it("opens on the pools page, with details beside it for whatever is selected", async () => {
  await using live = await openAccounts({
    readings: values.filter((row) => row.accountKey !== spare),
  });
  live.laptop.sendPools(readyPools());
  live.studio.sendPools(readyPools());
  await expect
    .element(button("Home in Personal").getByText("Week: 36% left", { exact: false }))
    .toBeVisible();
  await expect
    .element(
      button("Home in Personal")
        .getByText(/resets Tue/)
        .first(),
    )
    .toBeVisible();
  await expect
    .element(button("Spare in Personal").getByText("Usage unknown", { exact: true }))
    .toBeInTheDocument();
  await expect.element(panel()).not.toBeInTheDocument();
  await button("Home in Personal").click();
  await expect.element(panel().getByRole("heading", { name: "Home" })).toBeVisible();
  await button("Studio tools").click();
  await expect.element(panel().getByRole("heading", { name: "Studio tools" })).toBeVisible();
  await button("Render scenarios").click();
  await expect.element(panel().getByRole("heading", { name: "Render scenarios" })).toBeVisible();
  await expect
    .element(panel().getByRole("combobox", { name: "Claude pool" }))
    .toHaveTextContent("Work");
});

it("keeps the pools when Undo is refused, undoes them on Retry, and can convert again", async () => {
  const converted = { ...readyPools(), conversion: notice };
  let refuses = true;
  await using live = await openAccounts({
    withoutLaptop: true,
    studioAnswers: {
      [WS_METHODS.accountsPoolsUndoConversion]: () =>
        Effect.suspend(() => {
          if (refuses) {
            return Effect.fail(
              new AccountPoolError({ reason: "bookReadOnly", message: "The disk is read-only." }),
            );
          }
          live.studio.sendPools(undonePools);
          return Effect.void;
        }),
      [WS_METHODS.accountsPoolsConvertAgain]: () =>
        Effect.sync(() => live.studio.sendPools(converted)),
    },
  });
  live.studio.sendPools(converted);
  await expect
    .element(page.getByText("Your accounts are now in pools. Nothing was signed out."))
    .toBeVisible();
  await button("Undo").click();
  await expect
    .element(
      page.getByRole("alert").getByText("Account pool changes cannot be saved on this machine."),
    )
    .toBeVisible();
  await expect.element(button("Home in Personal")).toBeVisible();
  refuses = false;
  await button("Retry").click();
  await expect.element(button("Move into pools")).toBeEnabled();
  await expect.element(button("Home in Personal")).not.toBeInTheDocument();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await button("Move into pools").click();
  await expect.element(button("Home in Personal")).toBeVisible();
});

it("undoes the conversion only on the machine whose first-open line is still up", async () => {
  const asked: string[] = [];
  await using live = await openAccounts({
    studioAnswers: {
      [WS_METHODS.accountsPoolsUndoConversion]: () =>
        Effect.sync(() => {
          asked.push("studio");
          live.studio.sendPools(undonePools);
        }),
    },
    laptopAnswers: {
      [WS_METHODS.accountsPoolsUndoConversion]: () => Effect.sync(() => void asked.push("laptop")),
    },
  });
  live.laptop.sendPools({ ...readyPools(), conversion: { ...notice, dismissed: true } });
  live.studio.sendPools({ ...readyPools(), conversion: notice });
  await button("Undo").click();
  await expect.element(button("Undo")).not.toBeInTheDocument();
  await expect.element(button("Home in Personal")).toBeVisible();
  expect(asked).toEqual(["studio"]);
});

it("stops loading after 30 seconds without an answer, and opens once pools arrive", async () => {
  using _timers = fakeTimers({ shouldAdvanceTime: true });
  await using live = await openAccounts({ withoutLaptop: true });
  await expect.element(page.getByText("Loading accounts…")).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  await expect.element(page.getByRole("alert").getByText("Could not load accounts.")).toBeVisible();
  await expect.element(page.getByText("Loading accounts…")).not.toBeInTheDocument();
  await expect.element(button("Retry")).toBeEnabled();
  live.studio.sendPools(readyPools());
  await expect.element(button("Home in Personal")).toBeVisible();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

it("offers Retry when the pools cannot be read, and opens on them after it", async () => {
  let fails = true;
  await using _live = await openAccounts({
    withoutLaptop: true,
    studioAnswers: {
      [WS_METHODS.accountsPoolsSubscribe]: () =>
        Stream.suspend(() =>
          fails
            ? Stream.fail(
                new AccountPoolError({ reason: "bookReadOnly", message: "The disk is gone." }),
              )
            : Stream.concat(Stream.make(readyPools()), Stream.never),
        ),
    },
  });
  await expect.element(page.getByRole("alert").getByText("Could not load accounts.")).toBeVisible();
  fails = false;
  await button("Retry").click();
  await expect.element(button("Home in Personal")).toBeVisible();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

it("shows Add account when there are none, and opens the dialog that adds one", async () => {
  await using live = await openAccounts({ withoutLaptop: true, readings: [] });
  live.studio.sendPools(readyPools(emptyPoolBook()));
  await expect.element(page.getByText("No accounts yet")).toBeVisible();
  await button("Add account").click();
  await expect
    .element(page.getByRole("dialog", { name: "Add a Claude account", exact: true }))
    .toBeVisible();
});

const olderVersion: Answers = {
  [WS_METHODS.accountsPoolsSubscribe]: () =>
    Stream.die(`Unknown request tag: ${WS_METHODS.accountsPoolsSubscribe}`),
};

it("says an older machine needs an update, and still saves an edit on the other", async () => {
  const edits: AccountPoolEdit[] = [];
  await using live = await openAccounts({
    laptopAnswers: olderVersion,
    studioAnswers: {
      [WS_METHODS.accountsPoolsEdit]: ({ edit }: { readonly edit: AccountPoolEdit }) =>
        Effect.sync(() => {
          edits.push(edit);
          live.studio.sendPools(readyPools(switchedOff));
        }),
    },
  });
  live.studio.sendPools(readyPools());
  await expect
    .element(button("Laptop").getByText("Needs an update", { exact: true }))
    .toBeVisible();
  await button("Work").click();
  const automatic = panel().getByRole("switch", { name: "Switch automatically" });
  await expect.element(automatic).toBeChecked();
  await automatic.click();
  await expect.element(automatic).not.toBeChecked();
  expect(edits).toEqual([{ _tag: "setPoolSwitch", poolId: team, switchAutomatically: false }]);
});

it("still signs out of an older machine while another machine has pools", async () => {
  const signedOut: unknown[] = [];
  await using live = await openAccounts({
    laptopAnswers: {
      ...olderVersion,
      [WS_METHODS.accountsSignOut]: (input) => Effect.sync(() => void signedOut.push(input)),
    },
  });
  live.studio.sendPools(readyPools());
  await expect.element(button("Work")).toBeVisible();
  const older = page.getByRole("group", { name: "Laptop", exact: true });
  await older.getByRole("button", { name: "Sign out" }).first().click();
  await older.getByRole("group").getByRole("button", { name: "Sign out" }).click();
  await expect.poll(() => signedOut).toEqual([{ instanceId: main }]);
});

it("says what each machine needs when none has pools, and still signs accounts out", async () => {
  const signedOut: unknown[] = [];
  await using live = await openAccounts({
    laptopAnswers: {
      ...olderVersion,
      [WS_METHODS.accountsSignOut]: (input) => Effect.sync(() => void signedOut.push(input)),
    },
  });
  live.studio.sendPools({
    state: "notConverted",
    book: emptyPoolBook(),
    conversion: { ...notice, canUndo: false, notes: ["Could not back up the account registry."] },
  });
  await expect
    .element(
      page.getByText("RuCode on Laptop needs an update before its accounts can be in pools."),
    )
    .toBeVisible();
  await expect
    .element(
      page.getByText(
        "Could not move the accounts on Render scenarios into pools. Restart RuCode there to try again.",
      ),
    )
    .toBeVisible();
  await expect.element(page.getByText("Could not back up the account registry.")).toBeVisible();
  await expect.element(button("Retry")).not.toBeInTheDocument();
  await expect.element(button("Move into pools")).not.toBeInTheDocument();
  const older = page.getByRole("group", { name: "Laptop", exact: true });
  await older.getByRole("button", { name: "Sign out" }).first().click();
  await older.getByRole("group").getByRole("button", { name: "Sign out" }).click();
  await expect.poll(() => signedOut).toEqual([{ instanceId: main }]);
});

it("offers to move an undone machine back, and shows no pools for it until then", async () => {
  const asked: string[] = [];
  await using live = await openAccounts({
    laptopAnswers: {
      [WS_METHODS.accountsPoolsConvertAgain]: () =>
        Effect.sync(() => {
          asked.push("laptop");
          live.laptop.sendPools(readyPools());
        }),
    },
    studioAnswers: {
      [WS_METHODS.accountsPoolsConvertAgain]: () => Effect.sync(() => void asked.push("studio")),
    },
  });
  live.laptop.sendPools(undonePools);
  live.studio.sendPools(readyPools());
  await expect.element(button("Laptop").getByText("Not in pools", { exact: true })).toBeVisible();
  await expect.element(button("Laptop").getByText(/thread/)).not.toBeInTheDocument();
  expect(line()).toBeNull();
  await button("Laptop").click();
  await expect.element(panel().getByText(/^Accounts on Laptop are not in pools/)).toBeVisible();
  await expect
    .element(panel().getByRole("combobox", { name: "Claude pool" }))
    .not.toBeInTheDocument();
  await panel().getByRole("button", { name: "Close" }).click();
  await button("Move into pools").click();
  await expect.element(button("Move into pools")).not.toBeInTheDocument();
  expect(asked).toEqual(["laptop"]);
  await expect.poll(line).not.toBeNull();
});

it("signs out where the pool file is read-only, and holds back the sign-in it would refuse", async () => {
  await using live = await openAccounts({ status: [main, "expired"] });
  const readOnly = { state: "readOnly", book: liveBook, conversion: null } as const;
  live.laptop.sendPools(readOnly);
  live.studio.sendPools(readOnly);
  await button("Home in Personal").click();
  await expect.element(panel().getByRole("button", { name: "Sign out" })).toBeEnabled();
  await expect
    .element(panel().getByRole("button", { name: "Sign in again on Laptop" }))
    .toBeDisabled();
});

it("explains a sign-in to a different account, and can keep it as a new one", async () => {
  const resolved: unknown[] = [];
  await using live = await openAccounts({
    status: [main, "mismatch"],
    laptopAnswers: {
      [WS_METHODS.accountsResolveMismatch]: (input) => Effect.sync(() => void resolved.push(input)),
    },
  });
  live.laptop.sendPools(readyPools());
  live.studio.sendPools(readyPools());
  await expect
    .element(page.getByText("Laptop is signed in to a different account than Home."))
    .toBeVisible();
  await expect
    .element(button("Home in Personal").getByText("Different account", { exact: true }))
    .toBeVisible();
  await button("Use as a new account").click();
  await expect.poll(() => resolved).toEqual([{ instanceId: main, resolution: "registerAsNew" }]);
});

it("lets pools be edited again when the machine that lost an answer stays quiet", async () => {
  using _timers = fakeTimers({ shouldAdvanceTime: true });
  await using live = await openAccounts({
    withoutLaptop: true,
    studioAnswers: {
      [WS_METHODS.accountsPoolsEdit]: () => Effect.die(new Error("Connection lost.")),
    },
  });
  live.studio.sendPools(readyPools());
  await button("Work").click();
  const automatic = panel().getByRole("switch", { name: "Switch automatically" });
  await automatic.click();
  await expect.element(page.getByText("The change may not have been saved.")).toBeVisible();
  live.studio.silence();
  await button("Retry").click();
  await expect.element(automatic).toBeDisabled();
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  await expect.element(automatic).toBeEnabled();
});

it("keeps the last confirmed state after a lost answer, and reads it again without a second edit", async () => {
  let edits = 0;
  await using live = await openAccounts({
    withoutLaptop: true,
    studioAnswers: {
      [WS_METHODS.accountsPoolsEdit]: () =>
        Effect.suspend(() => {
          edits += 1;
          return Effect.die(new Error("Connection lost."));
        }),
    },
  });
  live.studio.sendPools(readyPools());
  await button("Work").click();
  const automatic = panel().getByRole("switch", { name: "Switch automatically" });
  await automatic.click();
  await expect.element(page.getByText("The change may not have been saved.")).toBeVisible();
  await expect.element(automatic).toBeChecked();
  await expect.element(automatic).toBeDisabled();
  live.studio.keepPools(readyPools(switchedOff));
  vi.setSystemTime(DateTime.toDate(DateTime.add(now, { seconds: 5 })));
  await button("Retry").click();
  await expect.element(automatic).not.toBeChecked();
  await expect.element(automatic).toBeEnabled();
  await expect
    .element(page.getByText("The change may not have been saved."))
    .not.toBeInTheDocument();
  expect(edits).toBe(1);
});

it("signs an account in again where it was, and elsewhere on a machine without it", async () => {
  await using live = await openAccounts({ status: [main, "expired"] });
  live.laptop.sendPools(readyPools());
  live.studio.sendPools(readyPools());
  await button("Sign in again on Laptop").first().click();
  const again = page.getByRole("dialog", { name: /^Sign in again/ });
  await expect.element(again).toBeVisible();
  await again.getByRole("button", { name: "Close" }).click();
  await expect.element(again).not.toBeInTheDocument();
  await button("Home in Personal").click();
  await panel().getByRole("button", { name: "Sign in again on Render scenarios" }).click();
  await expect
    .element(page.getByRole("dialog", { name: /^Sign in on another machine/ }))
    .toBeVisible();
});

it("signs out only after the inline confirmation, and keeps it open when signing out fails", async () => {
  const signedOut: unknown[] = [];
  let fails = true;
  await using live = await openAccounts({
    laptopAnswers: {
      [WS_METHODS.accountsSignOut]: (input) =>
        Effect.suspend(() => {
          signedOut.push(input);
          return fails
            ? Effect.fail(
                new AccountRegistryError({
                  reason: "probeFailed",
                  message: "It is still running.",
                }),
              )
            : Effect.void;
        }),
    },
  });
  live.laptop.sendPools(readyPools());
  live.studio.sendPools(readyPools());
  await button("Home in Personal").click();
  const signOut = panel().getByRole("button", { name: "Sign out" });
  const question = panel().getByText(
    "Sign out of Home on Laptop? Agents running on it there stop.",
  );
  await signOut.click();
  await expect.element(question).toBeVisible();
  expect(signedOut).toEqual([]);
  await signOut.click();
  await expect.element(panel().getByRole("alert")).toHaveTextContent("It is still running.");
  await expect.element(question).toBeVisible();
  fails = false;
  await signOut.click();
  await expect.element(question).not.toBeInTheDocument();
  expect(signedOut).toEqual([{ instanceId: main }, { instanceId: main }]);
});

it("fits the page, its details and the Add dialog on a phone", async () => {
  await using live = await openAccounts({ onPhone: true });
  live.laptop.sendPools(readyPools());
  live.studio.sendPools(readyPools());
  const wide = () => document.documentElement.scrollWidth;
  await expect
    .element(button("Home in Personal").getByText("Week: 36% left", { exact: false }))
    .toBeVisible();
  await settled();
  await tap(button("Home in Personal"));
  const details = page.getByRole("dialog", { name: "Home", exact: true });
  await expect.element(details).toBeVisible();
  await vi.waitFor(() => fits(details.element()));
  await tap(details.getByRole("button", { name: "Close" }));
  await expect.element(details).not.toBeInTheDocument();
  expect(wide()).toBe(390);
  await tap(button("Add"));
  await tap(page.getByRole("menuitem", { name: "New account" }));
  const dialog = page.getByRole("dialog", { name: "Add a Claude account" });
  await expect.element(dialog).toBeVisible();
  await vi.waitFor(() => fits(dialog.element()));
  expect(wide()).toBe(390);
});

it("keeps the last line and machine pool offline even if another machine reports a different default", async () => {
  await using live = await openAccounts();
  live.laptop.sendPools(readyPools());
  live.studio.sendPools(readyPools());
  await expect.poll(() => line()?.getAttribute("stroke")).toBe("#9a5bd8");
  live.dropLaptop();
  live.studio.sendPools(
    readyPools({
      ...liveBook,
      pools: [pool(personal, "Personal"), pool(team, "Office"), pool(tools, "Studio tools")],
      machineDefaults: liveBook.machineDefaults.map((d) =>
        d.poolId === personal ? { ...d, poolId: team } : d,
      ),
    }),
  );
  await expect.element(button("Office")).toBeVisible();
  await expect.element(button("Laptop").getByText("Offline", { exact: true })).toBeVisible();
  expect(line()?.getAttribute("data-state")).toBe("unknown");
  await button("Laptop").click();
  await expect
    .element(panel().getByRole("combobox", { name: "Claude pool" }))
    .toHaveTextContent("Personal");
});

it("shows an offline machine its book pools and unknown sign-ins when opened before any snapshot", async () => {
  await using live = await openAccounts();
  await expect.element(page.getByText("Loading accounts…")).toBeVisible();
  live.dropLaptop();
  live.studio.sendPools(readyPools());
  await button("Laptop").click();
  await expect
    .element(panel().getByRole("combobox", { name: "Claude pool" }))
    .toHaveTextContent("Personal");
  await expect
    .element(panel().getByRole("combobox", { name: "Codex pool" }))
    .toHaveTextContent("Studio tools");
  await expect
    .element(button("Home in Personal").getByText("Sign-in not checked", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("Not signed in")).not.toBeInTheDocument();
  await button("Personal").click();
  await expect
    .element(
      panel()
        .getByText(/^Laptop is offline/)
        .first(),
    )
    .toBeVisible();
  await expect
    .element(panel().getByText("No account here can run in the next two days."))
    .not.toBeInTheDocument();
  await button("Work").click();
  await expect.element(panel().getByRole("heading", { name: "Work" })).toBeVisible();
  await expect.element(panel().getByText("Laptop", { exact: true })).not.toBeInTheDocument();
});

it("shows a pending and then a lost answer to converting again, with no second attempt", async () => {
  const answer = Promise.withResolvers<void>();
  const lost: Answers = {
    [WS_METHODS.accountsPoolsConvertAgain]: () =>
      Effect.promise(() => answer.promise).pipe(
        Effect.andThen(Effect.die(new Error("Connection lost."))),
      ),
  };
  await using live = await openAccounts({ studioAnswers: lost, laptopAnswers: lost });
  live.laptop.sendPools(undonePools);
  live.studio.sendPools(undonePools);
  const again = button("Move into pools").first();
  await again.click();
  await expect.element(page.getByText("Saving…")).toBeVisible();
  await expect.element(again).toBeDisabled();
  answer.resolve();
  await expect.element(page.getByText("The change may not have been saved.")).toBeVisible();
  await expect.element(again).toBeDisabled();
  await expect.element(button("Retry")).toBeEnabled();
});

it("calls sign-ins unknown while pools have arrived and accounts have not", async () => {
  const accounts = Promise.withResolvers<void>();
  await using live = await openAccounts({ accounts: accounts.promise });
  live.laptop.sendPools(readyPools());
  live.studio.sendPools(readyPools());
  await button("Personal").click();
  await expect
    .element(panel().getByText("Laptop has not said if Personal is signed in."))
    .toBeVisible();
  await expect
    .element(panel().getByText("No account here can run in the next two days."))
    .not.toBeInTheDocument();
  await button("Home in Personal").click();
  await expect
    .element(button("Home in Personal").getByText("Sign-in not checked", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("Not signed in")).not.toBeInTheDocument();
  await expect
    .element(panel().getByRole("button", { name: "Sign in again on Laptop" }))
    .not.toBeInTheDocument();
  accounts.resolve();
  await expect.element(panel().getByRole("button", { name: "Sign out" })).toBeEnabled();
  await expect.element(page.getByText("Sign-in not checked")).not.toBeInTheDocument();
});

it("offers sign out and another check for a sign-in that is not checked yet", async () => {
  const checked: unknown[] = [];
  await using live = await openAccounts({
    status: [main, "unknown"],
    laptopAnswers: {
      [WS_METHODS.accountsRecheck]: (input) => Effect.sync(() => void checked.push(input)),
    },
  });
  live.laptop.sendPools(readyPools());
  live.studio.sendPools(readyPools());
  await button("Home in Personal").click();
  await expect
    .element(panel().getByText("Laptop has not said if Home is signed in."))
    .toBeVisible();
  await expect.element(panel().getByRole("button", { name: "Sign out" })).toBeEnabled();
  await expect
    .element(panel().getByRole("button", { name: "Sign in again on Laptop" }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("heading", { name: "Needs attention" }))
    .not.toBeInTheDocument();
  await expect
    .element(button("Home in Personal").getByText("Not signed in"))
    .not.toBeInTheDocument();
  await button("Laptop").click();
  await expect
    .element(panel().getByText("Laptop has not said if Home is signed in."))
    .toBeVisible();
  await panel().getByRole("button", { name: "Check again" }).click();
  await expect.poll(() => checked).toContainEqual({ instanceId: main });
  await expect
    .element(panel().getByRole("button", { name: "Sign in to Home" }))
    .not.toBeInTheDocument();
});

it("says usage is unavailable when a read-only copy has its pools but no readings", async () => {
  await using live = await openAccounts({ usageFails: true });
  const readOnly = { state: "readOnly", book: liveBook, conversion: null } as const;
  live.laptop.sendPools(readOnly);
  live.studio.sendPools(readOnly);
  await expect.element(page.getByRole("alert").getByText("Usage unavailable")).toBeVisible();
  await expect
    .element(button("Home in Personal").getByText("Usage unknown", { exact: true }))
    .toBeInTheDocument();
  await expect.element(button("Retry")).toBeEnabled();
  await expect.element(button("Add")).toBeDisabled();
});

it("keeps the list and says when its readings were taken until retry succeeds", async () => {
  await using live = await openAccounts({ onPhone: true });
  live.laptop.sendPools(readyPools());
  live.studio.sendPools(readyPools());
  const left = () => button("Home in Personal").getByText("Week: 36% left", { exact: false });
  await expect.element(left()).toBeVisible();
  await settled();
  live.usage.fails = true;
  live.readUsageAgain();
  await expect
    .element(page.getByRole("alert").getByText("Usage unavailable", { exact: true }))
    .toBeVisible();
  expect(order()).toEqual([
    "Home in Personal",
    "Spare in Personal",
    "Blue in Personal",
    "Green in Personal",
  ]);
  const lastRead = () =>
    button("Home in Personal").getByText(/^Last read .*: 36% of the week left/);
  await expect.element(lastRead()).toBeInTheDocument();
  await expect.element(left()).toBeVisible();
  live.usage.fails = false;
  await button("Retry").click();
  await expect.element(left()).toBeVisible();
  await expect.element(lastRead()).not.toBeInTheDocument();
  await expect.element(button("Retry")).not.toBeInTheDocument();
});
