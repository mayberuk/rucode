import { useAtomValue } from "@effect/atom-react";
import { environmentPoolBook } from "@t3tools/client-runtime/state/accountPools";
import { sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ServerProvider,
  type SidebarProfile,
} from "@t3tools/contracts";

import { accountPools } from "../../state/accountPools";
import { useQuietThreadShells } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { isClaudeThread } from "../cliSession.logic";
import { useCoordinatorFeed, useCoordinatorThreadIds } from "../coordinator/useCoordinator";
import { canBecomeChief, coordinatorMenuState, isTopLevelThread } from "../threadActionMenu.logic";
import { setupChats, type SetupChat } from "./chiefSetup.logic";

/** The chats offered to become Chief, in the order offered. Null while that is not known yet. */
export function useChiefChats(
  environmentId: EnvironmentId,
  providers: ReadonlyArray<ServerProvider> | undefined,
  workspace: SidebarProfile | null,
): ReadonlyArray<SetupChat> | null {
  const threads = useQuietThreadShells();
  const feed = useCoordinatorFeed(environmentId);
  const coordinatorThreadId = useCoordinatorThreadIds().get(environmentId);
  const mayChange = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const pools = useAtomValue(accountPools.fleetAtom);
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
  const newestFirst = sortThreads(open, "updated_at").map(
    ({ id, title, modelSelection, accountPool, pinnedAt, watched }) => ({
      id,
      name: title,
      model: modelSelection.model,
      instanceId: modelSelection.instanceId,
      poolId: accountPool?.poolId ?? null,
      pinned: pinnedAt !== null,
      watched,
    }),
  );
  return setupChats(
    newestFirst,
    environmentPoolBook(pools, environmentId),
    environmentId,
    workspace,
  );
}
