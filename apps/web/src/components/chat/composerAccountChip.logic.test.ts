import {
  AccountKey,
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  type AccountRegistryEntry,
  type ThreadAccountMode,
  type UsageAccountReading,
  type UsageWindowForecast,
} from "@t3tools/contracts";
import { mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import { threadAccountChipData } from "@t3tools/shared/accountSwitching";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  accountChipName,
  accountMenu,
  accountModeForValue,
  accountPinUnavailableNotice,
  accountSwitchNotice,
} from "./composerAccountChip.logic";

// The mock data's Thursday: the before state is 14:30, the after state 15:15 (all UTC here).
const at = (time: string) => DateTime.makeUnsafe(`2026-12-17T${time}:00.000Z`);
const BEFORE = at("14:30");
const AFTER = at("15:15");
const DEVBOX = EnvironmentId.make("devbox-biruk");
const MAIN = AccountKey.make("claudeAgent:main");
const SPARE = AccountKey.make("claudeAgent:spare");
const MAIN_INSTANCE = ProviderInstanceId.make("claude-main");
const SPARE_INSTANCE = ProviderInstanceId.make("claude-spare");
const formatTime = (instant: DateTime.Utc) => DateTime.formatIso(instant).slice(11, 16);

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
    createdAt: at("09:00"),
    updatedAt: at("09:00"),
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

function fleet(options: { readonly spare?: boolean; readonly spareSignedIn?: boolean } = {}) {
  const withSpare = options.spare ?? true;
  return mergeAccountFleet([
    {
      environmentId: DEVBOX,
      machineScope: "any",
      accounts: [
        account(MAIN, "Main", "house", "#9a5bd8"),
        ...(withSpare ? [account(SPARE, "Spare", "leaf", "#4f7ee0")] : []),
      ],
      pools: [],
      signIns: [
        signIn(MAIN, MAIN_INSTANCE),
        ...(withSpare && options.spareSignedIn !== false ? [signIn(SPARE, SPARE_INSTANCE)] : []),
      ],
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
      windows: [
        window("session", mainSessionLeft, at("15:40")),
        window("weekly", 29, DateTime.makeUnsafe("2026-12-18T09:00:00.000Z")),
      ],
      limitedUntil: mainLimitedUntil,
      activeSessions: 9,
      lastReadingAt: BEFORE,
    },
    {
      accountKey: SPARE,
      providerInstanceIds: [SPARE_INSTANCE],
      windows: [
        window("session", 88, at("18:10")),
        window("weekly", 62, DateTime.makeUnsafe("2026-12-21T11:00:00.000Z")),
      ],
      limitedUntil: null,
      activeSessions: 0,
      lastReadingAt: BEFORE,
    },
  ] satisfies ReadonlyArray<UsageAccountReading>;
}

function chipFor(input: {
  readonly instanceId?: ProviderInstanceId;
  readonly mode?: ThreadAccountMode;
  readonly isDraft?: boolean;
  readonly readings?: ReadonlyArray<UsageAccountReading>;
  readonly fleet?: ReturnType<typeof fleet>;
  readonly automatic?: boolean;
  readonly now?: DateTime.Utc;
}) {
  const chip = threadAccountChipData({
    environmentId: DEVBOX,
    instanceId: input.instanceId ?? MAIN_INSTANCE,
    isDraft: input.isDraft ?? false,
    mode: input.mode,
    lastRunEndedAt: null,
    fleet: input.fleet ?? fleet(),
    readings: input.readings ?? readings(7),
    settings: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: input.automatic ?? true },
    now: input.now ?? BEFORE,
  });
  if (chip === null) throw new Error("expected chip data for a pooled Claude account");
  return chip;
}

const pinRows = (chip: ReturnType<typeof chipFor>, isDraft = false) =>
  accountMenu(chip, isDraft, formatTime).pins.map(({ value, label, detail, disabled }) => ({
    value,
    label,
    detail,
    disabled,
  }));

