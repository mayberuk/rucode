import { sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";

import { useQuietThreadShells } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { isClaudeThread } from "../cliSession.logic";
import { useCoordinatorFeed, useCoordinatorThreadIds } from "../coordinator/useCoordinator";
import { canBecomeChief, coordinatorMenuState, isTopLevelThread } from "../threadActionMenu.logic";

/** The chats set-up offers to make Chief, newest first. Null while that is not known yet. */
export function useChiefChats(
  environmentId: EnvironmentId,
  providers: ReadonlyArray<ServerProvider> | undefined,
) {
  const threads = useQuietThreadShells();
  const feed = useCoordinatorFeed(environmentId);
  const coordinatorThreadId = useCoordinatorThreadIds().get(environmentId);
  const mayChange = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  if (providers === undefined) return null;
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
  return sortThreads(open, "updated_at").map(({ id, title, watched }) => ({
    id,
    name: title,
    watched,
  }));
}
