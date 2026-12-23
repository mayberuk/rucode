import "../../index.css";

import { useAtomValue } from "@effect/atom-react";
import {
  AccountKey,
  AccountPoolKey,
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  type AccountSwitchingSettings,
} from "@t3tools/contracts";
import type { AccountFleet, AccountFleetAccount } from "@t3tools/shared/accountRegistry";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { toastManager } from "../ui/toast";

const mocks = vi.hoisted(() => ({
  commands: {} as Record<string, (input: unknown) => Promise<unknown>>,
  hosted: false,
  /** Machines without a granted write permission, by what their session lookup has said. */
  ungranted: {} as Record<string, "pending" | "lacking" | "failed">,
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
  usePrimaryEnvironment: (() =>
    mocks.hosted ? null : (useAtomValue(environmentsAtom)[0] ?? null)) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
  readEnvironmentScope: (environmentId) => !(environmentId in mocks.ungranted),
  environmentSession: {
    sessionStateAtom: (environmentId: string) =>
      answeredSessions[mocks.ungranted[environmentId] ?? "pending"],
  } as never,
  environmentSessionStatesAtom: ((key: string) => sessionsAtom(key)) as never,
}));
vi.mock(import("../../state/accounts"), async (original) => ({
  ...(await original()),
  useAccountFleet: (() => {
    const fleet = useAtomValue(fleetAtom);
    return {
      enabled: [],
      results: [],
      load: {
        pending: [],
        failed: [],
        snapshots: [{ accounts: fleet.accounts, pools: [], signIns: [] }],
      },
      fleet,
      manageable: new Set(),
      labelOf: () => "devbox · biruk",
      connected: new Set(),
    };
  }) as never,
}));
vi.mock(import("../../state/accountSwitching"), async (original) => ({
  ...(await original()),
  useAccountFleetWithReadings: (() => ({ readings: [] })) as never,
}));
vi.mock(import("../../hooks/useNowMinute"), () => ({
  useNowMinute: () => "2026-12-17T14:05",
}));
vi.mock(import("./AddAccountDialog"), async (original) => ({
  ...(await original()),
  AddAccountDialog: (() => null) as never,
}));

import { AccountsSettings } from "./AccountsSettings";
import { SwitchingRulesPanel } from "./SwitchingRulesPanel";

const UPDATE = "environment-data:server:update-settings";
const defaults = DEFAULT_ACCOUNT_SWITCHING_SETTINGS;
const ids = ["devbox-biruk", "devbox-work", "macbook"].map((id) => EnvironmentId.make(id));

interface Machine {
  environmentId: EnvironmentId;
  label: string;
  entry: { enabled: boolean };
  connection: { phase: string; error: string | null };
  serverConfig: { settings: typeof DEFAULT_SERVER_SETTINGS } | null;
}

interface MachineState {
  readonly rules?: AccountSwitchingSettings;
  readonly phase?: string;
}

const machines = (
  rules: AccountSwitchingSettings | null,
  phase = "connected",
  error: string | null = null,
  each: Partial<Record<string, MachineState>> = {},
): ReadonlyArray<Machine> =>
  ids.map((environmentId, index) => {
    const own = each[environmentId];
    const shown = own?.rules ?? rules;
    return {
      environmentId,
      label: ["devbox · biruk", "devbox · work", "MacBook"][index]!,
      entry: { enabled: true },
      connection: { phase: own?.phase ?? phase, error },
      serverConfig:
        shown === null
          ? null
          : { settings: { ...DEFAULT_SERVER_SETTINGS, accountSwitching: shown } },
    };
  });

const environmentsAtom = Atom.make<ReadonlyArray<Machine>>([]).pipe(Atom.keepAlive);
const sessionAtom = Atom.make(AsyncResult.initial()).pipe(Atom.keepAlive);
const answeredSessions = {
  pending: sessionAtom,
  lacking: Atom.make(AsyncResult.success({ authenticated: true, scopes: [] })).pipe(Atom.keepAlive),
  failed: Atom.make(AsyncResult.failure(Cause.fail(new Error("network down")))).pipe(
    Atom.keepAlive,
  ),
};
const sessionsAtom = Atom.family((key: string) =>
  Atom.make(key.split("\n").map(() => AsyncResult.initial())),
);

