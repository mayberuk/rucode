import {
  AccountPoolBook,
  type AccountPoolEdit,
  AccountPoolError,
  type PoolBookAccount,
  type PoolBookPool,
} from "@t3tools/contracts/accountPools";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { applyPoolEdit, emptyPoolBook, mergePoolBooks } from "./accountPoolBook.ts";

const a = EnvironmentId.make("a");
const b = EnvironmentId.make("b");
const c = EnvironmentId.make("c");
const home = AccountPoolKey.make("p");
const work = AccountPoolKey.make("q");
const other = AccountPoolKey.make("r");
const missing = AccountPoolKey.make("missing");
const main = AccountKey.make("main");
const spare = AccountKey.make("spare");
const company = AccountKey.make("work");
const stamp = { at: 0, by: a };
const existence = { stamp, removed: false };
const keep = { _tag: "percent", left: 2 } as const;
const pool: PoolBookPool = {
  id: home,
  provider: "codex",
  existence: { ...existence, replacedBy: null },
  settings: { name: "Home", owner: "personal", switchAutomatically: true, keep, stamp },
};
const office = { ...pool, id: work, settings: { ...pool.settings, owner: "org:team" } };
const account: PoolBookAccount = {
  key: main,
  provider: "codex",
  owner: "personal",
  kind: "plan",
  existence,
  settings: { name: "Main", color: "#abcdef", icon: "leaf", stamp },
};
const member = {
  poolId: home,
  accountKey: main,
  existence: { ...existence, crossingAcceptedAt: null },
  settings: { backup: true, order: 0, keep: null, stamp },
};
const machine = { environmentId: a, provider: "codex", poolId: home, stamp } as const;
const instance = {
  environmentId: b,
  instanceId: ProviderInstanceId.make("codex"),
  accountKey: main,
  poolId: home,
  sharesLoginOf: null,
  stamp,
};
const book: AccountPoolBook = {
  version: 1,
  accounts: [account, { ...account, key: spare }, { ...account, key: company, owner: "org:team" }],
  pools: [pool, office, { ...pool, id: other, provider: "claudeAgent" }],
  memberships: [
    member,
    { ...member, accountKey: spare, settings: { ...member.settings, order: 1 } },
  ],
  machineDefaults: [machine, { ...machine, environmentId: b }],
  instances: [],
};
const context = { environmentId: a, now: 10, person: true };

function edit(input: AccountPoolBook, change: AccountPoolEdit, now = 10, environmentId = a) {
  const result = applyPoolEdit(input, change, { environmentId, now, person: true });
  if ("_tag" in result) throw result;
  return result;
}

const target = { poolId: home, accountKey: main };
const remove = { _tag: "removeMember", ...target } as const;
const add = { _tag: "addMember", ...target } as const;
const update = {
  _tag: "updateAccount",
  accountKey: main,
  name: "New",
  icon: "house",
  color: "#112233",
} as const;
const drop = { _tag: "deletePool", poolId: home, replacementPoolId: work } as const;

