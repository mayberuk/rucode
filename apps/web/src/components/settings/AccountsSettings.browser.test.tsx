import { useAtomValue } from "@effect/atom-react";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  AccountKey,
  AccountPoolKey,
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  type AccountPool,
  type AccountSwitchingSettings,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountSignIn,
  type MachineAccountScope,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { commands, page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import "../../index.css";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { toastManager } from "../ui/toast";

type Command = (request: {
  environmentId: EnvironmentId;
  input: Record<string, unknown>;
}) => Promise<AtomCommandResult<unknown, unknown>>;
interface FanOutCall {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}

const mocks = vi.hoisted(() => ({
  commands: {} as Record<string, Command>,
  updateEverywhere: (_input: FanOutCall): Promise<{ failed: ReadonlyArray<string> }> => {
    throw new Error("updateAccountEverywhere was not expected");
  },
  renameEverywhere: (_input: FanOutCall): Promise<{ failed: ReadonlyArray<string> }> => {
    throw new Error("renamePoolEverywhere was not expected");
  },
  refreshes: {} as Record<string, number>,
  readings: [] as ReadonlyArray<unknown>,
}));

vi.mock(import("../../state/usageInsights"), async (original) => ({
  ...(await original()),
  useUsageAccounts: (() => ({ value: mocks.readings, pending: [] })) as never,
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label: string }) =>
    mocks.commands[command.label] ??
    (() => {
      throw new Error(`No double for ${command.label}`);
    })) as never,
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
  useEnvironmentScope: (() => true) as never,
  useEnvironmentsWithScope: ((targets: ReadonlyArray<{ environmentId: string }>) =>
    new Set(targets.map((target) => target.environmentId))) as never,
}));
vi.mock(import("@t3tools/client-runtime/state/accounts"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createAccountEnvironmentAtoms: ((runtime: never) => {
      const atoms = actual.createAccountEnvironmentAtoms(runtime);
      return {
        ...atoms,
        snapshot: ((environmentId: string) => snapshotAtom(environmentId)) as never,
        update: {
          ...atoms.update,
          permissionAtom: (() => allowedAtom) as never,
        },
      };
    }) as never,
    updateAccountEverywhere: ((input: FanOutCall) =>
      Effect.promise(() => mocks.updateEverywhere(input))) as never,
    renamePoolEverywhere: ((input: FanOutCall) =>
      Effect.promise(() => mocks.renameEverywhere(input))) as never,
  };
});
vi.mock(import("../../hooks/useNowMinute"), () => ({
  useNowMinute: () => "2026-12-17T14:05",
}));
vi.mock(import("./AddAccountDialog"), async (original) => ({
  ...(await original()),
  AddAccountDialog: (({ open, mode }: { open: boolean; mode: unknown }) =>
    open ? (
      <div role="dialog" aria-label="Account dialog" data-mode={JSON.stringify(mode)} />
    ) : null) as never,
}));

import { AppRouteModal } from "../AppRouteModal";
import { CANVAS_POSITIONS_STORAGE_KEY } from "./AccountsCanvas";
import { AccountsHeaderAction, AccountsSettings } from "./AccountsSettings";
import {
  ACCOUNTS_PATH,
  ACCOUNTS_VIEW_STORAGE_KEY,
  useAccountsExpanded,
} from "./accountsSettingsView";

const devboxBiruk = EnvironmentId.make("devbox-biruk");
const devboxWork = EnvironmentId.make("devbox-work");
const macBook = EnvironmentId.make("macbook");
const ORGANIZATION_ID = "org-7f3a91";
const personalClaude = AccountPoolKey.make("claudeAgent:personal");
const workClaude = AccountPoolKey.make(`claudeAgent:org:${ORGANIZATION_ID}`);
const personalCodex = AccountPoolKey.make("codex:personal");
const mainKey = AccountKey.make("claudeAgent:1111111111111111:none");
const spareKey = AccountKey.make("claudeAgent:2222222222222222:none");
const workKey = AccountKey.make(`claudeAgent:3333333333333333:${ORGANIZATION_ID}`);
const proKey = AccountKey.make("codex:6666666666666666:none");
const plusKey = AccountKey.make("codex:7777777777777777:none");
const defaultRules = DEFAULT_ACCOUNT_SWITCHING_SETTINGS;
const emptyParts = { accounts: [], pools: [], signIns: [] };
const NOW = Date.parse("2026-12-17T14:05:00Z");
const at = (offsetMs: number) => DateTime.makeUnsafe(NOW + offsetMs);
const HOUR = 3_600_000;

interface MachineRow {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly entry: { readonly enabled: boolean };
  readonly connection: { readonly phase: string };
}
const machine = (environmentId: EnvironmentId, label: string, phase = "connected") => ({
  environmentId,
  label,
  entry: { enabled: true },
  connection: { phase },
});
const allMachines: ReadonlyArray<MachineRow> = [
  machine(devboxBiruk, "devbox · biruk"),
  machine(devboxWork, "devbox · work"),
  machine(macBook, "MacBook"),
];
const environmentsAtom = Atom.make<ReadonlyArray<MachineRow>>(allMachines).pipe(Atom.keepAlive);
const allowedAtom = Atom.make(true);

