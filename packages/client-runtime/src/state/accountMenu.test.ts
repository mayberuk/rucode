import type {
  AccountPoolBook,
  PoolBookAccount,
  PoolBookMembership,
} from "@t3tools/contracts/accountPools";
import type { ThreadAccountChoice } from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey, type AccountSignIn } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageAccountReading } from "@t3tools/contracts/usageLedger";
import { planPoolTurn, type PoolTurnInput } from "@t3tools/shared/accountPools";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { accountMenuModel, modelAccountLine, modelPickRow } from "./accountMenu.ts";
import { threadAccountNotice } from "./accountNotices.ts";

const now = DateTime.makeUnsafe("2026-12-26T12:00:00Z");
const reset = DateTime.add(now, { hours: 5 });
const environmentId = EnvironmentId.make("laptop");
const stamp = { by: environmentId, at: 1 };
const poolId = AccountPoolKey.make("1");
const office = AccountPoolKey.make("2");
const home = AccountKey.make("a");
const spare = AccountKey.make("b");
const work = AccountKey.make("c");
const instance = (key: AccountKey) => ProviderInstanceId.make(key);
const account = (key: AccountKey, name: string, owner = "personal"): PoolBookAccount => ({
  key,
  provider: "claudeAgent",
  kind: "plan",
  owner,
  existence: { removed: false, stamp },
  settings: { name, icon: "house", color: "#aaaaaa", stamp },
});
const member = (accountKey: AccountKey, backup = false): PoolBookMembership => ({
  accountKey,
  poolId,
  existence: { removed: false, crossingAcceptedAt: null, stamp },
  settings: { backup, order: 0, keep: backup ? { _tag: "percent", left: 10 } : null, stamp },
});
const book: AccountPoolBook = {
  version: 1,
  accounts: [account(home, "Home"), account(spare, "Spare"), account(work, "Acme", "org:acme")],
  pools: [
    {
      id: poolId,
      provider: "claudeAgent",
      existence: { removed: false, replacedBy: null, stamp },
      settings: {
        name: "Personal",
        owner: "personal",
        switchAutomatically: true,
        keep: { _tag: "percent", left: 2 },
        stamp,
      },
    },
  ],
  memberships: [member(home), member(spare, true)],
  machineDefaults: [{ environmentId, provider: "claudeAgent", poolId, stamp }],
  instances: [],
};
const signIn = (
  accountKey: AccountKey,
  status: AccountSignIn["status"] = "signedIn",
): AccountSignIn => ({
  accountKey,
  instanceId: instance(accountKey),
  origin: "addAccount",
  status,
  mismatchKind: null,
  observedAccountKey: accountKey,
  loginExpiresAt: null,
  boundaryOverride: false,
  eligibleForAutomatic: true,
  checkedAt: now,
});
const reading = (accountKey: AccountKey, usedPercent: number): UsageAccountReading => ({
  accountKey,
  providerInstanceIds: [instance(accountKey)],
  activeSessions: 0,
  lastReadingAt: now,
  limitedUntil: null,
  windows: [
    {
      windowId: "seven_day",
      kind: "weekly",
      label: "Week",
      usedPercent,
      resetsAt: reset,
      windowDurationMins: 10080,
      observedAt: now,
      stale: false,
      pointsPerHour: null,
      pace: null,
      runsOutAt: null,
      unusedAtResetPercent: null,
    },
  ],
});
const input: PoolTurnInput = {
  environmentId,
  book,
  provider: "claudeAgent",
  signIns: [signIn(home), signIn(spare), signIn(work)],
  readings: [reading(home, 40), reading(spare, 20)],
  model: "opus",
  turnedOff: new Set(),
  withoutModel: new Set(),
  withoutMemory: new Set(),
  now,
  thread: {},
  currentAccountKey: home,
  projectPoolId: null,
  parentPoolId: null,
  choiceMadeAt: null,
  lastRunEndedAt: now,
  backgroundWork: false,
  midTurnLimit: null,
};
const picked = { _tag: "picked", accountKey: spare } as const;
const pinned = { _tag: "pinned", accountKey: spare } as const;
function menu(
  changes: Partial<PoolTurnInput> & { preview?: ThreadAccountChoice; draft?: boolean } = {},
) {
  const result = accountMenuModel({ ...input, ...changes });
  if (result._tag !== "ready") throw new Error(result._tag);
  return result;
}