describe("pool book merge", () => {
  it("converges in every order and grouping, breaking stamp ties by author then text", () => {
    const one = {
      ...book,
      instances: [instance],
      pools: [{ ...pool, settings: { ...pool.settings, name: "Zoo", stamp: { at: 12, by: a } } }],
    };
    const two = {
      ...book,
      accounts: [account],
      machineDefaults: [{ ...machine, poolId: work, stamp: { at: 6, by: b } }],
      pools: [
        office,
        { ...pool, settings: { ...pool.settings, name: "Bee", stamp: { at: 12, by: b } } },
      ],
      instances: [{ ...instance, accountKey: null, stamp: { at: 9, by: a } }],
    };
    const three = {
      ...book,
      machineDefaults: [{ ...machine, poolId: other, stamp: { at: 5, by: c } }],
      pools: [{ ...pool, settings: { ...pool.settings, name: "Cat", stamp: { at: 12, by: b } } }],
      instances: [{ ...instance, environmentId: c }],
    };
    expect(mergePoolBooks(two, structuredClone(two))).toStrictEqual(two);
    const expected = {
      ...book,
      pools: [three.pools[0], office],
      machineDefaults: [two.machineDefaults[0], book.machineDefaults[1]],
      instances: [two.instances[0], three.instances[0]],
    };
    for (const [x, y, z] of [
      [one, two, three],
      [one, three, two],
      [two, one, three],
      [two, three, one],
      [three, one, two],
      [three, two, one],
    ] as const) {
      const merged = mergePoolBooks(mergePoolBooks(x, y), z);
      expect(merged).toStrictEqual(expected);
      expect(mergePoolBooks(x, mergePoolBooks(y, z))).toStrictEqual(expected);
      expect(mergePoolBooks(merged, x)).toStrictEqual(expected);
      expect(mergePoolBooks(merged, merged)).toStrictEqual(expected);
    }
  });

  it("keeps a removal against a fast keep edit and a week-old offline reorder until a person adds again", () => {
    const removed = edit(book, remove, 20, b);
    const fast = edit(
      book,
      { _tag: "setMemberKeep", ...target, keep: { ...keep, left: 15 } },
      999999999,
    );
    const offline = edit(
      book,
      { _tag: "reorderBackup", poolId: home, accountKeys: [spare, main] },
      604800000,
      c,
    );
    expect(offline.memberships).toEqual([
      { ...member, settings: { ...member.settings, order: 1, stamp: { at: 604800000, by: c } } },
      {
        ...member,
        accountKey: spare,
        settings: { ...member.settings, stamp: { at: 604800000, by: c } },
      },
    ]);
    const fastSettings = {
      ...member.settings,
      keep: { ...keep, left: 15 },
      stamp: { at: 999999999, by: a },
    };
    expect(fast.memberships[0]!.settings).toStrictEqual(fastSettings);
    for (const [copy, settings] of [
      [fast, fastSettings],
      [offline, { ...member.settings, order: 1, stamp: { at: 604800000, by: c } }],
    ] as const) {
      const merged = mergePoolBooks(copy, removed);
      expect(merged.memberships[0]).toStrictEqual({
        ...member,
        settings,
        existence: { removed: true, crossingAcceptedAt: null, stamp: { at: 20, by: b } },
      });
      const readded = edit(merged, add, 1);
      expect(mergePoolBooks(removed, readded).memberships[0]!.existence).toStrictEqual({
        removed: false,
        crossingAcceptedAt: null,
        stamp: { at: 21, by: a },
      });
    }
  });

  it("retains account and pool tombstones across newer settings and moves both defaults", () => {
    const sameOwner = { ...book, pools: [pool, { ...pool, id: work }, book.pools[2]!] };
    const deleted = edit(edit(sameOwner, { _tag: "removeAccount", accountKey: main }), drop, 11);
    const stale = edit(
      edit(book, update, 90, c),
      { _tag: "renamePool", poolId: home, name: "New" },
      90,
      c,
    );
    const merged = mergePoolBooks(deleted, stale);
    expect(merged.accounts[0]).toStrictEqual({
      ...account,
      existence: { removed: true, stamp: { by: a, at: 10 } },
      settings: { name: "New", icon: "house", color: "#112233", stamp: { at: 90, by: c } },
    });
    expect(merged.pools[0]).toStrictEqual({
      ...pool,
      existence: { removed: true, replacedBy: work, stamp: { by: a, at: 11 } },
      settings: { ...pool.settings, name: "New", stamp: { at: 90, by: c } },
    });
    expect(merged.machineDefaults).toStrictEqual(
      [a, b].map((environmentId) => ({
        ...machine,
        environmentId,
        poolId: work,
        stamp: { by: a, at: 11 },
      })),
    );
  });

  it("combines converted settings conservatively only while both times are zero", () => {
    const converted = (by: EnvironmentId, left: number, switchAutomatically: boolean) => ({
      ...book,
      pools: [
        {
          ...pool,
          settings: {
            ...pool.settings,
            switchAutomatically,
            keep: { ...keep, left },
            stamp: { at: 0, by },
          },
        },
      ],
    });
    const low = converted(c, 2, true);
    const high = converted(a, 30, true);
    const off = converted(b, 5, false);
    expect(mergePoolBooks(high, low)).toStrictEqual(converted(c, 30, true));
    expect(mergePoolBooks(low, high)).toStrictEqual(converted(c, 30, true));
    expect(mergePoolBooks(off, mergePoolBooks(low, high))).toStrictEqual(converted(c, 30, false));
    expect(mergePoolBooks(mergePoolBooks(high, off), low)).toStrictEqual(converted(c, 30, false));
    const future = {
      ...book,
      pools: [
        {
          ...pool,
          settings: { ...pool.settings, keep: { ...keep, reserve: 99 }, stamp: { at: 0, by: c } },
        },
      ],
    };
    for (const merged of [mergePoolBooks(future, high), mergePoolBooks(high, future)]) {
      expect(merged.pools[0]!.settings.keep).toStrictEqual({ ...keep, left: 30, reserve: 99 });
    }
    const changed = edit(
      edit(off, { _tag: "setPoolSwitch", poolId: home, switchAutomatically: true }, 0),
      { _tag: "setPoolKeep", poolId: home, keep: { ...keep, left: 1 } },
      0,
    );
    expect(mergePoolBooks(changed, mergePoolBooks(high, off)).pools[0]!.settings).toStrictEqual({
      ...pool.settings,
      stamp: { at: 2, by: a },
      keep: { ...keep, left: 1 },
    });
  });

  it("keeps a future field from changing the tie between two later edits", () => {
    const settings = { ...pool.settings, stamp: { at: 20, by: b } };
    const first = { ...book, pools: [{ ...pool, settings }] };
    const second = {
      ...book,
      pools: [{ ...pool, settings: { ...settings, keep: { ...keep, left: 5 } } }],
    };
    const old = {
      ...book,
      pools: [{ ...pool, settings: { ...pool.settings, keep: { ...keep, bonus: 3 } } }],
    };
    const expected = { ...settings, keep: { ...keep, left: 5, bonus: 3 } };
    expect(mergePoolBooks(mergePoolBooks(first, second), old).pools[0]!.settings).toStrictEqual(
      expected,
    );
    expect(mergePoolBooks(first, mergePoolBooks(second, old)).pools[0]!.settings).toStrictEqual(
      expected,
    );
  });

  it("does not revive fields of a cleared member override after a new one replaces it", () => {
    const previous = {
      ...book,
      memberships: [{ ...member, settings: { ...member.settings, keep: { ...keep, bonus: 3 } } }],
    };
    const clear = edit(previous, { _tag: "setMemberKeep", ...target, keep: null });
    expect(clear.memberships[0]!.settings).toStrictEqual({
      ...member.settings,
      keep: null,
      stamp: { at: 10, by: a },
    });
    const next = edit(clear, { _tag: "setMemberKeep", ...target, keep: { ...keep, left: 7 } });
    const expected = { ...member.settings, keep: { ...keep, left: 7 }, stamp: { at: 11, by: a } };
    expect(
      mergePoolBooks(mergePoolBooks(previous, clear), next).memberships[0]!.settings,
    ).toStrictEqual(expected);
    expect(
      mergePoolBooks(previous, mergePoolBooks(clear, next)).memberships[0]!.settings,
    ).toStrictEqual(expected);
  });

  it("saves future fields even when older software wins the stamp", () => {
    const codec = Schema.toCodecJson(AccountPoolBook);
    const future = {
      ...book,
      extra: [1],
      instances: [{ ...instance, extra: true }],
      accounts: [{ ...account, extra: 2, settings: { ...account.settings, extra: 3 } }],
      memberships: [{ ...member, existence: { ...member.existence, extra: 4 } }],
      pools: [
        {
          ...pool,
          settings: {
            ...pool.settings,
            stamp: { ...stamp, extra: 5 },
            keep: { ...keep, extra: 6 },
            extra: { nested: true },
          },
        },
      ],
      machineDefaults: [{ ...machine, extra: 7 }],
    };
    const old = { ...book, instances: [{ ...instance, stamp: { at: 5, by: b } }] };
    const newer = edit(edit(edit(old, update), remove), {
      _tag: "setPoolKeep",
      poolId: home,
      keep: { ...keep, left: 8 },
    });
    const decoded = Schema.decodeSync(codec)(future);
    for (const merged of [mergePoolBooks(decoded, newer), mergePoolBooks(newer, decoded)]) {
      const saved = Schema.encodeSync(codec)(
        edit(merged, { _tag: "renamePool", poolId: home, name: "Renamed" }),
      );
      expect(saved).toStrictEqual({
        ...book,
        extra: [1],
        instances: [{ ...old.instances[0], extra: true }],
        accounts: [
          {
            ...account,
            extra: 2,
            settings: {
              name: "New",
              icon: "house",
              color: "#112233",
              stamp: { at: 10, by: a },
              extra: 3,
            },
          },
          ...book.accounts.slice(1),
        ],
        memberships: [
          {
            ...member,
            existence: {
              removed: true,
              crossingAcceptedAt: null,
              stamp: { at: 10, by: a },
              extra: 4,
            },
          },
          book.memberships[1],
        ],
        pools: [
          {
            ...pool,
            settings: {
              ...pool.settings,
              name: "Renamed",
              stamp: { at: 11, by: a, extra: 5 },
              keep: { ...keep, left: 8, extra: 6 },
              extra: { nested: true },
            },
          },
          ...book.pools.slice(1),
        ],
        machineDefaults: [{ ...machine, extra: 7 }, book.machineDefaults[1]],
      });
    }
  });
});

