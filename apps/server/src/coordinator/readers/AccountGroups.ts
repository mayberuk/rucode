import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HostView } from "@t3tools/contracts/coordinator";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { poolResolver, primaryPools } from "@t3tools/shared/accountPoolBook";
import * as Option from "effect/Option";
import { AccountPoolStore } from "../../accounts/pools/AccountPoolStore.ts";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import type { Measured } from "./MachineView.ts";

const CPU_SAMPLE_GAP = "1 second";
const CGROUP_ROOT = "/sys/fs/cgroup";
const ACCOUNT_SAMPLE_TIMEOUT = "5 seconds";
// Other drivers share one process across threads, so no scope names their thread and zeros would read as idle.
const PER_THREAD_SCOPE_DRIVER = ProviderDriverKind.make("claudeAgent");

/** Names the account a provider is signed in to; the organisation wins because it is shared by its members. */
export function accountLabel(provider: ServerProvider): string {
  const candidates = [provider.auth.organizationName, provider.auth.email, provider.displayName];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return String(provider.instanceId);
}

interface RunningScope {
  readonly label: string;
  readonly cpuCores: number;
  readonly memoryBytes: number;
}

/**
 * One row per account label, so providers signed in to the same account share a row. An idle
 * account still gets a row, because a missing one would read as an account that is not there.
 */
export function groupByAccount(
  running: ReadonlyArray<RunningScope>,
  idle: ReadonlyArray<string>,
): HostView["groups"] {
  const byLabel = new Map<string, { cpuCores: number; memoryBytes: number }>();
  for (const { label, cpuCores, memoryBytes } of running) {
    const row = byLabel.get(label) ?? { cpuCores: 0, memoryBytes: 0 };
    byLabel.set(label, {
      cpuCores: row.cpuCores + cpuCores,
      memoryBytes: row.memoryBytes + memoryBytes,
    });
  }
  for (const label of idle) {
    if (!byLabel.has(label)) byLabel.set(label, { cpuCores: 0, memoryBytes: 0 });
  }
  if (byLabel.size === 0) return null;
  return {
    kind: "account",
    rows: [...byLabel]
      .map(([label, row]) => ({
        label,
        threads: Math.round(row.cpuCores),
        memoryBytes: row.memoryBytes,
      }))
      .toSorted(
        (left, right) =>
          right.memoryBytes - left.memoryBytes ||
          (left.label < right.label ? -1 : left.label > right.label ? 1 : 0),
      ),
  };
}

/** Account rows fill `groups` only where the machine sample left it empty; login rows always win. */
export function withAccountGroups(
  sample: Measured<HostView>,
  groups: HostView["groups"],
): Measured<HostView> {
  if (sample.value === null || sample.value.groups !== null || groups === null) return sample;
  return { ...sample, value: { ...sample.value, groups } };
}

const readCounter = (text: string, pattern: RegExp) => {
  const value = pattern.exec(text)?.[1];
  return value === undefined ? null : Number(value);
};

/**
 * Agent accounts and what their live agent scopes use, measured over one second. Null where
 * attribution is impossible (not Linux, or no agent scopes): zeros there would read as idle agents.
 */