describe("accountMenuModel", () => {
  it.each([
    [89, "picked", 10],
    [90, "spendKept", 10],
    [91, "spendKept", 9],
  ] as const)(
    "previews a pick at %i%% used without changing the confirmed choice",
    (used, tag, percent) => {
      const readings = [reading(spare, used)];
      const expected = { _tag: tag, accountKey: spare, percent };
      const preview = menu({ preview: picked, readings });
      expect(preview.bottomLine).toEqual(expected);
      expect(preview.choice).toEqual({ _tag: "automatic" });
      const accountChoice = tag === "spendKept" ? { ...picked, spendKept: true as const } : picked;
      expect(menu({ thread: { accountChoice }, readings }).bottomLine).toEqual(expected);
    },
  );

  it("gives a thread in an empty pool no account, whatever it last ran on", () => {
    const result = menu({ book: { ...book, memberships: [] } });
    expect(result.details).toMatchObject({ account: null, afterThat: null });
  });

  it("returns to Automatic when a stored pick reaches its keep amount", () => {
    const readings = [reading(spare, 90)];
    const result = menu({ currentAccountKey: spare, thread: { accountChoice: picked }, readings });
    expect(result).toMatchObject({
      automaticChecked: true,
      pin: null,
      nextAccountKey: home,
      details: { account: home },
      bottomLine: { _tag: "runsNow", accountKey: home },
    });
    expect(result.sections.flatMap((s) => s.rows.map((r) => r.mark))).toEqual([
      "nextTurn",
      null,
      null,
    ]);
    expect(menu({ thread: { accountChoice: pinned }, readings }).pin?.choice).toEqual({
      ...picked,
      spendKept: true,
    });
  });

  it("uses the default percentage for a plan with a dollar keep or outside this pool", () => {
    const pool = book.pools[0]!;
    const settings = { ...pool.settings, keep: { _tag: "dollarsPerDay", dollars: 7 } as const };
    const result = menu({
      book: { ...book, pools: [{ ...pool, settings }] },
      preview: { _tag: "picked", accountKey: home },
    });
    expect(result.bottomLine).toEqual({ _tag: "picked", accountKey: home, percent: 2 });
    expect(
      menu({ readings: [reading(work, 98)], preview: { _tag: "picked", accountKey: work } })
        .bottomLine,
    ).toEqual({ _tag: "spendKept", accountKey: work, percent: 2 });
  });

  it("uses the tightest current window for a pick and ignores other models and old periods", () => {
    const weekly = reading(home, 25);
    const window = weekly.windows[0]!;
    const readings = [
      {
        ...weekly,
        windows: [
          window,
          { ...window, windowId: "five_hour", kind: "session" as const, usedPercent: 99 },
          { ...window, windowId: "seven_day_fable", usedPercent: 100 },
          { ...window, windowId: "primary", usedPercent: 100, resetsAt: now },
        ],
      },
    ];
    expect(menu({ readings, preview: { _tag: "picked", accountKey: home } }).bottomLine).toEqual({
      _tag: "spendKept",
      accountKey: home,
      percent: 1,
    });
  });

  it("marks the planned account separately from Automatic and reports the draft's pool source", () => {
    const result = menu({ currentAccountKey: null, projectPoolId: poolId });
    expect(result.automaticChecked).toBe(true);
    expect(result.pin).toBeNull();
    expect(
      result.sections.map(({ _tag, rows }) => [
        _tag,
        rows.map((row) => [row.accountKey, row.mark]),
      ]),
    ).toEqual([
      ["pool", [[home, "nextTurn"]]],
      ["backup", [[spare, null]]],
      ["outside", [[work, null]]],
    ]);
    expect(result.details).toEqual({
      account: home,
      afterThat: { _tag: "next", accountKey: spare },
      pool: { poolId, from: "project", name: "Personal" },
    });
    expect(result.bottomLine).toEqual({ _tag: "next", accountKey: spare });
  });

  it.each([
    [picked, "picked", false, pinned, { _tag: "picked", accountKey: spare, percent: 10 }],
    [pinned, "pinned", true, picked, { _tag: "pinned", accountKey: spare }],
  ] as const)("toggles the pin on a %o account", (choice, mark, checked, next, line) => {
    const result = menu({ thread: { accountChoice: choice } });
    expect(result.automaticChecked).toBe(false);
    expect(result.sections.flatMap((s) => s.rows.map((r) => r.mark))).toEqual([null, mark, null]);
    expect(result.pin).toEqual({ accountKey: spare, checked, choice: next });
    expect(result.bottomLine).toEqual(line);
    expect(result.details.account).toBe(spare);
  });

  it("shows when a primary account returns while on Backup and still honours a legacy return", () => {
    const result = menu({ currentAccountKey: spare, readings: [reading(home, 98)] });
    expect(result.bottomLine).toEqual({ _tag: "backTo", accountKey: home, at: reset });
    const thread = {
      accountMode: { _tag: "returnAtReset", accountKey: spare, at: reset },
    } as const;
    expect(menu({ thread }).bottomLine).toEqual({ _tag: "backTo", accountKey: spare, at: reset });
    for (const currentAccountKey of [home, spare]) {
      expect(
        menu({
          currentAccountKey,
          thread: { accountMode: { _tag: "returnAtReset", accountKey: home, at: now } },
        }),
      ).toMatchObject({
        choice: { _tag: "automatic" },
        bottomLine: { _tag: "runsNow", accountKey: home },
      });
    }
  });

  describe("when every other account is used up", () => {
    const at = (hours: number) => DateTime.add(now, { hours });
    const used = (key: AccountKey, usedPercent: number, resetsAt: DateTime.Utc) => {
      const row = reading(key, usedPercent);
      return { ...row, windows: row.windows.map((window) => ({ ...window, resetsAt })) };
    };
    const second = AccountKey.make("d");
    const pool = {
      ...book,
      accounts: [...book.accounts, account(second, "Second")],
      memberships: [...book.memberships, member(second)],
    };
    const signIns = [...input.signIns, signIn(second)];

    it.each([
      { name: "a backup", spareBack: 1, secondBack: 3, next: spare, back: 1 },
      { name: "a primary before a backup", spareBack: 2, secondBack: 2, next: second, back: 2 },
    ])("names $name that is back before this one's reset", ({ spareBack, secondBack, ...then }) => {
      const readings = [
        used(home, 40, at(120)),
        used(spare, 100, at(spareBack)),
        used(second, 100, at(secondBack)),
      ];
      const line = { _tag: "nextBack", accountKey: then.next, at: at(then.back) };
      const result = menu({ book: pool, signIns, readings });
      expect(result.bottomLine).toEqual(line);
      expect(result.details.afterThat).toEqual(line);
      const later = planPoolTurn({
        ...input,
        book: pool,
        signIns,
        readings: [used(home, 100, at(120)), ...readings.slice(1)],
        now: at(then.back),
      });
      expect(later).toMatchObject({ _tag: "move", to: { accountKey: then.next } });
    });

    it.each([
      { name: "this one is back first", own: 1, other: 3, status: "signedIn" },
      { name: "the other is signed out", own: 120, other: 1, status: "signedOut" },
      { name: "the other's sign-in is unchecked", own: 120, other: 1, status: "unknown" },
    ] as const)("waits for this account when $name", ({ own, other, status }) => {
      const result = menu({
        signIns: [signIn(home), signIn(spare, status)],
        readings: [used(home, 40, at(own)), used(spare, 100, at(other))],
      });
      expect(result.bottomLine).toEqual({ _tag: "waitsAfterThis", accountKey: home });
    });
  });

  it("keeps a temporarily blocked pick but shows where the turn runs", () => {
    const result = menu({
      thread: { accountChoice: picked },
      withoutModel: new Set([instance(spare)]),
    });
    expect(result.choice).toEqual(picked);
    expect(result.details).toMatchObject({
      account: home,
      afterThat: { _tag: "waitsAfterThis", accountKey: home },
    });
  });

  it("shows the current wait for Automatic on threads, drafts and previews", () => {
    const thread = { accountChoice: pinned };
    const preview = { _tag: "automatic" } as const;
    expect(menu({ thread, preview }).bottomLine).toEqual({ _tag: "runsNow", accountKey: home });
    const waiting = {
      _tag: "wait",
      wait: { reason: "signedOut", accountKey: null, until: null, canSpendKept: false },
    };
    expect(menu({ thread, preview, signIns: [] }).bottomLine).toEqual(waiting);
    expect(menu({ signIns: [] }).bottomLine).toEqual(waiting);
    expect(menu({ signIns: [], currentAccountKey: null }).bottomLine).toEqual(waiting);
  });

  it.each([
    ["limited", { readings: [reading(spare, 100)] }],
    ["accountNotFound", { book: { ...book, accounts: book.accounts.slice(0, 1) } }],
  ] as const)("never promises a pick that is unavailable due to %s", (reason, change) => {
    expect(menu({ ...change, preview: picked }).bottomLine).toMatchObject({
      _tag: "unavailable",
      accountKey: spare,
      reason,
    });
  });

  const answer = {
    target: { _tag: "account", accountKey: work },
    fromOwner: "personal",
    toOwner: "org:acme",
  } as const;
  it("requires an exact yes for an outside company account and sends nothing on cancel", () => {
    const outside = menu().sections[2]!.rows[0]!;
    expect(outside.crossing).toEqual({
      warning: "companyInThread",
      accountKey: work,
      poolId,
      answer,
      cancel: null,
    });
    expect(
      menu({ thread: { acceptedCrossings: [{ ...answer, at: now }] } }).sections[2]!.rows[0]!
        .crossing,
    ).toBeNull();
    expect(
      menu({ thread: { acceptedCrossings: [{ ...answer, toOwner: "org:old", at: now }] } })
        .sections[2]!.rows[0]!.crossing?.answer,
    ).toEqual(answer);
  });

  it("asks about a draft's pool against its default, not the pool picked before", () => {
    const pool = book.pools[0]!;
    const second = AccountPoolKey.make("3");
    const company = { ...pool.settings, owner: "org:acme" };
    const picked = { fromOwner: "personal", toOwner: "org:acme" };
    const result = menu({
      draft: true,
      projectPoolId: poolId,
      currentAccountKey: null,
      book: {
        ...book,
        pools: [
          ...book.pools,
          { ...pool, id: office, settings: company },
          { ...pool, id: second, settings: company },
        ],
      },
      thread: {
        accountPool: { poolId: office, from: "thread" },
        acceptedCrossings: [{ ...picked, target: { _tag: "pool", poolId: office }, at: now }],
      },
    });
    const crossingOf = (id: AccountPoolKey) =>
      result.pools.find((row) => row.poolId === id)!.crossing;
    expect(crossingOf(second)?.answer).toEqual({
      ...picked,
      target: { _tag: "pool", poolId: second },
    });
    expect(crossingOf(second)?.poolId).toBe(poolId);
    expect(crossingOf(poolId)).toBeNull();
    expect(crossingOf(office)).toBeNull();
  });

  it("distinguishes the pool and personal account when leaving a company pool", () => {
    const pool = book.pools[0]!;
    const result = menu({
      book: {
        ...book,
        pools: [
          ...book.pools,
          { ...pool, id: office, settings: { ...pool.settings, owner: "org:acme" } },
        ],
      },
      thread: { accountPool: { poolId: office, from: "parent" } },
    });
    const crossing = { fromOwner: "org:acme", toOwner: "personal" };
    expect(result.pools[0]!.crossing).toEqual({
      warning: "personalToCompany",
      poolId: office,
      accountKey: null,
      answer: { ...crossing, target: { _tag: "pool", poolId } },
      cancel: null,
    });
    expect(result.sections[0]!.rows[0]!.crossing).toEqual({
      warning: "personalToCompany",
      poolId: office,
      accountKey: home,
      answer: { ...crossing, target: { _tag: "account", accountKey: home } },
      cancel: null,
    });
    expect(result.sections[0]!.rows[2]!.crossing).toBeNull();
  });

  it("honours a membership acceptance and does not ask again", () => {
    const row = member(work, true);
    const result = menu({
      book: {
        ...book,
        memberships: [
          member(home),
          { ...row, existence: { ...row.existence, crossingAcceptedAt: 1 } },
        ],
      },
    });
    expect(result.sections[1]!.rows[0]!.crossing).toBeNull();
  });

  it.each([
    ["signedOut", "signedOut", "signIn"],
    ["expired", "signedOut", "signIn"],
    ["mismatch", "otherLogin", "signIn"],
    ["unknown", "checking", "retry"],
  ] as const)("explains a %s login and its fix", (status, reason, fix) => {
    const result = menu({ signIns: [signIn(home), signIn(spare, status)] });
    expect(result.sections[1]!.rows[0]).toMatchObject({
      accountKey: spare,
      reason,
      fix,
      selectable: false,
    });
    expect(result.sections[2]!.rows[0]).toMatchObject({
      accountKey: work,
      reason: "signedOut",
      fix: "signIn",
      selectable: false,
    });
    expect(result.showChip).toBe(false);
  });

  it.each([
    ["keepReached", spare, "useLast", true, reset, { readings: [reading(spare, 90)] }],
    ["limited", work, "wait", false, reset, { readings: [reading(work, 100)] }],
    [
      "modelMissing",
      spare,
      "chooseModel",
      false,
      null,
      { withoutModel: new Set([instance(spare)]) },
    ],
    ["notAllowedHere", work, "settings", false, null, { turnedOff: new Set([instance(work)]) }],
    ["memoryUnavailable", spare, "retry", false, null, { withoutMemory: new Set([spare]) }],
    [
      "kindUnsupported",
      work,
      null,
      false,
      null,
      {
        book: {
          ...book,
          accounts: [...book.accounts.slice(0, 2), { ...book.accounts[2]!, kind: "apiCredit" }],
        },
      },
    ],
  ] as const)(
    "shows the fix and pick eligibility for %s",
    (reason, accountKey, fix, selectable, backAt, changes) => {
      const rows = menu(changes).sections.flatMap((section) => section.rows);
      expect(rows.find((row) => row.accountKey === accountKey)).toMatchObject({
        reason,
        fix,
        selectable,
        backAt,
      });
    },
  );

  it("hides the chip only with one usable account and no pool choice", () => {
    const pool = book.pools[0]!;
    const one = { signIns: [signIn(home)] };
    expect(menu(one).showChip).toBe(false);
    expect(
      menu({ ...one, thread: { accountChoice: { _tag: "pinned", accountKey: home } } }),
    ).toMatchObject({ showChip: true, pin: { accountKey: home, checked: true } });
    expect(
      menu({
        signIns: [signIn(home), signIn(spare)],
        readings: [reading(spare, 100)],
        thread: { accountChoice: pinned },
      }).showChip,
    ).toBe(true);
    expect(
      menu({ ...one, book: { ...book, pools: [pool, { ...pool, id: office }] } }).showChip,
    ).toBe(true);
    expect(
      menu({ ...one, book: { ...book, pools: [pool, { ...pool, id: office, provider: "codex" }] } })
        .showChip,
    ).toBe(false);
    expect(menu().showChip).toBe(true);
    expect(menu({ signIns: [] }).showChip).toBe(true);
  });

  it("offers only Add account when all provider accounts are removed or unrelated", () => {
    const first = book.accounts[0]!;
    const accounts = [
      { ...first, existence: { removed: true, stamp } },
      { ...account(work, "Other"), provider: "codex" as const },
    ];
    expect(accountMenuModel({ ...input, book: { ...book, accounts } })).toEqual({
      _tag: "empty",
      actions: ["addAccount"],
    });
  });
});