const ORGANIZATION_ID = "org-7f3a91-acme";
const createdAt = DateTime.makeUnsafe("2026-12-01T10:00:00Z");
function account(
  key: string,
  label: string,
  overrides: Partial<AccountFleetAccount> = {},
): AccountFleetAccount {
  const accountKey = AccountKey.make(key);
  return {
    key: accountKey,
    provider: key.startsWith("codex") ? "codex" : "claudeAgent",
    organizationId: null,
    planKind: "individual",
    plan: "pro",
    scope: "personal",
    label,
    icon: "house",
    color: "#9a5bd8",
    poolOverride: null,
    createdAt,
    updatedAt: createdAt,
    signIns: [
      {
        environmentId: ids[0]!,
        instanceId: ProviderInstanceId.make(label.toLowerCase()),
        accountKey,
        origin: "adopted",
        status: "signedIn",
        mismatchKind: null,
        observedAccountKey: accountKey,
        loginExpiresAt: null,
        boundaryOverride: false,
        eligibleForAutomatic: true,
        checkedAt: null,
      },
    ],
    ...overrides,
  };
}
const pro = account("codex:6666666666666666:none", "Pro");
const plus = account("codex:7777777777777777:none", "Plus");
const workClaude = account(`claudeAgent:8888888888888888:${ORGANIZATION_ID}`, "Work", {
  organizationId: ORGANIZATION_ID,
  planKind: "organization",
  plan: "team",
  scope: "work",
});

function fleetOf(accounts: ReadonlyArray<AccountFleetAccount>): AccountFleet {
  const personal = accounts.filter((entry) => entry.scope === "personal");
  const work = accounts.filter((entry) => entry.scope === "work");
  return {
    machines: [{ environmentId: ids[0]!, machineScope: "personal" }],
    accounts,
    pools: [
      {
        key: AccountPoolKey.make("codex:personal"),
        provider: "codex" as const,
        scope: "personal" as const,
        organizationId: null,
        name: null,
        nameUpdatedAt: null,
        accountKeys: personal.map((entry) => entry.key),
      },
      ...(work.length === 0
        ? []
        : [
            {
              key: AccountPoolKey.make(`claudeAgent:org:${ORGANIZATION_ID}`),
              provider: "claudeAgent" as const,
              scope: "work" as const,
              organizationId: ORGANIZATION_ID,
              name: null,
              nameUpdatedAt: null,
              accountKeys: work.map((entry) => entry.key),
            },
          ]),
    ],
  };
}
const fleetAtom = Atom.make<AccountFleet>(fleetOf([pro, plus])).pipe(Atom.keepAlive);

type Patch = { environmentId: EnvironmentId; input: { patch: Record<string, unknown> } };

function setup({
  rules = defaults,
  accounts = [pro, plus],
  environments = machines(rules),
  failing = [],
  hosted = false,
}: {
  rules?: AccountSwitchingSettings;
  accounts?: ReadonlyArray<AccountFleetAccount>;
  environments?: ReadonlyArray<Machine>;
  failing?: ReadonlyArray<EnvironmentId>;
  hosted?: boolean;
} = {}) {
  const saved: Array<Patch> = [];
  const failed = new Set(failing);
  const unexpected = () => Promise.reject(new Error("unexpected command"));
  mocks.hosted = hosted;
  mocks.ungranted = {};
  mocks.commands = {
    "environment-data:accounts.recheck": unexpected,
    "environment-data:accounts.resolveMismatch": unexpected,
    "environment-data:accounts.signOut": unexpected,
    "environment-data:accounts.setMachineScope": unexpected,
    [UPDATE]: async (input) => {
      const patch = input as Patch;
      saved.push(patch);
      return failed.has(patch.environmentId)
        ? AsyncResult.failure(Cause.fail(new Error("disk full")))
        : AsyncResult.success(undefined);
    },
  };
  appAtomRegistry.set(environmentsAtom, environments);
  appAtomRegistry.set(fleetAtom, fleetOf(accounts));
  return { saved, failed };
}

