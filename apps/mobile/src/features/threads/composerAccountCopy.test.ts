import type { ThreadAccountMode } from "@t3tools/contracts/accountSwitching";
import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import type {
  SwitchAnnouncement,
  ThreadAccountChipData,
  ThreadAccountChipOption,
} from "@t3tools/shared/accountSwitching";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  accountChipMenu,
  accountChipName,
  accountModeForItem,
  accountSwitchBanner,
  chipAccountNames,
  type AccountNameOf,
} from "./composerAccountCopy";

/** `"Thu 15:40"` in the mock's week of 21 December 2026, in UTC. */
const at = (time: string) => {
  const [day, clock] = time.split(" ") as ["Wed" | "Thu" | "Mon", string];
  return DateTime.makeUnsafe(`2026-12-${{ Wed: 23, Thu: 24, Mon: 28 }[day]}T${clock}:00.000Z`);
};
const formatAt = (value: DateTime.Utc) => DateTime.formatIso(value).slice(11, 16);

const devbox = EnvironmentId.make("devbox-biruk");
const main = AccountKey.make("codex:0000000000000000:none");
const spare = AccountKey.make("codex:1111111111111111:none");
const poolKey = AccountPoolKey.make("codex:personal");

const LABELS: Record<string, string> = { [main]: "Main", [spare]: "Spare" };
const nameOf: AccountNameOf = (key) => LABELS[key] ?? "?";

function option(
  accountKey: AccountKey,
  overrides: Partial<ThreadAccountChipOption> = {},
): ThreadAccountChipOption {
  return {
    accountKey,
    label: null,
    icon: accountKey === main ? "house" : "leaf",
    color: accountKey === main ? "#9a5bd8" : "#4f7ee0",
    leftPercent: null,
    resetsAt: null,
    limitedUntil: null,
    current: false,
    signedInHere: true,
    ...overrides,
  };
}

// Thu 14:30: Main has 7% left of its 5-hour window, which resets at 15:40; Spare has 88% left.
const nearMove: SwitchAnnouncement = {
  imminent: false,
  fromAccountKey: main,
  toAccountKey: spare,
  fromLeftPercent: 7,
  toLeftPercent: 88,
  moveAtLeftPercent: 5,
  windowKind: "session",
};

function chip(overrides: Partial<ThreadAccountChipData> = {}): ThreadAccountChipData {
  return {
    accountKey: main,
    label: null,
    icon: "house",
    color: "#9a5bd8",
    poolKey,
    poolName: null,
    poolState: "automatic",
    mode: { _tag: "automatic" },
    announcement: nearMove,
    options: [
      option(main, { current: true, leftPercent: 7, resetsAt: at("Thu 15:40") }),
      option(spare, { leftPercent: 88, resetsAt: at("Thu 18:10") }),
    ],
    ...overrides,
  };
}

// Thu 15:15: the thread moved to Spare at 14:45 and Main ran out at ~15:10.
const afterMove = chip({
  accountKey: spare,
  icon: "leaf",
  color: "#4f7ee0",
  announcement: null,
  options: [
    option(main, { leftPercent: 0, resetsAt: at("Thu 15:40"), limitedUntil: at("Thu 15:40") }),
    option(spare, { current: true, leftPercent: 60, resetsAt: at("Mon 11:00") }),
  ],
});

describe("chipAccountNames", () => {
  function entry(key: AccountKey, label: string | null, createdAt: string): AccountRegistryEntry {
    return {
      key,
      provider: "codex",
      organizationId: null,
      planKind: "individual",
      plan: "pro",
      scope: "personal",
      label: label as AccountRegistryEntry["label"],
      icon: "zap",
      color: "#1597a6",
      poolOverride: null,
      createdAt: at(createdAt),
      updatedAt: at(createdAt),
    };
  }
  const third = AccountKey.make("codex:2222222222222222:none");
  const snapshot: AccountRegistrySnapshot = {
    environmentId: devbox,
    machineScope: "any",
    // Listed newest first: default names number accounts by when they were added.
    accounts: [
      entry(third, null, "Wed 10:02"),
      entry(spare, null, "Wed 10:01"),
      entry(main, "Main", "Wed 10:00"),
    ],
    pools: [
      {
        key: poolKey,
        provider: "codex",
        scope: "personal",
        organizationId: null,
        name: null,
        nameUpdatedAt: null,
        accountKeys: [main, spare, third],
      },
    ],
    signIns: [],
  };
  const names = chipAccountNames(mergeAccountFleet([snapshot]));

  it.each([
    { name: "its own label", key: main, expected: "Main" },
    { name: "the second personal account's default", key: spare, expected: "Personal 2" },
    { name: "the third personal account's default", key: third, expected: "Personal 3" },
    {
      name: "an account the fleet does not hold",
      key: AccountKey.make("codex:9999999999999999:none"),
      expected: "Account",
    },
  ])("names an account by $name", ({ key, expected }) => {
    expect(names(key)).toBe(expected);
  });

  it("numbers an unlabelled first account Personal", () => {
    const unlabelled = {
      ...snapshot,
      accounts: snapshot.accounts.map((account) =>
        account.key === main ? { ...account, label: null } : account,
      ),
    };
    expect(chipAccountNames(mergeAccountFleet([unlabelled]))(main)).toBe("Personal");
  });
});

