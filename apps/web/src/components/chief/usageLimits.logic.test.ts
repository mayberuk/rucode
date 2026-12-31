import { DEFAULT_ACCOUNT_SWITCHING_SETTINGS } from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageAccountReading, UsageWindowForecast } from "@t3tools/contracts/usageLedger";
import type { AccountFleet, AccountFleetAccount } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { signInKey, usagePlans, usageWhen } from "./usageLimits.logic";

const workBox = EnvironmentId.make("work-box");
const homeBox = EnvironmentId.make("home-box");

const HOUR = 3_600_000;
const WEEK_MINS = 7 * 24 * 60;
const now = Date.parse("2026-12-24T12:00:00Z");
const utc = (ms: number) => DateTime.makeUnsafe(ms);

const workA = AccountKey.make("claudeAgent:aaaaaaaaaaaaaaaa:org-1");
const workB = AccountKey.make("claudeAgent:bbbbbbbbbbbbbbbb:org-1");
const home = AccountKey.make("claudeAgent:cccccccccccccccc:none");
const codex = AccountKey.make("codex:dddddddddddddddd:none");

function account(
  key: AccountKey,
  label: string,
  environmentId: EnvironmentId,
  status: "signedIn" | "expired" | "mismatch" = "signedIn",
): AccountFleetAccount {
  const [provider, , organization] = key.split(":") as ["claudeAgent" | "codex", string, string];
  const work = organization !== "none";
  return {
    key,
    provider,
    organizationId: work ? organization : null,
    planKind: work ? "organization" : "individual",
    plan: null,
    scope: work ? "work" : "personal",
    label,
    icon: "house",
    color: "#9a5bd8",
    poolOverride: null,
    createdAt: utc(now - 100 * HOUR),
    updatedAt: utc(now - 100 * HOUR),
    signIns: [
      {
        environmentId,
        instanceId: ProviderInstanceId.make(label.toLowerCase().replaceAll(" ", "-")),
        accountKey: key,
        origin: "addAccount",
        status,
        mismatchKind: null,
        observedAccountKey: key,
        loginExpiresAt: null,
        boundaryOverride: false,
        eligibleForAutomatic: status === "signedIn",
        checkedAt: utc(now),
      },
    ],
  };
}

function fleetOf(...accounts: ReadonlyArray<AccountFleetAccount>): AccountFleet {
  const pools = new Map<string, AccountFleetAccount[]>();
  for (const member of accounts) {
    const key =
      member.planKind === "individual"
        ? `${member.provider}:personal`
        : `${member.provider}:org:${member.organizationId}`;
    pools.set(key, [...(pools.get(key) ?? []), member]);
  }
  return {
    machines: [],
    accounts,
    pools: [...pools].map(([key, members]) => ({
      key: AccountPoolKey.make(key),
      provider: members[0]!.provider,
      scope: members[0]!.scope,
      organizationId: members[0]!.organizationId,
      name: null,
      nameUpdatedAt: null,
      accountKeys: members.map((member) => member.key),
    })),
  };
}

function week(
  usedPercent: number,
  resetsInHours: number,
  extra: Partial<UsageWindowForecast> = {},
): UsageWindowForecast {
  return {
    windowId: "seven_day",
    kind: "weekly",
    label: "Weekly",
    usedPercent,
    resetsAt: utc(now + resetsInHours * HOUR),
    windowDurationMins: WEEK_MINS,
    observedAt: utc(now),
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
    lastReadingAt: utc(now),
  };
}

const workspaces = [
  { id: "work", name: "Work", environmentIds: [workBox] },
  { id: "personal", name: "Personal", environmentIds: [homeBox] },
];

function plans(
  fleet: AccountFleet,
  readings: ReadonlyArray<UsageAccountReading>,
  disabled: ReadonlySet<string> = new Set(),
) {
  return usagePlans({
    fleet,
    readings,
    settings: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: false },
    workspaces,
    disabled,
    failed: new Set(),
    now,
  });
}

