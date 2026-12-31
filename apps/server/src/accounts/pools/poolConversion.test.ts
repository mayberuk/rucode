import { AccountPoolBook } from "@t3tools/contracts/accountPools";
import { DEFAULT_ACCOUNT_SWITCHING_SETTINGS } from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey, type AccountRegistryEntry } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettings } from "@t3tools/contracts/settings";
import { mergePoolBooks } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import type { Registry } from "../AccountRegistryStore.ts";
import { convertToPools, type PoolConversionInput } from "./poolConversion.ts";

const decodeSettings = Schema.decodeSync(ServerSettings);
const decodeBook = Schema.decodeSync(AccountPoolBook);
const personal = AccountPoolKey.make("claudeAgent:personal");
const company = AccountPoolKey.make("claudeAgent:org:studio");
const codex = AccountPoolKey.make("codex:personal");
const updatedAt = DateTime.makeUnsafe(12345);
const first: AccountRegistryEntry = {
  key: AccountKey.make("first"),
  label: "Home",
  icon: "leaf",
  color: "#123abc",
  provider: "claudeAgent",
  planKind: "individual",
  organizationId: "individual-id",
  plan: "max",
  scope: "personal",
  poolOverride: null,
  createdAt: DateTime.makeUnsafe(100),
  updatedAt,
};
const second: AccountRegistryEntry = { ...first, key: AccountKey.make("second"), label: "Spare" };
const work: AccountRegistryEntry = {
  ...first,
  key: AccountKey.make("work"),
  label: "Studio",
  planKind: "organization",
  organizationId: "studio",
  plan: "team",
  scope: "work",
};
const chat: AccountRegistryEntry = {
  ...first,
  key: AccountKey.make("chat"),
  label: "ChatGPT",
  provider: "codex",
};

function binding(entry: AccountRegistryEntry, origin: "addAccount" | "adopted" = "adopted") {
  return { accountKey: entry.key, origin, boundaryOverride: false, boundAt: updatedAt };
}

function machine(name: string, main = first, spare = second): PoolConversionInput {
  const registry: Registry = {
    version: 1,
    machineScope: "any",
    accounts: Object.fromEntries([main, spare, work, chat].map((entry) => [entry.key, entry])),
    bindings: {
      [ProviderInstanceId.make("claudeAgent")]: binding(main),
      [ProviderInstanceId.make("spare")]: binding(spare, "addAccount"),
      [ProviderInstanceId.make("studio")]: binding(work, "addAccount"),
      [ProviderInstanceId.make("codex")]: binding(chat),
      [ProviderInstanceId.make("fast")]: binding(main),
    },
    poolNames: { [personal]: { name: "Mine", updatedAt } },
    pending: {},
  };
  const settings = decodeSettings({
    providerInstances: {
      quiet: { driver: "claudeAgent", config: { launchArgs: "--quiet" } },
      fast: { driver: "claudeAgent", config: { launchArgs: "--fast" } },
      loud: { driver: "claudeAgent", environment: [{ name: "VERBOSE", value: "yes" }] },
      spare: { driver: "claudeAgent", config: { homePath: "/homes/spare" } },
      studio: { driver: "claudeAgent", config: { homePath: "/homes/studio" } },
    },
    projectSettingsOverrides: { project: { providerInstances: { spare: { enabled: false } } } },
  });
  return { registry, settings, environmentId: EnvironmentId.make(name), now: 99887 };
}

