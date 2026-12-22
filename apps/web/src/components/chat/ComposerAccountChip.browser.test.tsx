import {
  AccountKey,
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type AccountRegistryEntry,
  type ThreadAccountMode,
  type UsageAccountReading,
  type UsageWindowForecast,
} from "@t3tools/contracts";
import { effectivePoolKey, mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { useReducer, useState, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { resolveRuntimeModeOption, runtimeModeOptions } from "./runtimeModeConfig";

const state = vi.hoisted(() => ({
  shell: null as unknown,
  fleet: null as unknown,
  accounts: { value: null, pending: true } as { value: unknown; pending: boolean },
  automatic: true,
  minute: "",
  loading: [] as ReadonlyArray<string>,
  refresh: vi.fn(),
}));

vi.mock(import("../../state/usageInsights"), async (original) => ({
  ...(await original()),
  useUsageAccounts: (() => state.accounts) as never,
  refreshUsageRead: state.refresh as never,
}));
vi.mock(import("../../state/accounts"), async (original) => ({
  ...(await original()),
  useAccountFleet: (() => ({
    connected: [{ environmentId: "devbox-biruk" }],
    fleet: state.fleet,
    load: { loading: state.loading },
  })) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentsWithScope: (() => new Set(["devbox-biruk"])) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: (() => state.shell) as never,
}));
vi.mock(import("../../hooks/useNowMinute"), () => ({ useNowMinute: () => state.minute }));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const settings = Atom.make(() => ({
    accountSwitching: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: state.automatic },
  })).pipe(Atom.setIdleTTL(0));
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, settingsValueAtom: () => settings } as never,
  };
});

import { useDraftLaunchAccountMode, useThreadAccountChip } from "../../state/accountSwitching";
import { accountSwitchBannerItem } from "./accountSwitchBanner";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { ComposerControlsBar } from "./ComposerControlsBar";

// Local wall-clock times, so the menu's formatted times read as in the mock data.
const local = (hour: number, minute: number, day = 17) =>
  DateTime.makeUnsafe(new Date(2026, 11, day, hour, minute));
const BEFORE = local(14, 30);
const AFTER = local(15, 15);
const RESET = local(15, 40);
const RESET_TIME = /15:40|3:40\sPM/;
const DEVBOX = EnvironmentId.make("devbox-biruk");
const MAIN = AccountKey.make("claudeAgent:main");
const SPARE = AccountKey.make("claudeAgent:spare");
const MAIN_INSTANCE = ProviderInstanceId.make("claude-main");
const SPARE_INSTANCE = ProviderInstanceId.make("claude-spare");
const threadRef = { environmentId: DEVBOX, threadId: ThreadId.make("pool-thread") };
const MAIN_COLOR = "#9a5bd8";

function account(
  key: AccountKey,
  label: string,
  icon: AccountRegistryEntry["icon"],
  color: string,
): AccountRegistryEntry {
  return {
    key,
    provider: "claudeAgent",
    organizationId: null,
    planKind: "individual",
    plan: null,
    scope: "personal",
    label,
    icon,
    color,
    poolOverride: null,
    createdAt: local(9, 0),
    updatedAt: local(9, 0),
  };
}

function signIn(accountKey: AccountKey, instanceId: ProviderInstanceId) {
  return {
    instanceId,
    accountKey,
    origin: "addAccount" as const,
    status: "signedIn" as const,
    mismatchKind: null,
    observedAccountKey: null,
    loginExpiresAt: null,
    boundaryOverride: false,
    eligibleForAutomatic: true,
    checkedAt: BEFORE,
  };
}

function fleet(withSpare = true) {
  return mergeAccountFleet([
    {
      environmentId: DEVBOX,
      machineScope: "any",
      accounts: [
        account(MAIN, "Main", "house", MAIN_COLOR),
        ...(withSpare ? [account(SPARE, "Spare", "leaf", "#4f7ee0")] : []),
      ],
      pools: [],
      signIns: [signIn(MAIN, MAIN_INSTANCE), ...(withSpare ? [signIn(SPARE, SPARE_INSTANCE)] : [])],
    },
  ]);
}

