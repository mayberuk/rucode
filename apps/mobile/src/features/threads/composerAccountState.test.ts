import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type ThreadAccountMode,
} from "@t3tools/contracts/accountSwitching";
import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountSignIn,
} from "@t3tools/contracts/accounts";
import { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageAccountReading, UsageWindowForecast } from "@t3tools/contracts/usageLedger";
import { mergeAccountFleet, type AccountFleet } from "@t3tools/shared/accountRegistry";
import type { SwitchAnnouncement } from "@t3tools/shared/accountSwitching";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../state/accounts", () => ({}));
vi.mock("../../state/presentation", () => ({}));

import {
  bannerDismissKey,
  composerAccountChip,
  switchingSettingsOf,
  type ComposerAccountThread,
} from "./composerAccountState";

const days = { Wed: 23, Thu: 24, Fri: 25, Mon: 28 } as const;
/** `"Thu 14:30"` in the mock's week of 21 December 2026, in UTC. */
function iso(time: string): string {
  const [day, clock] = time.split(" ") as [keyof typeof days, string];
  return `2026-12-${days[day]}T${clock}:00.000Z`;
}
const at = (time: string) => DateTime.makeUnsafe(iso(time));

const devbox = EnvironmentId.make("devbox-biruk");
const main = AccountKey.make("codex:0000000000000000:none");
const spare = AccountKey.make("codex:1111111111111111:none");
const claudeMain = AccountKey.make("claudeAgent:0000000000000000:none");
const claudeSpare = AccountKey.make("claudeAgent:1111111111111111:none");

function entry(
  key: AccountKey,
  label: string,
  icon: AccountRegistryEntry["icon"],
  color: string,
  createdAt: string,
): AccountRegistryEntry {
  return {
    key,
    provider: key.startsWith("codex") ? "codex" : "claudeAgent",
    organizationId: null,
    planKind: "individual",
    plan: null,
    scope: "personal",
    label: label as AccountRegistryEntry["label"],
    icon,
    color,
    poolOverride: null,
    createdAt: at(createdAt),
    updatedAt: at("Wed 10:00"),
  };
}

function signIn(accountKey: AccountKey, instanceId: string): AccountSignIn {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    accountKey,
    origin: "addAccount",
    status: "signedIn",
    mismatchKind: null,
    observedAccountKey: accountKey,
    loginExpiresAt: null,
    boundaryOverride: false,
    eligibleForAutomatic: true,
    checkedAt: at("Thu 14:00"),
  };
}

function fleetOf(
  entries: ReadonlyArray<AccountRegistryEntry>,
  signIns: ReadonlyArray<AccountSignIn>,
): AccountFleet {
  const groups = new Map<string, AccountKey[]>();
  for (const member of entries) {
    const key = `${member.provider}:personal`;
    groups.set(key, [...(groups.get(key) ?? []), member.key]);
  }
  const snapshot: AccountRegistrySnapshot = {
    environmentId: devbox,
    machineScope: "any",
    accounts: entries,
    pools: [...groups].map(([key, accountKeys]) => ({
      key: AccountPoolKey.make(key),
      provider: key.startsWith("codex") ? "codex" : "claudeAgent",
      scope: "personal",
      organizationId: null,
      name: null,
      nameUpdatedAt: null,
      accountKeys,
    })),
    signIns,
  };
  return mergeAccountFleet([snapshot]);
}

const MAIN = entry(main, "Main", "house", "#9a5bd8", "Wed 10:00");
const SPARE = entry(spare, "Spare", "leaf", "#4f7ee0", "Wed 10:01");
const fleet = fleetOf(
  [
    MAIN,
    SPARE,
    entry(claudeMain, "Main", "house", "#9a5bd8", "Wed 10:02"),
    entry(claudeSpare, "Spare", "leaf", "#4f7ee0", "Wed 10:03"),
  ],
  [
    signIn(main, "codex-main"),
    signIn(spare, "codex-spare"),
    signIn(claudeMain, "claude-main"),
    signIn(claudeSpare, "claude-spare"),
  ],
);

