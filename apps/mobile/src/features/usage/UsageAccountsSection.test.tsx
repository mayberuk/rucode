import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountSwitchingSettings,
} from "@t3tools/contracts/accountSwitching";
import {
  AccountKey,
  AccountPoolKey,
  AccountRegistryError,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountSignIn,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type {
  UsageAccountReading,
  UsageFleetRead,
  UsageMachine,
  UsageWindowForecast,
} from "@t3tools/contracts/usageLedger";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

interface ToggleProps {
  readonly label: string;
  readonly description?: string;
  readonly value: boolean | null;
  readonly disabled?: boolean;
  readonly onValueChange: (value: boolean) => void;
}
interface MenuProps {
  readonly accessibilityLabel?: string;
  readonly actions: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly subtitle?: string;
  }>;
  readonly onPressAction: (event: { readonly nativeEvent: { readonly event: string } }) => void;
}
interface Write {
  readonly targets: ReadonlyArray<string>;
  readonly writes: ReadonlyArray<{ readonly environmentId: string; readonly patch: unknown }>;
}

const fake = vi.hoisted(() => {
  process.env.TZ = "UTC";
  return {
    toggle: null as ToggleProps | null,
    menus: [] as MenuProps[],
    navigations: [] as Array<readonly [string, unknown]>,
    limits: [] as Array<{
      readonly hideInstances?: ReadonlyMap<string, ReadonlySet<string>>;
    }>,
    writes: [] as Write[],
    snapshotReads: [] as string[],
    usageReads: [] as string[],
    snapshot: (_environmentId: string): unknown => {
      throw new Error("snapshot atoms are set up below");
    },
    read: (_key: unknown): unknown => {
      throw new Error("read atoms are set up below");
    },
    presentationsAtom: null as unknown,
    sessionAtom: (_environmentId: string): unknown => {
      throw new Error("session atoms are set up below");
    },
  };
});

vi.mock("react-native", () => ({
  View: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  Pressable: (props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    onPress?: () => void;
  }) => (
    <button type="button" aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: "ios" },
}));
vi.mock("expo", () => ({
  requireNativeModule: () => {
    throw new Error("iOS reads the clock preference from the locale");
  },
}));
// Tabler loads react-native-svg outside the module mocks, so each account icon is stubbed.
vi.mock("@tabler/icons-react-native/IconAnchor", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconBolt", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconBriefcase", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconCloud", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconDiamond", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconFeather", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconFlame", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconHeart", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconHome", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconLeaf", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconMoon", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconMountain", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconRocket", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconShield", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconStar", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconSun", () => ({ default: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span data-text="">{children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <i data-symbol={name} />,
}));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: ({ provider }: { provider: string }) => <i data-provider={provider} />,
}));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: (props: {
    title?: string;
    titleIcon?: ReactNode;
    trailing?: ReactNode;
    children: ReactNode;
    footer?: string;
  }) => (
    <section>
      {props.titleIcon}
      {props.title ? <span data-text="">{props.title}</span> : null}
      {props.trailing}
      {props.children}
      {props.footer ? <span data-text="">{props.footer}</span> : null}
    </section>
  ),
}));
vi.mock("../../components/ui/ListToggleRow", () => ({
  ListToggleRow: (props: ToggleProps) => {
    fake.toggle = props;
    return (
      <div data-toggle="">
        <span data-text="">{props.label}</span>
        {props.description ? <span data-text="">{props.description}</span> : null}
      </div>
    );
  },
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: MenuProps & { children: ReactNode }) => {
    fake.menus.push(props);
    return <div data-menu={props.accessibilityLabel}>{props.children}</div>;
  },
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: (props: { label: string }) => (
    <div data-action-row="">
      <span data-text="">{props.label}</span>
    </div>
  ),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    navigate: (name: string, params: unknown) => fake.navigations.push([name, params]),
  }),
}));
vi.mock("./UsageLimitsPooled", () => ({
  UsageLimitsSection: (props: {
    readonly hideInstances?: ReadonlyMap<string, ReadonlySet<string>>;
  }) => {
    fake.limits.push(props);
    return <div data-limits="" />;
  },
}));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("@t3tools/client-runtime/state/accounts", () => ({
  createAccountEnvironmentAtoms: () => ({
    snapshot: (environmentId: string) => fake.snapshot(environmentId),
  }),
}));
vi.mock("@t3tools/client-runtime/state/account-switching", () => ({
  createAccountSwitchingAtoms: () => ({}),
}));
vi.mock("@t3tools/client-runtime/state/usage-insights", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createUsageInsightsAtoms: () => ({ read: (key: unknown) => fake.read(key) }),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    get presentationsAtom() {
      return fake.presentationsAtom;
    },
  },
}));
vi.mock("../../state/environments", () => ({
  projectEnvironmentPresentation: (
    environmentId: string,
    presentation: { readonly entry: { readonly target: { readonly label: string } } },
  ) => ({ ...presentation, environmentId, label: presentation.entry.target.label }),
}));
vi.mock("../../state/session", () => ({
  environmentSession: {
    sessionStateAtom: (environmentId: string) => fake.sessionAtom(environmentId),
  },
  sessionHasScope: (granted: { write: boolean; manage: boolean } | undefined, scope: string) => {
    if (scope === "settings:write") return granted?.write === true;
    if (scope === "providers:manage") return granted?.manage === true;
    throw new Error(`unexpected scope ${scope}`);
  },
}));
vi.mock("../../state/threads", () => ({ threadEnvironment: { setAccountMode: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => () => Promise.resolve() }));
vi.mock("../home/home-route-visibility", async () => {
  const { useAtomValue } = await import("@effect/atom-react");
  return { useAtomValueWhileVisible: (atom: Atom.Atom<unknown>) => useAtomValue(atom) };
});
vi.mock("../settings/useSettingsWriter", () => ({
  useSettingsWriter:
    () =>
    async (
      targets: ReadonlyArray<{ readonly environment: { readonly environmentId: string } }>,
      plan: (current: typeof targets) => Write["writes"],
    ) => {
      fake.writes.push({
        targets: targets.map((target) => target.environment.environmentId),
        writes: plan(targets),
      });
    },
}));
vi.mock("../../lib/clock", () => ({ useNowMinuteMs: () => Date.parse("2026-12-24T14:05:00Z") }));

import { FormattingLocaleContext } from "../../i18n/formattingLocale";
import { useRefreshAccounts } from "../../state/accounts";
import { UsageAccountsSection, usageViewForTab } from "./UsageAccountsSection";

const days = { Wed: 23, Thu: 24, Fri: 25, Sun: 27, Mon: 28, Tue: 29 } as const;

/** `"Thu 14:05"` in the mock's week of 21 December 2026. */
function at(time: string): DateTime.Utc {
  const [day, clock] = time.split(" ") as [keyof typeof days, string];
  return DateTime.makeUnsafe(`2026-12-${days[day]}T${clock}:00Z`);
}

const devbox = EnvironmentId.make("devbox-biruk");
const macBook = EnvironmentId.make("macbook");
const workbox = EnvironmentId.make("devbox-work");
const LABELS: Record<string, string> = {
  [devbox]: "devbox · biruk",
  [macBook]: "MacBook",
  [workbox]: "devbox · work",
};
const WORK_ORG = "Work org";

const main = AccountKey.make("claudeAgent:0000000000000000:none");
const spare = AccountKey.make("claudeAgent:1111111111111111:none");
const work = AccountKey.make(`claudeAgent:2222222222222222:${WORK_ORG}`);
const pro = AccountKey.make("codex:3333333333333333:none");
const plus = AccountKey.make("codex:4444444444444444:none");
const codexMain = AccountKey.make("codex:0000000000000000:none");
const codexSpare = AccountKey.make("codex:1111111111111111:none");

function entry(
  key: AccountKey,
  label: string,
  plan: string | null,
  icon: AccountRegistryEntry["icon"],
  color: string,
  createdAt: string,
): AccountRegistryEntry {
  const [provider, , organization] = key.split(":") as ["claudeAgent" | "codex", string, string];
  const isWork = organization !== "none";
  return {
    key,
    provider,
    organizationId: isWork ? organization : null,
    planKind: isWork ? "organization" : "individual",
    plan,
    scope: isWork ? "work" : "personal",
    label: label as AccountRegistryEntry["label"],
    icon,
    color,
    poolOverride: null,
    createdAt: at(createdAt),
    updatedAt: at("Wed 10:00"),
  };
}

function signIn(
  accountKey: AccountKey,
  instanceId: string,
  status: AccountSignIn["status"] = "signedIn",
  loginExpiresAt: DateTime.Utc | null = null,
): AccountSignIn {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    accountKey,
    origin: "addAccount",
    status,
    mismatchKind: status === "mismatch" ? "otherOrganization" : null,
    observedAccountKey: accountKey,
    loginExpiresAt,
    boundaryOverride: false,
    eligibleForAutomatic: status === "signedIn" || status === "expiring",
    checkedAt: at("Thu 14:00"),
  };
}