function window(
  kind: "session" | "weekly",
  leftPercent: number,
  resetsAt: DateTime.Utc,
): UsageWindowForecast {
  return {
    windowId: kind === "weekly" ? "seven_day" : "five_hour",
    kind,
    label: kind,
    usedPercent: 100 - leftPercent,
    resetsAt,
    windowDurationMins: kind === "weekly" ? 10_080 : 300,
    observedAt: BEFORE,
    stale: false,
    pointsPerHour: null,
    pace: null,
    runsOutAt: null,
    unusedAtResetPercent: null,
  };
}

function readings(mainSessionLeft: number, mainLimitedUntil: DateTime.Utc | null = null) {
  return [
    {
      accountKey: MAIN,
      providerInstanceIds: [MAIN_INSTANCE],
      windows: [window("session", mainSessionLeft, RESET), window("weekly", 29, local(9, 0, 18))],
      limitedUntil: mainLimitedUntil,
      activeSessions: 9,
      lastReadingAt: BEFORE,
    },
    {
      accountKey: SPARE,
      providerInstanceIds: [SPARE_INSTANCE],
      windows: [window("session", 88, local(18, 10)), window("weekly", 62, local(11, 0, 21))],
      limitedUntil: null,
      activeSessions: 0,
      lastReadingAt: BEFORE,
    },
  ] satisfies ReadonlyArray<UsageAccountReading>;
}

function setup(options: {
  readonly at?: DateTime.Utc;
  readonly instanceId?: ProviderInstanceId;
  readonly mode?: ThreadAccountMode;
  readonly readings?: ReadonlyArray<UsageAccountReading> | null;
  readonly withSpare?: boolean;
  readonly automatic?: boolean;
}) {
  const at = options.at ?? BEFORE;
  state.minute = DateTime.formatIso(at).slice(0, 16);
  state.shell = {
    providerInstanceId: options.instanceId ?? MAIN_INSTANCE,
    accountMode: options.mode,
    latestRun: null,
  };
  state.fleet = fleet(options.withSpare ?? true);
  state.accounts =
    options.readings === null
      ? { value: null, pending: true }
      : { value: options.readings ?? readings(7), pending: false };
  state.automatic = options.automatic ?? true;
  state.loading = [];
  state.refresh.mockClear();
}

const runtimeOptions = runtimeModeOptions.map((mode) => resolveRuntimeModeOption(mode));
const driver = ProviderDriverKind.make("claudeAgent");
const model = "sonnet";
type ControlsProps = ComponentProps<typeof ComposerControlsBar>;
const controlsProps: Omit<
  ControlsProps,
  "account" | "modelPickerOpen" | "onModelPickerOpenChange"
> = {
  environmentId: DEVBOX,
  onAddProvider: undefined,
  workspaceCwd: null,
  routeKind: "server",
  routeThreadRef: threadRef,
  draftId: null,
  selectedProvider: driver,
  selectedInstanceId: MAIN_INSTANCE,
  selectedModel: model,
  selectedProviderModels: [],
  composerModelOptions: null,
  reportedModelSelection: null,
  promptUltrathink: "none",
  onPromptEdit: () => {},
  effortDisplay: "label",
  permissionsShownInStrip: false,
  compatibleRuntimeMode: "full-access",
  defaultRuntimeMode: "full-access",
  compatibleRuntimeModeOptions: runtimeOptions,
  handleRuntimeModeChange: () => {},
  composerControlsCollapsed: false,
  composerControlsHidden: false,
  restingHiddenBlockCount: 0,
  iconOnlyBlockCount: 0,
  showProviderUnavailable: false,
  providerSetupInstanceId: undefined,
  onOpenProviderSetup: () => {},
  providerCatalogPending: false,
  isSendBusy: false,
  multipleModelsEnabled: false,
  multipleModelSelections: null,
  onMultipleModelSelectionsChange: () => {},
  selectedModelSelection: { instanceId: MAIN_INSTANCE, model },
  onProviderModelSelect: () => {},
  activeThreadModelSelection: null,
  selectedModelForPickerWithCustomFallback: model,
  lockedProvider: driver,
  lockedContinuationGroupKey: null,
  providerInstanceEntries: [],
  keybindings: [],
  modelOptionsByInstance: new Map(),
  terminalOpen: false,
  modelPickerIconClassName: undefined,
  getModelDisabledReason: () => null,
};