export const sampleAccountUsage = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") return null;
  const agentScope = yield* AgentScope.AgentScope;
  const controlGroups = yield* agentScope.controlGroups;
  if (controlGroups === undefined) return null;
  const providers = yield* (yield* ProviderRegistry).getProviders;
  const projections = yield* ProjectionStoreV2;
  const fs = yield* FileSystem.FileSystem;

  let swallowedReads = 0;
  const swallowed =
    <A>(fallback: A) =>
    () => {
      swallowedReads += 1;
      return fallback;
    };

  const labelByInstance = new Map(
    providers.map((provider) => [provider.instanceId, accountLabel(provider)] as const),
  );
  const store = yield* Effect.serviceOption(AccountPoolStore);
  const identity = yield* Effect.serviceOption(ServerEnvironmentIdentity);
  if (Option.isSome(store) && Option.isSome(identity)) {
    const { book } = yield* store.value.read;
    const environmentId = yield* identity.value.getEnvironmentId;
    const resolve = poolResolver(book);
    const byAccount = primaryPools(book);
    const local = book.instances.filter((i) => i.environmentId === environmentId);
    for (const instance of local) {
      const login = instance.sharesLoginOf
        ? local.find((i) => i.instanceId === instance.sharesLoginOf)
        : instance;
      const pool =
        (login?.accountKey && byAccount.get(login.accountKey)) ||
        (instance.poolId && resolve(instance.poolId));
      if (pool?.settings.name) labelByInstance.set(instance.instanceId, pool.settings.name);
    }
  }
  const kept: Array<{ readonly path: string; readonly label: string }> = [];
  for (const scope of controlGroups.scopes) {
    if (scope.threadId === undefined) continue;
    const thread = yield* projections
      .findThread(ThreadId.make(scope.threadId))
      .pipe(Effect.orElseSucceed(swallowed(null)));
    const label = thread === null ? undefined : labelByInstance.get(thread.providerInstanceId);
    if (label !== undefined) kept.push({ path: `${CGROUP_ROOT}${scope.path}`, label });
  }

  const readUsage = Effect.forEach(kept, ({ path }) =>
    fs.readFileString(`${path}/cpu.stat`).pipe(
      Effect.map((stat) => readCounter(stat, /^usage_usec (\d+)$/m)),
      Effect.orElseSucceed(swallowed(null)),
    ),
  );
  const startedAt = yield* Clock.currentTimeMillis;
  const before = yield* readUsage;
  yield* Effect.sleep(CPU_SAMPLE_GAP);
  const after = yield* readUsage;
  const elapsedMicros = ((yield* Clock.currentTimeMillis) - startedAt) * 1000;
  const memory = yield* Effect.forEach(kept, ({ path }) =>
    fs.readFileString(`${path}/memory.current`).pipe(
      Effect.map((text) => readCounter(text.trim(), /^(\d+)$/) ?? 0),
      Effect.orElseSucceed(swallowed(0)),
    ),
  );

  const running = kept.map(({ label }, index): RunningScope => {
    const first = before[index] ?? null;
    const last = after[index] ?? null;
    return {
      label,
      cpuCores:
        first === null || last === null || last < first || elapsedMicros <= 0
          ? 0
          : (last - first) / elapsedMicros,
      memoryBytes: memory[index] ?? 0,
    };
  });
  const idle = providers
    .filter(
      (provider) =>
        provider.driver === PER_THREAD_SCOPE_DRIVER &&
        provider.enabled &&
        provider.installed &&
        provider.auth.status === "authenticated",
    )
    .map((provider) => labelByInstance.get(provider.instanceId) ?? accountLabel(provider));
  if (swallowedReads > 0) {
    yield* Effect.logWarning("account sample: some reads failed", { failedReads: swallowedReads });
  }
  return groupByAccount(running, idle);
});

/** Turns a failed, defective or slow account sample into null, logging only the error tag. */
const isolateAccountSample = <E, R>(sample: Effect.Effect<HostView["groups"], E, R>) =>
  sample.pipe(
    Effect.timeout(ACCOUNT_SAMPLE_TIMEOUT),
    Effect.catchCause((cause) => {
      const failure = Cause.squash(cause);
      const tag =
        typeof failure === "object" && failure !== null && "_tag" in failure
          ? String(failure._tag)
          : "Defect";
      return Effect.logWarning("account sample unavailable", { failure: tag }).pipe(
        Effect.as(null),
      );
    }),
  );

/** The machine sample with account rows added; a failing or hanging account sample leaves it intact. */
export const withSampledAccounts = <E, R, E2, R2>(
  machine: Effect.Effect<Measured<HostView>, E, R>,
  accounts: Effect.Effect<HostView["groups"], E2, R2>,
) =>
  Effect.all([machine, isolateAccountSample(accounts)], { concurrency: 2 }).pipe(
    Effect.map(([sample, groups]) => withAccountGroups(sample, groups)),
  );
