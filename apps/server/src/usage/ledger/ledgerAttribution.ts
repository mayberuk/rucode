import type { AccountKey } from "@t3tools/contracts/accounts";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  UsageRecordSource,
  type UsageConsumer,
  type UsageRecord,
  type UsageRecordOrigin,
} from "@t3tools/contracts/usageLedger";
import * as Schema from "effect/Schema";

import type { InitiativeAttribution } from "../usageInitiativeAttribution.ts";

/** The RuCode thread whose attempt ran a native session. */
export interface SessionJoin {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId | null;
  readonly providerInstanceId: ProviderInstanceId | null;
}

export interface ProjectRoot {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
}

export interface RecordAttributionInput {
  readonly origin: UsageRecordOrigin;
  /** A RuCode text-generation result. */
  readonly textGeneration: boolean;
  /** The alias known for the record's provider account hash. */
  readonly aliasAccountKey: AccountKey | null;
  /** The binding of the record's instance (see `recordInstanceId`) at the record's time. */
  readonly bindingAccountKey: AccountKey | null;
  readonly session: SessionJoin | null;
  /** The instance whose usage directory holds the file, when exactly one does. */
  readonly directoryInstanceId: ProviderInstanceId | null;
  /** A Claude sidechain record. */
  readonly sidechain: boolean;
  readonly initiative: InitiativeAttribution | null;
  /** OTel `t3.initiative` and `t3.source` resource attributes. */
  readonly otel: { readonly initiative: string | null; readonly source: string | null } | null;
  readonly cwd: string | null;
  readonly projects: ReadonlyArray<ProjectRoot>;
  readonly homeDirectory: string;
}

export type RecordAttribution = Pick<
  UsageRecord,
  | "accountKey"
  | "providerInstanceId"
  | "threadId"
  | "projectId"
  | "initiative"
  | "folder"
  | "source"
>;

const isUsageSource = Schema.is(UsageRecordSource);
const COORDINATOR_RULES: ReadonlySet<InitiativeAttribution["rule"]> = new Set([
  "registry-orchestrator",
  "pair-seat",
]);

const trimSeparators = (path: string) => (path.length > 1 ? path.replace(/[/\\]+$/, "") : path);

const isWithin = (root: string, folder: string) => {
  const base = trimSeparators(root);
  return (
    folder === base ||
    folder.startsWith(base.endsWith("/") || base.endsWith("\\") ? base : `${base}/`) ||
    folder.startsWith(`${base}\\`)
  );
};

export function recordInstanceId(
  input: Pick<RecordAttributionInput, "session" | "directoryInstanceId">,
): ProviderInstanceId | null {
  return input.session?.providerInstanceId ?? input.directoryInstanceId;
}

/** @public */
export function projectForFolder(
  folder: string,
  projects: ReadonlyArray<ProjectRoot>,
): ProjectId | null {
  let best: ProjectRoot | null = null;
  for (const project of projects) {
    if (!isWithin(project.workspaceRoot, folder)) continue;
    if (best === null || trimSeparators(project.workspaceRoot).length > best.workspaceRoot.length) {
      best = { ...project, workspaceRoot: trimSeparators(project.workspaceRoot) };
    }
  }
  return best?.projectId ?? null;
}

/** The folder with the home directory written `~`; folders outside home are unchanged. */
export function homeRelativeFolder(folder: string, homeDirectory: string): string {
  const home = trimSeparators(homeDirectory);
  if (home.length === 0 || !isWithin(home, folder)) return folder;
  return `~${folder.slice(home.length)}`;
}

function sourceOf(input: RecordAttributionInput, initiative: string | null): UsageRecordSource {
  if (input.textGeneration) return "textGeneration";
  if (input.sidechain) return "subagent";
  if (input.initiative !== null && COORDINATOR_RULES.has(input.initiative.rule)) {
    return "coordinator";
  }
  if (input.session !== null) return "thread";
  if (initiative !== null) return "dispatch";
  if (input.origin === "transcript") return "terminal";
  const otelSource = input.otel?.source;
  if (otelSource != null && isUsageSource(otelSource)) return otelSource;
  return "unknown";
}

export function attributeRecord(input: RecordAttributionInput): RecordAttribution {
  const accountKey = input.aliasAccountKey ?? input.bindingAccountKey ?? null;
  const providerInstanceId = recordInstanceId(input);
  const threadId = input.session?.threadId ?? null;
  const projectId =
    input.session?.projectId ??
    (input.cwd === null ? null : projectForFolder(input.cwd, input.projects));
  const initiative = input.initiative?.slug ?? input.otel?.initiative ?? null;
  return {
    accountKey,
    providerInstanceId,
    threadId,
    projectId,
    initiative,
    folder:
      projectId === null && input.cwd !== null
        ? homeRelativeFolder(input.cwd, input.homeDirectory)
        : null,
    source: sourceOf(input, initiative),
  };
}

/** Who a record counts toward in the activity and window views; subagents count toward their parent thread. */
export function usageConsumerOf(
  record: Pick<UsageRecord, "initiative" | "source" | "threadId" | "folder" | "projectId">,
): UsageConsumer {
  const base = { label: null, threadId: record.threadId, initiative: record.initiative };
  if (record.initiative !== null) {
    return { ...base, kind: "initiative", key: record.initiative };
  }
  if (record.source === "coordinator") {
    return { ...base, kind: "coordinator", key: record.threadId ?? "coordinator" };
  }
  if (record.threadId !== null) return { ...base, kind: "thread", key: record.threadId };
  if (record.source === "textGeneration") {
    return { ...base, kind: "textGeneration", key: "textGeneration" };
  }
  if (record.source === "terminal") {
    return { ...base, kind: "terminal", key: record.folder ?? record.projectId ?? "terminal" };
  }
  return { ...base, kind: "unknown", key: "unknown" };
}