function poolsOf(entries: ReadonlyArray<AccountRegistryEntry>): AccountRegistrySnapshot["pools"] {
  const groups = new Map<string, AccountRegistryEntry[]>();
  for (const member of entries) {
    const key =
      member.organizationId === null
        ? `${member.provider}:personal`
        : `${member.provider}:org:${member.organizationId}`;
    groups.set(key, [...(groups.get(key) ?? []), member]);
  }
  return [...groups].map(([key, members]) => ({
    key: AccountPoolKey.make(key),
    provider: members[0]!.provider,
    scope: members[0]!.scope,
    organizationId: members[0]!.organizationId,
    name: null,
    nameUpdatedAt: null,
    accountKeys: members.map((member) => member.key),
  }));
}

function snapshot(
  environmentId: EnvironmentId,
  entries: ReadonlyArray<AccountRegistryEntry>,
  signIns: ReadonlyArray<AccountSignIn>,
  machineScope: AccountRegistrySnapshot["machineScope"] = "any",
): AccountRegistrySnapshot {
  return { environmentId, machineScope, accounts: entries, pools: poolsOf(entries), signIns };
}

function window(
  kind: "session" | "weekly",
  leftPercent: number,
  resetsAt: string,
  extra: Partial<UsageWindowForecast> = {},
): UsageWindowForecast {
  return {
    windowId: kind === "weekly" ? "seven_day" : "five_hour",
    kind,
    label: kind,
    usedPercent: 100 - leftPercent,
    resetsAt: at(resetsAt),
    windowDurationMins: kind === "weekly" ? 10_080 : 300,
    observedAt: at("Thu 14:00"),
    stale: false,
    pointsPerHour: null,
    pace: null,
    runsOutAt: null,
    unusedAtResetPercent: null,
    ...extra,
  };
}

function reading(
  accountKey: AccountKey,
  windows: ReadonlyArray<UsageWindowForecast>,
  activeSessions = 0,
): UsageAccountReading {
  return {
    accountKey,
    providerInstanceIds: [],
    windows,
    limitedUntil: null,
    activeSessions,
    lastReadingAt: at("Thu 14:00"),
  };
}

// The mock's readings at Thu 14:05: Main runs out ~15:10, Work ~14:40.
const mainReading = (key: AccountKey) =>
  reading(
    key,
    [
      window("session", 12, "Thu 15:40", {
        pointsPerHour: 144 / 13,
        runsOutAt: at("Thu 15:10"),
        pace: "ahead",
      }),
      window("weekly", 29, "Fri 09:00", { pointsPerHour: 2, runsOutAt: at("Fri 04:35") }),
    ],
    9,
  );
const spareReading = (key: AccountKey) =>
  reading(key, [
    window("session", 88, "Thu 18:10"),
    window("weekly", 62, "Mon 11:00", { unusedAtResetPercent: 20 }),
  ]);
const mockReadings = [
  mainReading(main),
  spareReading(spare),
  reading(
    work,
    [
      window("session", 9, "Thu 16:20", { pointsPerHour: 15.6, runsOutAt: at("Thu 14:40") }),
      window("weekly", 47, "Sun 22:00"),
    ],
    7,
  ),
  reading(pro, [window("session", 78, "Thu 17:55"), window("weekly", 72, "Tue 08:00")], 2),
  reading(plus, [window("weekly", 42, "Tue 08:00", { observedAt: at("Wed 21:00"), stale: true })]),
];

const mainEntry = entry(main, "Main", "max_20x", "house", "#9a5bd8", "Wed 10:00");
const spareEntry = entry(spare, "Spare", "max_5x", "leaf", "#4f7ee0", "Wed 10:01");
const workEntry = entry(work, "Work", "team", "briefcase", "#c2569a", "Wed 10:02");
const proEntry = entry(pro, "Pro", "pro", "zap", "#1597a6", "Wed 10:03");
const plusEntry = entry(plus, "Plus", "plus", "feather", "#737a96", "Wed 10:04");