it("preserves both personal members, the company and ChatGPT, including names and project exclusions", () => {
  const input = machine("Desk");
  const before = JSON.stringify(input);
  const { book, setupHomes, report } = convertToPools(input);
  const stamp = { by: "Desk", at: 0 };
  const existence = { removed: false, stamp };
  expect(decodeBook(book)).toEqual(book);
  expect(book.accounts).toEqual(
    [
      ["chat", "codex", "personal", "ChatGPT"],
      ["first", "claudeAgent", "personal", "Home"],
      ["second", "claudeAgent", "personal", "Spare"],
      ["work", "claudeAgent", "org:studio", "Studio"],
    ].map(([key, provider, owner, name]) => ({
      key,
      provider,
      kind: "plan",
      owner,
      existence,
      settings: { name, icon: "leaf", color: "#123abc", stamp },
    })),
  );
  expect(book.pools).toEqual(
    [
      [company, "claudeAgent", "org:studio", null],
      [personal, "claudeAgent", "personal", "Mine"],
      [codex, "codex", "personal", null],
    ].map(([id, provider, owner, name]) => ({
      id,
      provider,
      existence: { ...existence, replacedBy: null },
      settings: {
        name,
        owner,
        switchAutomatically: true,
        keep: { _tag: "percent", left: 2 },
        stamp,
      },
    })),
  );
  expect(book.memberships).toEqual(
    [
      [company, "work"],
      [personal, "first"],
      [personal, "second"],
      [codex, "chat"],
    ].map(([poolId, accountKey]) => ({
      poolId,
      accountKey,
      existence: { ...existence, crossingAcceptedAt: null },
      settings: { backup: false, order: 0, keep: null, stamp },
    })),
  );
  expect(book.machineDefaults).toEqual([
    { environmentId: "Desk", provider: "claudeAgent", poolId: personal, stamp },
    { environmentId: "Desk", provider: "codex", poolId: codex, stamp },
  ]);
  expect(report.at).toBe(99887);
  expect(report.unchanged).toEqual(["Project settings", "Provider launch options"]);
  expect(report.follows).toEqual([
    { provider: "claudeAgent", pool: "Mine" },
    { provider: "codex", pool: "Codex" },
  ]);
  expect(setupHomes).toEqual(["studio"]);
  expect(report.notes).toEqual(["Studio on Desk will use your plugins, rules and settings"]);
  expect(JSON.stringify(input)).toBe(before);
});

it("merges swapped personal defaults and a duplicate company login without counting launch options", () => {
  const office = machine("Office", work, work);
  const a = convertToPools(machine("Desk")).book;
  const b = convertToPools(machine("Laptop", second, first)).book;
  const c = convertToPools(office).book;
  expect(c.accounts.map((row) => row.key)).toEqual(["chat", "work"]);
  expect(c.pools.map((row) => row.id)).toEqual([company, codex]);
  expect(c.memberships.map((row) => [row.poolId, row.accountKey])).toEqual([
    [company, "work"],
    [codex, "chat"],
  ]);
  expect(c.machineDefaults.map((row) => row.poolId)).toEqual([company, codex]);
  const merged = mergePoolBooks(mergePoolBooks(a, b), c);
  expect(merged).toEqual(mergePoolBooks(c, mergePoolBooks(b, a)));
  expect(merged.pools.map((row) => row.id)).toEqual([company, personal, codex]);
  expect(merged.pools.map((row) => row.settings.switchAutomatically)).toEqual([true, true, true]);
  expect(merged.accounts.map((row) => row.key)).toEqual(["chat", "first", "second", "work"]);
  expect(merged.memberships.map((row) => [row.poolId, row.accountKey])).toEqual([
    [company, "work"],
    [personal, "first"],
    [personal, "second"],
    [codex, "chat"],
  ]);
  expect(merged.machineDefaults.map((row) => [row.environmentId, row.poolId])).toEqual([
    ["Desk", personal],
    ["Desk", codex],
    ["Laptop", personal],
    ["Laptop", codex],
    ["Office", company],
    ["Office", codex],
  ]);
  for (const [environmentId, main, spare, poolId] of [
    ["Desk", "first", "second", personal],
    ["Laptop", "second", "first", personal],
    ["Office", "work", "work", company],
  ] as const) {
    expect(merged.instances.filter((row) => row.environmentId === environmentId)).toEqual(
      [
        ["claudeAgent", main, poolId, null],
        ["codex", "chat", codex, null],
        ["fast", null, poolId, "claudeAgent"],
        ["loud", null, poolId, "claudeAgent"],
        ["quiet", null, poolId, "claudeAgent"],
        ["spare", spare, poolId, null],
        ["studio", "work", company, null],
      ].map(([instanceId, accountKey, poolId, sharesLoginOf]) => ({
        environmentId,
        instanceId,
        accountKey,
        poolId,
        sharesLoginOf,
        stamp: { at: 0, by: environmentId },
      })),
    );
  }
});

it("follows the default company login even with a second home and no personal pool", () => {
  const input = machine("Office");
  const { book, setupHomes } = convertToPools({
    ...input,
    registry: {
      ...input.registry,
      accounts: { [work.key]: work },
      bindings: {
        [ProviderInstanceId.make("claudeAgent")]: binding(work),
        [ProviderInstanceId.make("studio")]: binding(work, "addAccount"),
      },
    },
  });
  expect(book.accounts.map((a) => a.key)).toEqual(["work"]);
  expect(book.pools.map((pool) => pool.id)).toEqual([company]);
  expect(book.machineDefaults.map((row) => row.poolId)).toEqual([company]);
  expect(
    book.instances
      .filter((copy) => copy.accountKey !== null)
      .map((copy) => [copy.instanceId, copy.accountKey]),
  ).toEqual([
    ["claudeAgent", "work"],
    ["studio", "work"],
  ]);
  expect(setupHomes).toEqual([]);
});

