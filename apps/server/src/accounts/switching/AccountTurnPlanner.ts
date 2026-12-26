import {
  AccountProvider,
  isCompactionCommandMessage,
  type AccountPoolError,
  type AccountPoolKey,
  type AccountRunWait,
  type CrossingAnswer,
  type ThreadAccountChoice,
  type ThreadPoolChoice,
  type AccountRegistrySnapshot,
  type AccountSwitchRecord,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type RunId,
  type ThreadAccountMode,
  type ThreadId,
} from "@t3tools/contracts";
import {
  CLAUDE_ACCOUNT_SWITCH_NATIVE,
  CODEX_ACCOUNT_SWITCH_NATIVE,
  expectedTurnMinutes,
  FORECAST_TURN_SAMPLE,
  isSwitchingProvider,
  pickPoolAccount,
  planTurnAccount,
  poolCandidates,
  newThreadAccount,
  type PoolCandidate,
} from "@t3tools/shared/accountSwitching";
import {
  effectivePoolKey,
  mergeAccountFleet,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetPool,
} from "@t3tools/shared/accountRegistry";
import { poolAccounts } from "@t3tools/shared/usageInsights";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { isBufferedProviderNotification } from "../../orchestration-v2/NotificationMailbox.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { isClaudeInstance, loginVariableIn } from "../../provider/launchSettings.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AccountSwitchingState from "./AccountSwitchingState.ts";

