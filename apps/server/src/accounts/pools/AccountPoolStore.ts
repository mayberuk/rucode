import {
  AccountPoolBook,
  AccountPoolError,
  AccountPoolKey,
  COMPANY_BACKUP_KEEP,
  DEFAULT_KEEP,
  type AccountKey,
  type AccountPool,
  type AccountPoolEdit,
  type AccountPoolSnapshot,
  type AccountRegistryEntry,
  type AccountRegistryError,
  type AccountSignIn,
  type EnvironmentId,
  type PoolBookAccount,
  type PoolBookPool,
  type PoolBookStamp,
  type ProviderInstanceId,
  type ServerSettings,
  type ServerSettingsError,
} from "@t3tools/contracts";
import {
  applyPoolEdit,
  emptyPoolBook,
  mergePoolBooks,
  poolResolver,
} from "@t3tools/shared/accountPoolBook";
import { derivedPoolKey, effectivePoolKey, poolScopeOf } from "@t3tools/shared/accountRegistry";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../../config.ts";
import type { Registry } from "../AccountRegistryStore.ts";
import type * as PoolConversionRun from "./poolConversionRun.ts";

type Operation = Effect.Effect<void, AccountPoolError>;
type Author = "person" | "agent";

export class AccountPoolStore extends Context.Service<
  AccountPoolStore,
  {
    readonly subscribe: () => Stream.Stream<AccountPoolSnapshot>;
    readonly read: Effect.Effect<AccountPoolSnapshot>;
    readonly merge: (book: AccountPoolBook) => Operation;
    readonly edit: (edit: AccountPoolEdit, author: Author) => Operation;
    readonly setLocalSwitch: (signIns: readonly AccountSignIn[], automatic: boolean) => Operation;
    readonly undoConversion: () => Operation;
    readonly convertAgain: () => Operation;
    readonly dismissNotice: () => Operation;
  }
>()("t3/accounts/pools/AccountPoolStore") {}

const isPoolError = Schema.is(AccountPoolError);
const file = Schema.fromJsonString(Schema.toCodecJson(AccountPoolBook));
const decode = Schema.decodeEffect(file);
const encode = Schema.encodeEffect(file);
const readOnly = new AccountPoolError({
  reason: "bookReadOnly",
  message: "The account pools are read-only.",
});
const nothingToUndo = new AccountPoolError({
  reason: "nothingToUndo",
  message: "There is no conversion to undo.",
});
const accountOwner = (entry: AccountRegistryEntry) =>
  entry.planKind === "individual" ? "personal" : `org:${entry.organizationId ?? "none"}`;

export function registryPools(data: Registry) {
  const pools = new Map<AccountPoolKey, AccountPool & { accountKeys: AccountKey[] }>();
  for (const entry of Object.values(data.accounts)) {
    const key = effectivePoolKey(entry);
    const existing = pools.get(key);
    if (existing) {
      existing.accountKeys.push(entry.key);
      continue;
    }
    const scope = poolScopeOf(key);
    const org = key.slice(`${entry.provider}:org:`.length);
    const saved = data.poolNames[key];
    pools.set(key, {
      key,
      provider: entry.provider,
      scope,
      organizationId: scope === "personal" || org === "none" ? null : org,
      name: saved?.name ?? null,
      nameUpdatedAt: saved?.updatedAt ?? null,
      accountKeys: [entry.key],
    });
  }
  return pools;
}