it("gives a company pool holding only moved accounts to its organization", () => {
  const input = machine("Desk");
  const moved = { ...first, poolOverride: company };
  const { book } = convertToPools({
    ...input,
    registry: {
      ...input.registry,
      accounts: { [moved.key]: moved },
      bindings: { [ProviderInstanceId.make("claudeAgent")]: binding(moved) },
    },
  });
  expect(book.pools.find((pool) => pool.id === company)?.settings.owner).toBe("org:studio");
});

it("sends an unidentified main login to the saved Personal pool beside company accounts", () => {
  const input = machine("Desk");
  const { book } = convertToPools({
    ...input,
    registry: {
      ...input.registry,
      accounts: { [work.key]: work },
      bindings: { [ProviderInstanceId.make("studio")]: binding(work, "addAccount") },
    },
  });
  expect(book.machineDefaults.find((row) => row.provider === "claudeAgent")?.poolId).toBe(personal);
  expect(book.instances.find((row) => row.instanceId === "claudeAgent")?.poolId).toBe(personal);
  expect(book.pools.find((pool) => pool.id === personal)?.settings.name).toBe("Mine");
});

it("does not identify the main login from a binding whose copy left settings", () => {
  const input = machine("Desk");
  const { book } = convertToPools({
    ...input,
    registry: {
      ...input.registry,
      accounts: { [work.key]: work },
      bindings: { [ProviderInstanceId.make("gone")]: binding(work) },
    },
  });
  expect(book.instances.find((row) => row.instanceId === "claudeAgent")?.accountKey).toBeNull();
  expect(book.machineDefaults.find((row) => row.provider === "claudeAgent")?.poolId).toBe(personal);
});

it("treats an adopted home under RuCode's account homes as one it created", () => {
  const input = machine("Desk");
  const studio = ProviderInstanceId.make("studio");
  const { setupHomes, report } = convertToPools({
    ...input,
    registry: {
      ...input.registry,
      bindings: { ...input.registry.bindings, [studio]: binding(work) },
    },
    settings: {
      ...input.settings,
      providerInstances: {
        ...input.settings.providerInstances,
        [studio]: {
          ...input.settings.providerInstances[studio]!,
          config: { homePath: "/state/accounts/homes/studio" },
        },
      },
    },
  });
  expect(setupHomes).toEqual(["studio"]);
  expect(report.notes).toEqual(["Studio on Desk will use your plugins, rules and settings"]);
});

it("identifies the main login from a bound launch-only copy sharing its home", () => {
  const input = machine("Desk");
  const { book } = convertToPools({
    ...input,
    registry: {
      ...input.registry,
      accounts: { [work.key]: work, [first.key]: first },
      bindings: {
        [ProviderInstanceId.make("fast")]: binding(work),
        [ProviderInstanceId.make("spare")]: binding(first, "addAccount"),
      },
    },
  });
  expect(book.machineDefaults.find((row) => row.provider === "claudeAgent")?.poolId).toBe(company);
  expect(book.instances.find((row) => row.instanceId === "claudeAgent")?.accountKey).toBe(work.key);
});

it("names the machine readably in the setup note, never by its UUID", () => {
  const input = machine("3f2b8c1e-9a4d-4f6b-8e21-7c5d9a0b1e42");
  const settings = { ...input.settings, environmentName: "Desk Mini" };
  expect(convertToPools({ ...input, settings }).report.notes).toEqual([
    "Studio on Desk Mini will use your plugins, rules and settings",
  ]);
  expect(convertToPools(input).report.notes.join()).not.toContain(input.environmentId);
});

