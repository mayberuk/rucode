import { useAtomValue } from "@effect/atom-react";
import { environmentPoolBook } from "@t3tools/client-runtime/state/accountPools";
import { sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { SidebarProfile } from "@t3tools/contracts/settings";

import { accountPools } from "../../state/accountPools";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { isClaudeThread } from "../cliSession.logic";
import { useCoordinatorFeed, useCoordinatorThreadIds } from "../coordinator/useCoordinator";
import { canBecomeChief, coordinatorMenuState, isTopLevelThread } from "../threadActionMenu.logic";
import { setupChats, type SetupChat } from "./chiefSetup.logic";
import { useMachineOwner } from "./useMachineOwner";

/** The chats offered to become Chief, in the order offered. Null while that is not known yet. */
export function useChiefChats(
  environmentId: EnvironmentId,
  providers: ReadonlyArray<ServerProvider> | undefined,
  workspace: SidebarProfile | null,
): ReadonlyArray<SetupChat> | null {
  const threads = useQuietThreadShells();
  const projects = useProjects();
  const feed = useCoordinatorFeed(environmentId);
  const coordinatorThreadId = useCoordinatorThreadIds().get(environmentId);
  const mayChange = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const pools = useAtomValue(accountPools.fleetAtom);
  const owner = useMachineOwner(environmentId, workspace);
  const read = pools.machines.find((row) => row.environmentId === environmentId)?.snapshot;
  if (providers === undefined || read === undefined || read === "loading") return null;
  if (!mayChange) return [];
  const claude = threads.filter(
    (thread) =>
      thread.environmentId === environmentId &&
      thread.archivedAt === null &&
      isClaudeThread(thread, providers),
  );
  // Offering a new chat before the coordinator is read would hide the chats there are.
  if (claude.length > 0 && feed.kind === "loading") return null;
  const open = claude.flatMap((thread) => {
    if (thread.id === coordinatorThreadId) return [];
    const state = coordinatorMenuState(feed, thread.id);
    // Offered although watched: the server ends the watch before the chat becomes Chief.
    const offered = canBecomeChief(
      { isTopLevel: isTopLevelThread(thread.lineage), isClaude: true },
      state && { ...state, isCoordinated: false },
    );
    return offered ? [{ ...thread, watched: state?.isCoordinated === true }] : [];
  });
  const shared = new Set(
    open.map(({ title }) => title).filter((title, at, all) => all.indexOf(title) !== at),
  );
  const projectName = (projectId: string) =>
    projects.find((project) => project.environmentId === environmentId && project.id === projectId)
      ?.title;
  const newestFirst = sortThreads(open, "updated_at").map(
    ({ id, title, projectId, modelSelection, accountPool, pinnedAt, watched }) => ({
      id,
      name: title,
      ...(shared.has(title) && projectName(projectId) ? { detail: projectName(projectId)! } : {}),
      model: modelSelection.model,
      instanceId: modelSelection.instanceId,
      poolId: accountPool?.poolId ?? null,
      pinned: pinnedAt !== null,
      watched,
    }),
  );
  return setupChats(newestFirst, environmentPoolBook(pools, environmentId), environmentId, owner);
}