/** Plays the server: a mode the command sends comes back on the thread. */
function Composer({ onModeChange }: { readonly onModeChange: (mode: ThreadAccountMode) => void }) {
  const [, confirm] = useReducer((count: number) => count + 1, 0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const chip = useThreadAccountChip({ kind: "thread", threadRef });
  const changeMode = (mode: ThreadAccountMode) => {
    onModeChange(mode);
    state.shell = { ...(state.shell as object), accountMode: mode };
    confirm();
  };
  const banner = accountSwitchBannerItem({
    chip,
    dismissedKey,
    onPin: changeMode,
    onDismiss: setDismissedKey,
  });
  return (
    <>
      <ComposerBannerStack items={banner === null ? [] : [banner]} />
      <ComposerControlsBar
        {...controlsProps}
        account={chip === null ? null : { chip, isDraft: false, onModeChange: changeMode }}
        modelPickerOpen={pickerOpen}
        onModelPickerOpenChange={setPickerOpen}
      />
    </>
  );
}

const chipButton = () => page.getByRole("button", { name: /^Account: / });

describe("ComposerAccountChip", () => {
  it("shows Main with its icon and colour, left of the model picker, and lists the pool", async () => {
    setup({});
    const onModeChange = vi.fn();
    await using screen = await render(<Composer onModeChange={onModeChange} />);
    const chip = page.getByRole("button", { name: "Account: Main", exact: true });
    await expect.element(chip).toBeVisible();
    await expect.element(chip).toHaveTextContent("Main");
    const swatch = chip.element().querySelector<HTMLElement>("[data-composer-account-swatch] > *");
    const glyph = swatch?.querySelector("svg");
    expect(glyph).not.toBeNull();
    expect(getComputedStyle(glyph!).color).toBe("rgb(154, 91, 216)");
    const picker = page.getByRole("button", { name: model, exact: true });
    expect(
      chip.element().compareDocumentPosition(picker.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await userEvent.click(chip);
    const items = page.getByRole("menuitemradio");
    await expect.element(items.nth(0)).toMatchTextContent(/^Automatic/);
    await expect
      .element(items.nth(0))
      .toMatchTextContent("Moves this thread to Spare near Main's limit");
    await expect.element(items.nth(0)).toHaveAttribute("aria-checked", "true");
    await expect.element(items.nth(1)).toMatchTextContent(/Pin to Main.*waits for/);
    await expect.element(items.nth(1)).toMatchTextContent(RESET_TIME);
    await expect.element(items.nth(2)).toHaveTextContent("Pin to Spare62% left");
    expect(items.elements()).toHaveLength(3);
    await expect.element(page.getByRole("menuitem", { name: "Pool status" })).toBeVisible();
    expect(screen.container.ownerDocument.body.textContent).not.toMatch(/@/);

    await userEvent.click(page.getByRole("menuitemradio", { name: /^Pin to Spare/ }));
    expect(onModeChange).toHaveBeenCalledExactlyOnceWith({ _tag: "pinned", accountKey: SPARE });
    await expect
      .element(page.getByRole("button", { name: "Account: Main, pinned to Spare", exact: true }))
      .toBeVisible();
  });

  it("returns a pinned thread to Automatic", async () => {
    setup({ mode: { _tag: "pinned", accountKey: MAIN } });
    const onModeChange = vi.fn();
    await using _screen = await render(<Composer onModeChange={onModeChange} />);
    await userEvent.click(page.getByRole("button", { name: "Account: Main, pinned", exact: true }));
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Pin to Main/ }))
      .toHaveAttribute("aria-checked", "true");
    await userEvent.click(page.getByRole("menuitemradio", { name: /^Automatic/ }));
    expect(onModeChange).toHaveBeenCalledExactlyOnceWith({ _tag: "automatic" });
    await expect
      .element(page.getByRole("button", { name: "Account: Main", exact: true }))
      .toBeVisible();
  });

  it("opens the usage page's accounts view from Pool status", async () => {
    setup({});
    await using screen = await render(<Composer onModeChange={() => {}} />);
    await userEvent.click(chipButton());
    await userEvent.click(page.getByRole("menuitem", { name: "Pool status" }));
    expect(screen.router?.state.location.pathname).toBe("/usage");
    expect(screen.router?.state.location.search).toEqual({
      view: "accounts",
      lanes: effectivePoolKey(account(MAIN, "Main", "house", MAIN_COLOR)),
    });
  });

  it("at 15:15, on Spare after the move, says it stays and when Main is back", async () => {
    setup({
      at: AFTER,
      instanceId: SPARE_INSTANCE,
      readings: readings(0, RESET),
    });
    await using _screen = await render(<Composer onModeChange={() => {}} />);
    await userEvent.click(page.getByRole("button", { name: "Account: Spare", exact: true }));
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Automatic/ }))
      .toMatchTextContent("On Spare now; stays there unless you choose");
    const main = page.getByRole("menuitemradio", { name: /^Pin to Main/ });
    await expect.element(main).toMatchTextContent(/waits for/);
    await expect.element(main).toMatchTextContent(RESET_TIME);
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Pin to Spare/ }))
      .toHaveTextContent("Pin to Spare62% left");
  });

  it("shows the checked return row on a thread moved off a limited account", async () => {
    setup({
      at: AFTER,
      instanceId: SPARE_INSTANCE,
      mode: { _tag: "returnAtReset", accountKey: MAIN, at: RESET },
      readings: readings(0, RESET),
    });
    await using _screen = await render(<Composer onModeChange={() => {}} />);
    await userEvent.click(page.getByRole("button", { name: "Account: Spare", exact: true }));
    const back = page.getByRole("menuitemradio", { name: /^Returns to Main at/ });
    await expect.element(back).toMatchTextContent(RESET_TIME);
    await expect.element(back).toHaveAttribute("aria-checked", "true");
  });
});

