import type {
  CoordinatorSnapshot,
  CoordinatorSource,
  HostView,
} from "@t3tools/contracts/coordinator";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { readFact } from "@t3tools/shared/coordinator";
import * as Option from "effect/Option";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, type Msg } from "gt-react";

import { getFormattingLocale } from "../../i18n/runtime";
import { loadTone, type Tone } from "../coordinator/coordinatorView.logic";

/** Three 15-second polls: a sample older than this is no longer the machine's state. */
export const RESOURCES_BUDGET_MS = 45_000;

const BYTES_PER_GB = 1024 ** 3;
const HOT_CORE = 0.95;
const MIN_CELL_OPACITY = 0.08;
const MAX_CELL_OPACITY = 0.8;

export interface MachineNumbers {
  /** Null when the host reports no CPU reading. */
  readonly busy: number | null;
  readonly threads: number;
  readonly usedBytes: number;
  readonly totalBytes: number;
}

export function numbersFromHost(host: HostView): MachineNumbers {
  return {
    busy: Math.round(host.cores.busy),
    threads: host.cores.total,
    usedBytes: host.memory.usedBytes,
    totalBytes: host.memory.totalBytes,
  };
}

export function numbersFromResources(sample: HostResourcesSnapshot): MachineNumbers {
  return {
    busy:
      sample.cpuUtilization === null ? null : Math.round(sample.cpuUtilization * sample.cpuCount),
    threads: sample.cpuCount,
    usedBytes: Math.max(0, sample.totalMemoryBytes - sample.availableMemoryBytes),
    totalBytes: sample.totalMemoryBytes,
  };
}

export type ResourcesReading =
  | { readonly kind: "known"; readonly numbers: MachineNumbers }
  | { readonly kind: "unknown"; readonly since: string };

/** Mirrors the coordinator's freshness rule: a sample is stale only once it is past its budget. */
export function readResources(sample: HostResourcesSnapshot, now: Date): ResourcesReading {
  if (now.getTime() > sample.sampledAt + RESOURCES_BUDGET_MS) {
    return { kind: "unknown", since: new Date(sample.sampledAt).toISOString() };
  }
  return { kind: "known", numbers: numbersFromResources(sample) };
}

export function lineTones(numbers: MachineNumbers): { busy: Tone; memory: Tone } {
  return {
    busy: numbers.busy === null ? "normal" : loadTone(numbers.busy, numbers.threads),
    memory: loadTone(numbers.usedBytes, numbers.totalBytes),
  };
}

/** Whole gigabytes from 10 up, one decimal below, so a small machine does not read "0 GB". */
export function formatGb(bytes: number): string {
  const gb = bytes / BYTES_PER_GB;
  return new Intl.NumberFormat(getFormattingLocale(), {
    maximumFractionDigits: gb < 10 ? 1 : 0,
    useGrouping: false,
  }).format(gb);
}

const PLATFORM_NAMES: Record<string, string> = {
  linux: "Linux",
  darwin: "macOS",
  win32: "Windows",
};

export const platformName = (platform: string): string => PLATFORM_NAMES[platform] ?? platform;

export interface CoreCell {
  readonly percent: number;
  readonly hot: boolean;
  readonly opacity: number;
}

export function coreCells(perCore: ReadonlyArray<number>): ReadonlyArray<CoreCell> {
  return perCore.map((use) => ({
    percent: Math.round(use * 100),
    hot: use >= HOT_CORE,
    opacity: Math.max(MIN_CELL_OPACITY, use * MAX_CELL_OPACITY),
  }));
}

export type MemoryPartKind = "agents" | "other" | "used" | "free";

export interface MemoryPart {
  readonly kind: MemoryPartKind;
  readonly bytes: number;
  /** Share of the machine's memory, 0 to 1. */
  readonly fraction: number;
}

export function memoryParts(memory: HostView["memory"]): ReadonlyArray<MemoryPart> {
  const used = Math.min(Math.max(0, memory.usedBytes), memory.totalBytes);
  const free = memory.totalBytes - used;
  const part = (kind: MemoryPartKind, bytes: number): MemoryPart => ({
    kind,
    bytes,
    fraction: memory.totalBytes > 0 ? bytes / memory.totalBytes : 0,
  });
  if (memory.agentsBytes === null) return [part("used", used), part("free", free)];
  const agents = Math.min(Math.max(0, memory.agentsBytes), used);
  return [part("agents", agents), part("other", used - agents), part("free", free)];
}