describe("accountChipName", () => {
  it.each<{ name: string; mode: ThreadAccountMode; expected: string }>([
    { name: "automatic", mode: { _tag: "automatic" }, expected: "Account: Main" },
    {
      name: "pinned to the current account",
      mode: { _tag: "pinned", accountKey: main },
      expected: "Account: Main, pinned",
    },
    {
      name: "pinned to another account",
      mode: { _tag: "pinned", accountKey: spare },
      expected: "Account: Main, pinned to Spare",
    },
    {
      name: "returning at a reset",
      mode: { _tag: "returnAtReset", accountKey: main, at: at("Thu 15:40") },
      expected: "Account: Main",
    },
  ])("reads $name", ({ mode, expected }) => {
    expect(accountChipName(chip({ mode }), nameOf)).toBe(expected);
  });
});

describe("accountChipMenu", () => {
  it("offers Automatic and a pin per account before the move at 14:30", () => {
    expect(accountChipMenu(chip(), nameOf, formatAt)).toEqual({
      checked: "automatic",
      automaticSubtitle: "Moves this thread to Spare near Main's limit",
      returnTitle: null,
      pins: [
        {
          id: `pin:${main}`,
          title: "Pin to Main",
          subtitle: "Waits for 15:40 when out",
          disabled: false,
        },
        { id: `pin:${spare}`, title: "Pin to Spare", subtitle: "88% left", disabled: false },
      ],
    });
  });

  it("says the thread stays on Spare once Main has run out at 15:15", () => {
    expect(accountChipMenu(afterMove, nameOf, formatAt)).toEqual({
      checked: "automatic",
      automaticSubtitle: "On Spare now; stays there unless you choose",
      returnTitle: null,
      pins: [
        { id: `pin:${main}`, title: "Pin to Main", subtitle: "Waits for 15:40", disabled: false },
        { id: `pin:${spare}`, title: "Pin to Spare", subtitle: "60% left", disabled: false },
      ],
    });
  });

  it.each<{ name: string; data: Partial<ThreadAccountChipData>; expected: string }>([
    { name: "switching is off", data: { poolState: "off" }, expected: "Switching is off" },
    {
      name: "the provider cannot switch",
      data: { poolState: "providerNotSwitchable" },
      expected: "Automatic switching is not available for Claude accounts yet",
    },
    {
      name: "the current account is out and another can take the thread",
      data: {
        announcement: null,
        options: [
          option(main, { current: true, leftPercent: 0, limitedUntil: at("Thu 15:40") }),
          option(spare, { leftPercent: 88 }),
        ],
      },
      expected: "Main is out until 15:40; moves this thread to another account",
    },
    {
      name: "nothing is announced and one account can take the thread",
      data: { announcement: null },
      expected: "Moves this thread to Spare near Main's limit",
    },
    {
      name: "nothing is announced and several accounts can take the thread",
      data: {
        announcement: null,
        options: [
          option(main, { current: true }),
          option(spare),
          option(AccountKey.make("codex:2222222222222222:none")),
        ],
      },
      expected: "Moves this thread to another account near Main's limit",
    },
    {
      name: "no other account is signed in here",
      data: {
        announcement: null,
        options: [option(main, { current: true }), option(spare, { signedInHere: false })],
      },
      expected: "On Main now; stays there unless you choose",
    },
  ])("describes Automatic when $name", ({ data, expected }) => {
    expect(accountChipMenu(chip(data), nameOf, formatAt).automaticSubtitle).toBe(expected);
  });

  it("offers only Automatic when the pool holds no other account", () => {
    expect(
      accountChipMenu(
        chip({
          poolState: "oneAccount",
          announcement: null,
          options: [option(main, { current: true })],
        }),
        nameOf,
        formatAt,
      ),
    ).toEqual({
      checked: "automatic",
      automaticSubtitle: "No other account in this pool",
      returnTitle: null,
      pins: [],
    });
  });

  it("disables a pin to an account not signed in on this machine", () => {
    const menu = accountChipMenu(
      chip({
        options: [
          option(main, { current: true }),
          option(spare, { signedInHere: false, leftPercent: 88 }),
        ],
      }),
      nameOf,
      formatAt,
    );
    expect(menu.pins[1]).toEqual({
      id: `pin:${spare}`,
      title: "Pin to Spare",
      subtitle: "Not signed in on this machine",
      disabled: true,
    });
  });

  it("shows pins without a figure while readings load", () => {
    const menu = accountChipMenu(
      chip({ announcement: null, options: [option(main, { current: true }), option(spare)] }),
      nameOf,
      formatAt,
    );
    expect(menu.pins.map((pin) => pin.subtitle)).toEqual([null, null]);
  });

  it("checks the pin the server confirmed", () => {
    const menu = accountChipMenu(
      chip({ mode: { _tag: "pinned", accountKey: spare }, announcement: null }),
      nameOf,
      formatAt,
    );
    expect(menu.checked).toBe(`pin:${spare}`);
    expect(menu.returnTitle).toBeNull();
  });

  it("checks a return to Main at its reset", () => {
    const menu = accountChipMenu(
      { ...afterMove, mode: { _tag: "returnAtReset", accountKey: main, at: at("Thu 15:40") } },
      nameOf,
      formatAt,
    );
    expect(menu.checked).toBe("return");
    expect(menu.returnTitle).toBe("Returns to Main at 15:40");
  });
});

