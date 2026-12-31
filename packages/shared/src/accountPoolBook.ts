import {
  AccountPoolError,
  COMPANY_BACKUP_KEEP,
  DEFAULT_KEEP,
  type AccountKeepAmount,
  type AccountPoolBook,
  type AccountPoolEdit,
  type PoolBookMembership,
  type PoolBookPool,
  type PoolBookStamp,
} from "@t3tools/contracts/accountPools";
import type { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Equal from "effect/Equal";
import { stableStringify } from "./relaySigning.ts";

export function emptyPoolBook(): AccountPoolBook {
  return {
    version: 1,
    accounts: [],
    pools: [],
    memberships: [],
    machineDefaults: [],
    instances: [],
  };
}

export function poolResolver(book: AccountPoolBook) {
  const pools = new Map(book.pools.map((pool) => [pool.id, pool]));
  return (key: AccountPoolKey) => {
    let pool = pools.get(key);
    if (!pool?.existence.removed) return pool;
    const visited = new Set<AccountPoolKey>();
    while (pool?.existence.removed) {
      const next = pool.existence.replacedBy;
      if (next === null || visited.has(next)) return undefined;
      visited.add(next);
      pool = pools.get(next);
    }
    return pool;
  };
}

/** The pool each account belongs to first: one of its own owner before any other. */
export function primaryPools(book: AccountPoolBook) {
  const resolvePool = poolResolver(book);
  const accounts = new Map(
    book.accounts.filter((a) => !a.existence.removed).map((a) => [a.key, a]),
  );
  const selected = new Map<AccountKey, PoolBookPool>();
  for (const member of book.memberships) {
    if (member.existence.removed) continue;
    const account = accounts.get(member.accountKey);
    const pool = resolvePool(member.poolId);
    if (!account || !pool || pool.provider !== account.provider) continue;
    const current = selected.get(account.key);
    const own = pool.settings.owner === account.owner;
    if (
      !current ||
      (own === (current.settings.owner === account.owner) ? pool.id < current.id : own)
    ) {
      selected.set(account.key, pool);
    }
  }
  return selected;
}

function mergeRows<T>(
  left: readonly T[],
  right: readonly T[],
  key: (row: T) => string,
  merge: (a: T, b: T) => T,
): readonly T[] {
  if (Equal.equals(left, right)) return left;
  const rows = new Map<string, T>();
  for (const row of [...left, ...right]) {
    const id = key(row);
    const previous = rows.get(id);
    rows.set(id, previous === undefined ? row : merge(previous, row));
  }
  return [...rows.keys()].sort().map((id) => rows.get(id)!);
}

// Unknown keys have no independent stamp. Resolve them pointwise so a third merge
// cannot change a tie between the fields this version understands.
function extraFields(left: object, right: object, known: readonly string[]) {
  const fields = new Map<string, unknown>();
  for (const [key, value] of [...Object.entries(left), ...Object.entries(right)]) {
    if (known.includes(key)) continue;
    if (!fields.has(key) || stableStringify(value) > stableStringify(fields.get(key))) {
      fields.set(key, value);
    }
  }
  return Object.fromEntries(fields);
}

const keepKeys = ["_tag", "left", "dollars"];

function withKeepFields<T extends AccountKeepAmount | null>(
  keep: T,
  left: AccountKeepAmount | null,
  right: AccountKeepAmount | null = keep,
) {
  if (!keep || !left || !right) return keep;
  return { ...keep, ...extraFields(left, right, keepKeys) };
}

function knownFields(value: object, keys: readonly string[]) {
  return Object.fromEntries(Object.entries(value).filter(([key]) => keys.includes(key)));
}

type Stamped = { readonly stamp: PoolBookStamp };

function mergeStamped<T extends Stamped>(left: T, right: T, keys: readonly string[]): T {
  const a = left.stamp;
  const b = right.stamp;
  const extra = extraFields(left, right, ["stamp", ...keys]);
  const stampExtra = extraFields(a, b, ["at", "by"]);
  let winner: T;
  if (a.at !== b.at) winner = a.at > b.at ? left : right;
  else if (a.by !== b.by) winner = a.by > b.by ? left : right;
  else {
    const text = (value: T) => stableStringify(knownFields(value, keys));
    winner = text(left) > text(right) ? left : right;
  }
  return { ...winner, ...extra, stamp: { ...winner.stamp, ...stampExtra } };
}

type Entity = { readonly existence: Stamped; readonly settings: Stamped };

function mergeEntity<T extends Entity>(
  left: T,
  right: T,
  existenceKeys: readonly string[],
  settingsKeys: readonly string[],
): T {
  return {
    ...left,
    ...extraFields(left, right, ["existence", "settings"]),
    existence: mergeStamped(left.existence, right.existence, ["removed", ...existenceKeys]),
    settings: mergeStamped(left.settings, right.settings, settingsKeys),
  };
}

function largerKeep(a: AccountKeepAmount, b: AccountKeepAmount) {
  const left = a._tag === "percent" ? a.left : a.dollars;
  const right = b._tag === "percent" ? b.left : b.dollars;
  if (left !== right) return left > right ? a : b;
  return a._tag > b._tag ? a : b;
}

function mergePool(left: PoolBookPool, right: PoolBookPool) {
  const a = left.settings;
  const b = right.settings;
  const converted = a.stamp.at === 0 && b.stamp.at === 0;
  // An owner is set once and never edited, so a newer rename made without it must not drop it.
  const owner = b.owner === null || (a.owner !== null && a.owner > b.owner) ? a.owner : b.owner;
  // A converted name takes its stamp along, so a third merge still compares the same two names.
  const named = a.name === null ? b : a;
  const unnamed = converted && (a.name === null) !== (b.name === null);
  // Resolve conversion-only fields before comparing tied names and owners.
  const normalized = (settings: PoolBookPool["settings"]) => {
    const amount = converted ? largerKeep(a.keep, b.keep) : settings.keep;
    const keep =
      amount._tag === "percent"
        ? { _tag: amount._tag, left: amount.left }
        : { _tag: amount._tag, dollars: amount.dollars };
    return {
      ...settings,
      owner,
      ...(unnamed ? { name: named.name, stamp: named.stamp } : {}),
      keep,
      switchAutomatically: converted
        ? a.switchAutomatically && b.switchAutomatically
        : settings.switchAutomatically,
    };
  };
  const merged = mergeEntity(
    { ...left, settings: normalized(a) },
    { ...right, settings: normalized(b) },
    ["replacedBy"],
    ["name", "owner", "switchAutomatically", "keep"],
  );
  const keep = withKeepFields(merged.settings.keep, a.keep, b.keep);
  return { ...merged, settings: { ...merged.settings, keep } };
}

export function mergePoolBooks(left: AccountPoolBook, right: AccountPoolBook): AccountPoolBook {
  return {
    ...extraFields(left, right, [
      "version",
      "accounts",
      "pools",
      "memberships",
      "machineDefaults",
      "instances",
    ]),
    version: 1,
    accounts: mergeRows(
      left.accounts,
      right.accounts,
      (row) => row.key,
      (a, b) => mergeEntity(a, b, [], ["name", "icon", "color"]),
    ),
    pools: mergeRows(left.pools, right.pools, (row) => row.id, mergePool),
    memberships: mergeRows(
      left.memberships,
      right.memberships,
      (row) => JSON.stringify([row.poolId, row.accountKey]),
      // A nullable override can be cleared and recreated. Its whole value follows the winning stamp.
      (a, b) => mergeEntity(a, b, ["crossingAcceptedAt"], ["backup", "order", "keep"]),
    ),
    machineDefaults: mergeRows(
      left.machineDefaults,
      right.machineDefaults,
      (row) => JSON.stringify([row.environmentId, row.provider]),
      (a, b) => mergeStamped(a, b, ["environmentId", "provider", "poolId"]),
    ),
    instances: mergeRows(
      left.instances,
      right.instances,
      (row) => JSON.stringify([row.environmentId, row.instanceId]),
      (a, b) =>
        mergeStamped(a, b, [
          "environmentId",
          "instanceId",
          "accountKey",
          "poolId",
          "sharesLoginOf",
        ]),
    ),
  };
}

function replace<T>(rows: readonly T[], previous: T | undefined, next: T): readonly T[] {
  return previous === undefined
    ? [...rows, next]
    : rows.map((row) => (row === previous ? next : row));
}

function refuse(reason: AccountPoolError["reason"]) {
  return new AccountPoolError({ reason, message: reason });
}

export function applyPoolEdit(
  book: AccountPoolBook,
  edit: AccountPoolEdit,
  context: {
    readonly environmentId: EnvironmentId;
    readonly now: number;
    readonly person: boolean;
  },
): AccountPoolBook | AccountPoolError {
  if (!context.person) return refuse("personRequired");

  const stamp = (previous?: PoolBookStamp): PoolBookStamp => ({
    ...previous,
    by: context.environmentId,
    at: Math.max(context.now, (previous?.at ?? 0) + 1),
  });

  if (edit._tag === "updateAccount" || edit._tag === "removeAccount") {
    const account = book.accounts.find((row) => row.key === edit.accountKey);
    if (!account || account.existence.removed) return refuse("accountNotFound");
    if (edit._tag === "removeAccount") {
      if (book.instances.some((row) => row.accountKey === edit.accountKey))
        return refuse("stillSignedIn");
      const existence = {
        ...account.existence,
        removed: true,
        stamp: stamp(account.existence.stamp),
      };
      return { ...book, accounts: replace(book.accounts, account, { ...account, existence }) };
    }
    const { name, icon, color } = edit;
    const settings = {
      ...account.settings,
      name,
      icon,
      color,
      stamp: stamp(account.settings.stamp),
    };
    return { ...book, accounts: replace(book.accounts, account, { ...account, settings }) };
  }

  const pool = book.pools.find((row) => row.id === edit.poolId);
  if (edit._tag === "createPool") {
    if (pool && pool.provider !== edit.provider) return refuse("providerMismatch");
    if (pool && !pool.existence.removed) return book;
    const created: PoolBookPool = {
      ...pool,
      id: edit.poolId,
      provider: edit.provider,
      existence: {
        ...pool?.existence,
        removed: false,
        replacedBy: null,
        stamp: stamp(pool?.existence.stamp),
      },
      settings: {
        owner: null,
        switchAutomatically: true,
        keep: DEFAULT_KEEP,
        ...pool?.settings,
        name: edit.name,
        stamp: stamp(pool?.settings.stamp),
      },
    };
    return { ...book, pools: replace(book.pools, pool, created) };
  }
  if (!pool || pool.existence.removed) return refuse("poolNotFound");
  const poolSettings = (changes: Partial<PoolBookPool["settings"]>) => {
    const settings = { ...pool.settings, ...changes, stamp: stamp(pool.settings.stamp) };
    return replace(book.pools, pool, { ...pool, settings });
  };
  const owner = pool.settings.owner;
  switch (edit._tag) {
    case "renamePool":
      return { ...book, pools: poolSettings({ name: edit.name }) };
    case "setPoolKeep":
      return {
        ...book,
        pools: poolSettings({ keep: withKeepFields(edit.keep, pool.settings.keep) }),
      };
    case "setPoolSwitch":
      return { ...book, pools: poolSettings({ switchAutomatically: edit.switchAutomatically }) };
    case "deletePool": {
      const replacement = book.pools.find((row) => row.id === edit.replacementPoolId);
      if (
        !replacement ||
        replacement === pool ||
        replacement.existence.removed ||
        replacement.provider !== pool.provider ||
        replacement.settings.owner !== owner
      ) {
        return refuse("replacementRequired");
      }
      const existence = {
        ...pool.existence,
        removed: true,
        replacedBy: replacement.id,
        stamp: stamp(pool.existence.stamp),
      };
      return {
        ...book,
        pools: replace(book.pools, pool, { ...pool, existence }),
        machineDefaults: book.machineDefaults.map((row) =>
          row.poolId === pool.id
            ? { ...row, poolId: replacement.id, stamp: stamp(row.stamp) }
            : row,
        ),
      };
    }
    case "setMachineDefault": {
      if (pool.provider !== edit.provider) return refuse("providerMismatch");
      const { environmentId, provider, poolId } = edit;
      const previous = book.machineDefaults.find(
        (row) => row.environmentId === environmentId && row.provider === provider,
      );
      return {
        ...book,
        machineDefaults: replace(book.machineDefaults, previous, {
          ...previous,
          environmentId,
          provider,
          poolId,
          stamp: stamp(previous?.stamp),
        }),
      };
    }
    case "reorderBackup": {
      const order = new Map(edit.accountKeys.map((key, index) => [key, index]));
      return {
        ...book,
        memberships: book.memberships.map((row) => {
          if (row.poolId !== pool.id || row.existence.removed || !row.settings.backup) return row;
          const index = order.get(row.accountKey);
          if (index === undefined) return row;
          return {
            ...row,
            settings: { ...row.settings, order: index, stamp: stamp(row.settings.stamp) },
          };
        }),
      };
    }
  }

  const account = book.accounts.find((row) => row.key === edit.accountKey);
  if (!account || account.existence.removed) return refuse("accountNotFound");
  if (account.provider !== pool.provider) return refuse("providerMismatch");
  const resolve = poolResolver(book);
  const isActiveMember = (row: PoolBookMembership) =>
    row.accountKey === account.key && !row.existence.removed && resolve(row.poolId) === pool;
  const credit = account.kind === "apiCredit";
  const nextBackupOrder = () =>
    book.memberships.reduce(
      (next, row) =>
        row.poolId === pool.id && !row.existence.removed && row.settings.backup
          ? Math.max(next, row.settings.order + 1)
          : next,
      0,
    );
  if (edit._tag === "addMember") {
    const crossing = owner !== null && owner !== account.owner;
    if (crossing && !edit.crossingAccepted) return refuse("crossingNotAccepted");
    if (book.memberships.some(isActiveMember)) return book;
    const member = book.memberships.find(
      (row) => row.poolId === pool.id && row.accountKey === account.key,
    );
    const companyBackup = crossing && owner === "personal";
    const order = nextBackupOrder();
    const keep = edit.keep === undefined ? (companyBackup ? COMPANY_BACKUP_KEEP : null) : edit.keep;
    const added: PoolBookMembership = {
      ...member,
      poolId: pool.id,
      accountKey: account.key,
      existence: {
        ...member?.existence,
        removed: false,
        stamp: stamp(member?.existence.stamp),
        crossingAcceptedAt: crossing ? context.now : null,
      },
      settings: {
        ...member?.settings,
        backup: credit || (edit.backup ?? companyBackup),
        order,
        keep: withKeepFields(keep, member?.settings.keep ?? null),
        stamp: stamp(member?.settings.stamp),
      },
    };
    return {
      ...book,
      pools: owner === null ? poolSettings({ owner: account.owner }) : book.pools,
      memberships: replace(book.memberships, member, added),
    };
  }
  const member = book.memberships.find(isActiveMember);
  if (!member) return refuse("accountNotFound");
  if (edit._tag === "removeMember") {
    const memberships = book.memberships.map((row) => {
      if (!isActiveMember(row)) return row;
      const existence = { ...row.existence, removed: true, stamp: stamp(row.existence.stamp) };
      return { ...row, existence };
    });
    return { ...book, memberships };
  }
  const settings = {
    ...member.settings,
    stamp: stamp(member.settings.stamp),
    ...(edit._tag === "setMemberBackup"
      ? {
          backup: credit || edit.backup,
          ...(edit.backup && !member.settings.backup ? { order: nextBackupOrder() } : {}),
        }
      : { keep: withKeepFields(edit.keep, member.settings.keep) }),
  };
  return { ...book, memberships: replace(book.memberships, member, { ...member, settings }) };
}