const mockDevbox = snapshot(
  devbox,
  [mainEntry, spareEntry, workEntry, proEntry, plusEntry],
  [
    signIn(main, "claude-main"),
    signIn(spare, "claude-spare"),
    signIn(work, "claude-work"),
    signIn(pro, "codex-pro"),
    signIn(plus, "codex-plus", "expired", at("Wed 21:10")),
  ],
);
const mockMacBook = snapshot(macBook, [workEntry], [signIn(work, "claude", "mismatch")], "work");

const switchableDevbox = snapshot(
  devbox,
  [
    entry(codexMain, "Main", null, "house", "#9a5bd8", "Wed 10:00"),
    entry(codexSpare, "Spare", null, "leaf", "#4f7ee0", "Wed 10:01"),
  ],
  [signIn(codexMain, "codex-main"), signIn(codexSpare, "codex-spare")],
);

const machine = (environmentId: EnvironmentId, state: UsageMachine["state"] = "answered") => ({
  environmentId,
  label: LABELS[environmentId]!,
  state,
  lastSeenAt: at("Thu 14:05"),
});

function fleetRead(
  environmentId: EnvironmentId,
  readings: ReadonlyArray<UsageAccountReading>,
  machines: ReadonlyArray<UsageMachine> = [machine(environmentId)],
): UsageFleetRead {
  return {
    asOf: at("Thu 14:05"),
    partial: machines.some((entry) => entry.state !== "answered"),
    machines,
    answers: [
      {
        environmentId,
        asOf: at("Thu 14:05"),
        status: { state: "ready", reason: null, lastIngestAt: null, otelReceiver: "off" },
        body: { _tag: "accounts", result: readings },
      },
    ],
  };
}

type Result<A> = AsyncResult.AsyncResult<A, unknown>;

interface Machine {
  readonly snapshot: Result<AccountRegistrySnapshot>;
  readonly read: Result<UsageFleetRead>;
  readonly settings?: AccountSwitchingSettings & { readonly moveOnForecast?: boolean };
  readonly canWrite?: boolean;
  /** Grants this session the right to manage providers, which sign-in needs. Off by default. */
  readonly canManage?: boolean;
  readonly managed?: boolean;
  readonly connected?: boolean;
  readonly enabled?: boolean;
}

const snapshotSources = new Map<string, Atom.Writable<Result<AccountRegistrySnapshot>>>();
const readSources = new Map<string, Atom.Writable<Result<UsageFleetRead>>>();
type Grants = { readonly write: boolean; readonly manage: boolean };
const sessionSources = new Map<string, Atom.Writable<Grants>>();
const snapshotSource = (id: string) => {
  const source =
    snapshotSources.get(id) ?? Atom.make<Result<AccountRegistrySnapshot>>(AsyncResult.initial());
  snapshotSources.set(id, source);
  return source;
};
const readSource = (id: string) => {
  const source = readSources.get(id) ?? Atom.make<Result<UsageFleetRead>>(AsyncResult.initial());
  readSources.set(id, source);
  return source;
};
const snapshotAtom = Atom.family((id: string) =>
  Atom.make((get) => {
    fake.snapshotReads.push(id);
    return get(snapshotSource(id));
  }),
);
const readAtom = Atom.family((id: string) =>
  Atom.make((get) => {
    fake.usageReads.push(id);
    return get(readSource(id));
  }),
);
fake.snapshot = (id) => snapshotAtom(id);
fake.read = (key) => {
  const { environmentId, request, reach } = key as {
    environmentId: string;
    request: unknown;
    reach: unknown;
  };
  if (JSON.stringify(request) !== '{"_tag":"accounts"}' || reach !== "fleet") {
    throw new Error(`unexpected usage read ${JSON.stringify(key)}`);
  }
  return readAtom(environmentId);
};
fake.sessionAtom = (id) => {
  const source = sessionSources.get(id) ?? Atom.make<Grants>({ write: false, manage: false });
  sessionSources.set(id, source);
  return source;
};
const presentationsAtom = Atom.make(new Map<EnvironmentId, unknown>());
fake.presentationsAtom = presentationsAtom;

// Each test gets its own registry: a machine's last known data would otherwise carry over.
let registry = AtomRegistry.make();

function presentation(environmentId: EnvironmentId, value: Machine) {
  return {
    entry: { enabled: value.enabled ?? true, target: { label: LABELS[environmentId]! } },
    connection: { phase: value.connected === false ? "reconnecting" : "connected" },
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        accountSwitching: value.settings ?? DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
      },
      ...(value.managed
        ? { managedPolicy: { organization: WORK_ORG, lockedSettings: ["accountSwitching"] } }
        : {}),
    },
  };
}

function setMachines(machines: Partial<Record<EnvironmentId, Machine>>) {
  act(() => {
    for (const [id, value] of Object.entries(machines) as [EnvironmentId, Machine][]) {
      registry.set(snapshotSource(id), value.snapshot);
      registry.set(readSource(id), value.read);
      registry.set(fake.sessionAtom(id) as Atom.Writable<Grants>, {
        write: value.canWrite ?? true,
        manage: value.canManage ?? false,
      });
    }
    registry.set(
      presentationsAtom,
      new Map(
        (Object.entries(machines) as [EnvironmentId, Machine][]).map(([id, value]) => [
          id,
          presentation(id, value),
        ]),
      ),
    );
  });
}