describe("usagePlans", () => {
  it("gives one number for all of a plan's accounts, marked with the time left", () => {
    // 47% and 45% left make 46%; both reset in 25.2 h, 15% of a week.
    const [plan] = plans(
      fleetOf(account(workA, "Org five", workBox), account(workB, "Enterprise", workBox)),
      [reading(workA, [week(53, 25.2)], 1), reading(workB, [week(55, 25.2)])],
    );

    expect(plan).toMatchObject({ name: "Work", left: 46, mark: 15, off: false, staleAt: null });
    expect(plan!.accounts.map(({ label }) => label).toSorted()).toEqual(["Enterprise", "Org five"]);
    expect(plan!.accounts.find(({ label }) => label === "Org five")).toMatchObject({
      turn: "inUse",
      windows: [{ kind: "weekly", left: 47 }],
    });
  });

  it("names Claude plans by workspace, in the workspaces' order, then Codex", () => {
    const result = plans(
      fleetOf(
        account(codex, "Codex login", homeBox),
        account(home, "Home", homeBox),
        account(workA, "Org five", workBox),
      ),
      [],
    );

    expect(result.map(({ name }) => name)).toEqual(["Work", "Personal", "Codex"]);
  });

  it("combines provider pools inside a workspace and splits a pool that spans workspaces", () => {
    const workPersonal = AccountKey.make("claudeAgent:eeeeeeeeeeeeeeee:none");
    const workOtherOrg = AccountKey.make("claudeAgent:ffffffffffffffff:org-2");
    const result = plans(
      fleetOf(
        account(home, "Home", homeBox),
        account(workPersonal, "Work on a personal plan", workBox),
        account(workA, "First org", workBox),
        account(workOtherOrg, "Other org", workBox),
      ),
      [
        reading(home, [week(10, 24)]),
        reading(workPersonal, [week(40, 24)]),
        reading(workA, [week(60, 24)]),
        reading(workOtherOrg, [week(80, 24)]),
      ],
    );

    expect(
      result.map(({ name, left, accounts }) => ({
        name,
        left,
        accounts: accounts.map(({ key }) => key).toSorted(),
      })),
    ).toEqual([
      { name: "Work", left: 40, accounts: [workA, workPersonal, workOtherOrg] },
      { name: "Personal", left: 90, accounts: [home] },
    ]);
  });

  it("says when the plan runs out only when that is before the reset", () => {
    const fleet = fleetOf(account(home, "Home", homeBox));
    const [early] = plans(fleet, [
      reading(home, [week(59, 120, { runsOutAt: utc(now + 48 * HOUR) })], 1),
    ]);
    const [lasting] = plans(fleet, [reading(home, [week(59, 120)], 1)]);

    expect(early!.runsOutAt).toBe(now + 48 * HOUR);
    expect(lasting!.runsOutAt).toBeNull();
    expect(lasting!.resetsAt).toBe(now + 120 * HOUR);
    const [atReset] = plans(fleet, [
      reading(home, [week(59, 120, { runsOutAt: utc(now + 120 * HOUR) })], 1),
    ]);
    expect(atReset!.runsOutAt).toBeNull();
    expect(atReset!.accounts[0]!.windows[0]!.runsOutAt).toBeNull();
  });

  it("counts an idle account that is already used up as unavailable until its reset", () => {
    const fleet = fleetOf(
      account(workA, "Org five", workBox),
      account(workB, "Enterprise", workBox),
    );
    const active = reading(workB, [week(59, 144, { runsOutAt: utc(now + 48 * HOUR) })], 1);
    const [usedUp] = plans(fleet, [reading(workA, [week(100, 120)]), active]);
    const [withRoom] = plans(fleet, [reading(workA, [week(99, 120)]), active]);

    expect(usedUp!.runsOutAt).toBe(now + 48 * HOUR);
    expect(withRoom!.runsOutAt).toBeNull();
  });

  it("gives a number from the accounts that have a reading", () => {
    const [plan] = plans(
      fleetOf(account(workA, "Org five", workBox), account(workB, "Enterprise", workBox)),
      [reading(workA, [week(40, 24)])],
    );

    expect(plan).toMatchObject({ left: 60, resetsAt: now + 24 * HOUR });
  });

  it("leaves out a plan with no account signed in, and everything without accounts", () => {
    expect(plans(fleetOf(account(home, "Home", homeBox, "expired")), [])).toEqual([]);
    expect(plans(fleetOf(account(home, "Home", homeBox, "mismatch")), [])).toEqual([]);
    expect(plans(fleetOf(), [])).toEqual([]);
  });

  it("marks a plan off when every sign-in of it is switched off", () => {
    const [plan] = plans(
      fleetOf(account(codex, "Codex login", homeBox)),
      [],
      new Set([signInKey(homeBox, ProviderInstanceId.make("codex-login"))]),
    );

    expect(plan).toMatchObject({ name: "Codex", off: true });
  });

  it("keeps an old reading with its time, and has no number without one", () => {
    const fleet = fleetOf(account(home, "Home", homeBox));
    const budget = 15 * 60_000;
    const readAt = now - budget - 1;
    const [old] = plans(fleet, [reading(home, [week(30, 48, { observedAt: utc(readAt) })])]);
    const [fresh] = plans(fleet, [
      reading(home, [week(30, 48, { observedAt: utc(now - budget) })]),
    ]);
    const [none] = plans(fleet, []);

    expect(old).toMatchObject({ left: 70, staleAt: readAt });
    expect(fresh).toMatchObject({ left: 70, staleAt: null });
    expect(none).toMatchObject({ left: null, mark: null, staleAt: null });
  });
});

describe("usage limits gone out of date", () => {
  it("counts only the accounts that are switched on", () => {
    const [plan] = plans(
      fleetOf(account(home, "Home", homeBox), account(workA, "Org five", homeBox)),
      [reading(home, [week(40, 24)])],
      new Set([signInKey(homeBox, ProviderInstanceId.make("org-five"))]),
    );

    expect(plan).toMatchObject({ name: "Personal", left: 60, off: false, staleAt: null });
  });

  it("drops a reset that has passed from an account's window", () => {
    const [plan] = plans(fleetOf(account(home, "Home", homeBox)), [reading(home, [week(40, -1)])]);

    expect(plan!.accounts[0]!.windows[0]).toMatchObject({ left: 60, resetsAt: null });
  });
});

describe("usageWhen", () => {
  const at = new Date(2026, 11, 24, 12).getTime();
  const on = (day: number) => new Date(2026, 11, day, 17).getTime();

  it("names the weekday within a week and the date beyond it", () => {
    expect(usageWhen(on(29), at, "12-hour", "en-US", false)).toBe("Tue");
    expect(usageWhen(on(31), at, "12-hour", "en-US", false)).toBe("Dec 31");
  });
});