describe("account switch banner", () => {
  it("names the move point near the limit, then the next turn at it", async () => {
    setup({});
    await using screen = await render(<Composer onModeChange={() => {}} />);
    await expect.element(page.getByText("Main · 7% left", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Moves to Spare at 5% left", { exact: true }))
      .toBeVisible();

    state.accounts = { value: readings(5), pending: false };
    await screen.rerender(<Composer onModeChange={() => {}} />);
    await expect.element(page.getByText("Main · 5% left", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Next turn moves to Spare, which has 88% left", { exact: true }))
      .toBeVisible();
  });

  it("Pin to Main pins the thread and the banner goes", async () => {
    setup({});
    const onModeChange = vi.fn();
    await using _screen = await render(<Composer onModeChange={onModeChange} />);
    await userEvent.click(page.getByRole("button", { name: "Pin to Main", exact: true }));
    expect(onModeChange).toHaveBeenCalledExactlyOnceWith({ _tag: "pinned", accountKey: MAIN });
    await expect.element(page.getByText("Main · 7% left")).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Account: Main, pinned", exact: true }))
      .toBeVisible();
  });

  it("a dismissal holds until the move becomes imminent", async () => {
    setup({});
    await using screen = await render(<Composer onModeChange={() => {}} />);
    await userEvent.click(page.getByRole("button", { name: "Dismiss account switch notice" }));
    await expect.element(page.getByText("Main · 7% left")).not.toBeInTheDocument();

    state.accounts = { value: readings(6), pending: false };
    await screen.rerender(<Composer onModeChange={() => {}} />);
    await expect.element(page.getByText("Main · 6% left")).not.toBeInTheDocument();

    state.accounts = { value: readings(5), pending: false };
    await screen.rerender(<Composer onModeChange={() => {}} />);
    await expect.element(page.getByText("Main · 5% left", { exact: true })).toBeVisible();
  });

  it("stays hidden on a pinned thread", async () => {
    setup({ mode: { _tag: "pinned", accountKey: MAIN } });
    await using _screen = await render(<Composer onModeChange={() => {}} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main, pinned", exact: true }))
      .toBeVisible();
    await expect.element(page.getByText(/% left/).first()).not.toBeInTheDocument();
  });
});

describe("when the chip has nothing to offer", () => {
  it.each([
    ["a Grok thread", ProviderInstanceId.make("grok")],
    ["a Claude instance bound to no registered account", ProviderInstanceId.make("claude-loose")],
  ])("shows no chip and no banner on %s", async (_name, instanceId) => {
    setup({ instanceId });
    await using _screen = await render(<Composer onModeChange={() => {}} />);
    await expect.element(page.getByRole("button", { name: model, exact: true })).toBeVisible();
    await expect.element(chipButton()).not.toBeInTheDocument();
    await expect.element(page.getByText(/% left/).first()).not.toBeInTheDocument();
  });

  it("with switching off, says so and shows no banner", async () => {
    setup({ automatic: false });
    await using _screen = await render(<Composer onModeChange={() => {}} />);
    await expect.element(page.getByText("Main · 7% left")).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Account: Main", exact: true }));
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Automatic/ }))
      .toMatchTextContent("Switching is off");
  });

  it("in a pool of one, offers Automatic and Pool status only, and no banner", async () => {
    setup({ withSpare: false });
    await using _screen = await render(<Composer onModeChange={() => {}} />);
    await expect.element(page.getByText("Main · 7% left")).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Account: Main", exact: true }));
    await expect.element(page.getByRole("menuitem", { name: "Pool status" })).toBeVisible();
    expect(page.getByRole("menuitemradio").elements()).toHaveLength(1);
    await expect
      .element(page.getByRole("menuitemradio"))
      .toMatchTextContent("No other account in this pool");
  });

  it("while readings load, shows the chip without percentages, then settles", async () => {
    setup({ readings: null });
    await using screen = await render(<Composer onModeChange={() => {}} />);
    await userEvent.click(page.getByRole("button", { name: "Account: Main", exact: true }));
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Pin to Spare/ }))
      .toHaveTextContent("Pin to Spare");
    await expect.element(page.getByText(/% left/).first()).not.toBeInTheDocument();

    state.accounts = { value: readings(7), pending: false };
    await act(() => screen.rerender(<Composer onModeChange={() => {}} />));
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Pin to Spare/ }))
      .toHaveTextContent("Pin to Spare62% left");
    await expect.element(page.getByText("Main · 7% left", { exact: true })).toBeVisible();
  });

  it("leaves the model picker without an Account row", async () => {
    setup({});
    await using _screen = await render(<Composer onModeChange={() => {}} />);
    await userEvent.click(page.getByRole("button", { name: model, exact: true }));
    const picker = page.getByRole("dialog");
    await expect.element(picker).toBeVisible();
    expect(picker.element().textContent).not.toMatch(/Account|Main|Spare/);
  });
});