export const AccountSwitchRefusalReason = Schema.Literals([
  "signInMismatch",
  "outsidePool",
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

export type TurnStartDecision = { readonly assignPool?: ThreadPoolChoice } & (
  | { readonly _tag: "stay" }
  | { readonly _tag: "wait"; readonly wait: AccountRunWait }
  | {
      readonly _tag: "move";
      readonly modelSelection: ModelSelection;
      readonly record: AccountSwitchRecord;
      readonly clearsMode: boolean;
      /** The turn can run where it is when making the move now would cost the user something. */
      readonly canStay: boolean;
      /** The instance whose launch settings move along; absent when the destination's own apply. */
      readonly launchInstanceId?: ProviderInstanceId;
    }
  | { readonly _tag: "refuse"; readonly error: AccountSwitchRefusedError }
);

/** Whether the thread's project, or this machine, turned a provider instance off. */
type IsInstanceDisabled = (instanceId: ProviderInstanceId) => boolean;

interface ThreadCreateInput {
  readonly modelSelection: ModelSelection;
  readonly accountMode: ThreadAccountMode | undefined;
  readonly accountChoice?: ThreadAccountChoice | undefined;
  /** Launch settings the thread starts with, when they are not the named instance's own. */
  readonly launchInstanceId?: ProviderInstanceId | undefined;
  readonly isInstanceDisabled: IsInstanceDisabled;
}

export interface TurnStartInput {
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
      },
      AccountSwitchRefusedError
    >;
    readonly checkCrossing?: (input: {
      readonly modelSelection: ModelSelection;
      readonly choice: ThreadAccountChoice | undefined;
      readonly poolId: AccountPoolKey | undefined;
      readonly crossing: CrossingAnswer;
    }) => Effect.Effect<void, AccountPoolError>;
    readonly planTurnStart: (input: TurnStartInput) => Effect.Effect<TurnStartDecision>;
    readonly validateAccountMode: (
      thread: Pick<OrchestrationV2AppThread, "modelSelection">,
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

interface BoundAccount {
  readonly fleet: AccountFleet;
  readonly account: AccountFleetAccount;
  readonly pool: AccountFleetPool;
  readonly signIn: AccountRegistrySnapshot["signIns"][number];
}

function boundAccountOf(
  registry: AccountRegistrySnapshot,
  instanceId: ModelSelection["instanceId"],
): BoundAccount | null {
  const signIn = registry.signIns.find((candidate) => candidate.instanceId === instanceId);
  if (signIn === undefined) return null;
  const fleet = mergeAccountFleet([registry]);
  const account = fleet.accounts.find((entry) => entry.key === signIn.accountKey);
  if (account === undefined) return null;
  const poolKey = effectivePoolKey(account);
  const pool = fleet.pools.find((entry) => entry.key === poolKey);
  return pool === undefined ? null : { fleet, account, pool, signIn };
}

const withoutDisabled = (
  registry: AccountRegistrySnapshot,
  isInstanceDisabled: IsInstanceDisabled,
): AccountRegistrySnapshot => ({
  ...registry,
  signIns: registry.signIns.map((signIn) =>
    isInstanceDisabled(signIn.instanceId) ? { ...signIn, eligibleForAutomatic: false } : signIn,
  ),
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

const refusal = (reason: AccountSwitchRefusalReason, account: AccountFleetAccount | null) =>
  new AccountSwitchRefusedError({
    reason,
    accountLabel: account?.label ?? null,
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

// Wider than the sample, so it still fills once compaction runs are dropped.
const FORECAST_RUNS_READ = FORECAST_TURN_SAMPLE * 4;

const make = Effect.gen(function* () {
  const state = yield* AccountSwitchingState.AccountSwitchingState;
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

  // Read from the store: the records a caller passes in omit older runs and their messages.
  const typicalTurnMinutes = Effect.fn("AccountTurnPlanner.typicalTurnMinutes")(
    function* (threadId: ThreadId, startingRunId: RunId) {
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
      const completed = runs
        .flatMap(({ id, status, startedAt, completedAt, userMessageId }) => {
          if (id === startingRunId || status !== "completed") return [];
          if (startedAt === null || completedAt === null) return [];
          const endedAt = DateTime.toEpochMillis(completedAt);
          const minutes = (endedAt - DateTime.toEpochMillis(startedAt)) / 60_000;
          return [{ endedAt, minutes, userMessageId }];
        })
        .toSorted((left, right) => left.endedAt - right.endedAt)
        .slice(-FORECAST_RUNS_READ);
      const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
        messageIds: completed.map((turn) => turn.userMessageId),
      });
      const compactions = new Set(messages.filter(isCompactionCommandMessage).map(({ id }) => id));
      return expectedTurnMinutes(
        completed.flatMap((turn) => (compactions.has(turn.userMessageId) ? [] : [turn.minutes])),
      );
    },
    // The forecast only moves a thread early, so a failed read must not fail the turn.
    (effect, threadId) =>
      effect.pipe(
        Effect.catchTags({
          // A thread created by the command being planned has no stored history yet.
          ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
        }),
        Effect.catch((cause) =>
          Effect.logWarning("Could not read the thread's turn lengths", { threadId, cause }).pipe(
            Effect.as(null),
          ),
        ),
      ),
  );

  const checkTarget = Effect.fnUntraced(function* (
    bound: BoundAccount,
    accountKey: AccountFleetAccount["key"],
    isInstanceDisabled: IsInstanceDisabled,
  ) {
    const target = poolAccounts(bound.pool, bound.fleet).find(
      (account) => account.key === accountKey,
    );
    if (target === undefined) {
      return yield* refusal(
        "outsidePool",
        bound.fleet.accounts.find((account) => account.key === accountKey) ?? null,
      );
    }
    const eligible = target.signIns.filter((signIn) => signIn.eligibleForAutomatic);
    if (eligible.length === 0) {
      return yield* refusal(
        target.signIns.some((signIn) => signIn.status === "mismatch")
          ? "signInMismatch"
          : "notSignedInHere",
        target,
      );
    }
    if (eligible.every((signIn) => isInstanceDisabled(signIn.instanceId))) {
      return yield* refusal("disabledForProject", target);
    }
  });

  const planThreadCreate = Effect.fn("AccountTurnPlanner.planThreadCreate")(function* (
    input: ThreadCreateInput,
  ) {
    const { registry, readings, settings } = yield* state.snapshot;
    const bound = boundAccountOf(registry, input.modelSelection.instanceId);
    const mode = input.accountMode;
    const launch = yield* readLaunch(input.modelSelection.instanceId, input.launchInstanceId);
    const asNamed = {
      modelSelection: input.modelSelection,
      accountMode: mode,
      ...launch.carriedTo(input.modelSelection.instanceId),
    };
    if (bound === null) {
      if (mode !== undefined && mode._tag !== "automatic") {
        return yield* refusal("unboundThread", null);
      }
      return asNamed;
    }
    // A named login that is signed in as another account is refused when its first turn starts.
    if (!settings.automatic && mode?._tag !== "pinned") return asNamed;
    const { pool } = bound;
    const available = preferring(
      withoutDisabled(registry, input.isInstanceDisabled),
      input.modelSelection.instanceId,
      launch.instanceId,
      launch.launchesAlike,
    );
    const fleet = mergeAccountFleet([available]);
    const now = yield* DateTime.now;
    const candidates = poolCandidates(pool, fleet, readings, registry.environmentId);
    const instanceOf = (candidate: PoolCandidate | undefined) => candidate?.instanceId ?? null;
    let instanceId = input.modelSelection.instanceId;
    if (mode?._tag === "pinned") {
      yield* checkTarget(bound, mode.accountKey, input.isInstanceDisabled);
      instanceId =
        instanceOf(candidates.find((candidate) => candidate.accountKey === mode.accountKey)) ??
        instanceId;
    } else if (mode === undefined || mode._tag === "automatic") {
      // Nothing is running low yet, so a new thread never gives up its launch settings for room.
      const keepsLaunch = launch.canCarry
        ? fleet
        : mergeAccountFleet([withoutDisabled(available, (id) => !launch.launchesAlike(id))]);
      const picked = newThreadAccount(
        pool,
        keepsLaunch,
        readings,
        settings,
        registry.environmentId,
        now,
      );
      instanceId =
        instanceOf(candidates.find((candidate) => candidate.accountKey === picked)) ?? instanceId;
    }
    const chosen = registry.signIns.find((signIn) => signIn.instanceId === instanceId);
    if (chosen?.status === "mismatch") {
      const chosenAccount = fleet.accounts.find((account) => account.key === chosen.accountKey);
      const fallback =
        mode?._tag === "pinned"
          ? null
          : pickPoolAccount(
              candidates.filter((candidate) => candidate.accountKey !== chosen.accountKey),
              settings,
              now,
            );
      if (fallback?.instanceId == null) {
        return yield* refusal("signInMismatch", chosenAccount ?? bound.account);
      }
      instanceId = fallback.instanceId;
    }
    return {
      modelSelection: { ...input.modelSelection, instanceId },
      accountMode: input.accountMode,
      ...launch.carriedTo(instanceId),
    };
  });

  const validateAccountMode = Effect.fn("AccountTurnPlanner.validateAccountMode")(function* (
    thread: Pick<OrchestrationV2AppThread, "modelSelection">,
    mode: ThreadAccountMode,
    isInstanceDisabled: IsInstanceDisabled,
  ) {
    const { registry } = yield* state.snapshot;
    const bound = boundAccountOf(registry, thread.modelSelection.instanceId);
    if (bound === null) return yield* refusal("unboundThread", null);
    if (mode._tag !== "automatic") {
      yield* checkTarget(bound, mode.accountKey, isInstanceDisabled);
    }
  });

  const planTurnStart = Effect.fn("AccountTurnPlanner.planTurnStart")(function* ({
    thread,
    run,
    isInstanceDisabled,
  }: TurnStartInput) {
    const stay: TurnStartDecision = { _tag: "stay" };
    if (isCompactionCommandMessage({ role: "user", ...run.message })) return stay;
    if (holdsBufferedOutput(run.message)) return stay;
    const { registry, readings, settings } = yield* state.snapshot;
    const currentInstanceId = run.modelSelection.instanceId;
    // A run that names another instance was picked by hand and launches as that instance does.
    const launch = yield* readLaunch(
      currentInstanceId,
      thread.thread.providerInstanceId === currentInstanceId
        ? thread.thread.launchInstanceId
        : undefined,
    );
    // The current login keeps its standing: turning it off is no lost sign-in to move away from.
    const bound = boundAccountOf(
      preferring(
        withoutDisabled(registry, (id) => id !== currentInstanceId && isInstanceDisabled(id)),
        currentInstanceId,
        launch.instanceId,
        launch.launchesAlike,
      ),
      currentInstanceId,
    );
    if (bound === null) return stay;
    const { fleet, account, pool, signIn } = bound;
    const now = yield* DateTime.now;
    const candidates = poolCandidates(pool, fleet, readings, registry.environmentId).map(
      (candidate) =>
        candidate.accountKey === account.key && signIn.status === "mismatch"
          ? { ...candidate, instanceId: null, signInStatus: signIn.status }
          : candidate,
    );
    const otherRuns = thread.runs.filter((candidate) => candidate.id !== run.id);
    const lastEnded = otherRuns
      .filter(
        (candidate) =>
          candidate.completedAt !== null &&
          !(candidate.status === "cancelled" && candidate.startedAt === null),
      )
      .reduce<(typeof otherRuns)[number] | null>(
        (latest, candidate) =>
          latest === null ||
          DateTime.toEpochMillis(candidate.completedAt!) >
            DateTime.toEpochMillis(latest.completedAt!)
            ? candidate
            : latest,
        null,
      );
    const limitedRun =
      run.usageLimitContinuationOfRunId === undefined
        ? undefined
        : otherRuns.find((candidate) => candidate.id === run.usageLimitContinuationOfRunId);
    const midTurnLimit =
      limitedRun?.status === "failed" &&
      thread.turnItems.some(
        (item) =>
          item.type === "error" &&
          item.runId === limitedRun.id &&
          item.failure.class === "usage_limit",
      ) &&
      // A retry that itself ran out after a move to another account does not move again.
      !thread.turnItems.some(
        (item) =>
          item.type === "account_switch" &&
          item.switch.runId === limitedRun.id &&
          item.switch.reason === "limited",
      );
    const plan = planTurnAccount({
      provider: account.provider,
      currentAccountKey: account.key,
      mode: thread.thread.accountMode,
      lastRunEndedAt: lastEnded?.completedAt ?? null,
      midTurnLimit,
      candidates,
      settings,
      now,
      expectedTurnMinutes:
        settings.automatic && isSwitchingProvider(account.provider)
          ? yield* typicalTurnMinutes(thread.thread.id, run.id)
          : null,
    });
    if (plan._tag === "refuse") {
      return { _tag: "refuse", error: refusal("signInMismatch", account) } as const;
    }
    if (plan._tag !== "move" || plan.to.instanceId === null) return stay;
    const limitedUntil = candidates.find((candidate) => candidate.accountKey === account.key)
      ?.reading?.limitedUntil;
    const limited =
      midTurnLimit ||
      plan.trigger?.leftPercent === 0 ||
      (limitedUntil != null && DateTime.isGreaterThan(limitedUntil, now));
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
    const resetsAt = plan.trigger?.resetsAt ?? null;
    const record: AccountSwitchRecord = {
      switchId: yield* random.uuidV4(),
      threadId: thread.thread.id,
      environmentId: registry.environmentId,
      runId: run.id,
      threadTitle: thread.thread.title,
      provider: account.provider,
      poolKey: pool.key,
      fromAccountKey: account.key,
      toAccountKey: plan.to.accountKey,
      fromInstanceId: run.modelSelection.instanceId,
      toInstanceId: plan.to.instanceId,
      at: now,
      reason: plan.reason,
      trigger: plan.trigger,
      // The orchestrator replaces this with the transition it plans.
      method: (
        account.provider === "codex" ? CODEX_ACCOUNT_SWITCH_NATIVE : CLAUDE_ACCOUNT_SWITCH_NATIVE
      )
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
      modelSelection: { ...run.modelSelection, instanceId: plan.to.instanceId },
      record,
      clearsMode: plan.clearsMode,
      canStay: plan.reason !== "pinned" && !limited && signIn.status !== "mismatch",
      ...launch.carriedTo(plan.to.instanceId),
    } as const;
  });

  const service = AccountTurnPlanner.of({
    planThreadCreate,
    planTurnStart,
    validateAccountMode,
    checkCrossing: Effect.fn("AccountTurnPlanner.checkCrossing")(() => Effect.void),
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

export const layer = Layer.effect(AccountTurnPlanner, make);
