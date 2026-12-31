import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountSwitchRecord,
  type ThreadAccountMode,
} from "@t3tools/contracts/accountSwitching";
import {
  AccountKey,
  AccountPoolKey,
  type AccountPool,
  type AccountRegistryEntry,
} from "@t3tools/contracts/accounts";
import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type TimestampFormat, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  shell: null as unknown,
  shellReads: [] as Array<unknown>,
  listeners: new Set<() => void>(),
  fleet: null as unknown,
  minute: "",
  commands: [] as Array<{ command: unknown; value: unknown }>,
  operate: true,
  onCommand: null as ((value: unknown) => void) | null,
}));

vi.mock(import("../../state/usageInsights"), async (original) => ({
  ...(await original()),
  useUsageAccounts: (() => ({ value: [], pending: false })) as never,
  refreshUsageRead: (() => {}) as never,
}));
vi.mock(import("../../state/accounts"), async (original) => ({
  ...(await original()),
  useAccountFleet: (() => ({
    connected: [{ environmentId: "devbox-biruk" }],
    fleet: state.fleet,
    load: { loading: [], failed: [] },
  })) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentsWithScope: (() => new Set(["devbox-biruk"])) as never,
  useEnvironmentScope: (() => state.operate) as never,
  readEnvironmentScope: (() => state.operate) as never,
}));
vi.mock(import("../../state/entities"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    state.listeners.add(listener);
    return () => void state.listeners.delete(listener);
  };
  return {
    ...(await original()),
    useQuietThreadShell: ((threadRef: unknown) => {
      if (threadRef !== null) state.shellReads.push(threadRef);
      return useSyncExternalStore(subscribe, () => state.shell);
    }) as never,
  };
});
vi.mock(import("../../hooks/useNowMinute"), () => ({ useNowMinute: () => state.minute }));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const settings = Atom.make(() => ({ accountSwitching: DEFAULT_ACCOUNT_SWITCHING_SETTINGS })).pipe(
    Atom.setIdleTTL(0),
  );
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, settingsValueAtom: () => settings } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => async (value: unknown) => {
    state.commands.push({ command, value });
    state.onCommand?.(value);
  }) as never,
}));

import { toastManager, anchoredToastManager } from "../ui/toast";
import { threadEnvironment } from "../../state/threads";
import { useThreadAccountChip } from "../../state/accountSwitching";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { ComposerAccountChip } from "./ComposerAccountChip";
import { V2EventTimelineRow } from "./TimelineV2EventRow";
import { TimelineRowCtx, type TimelineRowSharedState } from "./timelineRowContext";

// Local wall-clock times, so the formatted times read as in the mock data.
const local = (hour: number, minute: number) =>
  DateTime.makeUnsafe(new Date(2026, 11, 17, hour, minute));
const RESET = local(15, 40);
const DEVBOX = EnvironmentId.make("devbox-biruk");
// The keys carry an email address and the work pool an organization id, which no surface may show.
const MAIN = AccountKey.make("codex:ada.lovelace@analytical.example");
const SPARE = AccountKey.make("codex:charles.babbage@analytical.example");
const MAIN_INSTANCE = ProviderInstanceId.make("codex-main");
const SPARE_INSTANCE = ProviderInstanceId.make("codex-spare");
const THREAD = ThreadId.make("add-switching-rules");
const SOURCE_THREAD = ThreadId.make("source-before-the-fork");
const PERSONAL_POOL = AccountPoolKey.make("codex:personal");
const WORK_POOL = AccountPoolKey.make("codex:org:org-analytical-engines");
const POOL_NAME = "Analytical Engines Ltd";

function account(
  key: AccountKey,
  label: string | null,
  work: boolean,
  createdAt = local(9, 0),
): AccountRegistryEntry {
  return {
    key,
    provider: "codex",
    organizationId: work ? "org-analytical-engines" : null,
    planKind: work ? "organization" : "individual",
    plan: null,
    scope: work ? "work" : "personal",
    label,
    icon: key === MAIN ? "house" : "leaf",
    color: key === MAIN ? "#9a5bd8" : "#4f7ee0",
    poolOverride: null,
    createdAt,
    updatedAt: createdAt,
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
    checkedAt: local(9, 0),
  };
}

function setShell(shell: unknown) {
  state.shell = shell;
  for (const listener of state.listeners) listener();
}