function render(machines: Partial<Record<EnvironmentId, Machine>>) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fake.toggle = null;
  fake.menus = [];
  fake.navigations = [];
  fake.limits = [];
  fake.writes = [];
  setMachines(machines);
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(
      <RegistryContext.Provider value={registry}>
        <FormattingLocaleContext.Provider value="en-GB">
          <UsageAccountsSection now={0} failedLabels={[]} selectedEnvironmentIds={null} />
        </FormattingLocaleContext.Provider>
      </RegistryContext.Provider>,
    );
  });
  return {
    container,
    update: setMachines,
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

/** Each outermost text, in reading order. */
function texts(root: ParentNode): string[] {
  return [...root.querySelectorAll("[data-text]")]
    .filter((element) => !element.parentElement?.closest("[data-text]"))
    .map((element) => element.textContent ?? "");
}

const sections = (container: HTMLElement) =>
  [...container.querySelectorAll("section")].map((section) => texts(section));

const hasToggle = (container: HTMLElement) => container.querySelector("[data-toggle]") !== null;

const ok = <A,>(value: A) => AsyncResult.success(value);
// An open subscription stays waiting after every snapshot it delivers.
const live = <A,>(value: A) => AsyncResult.success(value, { waiting: true });
const on = DEFAULT_ACCOUNT_SWITCHING_SETTINGS;
const off = { ...on, automatic: false };

afterEach(() => {
  registry = AtomRegistry.make();
  fake.snapshotReads = [];
  fake.usageReads = [];
});

const mockFleet = (settings = on): Partial<Record<EnvironmentId, Machine>> => ({
  [devbox]: { snapshot: live(mockDevbox), read: ok(fleetRead(devbox, mockReadings)), settings },
  [macBook]: { snapshot: live(mockMacBook), read: ok(fleetRead(macBook, [])), settings },
});

const personalClaude = [
  "Personal Claude",
  "Covered until Fri 09:00",
  "Main",
  "Max 20x",
  "In use · 9 agents",
  "Hands off to Spare ~14:42 · refills 15:40",
  "5h 12% left · 15:40",
  "Week 29% left · Fri",
  "Spare",
  "Max 5x",
  "Next",
  "≈20% unused at reset",
  "5h 88% left · 18:10",
  "Week 62% left · Mon",
];
const personalCodex = [
  "Personal Codex",
  "Covered until Tue 08:00",
  "Plus",
  "ChatGPT Plus",
  "Sign-in expired",
  "Last reading 42% left · yesterday",
  "Pro",
  "ChatGPT Pro",
  "In use · 2 agents",
  "Lasts past reset",
  "5h 78% left · 17:55",
  "Week 72% left · Tue",
];
const workClaude = [
  "Work Claude",
  "Gap 14:40–16:20 · 1h 40m",
  "Work",
  "Team",
  "Different account on MacBook",
  "Runs out ~14:40",
  "5h 9% left · 16:20",
  "Week 47% left · Sun",
];

describe("UsageAccountsSection", () => {
  it("renders the mock fleet: the toggle, one section per pool and three-line rows", () => {
    using screen = render(mockFleet());
    expect(sections(screen.container)).toEqual([
      ["Automatic switching"],
      personalClaude,
      personalCodex,
      workClaude,
    ]);
    expect(fake.toggle).toMatchObject({ value: true, disabled: false });
    expect(fake.toggle).not.toHaveProperty("description");
  });

  const hidden = () =>
    Object.fromEntries(
      [...(fake.limits.at(-1)?.hideInstances ?? [])].map(([environmentId, instances]) => [
        environmentId,
        [...instances].sort(),
      ]),
    );

  it("hides limits only for provider instances bound to a registered account, per machine", () => {
    using _screen = render(mockFleet());
    expect(hidden()).toEqual({
      [devbox]: ["claude-main", "claude-spare", "claude-work", "codex-plus", "codex-pro"],
      [macBook]: ["claude"],
    });
  });

  it("keeps an unbound instance visible when another machine binds the same instance id", () => {
    const bound = entry(codexMain, "Main", null, "house", "#9a5bd8", "Wed 10:00");
    using _screen = render({
      [devbox]: {
        snapshot: live(snapshot(devbox, [bound], [signIn(codexMain, "codex")])),
        read: ok(fleetRead(devbox, [])),
        settings: on,
      },
      [macBook]: {
        snapshot: live(snapshot(macBook, [], [])),
        read: ok(fleetRead(macBook, [])),
        settings: on,
      },
    });
    expect(hidden()).toEqual({ [devbox]: ["codex"] });
  });

  it("drops Next and the hand-off when switching turns off, and regains them when it turns on", () => {
    const switchable = (settings: AccountSwitchingSettings) => ({
      [devbox]: {
        snapshot: live(switchableDevbox),
        read: ok(fleetRead(devbox, [mainReading(codexMain), spareReading(codexSpare)])),
        settings,
      },
    });
    const meters = ["5h 12% left · 15:40", "Week 29% left · Fri"];
    const spareMeters = ["5h 88% left · 18:10", "Week 62% left · Mon"];
    const automatic = [
      ["Automatic switching"],
      [
        "Personal Codex",
        "Covered until Fri 09:00",
        "Main",
        "In use · 9 agents",
        // 7 points to the 5% move point at 144/13 points an hour is 37 m 55 s after 14:05.
        "Hands off to Spare ~14:42 · refills 15:40",
        ...meters,
        "Spare",
        "Next",
        "≈20% unused at reset",
        ...spareMeters,
      ],
    ];
    using screen = render(switchable(on));
    expect(sections(screen.container)).toEqual(automatic);

    screen.update(switchable(off));
    expect(fake.toggle?.value).toBe(false);
    expect(sections(screen.container)).toEqual([
      ["Automatic switching"],
      [
        "Personal Codex",
        "Gap 15:10–15:40 · 30m",
        "Main",
        "In use · 9 agents",
        "Runs out ~15:10 · gap until 15:40",
        ...meters,
        "Spare",
        "≈20% unused at reset",
        ...spareMeters,
      ],
    ]);

    screen.update(switchable(on));
    expect(sections(screen.container)).toEqual(automatic);
  });

  it("writes only the automatic flag to every machine that permits settings writes", () => {
    const devboxSettings = { ...on, moveAtFiveHourLeftPercent: 8, moveOnForecast: false };
    const workboxSettings = { ...on, extraRoomPercent: 30 };
    using _screen = render({
      [devbox]: {
        snapshot: live(mockDevbox),
        read: ok(fleetRead(devbox, mockReadings)),
        settings: devboxSettings,
      },
      [workbox]: {
        snapshot: live(snapshot(workbox, [], [])),
        read: ok(fleetRead(workbox, [])),
        settings: workboxSettings,
      },
      [macBook]: {
        snapshot: live(mockMacBook),
        read: ok(fleetRead(macBook, [])),
        settings: on,
        canWrite: false,
      },
    });
    act(() => fake.toggle?.onValueChange(false));
    expect(fake.writes).toEqual([
      {
        targets: [devbox, workbox],
        writes: [
          {
            environmentId: devbox,
            patch: {
              accountSwitching: {
                ...on,
                moveAtFiveHourLeftPercent: 8,
                moveOnForecast: false,
                automatic: false,
              },
            },
          },
          {
            environmentId: workbox,
            patch: { accountSwitching: { ...on, extraRoomPercent: 30, automatic: false } },
          },
        ],
      },
    ]);
    // The write's outcome is unknown until settings sync, so the toggle keeps the confirmed value.
    expect(fake.toggle?.value).toBe(true);

    act(() => fake.toggle?.onValueChange(true));
    expect(fake.writes[1]?.writes).toEqual([
      {
        environmentId: devbox,
        patch: { accountSwitching: { ...devboxSettings, automatic: true } },
      },
      {
        environmentId: workbox,
        patch: { accountSwitching: { ...workboxSettings, automatic: true } },
      },
    ]);
  });

  it("leaves a machine whose policy locks switching out of the write", () => {
    using _screen = render({
      [devbox]: {
        snapshot: live(mockDevbox),
        read: ok(fleetRead(devbox, mockReadings)),
        settings: on,
      },
      [workbox]: {
        snapshot: live(snapshot(workbox, [], [])),
        read: ok(fleetRead(workbox, [])),
        settings: on,
        managed: true,
      },
    });
    act(() => fake.toggle?.onValueChange(false));
    expect(fake.writes).toEqual([
      {
        targets: [devbox],
        writes: [
          { environmentId: devbox, patch: { accountSwitching: { ...on, automatic: false } } },
        ],
      },
    ]);
  });

  it("shows a mixed toggle when machines disagree, and turning it on sets it everywhere", () => {
    using screen = render({
      [devbox]: {
        snapshot: live(mockDevbox),
        read: ok(fleetRead(devbox, mockReadings)),
        settings: on,
      },
      [workbox]: {
        snapshot: live(snapshot(workbox, [], [])),
        read: ok(fleetRead(workbox, [])),
        settings: off,
      },
    });
    expect(fake.toggle?.value).toBeNull();
    act(() => fake.toggle?.onValueChange(true));
    expect(fake.writes).toEqual([
      {
        targets: [devbox, workbox],
        writes: [
          { environmentId: devbox, patch: { accountSwitching: { ...on, automatic: true } } },
          { environmentId: workbox, patch: { accountSwitching: { ...off, automatic: true } } },
        ],
      },
    ]);
    screen.update({
      [devbox]: {
        snapshot: live(mockDevbox),
        read: ok(fleetRead(devbox, mockReadings)),
        settings: on,
      },
      [workbox]: {
        snapshot: live(snapshot(workbox, [], [])),
        read: ok(fleetRead(workbox, [])),
        settings: on,
      },
    });
    expect(fake.toggle?.value).toBe(true);
  });

  it("disables the toggle with its reason when no machine permits settings writes", () => {
    using _screen = render({
      [devbox]: {
        snapshot: live(mockDevbox),
        read: ok(fleetRead(devbox, mockReadings)),
        settings: on,
        canWrite: false,
      },
    });
    expect(fake.toggle).toMatchObject({
      value: true,
      disabled: true,
      description: "This connection cannot change settings.",
    });
  });

  it("names a machine that fails to report, keeps the others and retries it", () => {
    using screen = render({
      [devbox]: {
        snapshot: live(mockDevbox),
        read: ok(fleetRead(devbox, mockReadings)),
        settings: on,
      },
      [macBook]: {
        snapshot: AsyncResult.failure(
          Cause.fail(new AccountRegistryError({ reason: "probeFailed", message: "probe failed" })),
        ),
        read: ok(fleetRead(macBook, [])),
        settings: on,
      },
    });
    const [toggle, ...pools] = sections(screen.container);
    expect(toggle).toEqual(["Automatic switching", "MacBook isn't reporting", "Retry"]);
    expect(pools.map((pool) => pool[0])).toEqual([
      "Personal Claude",
      "Personal Codex",
      "Work Claude",
    ]);
    fake.snapshotReads = [];
    fake.usageReads = [];
    const retry = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Retry MacBook"]',
    );
    act(() => retry?.click());
    expect(fake.snapshotReads).toEqual([macBook]);
    expect(fake.usageReads).toEqual([macBook]);
  });

  it("counts a server without the accounts method as a machine with no accounts", () => {
    using screen = render({
      [devbox]: {
        snapshot: AsyncResult.failure(
          Cause.die(new Error("Unknown request tag: accounts.subscribe")),
        ),
        read: AsyncResult.failure(Cause.die(new Error("Unknown request tag: usage.read"))),
        settings: on,
      },
    });
    expect(sections(screen.container)).toEqual([]);
    expect(texts(screen.container)).toEqual([]);
    expect(hasToggle(screen.container)).toBe(false);
    expect(screen.container.querySelector("[data-limits]")).not.toBeNull();
    expect(hidden()).toEqual({});
  });

  it("shows today's limits without the toggle once an empty fleet has arrived", () => {
    using screen = render({
      [devbox]: {
        snapshot: live(snapshot(devbox, [], [])),
        read: ok(fleetRead(devbox, [])),
        settings: on,
      },
    });
    expect(texts(screen.container)).toEqual([]);
    expect(hasToggle(screen.container)).toBe(false);
    expect(screen.container.querySelector("[data-limits]")).not.toBeNull();
    expect(hidden()).toEqual({});
  });

  it("stops waiting for readings once the fleet has no account to read", () => {
    using screen = render({
      [devbox]: {
        snapshot: live(snapshot(devbox, [], [])),
        read: AsyncResult.initial(true),
        settings: on,
      },
    });
    expect(texts(screen.container)).toEqual([]);
    expect(screen.container.querySelector('[data-symbol="clock"]')).toBeNull();
    expect(screen.container.querySelector("[data-limits]")).not.toBeNull();
  });

  it("keeps waiting while the first snapshot is outstanding, then settles on an empty fleet", () => {
    using screen = render({
      [devbox]: {
        snapshot: AsyncResult.initial(true),
        read: AsyncResult.initial(true),
        settings: on,
      },
    });
    expect(texts(screen.container)).toEqual(["Loading usage…"]);
    screen.update({
      [devbox]: {
        snapshot: live(snapshot(devbox, [], [])),
        read: AsyncResult.initial(true),
        settings: on,
      },
    });
    expect(texts(screen.container)).toEqual([]);
  });

  it("names a machine whose snapshot and read both fail once, and still shows today's limits", () => {
    const failed = <A,>(): Result<A> => AsyncResult.failure(Cause.fail(new Error("unreachable")));
    using screen = render({
      [devbox]: { snapshot: failed(), read: failed(), settings: on },
    });
    expect(sections(screen.container)).toEqual([["devbox · biruk isn't reporting", "Retry"]]);
    expect(screen.container.querySelectorAll("button")).toHaveLength(1);
    expect(hasToggle(screen.container)).toBe(false);
    expect(screen.container.querySelector("[data-limits]")).not.toBeNull();
  });

  it("waits with a static line while nothing has arrived", () => {
    using screen = render({
      [devbox]: {
        snapshot: AsyncResult.initial(true),
        read: AsyncResult.initial(true),
        settings: on,
      },
    });
    expect(texts(screen.container)).toEqual(["Loading usage…"]);
    expect(screen.container.querySelector('[data-symbol="clock"]')).not.toBeNull();
    expect(hasToggle(screen.container)).toBe(false);
  });

  it("shows arrived pools with a waiting line, then settles to rows without meters when readings fail", () => {
    using screen = render({
      [devbox]: { snapshot: live(switchableDevbox), read: AsyncResult.initial(true), settings: on },
    });
    const [, pool] = sections(screen.container);
    expect(pool?.[0]).toBe("Personal Codex");
    expect(pool?.filter((text) => text === "Loading usage…")).toHaveLength(2);
    expect(pool?.some((text) => text.includes("% left"))).toBe(false);
    expect(pool?.some((text) => /^(Covered until|Gap )/.test(text))).toBe(false);

    screen.update({
      [devbox]: {
        snapshot: live(switchableDevbox),
        read: AsyncResult.failure(Cause.fail(new Error("usage read failed"))),
        settings: on,
      },
    });
    const [toggle, settled] = sections(screen.container);
    expect(toggle).toEqual(["Automatic switching", "devbox · biruk isn't reporting", "Retry"]);
    expect(settled?.includes("Loading usage…")).toBe(false);
    expect(settled?.some((text) => text.includes("% left"))).toBe(false);
    expect(settled?.filter((text) => text === "Main" || text === "Spare")).toEqual([
      "Main",
      "Spare",
    ]);
  });

  it("keeps an arrived pool visible while another machine's snapshot is outstanding, then settles to its meters", () => {
    const stagger = (read: Result<UsageFleetRead>) => ({
      [devbox]: { snapshot: live(switchableDevbox), read, settings: on },
      [macBook]: {
        snapshot: AsyncResult.initial(true) as Result<AccountRegistrySnapshot>,
        read: AsyncResult.initial(true) as Result<UsageFleetRead>,
        settings: on,
      },
    });
    using screen = render(stagger(AsyncResult.initial(true)));
    const [, waiting] = sections(screen.container);
    expect(waiting?.[0]).toBe("Personal Codex");
    expect(waiting?.filter((text) => text === "Loading usage…")).toHaveLength(2);

    screen.update(
      stagger(ok(fleetRead(devbox, [mainReading(codexMain), spareReading(codexSpare)]))),
    );
    const [, settled] = sections(screen.container);
    expect(settled).toContain("5h 12% left · 15:40");
    expect(settled).toContain("Week 62% left · Mon");
    expect(settled?.includes("Loading usage…")).toBe(false);
  });

  it("shows a pool whose accounts have no reading without meters or a pool sentence", () => {
    using screen = render({
      [devbox]: { snapshot: live(switchableDevbox), read: ok(fleetRead(devbox, [])), settings: on },
    });
    const [, pool] = sections(screen.container);
    expect(pool?.[0]).toBe("Personal Codex");
    expect(pool?.filter((text) => text === "Main" || text === "Spare")).toEqual(["Main", "Spare"]);
    expect(pool?.some((text) => text.includes("% left") || text === "Loading usage…")).toBe(false);
    expect(pool?.some((text) => /^(Covered until|Gap )/.test(text))).toBe(false);
  });

  it("says how many machines a partial read heard from", () => {
    using screen = render({
      [devbox]: {
        snapshot: live(mockDevbox),
        read: ok(
          fleetRead(devbox, mockReadings, [
            machine(devbox),
            machine(workbox),
            machine(macBook, "offline"),
          ]),
        ),
        settings: on,
      },
    });
    expect(sections(screen.container)[0]).toEqual([
      "Automatic switching",
      "Usage from 2 of 3 machines",
    ]);
  });

  it("says when a stale window was read", () => {
    using screen = render({
      [devbox]: {
        snapshot: live(switchableDevbox),
        read: ok(
          fleetRead(devbox, [
            reading(codexMain, [
              window("weekly", 29, "Fri 09:00", { observedAt: at("Thu 13:42"), stale: true }),
            ]),
          ]),
        ),
        settings: on,
      },
    });
    expect(sections(screen.container)[1]).toContain("Week 29% left · As of 13:42");
  });

  it("keeps a dropped machine's last confirmed switching value and settles once it re-syncs", () => {
    const fleet = (workboxSettings: AccountSwitchingSettings, connected: boolean) => ({
      [devbox]: {
        snapshot: live(mockDevbox),
        read: ok(fleetRead(devbox, mockReadings)),
        settings: off,
      },
      [workbox]: {
        snapshot: live(snapshot(workbox, [], [])),
        read: ok(fleetRead(workbox, [])),
        settings: workboxSettings,
        connected,
      },
    });
    using screen = render(fleet(on, true));
    screen.update(fleet(on, false));
    expect(fake.toggle).toMatchObject({ value: null, disabled: false });
    act(() => fake.toggle?.onValueChange(true));
    expect(fake.writes).toEqual([
      {
        targets: [devbox],
        writes: [
          { environmentId: devbox, patch: { accountSwitching: { ...off, automatic: true } } },
        ],
      },
    ]);

    screen.update(fleet(off, true));
    expect(fake.toggle?.value).toBe(false);
  });

  describe("a machine that is not connected leaves the switching settings alone", () => {
    const handsOff = "Hands off to Spare ~14:42 · refills 15:40";
    const withWorkbox = (extra: Pick<Machine, "connected" | "enabled">) => ({
      [workbox]: {
        snapshot: live(snapshot(workbox, [], [])),
        read: ok(fleetRead(workbox, [])),
        settings: off,
        ...extra,
      },
      [devbox]: {
        snapshot: live(switchableDevbox),
        read: ok(fleetRead(devbox, [mainReading(codexMain), spareReading(codexSpare)])),
        settings: on,
      },
    });
    const forecasts = (screen: { readonly container: HTMLElement }) =>
      sections(screen.container).flat();

    it("ignores a machine that has not connected this session", () => {
      using screen = render({ [devbox]: withWorkbox({})[devbox] });
      screen.update(withWorkbox({ connected: false }));
      expect(fake.toggle).toMatchObject({ value: true, disabled: false });
      expect(forecasts(screen)).toContain(handsOff);
    });

    it("ignores a machine the owner disabled, even one that was connected a moment ago", () => {
      using screen = render(withWorkbox({}));
      expect(fake.toggle?.value).toBeNull();

      screen.update(withWorkbox({ connected: false, enabled: false }));
      expect(fake.toggle).toMatchObject({ value: true, disabled: false });
      expect(forecasts(screen)).toContain(handsOff);

      screen.update(withWorkbox({ connected: false }));
      expect(fake.toggle?.value).toBe(true);
    });

    it("ignores a machine that was removed", () => {
      using screen = render(withWorkbox({}));
      expect(fake.toggle?.value).toBeNull();

      screen.update({ [devbox]: withWorkbox({})[devbox] });
      expect(fake.toggle?.value).toBe(true);
      expect(forecasts(screen)).toContain(handsOff);
    });

    it("still counts a machine that dropped after connecting, for the toggle and the forecasts", () => {
      using screen = render(withWorkbox({}));
      screen.update(withWorkbox({ connected: false }));
      expect(fake.toggle).toMatchObject({ value: null, disabled: false });
    });
  });

  describe("a machine that dropped keeps its last snapshot and readings, shown as stale", () => {
    const lastKnown = (key: AccountKey, left: number) => [
      reading(key, [window("session", left, "Thu 15:40"), window("weekly", 29, "Fri 09:00")]),
    ];
    const connectedSole = (left = 12): Record<EnvironmentId, Machine> => ({
      [devbox]: {
        snapshot: live(switchableDevbox),
        read: ok(fleetRead(devbox, lastKnown(codexMain, left))),
        settings: off,
      },
    });
    const offline = (
      extra: Pick<Machine, "snapshot" | "read">,
    ): Record<EnvironmentId, Machine> => ({
      [devbox]: { ...extra, settings: off, connected: false },
    });
    const failed = <A,>(): Result<A> => AsyncResult.failure(Cause.fail(new Error("dropped")));
    const toggleSection = [
      "Automatic switching",
      "This connection cannot change settings.",
      "devbox · biruk isn't reporting",
      "Retry",
    ];

    it("keeps the pools, the toggle and its last value, and names the machine with Retry", () => {
      using screen = render(connectedSole());
      screen.update(offline({ snapshot: failed(), read: failed() }));
      const [toggle, pool] = sections(screen.container);
      expect(toggle).toEqual(toggleSection);
      expect(fake.toggle).toMatchObject({ value: false, disabled: true });
      expect(pool?.[0]).toBe("Personal Codex");
      expect(pool).toEqual(expect.arrayContaining(["Main", "Spare"]));
      expect(pool).toContain("5h 12% left · As of 14:00");
      expect(pool).toContain("Week 29% left · As of 14:00");
      expect(pool).not.toContain("Loading usage…");
      expect(screen.container.querySelector('button[aria-label="Retry devbox · biruk"]')).not.toBe(
        null,
      );
    });

    it("settles instead of waiting forever when the dropped machine's results reset to initial", () => {
      using screen = render(connectedSole());
      screen.update(
        offline({ snapshot: AsyncResult.initial(true), read: AsyncResult.initial(true) }),
      );
      const [toggle, pool] = sections(screen.container);
      expect(toggle).toEqual(toggleSection);
      expect(pool).toContain("5h 12% left · As of 14:00");
      expect(texts(screen.container)).not.toContain("Loading usage…");
    });

    it("keeps a dropped machine's snapshot when only its readings are lost", () => {
      using screen = render(connectedSole());
      screen.update(offline({ snapshot: live(switchableDevbox), read: failed() }));
      const [toggle, pool] = sections(screen.container);
      expect(toggle).toEqual(toggleSection);
      expect(pool).toEqual(expect.arrayContaining(["Main", "Spare", "5h 12% left · As of 14:00"]));
    });

    it("clears the Retry line and shows fresh data once it reconnects", () => {
      using screen = render(connectedSole());
      screen.update(offline({ snapshot: failed(), read: failed() }));
      screen.update({
        [devbox]: { ...connectedSole(40)[devbox]!, settings: off },
      });
      const [toggle, pool] = sections(screen.container);
      expect(toggle).toEqual(["Automatic switching"]);
      expect(fake.toggle).toMatchObject({ value: false, disabled: false });
      expect(pool).toContain("5h 40% left · 15:40");
      expect(pool?.some((text) => text.includes("As of"))).toBe(false);
      expect(screen.container.querySelector("button")).toBeNull();
    });

    it("keeps the other machines showing and names only the one that dropped", () => {
      using screen = render(mockFleet());
      screen.update({
        ...mockFleet(),
        [macBook]: { snapshot: failed(), read: failed(), settings: on, connected: false },
      });
      const [toggle, ...pools] = sections(screen.container);
      expect(toggle).toEqual(["Automatic switching", "MacBook isn't reporting", "Retry"]);
      expect(pools.map((pool) => pool[0])).toEqual([
        "Personal Claude",
        "Personal Codex",
        "Work Claude",
      ]);
      expect(pools.flat()).toContain("Different account on MacBook");
    });

    it("shows nothing for a machine that never connected this session", () => {
      using screen = render(offline({ snapshot: failed(), read: failed() }));
      expect(sections(screen.container)).toEqual([]);
      expect(texts(screen.container)).toEqual([]);
      expect(hasToggle(screen.container)).toBe(false);
      expect(screen.container.querySelector("[data-limits]")).not.toBeNull();
    });

    it("shows nothing for a machine the owner disabled, even once it is enabled again but not yet connected", () => {
      using screen = render(connectedSole());
      screen.update({
        [devbox]: { ...offline({ snapshot: failed(), read: failed() })[devbox]!, enabled: false },
      });
      expect(sections(screen.container)).toEqual([]);
      expect(hasToggle(screen.container)).toBe(false);
      screen.update({
        [devbox]: { ...offline({ snapshot: failed(), read: failed() })[devbox]!, enabled: true },
      });
      expect(sections(screen.container)).toEqual([]);
    });
  });

  it("reloads the accounts and readings of every connected machine and no other", () => {
    function Refresh() {
      const refresh = useRefreshAccounts();
      return <button type="button" aria-label="refresh" onClick={refresh} />;
    }
    using screen = render(mockFleet());
    setMachines({
      ...mockFleet(),
      [workbox]: {
        snapshot: live(snapshot(workbox, [], [])),
        read: ok(fleetRead(workbox, [])),
        connected: false,
      },
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <Refresh />
        </RegistryContext.Provider>,
      ),
    );
    fake.snapshotReads = [];
    fake.usageReads = [];
    act(() => container.querySelector("button")?.click());
    expect([...fake.snapshotReads].sort()).toEqual([devbox, macBook].sort());
    expect([...fake.usageReads].sort()).toEqual([devbox, macBook].sort());
    act(() => root.unmount());
    expect(screen.container).toBeDefined();
  });

  describe("Add account and Sign in", () => {
    const managing = (environmentIds: ReadonlyArray<EnvironmentId>, settings = on) =>
      Object.fromEntries(
        Object.entries(mockFleet(settings)).map(([id, machine]) => [
          id,
          { ...machine, canManage: environmentIds.includes(id as EnvironmentId) },
        ]),
      ) as Partial<Record<EnvironmentId, Machine>>;
    const addMenu = () => fake.menus.findLast((menu) => menu.accessibilityLabel === "Add account");
    const pick = (id: string) =>
      act(() => addMenu()?.onPressAction({ nativeEvent: { event: id } }));
    /** Where Add account sits among the pool sections and today's limits. */
    const order = (container: HTMLElement) =>
      [...container.querySelectorAll("section, [data-limits]")].map((element) =>
        element.matches("[data-limits]") ? "limits" : (texts(element)[0] ?? ""),
      );

    it("hides Add account when no connected machine permits managing providers", () => {
      using screen = render({
        ...managing([]),
        [workbox]: {
          snapshot: live(snapshot(workbox, [], [])),
          read: ok(fleetRead(workbox, [])),
          canManage: true,
          connected: false,
        },
      });
      expect(addMenu()).toBeUndefined();
      expect(screen.container.textContent).not.toContain("Add account");
    });

    it("offers Claude and Codex after the pools for the one machine that permits it", () => {
      using screen = render(managing([devbox]));
      expect(order(screen.container)).toEqual([
        "Automatic switching",
        "Personal Claude",
        "Personal Codex",
        "Work Claude",
        "Add account",
        "limits",
      ]);
      expect(addMenu()?.actions).toEqual([
        { id: `claudeAgent\n${devbox}`, title: "Claude" },
        { id: `codex\n${devbox}`, title: "Codex" },
      ]);
      pick(`codex\n${devbox}`);
      expect(fake.navigations).toEqual([
        ["AccountSignIn", { mode: "add", provider: "codex", environmentId: devbox }],
      ]);
    });

    it("names the machine on each item when several machines permit it", () => {
      using _screen = render(managing([devbox, macBook]));
      expect(addMenu()?.actions).toEqual([
        { id: `claudeAgent\n${devbox}`, title: "Claude", subtitle: "devbox · biruk" },
        { id: `codex\n${devbox}`, title: "Codex", subtitle: "devbox · biruk" },
        { id: `claudeAgent\n${macBook}`, title: "Claude", subtitle: "MacBook" },
        { id: `codex\n${macBook}`, title: "Codex", subtitle: "MacBook" },
      ]);
      pick(`claudeAgent\n${macBook}`);
      expect(fake.navigations).toEqual([
        ["AccountSignIn", { mode: "add", provider: "claudeAgent", environmentId: macBook }],
      ]);
    });

    it("ignores a menu item for a machine that no longer permits it", () => {
      using _screen = render(managing([devbox]));
      pick(`claudeAgent\n${macBook}`);
      expect(fake.navigations).toEqual([]);
    });

    it("still offers Add account below today's limits when the fleet is empty", () => {
      using screen = render({
        [devbox]: {
          snapshot: live(snapshot(devbox, [], [])),
          read: ok(fleetRead(devbox, [])),
          settings: on,
          canManage: true,
        },
      });
      expect(order(screen.container)).toEqual(["limits", "Add account"]);
      pick(`claudeAgent\n${devbox}`);
      expect(fake.navigations).toEqual([
        ["AccountSignIn", { mode: "add", provider: "claudeAgent", environmentId: devbox }],
      ]);
    });

    it("puts a Sign in pill on the expired account and opens Sign in again on its machine", () => {
      using screen = render(managing([devbox]));
      const codex = sections(screen.container).find((section) => section[0] === "Personal Codex");
      expect(codex).toEqual([
        "Personal Codex",
        "Covered until Tue 08:00",
        "Plus",
        "ChatGPT Plus",
        "Sign-in expired",
        "Sign in",
        "Last reading 42% left · yesterday",
        "Pro",
        "ChatGPT Pro",
        "In use · 2 agents",
        "Lasts past reset",
        "5h 78% left · 17:55",
        "Week 72% left · Tue",
      ]);
      expect(screen.container.querySelectorAll('button[aria-label^="Sign in to "]')).toHaveLength(
        1,
      );
      act(() =>
        screen.container
          .querySelector<HTMLButtonElement>('button[aria-label="Sign in to Plus"]')
          ?.click(),
      );
      expect(fake.navigations).toEqual([
        [
          "AccountSignIn",
          { mode: "again", environmentId: devbox, instanceId: "codex-plus", accountKey: plus },
        ],
      ]);
    });

    it("leaves the pill off when the account's machine does not permit managing providers", () => {
      using screen = render(managing([macBook]));
      expect(screen.container.querySelector('button[aria-label^="Sign in to "]')).toBeNull();
      expect(sections(screen.container)).toContainEqual(personalCodex);
    });
  });

  it("shows no email address or organization name anywhere", () => {
    using screen = render(mockFleet());
    const shown = screen.container.textContent ?? "";
    expect(shown).not.toContain("@");
    expect(shown).not.toContain(WORK_ORG);
  });
});

describe("usageViewForTab", () => {
  it.each([
    { tab: undefined, view: "accounts" },
    { tab: "accounts", view: "accounts" },
    { tab: "limits", view: "accounts" },
    { tab: "usage", view: "cost" },
  ])("opens $view for tab=$tab", ({ tab, view }) => {
    expect(usageViewForTab(tab)).toBe(view);
  });
});