describe("keeping the readings current", () => {
  const ACCOUNTS = { _tag: "accounts" };
  const completedAt = DateTime.formatIso(local(14, 40));

  it("asks again when a run finishes, and not on the first render", async () => {
    setup({});
    await using screen = await render(<Composer onModeChange={() => {}} />);
    expect(state.refresh).not.toHaveBeenCalled();

    state.shell = { ...(state.shell as object), latestRun: { completedAt } };
    await screen.rerender(<Composer onModeChange={() => {}} />);
    expect(state.refresh).toHaveBeenCalledExactlyOnceWith([DEVBOX], ACCOUNTS);

    await screen.rerender(<Composer onModeChange={() => {}} />);
    expect(state.refresh).toHaveBeenCalledTimes(1);
  });

  it("asks every two minutes while the page shows, and stops once the chip unmounts", async () => {
    using _timers = fakeTimers();
    setup({});
    await using screen = await render(<Composer onModeChange={() => {}} />);
    vi.advanceTimersByTime(119_000);
    expect(state.refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(state.refresh).toHaveBeenCalledExactlyOnceWith([DEVBOX], ACCOUNTS);

    await screen.unmount();
    vi.advanceTimersByTime(10 * 60_000);
    expect(state.refresh).toHaveBeenCalledTimes(1);
  });

  it("skips the interval while the page is hidden", async () => {
    using _timers = fakeTimers();
    setup({});
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    try {
      await using _screen = await render(<Composer onModeChange={() => {}} />);
      vi.advanceTimersByTime(10 * 60_000);
      expect(state.refresh).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(document, "hidden");
    }
  });

  it("asks nothing for a thread that shows no chip", async () => {
    using _timers = fakeTimers();
    setup({ instanceId: ProviderInstanceId.make("grok") });
    await using _screen = await render(<Composer onModeChange={() => {}} />);
    vi.advanceTimersByTime(10 * 60_000);
    expect(state.refresh).not.toHaveBeenCalled();
  });
});

describe("a draft's pin", () => {
  const pinnedToSpare = { _tag: "pinned", accountKey: SPARE } as const;

  function DraftComposer({ instanceId = MAIN_INSTANCE }: { readonly instanceId?: ProviderInstanceId }) {
    const [mode, setMode] = useState<ThreadAccountMode | undefined>(pinnedToSpare);
    const chip = useThreadAccountChip({
      kind: "draft",
      environmentId: DEVBOX,
      instanceId,
      accountMode: pinnedToSpare,
    });
    const launch = useDraftLaunchAccountMode(chip, pinnedToSpare);
    const banner = accountSwitchBannerItem({
      chip,
      isDraft: true,
      dismissedKey: null,
      onPin: setMode,
      onDismiss: () => {},
    });
    return (
      <>
        <ComposerBannerStack items={banner === null ? [] : [banner]} />
        <output data-testid="launch">{JSON.stringify(launch ?? null)}</output>
        <output data-testid="chosen">{JSON.stringify(mode ?? null)}</output>
      </>
    );
  }
  const launched = () => page.getByTestId("launch");

  it("launches pinned when the machine can run the account, with no warning", async () => {
    setup({});
    await using _screen = await render(<DraftComposer />);
    await expect.element(launched()).toHaveTextContent(JSON.stringify(pinnedToSpare));
    await expect.element(page.getByText(/not signed in/)).not.toBeInTheDocument();
  });

  it("sends the stored pin while the accounts are still loading", async () => {
    setup({});
    state.fleet = mergeAccountFleet([]);
    state.loading = ["devbox-biruk"];
    await using screen = await render(<DraftComposer />);
    await expect.element(launched()).toHaveTextContent(JSON.stringify(pinnedToSpare));

    state.loading = [];
    await screen.rerender(<DraftComposer />);
    await expect.element(launched()).toHaveTextContent("null");
  });

  it("drops the stored pin for an instance that is bound to no account once loaded", async () => {
    setup({});
    await using _screen = await render(
      <DraftComposer instanceId={ProviderInstanceId.make("grok")} />,
    );
    await expect.element(launched()).toHaveTextContent("null");
  });

  it("warns that an account signed out here cannot be pinned, still sends the pin, and Use Automatic clears it", async () => {
    setup({});
    state.fleet = mergeAccountFleet([
      {
        environmentId: DEVBOX,
        machineScope: "any",
        accounts: [
          account(MAIN, "Main", "house", MAIN_COLOR),
          account(SPARE, "Spare", "leaf", "#4f7ee0"),
        ],
        pools: [],
        signIns: [signIn(MAIN, MAIN_INSTANCE)],
      },
    ]);
    await using _screen = await render(<DraftComposer />);
    await expect
      .element(page.getByText("Spare is not signed in on this machine", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByText("A new thread cannot start pinned to it", { exact: true }))
      .toBeVisible();
    await expect.element(launched()).toHaveTextContent(JSON.stringify(pinnedToSpare));

    await userEvent.click(page.getByRole("button", { name: "Use Automatic", exact: true }));
    await expect
      .element(page.getByTestId("chosen"))
      .toHaveTextContent(JSON.stringify({ _tag: "automatic" }));
  });
});
