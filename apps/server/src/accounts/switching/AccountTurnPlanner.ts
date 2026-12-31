import { AccountPoolError, type PoolBookAccount } from "@t3tools/contracts/accountPools";
import {
  threadAccountChoice,
  type AccountSwitchCause,
  type ThreadCrossingAcceptance,
  type AccountRunWait,
  type CrossingAnswer,
  type ThreadAccountChoice,
  type ThreadPoolChoice,
  type AccountSwitchRecord,
  type ThreadAccountMode,
} from "@t3tools/contracts/accountSwitching";
import {
  AccountProvider,
  AccountKey,
  type AccountSignIn,
  type AccountPoolKey,
  type AccountRegistrySnapshot,
} from "@t3tools/contracts/accounts";
import type { ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isCompactionCommandMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ConfirmedLimit } from "@t3tools/contracts/usageLedger";
import {
  CLAUDE_ACCOUNT_SWITCH_NATIVE,
  CODEX_ACCOUNT_SWITCH_NATIVE,
} from "@t3tools/shared/accountSwitching";
import {
  crossingAccepted,
  crossesOwner,
  planPoolTurn,
  poolCandidates,
  resolveThreadPool,
  signInsOutsideScope,
  startedThreadPool,
  type PoolTurnInput,
  type PoolThread,
} from "@t3tools/shared/accountPools";
import { poolResolver, primaryPools } from "@t3tools/shared/accountPoolBook";
import { resetPeriod, blockingWindows } from "@t3tools/shared/usageInsights";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Option from "effect/Option";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ClaudePoolMemory from "../pools/ClaudePoolMemory.ts";
import * as UsageLedgerStore from "../../usage/ledger/UsageLedgerStore.ts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { isBufferedProviderNotification } from "../../orchestration-v2/NotificationMailbox.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { isClaudeInstance, loginVariableIn } from "../../provider/launchSettings.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AccountRegistry from "../AccountRegistry.ts";
import * as AccountSwitchingState from "./AccountSwitchingState.ts";

export const AccountSwitchRefusalReason = Schema.Literals([
  "signInMismatch",
  "outsidePool",
  "crossingNotAccepted",
  "personRequired",
  "notSignedInHere",
  "disabledForProject",
  "unboundThread",
]);
export type AccountSwitchRefusalReason = typeof AccountSwitchRefusalReason.Type;

export class AccountSwitchRefusedError extends Schema.TaggedError<AccountSwitchRefusedError>()(
  "AccountSwitchRefusedError",
  {
    reason: AccountSwitchRefusalReason,
    accountLabel: Schema.NullOr(Schema.String),
    provider: Schema.NullOr(AccountProvider),
  },
) {
  override get message(): string {
    const name =
      this.accountLabel ??
      (this.provider === "codex" ? "this Codex account" : "this Claude account");
    switch (this.reason) {
      case "signInMismatch":
        return `${name} is signed in as a different account on this machine. Sign in to ${name} again in Settings → Accounts.`;
      case "crossingNotAccepted":
      case "personRequired":
        return this.reason;
      case "outsidePool":
        return `${name} is not in this thread's pool.`;
      case "notSignedInHere":
        return `${name} is not signed in on this machine.`;
      case "disabledForProject":
        return `${name} is turned off for this project in Settings → Providers.`;
      case "unboundThread":
        return "This thread's provider is not a registered Claude or Codex account.";
    }
  }
}

export const isAccountSwitchRefusedError = Schema.is(AccountSwitchRefusedError);

/** Whether a parent's pin stops its agent naming the account or pool of a task it delegates. */
export const pinRefusesDelegatedChoice = (
  parent: Parameters<typeof threadAccountChoice>[0],
  sameProvider: boolean,
) => sameProvider && threadAccountChoice(parent)._tag === "pinned";

export type TurnStartDecision = {
  readonly assignPool?: ThreadPoolChoice;
  readonly clearsMode?: boolean;
} & (
  | { readonly _tag: "stay" }
  | { readonly _tag: "wait"; readonly wait: AccountRunWait }
  | {
      readonly _tag: "move";
      readonly modelSelection: ModelSelection;
      readonly record: AccountSwitchRecord;
      readonly clearsMode: boolean;
      /** The turn can run where it is when making the move now would cost the user something. */
      readonly canStay: boolean;
      /** The chat already ran on the destination's account, so the timeline says nothing. */
      readonly unmoved?: boolean;
      /** The instance whose launch settings move along; absent when the destination's own apply. */
      readonly launchInstanceId?: ProviderInstanceId;
    }
  | { readonly _tag: "refuse"; readonly error: AccountSwitchRefusedError }
);

/** Whether the thread's project, or this machine, turned a provider instance off. */
type IsInstanceDisabled = (instanceId: ProviderInstanceId) => boolean;

interface ThreadCreateInput {
  readonly accountPool?: ThreadPoolChoice | undefined;
  readonly poolId?: AccountPoolKey | undefined;
  readonly parentPoolId?: AccountPoolKey | null | undefined;
  readonly projectPoolId?: AccountPoolKey | null | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly person?: boolean;
  readonly acceptedCrossings?: ReadonlyArray<ThreadCrossingAcceptance> | undefined;
  readonly crossings?: ReadonlyArray<CrossingAnswer> | undefined;
  readonly cwd?: string | undefined;
  readonly modelSelection: ModelSelection;
  readonly accountMode: ThreadAccountMode | undefined;
  readonly accountChoice?: ThreadAccountChoice | undefined;
  /** Launch settings the thread starts with, when they are not the named instance's own. */
  readonly launchInstanceId?: ProviderInstanceId | undefined;
  readonly isInstanceDisabled: IsInstanceDisabled;
}

