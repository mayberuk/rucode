// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pool conversion is synchronous, while Effect's Digest is effectful.
import * as NodeCrypto from "node:crypto";
import {
  COMPANY_BACKUP_KEEP,
  DEFAULT_KEEP,
  type AccountPoolBook,
  type PoolBookAccount,
  type PoolBookInstance,
  type PoolBookMachineDefault,
  type PoolBookMembership,
  type PoolBookPool,
} from "@t3tools/contracts/accountPools";
import { DEFAULT_ACCOUNT_SWITCHING_SETTINGS } from "@t3tools/contracts/accountSwitching";
import type {
  AccountKey,
  AccountPoolKey,
  AccountProvider,
  AccountRegistryEntry,
} from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { emptyPoolBook, mergePoolBooks } from "@t3tools/shared/accountPoolBook";
import { derivedPoolKey, effectivePoolKey, poolScopeOf } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

import { loginVariableIn } from "../../provider/launchSettings.ts";
import type { Registry } from "../AccountRegistryStore.ts";

export interface PoolConversionInput {
  readonly registry: Registry;
  readonly settings: ServerSettings;
  readonly environmentId: EnvironmentId;
  readonly now: number;
  readonly book?: AccountPoolBook;
}

interface CopyReport {
  readonly instanceId: ProviderInstanceId;
  readonly result: "account" | "launch" | "apiKey" | "unchanged";
  readonly account: string | null;
  readonly pool: string | null;
  readonly sharesLoginOf: ProviderInstanceId | null;
}

export interface PoolConversionResult {
  readonly book: AccountPoolBook;
  readonly setupHomes: ReadonlyArray<ProviderInstanceId>;
  readonly report: {
    readonly at: number;
    readonly follows: ReadonlyArray<{ provider: AccountProvider; pool: string }>;
    readonly copies: ReadonlyArray<CopyReport>;
    readonly unchanged: ReadonlyArray<string>;
    readonly notes: ReadonlyArray<string>;
  };
}

function ownerOf(entry: AccountRegistryEntry) {
  return entry.planKind === "individual" ? "personal" : `org:${entry.organizationId ?? "none"}`;
}

function personalPool(provider: AccountProvider) {
  return derivedPoolKey({ provider, planKind: "individual", organizationId: null });
}

function displayName(name: string | null, fallback: string) {
  return name && !name.includes("@") ? name : fallback;
}

function convertedKeep(settings: ServerSettings["accountSwitching"], notes: string[]) {
  const changed = (
    ["moveAtFiveHourLeftPercent", "moveAtWeeklyLeftPercent", "moveWhenIdleLeftPercent"] as const
  ).flatMap((key) =>
    settings[key] === DEFAULT_ACCOUNT_SWITCHING_SETTINGS[key] ? [] : [settings[key]],
  );
  if (!changed.length) return DEFAULT_KEEP;
  const left = Math.max(...changed);
  notes.push(`Keeping ${left}%, the largest changed switching threshold.`);
  return { _tag: "percent", left } as const;
}

const isConfig = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

function usesKey(provider: AccountProvider, instance: ProviderInstanceConfig | undefined) {
  if (isConfig(instance?.config) && instance.config.apiKey) return true;
  if (provider === "claudeAgent") return loginVariableIn(instance?.environment) !== undefined;
  return (
    instance?.environment?.some(
      ({ name, value, valueRedacted }) =>
        /^(OPENAI|CODEX)_API_KEY$/i.test(name) && (value !== "" || valueRedacted),
    ) ?? false
  );
}