function fromRegistry(data: Registry, environmentId: EnvironmentId): AccountPoolBook {
  const stamp = { at: 0, by: environmentId };
  const existence = { removed: false, stamp };
  const entries = Object.values(data.accounts);
  const pools = registryPools(data);
  const backupOrder = new Map<AccountPoolKey, number>();
  return {
    version: 1,
    accounts: entries.map((entry) => ({
      key: entry.key,
      provider: entry.provider,
      kind: "plan",
      owner: accountOwner(entry),
      existence,
      settings: { name: entry.label, icon: entry.icon, color: entry.color, stamp },
    })),
    pools: [...pools.values()].map(({ key, name, provider, scope, organizationId }) => ({
      id: key,
      provider,
      existence: { ...existence, replacedBy: null },
      settings: {
        name,
        owner: scope === "personal" ? "personal" : `org:${organizationId ?? "none"}`,
        switchAutomatically: true,
        keep: DEFAULT_KEEP,
        stamp,
      },
    })),
    memberships: entries.map((entry) => {
      const poolId = effectivePoolKey(entry);
      const crossing = poolId !== derivedPoolKey(entry);
      const order = crossing ? (backupOrder.get(poolId) ?? 0) : 0;
      if (crossing) backupOrder.set(poolId, order + 1);
      return {
        accountKey: entry.key,
        poolId,
        existence: {
          ...existence,
          crossingAcceptedAt: crossing ? DateTime.toEpochMillis(entry.updatedAt) : null,
        },
        settings: { backup: crossing, order, keep: crossing ? COMPANY_BACKUP_KEEP : null, stamp },
      };
    }),
    machineDefaults: [],
    instances: Record.keys(data.bindings).map((instanceId) => {
      const { accountKey } = data.bindings[instanceId]!;
      const entry = data.accounts[accountKey];
      return {
        environmentId,
        instanceId,
        accountKey,
        poolId: entry ? effectivePoolKey(entry) : null,
        sharesLoginOf: null,
        stamp,
      };
    }),
  };
}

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

function withLoginOwners(book: AccountPoolBook, registry: Registry): AccountPoolBook {
  return {
    ...book,
    accounts: book.accounts.map((account) => {
      const entry = registry.accounts[account.key];
      return entry && Object.hasOwn(registry.accounts, account.key)
        ? { ...account, owner: accountOwner(entry), provider: entry.provider, kind: "plan" }
        : account;
    }),
  };
}

function mirror(book: AccountPoolBook, data: Registry): Registry {
  const accounts = { ...data.accounts };
  const poolNames = { ...data.poolNames };
  for (const { key, settings, existence } of book.accounts) {
    const entry = accounts[key];
    if (!entry || !Object.hasOwn(accounts, key) || existence.removed) continue;
    const { name: label, icon, color, stamp } = settings;
    if (entry.label === label && entry.icon === icon && entry.color === color) continue;
    accounts[key] = { ...entry, label, icon, color, updatedAt: DateTime.makeUnsafe(stamp.at) };
  }
  const legacyPools = new Set(Object.values(accounts).map(effectivePoolKey));
  for (const { id, settings, existence } of book.pools) {
    if (!legacyPools.has(id) && !Object.hasOwn(poolNames, id)) continue;
    if (existence.removed || (poolNames[id]?.name ?? null) === settings.name) continue;
    poolNames[id] = { name: settings.name, updatedAt: DateTime.makeUnsafe(settings.stamp.at) };
  }
  return { ...data, accounts, poolNames };
}

type RegistryChange =
  | {
      readonly kind: "bind";
      readonly instanceId: ProviderInstanceId;
      readonly poolKey?: AccountPoolKey;
    }
  | { readonly kind: "update"; readonly accountKey: AccountKey; readonly poolKey?: AccountPoolKey }
  | { readonly kind: "signOut"; readonly instanceId: ProviderInstanceId };