it("distinguishes API keys, separate homes and shared launch settings on both drivers", () => {
  const input = machine("Desk");
  const settings = decodeSettings({
    providerInstances: {
      token: {
        driver: "claudeAgent",
        environment: [{ name: "ANTHROPIC_API_KEY", value: "invented" }],
      },
      credits: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", secret: { provider: "vault", reference: "invented" } },
        ],
      },
      another: {
        driver: "claudeAgent",
        environment: [{ name: "CLAUDE_CONFIG_DIR", value: "/elsewhere" }],
      },
      anotherLaunch: {
        driver: "claudeAgent",
        config: { homePath: "/elsewhere", launchArgs: "--fast" },
      },
      unreadable: { driver: "claudeAgent", config: { homePath: 17 } },
      separate: { driver: "codex", config: { shadowHomePath: "/shadow" } },
      quick: { driver: "codex", config: { launchArgs: "--quick" } },
      other: { driver: "pi" },
    },
  });
  const { book, report } = convertToPools({ ...input, settings });
  expect(
    book.instances
      .filter((row) => row.instanceId in settings.providerInstances)
      .map((row) => [row.instanceId, row.accountKey, row.poolId, row.sharesLoginOf]),
  ).toEqual([
    ["another", null, null, null],
    ["anotherLaunch", null, null, "another"],
    ["credits", null, null, null],
    ["quick", null, codex, "codex"],
    ["separate", null, null, null],
    ["token", null, null, null],
    ["unreadable", null, null, null],
  ]);
  expect(report.copies.map((copy) => [copy.instanceId, copy.result])).toEqual([
    ["another", "unchanged"],
    ["anotherLaunch", "launch"],
    ["claudeAgent", "account"],
    ["codex", "account"],
    ["credits", "apiKey"],
    ["fast", "launch"],
    ["other", "unchanged"],
    ["quick", "launch"],
    ["separate", "unchanged"],
    ["spare", "account"],
    ["studio", "account"],
    ["token", "apiKey"],
    ["unreadable", "unchanged"],
  ]);
});

it("keeps a moved company login last in Backup with the original consent even when scope says personal", () => {
  const input = machine("Desk");
  const moved = { ...work, scope: "personal", poolOverride: personal } as const;
  const registry = {
    ...input.registry,
    accounts: { ...input.registry.accounts, [work.key]: moved },
  };
  const { book, report, setupHomes } = convertToPools({ ...input, registry });
  expect(book.accounts.find((row) => row.key === work.key)?.owner).toBe("org:studio");
  expect(book.pools.map((row) => row.id)).toEqual([personal, codex]);
  const stamp = { at: 0, by: "Desk" };
  expect(book.memberships.filter((member) => member.accountKey === work.key)).toEqual([
    {
      accountKey: "work",
      poolId: personal,
      existence: { removed: false, crossingAcceptedAt: 12345, stamp },
      settings: { backup: true, order: 0, keep: { _tag: "percent", left: 30 }, stamp },
    },
  ]);
  expect(setupHomes).toEqual([]);
  expect(report.notes).toEqual([
    "Studio stays in Backup in Mine with 30% kept. Drag it to another pool to undo the move.",
  ]);
});

it("appends crossings in Backup, while another login can still need the original company pool", () => {
  const input = machine("Desk");
  const other = {
    ...work,
    key: AccountKey.make("other"),
    poolOverride: personal,
    updatedAt: DateTime.makeUnsafe(45678),
  };
  const moved = { ...work, poolOverride: personal };
  const remaining = { ...work, key: AccountKey.make("remaining") };
  const registry = {
    ...input.registry,
    accounts: {
      ...input.registry.accounts,
      [work.key]: moved,
      [other.key]: other,
      [remaining.key]: remaining,
    },
    bindings: {
      ...input.registry.bindings,
      [ProviderInstanceId.make("claudeAgent")]: binding(remaining),
    },
  };
  const { book } = convertToPools({ ...input, registry });
  expect(book.pools.map((pool) => pool.id)).toEqual([company, personal, codex]);
  expect(book.machineDefaults.map((row) => row.poolId)).toEqual([company, codex]);
  expect(
    book.memberships
      .filter((row) => row.settings.backup)
      .map((row) => [
        row.poolId,
        row.accountKey,
        row.settings.order,
        row.existence.crossingAcceptedAt,
      ]),
  ).toEqual([
    [personal, "other", 1, 45678],
    [personal, "work", 0, 12345],
  ]);
});

