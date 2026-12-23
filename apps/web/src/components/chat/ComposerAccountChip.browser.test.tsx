import {
  AccountKey,
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  EnvironmentId,
  JARVIS_THREAD_TAG,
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

import type { DraftAccountMode } from "../../composerDraftStore";
import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { measureRestingComposerControls } from "./restingComposerControlsMeasurement";
import { resolveRuntimeModeOption, runtimeModeOptions } from "./runtimeModeConfig";

const state = vi.hoisted(() => ({
  shell: null as unknown,
  detail: null as unknown,
  fleet: null as unknown,
  accounts: { value: null, pending: true } as { value: unknown; pending: boolean },
  automatic: true,
  minute: "",
  connected: true,
  loading: [] as ReadonlyArray<string>,
  failed: [] as ReadonlyArray<string>,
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
    connected: state.connected ? [{ environmentId: "devbox-biruk" }] : [],
    fleet: state.fleet,
    load: { loading: state.loading, failed: state.failed },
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
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  const detail = Atom.make(() => state.detail).pipe(Atom.setIdleTTL(0));
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      quietThreadAtom: () => detail,
    } as never,
  };
});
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
// The keys and organization carry an email address and an organization id, which no surface may show.
const MAIN = AccountKey.make("claudeAgent:ada.lovelace@analytical.example");
const SPARE = AccountKey.make("claudeAgent:charles.babbage@analytical.example");
const ORGANIZATION_ID = "org-7f3a9c2e-analytical";
const MAIN_INSTANCE = ProviderInstanceId.make("claude-main");
const SPARE_INSTANCE = ProviderInstanceId.make("claude-spare");
const threadRef = { environmentId: DEVBOX, threadId: ThreadId.make("pool-thread") };
const MAIN_COLOR = "#9a5bd8";