function window(
  kind: "session" | "weekly",
  leftPercent: number,
  resetsAt: string,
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
  };
}

function reading(
  accountKey: AccountKey,
  windows: ReadonlyArray<UsageWindowForecast>,
  extra: Partial<UsageAccountReading> = {},
): UsageAccountReading {
  return {
    accountKey,
    providerInstanceIds: [],
    windows,
    limitedUntil: null,
    activeSessions: 0,
    lastReadingAt: at("Thu 14:00"),
    ...extra,
  };
}

/** Main's 5-hour window, which resets at 15:40, at a given percent left; weekly 29% to Fri 09:00. */
const mainReading = (key: AccountKey, sessionLeft: number) =>
  reading(key, [window("session", sessionLeft, "Thu 15:40"), window("weekly", 29, "Fri 09:00")], {
    activeSessions: 9,
  });
// Spare's 5-hour window has more left than its weekly one, so its tighter window is the weekly.
const spareReading = (key: AccountKey) =>
  reading(key, [window("session", 88, "Thu 18:10"), window("weekly", 62, "Mon 11:00")]);

const readingsAt1430 = [mainReading(main, 7), spareReading(spare)];
const readingsAt1445 = [mainReading(main, 5), spareReading(spare)];

function thread(
  instanceId: string,
  accountMode?: ThreadAccountMode,
  completedAt: string | null = null,
): ComposerAccountThread {
  return {
    environmentId: devbox,
    providerInstanceId: ProviderInstanceId.make(instanceId),
    accountMode,
    latestRun:
      completedAt === null
        ? null
        : {
            runId: RunId.make("run-1"),
            status: "completed",
            requestedAt: null,
            startedAt: null,
            completedAt: iso(completedAt),
            assistantMessageId: null,
          },
  };
}

const settings = DEFAULT_ACCOUNT_SWITCHING_SETTINGS;