describe("accountMenu", () => {
  it("offers Automatic and a pin per pool account at 14:30, with what each pin means", () => {
    const menu = accountMenu(chipFor({}), false, formatTime);
    expect(menu.checked).toBe("automatic");
    expect(menu.automaticDescription).toBe("Moves this thread to Spare near Main's limit");
    expect(menu.returnLabel).toBeNull();
    expect(pinRows(chipFor({}))).toEqual([
      {
        value: "pin:claudeAgent:main",
        label: "Pin to Main",
        detail: "waits for 15:40 when out",
        disabled: false,
      },
      {
        value: "pin:claudeAgent:spare",
        label: "Pin to Spare",
        detail: "62% left",
        disabled: false,
      },
    ]);
  });

  it("after the move at 15:15, names the account it is on and waits for Main's reset", () => {
    const chip = chipFor({
      instanceId: SPARE_INSTANCE,
      readings: readings(0, at("15:40")),
      now: AFTER,
    });
    const menu = accountMenu(chip, false, formatTime);
    expect(menu.automaticDescription).toBe("On Spare now; stays there unless you choose");
    expect(pinRows(chip)).toEqual([
      {
        value: "pin:claudeAgent:main",
        label: "Pin to Main",
        detail: "waits for 15:40",
        disabled: false,
      },
      {
        value: "pin:claudeAgent:spare",
        label: "Pin to Spare",
        detail: "62% left",
        disabled: false,
      },
    ]);
  });

  it.each([
    {
      name: "a pin checks its own row",
      mode: { _tag: "pinned", accountKey: MAIN } as const,
      checked: "pin:claudeAgent:main",
      returnLabel: null,
    },
    {
      name: "a return gets its own checked row, so Automatic stays a way out",
      mode: { _tag: "returnAtReset", accountKey: MAIN, at: at("15:40") } as const,
      checked: "return",
      returnLabel: "Returns to Main at 15:40",
    },
  ])("$name", ({ mode, checked, returnLabel }) => {
    const menu = accountMenu(chipFor({ instanceId: SPARE_INSTANCE, mode }), false, formatTime);
    expect(menu.checked).toBe(checked);
    expect(menu.returnLabel).toBe(returnLabel);
  });

  it("says switching is off while the kill switch is off, and still offers the pins", () => {
    const chip = chipFor({ automatic: false });
    expect(accountMenu(chip, false, formatTime).automaticDescription).toBe("Switching is off");
    expect(pinRows(chip).map((row) => row.label)).toEqual(["Pin to Main", "Pin to Spare"]);
  });

  it("offers no pins in a pool of one", () => {
    const chip = chipFor({ fleet: fleet({ spare: false }) });
    const menu = accountMenu(chip, false, formatTime);
    expect(menu.pins).toEqual([]);
    expect(menu.automaticDescription).toBe("No other account in this pool");
  });

  it("disables a pin to an account not signed in on the thread's machine", () => {
    const chip = chipFor({ fleet: fleet({ spareSignedIn: false }) });
    expect(pinRows(chip)[1]).toEqual({
      value: "pin:claudeAgent:spare",
      label: "Pin to Spare",
      detail: "Not signed in on this machine",
      disabled: true,
    });
  });

  it("shows no percentages while readings are still loading", () => {
    const chip = chipFor({ readings: [] });
    expect(pinRows(chip).map((row) => row.detail)).toEqual([null, null]);
  });

  it("names the account a new thread starts on", () => {
    const chip = chipFor({ isDraft: true });
    expect(chip.accountKey).toBe(SPARE);
    expect(accountMenu(chip, true, formatTime).automaticDescription).toBe("Starts on Spare");
  });
});

describe("accountModeForValue", () => {
  it.each([
    { value: "automatic", mode: { _tag: "automatic" } },
    { value: "pin:claudeAgent:spare", mode: { _tag: "pinned", accountKey: SPARE } },
    { value: "return", mode: null },
    { value: "pin:claudeAgent:elsewhere", mode: null },
  ] as const)("$value sets $mode", ({ value, mode }) => {
    expect(accountModeForValue(chipFor({}), value)).toEqual(mode);
  });
});

describe("accountChipName", () => {
  it("names the account, and says when the thread is pinned to it", () => {
    expect(accountChipName(chipFor({}))).toBe("Account: Main");
    expect(accountChipName(chipFor({ mode: { _tag: "pinned", accountKey: MAIN } }))).toBe(
      "Account: Main, pinned",
    );
  });

  it("names both accounts while a pin to another one waits for the next turn", () => {
    expect(accountChipName(chipFor({ mode: { _tag: "pinned", accountKey: SPARE } }))).toBe(
      "Account: Main, pinned to Spare",
    );
  });
});

describe("accountSwitchNotice", () => {
  it("within 3 points of Main's move point, says where and when the thread moves", () => {
    expect(accountSwitchNotice(chipFor({}))).toEqual({
      variant: "info",
      title: "Main · 7% left",
      description: "Moves to Spare at 5% left",
      actionLabel: "Pin to Main",
      actionMode: { _tag: "pinned", accountKey: MAIN },
      dismissKey: "claudeAgent:spare:near",
    });
  });

  it("at the move point, says the next turn moves", () => {
    const notice = accountSwitchNotice(chipFor({ readings: readings(5) }));
    expect(notice?.title).toBe("Main · 5% left");
    expect(notice?.description).toBe("Next turn moves to Spare, which has 88% left");
    expect(notice?.dismissKey).toBe("claudeAgent:spare:next");
  });

  it.each([
    { name: "far from the move point", chip: () => chipFor({ readings: readings(40) }) },
    {
      name: "pinned",
      chip: () => chipFor({ mode: { _tag: "pinned", accountKey: MAIN } }),
    },
    { name: "with switching off", chip: () => chipFor({ automatic: false }) },
    { name: "in a pool of one", chip: () => chipFor({ fleet: fleet({ spare: false }) }) },
  ])("says nothing $name", ({ chip }) => {
    expect(accountSwitchNotice(chip())).toBeNull();
  });
});

describe("accountPinUnavailableNotice", () => {
  const pinnedToSpare = { _tag: "pinned", accountKey: SPARE } as const;

  it("tells a draft pinned to an account its machine cannot run, and offers Automatic", () => {
    const chip = chipFor({
      isDraft: true,
      mode: pinnedToSpare,
      fleet: fleet({ spareSignedIn: false }),
    });
    expect(accountPinUnavailableNotice(chip, true)).toEqual({
      variant: "warning",
      title: "Spare is not signed in on this machine",
      description: "A new thread cannot start pinned to it",
      actionLabel: "Use Automatic",
      actionMode: { _tag: "automatic" },
      dismissKey: "unavailable:claudeAgent:spare",
    });
  });

  it.each([
    {
      name: "a pin the machine can run",
      chip: () => chipFor({ isDraft: true, mode: pinnedToSpare }),
      isDraft: true,
    },
    {
      name: "automatic",
      chip: () => chipFor({ isDraft: true, fleet: fleet({ spareSignedIn: false }) }),
      isDraft: true,
    },
    {
      name: "a thread rather than a draft",
      chip: () => chipFor({ mode: pinnedToSpare, fleet: fleet({ spareSignedIn: false }) }),
      isDraft: false,
    },
  ])("says nothing for $name", ({ chip, isDraft }) => {
    expect(accountPinUnavailableNotice(chip(), isDraft)).toBeNull();
  });
});