export const open = Effect.fn("AccountPoolStore.open")(function* ({
  environmentId,
  changes,
  registry,
  storage,
  onRestore,
  conversion,
  saveRegistry,
}: {
  environmentId: EnvironmentId;
  changes: Semaphore.Semaphore;
  registry: () => Registry;
  storage: PoolConversionRun.Storage["Service"];
  onRestore: (registry: Registry) => Effect.Effect<void>;
  conversion?: {
    check: Effect.Effect<void>;
    settings: Effect.Effect<ServerSettings, ServerSettingsError>;
  };
  saveRegistry: (next: Registry) => Effect.Effect<void, AccountRegistryError>;
}) {
  const registryWritable = storage.store.writable;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const filePath = path.join(stateDir, "accounts", "pools.json");
  const readFile = fs.readFileString(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
  );
  const loaded = yield* Effect.gen(function* () {
    const contents = yield* readFile;
    const book =
      contents === null ? fromRegistry(registry(), environmentId) : yield* decode(contents);
    return { contents, book: withLoginOwners(book, registry()) };
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning("Account pools are unreadable. Writes are disabled.").pipe(Effect.as(null)),
    ),
  );
  let lastContents = storage.recoveryNotice ? undefined : loaded?.contents;
  const journal = storage.journal();
  const undone = journal?.step === "undone";
  const snapshots = yield* SubscriptionRef.make<AccountPoolSnapshot>({
    book: loaded?.book ?? fromRegistry(registry(), environmentId),
    state:
      storage.recoveryNotice || !loaded
        ? "readOnly"
        : undone
          ? "undone"
          : loaded.contents === null
            ? "notConverted"
            : "ready",
    conversion:
      storage.recoveryNotice ??
      (undone || (loaded?.contents && journal?.step === "done") ? journal.notice : null),
  });
  const read = SubscriptionRef.get(snapshots);
  const subscribe = () => SubscriptionRef.changes(snapshots);
  const writable = Effect.gen(function* () {
    if (lastContents === undefined) return yield* readOnly;
    const current = yield* readFile.pipe(Effect.orElseSucceed(() => undefined));
    if (current !== lastContents) {
      lastContents = undefined;
      yield* SubscriptionRef.set(snapshots, { ...(yield* read), state: "readOnly" as const });
      return yield* readOnly;
    }
  });
  const writeFile = Effect.fn("AccountPoolStore.writeFile")(function* (book: AccountPoolBook) {
    const contents = yield* encode(book).pipe(Effect.mapError(() => readOnly));
    yield* writeFileStringAtomically({ filePath, contents, beforeRename: writable }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catch(() =>
        Effect.gen(function* () {
          if ((yield* readFile.pipe(Effect.orElseSucceed(() => null))) !== contents)
            return yield* readOnly;
        }),
      ),
    );
    lastContents = contents;
  });
  const write = Effect.fn("AccountPoolStore.write")(function* (book: AccountPoolBook) {
    yield* writable;
    const current = yield* read;
    if (Equal.equals(book, current.book)) return;
    yield* writeFile(book);
    yield* SubscriptionRef.set(snapshots, { ...current, state: "ready" as const, book });
  });
  const editable = (state: AccountPoolSnapshot["state"]) =>
    state === "ready" || (!conversion && state === "notConverted");
  const persist = Effect.fn("AccountPoolStore.persist")(function* (book: AccountPoolBook) {
    const next = mirror(book, registry());
    const changed = !Equal.equals(next, registry());
    if (changed) yield* registryWritable.pipe(Effect.mapError(() => readOnly));
    yield* write(book);
    if (changed) yield* saveRegistry(next).pipe(Effect.mapError(() => readOnly));
  });
  const report = (error: AccountPoolError) =>
    Effect.logWarning("Pool edit refused", { reason: error.reason });
  const merge = Effect.fn("AccountPoolStore.merge")(
    function* (book: AccountPoolBook) {
      const current = yield* read;
      if (!editable(current.state)) return yield* readOnly;
      if (Equal.equals(current.book, book)) return;
      // A local edit appends rows. Merge orders them by id even when every stamp loses.
      const local = mergePoolBooks(emptyPoolBook(), current.book);
      const merged = withLoginOwners(mergePoolBooks(local, book), registry());
      if (!Equal.equals(merged, local)) yield* persist(merged);
    },
    Effect.uninterruptible,
    changes.withPermit,
    Effect.tapError(report),
  );

  const apply = Effect.fn("AccountPoolStore.apply")(function* (
    book: AccountPoolBook,
    edit: AccountPoolEdit,
    author: Author,
  ) {
    const result = applyPoolEdit(book, edit, {
      environmentId,
      person: author === "person",
      now: yield* Clock.currentTimeMillis,
    });
    if (isPoolError(result)) return yield* result;
    return result;
  });
  const edit = Effect.fn("AccountPoolStore.edit")(
    function* (edit: AccountPoolEdit, author: Author) {
      const current = yield* read;
      if (!editable(current.state)) return yield* readOnly;
      yield* persist(yield* apply(current.book, edit, author));
    },
    Effect.uninterruptible,
    changes.withPermit,
    Effect.tapError(report),
  );

  const setLocalSwitch = Effect.fn("AccountPoolStore.setLocalSwitch")(
    function* (signIns: readonly AccountSignIn[], switchAutomatically: boolean) {
      const current = yield* read;
      if (current.state !== "ready") return yield* readOnly;
      const signed = new Set(
        signIns
          .filter((s) => s.status === "signedIn" || s.status === "expiring")
          .map((s) => s.accountKey),
      );
      const resolve = poolResolver(current.book);
      const ids = new Set<AccountPoolKey>();
      for (const member of current.book.memberships) {
        if (member.existence.removed || !signed.has(member.accountKey)) continue;
        const pool = resolve(member.poolId);
        if (pool) ids.add(pool.id);
      }
      let book = current.book;
      for (const poolId of ids) {
        book = yield* apply(book, { _tag: "setPoolSwitch", poolId, switchAutomatically }, "person");
      }
      if (ids.size) yield* write(book);
    },
    Effect.uninterruptible,
    changes.withPermit,
    Effect.tapError(report),
  );

  const rename = Effect.fn("AccountPoolStore.rename")(
    function* (key: AccountPoolKey, name: string | null) {
      const current = yield* read;
      if (current.state === "readOnly") return yield* readOnly;
      const { book } = current;
      const pool = poolResolver(book)(key);
      if (!pool)
        return yield* new AccountPoolError({ reason: "poolNotFound", message: "Unknown pool." });
      if (!editable(current.state)) {
        yield* writable;
        const data = registry();
        const next = {
          ...data,
          poolNames: { ...data.poolNames, [key]: { name, updatedAt: yield* DateTime.now } },
        };
        yield* saveRegistry(next).pipe(Effect.mapError(() => readOnly));
        yield* SubscriptionRef.set(snapshots, {
          ...current,
          book: fromRegistry(next, environmentId),
        });
        return;
      }
      yield* persist(yield* apply(book, { _tag: "renamePool", poolId: pool.id, name }, "person"));
    },
    Effect.uninterruptible,
    changes.withPermit,
    Effect.tapError(report),
  );

  const place = Effect.fn("AccountPoolStore.place")(function* (
    book: AccountPoolBook,
    entry: AccountRegistryEntry,
    key: AccountPoolKey,
    move: boolean,
  ) {
    const owner = accountOwner(entry);
    const resolve = poolResolver(book);
    const requested = resolve(key);
    const otherProvider = entry.provider === "codex" ? "claudeAgent" : "codex";
    if (
      (requested && requested.provider !== entry.provider) ||
      (!requested && key === derivedPoolKey({ ...entry, provider: otherProvider }))
    ) {
      return yield* new AccountPoolError({
        reason: "providerMismatch",
        message: "Different provider.",
      });
    }
    if (
      move &&
      requested &&
      book.memberships.some(
        (member) =>
          member.accountKey === entry.key &&
          !member.existence.removed &&
          resolve(member.poolId) === requested,
      )
    ) {
      return book;
    }
    const current = move ? primaryPools(book).get(entry.key) : undefined;
    let target = requested;
    if (!target || (target.settings.owner !== null && target.settings.owner !== owner)) {
      if (current?.settings.owner === owner) return book;
      target = book.pools.find(
        (p) => !p.existence.removed && p.provider === entry.provider && p.settings.owner === owner,
      );
    }
    if (!target) {
      const stamp = { by: environmentId, at: Math.max(1, yield* Clock.currentTimeMillis) };
      target = {
        id:
          key === derivedPoolKey(entry) && !book.pools.some((pool) => pool.id === key)
            ? key
            : AccountPoolKey.make(SecureRandom.uuidV4Unsafe()),
        provider: entry.provider,
        existence: { removed: false, replacedBy: null, stamp },
        settings: { name: null, owner, switchAutomatically: true, keep: DEFAULT_KEEP, stamp },
      };
      book = { ...book, pools: [...book.pools, target] };
    }
    if (current && current.id !== target.id) {
      book = yield* apply(
        book,
        { _tag: "removeMember", accountKey: entry.key, poolId: current.id },
        "person",
      );
    }
    return yield* apply(
      book,
      { _tag: "addMember", accountKey: entry.key, poolId: target.id },
      "person",
    );
  });

  const tick = (now: number, stamp?: PoolBookStamp) => ({
    ...stamp,
    by: environmentId,
    at: Math.max(now, (stamp?.at ?? 0) + 1),
  });
  const syncInstances = (
    book: AccountPoolBook,
    next: Registry,
    ids: Iterable<ProviderInstanceId>,
    now: number,
  ) => {
    const selected = primaryPools(book);
    const instances = [...book.instances];
    for (const instanceId of ids) {
      const index = instances.findIndex(
        (row) => row.environmentId === environmentId && row.instanceId === instanceId,
      );
      const old = instances[index];
      const accountKey = next.bindings[instanceId]?.accountKey ?? null;
      const shared = old?.sharesLoginOf ?? null;
      if (
        old?.accountKey === null &&
        shared !== null &&
        (next.bindings[shared]?.accountKey ??
          instances.find((row) => row.environmentId === environmentId && row.instanceId === shared)
            ?.accountKey) === accountKey
      )
        continue;
      const poolId = accountKey ? (selected.get(accountKey)?.id ?? null) : null;
      if (old?.accountKey === accountKey && old.poolId === poolId) continue;
      instances[index < 0 ? instances.length : index] = {
        ...old,
        instanceId,
        environmentId,
        accountKey,
        poolId,
        sharesLoginOf: accountKey === null ? shared : null,
        stamp: tick(now, old?.stamp),
      };
    }
    return { ...book, instances };
  };

  const applyRegistryChange = Effect.fn("AccountPoolStore.applyRegistryChange")(function* (
    book: AccountPoolBook,
    next: Registry,
    change: RegistryChange | { kind: "import"; accountKey: AccountKey; poolKey: AccountPoolKey },
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (change.kind !== "signOut") {
      const accountKey =
        change.kind === "bind" ? next.bindings[change.instanceId]!.accountKey : change.accountKey;
      const entry = next.accounts[accountKey]!;
      const { key } = entry;
      const existing = book.accounts.find((a) => a.key === key);
      if (!existing || existing.existence.removed) {
        if (change.kind === "update") {
          return yield* new AccountPoolError({
            reason: "accountNotFound",
            message: "Unknown account.",
          });
        }
        const account: PoolBookAccount = {
          ...existing,
          key,
          provider: entry.provider,
          kind: "plan",
          owner: accountOwner(entry),
          existence: {
            ...existing?.existence,
            removed: false,
            stamp: tick(now, existing?.existence.stamp),
          },
          settings: {
            ...existing?.settings,
            name: entry.label,
            icon: entry.icon,
            color: entry.color,
            stamp: tick(now, existing?.settings.stamp),
          },
        };
        book = { ...book, accounts: [...book.accounts.filter((a) => a.key !== key), account] };
        book = yield* place(book, entry, change.poolKey ?? derivedPoolKey(entry), false);
      } else {
        const { label: name, icon, color } = entry;
        const settings = existing.settings;
        if (settings.name !== name || settings.icon !== icon || settings.color !== color) {
          book = yield* apply(
            book,
            { _tag: "updateAccount", accountKey: key, name, icon, color },
            "person",
          );
        }
        if (change.kind === "update" && change.poolKey !== undefined) {
          book = yield* place(book, entry, change.poolKey, true);
        }
      }
    }
    if (change.kind === "import") return book;
    const ids =
      change.kind === "update"
        ? Record.keys(next.bindings).filter(
            (id) => next.bindings[id]?.accountKey === change.accountKey,
          )
        : [change.instanceId];
    return syncInstances(book, next, ids, now);
  });

  if (
    !undone &&
    !storage.recoveryNotice &&
    loaded &&
    loaded.contents !== null &&
    (yield* Effect.isSuccess(registryWritable))
  ) {
    const data = registry();
    const known = new Set(loaded.book.accounts.map((account) => account.key));
    let book = loaded.book;
    for (const entry of Object.values(data.accounts)) {
      if (known.has(entry.key)) continue;
      book = yield* applyRegistryChange(book, data, {
        kind: "import",
        accountKey: entry.key,
        poolKey: effectivePoolKey(entry),
      }).pipe(Effect.catch((error) => report(error).pipe(Effect.as(book))));
    }
    const instanceIds = new Set(Record.keys(data.bindings));
    const local = new Map(
      book.instances
        .filter((row) => row.environmentId === environmentId)
        .map((row) => [row.instanceId, row]),
    );
    for (const row of local.values()) {
      const key = data.bindings[row.instanceId]?.accountKey ?? null;
      if (row.accountKey === key) instanceIds.delete(row.instanceId);
      else instanceIds.add(row.instanceId);
    }
    // A launch-only copy may hold the only binding for its main login.
    for (const { instanceId, sharesLoginOf } of local.values()) {
      if (!sharesLoginOf || data.bindings[sharesLoginOf]) continue;
      const binding = data.bindings[instanceId];
      if (binding && binding.accountKey === local.get(sharesLoginOf)?.accountKey) {
        instanceIds.delete(sharesLoginOf);
        instanceIds.delete(instanceId);
      }
    }
    if (instanceIds.size > 0) {
      book = syncInstances(book, data, instanceIds, yield* Clock.currentTimeMillis);
    }
    if (book !== loaded.book) yield* write(book).pipe(Effect.catch(report));
  }

  // The registry holds the same permit as merge and edit across the two file writes.
  const prepare = Effect.fn("AccountPoolStore.prepare")(function* (
    next: Registry,
    change?: RegistryChange,
  ): Effect.fn.Return<Operation, AccountPoolError> {
    const current = yield* read;
    const previous = registry();
    if (!change && previous.accounts === next.accounts) return Effect.void;
    if (current.state === "readOnly") {
      if (change?.kind === "update" || change?.kind === "bind") return yield* readOnly;
      return Effect.void;
    }
    if (change?.kind !== "signOut") yield* writable;
    const entry =
      change?.kind === "bind"
        ? next.accounts[next.bindings[change.instanceId]!.accountKey]
        : undefined;
    const priorEntry = entry && previous.accounts[entry.key];
    const canDerive =
      !change ||
      (change.kind === "bind" &&
        entry &&
        (change.poolKey === undefined || change.poolKey === derivedPoolKey(entry)) &&
        (!previous.bindings[change.instanceId] ||
          previous.bindings[change.instanceId]?.accountKey === entry.key) &&
        (!priorEntry ||
          (priorEntry.label === entry.label &&
            priorEntry.icon === entry.icon &&
            priorEntry.color === entry.color)));
    if (!editable(current.state) || (current.state === "notConverted" && canDerive)) {
      if (change && change.kind !== "signOut" && change.poolKey !== undefined) {
        const placed = change.kind === "update" ? next.accounts[change.accountKey] : entry;
        if (!placed || change.poolKey !== effectivePoolKey(placed)) return yield* readOnly;
      }
      const derived = fromRegistry(next, environmentId);
      return Equal.equals(current.book, derived)
        ? Effect.void
        : SubscriptionRef.set(snapshots, { ...current, book: derived });
    }
    const book = withLoginOwners(current.book, next);
    const updated = change ? yield* applyRegistryChange(book, next, change) : book;
    return write(updated).pipe(
      Effect.catchIf(
        () => change?.kind === "signOut" && lastContents === undefined,
        () => Effect.void,
      ),
      Effect.tapError(report),
    );
  }, Effect.tapError(report));

  const convert = Effect.fn("AccountPoolStore.convert")(function* (again: boolean) {
    if (!conversion) return yield* nothingToUndo;
    const previous = yield* changes.withPermit(
      Effect.gen(function* () {
        const current = yield* read;
        if (again ? current.state !== "undone" : current.state !== "notConverted")
          return yield* nothingToUndo;
        yield* SubscriptionRef.set(snapshots, { ...current, state: "converting" as const });
        return current;
      }),
    );
    yield* Effect.gen(function* () {
      yield* conversion.check.pipe(Effect.timeoutOption("60 seconds"));
      const settings = yield* conversion.settings.pipe(Effect.mapError(() => readOnly));
      yield* changes.withPermit(
        Effect.gen(function* () {
          yield* writable;
          const book = yield* storage.begin({
            registry: registry(),
            environmentId,
            settings,
            now: yield* Clock.currentTimeMillis,
          });
          yield* writeFile(book);
          const notice = yield* storage.finish();
          yield* SubscriptionRef.set(snapshots, {
            state: "ready" as const,
            book,
            conversion: notice,
          });
        }).pipe(Effect.uninterruptible),
      );
    }).pipe(
      Effect.tapError((error) =>
        changes.withPermit(
          Effect.gen(function* () {
            const current = yield* read;
            const state = lastContents === null ? previous.state : "readOnly";
            const notice = {
              at: yield* Clock.currentTimeMillis,
              canUndo: false,
              dismissed: false,
              notes: [error.message],
              setupHomes: previous.conversion?.setupHomes ?? [],
            };
            yield* SubscriptionRef.set(snapshots, { ...current, state, conversion: notice });
            if (state === "undone") yield* storage.saveNotice("undone", notice);
          }),
        ),
      ),
    );
  });
  const startup = Effect.gen(function* () {
    if (!conversion) return;
    if ((yield* read).state === "notConverted") yield* convert(false);
    else yield* conversion.check;
  });
  const undoConversion = Effect.fn("AccountPoolStore.undoConversion")(
    function* () {
      const current = yield* read;
      if (current.state !== "ready" || !current.conversion?.canUndo) return yield* nothingToUndo;
      yield* writable;
      const notice = yield* storage.undo(onRestore).pipe(
        Effect.tapError((error) => {
          if (error.reason === "nothingToUndo" && current.conversion) {
            return SubscriptionRef.set(snapshots, {
              ...current,
              conversion: { ...current.conversion, canUndo: false },
            });
          }
          if (storage.journal()?.step !== "undoing") return Effect.void;
          lastContents = undefined;
          return SubscriptionRef.set(snapshots, { ...current, state: "readOnly" as const });
        }),
      );
      lastContents = null;
      yield* SubscriptionRef.set(snapshots, {
        book: fromRegistry(registry(), environmentId),
        state: "undone" as const,
        conversion: notice,
      });
    },
    Effect.uninterruptible,
    changes.withPermit,
  );
  const dismissNotice = Effect.fn("AccountPoolStore.dismissNotice")(
    function* () {
      const current = yield* read;
      if (!current.conversion || current.conversion.dismissed || current.state === "converting")
        return;
      if (current.state === "readOnly") return yield* readOnly;
      const notice = { ...current.conversion, dismissed: true };
      if (current.state !== "notConverted")
        yield* storage.saveNotice(current.state === "undone" ? "undone" : "done", notice);
      yield* SubscriptionRef.set(snapshots, { ...current, conversion: notice });
    },
    Effect.uninterruptible,
    changes.withPermit,
  );
  const service = AccountPoolStore.of({
    subscribe,
    read,
    merge,
    edit,
    setLocalSwitch,
    undoConversion,
    convertAgain: Effect.fn("AccountPoolStore.convertAgain")(
      () => convert(true),
      Effect.uninterruptible,
    ),
    dismissNotice,
  });
  return { service, prepare, rename, startup };
});