function setup(
  options: {
    readonly mainRegistered?: boolean;
    readonly mode?: ThreadAccountMode;
    readonly work?: boolean;
  } = {},
) {
  const mainRegistered = options.mainRegistered ?? true;
  const work = options.work ?? false;
  state.minute = DateTime.formatIso(local(15, 15)).slice(0, 16);
  state.shell = {
    providerInstanceId: SPARE_INSTANCE,
    accountMode: options.mode,
    latestRun: null,
    source: { tags: [] },
  };
  const pools: Array<AccountPool> = work
    ? [
        {
          key: WORK_POOL,
          provider: "codex",
          scope: "work",
          organizationId: "org-analytical-engines",
          name: POOL_NAME as AccountPool["name"],
          nameUpdatedAt: local(9, 0),
          accountKeys: [MAIN, SPARE],
        },
      ]
    : [];
  state.fleet = mergeAccountFleet([
    {
      environmentId: DEVBOX,
      machineScope: "any",
      accounts: [
        ...(mainRegistered ? [account(MAIN, work ? null : "Main", work)] : []),
        account(SPARE, work ? null : "Spare", work, local(9, 5)),
      ],
      pools,
      signIns: [
        ...(mainRegistered ? [signIn(MAIN, MAIN_INSTANCE)] : []),
        signIn(SPARE, SPARE_INSTANCE),
      ],
    },
  ]);
  state.commands = [];
  state.shellReads = [];
  state.operate = true;
  state.onCommand = (value) => {
    const { input } = value as { input: { accountMode: ThreadAccountMode } };
    setShell({ ...(state.shell as object), accountMode: input.accountMode });
  };
}

function useClockFormat(format: TimestampFormat) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: format });
  onTestFinished(() => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS));
}

// The mock's 14:45 switch: moved as is at 5% left, 96k written once the first turn ended.
const RECORD: AccountSwitchRecord = {
  switchId: "switch-1445",
  threadId: THREAD,
  environmentId: DEVBOX,
  runId: RunId.make("run-on-spare"),
  threadTitle: "Add switching rules to settings",
  provider: "codex",
  poolKey: PERSONAL_POOL,
  fromAccountKey: MAIN,
  toAccountKey: SPARE,
  fromInstanceId: MAIN_INSTANCE,
  toInstanceId: SPARE_INSTANCE,
  at: local(14, 45),
  reason: "fiveHourLow",
  trigger: { windowKind: "session", leftPercent: 5, resetsAt: RESET },
  method: "nativeResume",
  contextTokens: 84_000,
  compactedFromTokens: null,
  savedMinutes: 55,
  firstTurnCacheWriteTokens: 96_000,
  settledAt: local(14, 52),
};

type SwitchItem = Extract<OrchestrationV2TurnItem, { type: "account_switch" }>;

function switchItem(
  overrides: Partial<AccountSwitchRecord> = {},
  threadId: ThreadId = THREAD,
): SwitchItem {
  return {
    id: TurnItemId.make("switch-item"),
    threadId,
    runId: RECORD.runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: RECORD.at,
    completedAt: RECORD.at,
    updatedAt: RECORD.at,
    type: "account_switch",
    switch: { ...RECORD, threadId, ...overrides },
  };
}

const rowContext: Pick<
  TimelineRowSharedState,
  "activeThreadEnvironmentId" | "retryableWorkspacePreparationRunIds"
> = {
  activeThreadEnvironmentId: DEVBOX,
  retryableWorkspacePreparationRunIds: new Set<RunId>(),
};

/** The divider as the timeline draws it: through the event row, with the row's visibility. */
function timelineRow(
  item: SwitchItem,
  visibility: OrchestrationV2ProjectedTurnItem["visibility"] = "local",
) {
  return (
    <TimelineRowCtx.Provider value={rowContext as TimelineRowSharedState}>
      <V2EventTimelineRow
        row={{
          kind: "event",
          id: item.id,
          createdAt: DateTime.formatIso(RECORD.at),
          projectedItem: {
            position: 0,
            visibility,
            sourceThreadId: item.threadId,
            sourceItemId: item.id,
            item,
          },
        }}
      />
    </TimelineRowCtx.Provider>
  );
}

/** The composer's account chip on the viewed thread, which sends its choices as the app does. */
function ThreadAccountChip() {
  const chip = useThreadAccountChip({ kind: "thread", threadRef: scopeThreadRef(DEVBOX, THREAD) });
  const setAccountMode = useOrchestrationCommand(
    threadEnvironment.setAccountMode,
    "account mode update",
  );
  if (chip === null) return null;
  return (
    <ComposerAccountChip
      account={{
        chip,
        isDraft: false,
        onModeChange: (accountMode) =>
          void setAccountMode({ environmentId: DEVBOX, input: { threadId: THREAD, accountMode } }),
      }}
    />
  );
}

