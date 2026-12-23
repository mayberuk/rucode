import {
  AccountKey,
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  type AccountRegistryEntry,
  type ThreadAccountMode,
  type UsageAccountReading,
  type UsageWindowForecast,
} from "@t3tools/contracts";
import { mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  accountChipName,
  accountChipView,
  accountMenu,
  accountModeForValue,
  accountPinUnavailableNotice,
  accountPinUnverifiedNotice,
  accountSwitchNotice,
  typicalTurnMinutes,
} from "./composerAccountChip.logic";

// The mock data's Thursday: the before state is 14:30, the after state 15:15 (all UTC here).
const at = (time: string) => DateTime.makeUnsafe(`2026-12-17T${time}:00.000Z`);
const BEFORE = at("14:30");
const AFTER = at("15:15");
const DEVBOX = EnvironmentId.make("devbox-biruk");
const MAIN = AccountKey.make("codex:main");
const SPARE = AccountKey.make("codex:spare");
const MAIN_INSTANCE = ProviderInstanceId.make("codex-main");
const SPARE_INSTANCE = ProviderInstanceId.make("codex-spare");
const RESERVE = AccountKey.make("codex:reserve");
const RESERVE_INSTANCE = ProviderInstanceId.make("codex-reserve");
const formatTime = (instant: DateTime.Utc) => DateTime.formatIso(instant).slice(11, 16);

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

