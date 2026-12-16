import { EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { useCoordinatorFeed } from "../components/coordinator/useCoordinator";
import { useParams } from "@tanstack/react-router";

import {
  resolveThreadRouteRef,
  resolveThreadRouteTarget,
  type ThreadRouteTarget,
} from "../threadRoutes";

function useThreadRouteIds() {
  const environmentId = useParams({ strict: false, select: (params) => params.environmentId });
  const threadId = useParams({ strict: false, select: (params) => params.threadId });
  const coordinatorId = environmentId && !threadId ? EnvironmentId.make(environmentId) : null;
  const feed = useCoordinatorFeed(coordinatorId);
  const backingThread =
    coordinatorId &&
    (feed.kind === "live" || feed.kind === "lost") &&
    feed.snapshot.profile !== null
      ? feed.snapshot.coordinatorThreadId
      : null;
  return { environmentId, threadId: threadId ?? backingThread ?? undefined };
}

export function useThreadRouteTarget(): ThreadRouteTarget | null {
  const { environmentId, threadId } = useThreadRouteIds();
  const draftId = useParams({ strict: false, select: (params) => params.draftId });
  return resolveThreadRouteTarget({ environmentId, threadId, draftId });
}

export function useThreadRouteRef(): ScopedThreadRef | null {
  return resolveThreadRouteRef(useThreadRouteIds());
}
