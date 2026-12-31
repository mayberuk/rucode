import * as DateTime from "effect/DateTime";
import type { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RemoteOversight, OverseenLink, OverseenReason } from "@t3tools/contracts/coordinator";
import type {
  OrchestrationV2Actor,
  OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";

import { isPairSeatThreadId } from "../pairSeatThreadId.ts";
import type { Resolution } from "./CoordinatorDirectory.ts";
import { shellCommands } from "./shellCommands.ts";

/** The `dp initiative` verbs are the ones a driver runs; the rest only read or are a coordinator's. */
const INITIATIVE_VERBS = new Set([
  "init",
  "from-spec",
  "resume",
  "reopen",
  "append",
  "probe",
  "sweep",
  "close",
]);
const SLASH_COMMAND = /^\s*\/dispatch:(plan|initiative|execute)(?![\w-])([^\n]*)/;
const HELP_FLAG = /(?:^|\s)(?:--help|-h)(?![\w-])/;

/** A message starts dispatch work only by being the command; one that names it starts nothing. */
export function dispatchMessageReason(
  text: string,
): Extract<OverseenReason, "dispatch-driver" | "dispatch-planner"> | null {
  const [, name, rest = ""] = SLASH_COMMAND.exec(text) ?? [];
  if (name === undefined || HELP_FLAG.test(rest)) return null;
  return name === "plan" ? "dispatch-planner" : "dispatch-driver";
}

type ShellPath = Parameters<typeof shellCommands>[0];
/** Commands that run the command handed to them, which the shell parser does not look into. */
const RUNNERS = new Set(["aspc", "setsid", "taskset", "stdbuf", "ionice", "flock", "systemd-run"]);
const SHELLS = new Set(["bash", "sh", "zsh"]);
/** Past this an unparsable line is left alone, since finding its readable start gets slow. */
const PREFIX_SEARCH_CHARS = 8_000;

function runsDispatch(path: ShellPath, name: string, args: ReadonlyArray<string>): boolean {
  const separator = args.indexOf("--");
  if (RUNNERS.has(name) || (name === "dp" && args[0] === "gate-lock")) {
    const start =
      separator >= 0
        ? separator + 1
        : args.findIndex((arg) => path.basename(arg) === "dp" || SHELLS.has(arg));
    const [command, ...rest] = start < 0 ? [] : args.slice(start);
    return command !== undefined && runsDispatch(path, path.basename(command), rest);
  }
  if (SHELLS.has(name)) {
    const flag = args.findIndex((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
    const script = flag < 0 ? undefined : args[flag + 1];
    return script !== undefined && dispatchShellReason(path, script) !== null;
  }
  const [group, verb = ""] = args;
  return (
    name === "dp" &&
    !args.includes("--help") &&
    !args.includes("-h") &&
    (group === "wave"
      ? verb === "run" || verb === "gate"
      : group === "initiative" && INITIATIVE_VERBS.has(verb))
  );
}

/** A shell construct the parser cannot read ends what it reads, not the commands before it. */
function readableCommands(path: ShellPath, line: string) {
  let end = line.length;
  while (end > 0) {
    const commands = shellCommands(path, line.slice(0, end), undefined);
    if (commands !== null) return commands;
    if (line.length > PREFIX_SEARCH_CHARS) return [];
    end = Math.max(line.lastIndexOf("\n", end - 1), line.lastIndexOf(";", end - 1));
  }
  return [];
}

/** Whether a shell line runs `dp` on a wave or an initiative, rather than searching or writing it. */
export function dispatchShellReason(path: ShellPath, line: string): "dispatch-driver" | null {
  if (!line.includes("dp")) return null;
  return readableCommands(path, line).some(({ name, args }) => runsDispatch(path, name, args))
    ? "dispatch-driver"
    : null;
}

export interface OverseeCandidate {
  readonly threadId: ThreadId;
  readonly parentThreadId: ThreadId | null;
  readonly relationshipToParent: OrchestrationV2AppThread["lineage"]["relationshipToParent"];
  readonly delegatedFromThreadId: ThreadId | null;
  /** Only a launch from this machine; another machine's thread ids mean nothing here. */
  readonly launchedFromThreadId: ThreadId | null;
  readonly createdBy: OrchestrationV2Actor;
  readonly createdAt: IsoDateTime;
}

type LaunchOrigin = Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom"> &
  Partial<Pick<OrchestrationV2AppThread, "launchedFrom">>;

const localLauncher = ({ launchedFrom }: LaunchOrigin): ThreadId | null =>
  launchedFrom === undefined || launchedFrom.environmentId !== undefined
    ? null
    : launchedFrom.threadId;

/** Launched as a top-level thread of its own, so its link passes nothing down. */
export const isLaunchedAlone = (thread: LaunchOrigin): boolean =>
  localLauncher(thread) !== null &&
  thread.lineage.parentThreadId === null &&
  thread.delegatedFrom === undefined;

export const candidateOf = (
  thread: LaunchOrigin & Pick<OrchestrationV2AppThread, "id" | "createdBy" | "createdAt">,
): OverseeCandidate => ({
  threadId: thread.id,
  parentThreadId: thread.lineage.parentThreadId,
  relationshipToParent: thread.lineage.relationshipToParent,
  delegatedFromThreadId: thread.delegatedFrom?.threadId ?? null,
  launchedFromThreadId: localLauncher(thread),
  createdBy: thread.createdBy,
  createdAt: DateTime.formatIso(thread.createdAt),
});

export interface OverseeState {
  readonly coordinatorThreadId: ThreadId | null;
  /** When that thread became the coordinator; null when unknown, which counts no lineage. */
  readonly coordinatorSince: IsoDateTime | null;
  /** Released links included: a released thread is never linked again automatically. */
  readonly linkOf: (threadId: ThreadId) => OverseenLink | undefined;
  readonly launchedAlone: (threadId: ThreadId) => boolean;
}

/**
 * Lineage only proves a launch for a thread the person did not create and that came into being after
 * its coordinator did: a person's fork of a launched thread, or a child of a thread that predates
 * the coordinator, has the same lineage and is still the person's.
 */
const createdByCoordinatorEra = (candidate: OverseeCandidate, state: OverseeState): boolean =>
  candidate.createdBy !== "user" &&
  state.coordinatorSince !== null &&
  Date.parse(candidate.createdAt) >= Date.parse(state.coordinatorSince);

/**
 * The lineage triggers: launched by the coordinator or by a thread it launched.
 * A fork never proves a launch: any caller, the person's own thread or their MCP client, can make
 * one, and the server cannot tell who asked.
 */
export function lineageReason(
  candidate: OverseeCandidate,
  state: OverseeState,
): OverseenReason | null {
  const coordinator = state.coordinatorThreadId;
  if (coordinator === null || candidate.threadId === coordinator) return null;
  if (isPairSeatThreadId(candidate.threadId)) return null;
  if (createdByCoordinatorEra(candidate, state) && candidate.launchedFromThreadId === coordinator)
    return "launched-by-coordinator";
  const launchers = createdByCoordinatorEra(candidate, state)
    ? [
        candidate.relationshipToParent === "fork" ? null : candidate.parentThreadId,
        candidate.delegatedFromThreadId,
      ].filter((id): id is ThreadId => id !== null)
    : [];
  for (const launcher of launchers) {
    if (launcher === coordinator) return "launched-by-coordinator";
    const link = state.linkOf(launcher);
    if (
      link !== undefined &&
      link.releasedAt === null &&
      link.overseerThreadId === coordinator &&
      link.reason === "launched-by-coordinator" &&
      !state.launchedAlone(launcher)
    ) {
      return "launched-by-coordinator";
    }
  }
  return null;
}

/**
 * The link an automatic trigger adds, or null for Chief, when the thread already has one, released
 * or not, or when the coordinator its scope names is unreachable: a later event on the thread tries again.
 */
export function autoLink(
  threadId: ThreadId,
  reason: OverseenReason,
  state: OverseeState & { readonly chiefThreadId: ThreadId | null },
  now: IsoDateTime,
  resolution: Resolution,
): OverseenLink | RemoteOversight | null {
  const coordinator = state.coordinatorThreadId;
  if (
    threadId === coordinator ||
    threadId === state.chiefThreadId ||
    state.linkOf(threadId) !== undefined ||
    resolution.kind === "unreachable" ||
    (resolution.kind === "none" && reason !== "launched-by-coordinator")
  )
    return null;
  if (resolution.kind === "peer")
    return {
      environmentId: resolution.peer.environmentId,
      coordinatorName: resolution.peer.name,
      matchedBy: reason === "launched-by-coordinator" ? "scope" : "dispatch",
      createdAt: now,
      releasedAt: null,
    };
  if (coordinator === null) return null;
  return {
    threadId,
    overseerThreadId: coordinator,
    reason,
    createdAt: now,
    createdBy: "auto",
    releasedAt: null,
  };
}
