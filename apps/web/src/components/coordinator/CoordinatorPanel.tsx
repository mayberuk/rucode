import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CompassIcon, ServerOffIcon, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { resolveCoordinatorThreadId } from "../../threadRoutes";
import { ThreadRouteView } from "../ThreadRouteView";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { useCoordinatorFeed } from "./useCoordinator";

function PanelMessage({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 pt-8 pb-6 text-center">
      <Icon aria-hidden className="size-4 text-icon-muted" />
      <p className="text-sm font-medium text-foreground/80">{title}</p>
      {children}
    </div>
  );
}

export function CoordinatorPanel({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const feed = useCoordinatorFeed(environmentId);
  if (feed.kind === "loading")
    return (
      <div aria-busy="true" aria-label={gt`Loading coordinated threads`} className="flex flex-col">
        {[62, 48, 70, 55, 40, 58].map((width) => (
          <div key={width} data-skeleton-row="" className="flex flex-col gap-2 px-2.5 py-2.5">
            <Skeleton className="h-3" style={{ width: `${width}%` }} />
            <Skeleton className="h-2" style={{ width: `${Math.round(width * 0.6)}%` }} />
          </div>
        ))}
      </div>
    );
  if (feed.kind === "failed" || feed.kind === "unavailable") {
    const title =
      feed.kind === "failed"
        ? feed.detail
        : feed.reason === "not-configured"
          ? gt`The coordinator is not running here`
          : feed.reason === "not-supported"
            ? gt`This server has no coordinator`
            : gt`You do not have permission to see the coordinator`;
    return (
      <PanelMessage icon={ServerOffIcon} title={title}>
        <Button size="sm" variant="outline" onClick={() => feed.retry?.()}>{gt`Retry`}</Button>
      </PanelMessage>
    );
  }
  const threadId = resolveCoordinatorThreadId(feed.snapshot);
  if (!threadId)
    return (
      <PanelMessage icon={CompassIcon} title={gt`No coordinator on this login`}>
        <Button
          size="sm"
          render={<Link to="/settings/coordinators" search={{ environment: environmentId }} />}
        >{gt`Settings › Coordinators`}</Button>
      </PanelMessage>
    );
  return (
    <ThreadRouteView
      target={{ kind: "server", threadRef: scopeThreadRef(environmentId, threadId) }}
    />
  );
}
