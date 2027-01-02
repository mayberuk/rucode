import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { coordinatorNodeId } from "@t3tools/client-runtime/state/live-map/coordinator";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { useUiStateStore } from "~/uiStateStore";

import type { CoordinatorFeed } from "../coordinator/coordinatorView.logic";
import { mapWaitsAtom, neverWaitsAtom } from "../liveMap/liveMapAtoms";
import { resolveSidebarRowStatus, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { runMarkSummary } from "./coordinatorSidebar.logic";
import {
  resolveThreadStatusPresentation,
  TopStatusIcon,
  useThreadRunStatus,
} from "./threadRunStatus";

type StatusPresentation = NonNullable<ReturnType<typeof resolveThreadStatusPresentation>>;

/** What a coordinator's sidebar row says about its own chat, in every sidebar layout. */
export function useCoordinatorStatus({
  environmentId,
  threadId,
  feed,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly feed: CoordinatorFeed;
  readonly now: Date;
}): StatusPresentation | null {
  const gt = useGT();
  const ref = threadId === null ? null : scopeThreadRef(environmentId, threadId);
  const shell = useQuietThreadShell(ref);
  const localLastVisitedAt = useUiStateStore((state) =>
    ref === null ? undefined : state.threadLastVisitedAtById[scopedThreadKey(ref)],
  );
  const visited =
    shell === null
      ? null
      : {
          ...shell,
          lastVisitedAt: resolveThreadLastVisitedAt(shell.lastVisitedAt, localLastVisitedAt),
        };
  const runStatus = useThreadRunStatus({
    status: visited === null ? "ready" : resolveSidebarRowStatus(visited),
    isWoke: false,
    isUnread: visited !== null && hasUnseenCompletion(visited),
    goalActive: false,
  });
  const ended = runStatus === null || runStatus.icon === "done";
  const chatsUnfinished = useAtomValue(
    feed.kind === "live" && ended ? mapWaitsAtom(coordinatorNodeId(environmentId)) : neverWaitsAtom,
  );

  if (feed.kind !== "live") return null;
  if (runStatus?.icon !== "waiting" && !chatsUnfinished) return runStatus;
  // A thread that needs the person outranks Waiting.
  if (runMarkSummary(feed, now).needsYou > 0) return null;
  return resolveThreadStatusPresentation(gt, {
    status: "waiting",
    goal: false,
    woke: false,
    unread: false,
  });
}

export function CoordinatorStatus({ status }: { readonly status: StatusPresentation }) {
  return (
    <span
      data-coordinator-status={status.icon}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-xs font-medium",
        status.className,
      )}
    >
      <TopStatusIcon icon={status.icon} className="size-3" />
      {status.label}
    </span>
  );
}