describe("composerAccountChip", () => {
  it("announces the move to Spare at 14:30, with each pin read in the 5-hour window", () => {
    const chip = composerAccountChip({
      thread: thread("codex-main"),
      fleet,
      readings: readingsAt1430,
      settings,
      now: at("Thu 14:30"),
    });
    expect(chip?.accountKey).toBe(main);
    expect(chip?.label).toBe("Main");
    expect(chip?.icon).toBe("house");
    expect(chip?.color).toBe("#9a5bd8");
    expect(chip?.poolState).toBe("automatic");
    expect(chip?.mode).toEqual({ _tag: "automatic" });
    expect(chip?.announcement).toEqual({
      imminent: false,
      fromAccountKey: main,
      toAccountKey: spare,
      fromLeftPercent: 7,
      toLeftPercent: 88,
      moveAtLeftPercent: 5,
      reason: "fiveHourLow",
      windowKind: "session",
    });
    // Spare's weekly window is its tighter one (62%); the move is about the 5-hour window (88%).
    expect(
      chip?.options.map(({ accountKey, leftPercent, resetsAt, current }) => ({
        accountKey,
        leftPercent,
        resetsAt,
        current,
      })),
    ).toEqual([
      { accountKey: main, leftPercent: 7, resetsAt: at("Thu 15:40"), current: true },
      { accountKey: spare, leftPercent: 88, resetsAt: at("Thu 18:10"), current: false },
    ]);
  });

  it("makes the move imminent once Main reaches 5% left at 14:45", () => {
    const chip = composerAccountChip({
      thread: thread("codex-main"),
      fleet,
      readings: readingsAt1445,
      settings,
      now: at("Thu 14:45"),
    });
    expect(chip?.announcement).toEqual({
      imminent: true,
      fromAccountKey: main,
      toAccountKey: spare,
      fromLeftPercent: 5,
      toLeftPercent: 88,
      moveAtLeftPercent: 5,
      reason: "fiveHourLow",
      windowKind: "session",
    });
  });

  it("shows Spare with Main out until 15:40 after the move, at 15:15", () => {
    const chip = composerAccountChip({
      thread: thread("codex-spare"),
      fleet,
      readings: [
        reading(main, [window("session", 0, "Thu 15:40"), window("weekly", 25, "Fri 09:00")], {
          limitedUntil: at("Thu 15:40"),
        }),
        reading(spare, [window("session", 80, "Thu 18:10"), window("weekly", 60, "Mon 11:00")], {
          activeSessions: 1,
        }),
      ],
      settings,
      now: at("Thu 15:15"),
    });
    expect(chip?.accountKey).toBe(spare);
    expect(chip?.announcement).toBeNull();
    expect(
      chip?.options.map(({ accountKey, leftPercent, limitedUntil, current }) => ({
        accountKey,
        leftPercent,
        limitedUntil,
        current,
      })),
    ).toEqual([
      { accountKey: main, leftPercent: 0, limitedUntil: at("Thu 15:40"), current: false },
      { accountKey: spare, leftPercent: 60, limitedUntil: null, current: true },
    ]);
  });

  it("idles into a move only when the latest run ended over an hour ago", () => {
    const input = {
      fleet,
      readings: [mainReading(main, 9), spareReading(spare)],
      settings,
      now: at("Thu 14:30"),
    };
    expect(
      composerAccountChip({ ...input, thread: thread("codex-main") })?.announcement,
    ).toBeNull();
    expect(
      composerAccountChip({ ...input, thread: thread("codex-main", undefined, "Thu 14:00") })
        ?.announcement,
    ).toBeNull();
    expect(
      composerAccountChip({ ...input, thread: thread("codex-main", undefined, "Thu 13:20") })
        ?.announcement,
    ).toMatchObject({
      imminent: true,
      toAccountKey: spare,
      fromLeftPercent: 9,
      moveAtLeftPercent: 10,
    });
  });

  it.each<{ name: string; mode?: ThreadAccountMode; automatic: boolean }>([
    { name: "pinned to Main", mode: { _tag: "pinned", accountKey: main }, automatic: true },
    { name: "pinned to Spare", mode: { _tag: "pinned", accountKey: spare }, automatic: true },
    { name: "on a machine with switching off", automatic: false },
  ])("announces nothing when the thread is $name", ({ mode, automatic }) => {
    const chip = composerAccountChip({
      thread: thread("codex-main", mode),
      fleet,
      readings: readingsAt1445,
      settings: { ...settings, automatic },
      now: at("Thu 14:45"),
    });
    expect(chip?.accountKey).toBe(main);
    expect(chip?.mode).toEqual(mode ?? { _tag: "automatic" });
    expect(chip?.poolState).toBe(automatic ? "automatic" : "off");
    expect(chip?.announcement).toBeNull();
  });

  it("announces a Claude thread's move at 5% left", () => {
    const chip = composerAccountChip({
      thread: thread("claude-main"),
      fleet,
      readings: [mainReading(claudeMain, 5), spareReading(claudeSpare)],
      settings,
      now: at("Thu 14:45"),
    });
    expect(chip?.accountKey).toBe(claudeMain);
    expect(chip?.poolState).toBe("automatic");
    expect(chip?.announcement).toMatchObject({ imminent: true, toAccountKey: claudeSpare });
  });

  it("shows the chip alone for a pool with no other account", () => {
    const chip = composerAccountChip({
      thread: thread("codex-main"),
      fleet: fleetOf([MAIN], [signIn(main, "codex-main")]),
      readings: [mainReading(main, 5)],
      settings,
      now: at("Thu 14:45"),
    });
    expect(chip?.poolState).toBe("oneAccount");
    expect(chip?.options.map((option) => option.accountKey)).toEqual([main]);
    expect(chip?.announcement).toBeNull();
  });

  it("shows the chip without figures while readings load", () => {
    const chip = composerAccountChip({
      thread: thread("codex-main"),
      fleet,
      readings: [],
      settings,
      now: at("Thu 14:30"),
    });
    expect(chip?.accountKey).toBe(main);
    expect(chip?.announcement).toBeNull();
    expect(chip?.options.map((option) => option.leftPercent)).toEqual([null, null]);
  });

  it.each([
    {
      name: "an instance no account is bound to",
      instanceId: "codex-unbound",
      environmentId: devbox,
    },
    {
      name: "a bound instance id on another machine",
      instanceId: "codex-main",
      environmentId: EnvironmentId.make("macbook"),
    },
  ])("shows no chip for $name", ({ instanceId, environmentId }) => {
    expect(
      composerAccountChip({
        thread: { ...thread(instanceId), environmentId },
        fleet,
        readings: readingsAt1445,
        settings,
        now: at("Thu 14:45"),
      }),
    ).toBeNull();
  });
});