type SnapshotResult = AsyncResult.AsyncResult<AccountRegistrySnapshot, Error>;
const snapshotStateAtom = Atom.family((_environmentId: string) =>
  Atom.make<SnapshotResult>(AsyncResult.initial(true)).pipe(Atom.keepAlive),
);
const snapshotAtom = Atom.family((environmentId: string) =>
  Atom.make((get) => {
    mocks.refreshes[environmentId] = (mocks.refreshes[environmentId] ?? 0) + 1;
    return get(snapshotStateAtom(environmentId));
  }),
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
    createdAt: DateTime.makeUnsafe("2026-12-01T10:00:00Z"),
    updatedAt: DateTime.makeUnsafe("2026-12-01T10:00:00Z"),
    ...overrides,
  } satisfies AccountRegistryEntry;
}
const main = entry({ key: mainKey, label: "Main", plan: "max" });
const spare = entry({
  key: spareKey,
  label: "Spare",
  icon: "leaf",
  color: "#4f7ee0",
  createdAt: DateTime.makeUnsafe("2026-12-02T10:00:00Z"),
});
const work = entry({
  key: workKey,
  organizationId: ORGANIZATION_ID,
  planKind: "organization",
  plan: "team",
  scope: "work",
  label: "Work",
  icon: "briefcase",
  color: "#c2569a",
});
const pro = entry({
  key: proKey,
  provider: "codex",
  plan: "pro",
  label: "Pro",
  icon: "zap",
  color: "#1597a6",
});
const plus = entry({
  key: plusKey,
  provider: "codex",
  plan: "plus",
  label: "Plus",
  icon: "feather",
  color: "#737a96",
  createdAt: DateTime.makeUnsafe("2026-12-03T10:00:00Z"),
});

function signIn(
  accountKey: AccountKey,
  instance: string,
  status: AccountSignIn["status"] = "signedIn",
  overrides: Partial<AccountSignIn> = {},
): AccountSignIn {
  return {
    instanceId: ProviderInstanceId.make(instance),
    accountKey,
    origin: "adopted",
    status,
    mismatchKind: null,
    observedAccountKey: accountKey,
    loginExpiresAt: null,
    boundaryOverride: false,
    eligibleForAutomatic: status === "signedIn" || status === "expiring",
    checkedAt: null,
    ...overrides,
  };
}
function pool(key: AccountPoolKey, accountKeys: ReadonlyArray<AccountKey>): AccountPool {
  return {
    key,
    provider: key.startsWith("codex") ? "codex" : "claudeAgent",
    scope: key.includes(":org:") ? "work" : "personal",
    organizationId: key.includes(":org:") ? ORGANIZATION_ID : null,
    name: null,
    nameUpdatedAt: null,
    accountKeys,
  };
}
function snapshot(
  environmentId: EnvironmentId,
  machineScope: MachineAccountScope,
  parts: Pick<AccountRegistrySnapshot, "accounts" | "pools" | "signIns">,
): AccountRegistrySnapshot {
  return { environmentId, machineScope, ...parts };
}

const plusExpiredAt = at(-17 * HOUR);
const biruk = snapshot(devboxBiruk, "personal", {
  accounts: [main, spare, pro, plus],
  pools: [pool(personalClaude, [mainKey, spareKey]), pool(personalCodex, [proKey, plusKey])],
  signIns: [
    signIn(mainKey, "claudeAgent"),
    signIn(spareKey, "claudeAgent_account_1"),
    signIn(proKey, "codex"),
    signIn(plusKey, "codex_account_1", "expired", { loginExpiresAt: plusExpiredAt }),
  ],
});
const workMachine = snapshot(devboxWork, "work", {
  accounts: [work],
  pools: [pool(workClaude, [workKey])],
  signIns: [
    signIn(workKey, "claudeAgent", "expiring", { loginExpiresAt: at(2 * 24 * HOUR + 6 * HOUR) }),
  ],
});
const macBookMachine = snapshot(macBook, "work", {
  accounts: [work],
  pools: [pool(workClaude, [workKey])],
  signIns: [
    signIn(workKey, "claudeAgent", "mismatch", {
      mismatchKind: "otherOrganization",
      observedAccountKey: AccountKey.make("claudeAgent:3333333333333333:org-other"),
    }),
  ],
});

function setSnapshot(environmentId: EnvironmentId, result: SnapshotResult) {
  appAtomRegistry.set(snapshotStateAtom(environmentId), result);
}

function setup(
  snapshots: Partial<Record<EnvironmentId, SnapshotResult>> = {
    [devboxBiruk]: AsyncResult.success(biruk),
    [devboxWork]: AsyncResult.success(workMachine),
    [macBook]: AsyncResult.success(macBookMachine),
  },
) {
  const calls: Record<string, Array<Parameters<Command>[0]>> = {};
  const record =
    (name: string): Command =>
    async (request) => {
      (calls[name] ??= []).push(request);
      return AsyncResult.success(undefined);
    };
  mocks.commands = {
    "environment-data:accounts.recheck": record("recheck"),
    "environment-data:accounts.resolveMismatch": record("resolveMismatch"),
    "environment-data:accounts.signOut": record("signOut"),
    "environment-data:accounts.setMachineScope": record("setMachineScope"),
  };
  mocks.updateEverywhere = () =>
    Promise.reject(new Error("updateAccountEverywhere was not expected"));
  mocks.renameEverywhere = () => Promise.reject(new Error("renamePoolEverywhere was not expected"));
  mocks.refreshes = {};
  mocks.readings = [];
  appAtomRegistry.set(environmentsAtom, allMachines);
  for (const environmentId of [devboxBiruk, devboxWork, macBook]) {
    setSnapshot(environmentId, snapshots[environmentId] ?? AsyncResult.initial(true));
  }
  return { calls: (name: string) => calls[name] ?? [] };
}

const page_ = () => (
  <AppAtomRegistryProvider>
    <AccountsSettings />
  </AppAtomRegistryProvider>
);

/** Each section's heading with the titles of its rows, in order. */
function sections(container: HTMLElement) {
  return Array.from(container.querySelectorAll("section"), (section) => [
    section.querySelector("h2")?.textContent ?? "",
    Array.from(section.querySelectorAll("h3"), (row) => row.textContent ?? ""),
  ]);
}

const openMenu = (name: string) => userEvent.click(page.getByRole("button", { name }));
const menuItem = (name: string) => page.getByRole("menuitem", { name, exact: true });
const dialogMode = () =>
  JSON.parse(
    page.getByRole("dialog", { name: "Account dialog" }).element().getAttribute("data-mode")!,
  );