const pillNamed = (name: string | RegExp) => page.getByRole("button", { name });
const AT_24H = String.raw`14:45`;
const pill = () =>
  pillNamed(new RegExp(`^Moved from Main to Spare at ${AT_24H}\\. Why this thread moved$`));
const popover = () => page.getByRole("dialog");
const rowValue = (key: string) =>
  document.querySelector(`[data-account-switch-row="${key}"] dd`)?.textContent ?? null;
const rowLabels = () =>
  Array.from(document.querySelectorAll("[data-account-switch-row] dt")).map(
    (term) => term.textContent,
  );

function renderedText() {
  const names = Array.from(document.body.querySelectorAll("[aria-label], [title]")).flatMap(
    (element) => [element.getAttribute("aria-label"), element.getAttribute("title")],
  );
  return [document.body.textContent, ...names].join("\n");
}
const IDENTITY = /@|analytical|ada\.lovelace|charles\.babbage|org-|Engines/i;

describe("AccountSwitchDivider", () => {
  it("shows the move with its reason, and opens why, context, cost, saving and next by click", async () => {
    setup();
    useClockFormat("24-hour");
    await using _screen = await render(timelineRow(switchItem()));
    await expect.element(pill()).toBeVisible();
    expect(pill().element().textContent).toBe("Moved from Main to Spare·\u00a0Main had 5% left");

    await userEvent.click(pill());
    await expect.element(popover()).toBeVisible();
    await expect
      .element(popover().getByText(new RegExp(`^Moved from Main to Spare at ${AT_24H}$`)))
      .toBeVisible();
    expect(rowLabels()).toEqual(["Why", "Context", "First turn", "Saved", "Next"]);
    expect(rowValue("why")).toBe("Main's 5-hour window had 5% left. It resets at 15:40.");
    expect(rowValue("context")).toBe("Moved as is, 84k tokens.");
    expect(rowValue("firstTurn")).toBe("96k written to Spare's cache");
    expect(rowValue("saved")).toBe("55 min of waiting for Main");
    expect(rowValue("next")).toBe("Stays on Spare unless you choose.");
    expect(renderedText()).not.toMatch(IDENTITY);
  });

  it("shows the move's times in the clock the user chose", async () => {
    setup();
    useClockFormat("12-hour");
    await using _screen = await render(timelineRow(switchItem()));
    const name = /^Moved from Main to Spare at 2:45\sPM\. Why this thread moved$/;
    await expect.element(pillNamed(name)).toBeVisible();
    await userEvent.click(pillNamed(name));
    await expect.element(popover()).toBeVisible();
    expect(rowValue("why")).toMatch(/^Main's 5-hour window had 5% left\. It resets at 3:40\sPM\.$/);
    await expect
      .element(popover().getByRole("button", { name: /^Return to Main at 3:40\sPM$/ }))
      .toBeVisible();
  });

  it("opens from the keyboard and closes on Escape", async () => {
    setup();
    useClockFormat("24-hour");
    await using _screen = await render(timelineRow(switchItem()));
    (pill().element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(popover()).toBeVisible();
    expect(rowLabels()).toEqual(["Why", "Context", "First turn", "Saved", "Next"]);
    await userEvent.keyboard("{Escape}");
    await expect.element(popover()).not.toBeInTheDocument();
  });

  it("raises no toast when a move arrives or its popover opens", async () => {
    setup();
    useClockFormat("24-hour");
    using stacked = vi.spyOn(toastManager, "add");
    using anchored = vi.spyOn(anchoredToastManager, "add");
    await using screen = await render(null);
    await screen.rerender(timelineRow(switchItem()));
    await expect.element(pill()).toBeVisible();
    await userEvent.click(pill());
    await expect.element(popover()).toBeVisible();
    expect(stacked).not.toHaveBeenCalled();
    expect(anchored).not.toHaveBeenCalled();
  });

  it("Return to Main at 15:40 sets the thread to return at that reset", async () => {
    setup();
    useClockFormat("24-hour");
    await using _screen = await render(timelineRow(switchItem()));
    await userEvent.click(pill());
    await userEvent.click(popover().getByRole("button", { name: "Return to Main at 15:40" }));
    expect(state.commands).toHaveLength(1);
    const [sent] = state.commands as Array<{
      command: unknown;
      value: {
        environmentId: EnvironmentId;
        input: { threadId: ThreadId; accountMode: ThreadAccountMode };
      };
    }>;
    expect(sent?.command).toBe(threadEnvironment.setAccountMode);
    expect(sent?.value.environmentId).toBe(DEVBOX);
    expect(sent?.value.input.threadId).toBe(THREAD);
    const mode = sent?.value.input.accountMode;
    expect(mode?._tag).toBe("returnAtReset");
    if (mode?._tag !== "returnAtReset") return;
    expect(mode.accountKey).toBe(MAIN);
    expect(DateTime.toEpochMillis(mode.at)).toBe(DateTime.toEpochMillis(RESET));
  });

  it("saves the return, shows it on the account chip, and Automatic clears it", async () => {
    setup();
    useClockFormat("24-hour");
    await using _screen = await render(
      <>
        {timelineRow(switchItem())}
        <ThreadAccountChip />
      </>,
    );
    const chip = page.getByRole("button", { name: "Account: Spare", exact: true });
    await userEvent.click(chip);
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Automatic/ }))
      .toHaveAttribute("aria-checked", "true");
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Returns to/ }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Automatic/ }))
      .not.toBeInTheDocument();

    await userEvent.click(pill());
    await userEvent.click(popover().getByRole("button", { name: "Return to Main at 15:40" }));

    await userEvent.click(chip);
    const back = page.getByRole("menuitemradio", { name: /^Returns to Main at/ });
    await expect.element(back).toHaveAttribute("aria-checked", "true");
    await expect.element(back).toMatchTextContent("15:40");
    await userEvent.click(page.getByRole("menuitemradio", { name: /^Automatic/ }));
    expect(state.commands).toHaveLength(2);
    expect((state.shell as { accountMode: ThreadAccountMode }).accountMode._tag).toBe("automatic");

    await expect
      .element(page.getByRole("menuitemradio", { name: /^Returns to/ }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Automatic/ }))
      .toHaveAttribute("aria-checked", "true");
  });

  it("offers no action on a connection that cannot operate threads", async () => {
    setup();
    useClockFormat("24-hour");
    state.operate = false;
    await using _screen = await render(timelineRow(switchItem()));
    await userEvent.click(pill());
    await expect.element(popover()).toBeVisible();
    await expect.element(popover().getByRole("button")).not.toBeInTheDocument();
    expect(state.commands).toEqual([]);
  });

  it("Pin to Spare pins the thread to Spare", async () => {
    setup();
    useClockFormat("24-hour");
    await using _screen = await render(timelineRow(switchItem()));
    await userEvent.click(pill());
    await userEvent.click(popover().getByRole("button", { name: "Pin to Spare" }));
    expect(state.commands).toEqual([
      {
        command: threadEnvironment.setAccountMode,
        value: {
          environmentId: DEVBOX,
          input: { threadId: THREAD, accountMode: { _tag: "pinned", accountKey: SPARE } },
        },
      },
    ]);
  });

  it("offers neither action on a thread already pinned to Spare", async () => {
    setup({ mode: { _tag: "pinned", accountKey: SPARE } });
    useClockFormat("24-hour");
    await using _screen = await render(timelineRow(switchItem()));
    await userEvent.click(pill());
    await expect.element(popover()).toBeVisible();
    expect(rowValue("next")).toBe("Stays on Spare while pinned.");
    await expect.element(popover().getByRole("button")).not.toBeInTheDocument();
  });

  it("shows both sizes of a switch compacted first", async () => {
    setup();
    useClockFormat("24-hour");
    await using _screen = await render(
      timelineRow(switchItem({ contextTokens: 41_000, compactedFromTokens: 231_000 })),
    );
    await userEvent.click(pill());
    await expect.element(popover()).toBeVisible();
    expect(rowValue("context")).toBe("Compacted first, 231k → 41k.");
  });

  it("says a summary handoff moved the thread as a summary", async () => {
    setup();
    useClockFormat("24-hour");
    await using _screen = await render(timelineRow(switchItem({ method: "summaryHandoff" })));
    await userEvent.click(pill());
    await expect.element(popover()).toBeVisible();
    expect(rowValue("context")).toBe(
      "Moved as a summary, 84k tokens, because a native resume was not possible.",
    );
  });

  it("shows the first-turn cost as not known yet, then the cost once the turn ends", async () => {
    setup();
    useClockFormat("24-hour");
    await using screen = await render(
      timelineRow(switchItem({ firstTurnCacheWriteTokens: null, settledAt: null })),
    );
    await userEvent.click(pill());
    await expect.element(popover()).toBeVisible();
    expect(rowValue("firstTurn")).toBe("Not known yet");
    await screen.rerender(timelineRow(switchItem()));
    await expect.element(popover()).toBeVisible();
    expect(rowValue("firstTurn")).toBe("96k written to Spare's cache");
  });

  it("labels an account no longer registered with the translated default, never its address", async () => {
    setup({ mainRegistered: false });
    useClockFormat("24-hour");
    await using _screen = await render(timelineRow(switchItem()));
    const name = new RegExp(`^Moved from Personal to Spare at ${AT_24H}\\. Why this thread moved$`);
    await expect.element(pillNamed(name)).toBeVisible();
    await userEvent.click(pillNamed(name));
    await expect.element(popover()).toBeVisible();
    expect(rowValue("saved")).toBe("55 min of waiting for Personal");
    expect(renderedText()).not.toMatch(IDENTITY);
  });

  it("does not offer a return to an account that is no longer registered", async () => {
    setup({ mainRegistered: false });
    useClockFormat("24-hour");
    await using _screen = await render(timelineRow(switchItem()));
    await userEvent.click(pillNamed(/^Moved from Personal to Spare/));
    await expect.element(popover()).toBeVisible();
    await expect.element(popover().getByRole("button", { name: "Pin to Spare" })).toBeVisible();
    await expect
      .element(popover().getByRole("button", { name: /^Return to/ }))
      .not.toBeInTheDocument();
  });

  it("offers no return once the reset has passed", async () => {
    setup();
    useClockFormat("24-hour");
    state.minute = DateTime.formatIso(local(16, 15)).slice(0, 16);
    await using _screen = await render(timelineRow(switchItem()));
    await userEvent.click(pill());
    await expect.element(popover().getByRole("button", { name: "Pin to Spare" })).toBeVisible();
    await expect
      .element(popover().getByRole("button", { name: /^Return to/ }))
      .not.toBeInTheDocument();
  });

  it("shows the default label and times in the language the app is set to", async () => {
    setup({ mainRegistered: false });
    useClockFormat("24-hour");
    await using _screen = await render(timelineRow(switchItem()), { locale: "de" });
    const name = "Um 14:45 von Persönlich zu Spare gewechselt. Warum dieser Thread gewechselt hat";
    await expect.element(pillNamed(name)).toBeVisible();
    await userEvent.click(pillNamed(name));
    await expect.element(popover()).toBeVisible();
    expect(renderedText()).not.toMatch(/Personal\b|Moved from|Why/);
    expect(renderedText()).not.toMatch(IDENTITY);
  });

  it("names neither the organization nor its pool for a work account", async () => {
    setup({ work: true });
    useClockFormat("24-hour");
    await using _screen = await render(
      timelineRow(switchItem({ poolKey: WORK_POOL, fromAccountKey: MAIN, toAccountKey: SPARE })),
    );
    const name = new RegExp(`^Moved from Work to Work 2 at ${AT_24H}\\. Why this thread moved$`);
    await expect.element(pillNamed(name)).toBeVisible();
    await userEvent.click(pillNamed(name));
    await expect.element(popover()).toBeVisible();
    expect(rowValue("saved")).toBe("55 min of waiting for Work");
    expect(renderedText()).not.toMatch(IDENTITY);
  });

  describe("on a fork, where the row was inherited from the thread it forked", () => {
    it.each(["inherited", "synthetic"] as const)(
      "shows the recorded facts only, with no action or live thread state, when %s",
      async (visibility) => {
        setup();
        useClockFormat("24-hour");
        await using _screen = await render(
          <>
            {timelineRow(switchItem({}, SOURCE_THREAD), visibility)}
            <ThreadAccountChip />
          </>,
        );
        await userEvent.click(pill());
        await expect.element(popover()).toBeVisible();
        expect(rowLabels()).toEqual(["Why", "Context", "First turn", "Saved"]);
        expect(rowValue("why")).toBe("Main's 5-hour window had 5% left. It resets at 15:40.");
        await expect.element(popover().getByRole("button")).not.toBeInTheDocument();
        expect(state.commands).toEqual([]);
        expect(state.shellReads).not.toContainEqual(scopeThreadRef(DEVBOX, SOURCE_THREAD));
        expect(renderedText()).not.toMatch(IDENTITY);
      },
    );
  });
});