it("replaces email labels and excludes adopted homes from the new setup", () => {
  const input = machine("Laptop");
  const registry = {
    ...input.registry,
    accounts: {
      ...input.registry.accounts,
      [work.key]: { ...work, label: "Team <a@example.test>" },
    },
    bindings: { ...input.registry.bindings, [ProviderInstanceId.make("adopted")]: binding(work) },
  };
  const result = convertToPools({ ...input, registry });
  const nameOf = (book: AccountPoolBook) =>
    book.accounts.find((row) => row.key === work.key)?.settings.name;
  const name = nameOf(result.book);
  expect(name).toMatch(/^Account \d{1,4}$/);
  expect(result.setupHomes).toEqual(["studio"]);
  expect(result.report.notes).toEqual([
    `${name} on Laptop will use your plugins, rules and settings`,
  ]);
  expect(JSON.stringify(result.report)).not.toContain("@");

  const alone = machine("Desk");
  const elsewhere = convertToPools({
    ...alone,
    registry: {
      ...alone.registry,
      accounts: { [work.key]: { ...work, label: "Team <a@example.test>" } },
      bindings: {},
    },
  });
  expect(nameOf(elsewhere.book)).toBe(name);
});

it.each(["codex", "copy"])("keeps managed %s separate from the ordinary login", (id) => {
  const settings = decodeSettings({
    providerInstances: {
      copy: { driver: "codex" },
      [id]: { driver: "codex", config: { setupMode: "managed" } },
    },
  });
  const { report } = convertToPools({ ...machine("Desk"), settings });
  expect(report.copies.find((row) => row.instanceId === "copy")).toMatchObject({
    result: "unchanged",
    sharesLoginOf: null,
  });
});

it("keeps a saved name when a later-sorting machine supplies only a fallback", () => {
  const desk = machine("Desk");
  const fresh = {
    ...machine("New"),
    settings: decodeSettings({}),
    registry: { ...desk.registry, accounts: {}, bindings: {}, poolNames: {} },
  };
  const a = convertToPools(desk).book;
  const b = convertToPools(fresh).book;
  for (const book of [
    convertToPools({ ...desk, book: b }).book,
    convertToPools({ ...fresh, book: a }).book,
    mergePoolBooks(a, b),
  ]) {
    expect(book.pools.find((pool) => pool.id === personal)?.settings.name).toBe("Mine");
  }
});

it("assigns the implicit default to Personal on an empty machine without inventing an identity", () => {
  const input = machine("New");
  const { book } = convertToPools({
    ...input,
    registry: { ...input.registry, accounts: {}, bindings: {}, poolNames: {} },
    settings: decodeSettings({}),
  });
  const stamp = { at: 0, by: "New" };
  expect(book).toEqual({
    version: 1,
    accounts: [],
    memberships: [],
    pools: [
      {
        id: personal,
        provider: "claudeAgent",
        existence: { removed: false, replacedBy: null, stamp },
        settings: {
          name: null,
          owner: "personal",
          switchAutomatically: true,
          keep: { _tag: "percent", left: 2 },
          stamp,
        },
      },
    ],
    instances: [
      {
        environmentId: "New",
        instanceId: "claudeAgent",
        accountKey: null,
        poolId: personal,
        sharesLoginOf: null,
        stamp,
      },
    ],
    machineDefaults: [{ environmentId: "New", provider: "claudeAgent", poolId: personal, stamp }],
  });
});

it.each([
  [{ moveAtFiveHourLeftPercent: 0 }, 0],
  [{ moveAtWeeklyLeftPercent: 1 }, 1],
  [{ moveAtWeeklyLeftPercent: 11, moveAtFiveHourLeftPercent: 8, moveWhenIdleLeftPercent: 9 }, 11],
  [{ moveWhenIdleLeftPercent: 50 }, 50],
] as const)(
  "uses only changed move thresholds %j, including zero, and preserves automatic off",
  (changes, left) => {
    const input = machine("Desk");
    const settings = {
      ...input.settings,
      accountSwitching: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: false, ...changes },
    };
    const { book, report } = convertToPools({ ...input, settings });
    expect(book.pools.map(({ settings }) => [settings.switchAutomatically, settings.keep])).toEqual(
      [
        [false, { _tag: "percent", left }],
        [false, { _tag: "percent", left }],
        [false, { _tag: "percent", left }],
      ],
    );
    expect(report.notes).toContain(`Keeping ${left}%, the largest changed switching threshold.`);
  },
);

it("converts twice without changing the book or overwriting a later edit", () => {
  const input = machine("Desk");
  const result = convertToPools(input);
  expect(convertToPools({ ...input, book: result.book })).toEqual(result);
  const edited = {
    ...result.book,
    pools: result.book.pools.map((pool) => ({
      ...pool,
      settings: { ...pool.settings, name: "Edited", stamp: { by: input.environmentId, at: 1 } },
    })),
  };
  expect(convertToPools({ ...input, book: edited, now: 100000 }).book).toEqual(edited);
});