describe("modelAccountLine", () => {
  it("names no move for a started thread with no recorded pool", () => {
    const signedOut = {
      ...input,
      draft: false,
      signIns: [signIn(home, "signedOut"), signIn(spare)],
    };
    const facts = { ...signedOut, conversation: null, shortenedSinceLastTurn: false };
    expect(modelAccountLine(signedOut)).toEqual({ _tag: "current", accountKey: home });
    expect(threadAccountNotice(facts)).toEqual({ _tag: "ready", banner: null });
    const recorded = { thread: { accountPool: { poolId, from: "thread" as const } } };
    expect(modelAccountLine({ ...signedOut, ...recorded })).toMatchObject({ accountKey: spare });
    expect(threadAccountNotice({ ...facts, ...recorded })).toMatchObject({
      banner: { to: spare },
    });
  });

  const withoutModel = new Set([instance(home)]);
  it("names the backup only for a model that has to move", () => {
    expect(modelAccountLine(input)).toEqual({ _tag: "current", accountKey: home });
    expect(modelAccountLine({ ...input, withoutModel })).toEqual({
      _tag: "runsOn",
      accountKey: spare,
      name: "Spare",
    });
  });

  it("does not send a pinned model to a capable spare", () => {
    const thread = { accountMode: { _tag: "pinned", accountKey: home } } as const;
    expect(modelAccountLine({ ...input, thread, withoutModel })).toMatchObject({
      _tag: "unavailable",
      wait: { reason: "modelMissing", accountKey: home },
      pinned: true,
      name: "Home",
      model: "opus",
    });
  });

  it("judges a row on another account as picking it, not against the pin it ends", () => {
    const thread = { accountChoice: { _tag: "pinned", accountKey: home } } as const;
    const missing = { ...input, thread, withoutModel: new Set([instance(home)]) };
    expect(modelAccountLine(missing)).toMatchObject({ _tag: "unavailable", pinned: true });
    expect(modelAccountLine({ ...missing, instanceId: instance(spare) })).toMatchObject({
      _tag: "runsOn",
      accountKey: spare,
    });
  });

  it("checks the pin even before the thread has moved to it", () => {
    expect(
      modelAccountLine({
        ...input,
        thread: { accountChoice: pinned, accountMode: { _tag: "automatic" } },
        withoutModel: new Set([instance(spare)]),
      }),
    ).toMatchObject({
      _tag: "unavailable",
      wait: { reason: "modelMissing", accountKey: spare },
      pinned: true,
      name: "Spare",
      model: "opus",
    });
  });

  it("distinguishes a missing model across the pool from a pin", () => {
    expect(
      modelAccountLine({ ...input, withoutModel: new Set([instance(home), instance(spare)]) }),
    ).toMatchObject({
      _tag: "unavailable",
      wait: { reason: "modelMissing", accountKey: null },
      pinned: false,
      name: null,
      model: "opus",
    });
  });
});