function account(
  key: AccountKey,
  label: string,
  icon: AccountRegistryEntry["icon"],
  color: string,
  provider: AccountRegistryEntry["provider"] = "codex",
): AccountRegistryEntry {
  return {
    key,
    provider,
    organizationId: ORGANIZATION_ID,
    planKind: "organization",
    plan: null,
    scope: "work",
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

function fleet(
  withSpare = true,
  mainLabel = "Main",
  provider: AccountRegistryEntry["provider"] = "codex",
) {
  return mergeAccountFleet([
    {
      environmentId: DEVBOX,
      machineScope: "any",
      accounts: [
        account(MAIN, mainLabel, "house", MAIN_COLOR, provider),
        ...(withSpare ? [account(SPARE, "Spare", "leaf", "#4f7ee0", provider)] : []),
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

// 12% left at 20 points an hour lasts 36 minutes.
function runningOut(): ReadonlyArray<UsageAccountReading> {
  const [main, spare] = readings(12);
  return [
    {
      ...main!,
      windows: main!.windows.map((entry) =>
        entry.kind === "session" ? { ...entry, pointsPerHour: 20 } : entry,
      ),
    },
    spare!,
  ];
}

function setup(options: {
  readonly at?: DateTime.Utc;
  readonly instanceId?: ProviderInstanceId;
  readonly mode?: ThreadAccountMode;
  readonly tags?: ReadonlyArray<string>;
  readonly readings?: ReadonlyArray<UsageAccountReading> | null;
  readonly withSpare?: boolean;
  readonly automatic?: boolean;
  readonly mainLabel?: string;
  readonly provider?: AccountRegistryEntry["provider"];
  /** The message of each completed run in the thread's history, and how many minutes it ran. */
  readonly turns?: ReadonlyArray<readonly [text: string, minutes: number]>;
}) {
  const at = options.at ?? BEFORE;
  state.minute = DateTime.formatIso(at).slice(0, 16);
  state.shell = {
    providerInstanceId: options.instanceId ?? MAIN_INSTANCE,
    accountMode: options.mode,
    latestRun: null,
    source: { tags: options.tags ?? [] },
  };
  const turns = options.turns ?? [];
  state.detail = {
    environmentId: DEVBOX,
    projection: {
      runs: turns.map(([, minutes], index) => ({
        status: "completed",
        startedAt: local(10 + index, 0),
        completedAt: local(10 + index, minutes),
        userMessageId: `message-${index}`,
      })),
      messages: turns.map(([text], index) => ({ id: `message-${index}`, role: "user", text })),
    },
  };
  state.fleet = fleet(options.withSpare ?? true, options.mainLabel, options.provider);
  state.accounts =
    options.readings === null
      ? { value: null, pending: true }
      : { value: options.readings ?? readings(7), pending: false };
  state.automatic = options.automatic ?? true;
  state.connected = true;
  state.loading = [];
  state.failed = [];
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
function Composer({
  onModeChange,
  iconOnlyBlockCount = 0,
  threadId = threadRef.threadId,
}: {
  readonly onModeChange: (mode: ThreadAccountMode) => void;
  readonly iconOnlyBlockCount?: number;
  readonly threadId?: ThreadId;
}) {
  const [, confirm] = useReducer((count: number) => count + 1, 0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const chip = useThreadAccountChip({
    kind: "thread",
    threadRef: { environmentId: DEVBOX, threadId },
  });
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
        iconOnlyBlockCount={iconOnlyBlockCount}
        account={chip === null ? null : { chip, isDraft: false, onModeChange: changeMode }}
        modelPickerOpen={pickerOpen}
        onModelPickerOpenChange={setPickerOpen}
      />
    </>
  );
}

/** Everything a reader or a screen reader gets: visible text plus names and tooltips. */
function renderedText() {
  const names = Array.from(document.body.querySelectorAll("[aria-label], [title]")).flatMap(
    (element) => [element.getAttribute("aria-label"), element.getAttribute("title")],
  );
  return [document.body.textContent, ...names].join("\n");
}
const IDENTITY = /@|analytical|org-7f3a9c2e/i;

const chipButton = () => page.getByRole("button", { name: /^Account: / });

describe("ComposerAccountChip", () => {
  it("shows Main with its icon and colour, left of the model picker, and lists the pool", async () => {
    setup({});
    const onModeChange = vi.fn();
    await using _screen = await render(<Composer onModeChange={onModeChange} />);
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
    await expect.element(items.nth(2)).toHaveTextContent("Pin to Spare62% left this week");
    expect(items.elements()).toHaveLength(3);
    await expect.element(page.getByRole("menuitem", { name: "Pool status" })).toBeVisible();
    await expect.element(page.getByText("Main · 7% left", { exact: true })).toBeVisible();
    expect(renderedText()).not.toMatch(IDENTITY);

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

  it("at 15:15, on Spare after the move, says the pool can still move it and when Main is back", async () => {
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
      .toHaveTextContent("Pin to Spare62% left this week");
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

describe("while the machine's connection is down", () => {
  const dropConnection = () => {
    state.connected = false;
    state.fleet = mergeAccountFleet([]);
    state.accounts = { value: [], pending: false };
  };

  it("keeps the last mode the server confirmed, then shows the settled one after re-sync", async () => {
    setup({ mode: { _tag: "pinned", accountKey: MAIN } });
    await using screen = await render(<Composer onModeChange={() => {}} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main, pinned", exact: true }))
      .toBeVisible();

    dropConnection();
    await screen.rerender(<Composer onModeChange={() => {}} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main, pinned", exact: true }))
      .toBeVisible();
    await expect.element(page.getByText(/% left/).first()).not.toBeInTheDocument();

    state.connected = true;
    state.loading = ["devbox-biruk"];
    await screen.rerender(<Composer onModeChange={() => {}} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main, pinned", exact: true }))
      .toBeVisible();

    state.loading = [];
    state.fleet = fleet();
    state.accounts = { value: readings(40), pending: false };
    state.shell = { ...(state.shell as object), accountMode: { _tag: "automatic" } };
    await screen.rerender(<Composer onModeChange={() => {}} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main", exact: true }))
      .toBeVisible();
  });

  it("follows the mode the thread reports while the connection is down", async () => {
    setup({ mode: { _tag: "pinned", accountKey: MAIN } });
    await using screen = await render(<Composer onModeChange={() => {}} />);
    dropConnection();
    state.shell = { ...(state.shell as object), accountMode: { _tag: "automatic" } };
    await screen.rerender(<Composer onModeChange={() => {}} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main", exact: true }))
      .toBeVisible();
  });

  it("keeps the chip when the composer mounts again while the connection is down", async () => {
    const threadId = ThreadId.make("remounted-thread");
    setup({ mode: { _tag: "pinned", accountKey: MAIN } });
    const first = await render(<Composer onModeChange={() => {}} threadId={threadId} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main, pinned", exact: true }))
      .toBeVisible();
    dropConnection();
    await first.rerender(<Composer onModeChange={() => {}} threadId={threadId} />);
    await first[Symbol.asyncDispose]();

    await using _second = await render(<Composer onModeChange={() => {}} threadId={threadId} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main, pinned", exact: true }))
      .toBeVisible();
  });

  it("shows another thread of a seen instance with its own mode while down, and none for an unseen instance", async () => {
    const seen = ThreadId.make("seen-thread");
    const sibling = ThreadId.make("sibling-thread");
    const stranger = ThreadId.make("stranger-thread");
    setup({ mode: { _tag: "pinned", accountKey: MAIN } });
    const first = await render(<Composer onModeChange={() => {}} threadId={seen} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main, pinned", exact: true }))
      .toBeVisible();
    dropConnection();
    await first.rerender(<Composer onModeChange={() => {}} threadId={seen} />);
    await first[Symbol.asyncDispose]();

    const shell = state.shell as { accountMode: ThreadAccountMode | undefined };
    state.shell = { ...shell, accountMode: { _tag: "pinned", accountKey: SPARE } };
    {
      await using _sibling = await render(<Composer onModeChange={() => {}} threadId={sibling} />);
      await expect
        .element(page.getByRole("button", { name: "Account: Main, pinned to Spare", exact: true }))
        .toBeVisible();
    }

    state.shell = {
      ...shell,
      providerInstanceId: ProviderInstanceId.make("claude-never-rendered"),
    };
    {
      await using _stranger = await render(
        <Composer onModeChange={() => {}} threadId={stranger} />,
      );
      await expect.element(chipButton()).not.toBeInTheDocument();
    }

    state.shell = shell;
    await using _back = await render(<Composer onModeChange={() => {}} threadId={seen} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main, pinned", exact: true }))
      .toBeVisible();
  });

  it("drops the kept chip once the machine re-syncs and shows the settled mode", async () => {
    const threadId = ThreadId.make("resynced-thread");
    setup({ mode: { _tag: "pinned", accountKey: MAIN } });
    const first = await render(<Composer onModeChange={() => {}} threadId={threadId} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main, pinned", exact: true }))
      .toBeVisible();
    dropConnection();
    await first.rerender(<Composer onModeChange={() => {}} threadId={threadId} />);
    await first[Symbol.asyncDispose]();

    await using screen = await render(<Composer onModeChange={() => {}} threadId={threadId} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main, pinned", exact: true }))
      .toBeVisible();
    state.connected = true;
    state.fleet = mergeAccountFleet([]);
    state.accounts = { value: [], pending: false };
    await screen.rerender(<Composer onModeChange={() => {}} threadId={threadId} />);
    await expect.element(chipButton()).not.toBeInTheDocument();

    state.fleet = fleet();
    state.accounts = { value: readings(40), pending: false };
    state.shell = { ...(state.shell as object), accountMode: { _tag: "automatic" } };
    await screen.rerender(<Composer onModeChange={() => {}} threadId={threadId} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main", exact: true }))
      .toBeVisible();
  });

  it("shows no chip when the thread's account is gone from a machine that is connected", async () => {
    setup({});
    await using screen = await render(<Composer onModeChange={() => {}} />);
    await expect.element(chipButton()).toBeVisible();
    state.fleet = mergeAccountFleet([]);
    await screen.rerender(<Composer onModeChange={() => {}} />);
    await expect.element(chipButton()).not.toBeInTheDocument();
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
      .element(
        page.getByText("Next turn moves to Spare, which has 62% left this week", { exact: true }),
      )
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

  it("says Main would run out when the thread's turns outlast what is left of it", async () => {
    // Counting the compaction would halve the typical turn, and Main would last through that.
    setup({
      readings: runningOut(),
      turns: [
        ["Fix the build.", 40],
        ["/compact", 1],
      ],
    });
    await using _screen = await render(<Composer onModeChange={() => {}} />);
    await expect
      .element(page.getByText("Main would run out during the next turn", { exact: true }))
      .toBeVisible();
    await expect.element(page.getByText("Next turn moves to Spare", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Pin to Main", exact: true }))
      .toBeVisible();
  });

  it("shows no early move for a thread with no turn history", async () => {
    setup({ readings: runningOut() });
    await using _screen = await render(<Composer onModeChange={() => {}} />);
    await expect
      .element(page.getByRole("button", { name: "Account: Main", exact: true }))
      .toBeVisible();
    await expect.element(page.getByText(/% left/).first()).not.toBeInTheDocument();
    await expect.element(page.getByText(/would run out/)).not.toBeInTheDocument();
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
      .toHaveTextContent("Pin to Spare62% left this week");
    await expect.element(page.getByText("Main · 7% left", { exact: true })).toBeVisible();
  });

  it("shows no chip and no banner on a Jarvis thread, whose composer has no chip to unpin from", async () => {
    setup({ tags: [JARVIS_THREAD_TAG] });
    await using _screen = await render(<Composer onModeChange={() => {}} />);
    await expect.element(page.getByRole("button", { name: model, exact: true })).toBeVisible();
    await expect.element(chipButton()).not.toBeInTheDocument();
    await expect.element(page.getByText(/% left/).first()).not.toBeInTheDocument();
  });

  it("measures a long label at the width the chip renders, which caps it", async () => {
    setup({ mainLabel: "Analytical Engine Research Group" });
    await using _screen = await render(<Composer onModeChange={() => {}} />);
    const block = document.querySelector<HTMLElement>("[data-resting-block]")!;
    const label = block.querySelector<HTMLElement>("[data-composer-control-label]")!;
    expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
    const measured = measureRestingComposerControls(block.parentElement!);
    expect(measured?.blockWidths[0]).toBeCloseTo(block.getBoundingClientRect().width, 0);
  });

  it("measures a long label no wider collapsed to its icon than expanded", async () => {
    setup({ mainLabel: "Analytical Engine Research Group" });
    const naturalWidth = async (iconOnlyBlockCount: number) => {
      await using _screen = await render(
        <Composer onModeChange={() => {}} iconOnlyBlockCount={iconOnlyBlockCount} />,
      );
      const block = document.querySelector<HTMLElement>("[data-resting-block]")!;
      expect(block.dataset.composerBlockIconOnly).toBe(iconOnlyBlockCount > 0 ? "true" : "false");
      return measureRestingComposerControls(block.parentElement!)!.blockWidths[0]!;
    };
    const expanded = await naturalWidth(0);
    const collapsed = await naturalWidth(10);
    expect(collapsed).toBeLessThanOrEqual(expanded + 0.5);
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

describe("a Claude account", () => {
  it("offers the pins and says Automatic does not move the thread", async () => {
    setup({ provider: "claudeAgent", readings: readings(3) });
    const onModeChange = vi.fn();
    await using _screen = await render(<Composer onModeChange={onModeChange} />);
    await expect.element(page.getByText(/% left/).first()).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Account: Main", exact: true }));
    const items = page.getByRole("menuitemradio");
    await expect
      .element(items.nth(0))
      .toMatchTextContent("Automatic switching is not available for Claude accounts yet");
    await expect.element(items.nth(0)).toHaveAttribute("aria-checked", "true");
    expect(items.elements()).toHaveLength(3);
    await expect.element(page.getByRole("menuitem", { name: "Pool status" })).toBeVisible();

    await userEvent.click(page.getByRole("menuitemradio", { name: /^Pin to Spare/ }));
    expect(onModeChange).toHaveBeenCalledExactlyOnceWith({ _tag: "pinned", accountKey: SPARE });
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

  function DraftComposer({
    instanceId = MAIN_INSTANCE,
    pin = pinnedToSpare,
  }: {
    readonly instanceId?: ProviderInstanceId;
    readonly pin?: DraftAccountMode | null;
  }) {
    const storedMode = pin ?? undefined;
    const [mode, setMode] = useState<ThreadAccountMode | undefined>(storedMode);
    const chip = useThreadAccountChip({
      kind: "draft",
      environmentId: DEVBOX,
      instanceId,
      accountMode: storedMode,
    });
    const launch = useDraftLaunchAccountMode(chip, DEVBOX, storedMode);
    const banner = accountSwitchBannerItem({
      chip,
      isDraft: true,
      unverifiedPin: launch.unverifiedPin,
      dismissedKey: null,
      onPin: setMode,
      onDismiss: () => {},
    });
    return (
      <>
        <ComposerBannerStack items={banner === null ? [] : [banner]} />
        <output data-testid="launch">{JSON.stringify(launch.mode ?? null)}</output>
        <output data-testid="unverified">{JSON.stringify(launch.unverifiedPin ?? null)}</output>
        <output data-testid="chosen">{JSON.stringify(mode ?? null)}</output>
      </>
    );
  }
  const launched = () => page.getByTestId("launch");

  it("does not show a kept chip of another pin while the machine is down", async () => {
    function DraftChipLabel({ pin }: { readonly pin: DraftAccountMode }) {
      const chip = useThreadAccountChip({
        kind: "draft",
        environmentId: DEVBOX,
        instanceId: MAIN_INSTANCE,
        accountMode: pin,
      });
      return <output data-testid="chip-label">{chip?.label ?? "none"}</output>;
    }
    setup({});
    const first = await render(<DraftChipLabel pin={pinnedToSpare} />);
    await expect.element(page.getByTestId("chip-label")).toHaveTextContent("Spare");
    state.connected = false;
    state.fleet = mergeAccountFleet([]);
    state.accounts = { value: [], pending: false };
    await first.rerender(<DraftChipLabel pin={pinnedToSpare} />);
    await first[Symbol.asyncDispose]();

    await using _second = await render(
      <DraftChipLabel pin={{ _tag: "pinned", accountKey: MAIN }} />,
    );
    await expect.element(page.getByTestId("chip-label")).toHaveTextContent("none");
  });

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

  it("drops the stored pin for an unbound instance while only another machine is loading", async () => {
    setup({});
    state.loading = ["workstation"];
    await using _screen = await render(
      <DraftComposer instanceId={ProviderInstanceId.make("grok")} />,
    );
    await expect.element(launched()).toHaveTextContent("null");
  });

  it("sends the stored pin when this machine's accounts could not be read, and says so", async () => {
    setup({});
    state.fleet = mergeAccountFleet([]);
    state.failed = ["devbox-biruk"];
    await using _screen = await render(<DraftComposer />);
    await expect.element(launched()).toHaveTextContent(JSON.stringify(pinnedToSpare));
    await expect
      .element(page.getByText("This machine's accounts could not be read", { exact: true }))
      .toBeVisible();
    await expect
      .element(
        page.getByText("A new thread still starts on the account you pinned", { exact: true }),
      )
      .toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Use Automatic", exact: true }));
    await expect
      .element(page.getByTestId("chosen"))
      .toHaveTextContent(JSON.stringify({ _tag: "automatic" }));
  });

  it("still says the pin goes unchecked when the accounts could be read, then could not", async () => {
    setup({});
    await using screen = await render(<DraftComposer />);
    await expect.element(launched()).toHaveTextContent(JSON.stringify(pinnedToSpare));
    await expect.element(page.getByTestId("unverified")).toHaveTextContent("null");

    state.fleet = mergeAccountFleet([]);
    state.failed = ["devbox-biruk"];
    await screen.rerender(<DraftComposer />);
    await expect.element(launched()).toHaveTextContent(JSON.stringify(pinnedToSpare));
    await expect
      .element(page.getByTestId("unverified"))
      .toHaveTextContent(JSON.stringify(pinnedToSpare));
  });

  it("sends nothing for a draft with no stored pin when the accounts could not be read", async () => {
    setup({});
    state.fleet = mergeAccountFleet([]);
    state.failed = ["devbox-biruk"];
    await using _screen = await render(<DraftComposer pin={null} />);
    await expect.element(launched()).toHaveTextContent("null");
    await expect.element(page.getByText(/could not be read/)).not.toBeInTheDocument();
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