const onClose = vi.fn();
const ui = () => (
  <AppAtomRegistryProvider>
    <div className="flex h-[700px]">
      <AccountsSettings />
      <SwitchingRulesPanel onClose={onClose} />
    </div>
  </AppAtomRegistryProvider>
);

const field = (name: string) => page.getByRole("textbox", { name });
const automatic = () => page.getByRole("switch", { name: "Switch automatically" });
const moveEarly = () => page.getByRole("switch", { name: "Move early when a turn would run out" });
const reset = () => page.getByRole("button", { name: "Reset to defaults" });
const notSaved = () => page.getByText("Not saved yet");
const enter = async (name: string, value: string) => {
  await userEvent.fill(field(name), value);
  await userEvent.tab();
};
/** What each machine was told to store. */
const everyMachine = (rules: AccountSwitchingSettings) =>
  ids.map((environmentId) => ({ environmentId, input: { patch: { accountSwitching: rules } } }));
/** A row's label and unit, without the value inside its field. */
const rowText = (name: string) =>
  field(name).element().closest("[data-slot='number-field']")?.parentElement?.textContent;

const FIELDS = [
  ["5-hour window", "Move when the 5-hour window has this much left."],
  ["Weekly window", "Move when the weekly window has this much left."],
  ["Idle over 1 h", "A thread idle this long moves at this point."],
  [
    "Move early when a turn would run out",
    "Moves before a turn starts if this account, at its current pace, would reach its move point during that turn",
  ],
  ["Wait if reset within", "Stay when the window resets within this time."],
  ["Extra room needed", "The other account needs at least this much more left."],
  ["Compact over", "A larger context is compacted on the old account before it moves."],
] as const;
const STEPS = [
  "New threads go where allowance would otherwise go unused",
  "Running threads move between turns at a switch point",
  "Pinned threads wait for the reset",
];
const CHANGED: AccountSwitchingSettings = {
  automatic: false,
  moveAtFiveHourLeftPercent: 7,
  moveAtWeeklyLeftPercent: 4,
  moveWhenIdleLeftPercent: 12,
  idleAfterMinutes: 90,
  waitIfResetWithinMinutes: 30,
  extraRoomPercent: 25,
  compactOverTokens: 350_000,
  moveOnForecast: false,
};