export interface TurnStartInput {
  readonly backgroundWork?: boolean;
  readonly choiceMadeAt?: DateTime.Utc | null;
  readonly thread: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "providerThreads" | "providerTurns" | "turnItems"
  >;
  readonly run: {
    readonly id: RunId;
    readonly modelSelection: ModelSelection;
    readonly usageLimitContinuationOfRunId?: RunId | undefined;
    readonly message: {
      readonly text: string;
      readonly attachments?: ReadonlyArray<unknown>;
    } & Partial<
      Pick<
        OrchestrationV2ConversationMessage,
        "createdBy" | "creationSource" | "notification" | "delegatedCompletion"
      >
    >;
  };
  readonly isInstanceDisabled: IsInstanceDisabled;
}

export class AccountTurnPlanner extends Context.Service<
  AccountTurnPlanner,
  {
    /** The instance a new thread starts on: the pool's pick, a pinned account's, or the one named. */
    readonly planThreadCreate: (input: ThreadCreateInput) => Effect.Effect<
      {
        readonly modelSelection: ModelSelection;
        readonly accountMode: ThreadAccountMode | undefined;
        readonly launchInstanceId?: ProviderInstanceId;
        readonly accountPool?: ThreadPoolChoice;
        readonly accountChoice?: ThreadAccountChoice;
        readonly wait?: AccountRunWait;
      },
      AccountSwitchRefusedError
    >;
    readonly waitSnapshot?: Effect.Effect<AccountSwitchingState.AccountSwitchingSnapshot>;
    /** The registry's readings now; `waitSnapshot`'s copy follows them a moment later. */
    readonly currentSignIns?: Effect.Effect<AccountRegistrySnapshot>;
    readonly checkSignIn?: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly crossesOwner?: (
      from: ProviderInstanceId,
      to: ProviderInstanceId,
    ) => Effect.Effect<boolean>;
    readonly checkCrossing?: (input: {
      readonly modelSelection: ModelSelection;
      readonly choice: ThreadAccountChoice | undefined;
      readonly poolId: AccountPoolKey | undefined;
      readonly crossings?: ReadonlyArray<CrossingAnswer> | undefined;
      readonly thread?: PoolThread;
      readonly person?: boolean;
      readonly keepsPin?: boolean;
    }) => Effect.Effect<void, AccountPoolError>;
    readonly planTurnStart: (input: TurnStartInput) => Effect.Effect<TurnStartDecision>;
    readonly validateAccountMode: (
      thread: Pick<OrchestrationV2AppThread, "modelSelection"> & PoolThread,
      mode: ThreadAccountMode,
      isInstanceDisabled: IsInstanceDisabled,
    ) => Effect.Effect<void, AccountSwitchRefusedError>;
  }
>()("t3/accounts/switching/AccountTurnPlanner") {}

/** A buffered provider wake replays output only the session that produced it holds. */
export const holdsBufferedOutput = ({
  createdBy,
  creationSource,
  ...rest
}: TurnStartInput["run"]["message"]) =>
  createdBy !== undefined &&
  creationSource !== undefined &&
  isBufferedProviderNotification({ createdBy, creationSource, ...rest });

/**
 * The orchestration runtime is built below the account registry, so it reaches the planner through
 * this slot, which the planner layer fills. Read `current` when deciding: null means no planner.
 */
export class AccountTurnPlannerSlot extends Context.Reference<{
  current: AccountTurnPlanner["Service"] | null;
}>("t3/accounts/switching/AccountTurnPlannerSlot", { defaultValue: () => ({ current: null }) }) {}

type Snapshot = AccountSwitchingState.AccountSwitchingSnapshot;

const needsYes = (book: Snapshot["book"], thread: PoolThread, accountKey: AccountKey) =>
  !!thread.accountPool &&
  crossesOwner(book, accountKey, thread.accountPool.poolId) &&
  !crossingAccepted(book, thread, { _tag: "account", accountKey });

function binding({ registry, book }: Snapshot, id: ProviderInstanceId) {
  const local = (instanceId: ProviderInstanceId) =>
    book.instances.find(
      (i) => i.environmentId === registry.environmentId && i.instanceId === instanceId,
    );
  const copy = local(id);
  const login = copy?.sharesLoginOf ? local(copy.sharesLoginOf) : copy;
  const key =
    login?.accountKey ??
    registry.signIns.find((s) => s.instanceId === (copy?.sharesLoginOf ?? id))?.accountKey;
  const account = book.accounts.find((a) => a.key === key);
  const poolId = copy?.poolId ?? login?.poolId;
  const primary = account && primaryPools(book).get(account.key);
  return { account, poolId, primary };
}

function matchesFailure(limit: ConfirmedLimit, until: DateTime.Utc, model: string) {
  if (resetPeriod(limit.until) !== resetPeriod(until)) return false;
  if (limit.modelIds === null) return true;
  const plain = (name: string) => name.toLowerCase().replace(/\[[^\]]*\]$/, "");
  const failed = plain(model);
  return limit.modelIds.some(
    (id) => plain(id) === failed || failed.split(/[^a-z]+/).includes(plain(id)),
  );
}

