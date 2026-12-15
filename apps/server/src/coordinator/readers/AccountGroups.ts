import { ThreadId, type HostView, type ServerProvider } from "@t3tools/contracts";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import type { Measured } from "./MachineView.ts";

const CPU_SAMPLE_GAP = "1 second";
const CGROUP_ROOT = "/sys/fs/cgroup";

/** Names the account a provider is signed in to; the organisation wins because it is shared by its members. */
export function accountLabel(provider: ServerProvider): string {
  const candidates = [
    provider.auth.organizationName,
    provider.auth.email,
    provider.displayName,
    String(provider.instanceId),
  ];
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

  const labelByInstance = new Map(
    providers.map((provider) => [provider.instanceId, accountLabel(provider)] as const),
  );
  const kept: Array<{ readonly path: string; readonly label: string }> = [];
  for (const scope of controlGroups.scopes) {
    if (scope.threadId === undefined) continue;
    const thread = yield* projections
      .findThread(ThreadId.make(scope.threadId))
      .pipe(Effect.orElseSucceed(() => null));
    const label = thread === null ? undefined : labelByInstance.get(thread.providerInstanceId);
    if (label !== undefined) kept.push({ path: `${CGROUP_ROOT}${scope.path}`, label });
  }

  const readUsage = Effect.forEach(kept, ({ path }) =>
    fs.readFileString(`${path}/cpu.stat`).pipe(
      Effect.map((stat) => readCounter(stat, /^usage_usec (\d+)$/m)),
      Effect.orElseSucceed(() => null),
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
      Effect.orElseSucceed(() => 0),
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
        provider.enabled && provider.installed && provider.auth.status === "authenticated",
    )
    .map(accountLabel);
  return groupByAccount(running, idle);
});