describe("SwitchingRulesPanel", () => {
  it("shows the defaults as labels and values, with every explanation closed", async () => {
    setup();
    await using screen = await render(ui(), { router: "/settings/accounts" });

    await expect.element(automatic()).toBeChecked();
    for (const [name, value] of [
      ["5-hour window", "5"],
      ["Weekly window", "2"],
      ["Idle over 1 h", "10"],
      ["Wait if reset within", "15"],
      ["Extra room needed", "15"],
      ["Compact over", "200"],
    ] as const) {
      await expect.element(field(name)).toHaveValue(value);
    }
    await expect.element(moveEarly()).toBeChecked();
    const moveAt = page.getByRole("group", { name: "Move at" }).element();
    expect(moveAt.contains(moveEarly().element())).toBe(true);
    expect(field("Idle over 1 h").element().compareDocumentPosition(moveEarly().element())).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    const closed = () => screen.container.textContent ?? "";
    for (const step of STEPS) expect(closed()).not.toContain(step);
    for (const [, hint] of FIELDS) expect(document.body.textContent).not.toContain(hint);
    await userEvent.click(page.getByRole("button", { name: "How switching works" }));
    for (const step of STEPS) await expect.element(page.getByText(step)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Close switching rules" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("opens an explanation from its label", async () => {
    setup();
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await userEvent.hover(page.getByText("Wait if reset within", { exact: true }));
    await expect
      .element(page.getByText("Stay when the window resets within this time."))
      .toBeVisible();
    await userEvent.hover(page.getByText("Move early when a turn would run out", { exact: true }));
    await expect
      .element(page.getByText(/^Moves before a turn starts if this account/))
      .toBeVisible();
    await userEvent.hover(page.getByText("Switch automatically", { exact: true }));
    await expect
      .element(page.getByText(/Off stops automatic moves and new-thread picks/))
      .toBeVisible();
  });

  it("shows no email or organization name, whatever the fleet holds", async () => {
    setup({ accounts: [pro, plus, workClaude] });
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await expect.poll(() => document.body.textContent).toContain("Work org");
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    expect(text).not.toContain(ORGANIZATION_ID);
    expect(text).not.toContain("org-");
  });

  it("shows each stored value with its unit", async () => {
    setup({ rules: CHANGED });
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await expect.element(automatic()).not.toBeChecked();
    await expect.element(moveEarly()).not.toBeChecked();
    // Switching off leaves the move points editable, and Move early with them.
    await expect.element(moveEarly()).not.toHaveAttribute("aria-disabled", "true");
    for (const [name, value, unit] of [
      ["5-hour window", "7", "% left"],
      ["Weekly window", "4", "% left"],
      ["Idle over 90 min", "12", "% left"],
      ["Wait if reset within", "30", "min"],
      ["Extra room needed", "25", "%"],
      ["Compact over", "350", "k tokens"],
    ] as const) {
      await expect.element(field(name)).toHaveValue(value);
      expect(rowText(name)).toBe(`${name}${unit}`);
    }
  });

  it("turns switching off on every machine and stops the pool reading Automatic", async () => {
    const { saved } = setup();
    await using _screen = await render(ui(), { router: "/settings/accounts" });
    await expect.element(page.getByText("Personal accounts · Automatic")).toBeVisible();

    await userEvent.click(automatic());
    await expect.poll(() => saved).toEqual(everyMachine({ ...defaults, automatic: false }));
    await expect.element(automatic()).not.toBeChecked();
    await expect.element(notSaved()).not.toBeInTheDocument();

    appAtomRegistry.set(environmentsAtom, machines({ ...defaults, automatic: false }));
    await expect.element(page.getByText("Personal accounts · Switching off")).toBeVisible();
    await expect.element(page.getByText("Personal accounts · Automatic")).not.toBeInTheDocument();
    await expect.element(page.getByText("New threads", { exact: true })).not.toBeInTheDocument();
  });

  it("sends a rule change to a connected machine whose settings have not arrived", async () => {
    const environments = machines(defaults).map((machine) =>
      machine.environmentId === ids[2] ? { ...machine, serverConfig: null } : machine,
    );
    const { saved } = setup({ environments });
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await userEvent.click(automatic());
    await expect.poll(() => saved).toEqual(everyMachine({ ...defaults, automatic: false }));
  });

  it("turns Move early off on every machine and keeps it off through later saves", async () => {
    const { saved } = setup();
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await userEvent.click(moveEarly());
    const off = { ...defaults, moveOnForecast: false };
    await expect.poll(() => saved).toEqual(everyMachine(off));
    await expect.element(moveEarly()).not.toBeChecked();
    await expect.element(notSaved()).not.toBeInTheDocument();

    appAtomRegistry.set(environmentsAtom, machines(off));
    saved.length = 0;
    await userEvent.click(automatic());
    await expect.poll(() => saved).toEqual(everyMachine({ ...off, automatic: false }));
    await expect.element(moveEarly()).not.toBeChecked();
  });

  it("saves a field on blur, not while it is typed in or stepped", async () => {
    const { saved } = setup();
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await userEvent.fill(field("Weekly window"), "9");
    expect(saved).toEqual([]);
    await userEvent.tab();
    await expect
      .poll(() => saved)
      .toEqual(everyMachine({ ...defaults, moveAtWeeklyLeftPercent: 9 }));

    saved.length = 0;
    await userEvent.click(field("5-hour window"));
    await userEvent.keyboard("{ArrowUp}{ArrowUp}");
    await expect.element(field("5-hour window")).toHaveValue("7");
    expect(saved).toEqual([]);
    await userEvent.tab();
    await expect
      .poll(() => saved)
      .toEqual(
        everyMachine({ ...defaults, moveAtWeeklyLeftPercent: 9, moveAtFiveHourLeftPercent: 7 }),
      );
  });

  it("saves nothing when a stepped field is typed back to the stored value", async () => {
    const { saved } = setup();
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await userEvent.click(field("5-hour window"));
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(field("5-hour window")).toHaveValue("6");
    await userEvent.fill(field("5-hour window"), "5");
    await userEvent.tab();
    await expect.element(field("5-hour window")).toHaveValue("5");

    await enter("Weekly window", "9");
    await expect
      .poll(() => saved)
      .toEqual(everyMachine({ ...defaults, moveAtWeeklyLeftPercent: 9 }));
  });

  it("saves nothing when a stepped field is typed out of range", async () => {
    const { saved } = setup();
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await userEvent.click(field("5-hour window"));
    await userEvent.keyboard("{ArrowUp}");
    await userEvent.fill(field("5-hour window"), "60");
    await userEvent.tab();
    await expect.element(page.getByText("Enter a whole number from 0 to 50")).toBeVisible();

    await enter("Weekly window", "9");
    await expect
      .poll(() => saved)
      .toEqual(everyMachine({ ...defaults, moveAtWeeklyLeftPercent: 9 }));
  });

  it("saves nothing when a stepped field is typed over with text that is not a number", async () => {
    const { saved } = setup();
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await userEvent.click(field("5-hour window"));
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(field("5-hour window")).toHaveValue("6");
    await userEvent.keyboard("{Control>}a{/Control}-");
    await userEvent.tab();

    await enter("Weekly window", "9");
    await expect
      .poll(() => saved)
      .toEqual(everyMachine({ ...defaults, moveAtWeeklyLeftPercent: 9 }));
  });

  it.each([
    ["5-hour window", "60", "Enter a whole number from 0 to 50"],
    ["Compact over", "49", "Enter a number from 50 to 1000"],
    ["Extra room needed", "101", "Enter a whole number from 0 to 100"],
  ] as const)("refuses %s of %s and keeps what was stored", async (name, value, error) => {
    const { saved } = setup();
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await enter(name, value);
    await expect.element(page.getByText(error)).toBeVisible();
    await expect.element(field(name)).toHaveValue(value);
    expect(saved).toEqual([]);
  });

  it("resets every rule to its default", async () => {
    const { saved } = setup({ rules: CHANGED });
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await userEvent.click(reset());
    const restored = { ...defaults, moveOnForecast: true };
    await expect.poll(() => saved).toEqual(everyMachine(restored));
    await expect.element(moveEarly()).toBeChecked();
    appAtomRegistry.set(environmentsAtom, machines(restored));
    await expect.element(automatic()).toBeChecked();
    await expect.element(moveEarly()).toBeChecked();
    for (const [name, value] of [
      ["5-hour window", "5"],
      ["Weekly window", "2"],
      ["Idle over 1 h", "10"],
      ["Wait if reset within", "15"],
      ["Extra room needed", "15"],
      ["Compact over", "200"],
    ] as const) {
      await expect.element(field(name)).toHaveValue(value);
    }
  });

  it("keeps the entered value after a failed save and sends it again", async () => {
    const toast = vi.spyOn(toastManager, "add");
    const { saved, failed } = setup({ failing: ids });
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await enter("5-hour window", "8");
    await expect
      .poll(() => toast.mock.calls.map(([call]) => call.title))
      .toContain("Setting not saved");
    await expect.element(field("5-hour window")).toHaveValue("8");
    await expect.element(notSaved()).toBeVisible();

    saved.length = 0;
    failed.clear();
    await userEvent.click(page.getByRole("button", { name: "Try again" }));
    await expect
      .poll(() => saved)
      .toEqual(everyMachine({ ...defaults, moveAtFiveHourLeftPercent: 8 }));
    await expect.element(notSaved()).not.toBeInTheDocument();
    toast.mockRestore();
  });

  it("keeps Move early where it was put after a failed save and sends it again", async () => {
    const toast = vi.spyOn(toastManager, "add");
    const { saved, failed } = setup({ failing: ids });
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await userEvent.click(moveEarly());
    await expect
      .poll(() => toast.mock.calls.map(([call]) => call.title))
      .toContain("Setting not saved");
    await expect.element(moveEarly()).not.toBeChecked();
    await expect.element(notSaved()).toBeVisible();

    saved.length = 0;
    failed.clear();
    await userEvent.click(page.getByRole("button", { name: "Try again" }));
    await expect.poll(() => saved).toEqual(everyMachine({ ...defaults, moveOnForecast: false }));
    await expect.element(notSaved()).not.toBeInTheDocument();
    toast.mockRestore();
  });

  it("sends only the failed edit again, keeping a rule changed elsewhere meanwhile", async () => {
    const toast = vi.spyOn(toastManager, "add");
    const { saved, failed } = setup({ failing: ids });
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await enter("5-hour window", "8");
    await expect.element(notSaved()).toBeVisible();
    appAtomRegistry.set(environmentsAtom, machines({ ...defaults, moveAtWeeklyLeftPercent: 9 }));
    await expect.element(field("Weekly window")).toHaveValue("9");

    saved.length = 0;
    failed.clear();
    await userEvent.click(page.getByRole("button", { name: "Try again" }));
    await expect
      .poll(() => saved)
      .toEqual(
        everyMachine({ ...defaults, moveAtWeeklyLeftPercent: 9, moveAtFiveHourLeftPercent: 8 }),
      );
    toast.mockRestore();
  });

  it("sends a rule to a machine whose permission is still pending", async () => {
    const { saved } = setup();
    mocks.ungranted = { [ids[2]!]: "pending" };
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await enter("5-hour window", "8");
    await expect
      .poll(() => saved)
      .toEqual(everyMachine({ ...defaults, moveAtFiveHourLeftPercent: 8 }));
  });

  it.each(["lacking", "failed"] as const)(
    "does not write to a machine whose permission lookup is %s",
    async (answer) => {
      const toast = vi.spyOn(toastManager, "add");
      const { saved } = setup();
      mocks.ungranted = { [ids[2]!]: answer };
      await using _screen = await render(ui(), { router: "/settings/accounts" });

      await enter("5-hour window", "8");
      await expect
        .poll(() => toast.mock.calls.map(([call]) => call.title))
        .toContain("Setting saved on some environments");
      expect(saved).toEqual(
        everyMachine({ ...defaults, moveAtFiveHourLeftPercent: 8 }).slice(0, 2),
      );
      toast.mockRestore();
    },
  );

  it("offers to send again when only a peer machine refused the save", async () => {
    const toast = vi.spyOn(toastManager, "add");
    const { saved, failed } = setup({ failing: [ids[2]!] });
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await enter("5-hour window", "8");
    await expect
      .poll(() => toast.mock.calls.map(([call]) => call.title))
      .toContain("Setting saved on some environments");
    appAtomRegistry.set(
      environmentsAtom,
      machines(defaults, "connected", null, {
        [ids[0]!]: { rules: { ...defaults, moveAtFiveHourLeftPercent: 8 } },
        [ids[1]!]: { rules: { ...defaults, moveAtFiveHourLeftPercent: 8 } },
      }),
    );
    await expect.element(field("5-hour window")).toHaveValue("8");
    await expect.element(notSaved()).toBeVisible();

    saved.length = 0;
    failed.clear();
    await userEvent.click(page.getByRole("button", { name: "Try again" }));
    await expect
      .poll(() => saved)
      .toEqual(everyMachine({ ...defaults, moveAtFiveHourLeftPercent: 8 }));
    await expect.element(notSaved()).not.toBeInTheDocument();
    toast.mockRestore();
  });

  it("shows the server's value after the connection drops mid-save", async () => {
    setup();
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await enter("5-hour window", "8");
    await expect.element(field("5-hour window")).toHaveValue("8");
    appAtomRegistry.set(environmentsAtom, machines(defaults, "reconnecting"));
    await expect.element(field("5-hour window")).toBeDisabled();
    appAtomRegistry.set(environmentsAtom, machines(defaults));

    await expect.element(field("5-hour window")).toBeEnabled();
    await expect.element(field("5-hour window")).toHaveValue("5");
    await expect.element(notSaved()).not.toBeInTheDocument();
  });

  it("shows the server's Move early after the connection drops mid-save", async () => {
    setup();
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await userEvent.click(moveEarly());
    await expect.element(moveEarly()).not.toBeChecked();
    appAtomRegistry.set(environmentsAtom, machines(defaults, "reconnecting"));
    await expect.element(moveEarly()).toHaveAttribute("aria-disabled", "true");
    appAtomRegistry.set(environmentsAtom, machines(defaults));

    await expect.element(moveEarly()).toBeChecked();
    await expect.element(notSaved()).not.toBeInTheDocument();
  });

  it("shows the server's value when the machine shown drops while another stays connected", async () => {
    setup({ hosted: true });
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await enter("5-hour window", "8");
    await expect.element(field("5-hour window")).toHaveValue("8");
    appAtomRegistry.set(
      environmentsAtom,
      machines(defaults, "connected", null, { [ids[0]!]: { phase: "reconnecting" } }),
    );
    await expect.element(field("5-hour window")).toHaveValue("5");
    appAtomRegistry.set(
      environmentsAtom,
      machines(defaults, "connected", null, {
        [ids[0]!]: { rules: { ...defaults, moveAtFiveHourLeftPercent: 7 } },
      }),
    );
    await expect.element(field("5-hour window")).toHaveValue("7");
    await expect.element(notSaved()).not.toBeInTheDocument();
  });

  it("disables every control while loading and settles on the stored values", async () => {
    setup({ environments: machines(null, "connecting") });
    await using _screen = await render(ui(), { router: "/settings/accounts" });
    const loading = () => page.getByRole("status", { name: "Loading switching rules" });

    await expect.element(loading()).toBeInTheDocument();
    for (const name of [
      "5-hour window",
      "Weekly window",
      "When idle",
      "Wait if reset within",
      "Extra room needed",
      "Compact over",
    ]) {
      await expect.element(field(name)).toBeDisabled();
    }
    await expect.element(automatic()).toHaveAttribute("aria-disabled", "true");
    await expect.element(moveEarly()).toHaveAttribute("aria-disabled", "true");
    await expect.element(reset()).toBeDisabled();

    appAtomRegistry.set(
      environmentsAtom,
      machines({ ...defaults, extraRoomPercent: 40, moveOnForecast: false }),
    );
    await expect.element(moveEarly()).not.toBeChecked();
    await expect.element(moveEarly()).not.toHaveAttribute("aria-disabled", "true");
    await expect.element(field("Extra room needed")).toHaveValue("40");
    await expect.element(field("Extra room needed")).toBeEnabled();
    await expect.element(loading()).not.toBeInTheDocument();
  });

  it("keeps loading for a connected machine whose settings have not arrived, then shows the error", async () => {
    setup({ environments: machines(null, "connected") });
    await using _screen = await render(ui(), { router: "/settings/accounts" });
    const loading = () => page.getByRole("status", { name: "Loading switching rules" });

    await expect.element(loading()).toBeInTheDocument();
    await expect.element(page.getByText("Couldn't load switching rules")).not.toBeInTheDocument();

    appAtomRegistry.set(environmentsAtom, machines(null, "error", "Connection refused"));
    await expect.element(page.getByText("Couldn't load switching rules")).toBeVisible();
    await expect.element(page.getByText("Connection refused")).toBeVisible();
    await expect.element(loading()).not.toBeInTheDocument();
  });

  it("settles from loading on the load error", async () => {
    setup({ environments: machines(null, "error", "Connection refused") });
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await expect.element(page.getByText("Couldn't load switching rules")).toBeVisible();
    await expect.element(page.getByText("Connection refused")).toBeVisible();
    await expect
      .element(page.getByRole("status", { name: "Loading switching rules" }))
      .not.toBeInTheDocument();
  });

  it("keeps the rules and says nothing switches when no pool has a second account", async () => {
    setup({ accounts: [pro] });
    await using _screen = await render(ui(), { router: "/settings/accounts" });

    await expect
      .element(page.getByText("Nothing switches until a pool has a second account."))
      .toBeVisible();
    await expect.element(page.getByText("Personal accounts · One account")).toBeVisible();
    await expect.element(field("5-hour window")).toHaveValue("5");
    await expect.element(moveEarly()).toBeChecked();
  });
});