describe("pool edits", () => {
  const cross = { ...add, accountKey: company } as const;
  const signedIn = { ...book, instances: [instance] };
  const different = { ...book, accounts: [{ ...account, provider: "claudeAgent" as const }] };
  const defaults = {
    _tag: "setMachineDefault",
    poolId: home,
    provider: "codex",
    environmentId: b,
  } as const;
  const refusals: ReadonlyArray<{
    name: string;
    input?: AccountPoolBook;
    change: AccountPoolEdit;
    reason: AccountPoolError["reason"];
    person?: boolean;
  }> = [
    {
      name: "agent with crossing consent",
      change: { ...cross, crossingAccepted: true },
      person: false,
      reason: "personRequired",
    },
    {
      name: "changing the provider on recreation",
      change: { _tag: "createPool", poolId: home, name: "Name", provider: "claudeAgent" },
      reason: "providerMismatch",
    },
    {
      name: "updating a missing account",
      change: { ...update, accountKey: AccountKey.make("missing") },
      reason: "accountNotFound",
    },
    { name: "agent", change: remove, person: false, reason: "personRequired" },
    { name: "company into personal", change: cross, reason: "crossingNotAccepted" },
    {
      name: "personal into company",
      change: { ...add, poolId: work, crossingAccepted: false },
      reason: "crossingNotAccepted",
    },
    {
      name: "different companies",
      change: { ...cross, poolId: work },
      input: { ...book, accounts: [{ ...account, key: company, owner: "org:other" }] },
      reason: "crossingNotAccepted",
    },
    {
      name: "no replacement",
      change: { _tag: "deletePool", poolId: home },
      reason: "replacementRequired",
    },
    {
      name: "missing replacement",
      change: { ...drop, replacementPoolId: missing },
      reason: "replacementRequired",
    },
    {
      name: "same replacement",
      change: { ...drop, replacementPoolId: home },
      reason: "replacementRequired",
    },
    {
      name: "removed replacement",
      change: drop,
      input: {
        ...book,
        pools: [pool, { ...pool, id: work, existence: { ...pool.existence, removed: true } }],
      },
      reason: "replacementRequired",
    },
    {
      name: "wrong replacement provider",
      change: { ...drop, replacementPoolId: other },
      reason: "replacementRequired",
    },
    {
      name: "sign-in on another machine",
      input: signedIn,
      change: { _tag: "removeAccount", accountKey: main },
      reason: "stillSignedIn",
    },
    { name: "missing pool", change: { ...add, poolId: missing }, reason: "poolNotFound" },
    {
      name: "missing account",
      change: { ...add, accountKey: AccountKey.make("absent") },
      reason: "accountNotFound",
    },
    {
      name: "removed account",
      input: { ...book, accounts: [{ ...account, existence: { ...existence, removed: true } }] },
      change: add,
      reason: "accountNotFound",
    },
    {
      name: "removed pool",
      input: { ...book, pools: [{ ...pool, existence: { ...pool.existence, removed: true } }] },
      change: add,
      reason: "poolNotFound",
    },
    {
      name: "different account provider",
      input: different,
      change: add,
      reason: "providerMismatch",
    },
    {
      name: "different default provider",
      change: { ...defaults, poolId: other },
      reason: "providerMismatch",
    },
    {
      name: "missing membership",
      change: { _tag: "setMemberBackup", ...target, poolId: work, backup: false },
      reason: "accountNotFound",
    },
  ];
  it.each(refusals)("refuses $name with $reason", ({ change, input, person = true, reason }) => {
    const result = applyPoolEdit(input ?? book, change, { ...context, person });
    expect(result).toBeInstanceOf(AccountPoolError);
    expect(result).toMatchObject({ reason });
  });

  it.each([
    { from: "personal", to: "org:team" },
    { from: "personal", to: null },
    { from: null, to: "personal" },
  ])("replaces a $from pool only with one of the same owner, not $to", ({ from, to }) => {
    const owned = (owner: string | null) => ({ ...pool, settings: { ...pool.settings, owner } });
    const replacedBy = (owner: string | null) =>
      applyPoolEdit(
        { ...book, pools: [owned(from), { ...owned(owner), id: work }] },
        drop,
        context,
      );
    expect(replacedBy(to)).toMatchObject({ reason: "replacementRequired" });
    expect(replacedBy(from)).toHaveProperty("pools.0.existence.replacedBy", work);
  });

  it("creates a pool, takes its first owner's identity and changes only the selected machine default", () => {
    expect(emptyPoolBook()).toStrictEqual({
      version: 1,
      accounts: [],
      pools: [],
      memberships: [],
      machineDefaults: [],
      instances: [],
    });
    const created = edit(
      { ...book, pools: [pool] },
      { _tag: "createPool", poolId: work, provider: "codex", name: "Team" },
    );
    expect(created.pools[1]).toStrictEqual({
      ...pool,
      id: work,
      existence: { ...pool.existence, stamp: { at: 10, by: a } },
      settings: { ...pool.settings, name: "Team", owner: null, stamp: { at: 10, by: a } },
    });
    const added = edit(created, { ...cross, poolId: work });
    expect(added.pools[1]!.settings.owner).toBe("org:team");
    expect(added.memberships[2]).toStrictEqual({
      poolId: work,
      accountKey: company,
      existence: { removed: false, crossingAcceptedAt: null, stamp: { at: 10, by: a } },
      settings: { backup: false, order: 0, keep: null, stamp: { at: 10, by: a } },
    });
    expect(edit(added, { ...defaults, poolId: work }).machineDefaults).toStrictEqual([
      machine,
      { ...machine, environmentId: b, poolId: work, stamp: { at: 10, by: a } },
    ]);
  });

  it("keeps a pool's owner when a newer rename made without it wins the merge", () => {
    const empty = {
      ...book,
      pools: [{ ...pool, settings: { ...pool.settings, owner: null } }],
      memberships: [],
    };
    const add = { _tag: "addMember", poolId: home } as const;
    const added = edit(empty, { ...add, accountKey: main });
    const renamed = edit(empty, { _tag: "renamePool", poolId: home, name: "Renamed" }, 20, b);
    const later = edit(
      empty,
      { _tag: "setPoolSwitch", poolId: home, switchAutomatically: false },
      5,
    );
    const merges = [
      mergePoolBooks(added, renamed),
      mergePoolBooks(renamed, added),
      mergePoolBooks(mergePoolBooks(added, later), renamed),
      mergePoolBooks(added, mergePoolBooks(later, renamed)),
    ];
    for (const merged of merges) {
      expect(merged.pools[0]!.settings).toMatchObject({ name: "Renamed", owner: "personal" });
    }
    const result = applyPoolEdit(merges[0]!, { ...add, accountKey: company }, context);
    expect(result).toMatchObject({ reason: "crossingNotAccepted" });
  });

  it("keeps a converted pool's name over a machine that had none, in any merge order", () => {
    const converted = (name: string | null, by: typeof a) => {
      const stamped = { at: 0, by };
      return {
        ...book,
        pools: [{ ...pool, settings: { ...pool.settings, name, stamp: stamped } }],
      };
    };
    const mine = converted("Mine", a);
    const theirs = converted("Theirs", b);
    const none = converted(null, c);
    for (const merged of [mergePoolBooks(mine, none), mergePoolBooks(none, mine)]) {
      expect(merged.pools[0]!.settings.name).toBe("Mine");
    }
    const left = mergePoolBooks(mergePoolBooks(none, mine), theirs);
    const right = mergePoolBooks(none, mergePoolBooks(mine, theirs));
    expect(left.pools[0]!.settings).toStrictEqual(right.pools[0]!.settings);
  });

  it("deletes within an owner without consent, leaving unrelated defaults alone", () => {
    const unrelated = { ...machine, poolId: other, provider: "claudeAgent" as const };
    const input = {
      ...book,
      pools: [pool, { ...pool, id: work }],
      machineDefaults: [machine, unrelated],
    };
    expect(edit(input, drop).machineDefaults).toStrictEqual([
      { ...machine, poolId: work, stamp: { at: 10, by: a } },
      unrelated,
    ]);
  });

  it("records consent on a company member, last in Backup with 30 percent kept", () => {
    const added = edit(book, { ...cross, crossingAccepted: true });
    expect(added.memberships[2]).toStrictEqual({
      poolId: home,
      accountKey: company,
      existence: { removed: false, crossingAcceptedAt: 10, stamp: { at: 10, by: a } },
      settings: {
        backup: true,
        order: 2,
        keep: { _tag: "percent", left: 30 },
        stamp: { at: 10, by: a },
      },
    });
    const promoted = edit(added, {
      _tag: "setMemberBackup",
      poolId: home,
      accountKey: company,
      backup: false,
    });
    expect(promoted.memberships[2]).toStrictEqual({
      poolId: home,
      accountKey: company,
      existence: { removed: false, crossingAcceptedAt: 10, stamp: { at: 10, by: a } },
      settings: {
        backup: false,
        order: 2,
        keep: { _tag: "percent", left: 30 },
        stamp: { at: 11, by: a },
      },
    });
  });

  it("keeps the place and keep amount of an existing Backup member on a repeated add", () => {
    const settings = { backup: true, order: 4, keep: { ...keep, left: 18 }, stamp };
    const input = { ...book, memberships: [{ ...member, settings }] };
    expect(edit(input, { ...add, backup: false, keep: null }).memberships).toStrictEqual([
      { ...member, settings },
    ]);
  });

  it("puts a member moved into Backup after those already there", () => {
    const first = { ...member, settings: { ...member.settings, backup: false } };
    const second = { ...member, accountKey: spare };
    const moved = edit(
      { ...book, memberships: [first, second] },
      { _tag: "setMemberBackup", ...target, backup: true },
    );
    expect(moved.memberships.map((row) => row.settings.order)).toStrictEqual([1, 0]);
  });

  it("keeps API credit in Backup even after a promotion request", () => {
    const credit = { ...account, kind: "apiCredit" as const };
    const added = edit(
      { ...book, accounts: [credit], memberships: [] },
      { ...add, backup: false, keep: { _tag: "dollarsPerDay", dollars: 5 } },
    );
    expect(added.memberships[0]!.settings).toStrictEqual({
      backup: true,
      order: 0,
      keep: { _tag: "dollarsPerDay", dollars: 5 },
      stamp: { at: 10, by: a },
    });
    expect(
      edit(added, { _tag: "setMemberBackup", ...target, backup: false }).memberships[0]!.settings
        .backup,
    ).toBe(true);
  });
});