describe("AccountsSettings", () => {
  it("lists every machine's accounts in their pools with nothing private", async () => {
    setup();
    await using screen = await render(page_(), { router: "/settings/accounts" });
    await expect.element(page.getByRole("heading", { name: "Personal Claude" })).toBeVisible();

    expect(sections(screen.container)).toEqual([
      [
        "Needs attention",
        [
          "MacBook signed in to a different organization",
          expect.stringMatching(/^Plus sign-in expired .+/),
          "Work expires in 2 days",
        ],
      ],
      ["Machines", ["devbox · biruk", "devbox · work", "MacBook"]],
      ["Personal Claude", ["Main · Max", "Spare · Max"]],
      ["Personal Codex", ["Pro · ChatGPT Pro", "Plus · ChatGPT Plus"]],
      ["Work Claude", ["Work · Team"]],
    ]);
    await expect.element(page.getByText("4 accounts")).toBeVisible();
    expect(page.getByText("1 account", { exact: true }).elements()).toHaveLength(2);
    await expect
      .element(page.getByText("Personal accounts", { exact: true }).first())
      .toBeVisible();
    await expect.element(page.getByText("Work org", { exact: true })).toBeVisible();
    const text = screen.container.textContent ?? "";
    expect(text).not.toContain(ORGANIZATION_ID);
    expect(text).not.toContain("org-other");
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  });

  it("opens Sign in again for the expired machine and account", async () => {
    setup();
    await using screen = await render(page_(), { router: "/settings/accounts" });
    const row = page.getByRole("heading", { name: /^Plus sign-in expired/ });
    await expect.element(row).toBeVisible();
    const attention = screen.container.querySelector("section")!;
    const plusRow = row.element().closest<HTMLElement>("[data-slot=settings-row]")!;
    expect(attention.contains(plusRow)).toBe(true);
    await userEvent.click(
      page.elementLocator(plusRow).getByRole("button", { name: "Sign in again" }),
    );

    expect(dialogMode()).toEqual({
      kind: "signInAgain",
      environmentId: devboxBiruk,
      instanceId: "codex_account_1",
      accountKey: plusKey,
    });
  });

  it("reviews the MacBook mismatch and offers its three ways out", async () => {
    const harness = setup();
    await using _screen = await render(page_(), { router: "/settings/accounts" });
    const review = page.getByRole("button", { name: "Review" });
    await userEvent.click(review);
    await expect.element(review).toHaveAttribute("aria-expanded", "true");

    const row = page
      .getByRole("heading", { name: "MacBook signed in to a different organization" })
      .element()
      .closest<HTMLElement>("[data-slot=settings-row]")!;
    const inRow = page.elementLocator(row);
    await expect.element(inRow.getByText("Work · Team")).toBeVisible();
    await expect.element(inRow.getByText("A different organization")).toBeVisible();
    await expect.element(inRow.getByRole("button", { name: "Sign out" })).toBeVisible();

    await userEvent.click(inRow.getByRole("button", { name: "Use as a new account" }));
    expect(harness.calls("resolveMismatch")).toEqual([
      {
        environmentId: macBook,
        input: { instanceId: "claudeAgent", resolution: "registerAsNew" },
      },
    ]);

    await userEvent.click(inRow.getByRole("button", { name: "Sign in again" }));
    expect(dialogMode()).toEqual({
      kind: "signInAgain",
      environmentId: macBook,
      instanceId: "claudeAgent",
      accountKey: workKey,
    });
  });

  it("re-checks an unknown sign-in and settles on its new status", async () => {
    const harness = setup({
      [devboxBiruk]: AsyncResult.success({
        ...biruk,
        signIns: [signIn(mainKey, "claudeAgent", "unknown")],
      }),
      [devboxWork]: AsyncResult.success(
        snapshot(devboxWork, "work", { accounts: [], pools: [], signIns: [] }),
      ),
      [macBook]: AsyncResult.success(
        snapshot(macBook, "work", { accounts: [], pools: [], signIns: [] }),
      ),
    });
    await using _screen = await render(page_(), { router: "/settings/accounts" });
    await expect
      .element(page.getByRole("heading", { name: "Couldn't check Main on devbox · biruk" }))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Check again" }));
    expect(harness.calls("recheck")).toEqual([
      { environmentId: devboxBiruk, input: { instanceId: "claudeAgent" } },
    ]);

    await act(() =>
      setSnapshot(
        devboxBiruk,
        AsyncResult.success({ ...biruk, signIns: [signIn(mainKey, "claudeAgent")] }),
      ),
    );
    await expect
      .element(page.getByRole("heading", { name: "Needs attention" }))
      .not.toBeInTheDocument();
  });

  it("renames a pool with one fan-out to the machines holding it", async () => {
    setup();
    const renames: FanOutCall[] = [];
    mocks.renameEverywhere = async (input) => {
      renames.push(input);
      return { failed: [] };
    };
    await using _screen = await render(page_(), { router: "/settings/accounts" });
    await openMenu("Actions for Work Claude");
    await userEvent.click(menuItem("Rename pool"));
    const name = page.getByLabelText("Name");
    await name.fill("Day job");
    await userEvent.click(page.getByRole("button", { name: "Save" }));

    await vi.waitFor(() => expect(renames).toHaveLength(1));
    expect(renames).toEqual([
      { poolKey: workClaude, name: "Day job", environmentIds: [devboxWork, macBook] },
    ]);
    await expect.element(name).not.toBeInTheDocument();
  });

  it("names the machines that did not take an edit in one message", async () => {
    setup();
    const updates: FanOutCall[] = [];
    mocks.updateEverywhere = async (input) => {
      updates.push(input);
      return { failed: [macBook] };
    };
    using toast = vi.spyOn(toastManager, "add").mockImplementation(() => "toast");
    await using _screen = await render(page_(), { router: "/settings/accounts" });
    await openMenu("Actions for Work");
    await userEvent.click(menuItem("Edit label, icon and colour"));
    await page.getByLabelText("Label").fill("Day job");
    await userEvent.click(page.getByRole("button", { name: "Leaf" }));
    await userEvent.click(page.getByRole("button", { name: "Save" }));

    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledExactlyOnceWith({
        type: "error",
        title: "Not changed on every machine",
        description: "MacBook did not take the change.",
      }),
    );
    expect(updates).toEqual([
      {
        accountKey: workKey,
        patch: { label: "Day job", icon: "leaf", color: "#c2569a" },
        environmentIds: [devboxWork, macBook],
      },
    ]);
  });

  it("asks for the stated-risk confirmation before moving Main into Work Claude", async () => {
    setup();
    const updates: FanOutCall[] = [];
    mocks.updateEverywhere = async (input) => {
      updates.push(input);
      return { failed: [] };
    };
    await using _screen = await render(page_(), { router: "/settings/accounts" });
    await openMenu("Actions for Main");
    await userEvent.click(menuItem("Move to pool"));
    await userEvent.click(menuItem("Work Claude"));

    await expect.element(page.getByText("This is a personal account")).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Work threads could then move onto this personal account, bringing a summary of the conversation with them.",
        ),
      )
      .toBeVisible();
    expect(updates).toEqual([]);
    await userEvent.click(page.getByRole("button", { name: "Move to Work Claude anyway" }));

    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates).toEqual([
      {
        accountKey: mainKey,
        patch: { poolKey: workClaude, poolOverride: true },
        environmentIds: [devboxBiruk],
      },
    ]);
  });

  it("signs out on a machine only after the inline confirmation", async () => {
    const harness = setup();
    await using _screen = await render(page_(), { router: "/settings/accounts" });
    await openMenu("Actions for Spare");
    await userEvent.click(menuItem("Sign out on devbox · biruk"));

    await expect
      .element(
        page.getByText("Sign out of Spare on devbox · biruk? Agents running on it there stop."),
      )
      .toBeVisible();
    expect(harness.calls("signOut")).toEqual([]);
    await userEvent.click(page.getByRole("button", { name: "Sign out", exact: true }));
    expect(harness.calls("signOut")).toEqual([
      { environmentId: devboxBiruk, input: { instanceId: "claudeAgent_account_1" } },
    ]);
  });

  it("closes the inline confirmation once a sign-out succeeds and keeps the account listed", async () => {
    const harness = setup();
    await using _screen = await render(page_(), { router: "/settings/accounts" });
    await openMenu("Actions for Work");
    await userEvent.click(menuItem("Sign out on devbox · work"));

    const prompt = page.getByText(
      "Sign out of Work on devbox · work? Agents running on it there stop.",
    );
    await expect.element(prompt).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Sign out", exact: true }));

    expect(harness.calls("signOut")).toEqual([
      { environmentId: devboxWork, input: { instanceId: "claudeAgent" } },
    ]);
    await expect.element(prompt).not.toBeInTheDocument();
    await expect.element(page.getByRole("heading", { name: "Work · Team" })).toBeVisible();
  });

  it("opens sign-in on another machine and sets which accounts a machine allows", async () => {
    const harness = setup();
    await using _screen = await render(page_(), { router: "/settings/accounts" });
    await openMenu("Actions for Pro");
    await userEvent.click(menuItem("Sign in on another machine…"));
    expect(dialogMode()).toEqual({ kind: "signInElsewhere", accountKey: proKey });

    await openMenu("Accounts allowed on MacBook: Work accounts only");
    await userEvent.click(page.getByRole("menuitemradio", { name: "Personal accounts only" }));
    expect(harness.calls("setMachineScope")).toEqual([
      { environmentId: macBook, input: { scope: "personal" } },
    ]);
  });

  it("settles from loading on the empty state, which offers Add account", async () => {
    setup({});
    await using _screen = await render(page_(), { router: "/settings/accounts" });
    await expect.element(page.getByRole("status", { name: "Loading accounts" })).toBeVisible();

    const empty = { accounts: [], pools: [], signIns: [] };
    await act(() => {
      setSnapshot(devboxBiruk, AsyncResult.success(snapshot(devboxBiruk, "any", empty)));
      setSnapshot(devboxWork, AsyncResult.success(snapshot(devboxWork, "any", empty)));
    });
    await expect.element(page.getByRole("status", { name: "Loading accounts" })).toBeVisible();
    await act(() => setSnapshot(macBook, AsyncResult.success(snapshot(macBook, "any", empty))));

    await expect.element(page.getByText("No accounts yet")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Add account" }));
    expect(dialogMode()).toEqual({ kind: "add" });
  });

  it("shows a failed machine inline with Retry and keeps the others' accounts", async () => {
    setup({
      [devboxBiruk]: AsyncResult.success(biruk),
      [devboxWork]: AsyncResult.failure(Cause.fail(new Error("Subscription closed"))),
      [macBook]: AsyncResult.success(
        snapshot(macBook, "work", { accounts: [], pools: [], signIns: [] }),
      ),
    });
    appAtomRegistry.set(environmentsAtom, [
      ...allMachines,
      machine(EnvironmentId.make("laptop"), "Old laptop", "disconnected"),
    ]);
    await using _screen = await render(page_(), { router: "/settings/accounts" });

    await expect.element(page.getByRole("heading", { name: "Personal Claude" })).toBeVisible();
    const failed = page
      .getByRole("heading", { name: "devbox · work" })
      .element()
      .closest<HTMLElement>("[data-slot=settings-row]")!;
    await expect
      .element(page.elementLocator(failed).getByText(/^Couldn't load accounts: /))
      .toBeVisible();
    const before = mocks.refreshes[devboxWork] ?? 0;
    await userEvent.click(page.elementLocator(failed).getByRole("button", { name: "Retry" }));
    expect(mocks.refreshes[devboxWork]).toBe(before + 1);
    const disconnected = page
      .getByRole("heading", { name: "Old laptop" })
      .element()
      .closest<HTMLElement>("[data-slot=settings-row]")!;
    await expect
      .element(page.elementLocator(disconnected).getByText("Not connected"))
      .toBeVisible();
  });

  it("opens Switching rules from the header and starts closed on the next visit", async () => {
    setup();
    const ui = () => (
      <AppAtomRegistryProvider>
        <AccountsHeaderAction />
        <AccountsSettings />
      </AppAtomRegistryProvider>
    );
    const button = () => page.getByRole("button", { name: "Switching rules", exact: true });
    const panel = () => page.getByRole("complementary", { name: "Switching rules" });
    {
      await using _screen = await render(ui(), { router: "/settings/accounts" });
      await expect.element(panel()).not.toBeInTheDocument();
      await userEvent.click(button());
      await expect.element(panel()).toBeVisible();
      await expect.element(button()).toHaveAttribute("aria-expanded", "true");
      await userEvent.click(page.getByRole("button", { name: "Close switching rules" }));
      await expect.element(panel()).not.toBeInTheDocument();
      await userEvent.click(button());
      await expect.element(panel()).toBeVisible();
    }
    await using _screen = await render(ui(), { router: "/settings/accounts" });
    await expect.element(button()).toHaveAttribute("aria-expanded", "false");
    await expect.element(panel()).not.toBeInTheDocument();
  });

  describe("switching lines", () => {
    // Pro has 20% left and loses 20 points an hour, so it reaches 5% left in 45 minutes and 10% left
    // in 30.
    const forecast = (proStatus: AccountSignIn["status"] = "signedIn") => ({
      [devboxBiruk]: AsyncResult.success({
        ...biruk,
        signIns: [
          signIn(mainKey, "claudeAgent"),
          signIn(spareKey, "claudeAgent_account_1"),
          signIn(proKey, "codex", proStatus, {
            loginExpiresAt: proStatus === "expiring" ? at(2 * 24 * HOUR) : null,
          }),
          signIn(plusKey, "codex_account_1"),
        ],
      }),
      [devboxWork]: AsyncResult.success(workMachine),
    });
    const withRules = (rules: AccountSwitchingSettings) =>
      appAtomRegistry.set(
        environmentsAtom,
        allMachines.map((row) => ({
          ...row,
          serverConfig: {
            settings: { ...DEFAULT_SERVER_SETTINGS, accountSwitching: rules },
          },
        })),
      );
    const shown = (offsetMs: number) =>
      formatDayAwareTimestamp(DateTime.formatIso(at(offsetMs)), "locale", NOW);
    const rowOf = (container: HTMLElement, title: string) =>
      Array.from(container.querySelectorAll("[data-slot=settings-row]")).find((row) =>
        row.querySelector("h3")?.textContent?.startsWith(title),
      )?.textContent ?? "";

    it.each([
      ["signedIn", true],
      ["expiring", false],
    ] as const)(
      "says where each pool's work goes, unless a %s sign-in needs the line",
      async (proStatus, showsMove) => {
        setup(forecast(proStatus));
        withRules(defaultRules);
        mocks.readings = [
          reading(proKey, { usedPercent: 80, pointsPerHour: 20, activeSessions: 1 }),
          reading(plusKey, { usedPercent: 10, pointsPerHour: 0, activeSessions: 0 }),
        ];
        await using screen = await render(page_(), { router: "/settings/accounts" });

        await expect.element(page.getByText("Personal accounts · Automatic")).toBeVisible();
        await expect.element(page.getByText("Personal accounts · Manual")).toBeVisible();
        await expect.element(page.getByText("Work org · One account")).toBeVisible();
        const text = screen.container.textContent ?? "";
        expect(text.match(/New threads/g) ?? []).toHaveLength(1);
        expect(rowOf(screen.container, "Plus")).toContain("New threads");
        expect(rowOf(screen.container, "Pro")).not.toContain("New threads");
        const proRow = rowOf(screen.container, "Pro");
        if (showsMove) {
          expect(proRow).toContain(`To Plus · at 5% left · about ${shown(45 * 60_000)}`);
        } else {
          expect(proRow).not.toContain("To Plus");
        }
      },
    );

    it("sends new threads to whichever account has the most left", async () => {
      setup(forecast());
      withRules(defaultRules);
      mocks.readings = [
        reading(proKey, { usedPercent: 10, pointsPerHour: 0, activeSessions: 0 }),
        reading(plusKey, { usedPercent: 80, pointsPerHour: 0, activeSessions: 0 }),
      ];
      await using screen = await render(page_(), { router: "/settings/accounts" });

      await expect.poll(() => rowOf(screen.container, "Pro")).toContain("New threads");
      expect(rowOf(screen.container, "Plus")).not.toContain("New threads");
    });

    it("forecasts the move at the saved threshold", async () => {
      setup(forecast());
      withRules({ ...defaultRules, moveAtFiveHourLeftPercent: 10 });
      mocks.readings = [
        reading(proKey, { usedPercent: 80, pointsPerHour: 20, activeSessions: 1 }),
        reading(plusKey, { usedPercent: 10, pointsPerHour: 0, activeSessions: 0 }),
      ];
      await using screen = await render(page_(), { router: "/settings/accounts" });

      await expect
        .poll(() => rowOf(screen.container, "Pro"))
        .toContain(`To Plus · at 10% left · about ${shown(30 * 60_000)}`);
    });
  });

  describe("when no pool can switch", () => {
    const nothingSwitches = () =>
      page.getByText("Nothing switches until a pool has a second account.");
    const pools = (claudeAccounts: ReadonlyArray<AccountRegistryEntry>) => {
      const claude = claudeAccounts.map((entry) => entry.key);
      return AsyncResult.success(
        snapshot(devboxBiruk, "personal", {
          accounts: [...claudeAccounts, pro],
          pools: [pool(personalClaude, claude), pool(personalCodex, [proKey])],
          signIns: [
            ...claude.map((key, index) => signIn(key, `claudeAgent_account_${index}`)),
            signIn(proKey, "codex"),
          ],
        }),
      );
    };
    const only = (result: SnapshotResult) => ({
      [devboxBiruk]: result,
      [devboxWork]: AsyncResult.success(snapshot(devboxWork, "work", emptyParts)),
      [macBook]: AsyncResult.success(snapshot(macBook, "work", emptyParts)),
    });

    it("says so for several one-account pools, until one gains a second account", async () => {
      setup(only(pools([main])));
      await using _screen = await render(page_(), { router: "/settings/accounts" });

      await expect.element(nothingSwitches()).toBeVisible();
      setSnapshot(devboxBiruk, pools([main, spare]));
      await expect.element(nothingSwitches()).not.toBeInTheDocument();
    });

    it("still opens the rules from the header when the fleet has no accounts", async () => {
      setup({
        [devboxBiruk]: AsyncResult.success(snapshot(devboxBiruk, "personal", emptyParts)),
        [devboxWork]: AsyncResult.success(snapshot(devboxWork, "work", emptyParts)),
        [macBook]: AsyncResult.success(snapshot(macBook, "work", emptyParts)),
      });
      appAtomRegistry.set(
        environmentsAtom,
        allMachines.map((row) => ({
          ...row,
          serverConfig: { settings: DEFAULT_SERVER_SETTINGS },
        })),
      );
      await using _screen = await render(
        <AppAtomRegistryProvider>
          <AccountsHeaderAction />
          <AccountsSettings />
        </AppAtomRegistryProvider>,
        { router: "/settings/accounts" },
      );

      await expect.element(page.getByText("No accounts yet")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Switching rules", exact: true }));
      await expect
        .element(page.getByRole("complementary", { name: "Switching rules" }))
        .toBeVisible();
      await expect.element(page.getByRole("textbox", { name: "5-hour window" })).toHaveValue("5");
    });
  });

  describe("on a wide window", () => {
    /** Desktop width with no remembered view or layout; the narrow default returns on dispose. */
    const wideWindow = async (): Promise<AsyncDisposable> => {
      localStorage.removeItem(ACCOUNTS_VIEW_STORAGE_KEY);
      localStorage.removeItem(CANVAS_POSITIONS_STORAGE_KEY);
      await page.viewport(1280, 800);
      return { [Symbol.asyncDispose]: () => page.viewport(414, 896) };
    };

    const withHeader = () => (
      <AppAtomRegistryProvider>
        <div className="flex h-[760px] flex-col">
          <header className="flex gap-2">
            <AccountsHeaderAction />
          </header>
          <AccountsSettings />
        </div>
      </AppAtomRegistryProvider>
    );
    const machineNode = (label: string) =>
      page.getByRole("group", { name: "Canvas of machines and accounts" }).getByRole("button", {
        name: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `),
      });
    const withDefaultRules = () =>
      appAtomRegistry.set(
        environmentsAtom,
        allMachines.map((row) => ({
          ...row,
          serverConfig: { settings: DEFAULT_SERVER_SETTINGS },
        })),
      );

    it("opens on the canvas with the overview beside it, and nothing private", async () => {
      await using _wide = await wideWindow();
      setup();
      withDefaultRules();
      await using screen = await render(withHeader(), { router: "/settings/accounts" });

      await expect.element(machineNode("MacBook")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Canvas", exact: true }))
        .toHaveAttribute("aria-pressed", "true");
      const overview = page.getByRole("complementary", { name: "Overview" });
      await expect.element(overview).toBeVisible();
      expect(overview.element().querySelector("h4")?.textContent).toBe("Needs attention · 3");
      expect(
        Array.from(
          overview.element().querySelectorAll("button .font-medium"),
          (title) => title.textContent,
        ),
      ).toEqual([
        "MacBook signed in to a different organization",
        expect.stringMatching(/^Plus sign-in expired .+/),
        "Work expires in 2 days",
        "Switching rules",
      ]);
      await expect.element(overview.getByText("Move at 5% left · compact over 200k")).toBeVisible();
      expect(screen.container.querySelector("section h2")).toBeNull();

      const text = document.body.textContent ?? "";
      const labels = Array.from(document.querySelectorAll("[aria-label]"), (node) =>
        node.getAttribute("aria-label"),
      ).join(" ");
      for (const shown of [text, labels]) {
        expect(shown).not.toContain(ORGANIZATION_ID);
        expect(shown).not.toContain("org-other");
        expect(shown).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
      }
    });

    it("replaces the open Switching rules with whatever the canvas selects", async () => {
      await using _wide = await wideWindow();
      setup();
      withDefaultRules();
      await using _screen = await render(withHeader(), { router: "/settings/accounts" });

      await userEvent.click(page.getByRole("button", { name: "Switching rules", exact: true }));
      const rules = page.getByRole("complementary", { name: "Switching rules" });
      await expect.element(rules).toBeVisible();

      await userEvent.click(machineNode("MacBook"));
      await expect.element(rules).not.toBeInTheDocument();
      await expect.element(page.getByRole("complementary", { name: "MacBook" })).toBeVisible();
    });

    it("shows the node's panel when it is clicked after Switching rules opened over its selection", async () => {
      await using _wide = await wideWindow();
      setup();
      withDefaultRules();
      await using _screen = await render(withHeader(), { router: "/settings/accounts" });

      await userEvent.click(machineNode("MacBook"));
      await expect.element(page.getByRole("complementary", { name: "MacBook" })).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Switching rules", exact: true }));
      const rules = page.getByRole("complementary", { name: "Switching rules" });
      await expect.element(rules).toBeVisible();

      await userEvent.click(machineNode("MacBook"));
      await expect.element(rules).not.toBeInTheDocument();
      await expect.element(page.getByRole("complementary", { name: "MacBook" })).toBeVisible();
    });

    describe("while a name is saving", () => {
      const selectNode = async (selector: string) => {
        const node = await vi.waitFor(() => {
          const found = document.querySelector<HTMLElement>(selector);
          if (found === null) throw new Error(`No ${selector} yet`);
          return found;
        });
        await userEvent.click(page.elementLocator(node));
      };
      const gate = () => {
        let release = () => {};
        const held = new Promise<{ failed: ReadonlyArray<string> }>((resolve) => {
          release = () => resolve({ failed: [] });
        });
        return { held, release };
      };

      it("keeps text typed after a pool name was submitted", async () => {
        await using _wide = await wideWindow();
        setup();
        withDefaultRules();
        const saving = gate();
        const renames: FanOutCall[] = [];
        mocks.renameEverywhere = (input) => {
          renames.push(input);
          return saving.held;
        };
        await using _screen = await render(withHeader(), { router: "/settings/accounts" });
        await selectNode(`[data-canvas-pool="${workClaude}"] > button`);
        const name = page
          .getByRole("complementary", { name: "Work Claude" })
          .getByRole("textbox", { name: "Name" });

        await userEvent.type(name, "Day job{Enter}");
        await vi.waitFor(() => expect(renames).toHaveLength(1));
        await userEvent.type(name, " shift");
        saving.release();

        await userEvent.type(name, "!");
        await expect.element(name).toHaveValue("Day job shift!");
      });

      it("keeps text typed after an account label was submitted", async () => {
        await using _wide = await wideWindow();
        setup();
        withDefaultRules();
        const saving = gate();
        const updates: FanOutCall[] = [];
        mocks.updateEverywhere = (input) => {
          updates.push(input);
          return saving.held;
        };
        await using _screen = await render(withHeader(), { router: "/settings/accounts" });
        await selectNode(`[data-canvas-account="${workKey}"]`);
        const label = page
          .getByRole("complementary", { name: "Work", exact: true })
          .getByRole("textbox", { name: "Label" });

        await label.fill("Day");
        await userEvent.keyboard("{Enter}");
        await vi.waitFor(() => expect(updates).toHaveLength(1));
        await userEvent.type(label, " job");
        saving.release();

        await userEvent.type(label, "!");
        await expect.element(label).toHaveValue("Day job!");
      });
    });

    it("keeps the same Add account wizard mounted when the first account appears behind it", async () => {
      await using _wide = await wideWindow();
      setup({
        [devboxBiruk]: AsyncResult.success(snapshot(devboxBiruk, "personal", emptyParts)),
        [devboxWork]: AsyncResult.success(snapshot(devboxWork, "work", emptyParts)),
        [macBook]: AsyncResult.success(snapshot(macBook, "work", emptyParts)),
      });
      await using _screen = await render(page_(), { router: "/settings/accounts" });
      await expect.element(page.getByText("No accounts yet")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Add account" }));
      const wizard = page.getByRole("dialog", { name: "Account dialog" });
      await expect.element(wizard).toBeInTheDocument();
      const before = wizard.element();

      await act(() => setSnapshot(devboxBiruk, AsyncResult.success(biruk)));

      await expect.element(machineNode("devbox · biruk")).toBeVisible();
      expect(wizard.element()).toBe(before);
    });

    it("shows the same accounts as rows on List, and remembers the choice", async () => {
      await using _wide = await wideWindow();
      setup();
      {
        await using first = await render(withHeader(), { router: "/settings/accounts" });
        await expect.element(machineNode("MacBook")).toBeVisible();

        await userEvent.click(page.getByRole("button", { name: "List", exact: true }));

        await expect.element(page.getByRole("heading", { name: "Personal Claude" })).toBeVisible();
        expect(sections(first.container).map(([heading]) => heading)).toEqual([
          "Needs attention",
          "Machines",
          "Personal Claude",
          "Personal Codex",
          "Work Claude",
        ]);
        expect(first.container.querySelector("[data-canvas-machine]")).toBeNull();
      }

      await using _second = await render(withHeader(), { router: "/settings/accounts" });
      await expect.element(page.getByRole("heading", { name: "Personal Claude" })).toBeVisible();
    });

    it("shows the canvas skeleton while loading, then settles on the canvas", async () => {
      await using _wide = await wideWindow();
      setup({});
      await using _screen = await render(withHeader(), { router: "/settings/accounts" });
      await expect.element(page.getByRole("status", { name: "Loading accounts" })).toBeVisible();

      await act(async () => {
        setSnapshot(devboxBiruk, AsyncResult.success(biruk));
        setSnapshot(devboxWork, AsyncResult.success(workMachine));
        setSnapshot(macBook, AsyncResult.success(macBookMachine));
      });

      await expect.element(machineNode("MacBook")).toBeVisible();
      await expect
        .element(page.getByRole("status", { name: "Loading accounts" }))
        .not.toBeInTheDocument();
    });

    it("shows a machine's failed snapshot on its node, and retries it", async () => {
      await using _wide = await wideWindow();
      setup({
        [devboxBiruk]: AsyncResult.success(biruk),
        [devboxWork]: AsyncResult.success(workMachine),
        [macBook]: AsyncResult.failure(Cause.fail(new Error("Connection lost"))),
      });
      await using _screen = await render(withHeader(), { router: "/settings/accounts" });

      await expect.element(machineNode("MacBook")).toBeVisible();
      expect(machineNode("MacBook").element().textContent).toBe("MacBookCouldn't load accounts");
      const refreshes = mocks.refreshes[macBook] ?? 0;
      await userEvent.click(page.getByRole("button", { name: "Load accounts on MacBook again" }));
      await expect.poll(() => mocks.refreshes[macBook]).toBe(refreshes + 1);
    });

    it("opens the sign-in with the override after a refused drop is confirmed twice", async () => {
      await using _wide = await wideWindow();
      setup();
      await using _screen = await render(withHeader(), { router: "/settings/accounts" });
      await expect.element(machineNode("MacBook")).toBeVisible();
      const card = document.querySelector<HTMLElement>(`[data-canvas-account="${mainKey}"]`)!;
      const handle = document.querySelector<HTMLElement>(`[data-canvas-handle="${mainKey}"]`)!;

      await userEvent.hover(page.elementLocator(card));
      await userEvent.hover(page.elementLocator(handle));
      await commands.pointerDown();
      try {
        await userEvent.hover(machineNode("MacBook"));
      } finally {
        await commands.pointerUp();
      }
      await expect
        .element(
          page.getByText("MacBook is a work machine. Personal accounts aren't offered there."),
        )
        .toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Sign in anyway…" }));
      await expect
        .element(page.getByRole("dialog", { name: "Account dialog" }))
        .not.toBeInTheDocument();
      await userEvent.click(page.getByRole("button", { name: "Sign in anyway", exact: true }));

      expect(dialogMode()).toEqual({
        kind: "signInElsewhere",
        accountKey: mainKey,
        environmentId: macBook,
        boundaryOverride: true,
      });
    });

    function ExpandableSettings() {
      const { expanded, onKeyDown } = useAccountsExpanded(ACCOUNTS_PATH);
      return (
        <AppRouteModal label="Settings" fullWindow={expanded}>
          <div className="relative flex min-h-0 flex-1" onKeyDown={onKeyDown}>
            {expanded ? null : <nav aria-label="Settings sections">Accounts</nav>}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <header className="flex gap-2">
                <AccountsHeaderAction />
              </header>
              <AccountsSettings />
            </div>
          </div>
        </AppRouteModal>
      );
    }
    const expandableSettings = () => (
      <AppAtomRegistryProvider>
        <ExpandableSettings />
      </AppAtomRegistryProvider>
    );

    it("expands to the full window without the Settings nav, and Escape brings both back", async () => {
      await using _wide = await wideWindow();
      setup();
      await using _screen = await render(expandableSettings(), { router: "/settings/accounts" });
      const settings = page.getByRole("dialog", { name: "Settings" });
      await expect.element(machineNode("MacBook")).toBeVisible();
      await expect
        .element(page.getByRole("navigation", { name: "Settings sections" }))
        .toBeVisible();

      await userEvent.click(page.getByRole("button", { name: "Expand canvas" }));
      await expect
        .element(page.getByRole("navigation", { name: "Settings sections" }))
        .not.toBeInTheDocument();
      await vi.waitFor(() => {
        const { left, top, right, bottom } = settings.element().getBoundingClientRect();
        expect({ left, top, right, bottom }).toEqual({ left: 0, top: 0, right: 1280, bottom: 800 });
      });

      await userEvent.keyboard("{Escape}");
      await expect
        .element(page.getByRole("navigation", { name: "Settings sections" }))
        .toBeVisible();
      await expect.element(settings).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Expand canvas" })).toBeVisible();
    });

    it("steps back from the full window on Escape when focus has left the page", async () => {
      await using _wide = await wideWindow();
      setup();
      await using _screen = await render(expandableSettings(), { router: "/settings/accounts" });
      const settings = page.getByRole("dialog", { name: "Settings" });
      await expect.element(machineNode("MacBook")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Expand canvas" }));
      await expect
        .element(page.getByRole("navigation", { name: "Settings sections" }))
        .not.toBeInTheDocument();

      (document.activeElement as HTMLElement | null)?.blur();
      expect(document.activeElement).toBe(document.body);
      await userEvent.keyboard("{Escape}");

      await expect
        .element(page.getByRole("navigation", { name: "Settings sections" }))
        .toBeVisible();
      await expect.element(settings).toBeVisible();
    });

    it("leaves the full window when the canvas goes away behind it", async () => {
      await using _wide = await wideWindow();
      setup();
      await using _screen = await render(expandableSettings(), { router: "/settings/accounts" });
      await expect.element(machineNode("MacBook")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Expand canvas" }));
      await expect
        .element(page.getByRole("navigation", { name: "Settings sections" }))
        .not.toBeInTheDocument();

      await act(() => {
        for (const environmentId of [devboxBiruk, devboxWork, macBook]) {
          setSnapshot(
            environmentId,
            AsyncResult.success(snapshot(environmentId, "any", emptyParts)),
          );
        }
      });

      await expect.element(page.getByText("No accounts yet")).toBeVisible();
      await expect
        .element(page.getByRole("navigation", { name: "Settings sections" }))
        .toBeVisible();
    });

    it("leaves the full window when the view switches to List", async () => {
      await using _wide = await wideWindow();
      setup();
      await using _screen = await render(expandableSettings(), { router: "/settings/accounts" });
      await expect.element(machineNode("MacBook")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Expand canvas" }));
      await expect
        .element(page.getByRole("navigation", { name: "Settings sections" }))
        .not.toBeInTheDocument();

      await userEvent.click(page.getByRole("button", { name: "List", exact: true }));

      await expect
        .element(page.getByRole("navigation", { name: "Settings sections" }))
        .toBeVisible();
      await expect.element(page.getByRole("heading", { name: "Personal Claude" })).toBeVisible();
    });
  });
});

function reading(
  accountKey: AccountKey,
  usage: { usedPercent: number; pointsPerHour: number; activeSessions: number },
) {
  return {
    accountKey,
    providerInstanceIds: [],
    windows: [
      {
        windowId: "five_hour",
        kind: "session",
        label: "5-hour",
        usedPercent: usage.usedPercent,
        resetsAt: at(3 * HOUR),
        windowDurationMins: 300,
        observedAt: at(0),
        stale: false,
        pointsPerHour: usage.pointsPerHour,
        pace: null,
        runsOutAt: null,
      },
    ],
    limitedUntil: null,
    activeSessions: usage.activeSessions,
    lastReadingAt: at(0),
  };
}