export const confirmFailure = Effect.fn("AccountTurnPlanner.confirmFailure")(function* (
  state: AccountSwitchingState.AccountSwitchingState["Service"],
  ledger: UsageLedgerStore.UsageLedgerStore["Service"],
  run: OrchestrationV2Run,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
) {
  const item = items.findLast(
    (i) => i.type === "error" && i.runId === run.id && i.failure.class === "usage_limit",
  );
  if (item?.type !== "error" || !item.failure.resetAt) return;
  const until = DateTime.makeUnsafe(item.failure.resetAt);
  const now = yield* DateTime.now;
  if (!DateTime.isGreaterThan(until, now)) return;
  const snapshot = yield* state.snapshot;
  const { account } = binding(snapshot, run.providerInstanceId);
  if (!account) return;
  const model = run.modelSelection.model;
  const matching = (yield* ledger.confirmedLimits(now)).find(
    (limit) => limit.accountKey === account.key && matchesFailure(limit, until, model),
  );
  const provider = snapshot.providers.find((p) => p.instanceId === run.providerInstanceId);
  const window =
    account.provider === "codex"
      ? provider?.usageLimits?.windows.find(
          (w) =>
            w.resetsAt &&
            resetPeriod(DateTime.makeUnsafe(w.resetsAt)) === resetPeriod(until) &&
            w.usedPercent >= 100 &&
            (!w.modelIds?.length || w.modelIds.includes(model)),
        )
      : undefined;
  yield* ledger.recordConfirmedLimit(
    matching ?? {
      accountKey: account.key,
      windowId: window?.id ?? null,
      modelIds:
        account.provider === "claudeAgent"
          ? [model]
          : window?.modelIds?.length
            ? window.modelIds
            : null,
      until,
      confirmedAt: run.completedAt ?? now,
    },
    run.id,
  );
  yield* state.refresh("confirmedLimit");
});

// Where an instance signs in and which program it runs, not how the user set it up to behave.
const LOGIN_SETTINGS = new Set([
  "enabled",
  "setupMode",
  "binaryPath",
  "homePath",
  "shadowHomePath",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
]);

const isUnset = (value: unknown) =>
  value == null ||
  value === "" ||
  value === "default" ||
  (Array.isArray(value) && value.length === 0);

/** Equal for two instances that differ only in the account they sign in to. */
function launchProfile(instance: ProviderInstanceConfig | undefined): string {
  const behaviour = (entries: ReadonlyArray<readonly [string, unknown]>) =>
    entries
      .filter(([key, value]) => !LOGIN_SETTINGS.has(key) && !isUnset(value))
      .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return JSON.stringify([
    behaviour(Object.entries(instance?.config ?? {})),
    behaviour((instance?.environment ?? []).map(({ name, value }) => [name, value])),
  ]);
}

const programOf = (instance: ProviderInstanceConfig | undefined) => {
  const { binaryPath } = (instance?.config ?? {}) as { readonly binaryPath?: unknown };
  return isUnset(binaryPath) || binaryPath === "claude" ? null : binaryPath;
};

/**
 * Lists the current instance first, then the one the launch settings come from, then those that
 * launch like it: the first eligible one is used.
 */
const preferring = (
  registry: AccountRegistrySnapshot,
  instanceId: ProviderInstanceId,
  launchInstanceId: ProviderInstanceId,
  launchesAlike: (instanceId: ProviderInstanceId) => boolean,
): AccountRegistrySnapshot => {
  const rank = (candidate: ProviderInstanceId) =>
    candidate === instanceId
      ? 0
      : candidate === launchInstanceId
        ? 1
        : launchesAlike(candidate)
          ? 2
          : 3;
  return {
    ...registry,
    signIns: registry.signIns.toSorted(
      (left, right) => rank(left.instanceId) - rank(right.instanceId),
    ),
  };
};

const refusal = (reason: AccountSwitchRefusalReason, account: PoolBookAccount | null | undefined) =>
  new AccountSwitchRefusedError({
    reason,
    accountLabel: account?.settings.name ?? null,
    provider: account?.provider ?? null,
  });

const contextTokensOf = (thread: TurnStartInput["thread"]) => {
  const active = thread.providerThreads.find(
    (candidate) => candidate.id === thread.thread.activeProviderThreadId,
  );
  if (active?.contextUsage != null) return active.contextUsage.usedTokens;
  const latest = thread.providerTurns
    .flatMap((turn) => (turn.tokenUsage === undefined ? [] : [turn.tokenUsage]))
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  return latest?.usedTokens ?? null;
};

const signedIn = (s: AccountSignIn) =>
  (s.status === "signedIn" || s.status === "expiring") && s.eligibleForAutomatic;

function checkTarget(
  snapshot: Snapshot,
  provider: AccountProvider,
  key: AccountKey,
  disabled: IsInstanceDisabled,
) {
  const account = snapshot.book.accounts.find((a) => a.key === key && !a.existence.removed);
  if (!account || account.provider !== provider) return refusal("outsidePool", account);
  const copies = snapshot.registry.signIns.filter((s) => s.accountKey === key);
  const outside = signInsOutsideScope(snapshot.book, snapshot.registry.machineScope, copies);
  const eligible = copies.filter((s) => signedIn(s) && !outside.has(s.instanceId));
  if (!eligible.length)
    return refusal(
      copies.some((s) => s.status === "mismatch") ? "signInMismatch" : "notSignedInHere",
      account,
    );
  if (eligible.every((s) => disabled(s.instanceId))) return refusal("disabledForProject", account);
  return null;
}

function switchReason(cause: AccountSwitchCause, session: boolean): AccountSwitchRecord["reason"] {
  switch (cause) {
    case "limited":
    case "limitedMidTurn":
      return "limited";
    case "keepReached":
      return session ? "fiveHourLow" : "weeklyLow";
    case "returnedAfterReset":
      return "returnAtReset";
    case "picked":
    case "pinned":
    case "poolChanged":
      return "pinned";
    case "cacheExpired":
    case "leftBackup":
      return "idleLow";
    default:
      return "signInLost";
  }
}