export const MEMORY_PART_LABELS: Record<MemoryPartKind, string | Msg> = {
  agents: msg({ context: "machine memory split, memory used by agents" })`Agents`,
  other: msg({ context: "machine memory split, memory used by everything but agents" })`Other`,
  used: msg({ context: "machine memory split, memory in use" })`Used`,
  free: msg({ context: "machine memory split, memory not in use" })`Free`,
};

type GroupKind = NonNullable<HostView["groups"]>["kind"];

export const GROUP_KIND_LABELS: Record<GroupKind, string | Msg> = {
  login: msg({ context: "machine card, threads grouped by operating system login" })`By login`,
  account: msg({ context: "machine card, threads grouped by agent account" })`By agent account`,
};

export const GROUP_KIND_TOOLTIPS: Record<GroupKind, string | Msg> = {
  login: msg({
    context: "machine card, why threads are grouped by login",
  })`Several logins on this machine, so grouped by login`,
  account: msg({
    context: "machine card, why threads are grouped by agent account",
  })`One login on this machine, so grouped by agent account`,
};

/** Two letters for a row's badge: the initials of two words, else the first two characters. */
export function badgeInitials(label: string): string {
  const words = label.trim().split(/\s+/).filter(Boolean);
  const letters =
    words.length >= 2
      ? [Array.from(words[0]!)[0]!, Array.from(words[1]!)[0]!]
      : Array.from(words[0] ?? "").slice(0, 2);
  return letters.join("").toUpperCase();
}

/** What the machine card draws beyond the line's own numbers; the host poll supplies none of it. */
export interface MachineDetail {
  readonly platform: string | null;
  readonly perCore: ReadonlyArray<number>;
  readonly agentsBytes: number | null;
  readonly groups: HostView["groups"];
}

export type MachineState =
  | { readonly kind: "loading" }
  | { readonly kind: "unreachable" }
  | {
      readonly kind: "unknown";
      readonly since: string;
      readonly source: CoordinatorSource;
    }
  | {
      readonly kind: "known";
      readonly numbers: MachineNumbers;
      readonly detail: MachineDetail;
    };

export type MachineFeed =
  | { readonly kind: "loading" | "failed" | "unavailable" }
  | {
      readonly kind: "live" | "lost";
      readonly snapshot: Pick<CoordinatorSnapshot, "host" | "sources">;
    };

export function resolveMachine(
  feed: MachineFeed,
  resources: AsyncResult.AsyncResult<HostResourcesSnapshot, unknown>,
  now: Date,
  lastGood?: string,
): MachineState {
  switch (feed.kind) {
    case "live":
    case "lost": {
      const fact = feed.snapshot.host;
      if (
        feed.kind === "live" &&
        fact.value === null &&
        fact.budgetSeconds === null &&
        lastGood === undefined
      ) {
        return { kind: "loading" };
      }
      const host =
        feed.kind === "lost"
          ? { kind: "unknown" as const, since: fact.observedAt }
          : readFact(fact, feed.snapshot.sources, now);
      if (host.kind === "unknown") {
        return {
          kind: "unknown",
          since: fact.value === null ? (lastGood ?? host.since) : host.since,
          source: fact.source,
        };
      }
      return {
        kind: "known",
        numbers: numbersFromHost(host.value),
        detail: {
          platform: host.value.platform,
          perCore: host.value.cores.perCore,
          agentsBytes: host.value.memory.agentsBytes,
          groups: host.value.groups,
        },
      };
    }
    case "failed":
      return { kind: "unreachable" };
    case "loading":
      return { kind: "loading" };
    case "unavailable": {
      if (resources._tag === "Failure") {
        const previous = Option.getOrUndefined(resources.previousSuccess);
        return previous === undefined
          ? { kind: "unreachable" }
          : {
              kind: "unknown",
              since: new Date(previous.value.sampledAt).toISOString(),
              source: "host",
            };
      }
      if (resources._tag !== "Success") return { kind: "loading" };
      const reading = readResources(resources.value, now);
      if (reading.kind === "unknown") {
        return { kind: "unknown", since: reading.since, source: "host" };
      }
      return {
        kind: "known",
        numbers: reading.numbers,
        detail: { platform: null, perCore: [], agentsBytes: null, groups: null },
      };
    }
  }
}