it.each([
  ["loading", "readingsLoading", []],
  ["failed", "readingsFailed", ["retry"]],
  ["unknown", "editOutcomeUnknown", ["retry"]],
] as const)("keeps the last confirmed choice while %s", (state, reason, actions) => {
  const pending = { ...input, thread: { accountChoice: pinned }, state };
  const expected = { _tag: state, currentAccountKey: home, choice: pinned, reason, actions };
  expect(accountMenuModel({ ...pending, preview: { _tag: "automatic" } })).toEqual(expected);
  expect(modelAccountLine(pending)).toEqual(expected);
  expect(accountMenuModel({ ...pending, state: "ready" })).toMatchObject({
    _tag: "ready",
    choice: pinned,
    bottomLine: { _tag: "pinned", accountKey: spare },
  });
});

describe("modelPickRow", () => {
  const pick = (accountKey: AccountKey, changes: Partial<PoolTurnInput> = {}) =>
    modelPickRow(menu(changes), { ...input, ...changes }, instance(accountKey));
  const onHome = { thread: { accountChoice: { _tag: "pinned", accountKey: home } } } as const;

  it.each(["pinned", "picked"] as const)(
    "replaces a %s account with the one whose model a person picks",
    (tag) => {
      const row = pick(spare, { thread: { accountChoice: { _tag: tag, accountKey: home } } });
      expect(row?.choice).toEqual({ _tag: "picked", accountKey: spare });
      // The planner then leaves the message on the account it names.
      expect(
        planPoolTurn({
          ...input,
          thread: { accountChoice: row!.choice },
          currentAccountKey: spare,
        }),
      ).toEqual({ _tag: "stay" });
    },
  );

  it("leaves the choice alone for the same account, Automatic and an account it cannot offer", () => {
    expect(pick(home, onHome)).toBeNull();
    expect(pick(spare)).toBeNull();
    expect(pick(spare, { ...onHome, signIns: [signIn(home), signIn(spare, "signedOut")] })).toBe(
      null,
    );
  });

  it("carries the company question instead of answering it", () => {
    expect(pick(work, onHome)?.crossing?.answer).toEqual(
      menu().sections[2]!.rows[0]!.crossing?.answer,
    );
  });
});