describe("a thread's own machine settings", () => {
  const presentationOf = (accountSwitching?: typeof settings) => ({
    serverConfig: { settings: { accountSwitching } },
  });
  const firstMachine = presentationOf({ ...settings, automatic: false });
  const secondMachine = presentationOf(settings);

  it("reads the settings of the machine the thread runs on, not the first machine's", () => {
    const input = {
      thread: thread("codex-main"),
      fleet,
      readings: readingsAt1430,
      now: at("Thu 14:30"),
    };
    // Switching is off on the first machine and on (the defaults) on the second, where the thread is.
    expect(
      composerAccountChip({ ...input, settings: switchingSettingsOf(firstMachine) })?.announcement,
    ).toBeNull();
    expect(
      composerAccountChip({ ...input, settings: switchingSettingsOf(secondMachine) })?.announcement,
    ).toMatchObject({ toAccountKey: spare, fromLeftPercent: 7, moveAtLeftPercent: 5 });
  });

  it("reads the defaults for an older server with no switching settings or no config yet", () => {
    expect(switchingSettingsOf(presentationOf(undefined))).toEqual(settings);
    expect(switchingSettingsOf({ serverConfig: null })).toEqual(settings);
    expect(switchingSettingsOf(null)).toEqual(settings);
  });

  it("uses a machine's own move points for the announcement", () => {
    const chip = composerAccountChip({
      thread: thread("codex-main"),
      fleet,
      readings: readingsAt1430,
      settings: switchingSettingsOf(presentationOf({ ...settings, moveAtFiveHourLeftPercent: 1 })),
      now: at("Thu 14:30"),
    });
    // 7% left is above a 1% move point plus the announcement margin.
    expect(chip?.announcement).toBeNull();
  });
});

describe("banner and pin menu figures", () => {
  it("agree for an idle move, where the destination's tighter window is not the announced one", () => {
    const chip = composerAccountChip({
      thread: thread("codex-main", undefined, "Thu 13:20"),
      fleet,
      readings: [mainReading(main, 9), spareReading(spare)],
      settings,
      now: at("Thu 14:30"),
    });
    // Idle moves compare each account's tighter window: Main's 5-hour 9% against Spare's weekly 62%.
    expect(chip?.announcement).toMatchObject({
      imminent: true,
      fromAccountKey: main,
      toAccountKey: spare,
      fromLeftPercent: 9,
      toLeftPercent: 62,
    });
    expect(
      chip?.options.map(({ accountKey, leftPercent }) => ({ accountKey, leftPercent })),
    ).toEqual([
      { accountKey: main, leftPercent: 9 },
      { accountKey: spare, leftPercent: 62 },
    ]);
  });
});

describe("bannerDismissKey", () => {
  const announcement: SwitchAnnouncement = {
    imminent: false,
    fromAccountKey: main,
    toAccountKey: spare,
    fromLeftPercent: 7,
    toLeftPercent: 88,
    moveAtLeftPercent: 5,
    windowKind: "session",
  };

  it("holds while only the figures change", () => {
    expect(bannerDismissKey({ ...announcement, fromLeftPercent: 6, toLeftPercent: 85 })).toBe(
      bannerDismissKey(announcement),
    );
  });

  it.each([
    { name: "the move becomes imminent", changed: { ...announcement, imminent: true } },
    {
      name: "the destination changes",
      changed: { ...announcement, toAccountKey: AccountKey.make("codex:2222222222222222:none") },
    },
  ])("changes when $name", ({ changed }) => {
    expect(bannerDismissKey(changed)).not.toBe(bannerDismissKey(announcement));
  });
});