// Compare only explicit settings. A hidden or malformed home is never evidence of a shared login.
function loginHome(provider: AccountProvider, instance: ProviderInstanceConfig | undefined) {
  const config = instance?.config ?? {};
  if (!isConfig(config)) return null;
  // Managed Codex credentials belong to the instance, even when its home is shared.
  if (provider === "codex" && config.setupMode === "managed") return null;
  const fields = provider === "codex" ? ["shadowHomePath", "homePath"] : ["homePath"];
  for (const field of fields) {
    const value = config[field];
    if (value === undefined) continue;
    if (typeof value !== "string") return null;
    if (value.trim()) return value.trim();
  }
  const home = provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  const variable = instance?.environment?.findLast(({ name }) =>
    [home, "HOME", "USERPROFILE", "CLAUDE_SECURESTORAGE_CONFIG_DIR"].includes(name),
  );
  if (!variable) return "";
  return variable.name === home && !variable.valueRedacted && typeof variable.value === "string"
    ? variable.value.trim()
    : null;
}

export function convertToPools(input: PoolConversionInput): PoolConversionResult {
  const { registry, settings, environmentId } = input;
  const machineName = displayName(
    settings.environmentName.trim(),
    /^\p{L}+(?: \p{L}+)*$/u.test(environmentId) ? environmentId : "",
  );
  const stamp = { at: 0, by: environmentId };
  const existence = { removed: false, stamp };
  const notes: string[] = [];
  const keep = convertedKeep(settings.accountSwitching, notes);
  const entries = Object.values(registry.accounts);
  const accounts: PoolBookAccount[] = [];
  const memberships: PoolBookMembership[] = [];
  const pools = new Map<AccountPoolKey, PoolBookPool>();
  const accountNames = new Map<AccountKey, string>();
  const backupOrders = new Map<AccountPoolKey, number>();

  function addPool(id: AccountPoolKey, provider: AccountProvider) {
    const existing = pools.get(id);
    if (existing) return existing;
    const owner = poolScopeOf(id) === "personal" ? "personal" : id.slice(`${provider}:`.length);
    const pool: PoolBookPool = {
      id,
      provider,
      existence: { ...existence, replacedBy: null },
      settings: {
        name: registry.poolNames[id]?.name ?? null,
        owner,
        keep,
        switchAutomatically: settings.accountSwitching.automatic,
        stamp,
      },
    };
    pools.set(id, pool);
    return pool;
  }

  function poolName(id: AccountPoolKey) {
    const { provider, settings } = pools.get(id)!;
    const fallback =
      settings.owner !== "personal" ? "Company" : provider === "codex" ? "Codex" : "Personal";
    return displayName(settings.name, fallback);
  }

  for (const entry of entries) {
    const { key, provider, label, icon, color } = entry;
    const owner = ownerOf(entry);
    const name = label?.includes("@")
      ? `Account ${parseInt(NodeCrypto.hash("sha256", key, "hex").slice(0, 8), 16) % 10_000}`
      : label || `Account ${accounts.length + 1}`;
    accountNames.set(key, name);
    accounts.push({
      key,
      provider,
      kind: "plan",
      owner,
      existence,
      settings: { name: label === null ? null : name, icon, color, stamp },
    });
    const poolId = effectivePoolKey(entry);
    const pool = addPool(poolId, provider);
    const crossing = pool.settings.owner !== owner;
    const order = crossing ? (backupOrders.get(poolId) ?? 0) : 0;
    if (crossing) {
      backupOrders.set(poolId, order + 1);
      notes.push(
        `${name} stays in Backup in ${poolName(poolId)} with 30% kept. Drag it to another pool to undo the move.`,
      );
    }
    memberships.push({
      accountKey: key,
      poolId,
      existence: {
        ...existence,
        crossingAcceptedAt: crossing ? DateTime.toEpochMillis(entry.updatedAt) : null,
      },
      settings: { backup: crossing, order, keep: crossing ? COMPANY_BACKUP_KEEP : null, stamp },
    });
  }

  const ids = new Set([
    ...Record.keys(registry.bindings),
    ...Record.keys(settings.providerInstances),
    ...Record.keys(registry.pending),
  ]);
  const instances: PoolBookInstance[] = [];
  const machineDefaults: PoolBookMachineDefault[] = [];
  const setupHomes: ProviderInstanceId[] = [];
  const copies: CopyReport[] = [];
  const supported = ["claudeAgent", "codex"] as const;
  for (const provider of supported) {
    const main = ProviderInstanceId.make(provider);
    const providerIds = [...ids].filter((id) => {
      const binding = registry.bindings[id];
      const driver =
        settings.providerInstances[id]?.driver ??
        (binding && registry.accounts[binding.accountKey]?.provider) ??
        registry.pending[id]?.provider ??
        id;
      return driver === provider;
    });
    if (
      !providerIds.length &&
      !entries.some((entry) => entry.provider === provider) &&
      !(provider === "claudeAgent" && !entries.length)
    )
      continue;

    const logins = [...new Set([main, ...providerIds])].map((instanceId) => {
      const instance = settings.providerInstances[instanceId];
      const binding = registry.bindings[instanceId];
      const apiKey = usesKey(provider, instance);
      const entry = !apiKey && binding ? registry.accounts[binding.accountKey] : undefined;
      const home = apiKey || registry.pending[instanceId] ? null : loginHome(provider, instance);
      return { instanceId, binding, apiKey, entry, home };
    });
    const primary = logins[0]!;
    if (!primary.binding && primary.home !== null) {
      const matches = new Set<AccountRegistryEntry>();
      for (const { instanceId, binding, home, entry } of logins) {
        if (
          settings.providerInstances[instanceId] &&
          binding?.origin === "adopted" &&
          home === primary.home &&
          entry?.provider === provider
        ) {
          matches.add(entry);
        }
      }
      if (matches.size === 1) [primary.entry] = matches;
    }
    const mainPool = primary.entry ? effectivePoolKey(primary.entry) : null;
    const poolId = mainPool ?? addPool(personalPool(provider), provider).id;
    machineDefaults.push({ environmentId, provider, poolId, stamp });
    const homes = new Map<string, PoolBookInstance>();

    for (const { instanceId, binding, apiKey, entry, home } of logins) {
      ids.delete(instanceId);
      const previous =
        home === null || binding?.origin === "addAccount" ? undefined : homes.get(home);
      const shared =
        previous && (!entry || previous.accountKey === entry.key) ? previous : undefined;
      const copy: PoolBookInstance = {
        environmentId,
        instanceId,
        stamp,
        accountKey: shared ? null : (entry?.key ?? null),
        poolId:
          shared?.poolId ??
          (entry ? effectivePoolKey(entry) : instanceId === main && !apiKey ? poolId : null),
        sharesLoginOf: shared?.instanceId ?? null,
      };
      if (home !== null && !homes.has(home)) homes.set(home, copy);
      instances.push(copy);
      copies.push({
        instanceId,
        result: apiKey ? "apiKey" : shared ? "launch" : entry ? "account" : "unchanged",
        account: copy.accountKey ? accountNames.get(copy.accountKey)! : null,
        pool: copy.poolId ? poolName(copy.poolId) : null,
        sharesLoginOf: copy.sharesLoginOf,
      });
      if (
        provider === "claudeAgent" &&
        entry &&
        (binding?.origin === "addAccount" ||
          home?.replaceAll("\\", "/").endsWith(`/accounts/homes/${instanceId}`)) &&
        instanceId !== main &&
        copy.poolId !== mainPool
      ) {
        setupHomes.push(instanceId);
        notes.push(
          `${accountNames.get(entry.key)}${machineName ? ` on ${machineName}` : ""} will use your plugins, rules and settings`,
        );
      }
    }
  }
  for (const instanceId of ids) {
    copies.push({
      instanceId,
      result: "unchanged",
      account: null,
      pool: null,
      sharesLoginOf: null,
    });
  }
  const book = mergePoolBooks(input.book ?? emptyPoolBook(), {
    version: 1,
    accounts,
    pools: [...pools.values()],
    memberships,
    machineDefaults,
    instances,
  });
  return {
    book,
    setupHomes,
    report: {
      at: input.now,
      follows: machineDefaults.map(({ provider, poolId }) => ({
        provider,
        pool: poolName(poolId),
      })),
      copies: copies.sort((a, b) => a.instanceId.localeCompare(b.instanceId)),
      unchanged: ["Project settings", "Provider launch options"],
      notes,
    },
  };
}