const make = Effect.gen(function* () {
  const state = yield* AccountSwitchingState.AccountSwitchingState;
  const accounts = yield* Effect.serviceOption(AccountRegistry.AccountRegistry);
  const projects = yield* ProjectStore.ProjectStoreV2;
  const memory = yield* ClaudePoolMemory.ClaudePoolMemory;
  const ledger = yield* UsageLedgerStore.UsageLedgerStore;
  const random = yield* SecureRandom.SecureRandom;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  /** What a thread on `instanceId` launches with, given the settings an earlier move carried. */
  const readLaunch = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    remembered: ProviderInstanceId | undefined,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
    const instances = settings.providerInstances;
    const launchInstanceId =
      remembered !== undefined && isClaudeInstance(settings, remembered) ? remembered : instanceId;
    const launch = instances[launchInstanceId];
    const profile = launchProfile(launch);
    const launchesAlike = (candidate: ProviderInstanceId) =>
      launchProfile(instances[candidate]) === profile;
    const isClaude = isClaudeInstance(settings, launchInstanceId);
    return {
      settings,
      instanceId: launchInstanceId,
      launchesAlike,
      canCarry: isClaude && loginVariableIn(launch?.environment) === undefined,
      carriedTo: (destination: ProviderInstanceId) =>
        !isClaude ||
        destination === launchInstanceId ||
        (launchesAlike(destination) && programOf(instances[destination]) === programOf(launch))
          ? {}
          : { launchInstanceId },
    };
  });

  const checkCrossing: NonNullable<AccountTurnPlanner["Service"]["checkCrossing"]> = Effect.fn(
    "AccountTurnPlanner.checkCrossing",
  )(function* ({ modelSelection, choice, poolId, crossings = [], thread, person, keepsPin }) {
    const snapshot = yield* state.snapshot;
    const { book } = snapshot;
    const { primary } = binding(snapshot, modelSelection.instanceId);
    const resolve = poolResolver(book);
    const recorded = thread?.accountPool?.poolId;
    // Not resolved: a yes is owed against the owner the thread had, even after its pool is replaced.
    const source = recorded ? book.pools.find((row) => row.id === recorded) : primary;
    const pool = poolId ? resolve(poolId) : source && resolve(source.id);
    const reject = new AccountPoolError({
      reason: "crossingNotAccepted",
      message: "crossingNotAccepted",
    });
    if (crossings.length > 0 && person === false)
      return yield* new AccountPoolError({ reason: "personRequired", message: "personRequired" });
    if (poolId && !pool)
      return yield* new AccountPoolError({ reason: "poolNotFound", message: "poolNotFound" });
    const key = choice && choice._tag !== "automatic" ? choice.accountKey : null;
    const account = book.accounts.find((a) => a.key === key && !a.existence.removed);
    const current = source && resolve(source.id);
    if (keepsPin && choice?._tag === "pinned" && pool?.id !== current?.id) {
      const name = book.accounts.find((row) => row.key === key)?.settings.name;
      return yield* new AccountPoolError({
        reason: "accountNotFound",
        message: `${name ?? "Account"} is pinned to this thread. Unpin it first.`,
      });
    }
    for (const { target, fromOwner, toOwner } of crossings) {
      if (target._tag === "account") {
        if (
          target.accountKey !== key ||
          pool?.settings.owner !== fromOwner ||
          account?.owner !== toOwner
        )
          return yield* reject;
      } else if (
        target.poolId !== poolId ||
        source?.settings.owner !== fromOwner ||
        pool?.settings.owner !== toOwner
      )
        return yield* reject;
    }
    if (
      source &&
      pool &&
      source.settings.owner &&
      pool.settings.owner &&
      source.settings.owner !== pool.settings.owner &&
      !crossings.some((answer) => answer.target._tag === "pool") &&
      !crossingAccepted(
        book,
        { ...thread, accountPool: { poolId: source.id, from: "thread" } },
        { _tag: "pool", poolId: pool.id },
      )
    )
      return yield* reject;
    if (
      key &&
      pool &&
      crossesOwner(book, key, pool.id) &&
      !crossings.some((answer) => answer.target._tag === "account") &&
      !crossingAccepted(
        book,
        { ...thread, accountPool: { poolId: pool.id, from: "thread" } },
        { _tag: "account", accountKey: key },
      )
    )
      return yield* reject;
  });

  const facts = (
    snapshot: Snapshot,
    selection: ModelSelection,
    disabled: IsInstanceDisabled,
    launch: Effect.Success<ReturnType<typeof readLaunch>>,
    now: DateTime.Utc,
  ) => {
    const { book, registry, providers, readings } = snapshot;
    const preferred = preferring(
      registry,
      selection.instanceId,
      launch.instanceId,
      launch.launchesAlike,
    );
    const model = selection.model;
    const turnedOff = signInsOutsideScope(book, registry.machineScope, registry.signIns);
    const withoutModel = new Set<ProviderInstanceId>();
    for (const signIn of preferred.signIns) {
      const id = signIn.instanceId;
      const provider = providers.find((p) => p.instanceId === id);
      if (disabled(id) || provider?.enabled === false) turnedOff.add(id);
      if (
        provider?.models?.length &&
        !provider.modelsIncomplete &&
        model !== "default" &&
        !provider.models.some((m) => m.slug === model || m.aliases?.includes(model))
      )
        withoutModel.add(id);
    }
    return {
      book,
      readings,
      signIns: preferred.signIns,
      turnedOff,
      withoutModel,
      withoutMemory: new Set<AccountKey>(),
      model,
      environmentId: registry.environmentId,
      now,
    };
  };

  const choose = Effect.fnUntraced(function* (
    input: PoolTurnInput,
    poolId: AccountPoolKey,
    launch: Effect.Success<ReturnType<typeof readLaunch>>,
    cwd: string | null | undefined,
  ) {
    const withoutMemory = new Set<AccountKey>();
    for (;;) {
      const attempt = { ...input, withoutMemory };
      const plan = planPoolTurn(attempt);
      if (plan._tag === "wait") return { plan, instanceId: null };
      const key = plan._tag === "move" ? plan.to.accountKey : input.currentAccountKey;
      const copies = input.signIns.filter(
        (s) =>
          s.accountKey === key &&
          !input.turnedOff.has(s.instanceId) &&
          !input.withoutModel.has(s.instanceId),
      );
      const copy = copies.find(signedIn) ?? copies.find((s) => s.status === "unknown");
      const instanceId = plan._tag === "move" ? plan.to.instanceId : copy?.instanceId;
      if (!key || !instanceId || input.provider !== "claudeAgent" || cwd === undefined)
        return { plan, instanceId };
      const source = launch.carriedTo(instanceId).launchInstanceId ?? instanceId;
      const program = programOf(launch.settings.providerInstances[source]);
      if (
        cwd &&
        (yield* Effect.isSuccess(
          memory.prepare({
            book: input.book,
            environmentId: input.environmentId,
            poolId,
            instanceId,
            cwd,
            executable: typeof program === "string" ? program : "claude",
          }),
        ))
      )
        return { plan, instanceId };
      withoutMemory.add(key);
    }
  });

  const planThreadCreate = Effect.fn("AccountTurnPlanner.planThreadCreate")(function* (
    input: ThreadCreateInput,
  ) {
    const snapshot = yield* state.snapshot;
    const { book, registry } = snapshot;
    const { modelSelection, accountMode, person } = input;
    const bound = binding(snapshot, modelSelection.instanceId);
    const launch = yield* readLaunch(modelSelection.instanceId, input.launchInstanceId);
    const start = (id: ProviderInstanceId) => ({
      modelSelection: { ...modelSelection, instanceId: id },
      accountMode,
      ...launch.carriedTo(id),
    });
    const choice = threadAccountChoice(input);
    const named =
      input.accountPool ??
      (input.poolId ? { poolId: input.poolId, from: "thread" as const } : undefined);
    const provider =
      bound.account?.provider ??
      book.pools.find((p) => p.id === (named?.poolId ?? bound.poolId))?.provider;
    if (!provider) {
      if (choice._tag !== "automatic") return yield* refusal("unboundThread", null);
      return start(modelSelection.instanceId);
    }
    if (named && poolResolver(book)(named.poolId)?.provider !== provider)
      return yield* refusal("outsidePool", bound.account);
    const projectPoolId =
      input.projectPoolId ??
      (input.projectId
        ? resolveProjectSettings(launch.settings, input.projectId).settings.accountPools?.[provider]
        : null) ??
      null;
    const parentPoolId = input.parentPoolId ?? null;
    const knownProjectPool = projectPoolId && book.pools.some((p) => p.id === projectPoolId);
    const copyPool =
      !person && !parentPoolId && !knownProjectPool && bound.poolId
        ? { poolId: bound.poolId, from: "account" as const }
        : undefined;
    const base = {
      book,
      environmentId: registry.environmentId,
      provider,
      parentPoolId,
      projectPoolId,
    };
    const accountPool =
      resolveThreadPool({ ...base, thread: { accountPool: named ?? copyPool } }) ??
      (bound.primary ? { poolId: bound.primary.id, from: "account" as const } : null);
    if (!accountPool) return yield* refusal("outsidePool", bound.account);
    const { poolId } = accountPool;
    if (input.crossings?.length || named?.from === "thread") {
      const checked = yield* checkCrossing({
        modelSelection,
        choice,
        poolId,
        crossings: input.crossings,
        thread: {
          accountPool: resolveThreadPool({ ...base, thread: {} }) ?? undefined,
          acceptedCrossings: input.acceptedCrossings,
        },
        ...(person !== undefined && { person }),
      }).pipe(Effect.result);
      if (checked._tag === "Failure")
        return yield* refusal(
          checked.failure.reason === "personRequired" ? "personRequired" : "crossingNotAccepted",
          bound.account,
        );
    }
    const switchOff = snapshot.machineSwitchDecides && !launch.settings.accountSwitching.automatic;
    const heldPick = switchOff && choice._tag === "picked" ? choice : null;
    if (switchOff && choice._tag !== "pinned" && !heldPick)
      return {
        ...start(modelSelection.instanceId),
        accountPool,
        ...(input.accountChoice && { accountChoice: input.accountChoice }),
      };
    const now = yield* DateTime.now;
    const available = facts(snapshot, modelSelection, input.isInstanceDisabled, launch, now);
    if (isClaudeInstance(launch.settings, launch.instanceId) && !launch.canCarry) {
      for (const s of available.signIns)
        if (!launch.launchesAlike(s.instanceId)) available.turnedOff.add(s.instanceId);
    }
    const acceptedCrossings = [
      ...(input.acceptedCrossings ?? []),
      ...(input.crossings ?? []).map((answer) => ({ ...answer, at: now })),
    ];
    if (choice._tag === "picked" && choice.spendKept && person !== true)
      return yield* refusal("personRequired", bound.account);
    let accountChoice =
      choice._tag === "picked"
        ? { _tag: "picked" as const, accountKey: choice.accountKey }
        : input.accountChoice;
    if (choice._tag === "pinned" && !choice.inheritedFrom) {
      const error = checkTarget(snapshot, provider, choice.accountKey, input.isInstanceDisabled);
      if (error) return yield* error;
    }
    // Left out, the plan meets a deleted project pool on the way and asks before changing owner.
    const turnPool = !person && accountPool.from === "machine" ? undefined : accountPool;
    const turn: PoolTurnInput = {
      ...available,
      ...base,
      thread: { accountChoice, accountMode, acceptedCrossings, accountPool: turnPool },
      currentAccountKey: choice._tag === "returnAtReset" ? (bound.account?.key ?? null) : null,
      lastRunEndedAt: null,
      backgroundWork: false,
      choiceMadeAt: now,
      midTurnLimit: null,
    };
    // Only keep can end a pick that still works with the keep waived, including outside the pool.
    if (person && accountChoice?._tag === "picked" && planPoolTurn(turn).endsChoice) {
      accountChoice = { ...accountChoice, spendKept: true };
    }
    let cwd: string | null | undefined = input.cwd;
    if (provider === "claudeAgent" && cwd === undefined && input.projectId) {
      const project = yield* projects.get(input.projectId).pipe(Effect.orDie);
      cwd = Option.getOrUndefined(project)?.workspaceRoot ?? null;
    }
    const { plan, instanceId } = yield* choose(
      {
        ...turn,
        thread: {
          ...turn.thread,
          accountChoice: heldPick
            ? { _tag: "pinned", accountKey: heldPick.accountKey }
            : accountChoice,
        },
      },
      poolId,
      launch,
      cwd,
    );
    if (
      plan._tag === "wait" &&
      plan.wait.reason === "crossingNeedsYes" &&
      !(choice._tag === "pinned" && choice.inheritedFrom)
    )
      return yield* refusal("crossingNotAccepted", bound.account);
    if (
      plan._tag === "wait" &&
      registry.signIns.some(
        (s) => s.instanceId === modelSelection.instanceId && s.status === "mismatch",
      )
    )
      return yield* refusal("signInMismatch", bound.account);
    if (plan.endsChoice) accountChoice = { _tag: "automatic" };
    if (plan._tag === "wait" && heldPick) accountChoice = heldPick;
    const pickedCopy = available.signIns.find((s) => s.accountKey === heldPick?.accountKey);
    return {
      ...start(instanceId ?? pickedCopy?.instanceId ?? modelSelection.instanceId),
      accountPool,
      ...(accountChoice && { accountChoice }),
      ...(plan._tag === "wait" && { wait: plan.wait }),
    };
  });

  const validateAccountMode: AccountTurnPlanner["Service"]["validateAccountMode"] = Effect.fn(
    "AccountTurnPlanner.validateAccountMode",
  )(function* (thread, mode, disabled) {
    const snapshot = yield* state.snapshot;
    const { account } = binding(snapshot, thread.modelSelection.instanceId);
    if (mode._tag === "automatic") return;
    if (!account) return yield* refusal("unboundThread", null);
    const error = checkTarget(snapshot, account.provider, mode.accountKey, disabled);
    if (error) return yield* error;
    const pool = startedThreadPool(snapshot.book, thread, account.key);
    if (needsYes(snapshot.book, { ...thread, accountPool: pool }, mode.accountKey))
      return yield* refusal("crossingNotAccepted", account);
  });

  const planTurnStart = Effect.fn("AccountTurnPlanner.planTurnStart")(function* (
    input: TurnStartInput,
  ): Effect.fn.Return<TurnStartDecision> {
    const { thread, run, isInstanceDisabled } = input;
    if (holdsBufferedOutput(run.message)) return { _tag: "stay" };
    const current = run.modelSelection.instanceId;
    const otherRuns = thread.runs.filter((r) => r.id !== run.id);
    const lastEnded =
      otherRuns
        .filter((r) => r.completedAt && !(r.status === "cancelled" && r.startedAt === null))
        .toSorted(
          (a, b) => b.completedAt!.epochMilliseconds - a.completedAt!.epochMilliseconds,
        )[0] ?? null;
    const failed = otherRuns.find(
      (r) => r.id === run.usageLimitContinuationOfRunId && r.status === "failed",
    );
    const error =
      failed &&
      thread.turnItems.findLast(
        (i) => i.type === "error" && i.runId === failed.id && i.failure.class === "usage_limit",
      );
    const mid = error?.type === "error" ? error.failure : null;
    const until = mid?.resetAt ? DateTime.makeUnsafe(mid.resetAt) : null;
    const alreadyMoved =
      !!failed &&
      thread.turnItems.some(
        (i) =>
          i.type === "account_switch" &&
          i.switch.runId === failed.id &&
          (i.switch.cause === "limitedMidTurn" ||
            (!i.switch.cause && i.switch.reason === "limited")),
      );
    const recorded =
      failed && until
        ? yield* confirmFailure(state, ledger, failed, thread.turnItems).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
        : false;
    const snapshot = yield* state.snapshot;
    const { registry, book, readings } = snapshot;
    const { account: login } = binding(snapshot, current);
    const accountPool = startedThreadPool(book, thread.thread, login?.key ?? null);
    if (!login && !accountPool) return { _tag: "stay" };
    const provider =
      login?.provider ?? book.pools.find((p) => p.id === accountPool?.poolId)?.provider;
    const driver = snapshot.providers.find((p) => p.instanceId === current)?.driver;
    // No account has this key: a signed-out copy forgets whose it was.
    const key = AccountKey.make(`signed-out:${current}`);
    const stamp = { at: 0, by: registry.environmentId };
    const existence = { removed: true, stamp };
    const settings = { name: null, icon: "cloud", color: "#000000", stamp } as const;
    const account: PoolBookAccount | undefined =
      login ?? (provider && { key, provider, kind: "plan", owner: "unknown", existence, settings });
    const resolve = poolResolver(book);
    const live = accountPool && resolve(accountPool.poolId);
    const saved = yield* serverSettings.getSettings.pipe(Effect.orDie);
    const projectPools = resolveProjectSettings(saved, thread.thread.projectId).settings;
    const fallback =
      provider &&
      resolveThreadPool({
        book,
        provider,
        environmentId: registry.environmentId,
        parentPoolId: login ? (primaryPools(book).get(login.key)?.id ?? null) : null,
        projectPoolId: projectPools.accountPools?.[provider] ?? null,
        thread: {},
      });
    let choice = threadAccountChoice(thread.thread);
    let unpinned = false;
    if (choice._tag === "pinned" && choice.inheritedFrom) {
      const parent = yield* projections.findThread(choice.inheritedFrom).pipe(Effect.orDie);
      const pin = parent && threadAccountChoice(parent);
      if (pin?._tag === "pinned") choice = { ...choice, accountKey: pin.accountKey };
      else {
        choice = { _tag: "automatic" };
        unpinned = true;
      }
    }
    const pinnedKey = choice._tag === "pinned" ? choice.accountKey : null;
    // A pin holds the thread in its pool; only a person choosing Automatic lets it go on in another.
    const pool = live ?? (pinnedKey ? undefined : fallback && resolve(fallback.poolId));
    if (!account || !accountPool || !pool || (!login && driver && driver !== provider))
      return {
        _tag: "wait",
        wait: {
          reason: login ? "removedFromPool" : "signedOut",
          accountKey: pinnedKey ?? login?.key ?? null,
          until: null,
          canSpendKept: false,
        },
      };
    if (pool.provider !== account.provider)
      return { _tag: "refuse", error: refusal("outsidePool", account) };
    const acceptedPool = thread.thread.acceptedCrossings?.findLast(
      (a) => a.target._tag === "pool" && a.target.poolId === pool.id,
    );
    if (acceptedPool && acceptedPool.toOwner !== pool.settings.owner)
      return { _tag: "refuse", error: refusal("crossingNotAccepted", account) };
    const assign = thread.thread.accountPool ? {} : { assignPool: accountPool };
    const now = yield* DateTime.now;
    const launch = yield* readLaunch(
      current,
      thread.thread.providerInstanceId === current ? thread.thread.launchInstanceId : undefined,
    );
    const available = facts(snapshot, run.modelSelection, isInstanceDisabled, launch, now);
    const switchOff = snapshot.machineSwitchDecides && !launch.settings.accountSwitching.automatic;
    // Without this the first turn would end the wait a new thread's used-up pick began.
    const firstPick = switchOff && choice._tag === "picked" && !lastEnded ? choice : null;
    if (firstPick) choice = { _tag: "pinned", accountKey: firstPick.accountKey };
    const stored =
      mid && failed && alreadyMoved
        ? yield* ledger.midTurnWait(failed.id).pipe(Effect.orDie)
        : null;
    const cleared =
      recorded &&
      until &&
      failed?.providerInstanceId === current &&
      !readings
        .find((r) => r.accountKey === account.key)
        ?.confirmedLimits?.some((limit) =>
          matchesFailure(limit, until, failed.modelSelection.model),
        );
    const midTurnLimit =
      mid && !cleared
        ? {
            alreadyMoved,
            until,
            ...(stored && {
              wait: { until: stored.until, blockedAccountKeys: new Set(stored.blockedAccountKeys) },
            }),
          }
        : null;
    const compact = isCompactionCommandMessage({ role: "user", ...run.message });
    const projected = { ...thread.thread, accountPool, accountChoice: choice };
    const turn: PoolTurnInput = {
      ...available,
      provider: account.provider,
      parentPoolId: null,
      projectPoolId: pool.id,
      thread: projected,
      currentAccountKey: login?.key ?? null,
      lastRunEndedAt: lastEnded?.completedAt ?? null,
      backgroundWork:
        input.backgroundWork ??
        thread.providerThreads.some(
          (t) =>
            t.id === thread.thread.activeProviderThreadId && !!t.pendingBackgroundTasks?.length,
        ),
      midTurnLimit,
      choiceMadeAt: input.choiceMadeAt ?? null,
    };
    const compactTurn = {
      ...turn,
      thread: { ...projected, accountChoice: { _tag: "pinned" as const, accountKey: account.key } },
    };
    const planned = compact && planPoolTurn(compactTurn)._tag === "stay" ? compactTurn : turn;
    let cwd = thread.thread.worktreePath;
    if (account.provider === "claudeAgent" && cwd == null) {
      const project = yield* projects.get(thread.thread.projectId).pipe(Effect.orDie);
      cwd = Option.getOrUndefined(project)?.workspaceRoot ?? null;
    }
    const { plan, instanceId } = yield* choose(planned, pool.id, launch, cwd);
    const clearsMode = unpinned || !!plan.endsChoice;
    const fields = { ...assign, ...(clearsMode && { clearsMode: true as const }) };
    const mismatch = registry.signIns.some(
      (s) => s.instanceId === current && s.status === "mismatch",
    );
    // As before pools, switching off moves a thread only to an account someone named.
    if (
      switchOff &&
      !account.existence.removed &&
      choice._tag !== "pinned" &&
      !(plan._tag === "move" && (plan.cause === "picked" || plan.cause === "returnedAfterReset"))
    ) {
      if (mismatch) return { ...assign, _tag: "refuse", error: refusal("signInMismatch", account) };
      if (needsYes(book, projected, account.key))
        return { ...assign, _tag: "refuse", error: refusal("crossingNotAccepted", account) };
      return { ...fields, _tag: "stay" };
    }
    if (plan._tag === "wait") {
      if (
        plan.wait.reason === "crossingNeedsYes" &&
        live &&
        login &&
        !(choice._tag === "pinned" && choice.inheritedFrom)
      )
        return { ...assign, _tag: "refuse", error: refusal("crossingNotAccepted", account) };
      if (mismatch && (!plan.wait.accountKey || plan.wait.accountKey === account.key))
        return { ...assign, _tag: "refuse", error: refusal("signInMismatch", account) };
      if (mid && failed && alreadyMoved && !stored && plan.wait.reason === "limit") {
        const blockedAccountKeys = poolCandidates({ ...available, poolId: pool.id })
          .filter((c) => c.block !== null || c.accountKey === account.key)
          .map((c) => c.accountKey);
        yield* ledger
          .saveMidTurnWait(failed.id, { until: plan.wait.until, blockedAccountKeys }, until)
          .pipe(Effect.orDie);
      }
      return { ...fields, _tag: "wait", wait: plan.wait };
    }
    if (plan._tag === "stay" && instanceId === current) return { ...fields, _tag: "stay" };
    if (!instanceId)
      return {
        ...fields,
        _tag: "wait",
        wait: {
          reason: "signedOut",
          accountKey: login?.key ?? null,
          until: null,
          canSpendKept: false,
        },
      };
    const to = plan._tag === "move" ? plan.to.accountKey : account.key;
    // The message can name an account the chat never ran on, so only its runs say where it was.
    const ranOn =
      otherRuns
        .filter((r) => r.startedAt)
        .toSorted((a, b) => b.startedAt!.epochMilliseconds - a.startedAt!.epochMilliseconds)[0]
        ?.providerInstanceId ?? thread.thread.providerInstanceId;
    const unmoved = binding(snapshot, ranOn).account?.key === to;
    const moveCause = plan._tag === "move" ? (plan.cause ?? "signInLost") : "signInLost";
    const cause = firstPick && moveCause === "pinned" ? "picked" : moveCause;
    const crossedOwner = login && book.accounts.find((a) => a.key === to)?.owner !== login.owner;
    const reading = readings.find((r) => r.accountKey === account.key);
    const window = blockingWindows(reading?.windows ?? [])
      .filter((w) => !w.resetsAt || DateTime.isGreaterThan(w.resetsAt, now))
      .toSorted((a, b) => b.usedPercent - a.usedPercent)[0];
    const trigger =
      cause === "limitedMidTurn"
        ? { windowKind: window?.kind ?? "other", leftPercent: 0, resetsAt: until }
        : window && (cause === "keepReached" || cause === "limited" || cause === "cacheExpired")
          ? {
              windowKind: window.kind,
              leftPercent: 100 - window.usedPercent,
              resetsAt: window.resetsAt,
            }
          : null;
    const compactionMessage =
      lastEnded === null
        ? undefined
        : thread.messages.find(
            (message) =>
              message.id === lastEnded.userMessageId &&
              message.idleCompaction === "beforeAccountSwitch",
          );
    const compaction =
      compactionMessage === undefined
        ? undefined
        : thread.turnItems.findLast(
            (item) => item.type === "compaction" && item.runId === lastEnded?.id,
          );
    const compacted = compaction?.type === "compaction" ? compaction : undefined;
    const resetsAt = trigger?.resetsAt ?? null;
    const record: AccountSwitchRecord = {
      switchId: yield* random.uuidV4(),
      threadId: thread.thread.id,
      environmentId: registry.environmentId,
      runId: run.id,
      threadTitle: thread.thread.title,
      provider: account.provider,
      poolKey: pool.id,
      ...(login && { fromAccountKey: login.key }),
      toAccountKey: to,
      fromInstanceId: run.modelSelection.instanceId,
      toInstanceId: instanceId,
      at: now,
      reason: switchReason(cause, window?.kind === "session"),
      cause,
      ...(login && { crossedOwner }),
      trigger,
      // The orchestrator replaces this with the transition it plans.
      method:
        login &&
        !crossedOwner &&
        (account.provider === "codex" ? CODEX_ACCOUNT_SWITCH_NATIVE : CLAUDE_ACCOUNT_SWITCH_NATIVE)
          ? "nativeResume"
          : "summaryHandoff",
      contextTokens: compacted?.afterTokenCount ?? contextTokensOf(thread),
      compactedFromTokens: compacted?.beforeTokenCount ?? null,
      savedMinutes:
        resetsAt === null
          ? null
          : Math.max(
              0,
              Math.floor((DateTime.toEpochMillis(resetsAt) - DateTime.toEpochMillis(now)) / 60_000),
            ),
      firstTurnCacheWriteTokens: null,
      settledAt: null,
    };
    return {
      _tag: "move",
      ...assign,
      modelSelection: { ...run.modelSelection, instanceId },
      record,
      ...(unmoved && { unmoved }),
      clearsMode,
      canStay: !mismatch && ["keepReached", "cacheExpired", "leftBackup"].includes(cause),
      ...launch.carriedTo(instanceId),
    } as const;
  });

  const service = AccountTurnPlanner.of({
    planThreadCreate,
    waitSnapshot: state.snapshot,
    ...(Option.isSome(accounts) && {
      currentSignIns: Stream.runHead(accounts.value.subscribe()).pipe(
        Effect.flatMap(Effect.fromOption),
        Effect.orDie,
      ),
      checkSignIn: (instanceId: ProviderInstanceId) =>
        accounts.value.recheck({ instanceId }).pipe(Effect.ignore({ log: true })),
    }),
    planTurnStart,
    validateAccountMode,
    checkCrossing,
    crossesOwner: Effect.fn("AccountTurnPlanner.crossesOwner")(function* (from, to) {
      const snapshot = yield* state.snapshot;
      const a = binding(snapshot, from).account;
      const b = binding(snapshot, to).account;
      return !!a && !!b && a.owner !== b.owner;
    }),
  });
  const slot = yield* AccountTurnPlannerSlot;
  const previous = slot.current;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      slot.current = service;
    }),
    () =>
      Effect.sync(() => {
        slot.current = previous;
      }),
  );
  return service;
});

export const layerWithServices = Layer.effect(AccountTurnPlanner, make);
export const layer = layerWithServices.pipe(
  Layer.provide(Layer.merge(ProjectStore.layer, ClaudePoolMemory.layer)),
);