describe("accountModeForItem", () => {
  const pinned = chip({ mode: { _tag: "pinned", accountKey: main }, announcement: null });
  const withAbsentSpare = chip({
    options: [option(main, { current: true }), option(spare, { signedInHere: false })],
  });
  it.each<{
    name: string;
    data: ThreadAccountChipData;
    item: string;
    expected: ThreadAccountMode | null;
  }>([
    {
      name: "Automatic on a pinned thread",
      data: pinned,
      item: "automatic",
      expected: { _tag: "automatic" },
    },
    { name: "Automatic already in place", data: chip(), item: "automatic", expected: null },
    {
      name: "a pin to Spare",
      data: chip(),
      item: `pin:${spare}`,
      expected: { _tag: "pinned", accountKey: spare },
    },
    { name: "the pin already in place", data: pinned, item: `pin:${main}`, expected: null },
    {
      name: "a pin to an account not signed in here",
      data: withAbsentSpare,
      item: `pin:${spare}`,
      expected: null,
    },
    {
      name: "a pin to an account outside the pool",
      data: chip(),
      item: "pin:codex:9:none",
      expected: null,
    },
    { name: "Pool status", data: chip(), item: "pool-status", expected: null },
    {
      name: "the return already in place",
      data: chip({ mode: { _tag: "returnAtReset", accountKey: main, at: at("Thu 15:40") } }),
      item: "return",
      expected: null,
    },
  ])("maps $name", ({ data, item, expected }) => {
    expect(accountModeForItem(data, accountChipMenu(data, nameOf, formatAt), item)).toEqual(
      expected,
    );
  });
});

describe("accountSwitchBanner", () => {
  const pinMain: ThreadAccountMode = { _tag: "pinned", accountKey: main };

  it("names the account, its percent left and the move point before the move", () => {
    expect(accountSwitchBanner(chip(), nameOf)).toEqual({
      title: "Main · 7% left",
      text: "Moves to Spare at 5% left",
      actionLabel: "Pin to Main",
      actionMode: pinMain,
    });
  });

  it("says the next turn moves once the move is imminent", () => {
    expect(
      accountSwitchBanner(
        chip({ announcement: { ...nearMove, imminent: true, fromLeftPercent: 5 } }),
        nameOf,
      ),
    ).toEqual({
      title: "Main · 5% left",
      text: "Next turn moves to Spare, which has 88% left",
      actionLabel: "Pin to Main",
      actionMode: pinMain,
    });
  });

  it("leaves out the destination's figure when it has no reading", () => {
    const banner = accountSwitchBanner(
      chip({ announcement: { ...nearMove, imminent: true, toLeftPercent: null } }),
      nameOf,
    );
    expect(banner?.text).toBe("Next turn moves to Spare");
  });

  it("shows nothing without an announcement", () => {
    expect(accountSwitchBanner(afterMove, nameOf)).toBeNull();
  });
});
