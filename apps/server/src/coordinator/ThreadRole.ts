import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isJarvisThread } from "@t3tools/contracts/jarvis";
import {
  isDelegatedAppThread,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export type ThreadRole = "chief" | "coordinator" | "agent-chat" | "helper" | "own-chat";

export type RoleThread = Pick<
  OrchestrationV2AppThread,
  "id" | "createdBy" | "lineage" | "delegatedFrom" | "handedOffFrom" | "tags"
>;

export function threadRole(
  thread: RoleThread,
  facts: {
    readonly chiefThreadId: ThreadId | null;
    readonly coordinatorThreadId: ThreadId | null;
    readonly startedByPerson: boolean;
  },
): ThreadRole {
  if (thread.id === facts.chiefThreadId) return "chief";
  if (thread.id === facts.coordinatorThreadId) return "coordinator";
  if (isDelegatedAppThread(thread)) return "helper";
  if (thread.createdBy === "system" && thread.lineage.parentThreadId !== null) return "helper";
  return facts.startedByPerson || isJarvisThread(thread) ? "own-chat" : "agent-chat";
}

export interface RoleSetup {
  readonly restartTokens: number;
  readonly keepLarger: boolean;
  readonly disallowedTools: ReadonlyArray<string>;
  readonly skillListChars: number | null;
}

const agentSetup = {
  restartTokens: 333_000,
  keepLarger: false,
  disallowedTools: ["Workflow", "ReportFindings"],
  skillListChars: 8_000,
} satisfies RoleSetup;

export const ROLE_SETUP: Readonly<Record<ThreadRole, RoleSetup>> = {
  chief: {
    restartTokens: 400_000,
    keepLarger: false,
    disallowedTools: [],
    skillListChars: null,
  },
  coordinator: agentSetup,
  "agent-chat": agentSetup,
  helper: {
    ...agentSetup,
    restartTokens: 300_000,
    disallowedTools: [...agentSetup.disallowedTools, "ScheduleWakeup"],
  },
  "own-chat": {
    restartTokens: 400_000,
    keepLarger: true,
    disallowedTools: [],
    skillListChars: null,
  },
};

export const agentRun = (role: ThreadRole): boolean =>
  role === "coordinator" || role === "agent-chat" || role === "helper";

/** Provider adapters are built below the registry, which fills this slot while it is running. */
export class ThreadRoleSlot extends Context.Reference<{
  current: ((thread: RoleThread) => Effect.Effect<ThreadRole | null>) | null;
}>("t3/coordinator/ThreadRoleSlot", { defaultValue: () => ({ current: null }) }) {}