function fleet(
  options: {
    readonly spare?: boolean;
    readonly spareSignedIn?: boolean;
    readonly reserve?: boolean;
    readonly provider?: AccountRegistryEntry["provider"];
  } = {},
) {
  const withSpare = options.spare ?? true;
  const { provider } = options;
  return mergeAccountFleet([
    {
      environmentId: DEVBOX,
      machineScope: "any",
      accounts: [
        account(MAIN, "Main", "house", "#9a5bd8", provider),
        ...(withSpare ? [account(SPARE, "Spare", "leaf", "#4f7ee0", provider)] : []),
        ...(options.reserve ? [account(RESERVE, "Reserve", "moon", "#d8a05b", provider)] : []),
      ],
      pools: [],
      signIns: [
        signIn(MAIN, MAIN_INSTANCE),
        ...(withSpare && options.spareSignedIn !== false ? [signIn(SPARE, SPARE_INSTANCE)] : []),
        ...(options.reserve ? [signIn(RESERVE, RESERVE_INSTANCE)] : []),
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

function readings(
  mainSessionLeft: number,
  mainLimitedUntil: DateTime.Utc | null = null,
  mainWeeklyLeft = 29,
) {
  return [
    {
      accountKey: MAIN,
      providerInstanceIds: [MAIN_INSTANCE],
      windows: [
        window("session", mainSessionLeft, at("15:40")),
        window("weekly", mainWeeklyLeft, DateTime.makeUnsafe("2026-12-18T09:00:00.000Z")),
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
  readonly expectedTurnMinutes?: number;
  readonly moveOnForecast?: boolean;
}) {
  const chip = accountChipView({
    environmentId: DEVBOX,
    instanceId: input.instanceId ?? MAIN_INSTANCE,
    isDraft: input.isDraft ?? false,
    mode: input.mode,
    lastRunEndedAt: null,
    fleet: input.fleet ?? fleet(),
    readings: input.readings ?? readings(7),
    settings: {
      ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
      automatic: input.automatic ?? true,
      ...(input.moveOnForecast === undefined ? {} : { moveOnForecast: input.moveOnForecast }),
    },
    now: input.now ?? BEFORE,
    ...(input.expectedTurnMinutes === undefined
      ? {}
      : { expectedTurnMinutes: input.expectedTurnMinutes }),
  });
  if (chip === null) throw new Error("expected chip data for a pooled account");
  return chip;
}

const pinRows = (chip: ReturnType<typeof chipFor>, isDraft = false) =>
  accountMenu(chip, isDraft, formatTime).pins.map(({ value, label, detail, disabled }) => ({
    value,
    label,
    detail,
    disabled,
  }));

describe("Claude accounts", () => {
  const claude = (input: Parameters<typeof chipFor>[0] & { readonly fleet?: never } = {}) =>
    chipFor({ ...input, fleet: fleet({ provider: "claudeAgent" }), readings: readings(3) });
  const claudeDescription = "Automatic switching is not available for Claude accounts yet";

  it("builds a chip that is not switchable and announces nothing at 3% left", () => {
    const chip = claude();
    expect(chip.poolState).toBe("providerNotSwitchable");
    expect(chip.announcement).toBeNull();
    expect(accountSwitchNotice(chip)).toBeNull();
  });

  it("keeps Automatic selectable, says why it moves nothing, and still offers the pins", () => {
    const menu = accountMenu(claude(), false, formatTime);
    expect(menu.checked).toBe("automatic");
    expect(menu.automaticDescription).toBe(claudeDescription);
    expect(menu.pins.map((pin) => pin.label)).toEqual(["Pin to Main", "Pin to Spare"]);
  });

  it("gives the same line for a draft and for a pool of one", () => {
    expect(accountMenu(claude({ isDraft: true }), true, formatTime).automaticDescription).toBe(
      claudeDescription,
    );
    const alone = chipFor({ fleet: fleet({ provider: "claudeAgent", spare: false }) });
    expect(accountMenu(alone, false, formatTime).automaticDescription).toBe(claudeDescription);
  });

  it("lets a pin be chosen", () => {
    expect(accountModeForValue(claude(), "pin:codex:spare")).toEqual({
      _tag: "pinned",
      accountKey: SPARE,
    });
  });

  it("still warns about a draft pinned to an account its machine cannot run", () => {
    const chip = chipFor({
      fleet: fleet({ provider: "claudeAgent", spareSignedIn: false }),
      isDraft: true,
      mode: { _tag: "pinned", accountKey: SPARE },
    });
    expect(accountPinUnavailableNotice(chip, true)?.variant).toBe("warning");
  });
});

describe("accountMenu", () => {
  it("offers Automatic and a pin per pool account at 14:30, with what each pin means", () => {
    const menu = accountMenu(chipFor({}), false, formatTime);
    expect(menu.checked).toBe("automatic");
    expect(menu.automaticDescription).toBe("Moves this thread to Spare near Main's limit");
    expect(menu.returnLabel).toBeNull();
    expect(pinRows(chipFor({}))).toEqual([
      {
        value: "pin:codex:main",
        label: "Pin to Main",
        detail: "waits for 15:40 when out",
        disabled: false,
      },
      {
        value: "pin:codex:spare",
        label: "Pin to Spare",
        detail: "62% left this week",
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
        value: "pin:codex:main",
        label: "Pin to Main",
        detail: "waits for 15:40",
        disabled: false,
      },
      {
        value: "pin:codex:spare",
        label: "Pin to Spare",
        detail: "62% left this week",
        disabled: false,
      },
    ]);
  });

  it.each([
    {
      name: "a pin checks its own row",
      mode: { _tag: "pinned", accountKey: MAIN } as const,
      checked: "pin:codex:main",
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
      value: "pin:codex:spare",
      label: "Pin to Spare",
      detail: "Not signed in on this machine",
      disabled: true,
    });
  });

  it("shows no percentages while readings are still loading", () => {
    const chip = chipFor({ readings: [] });
    expect(pinRows(chip).map((row) => row.detail)).toEqual([null, null]);
  });

  it("says the pool moves the thread near its limit while no move is close", () => {
    expect(
      accountMenu(chipFor({ readings: readings(40) }), false, formatTime).automaticDescription,
    ).toBe("Moves this thread to Spare near Main's limit");
  });

  it("does not name a destination it has not chosen when the pool holds several", () => {
    const chip = chipFor({ fleet: fleet({ reserve: true }), readings: readings(40) });
    expect(accountMenu(chip, false, formatTime).automaticDescription).toBe(
      "Moves this thread to another account near Main's limit",
    );
  });

  it("says the thread moves on when its account is out", () => {
    const chip = chipFor({ readings: readings(0, at("15:40")) });
    expect(accountMenu(chip, false, formatTime).automaticDescription).toBe(
      "Main is out until 15:40; moves this thread to another account",
    );
  });

  it.each([
    {
      name: "is not signed in on this machine",
      chip: () => chipFor({ fleet: fleet({ spareSignedIn: false }), readings: readings(40) }),
    },
    {
      name: "is itself out",
      chip: () =>
        chipFor({
          readings: readings(40).map((reading) =>
            reading.accountKey === SPARE ? { ...reading, limitedUntil: at("16:30") } : reading,
          ),
        }),
    },
  ])("does not name a destination that $name", ({ chip }) => {
    expect(accountMenu(chip(), false, formatTime).automaticDescription).toBe(
      "On Main now; stays there unless you choose",
    );
  });

  it("names the one account the thread can move to when others cannot take it", () => {
    const chip = chipFor({
      fleet: fleet({ reserve: true, spareSignedIn: false }),
      readings: readings(40),
    });
    expect(accountMenu(chip, false, formatTime).automaticDescription).toBe(
      "Moves this thread to Reserve near Main's limit",
    );
  });

  it("shows an account's weekly figure when it has no five-hour reading", () => {
    const chip = chipFor({
      readings: readings(40, null, 90).map((reading) =>
        reading.accountKey === SPARE
          ? { ...reading, windows: reading.windows.filter((entry) => entry.kind === "weekly") }
          : reading,
      ),
    });
    expect(pinRows(chip).map((row) => row.detail)).toEqual([
      "40% left in 5 h",
      "62% left this week",
    ]);
  });

  it("shows an account's weekly figure when its weekly allowance is at its move point", () => {
    const chip = chipFor({
      readings: readings(40, null, 90).map((reading) =>
        reading.accountKey === SPARE
          ? {
              ...reading,
              windows: reading.windows.map((entry) =>
                entry.kind === "weekly" ? window("weekly", 2, at("23:00")) : entry,
              ),
            }
          : reading,
      ),
    });
    expect(accountMenu(chip, false, formatTime).pins[1]?.detail).toBe("2% left this week");
    expect(accountMenu(chip, false, formatTime).pins[0]?.detail).toBe("40% left in 5 h");
  });

  it("shows the tighter window when the weekly allowance is low but above its move point", () => {
    const chip = chipFor({
      readings: readings(40, null, 90).map((reading) =>
        reading.accountKey === SPARE
          ? {
              ...reading,
              windows: reading.windows.map((entry) =>
                entry.kind === "weekly" ? window("weekly", 5, at("23:00")) : entry,
              ),
            }
          : reading,
      ),
    });
    expect(chip.options[1]?.leftPercent).toBe(5);
    expect(accountMenu(chip, false, formatTime).pins[1]?.detail).toBe("5% left this week");
    expect(accountMenu(chip, false, formatTime).pins[0]?.detail).toBe("40% left in 5 h");
  });

  it("shows the five-hour figure when it is the tighter window", () => {
    const chip = chipFor({
      readings: readings(40, null, 90).map((reading) =>
        reading.accountKey === SPARE
          ? {
              ...reading,
              windows: reading.windows.map((entry) =>
                entry.kind === "weekly" ? window("weekly", 95, at("23:00")) : entry,
              ),
            }
          : reading,
      ),
    });
    expect(chip.options.map((option) => option.leftPercent)).toEqual([40, 88]);
    expect(pinRows(chip).map((row) => row.detail)).toEqual(["40% left in 5 h", "88% left in 5 h"]);
  });

  it("names the window both the pin row and the banner measure", () => {
    const chip = chipFor({ readings: readings(90, null, 4) });
    expect(accountMenu(chip, false, formatTime).pins[1]?.detail).toBe("62% left this week");
    expect(accountSwitchNotice(chip)?.description).toBe("Moves to Spare at 2% left");
    const atMovePoint = chipFor({ readings: readings(90, null, 2) });
    expect(accountMenu(atMovePoint, false, formatTime).pins[1]?.detail).toBe("62% left this week");
    expect(accountSwitchNotice(atMovePoint)?.description).toBe(
      "Next turn moves to Spare, which has 62% left this week",
    );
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
    { value: "pin:codex:spare", mode: { _tag: "pinned", accountKey: SPARE } },
    { value: "return", mode: null },
    { value: "pin:codex:elsewhere", mode: null },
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
      dismissKey: "codex:spare:near",
    });
  });

  it("at the move point, says the next turn moves", () => {
    const notice = accountSwitchNotice(chipFor({ readings: readings(5) }));
    expect(notice?.title).toBe("Main · 5% left");
    expect(notice?.description).toBe("Next turn moves to Spare, which has 62% left this week");
    expect(notice?.dismissKey).toBe("codex:spare:next");
  });

  /** One account's five-hour window at 12% left, losing 20 points an hour. */
  const running = (accountKey: AccountKey) =>
    readings(90, null, 90).map((reading) =>
      reading.accountKey === accountKey
        ? {
            ...reading,
            windows: reading.windows.map((entry) =>
              entry.kind === "session"
                ? { ...window("session", 12, at("15:40")), pointsPerHour: 20 }
                : entry,
            ),
          }
        : reading,
    );

  it.each([
    { from: "Main", to: "Spare", instanceId: MAIN_INSTANCE, fromKey: MAIN, toKey: SPARE },
    { from: "Spare", to: "Main", instanceId: SPARE_INSTANCE, fromKey: SPARE, toKey: MAIN },
  ])(
    "when the next turn would run $from out, says so and offers to stay",
    ({ from, to, instanceId, fromKey, toKey }) => {
      const chip = chipFor({ instanceId, readings: running(fromKey), expectedTurnMinutes: 24 });
      expect(accountSwitchNotice(chip)).toEqual({
        variant: "info",
        title: `${from} would run out during the next turn`,
        description: `Next turn moves to ${to}`,
        actionLabel: `Pin to ${from}`,
        actionMode: { _tag: "pinned", accountKey: fromKey },
        dismissKey: `${toKey}:next`,
      });
    },
  );

  it("keeps the usual words while a turn would only come close to running Main out", () => {
    const chip = chipFor({ readings: running(MAIN), expectedTurnMinutes: 12 });
    expect(chip.announcement?.reason).toBe("forecastLow");
    expect(accountSwitchNotice(chip)).toMatchObject({
      title: "Main · 12% left",
      description: "Moves to Spare at 5% left",
    });
  });

  it.each([
    { name: "far from the move point", chip: () => chipFor({ readings: readings(40) }) },
    { name: "with no turn length known", chip: () => chipFor({ readings: running(MAIN) }) },
    {
      name: "with Move early off",
      chip: () =>
        chipFor({ readings: running(MAIN), expectedTurnMinutes: 24, moveOnForecast: false }),
    },
    {
      name: "when a pool of one would run out",
      chip: () =>
        chipFor({
          readings: running(MAIN),
          expectedTurnMinutes: 24,
          fleet: fleet({ spare: false }),
        }),
    },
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

describe("typicalTurnMinutes", () => {
  // A run that ended at `ended` minutes past 09:00 after `minutes` of work, asked for by `text`.
  type Turn = {
    readonly ended: number;
    readonly minutes: number;
    readonly text?: string;
    readonly status?: "running" | "interrupted" | "failed";
    readonly unstarted?: boolean;
    readonly unended?: boolean;
  };
  const clock = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 17, 9, minute));
  const history = (turns: ReadonlyArray<Turn>) => ({
    runs: turns.map((turn, index) => ({
      status: turn.status ?? ("completed" as const),
      startedAt: turn.unstarted ? null : clock(turn.ended - turn.minutes),
      completedAt: turn.unended ? null : clock(turn.ended),
      userMessageId: MessageId.make(`message-${index}`),
    })),
    messages: turns.map((turn, index) => ({
      id: MessageId.make(`message-${index}`),
      role: "user" as const,
      text: turn.text ?? "Go on.",
      attachments: [],
    })),
  });
  const turns = (...minutes: ReadonlyArray<number>) =>
    minutes.map((value, index) => ({ ended: 100 * (index + 1), minutes: value }));

  it.each<[string, ReadonlyArray<Turn>, number | null]>([
    ["no turns", [], null],
    ["one turn", turns(24), 24],
    ["the middle of three", turns(10, 40, 20), 20],
    ["between the middle two of four", turns(10, 40, 20, 30), 25],
    ["only the latest five", turns(90, 2, 4, 6, 8, 10), 6],
    [
      "the latest five by end time, not by place in the list",
      [...turns(2, 4, 6, 8, 10), { ended: 50, minutes: 40 }],
      6,
    ],
    ["past a compaction", [...turns(24), { ended: 200, minutes: 1, text: "/compact" }], 24],
    ["a thread that was only compacted", [{ ended: 100, minutes: 1, text: "/compact" }], null],
    ["past a run still going", [...turns(24), { ...turns(1)[0]!, status: "running" }], 24],
    ["past an interrupted run", [...turns(24), { ...turns(1)[0]!, status: "interrupted" }], 24],
    ["past a failed run", [...turns(24), { ...turns(1)[0]!, status: "failed" }], 24],
    ["past a run that never started", [...turns(24), { ...turns(1)[0]!, unstarted: true }], 24],
    ["past a run with no end time", [...turns(24), { ...turns(1)[0]!, unended: true }], 24],
  ])("reads %s", (_name, ran, minutes) => {
    expect(typicalTurnMinutes(history(ran))).toBe(minutes);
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
      dismissKey: "unavailable:codex:spare",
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

describe("accountPinUnverifiedNotice", () => {
  it("tells a draft with a stored pin that its accounts could not be read, and offers Automatic", () => {
    expect(accountPinUnverifiedNotice({ _tag: "pinned", accountKey: SPARE })).toEqual({
      variant: "warning",
      title: "This machine's accounts could not be read",
      description: "A new thread still starts on the account you pinned",
      actionLabel: "Use Automatic",
      actionMode: { _tag: "automatic" },
      dismissKey: "unverified:codex:spare",
    });
  });

  it("says nothing without a stored pin", () => {
    expect(accountPinUnverifiedNotice(undefined)).toBeNull();
  });
});
