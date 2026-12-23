import { useAtomValue } from "@effect/atom-react";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  AccountKey,
  AccountPoolKey,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  type AccountPool,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountSignIn,
  type MachineAccountScope,
  type UsageActivityResult,
  type UsageWindowForecast,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { formatDayAwareTimestamp, resolveHour12 } from "../../timestampFormat";
import { dayClockText } from "../usage/usageAccounts.logic";

type Command = (request: {
  environmentId: EnvironmentId;
  input: Record<string, unknown>;
}) => Promise<AtomCommandResult<unknown, unknown>>;

const mocks = vi.hoisted(() => ({
  commands: {} as Record<string, Command>,
  readings: [] as ReadonlyArray<unknown>,
  activity: null as unknown,
}));

vi.mock(import("../../state/usageInsights"), async (original) => ({
  ...(await original()),
  useUsageAccounts: (() => ({ value: mocks.readings, pending: false })) as never,
  useUsageActivity: (() => ({ value: mocks.activity, pending: false })) as never,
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
        update: { ...atoms.update, permissionAtom: (() => allowedAtom) as never },
      };
    }) as never,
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

import { CANVAS_POSITIONS_STORAGE_KEY } from "./AccountsCanvas";
import { AccountsSettings } from "./AccountsSettings";
import { ACCOUNTS_VIEW_STORAGE_KEY } from "./accountsSettingsView";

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
const NOW = Date.parse("2026-12-17T14:05:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (offsetMs: number) => DateTime.makeUnsafe(NOW + offsetMs);

const machine = (environmentId: EnvironmentId, label: string) => ({
  environmentId,
  label,
  entry: { enabled: true },
  connection: { phase: "connected" },
  serverConfig: { settings: DEFAULT_SERVER_SETTINGS },
});
const allMachines = [
  machine(devboxBiruk, "devbox · biruk"),
  machine(devboxWork, "devbox · work"),
  machine(macBook, "MacBook"),
];
const environmentsAtom = Atom.make<ReadonlyArray<unknown>>(allMachines).pipe(Atom.keepAlive);
const allowedAtom = Atom.make(true);

type SnapshotResult = AsyncResult.AsyncResult<AccountRegistrySnapshot, Error>;
const snapshotStateAtom = Atom.family((_environmentId: string) =>
  Atom.make<SnapshotResult>(AsyncResult.initial(true)).pipe(Atom.keepAlive),
);
const snapshotAtom = Atom.family((environmentId: string) =>
  Atom.make((get) => get(snapshotStateAtom(environmentId))),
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
const main = entry({ key: mainKey, label: "Main" });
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

// The mock data, except that Plus is signed in so Personal Codex has somewhere to move Pro's work.
const snapshots: Record<EnvironmentId, AccountRegistrySnapshot> = {
  [devboxBiruk]: snapshot(devboxBiruk, "personal", {
    accounts: [main, spare, pro, plus],
    pools: [pool(personalClaude, [mainKey, spareKey]), pool(personalCodex, [proKey, plusKey])],
    signIns: [
      signIn(mainKey, "claudeAgent"),
      signIn(spareKey, "claudeAgent_account_1"),
      signIn(proKey, "codex"),
      signIn(plusKey, "codex_account_1"),
    ],
  }),
  [devboxWork]: snapshot(devboxWork, "work", {
    accounts: [work],
    pools: [pool(workClaude, [workKey])],
    signIns: [
      signIn(workKey, "claudeAgent", "expiring", { loginExpiresAt: at(2 * 24 * HOUR + 6 * HOUR) }),
    ],
  }),
  [macBook]: snapshot(macBook, "work", {
    accounts: [work],
    pools: [pool(workClaude, [workKey])],
    signIns: [
      signIn(workKey, "claudeAgent", "mismatch", {
        mismatchKind: "otherOrganization",
        observedAccountKey: AccountKey.make("claudeAgent:3333333333333333:org-other"),
      }),
    ],
  }),
};

function window(
  kind: UsageWindowForecast["kind"],
  leftPercent: number,
  resetsAt: DateTime.Utc,
  pointsPerHour: number,
  runsOutAt: DateTime.Utc | null = null,
): UsageWindowForecast {
  return {
    windowId: kind === "session" ? "five_hour" : "seven_day",
    kind,
    label: kind === "session" ? "5-hour" : "Weekly",
    usedPercent: 100 - leftPercent,
    resetsAt,
    windowDurationMins: kind === "session" ? 300 : 10_080,
    observedAt: at(0),
    stale: false,
    pointsPerHour,
    pace: null,
    runsOutAt,
    unusedAtResetPercent: null,
  };
}
const reading = (
  accountKey: AccountKey,
  activeSessions: number,
  windows: ReadonlyArray<UsageWindowForecast>,
) => ({
  accountKey,
  providerInstanceIds: [],
  windows,
  limitedUntil: null,
  activeSessions,
  lastReadingAt: at(0),
});
const mainSessionReset = at(95 * MINUTE);
const mainWeeklyReset = DateTime.makeUnsafe("2026-12-18T09:00:00Z");
const proSessionReset = at(3 * HOUR);
const readings = [
  // Main burns 12 points an hour, so its 12% left runs out at 15:05, before its 15:40 refill.
  reading(mainKey, 9, [
    window("session", 12, mainSessionReset, 12, at(HOUR)),
    window("weekly", 29, mainWeeklyReset, 0),
  ]),
  reading(spareKey, 0, [window("session", 88, at(4 * HOUR + 5 * MINUTE), 0)]),
  reading(workKey, 7, [window("session", 9, at(2 * HOUR + 15 * MINUTE), 0)]),
  // Pro burns 20 points an hour, so its 20% left reaches the 5% move point in 45 minutes.
  reading(proKey, 1, [window("session", 20, proSessionReset, 20)]),
  reading(plusKey, 0, [window("session", 90, at(3 * HOUR), 0)]),
];
const consumer = (kind: string, key: string, label: string | null) => ({
  kind,
  key,
  label,
  threadId: null,
  initiative: null,
});
const activity: UsageActivityResult = {
  windows: [],
  rows: [
    {
      consumer: consumer("initiative", "account-fleet", null),
      accounts: [{ accountKey: mainKey, windowCostUsd: 3, costPerHourUsd: 9.8 }],
      activeSessions: 6,
    },
    {
      consumer: consumer("terminal", "homebase", null),
      accounts: [{ accountKey: mainKey, windowCostUsd: 1, costPerHourUsd: 1 }],
      activeSessions: 1,
    },
    {
      consumer: consumer("initiative", "checkout-retries", null),
      accounts: [{ accountKey: workKey, windowCostUsd: 4, costPerHourUsd: 11.2 }],
      activeSessions: 5,
    },
  ] as UsageActivityResult["rows"],
};

function setup(signOutFails: ReadonlySet<EnvironmentId> = new Set()) {
  const calls: Record<string, Array<Parameters<Command>[0]>> = {};
  const record =
    (name: string, fails: ReadonlySet<EnvironmentId> = new Set()): Command =>
    async (request) => {
      (calls[name] ??= []).push(request);
      return fails.has(request.environmentId)
        ? AsyncResult.failure(Cause.fail(new Error("Connection lost")))
        : AsyncResult.success(undefined);
    };
  mocks.commands = {
    "environment-data:accounts.signOut": record("signOut", signOutFails),
    "environment-data:accounts.recheck": record("recheck"),
    "environment-data:accounts.resolveMismatch": record("resolveMismatch"),
    "environment-data:accounts.setMachineScope": record("setMachineScope"),
  };
  mocks.readings = readings;
  mocks.activity = activity;
  appAtomRegistry.set(environmentsAtom, allMachines);
  for (const [environmentId, value] of Object.entries(snapshots)) {
    appAtomRegistry.set(snapshotStateAtom(environmentId), AsyncResult.success(value));
  }
  return { calls: (name: string) => calls[name] ?? [] };
}

/** Desktop width with no remembered view or layout; the narrow default returns on dispose. */
const wideWindow = async (): Promise<AsyncDisposable> => {
  localStorage.removeItem(ACCOUNTS_VIEW_STORAGE_KEY);
  localStorage.removeItem(CANVAS_POSITIONS_STORAGE_KEY);
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(414, 896) };
};

const accountsPage = () => (
  <AppAtomRegistryProvider>
    <div className="flex h-[760px] flex-col">
      <AccountsSettings />
    </div>
  </AppAtomRegistryProvider>
);

const shown = (time: DateTime.Utc) =>
  formatDayAwareTimestamp(DateTime.formatIso(time), "locale", NOW);
/** Resets read as the Usage page writes them, such as "Fri 09:00". */
const clock = (time: DateTime.Utc) =>
  dayClockText(time, DateTime.makeUnsafe(NOW), {
    timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    hour12: resolveHour12("locale"),
  });
const panel = (name: string) => page.getByRole("complementary", { name, exact: true });
// Cards render once the canvas has measured itself.
const click = async (selector: string) => {
  const card = await vi.waitFor(() => {
    const found = document.querySelector<HTMLElement>(selector);
    if (found === null) throw new Error(`No ${selector} yet`);
    return found;
  });
  await userEvent.click(page.elementLocator(card));
};
const selectAccount = (accountKey: AccountKey) => click(`[data-canvas-account="${accountKey}"]`);
const selectPool = (poolKey: AccountPoolKey) => click(`[data-canvas-pool="${poolKey}"] > button`);
const selectMachine = (environmentId: EnvironmentId) =>
  click(`[data-canvas-machine="${environmentId}"]`);
const dialogMode = () =>
  JSON.parse(
    page.getByRole("dialog", { name: "Account dialog" }).element().getAttribute("data-mode")!,
  );

/** Nothing on screen or read aloud names an organization or shows an address. */
function expectNothingPrivate() {
  const text = document.body.textContent ?? "";
  const labels = Array.from(document.querySelectorAll("[aria-label]"), (node) =>
    node.getAttribute("aria-label"),
  ).join(" ");
  for (const value of [text, labels]) {
    expect(value).not.toContain(ORGANIZATION_ID);
    expect(value).not.toContain("org-other");
    expect(value).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  }
}

async function openPage() {
  const stack = new AsyncDisposableStack();
  stack.use(await wideWindow());
  const screen = stack.use(await render(accountsPage(), { router: "/settings/accounts" }));
  await expect.element(page.getByRole("complementary", { name: "Overview" })).toBeVisible();
  const moved = stack.move();
  return { screen, [Symbol.asyncDispose]: () => moved.disposeAsync() };
}

describe("Accounts inspector", () => {
  it("shows an account's windows, status, machines, what runs on it and its Usage link", async () => {
    setup();
    await using _page = await openPage();
    await selectAccount(mainKey);
    const main = panel("Main");
    await expect.element(main).toBeVisible();

    const meters = Array.from(main.element().querySelectorAll("[aria-label*='% left']"), (row) =>
      Array.from(row.children, (cell) => cell.textContent),
    );
    expect(meters).toEqual([
      ["5-hour", "", "12%", clock(mainSessionReset)],
      ["Weekly", "", "29%", clock(mainWeeklyReset)],
    ]);
    // Claude pools do not switch automatically yet, so Main has no hand-off and its gap shows.
    await expect
      .element(
        main.getByText(
          `In use · 9 agents. Runs out about ${shown(at(HOUR))}. Gap until ${shown(mainSessionReset)}.`,
          { exact: true },
        ),
      )
      .toBeVisible();
    expect(
      main
        .getByRole("link", { name: "Open Main on the Usage page" })
        .element()
        .getAttribute("href"),
    ).toBe(`/usage?view=accounts&account=${encodeURIComponent(mainKey)}`);
    await expect.element(main.getByRole("button", { name: /^devbox · biruk/ })).toBeVisible();
    expect(Array.from(main.element().querySelectorAll("li"), (row) => row.textContent)).toEqual([
      "account-fleet6 agents",
      "homebase",
    ]);
    expect(
      Array.from(main.element().querySelectorAll("h4"), (heading) => heading.textContent),
    ).toEqual(["Signed in", "Running · 9 agents"]);
    expectNothingPrivate();
  });

  it("says where a switching pool hands an account's agents off", async () => {
    setup();
    await using _page = await openPage();
    await selectAccount(proKey);

    await expect
      .element(
        panel("Pro").getByText(
          `In use · 1 agent. Hands off to Plus at 5% left, about ${shown(at(45 * MINUTE))}. Refills ${shown(proSessionReset)}.`,
          { exact: true },
        ),
      )
      .toBeVisible();
    await selectAccount(plusKey);
    await expect
      .element(
        panel("Plus").getByText(
          `New threads start here. Takes Pro's agents about ${shown(at(45 * MINUTE))}.`,
          { exact: true },
        ),
      )
      .toBeVisible();
  });

  it("offers a work machine from Link to machine only after the canvas's stated risk", async () => {
    setup();
    await using _page = await openPage();
    await selectAccount(mainKey);
    await userEvent.click(panel("Main").getByRole("button", { name: "Link to machine…" }));

    const items = page.getByRole("menuitem");
    expect(items.elements().map((item) => item.textContent)).toEqual([
      "devbox · birukSigned in · sign in again",
      "devbox · workWork machine · Sign in anyway…",
      "MacBookWork machine · Sign in anyway…",
    ]);
    await userEvent.click(page.getByRole("menuitem", { name: /^MacBook/ }));
    const risk = panel("Main").getByRole("group", { name: "Sign in to Main on MacBook anyway?" });
    await expect
      .element(
        risk.getByText(
          "Its login would sit on a work machine, where work tools can read it. Work threads still never use Main.",
        ),
      )
      .toBeVisible();
    await expect
      .element(page.getByRole("dialog", { name: "Account dialog" }))
      .not.toBeInTheDocument();

    await userEvent.click(risk.getByRole("button", { name: "Cancel" }));
    await expect.element(risk).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("dialog", { name: "Account dialog" }))
      .not.toBeInTheDocument();

    await userEvent.click(panel("Main").getByRole("button", { name: "Link to machine…" }));
    await userEvent.click(page.getByRole("menuitem", { name: /^MacBook/ }));
    await userEvent.click(
      panel("Main").getByRole("button", { name: "Sign in anyway", exact: true }),
    );
    expect(dialogMode()).toEqual({
      kind: "signInElsewhere",
      accountKey: mainKey,
      environmentId: macBook,
      boundaryOverride: true,
    });
  });

  it("removes an account by signing it out on every machine, after saying its agents stop", async () => {
    const harness = setup();
    await using _page = await openPage();
    await selectAccount(mainKey);
    await userEvent.click(panel("Main").getByRole("button", { name: "Remove account" }));
    await expect
      .element(
        panel("Main").getByText(
          "Remove Main from RuCode? It signs out on every connected machine and its 9 running agents stop.",
        ),
      )
      .toBeVisible();
    expect(harness.calls("signOut")).toEqual([]);

    await userEvent.click(panel("Main").getByRole("button", { name: "Remove account" }));

    await expect.element(page.getByRole("complementary", { name: "Overview" })).toBeVisible();
    expect(harness.calls("signOut")).toEqual([
      { environmentId: devboxBiruk, input: { instanceId: "claudeAgent" } },
    ]);
  });

  it("names the machines that did not sign out when a removal only partly takes", async () => {
    const harness = setup(new Set([macBook]));
    await using _page = await openPage();
    await selectAccount(workKey);
    await userEvent.click(panel("Work").getByRole("button", { name: "Remove account" }));
    await expect
      .element(
        panel("Work").getByText(
          "Remove Work from RuCode? It signs out on every connected machine and its 7 running agents stop.",
        ),
      )
      .toBeVisible();
    await userEvent.click(panel("Work").getByRole("button", { name: "Remove account" }));

    await expect
      .element(panel("Work").getByRole("alert"))
      .toHaveTextContent("MacBook did not sign out. Try again.");
    expect(harness.calls("signOut")).toEqual(
      expect.arrayContaining([
        { environmentId: devboxWork, input: { instanceId: "claudeAgent" } },
        { environmentId: macBook, input: { instanceId: "claudeAgent" } },
      ]),
    );
    expect(harness.calls("signOut")).toHaveLength(2);
  });

  it("names a machine it cannot reach before removing an account", async () => {
    const harness = setup();
    appAtomRegistry.set(environmentsAtom, [
      ...allMachines,
      {
        ...machine(EnvironmentId.make("old-laptop"), "Old laptop"),
        connection: { phase: "disconnected" },
      },
    ]);
    await using _page = await openPage();
    await selectAccount(mainKey);
    await userEvent.click(panel("Main").getByRole("button", { name: "Remove account" }));
    await expect
      .element(
        panel("Main").getByText(
          "Couldn't reach Old laptop. A sign-in there stays until you sign out on that machine.",
        ),
      )
      .toBeVisible();
    expect(harness.calls("signOut")).toEqual([]);
  });

  it("selects an account's card when its sign-in line is open instead of clearing the selection", async () => {
    setup();
    await using _page = await openPage();
    const overview = page.getByRole("complementary", { name: "Overview" });
    await userEvent.click(overview.getByRole("button", { name: /^Work expires in 2 days/ }));
    await expect.element(panel("Work on devbox · work")).toBeVisible();

    await selectAccount(workKey);
    await expect.element(panel("Work")).toBeVisible();
  });

  it("shows a pool's name, whether it switches, the rules and its forecast link", async () => {
    setup();
    await using _page = await openPage();
    await selectPool(personalCodex);
    const codex = panel("Personal Codex");
    await expect.element(codex).toBeVisible();

    await expect.element(codex.getByRole("textbox", { name: "Name" })).toHaveValue("");
    await expect
      .element(codex.getByRole("textbox", { name: "Name" }))
      .toHaveAttribute("placeholder", "Personal Codex");
    await expect
      .element(codex.getByText("RuCode groups accounts into pools by organization."))
      .toBeVisible();
    await expect.element(codex.getByText("Automatic", { exact: true })).toBeVisible();
    expect(
      codex
        .getByRole("link", { name: "Open the Personal Codex forecast on the Usage page" })
        .element()
        .getAttribute("href"),
    ).toBe(`/usage?view=accounts&lanes=${encodeURIComponent(personalCodex)}`);
    await expect.element(codex.getByText("Move at 5% left · compact over 200k")).toBeVisible();

    await selectPool(workClaude);
    await expect
      .element(panel("Work Claude").getByText("One account", { exact: true }))
      .toBeVisible();
    expectNothingPrivate();
  });

  it("shows which accounts a machine allows and its sign-ins, and opens a sign-in's line", async () => {
    const harness = setup();
    await using _page = await openPage();
    await selectMachine(macBook);
    const macPanel = panel("MacBook");
    await expect.element(macPanel).toBeVisible();
    await expect
      .element(
        macPanel.getByRole("button", { name: "Accounts allowed on MacBook: Work accounts only" }),
      )
      .toBeVisible();
    await expect
      .element(macPanel.getByRole("button", { name: /^Work.*Different account$/ }))
      .toBeVisible();

    await userEvent.click(macPanel.getByRole("button", { name: "Sign in an account…" }));
    expect(dialogMode()).toEqual({ kind: "add", environmentId: macBook });

    await userEvent.click(macPanel.getByRole("button", { name: "Review the account on MacBook" }));
    const line = panel("Work on MacBook");
    await expect.element(line).toBeVisible();
    await expect.element(line.getByText("Different account", { exact: true })).toBeVisible();
    await expect.element(line.getByText("Threads there can't use Work.")).toBeVisible();
    const review = line.getByRole("button", { name: "Review the account on MacBook" });
    await userEvent.click(review);
    await expect.element(review).toHaveAttribute("aria-expanded", "true");
    await expect.element(line.getByText("A different organization")).toBeVisible();
    await userEvent.click(line.getByRole("button", { name: "Use as a new account" }));
    expect(harness.calls("resolveMismatch")).toEqual([
      { environmentId: macBook, input: { instanceId: "claudeAgent", resolution: "registerAsNew" } },
    ]);
    expectNothingPrivate();
  });

  it("opens a Needs attention item on its line, and returns to the overview when cleared", async () => {
    setup();
    await using _page = await openPage();
    const overview = page.getByRole("complementary", { name: "Overview" });
    await expect.element(overview.getByText("Switching rules", { exact: true })).toBeVisible();
    await userEvent.click(overview.getByRole("button", { name: /^Work expires in 2 days/ }));

    const line = panel("Work on devbox · work");
    await expect.element(line.getByText("Expires in 2 days", { exact: true })).toBeVisible();
    await expect.element(line.getByRole("button", { name: "Sign in again" })).toBeVisible();

    await userEvent.click(line.getByRole("button", { name: "Clear selection" }));
    await expect.element(overview).toBeVisible();
    await expect.element(overview.getByText(/^Needs attention/)).toBeVisible();
  });
});
