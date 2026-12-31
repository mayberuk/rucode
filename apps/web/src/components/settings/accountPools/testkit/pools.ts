import type {
  AccountPoolBook,
  PoolBookAccount,
  PoolBookPool,
} from "@t3tools/contracts/accountPools";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageAccountReading } from "@t3tools/contracts/usageLedger";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";

export const laptop = EnvironmentId.make("laptop");
export const studio = EnvironmentId.make("studio");
export const now = DateTime.makeUnsafe("2026-12-20T12:00:00Z");
export const stamp = { at: 10, by: laptop };
export const existence = { removed: false, stamp };
export const personal = AccountPoolKey.make("A");
export const team = AccountPoolKey.make("B");
export const tools = AccountPoolKey.make("C");
export const main = AccountKey.make("a");
export const spare = AccountKey.make("b");
export const blue = AccountKey.make("c");
export const green = AccountKey.make("d");
export const office = AccountKey.make("e");
export const pro = AccountKey.make("f");

export function account(
  key: AccountKey,
  name: string,
  icon: PoolBookAccount["settings"]["icon"],
  color: string,
): PoolBookAccount {
  return {
    key,
    provider: key === pro ? "codex" : "claudeAgent",
    kind: "plan",
    owner: key === office ? "org:example" : "personal",
    existence,
    settings: { name, icon, color, stamp },
  };
}
export function pool(id: AccountPoolKey, name: string): PoolBookPool {
  return {
    id,
    provider: id === tools ? "codex" : "claudeAgent",
    existence: { ...existence, replacedBy: null },
    settings: {
      name,
      owner: id === team ? "org:example" : "personal",
      keep: { _tag: "percent", left: 2 },
      switchAutomatically: true,
      stamp,
    },
  };
}
export const book: AccountPoolBook = {
  ...emptyPoolBook(),
  accounts: [
    account(main, "Home", "house", "#9a5bd8"),
    account(spare, "Spare", "leaf", "#1597a6"),
    account(blue, "Blue", "cloud", "#4f7ee0"),
    account(green, "Green", "star", "#438957"),
    account(office, "Acme", "briefcase", "#c2569a"),
    account(pro, "Pro", "zap", "#737a96"),
  ],
  pools: [pool(personal, "Personal"), pool(team, "Work"), pool(tools, "Studio tools")],
  memberships: [main, spare, blue, green, office, pro].map((accountKey, order) => ({
    accountKey,
    poolId: accountKey === office ? team : accountKey === pro ? tools : personal,
    existence: { ...existence, crossingAcceptedAt: null },
    settings: { backup: accountKey === blue || accountKey === green, order, keep: null, stamp },
  })),
  machineDefaults: [
    { environmentId: laptop, provider: "claudeAgent", poolId: personal, stamp },
    { environmentId: studio, provider: "claudeAgent", poolId: team, stamp },
    { environmentId: laptop, provider: "codex", poolId: tools, stamp },
  ],
};
export function reading(
  accountKey: AccountKey,
  days: number,
  usedPercent: number,
): UsageAccountReading {
  const weekly = {
    windowId: "seven_day",
    kind: "weekly" as const,
    label: "Week",
    observedAt: now,
    stale: false,
    usedPercent,
    resetsAt: DateTime.add(now, { days }),
    windowDurationMins: 10080,
    pointsPerHour: null,
    pace: null,
    runsOutAt: null,
    unusedAtResetPercent: null,
  };
  return {
    accountKey,
    providerInstanceIds: [ProviderInstanceId.make(accountKey)],
    activeSessions: 0,
    lastReadingAt: now,
    limitedUntil: null,
    windows: [
      weekly,
      {
        ...weekly,
        kind: "session",
        windowId: "five_hour",
        label: "5 hours",
        windowDurationMins: 300,
        usedPercent: 14,
        resetsAt: DateTime.add(now, { hours: 4 }),
      },
    ],
  };
}
export const values = [
  reading(main, 2, 64),
  reading(spare, 4, 21),
  reading(blue, 1, 38),
  reading(green, 3, 5),
  reading(office, 5, 42),
  reading(pro, 4, 18),
];
