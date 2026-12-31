import { minuteTick } from "@t3tools/client-runtime/clock";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
} from "@t3tools/client-runtime/environment";
import { formatCompactRelativeElapsed } from "@t3tools/client-runtime/relative-time";
import type { LiveMapServer } from "@t3tools/client-runtime/state/live-map/state";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { sidebarStatusCountsAsWaiting } from "@t3tools/client-runtime/state/sidebar-profiles/status";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { EyeIcon, LaptopIcon } from "lucide-react";
import { createContext, use, type ReactNode, useState, useSyncExternalStore } from "react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { tickTextContent } from "~/lib/tickTextContent";
import { cn } from "~/lib/utils";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useUiStateStore } from "~/uiStateStore";

import { resolveThreadLastVisitedAt, resolveWorkingStartedAt } from "../Sidebar.logic";
import { resolveSidebarThreadStatus } from "../sidebar/SidebarThreadRow";
import { ASK_STATUS } from "../sidebar/profiles/AskMark";
import { resolveThreadStatusPresentation, TopStatusIcon } from "../sidebar/threadRunStatus";
import {
  mapAskKindAtom,
  mapDecisionAtom,
  mapLinksToAtom,
  mapServerAtom,
  mapSilentSinceAtom,
  mapWaitsAtom,
  neverWaitsAtom,
  onClientClock,
} from "./liveMapAtoms";
import { MAP_TARGET, type MapCard, type MapCardProps, useMapAnchor } from "./mapCard";

export const MapCardsContext = createContext<Readonly<Record<string, MapCard>>>({});

export const MAP_ROW_CLASS =
  "flex w-full min-w-0 items-center gap-2.5 rounded-lg px-3 text-start text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
export const MAP_ASK_CLASS = "bg-ask/13";

export function MapSlot({ children }: { readonly children?: ReactNode }) {
  return (
    <span aria-hidden className="grid w-8 shrink-0 place-items-center">
      {children}
    </span>
  );
}

/** A one-line title that shows whole in a tooltip once it is cut off. */
export function MapTitle({
  text,
  className,
}: {
  readonly text: string | undefined;
  readonly className: string;
}) {
  const [cutOff, setCutOff] = useState(false);
  return (
    <SharedTooltipTrigger
      label={text}
      disabled={!cutOff}
      render={
        <span
          className={cn("truncate", className)}
          onPointerEnter={(event) => {
            const title = event.currentTarget;
            setCutOff(title.scrollWidth > title.clientWidth);
          }}
        />
      }
    >
      {text}
    </SharedTooltipTrigger>
  );
}

export function MapSince({ atMs }: { readonly atMs: number }) {
  const m = useMessages();
  return (
    <span
      data-map-time
      ref={tickTextContent((nowMs) => formatCompactRelativeElapsed(nowMs - atMs, m), true)}
      className="text-muted-foreground tabular-nums"
    />
  );
}

/** What a row says instead of a status while its server is out of contact. */
function useLostStatus(server: LiveMapServer | null) {
  const gt = useGT();
  if (server === null || server.contact === "live") return null;
  return {
    label: server.contact === "offline" ? gt`Offline` : gt`Reconnecting`,
    since: server.since,
    icon: "connection" as const,
    className: "text-muted-foreground",
  };
}

/** The sidebar's icon and word for a chat, and the time that goes with them. */
export function useMapThreadStatus(
  environmentId: EnvironmentId,
  shell: EnvironmentThreadShell | null,
) {
  const gt = useGT();
  const key = shell === null ? "" : scopedThreadKey({ environmentId, threadId: shell.id });
  const server = useAtomValue(mapServerAtom(environmentId));
  const hasDispatchDecision = useAtomValue(mapDecisionAtom(key));
  const localVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[key]);
  const lost = useLostStatus(server);
  const askKind = useAtomValue(mapAskKindAtom(key));
  const silentSince = useAtomValue(mapSilentSinceAtom(key));
  const wokeAt = useSyncExternalStore(minuteTick.subscribe, () =>
    shell === null ? null : threadWokeAt(shell, { now: new Date().toISOString() }),
  );
  if (lost !== null) return { ...lost, live: false, ended: false };
  if (shell === null) return null;
  const { status, topStatus } = resolveSidebarThreadStatus(
    shell,
    resolveThreadLastVisitedAt(shell.lastVisitedAt, localVisitedAt),
    wokeAt,
    gt,
    { hasDispatchDecision },
  );
  const at =
    status === "preparing" || status === "working"
      ? resolveWorkingStartedAt(shell)
      : (shell.latestRun?.completedAt ?? shell.updatedAt);
  // A row that is marked as waiting says why, where its status alone reads as finished.
  const shown =
    askKind === null || sidebarStatusCountsAsWaiting(status)
      ? topStatus
      : resolveThreadStatusPresentation(gt, {
          status: ASK_STATUS[askKind],
          goal: false,
          woke: false,
          unread: false,
        });
  // A turn that ended or waits is not silence, so only a chat that reads Working loses its signal.
  if (silentSince !== null && status === "working" && shown === topStatus) {
    return {
      label: gt`No signal`,
      icon: "connection" as const,
      className: "text-warning-foreground",
      since: silentSince,
      live: true,
      ended: false,
    };
  }
  return {
    label: askKind === "possible-question" ? gt`May have a question` : (shown?.label ?? null),
    icon: shown?.icon ?? null,
    className: shown?.className ?? "",
    since: at === null ? null : onClientClock(environmentId, at),
    live: true,
    // The row reads Done or only an age.
    ended: askKind === null && (shown === null || shown.icon === "done"),
  };
}

/** A card's own status, or Waiting once its turn has ended with chats under it unfinished. */
export function useMapHeaderStatus(
  nodeId: string,
  status: ReturnType<typeof useMapThreadStatus>,
): ReturnType<typeof useMapThreadStatus> {
  const gt = useGT();
  const waits = useAtomValue(status?.ended ? mapWaitsAtom(nodeId) : neverWaitsAtom);
  if (status === null || !waits) return status;
  return {
    ...status,
    label: gt({ context: "thread status" })`Waiting`,
    icon: "waiting",
    className: "text-muted-foreground",
  };
}

function MapStatusIcon({ status }: { readonly status: ReturnType<typeof useMapThreadStatus> }) {
  return (
    <MapSlot>
      {status?.icon ? (
        <span className={cn("[&_svg]:size-4", status.className)}>
          <TopStatusIcon icon={status.icon} />
        </span>
      ) : null}
    </MapSlot>
  );
}

export function MapStatusWords({
  status,
}: {
  readonly status: ReturnType<typeof useMapThreadStatus>;
}) {
  if (status === null) return null;
  return (
    <span className={cn("shrink-0 whitespace-nowrap", status.className)}>
      {status.label}
      {status.since !== null ? (
        <>
          {status.label ? " " : null}
          <MapSince atMs={status.since} />
        </>
      ) : null}
    </span>
  );
}

/** The chat's running helpers. Nothing while its server is out of contact or there are none. */
export function MapHelpers({
  status,
  shell,
}: {
  readonly status: ReturnType<typeof useMapThreadStatus>;
  readonly shell: EnvironmentThreadShell | null;
}) {
  const gt = useGT();
  const count = status?.live ? (shell?.runningSubagentCount ?? 0) : 0;
  if (count === 0) return null;
  return (
    <span className="flex shrink-0 items-center gap-2 text-muted-foreground text-xs">
      <span aria-hidden className="flex items-center gap-1">
        {Array.from({ length: Math.min(count, 6) }, (_, index) => (
          <span key={index} className="size-1.5 rounded-full bg-info" />
        ))}
      </span>
      <span className="whitespace-nowrap tabular-nums">
        {count === 1 ? gt`1 helper` : gt`${{ count }} helpers`}
      </span>
    </span>
  );
}

/** Who follows this node: read out on a wide screen, shown on a phone, which has no lines. */
function Followers({ id }: { readonly id: string }) {
  const gt = useGT();
  const cards = use(MapCardsContext);
  const links = useAtomValue(mapLinksToAtom(id));
  return links.map((link) => {
    const Badge = cards[link.kind]?.Badge;
    return Badge ? (
      <span key={link.id} className="flex shrink-0 items-center gap-1 sm:sr-only">
        <span className="sr-only">{gt`Followed by`}</span>
        <Badge id={link.from} />
      </span>
    ) : null;
  });
}

/**
 * The "Follows" row of a card that lines leave from. Each line needs its own anchor, so they are
 * stacked at the row's edge. A phone draws no lines and leaves the row out.
 */
export function MapFollowsRow({
  linkIds,
  tone,
}: {
  readonly linkIds: ReadonlyArray<string>;
  readonly tone: string;
}) {
  const gt = useGT();
  const anchor = useMapAnchor();
  if (linkIds.length === 0) return null;
  return (
    <div className="relative flex min-h-8 items-center gap-2.5 px-3 text-sm max-sm:hidden">
      {linkIds.map((linkId) => (
        <span
          key={linkId}
          {...anchor("out", linkId, tone)}
          className="absolute inset-y-0 start-0 w-0"
        />
      ))}
      <MapSlot>
        <EyeIcon className="size-4 text-icon-muted" />
      </MapSlot>
      <span className="flex-1">{gt`Follows`}</span>
      <span className="text-muted-foreground text-xs tabular-nums">{linkIds.length}</span>
    </div>
  );
}

function ChatCard({ id, node, nested, children }: MapCardProps) {
  const gt = useGT();
  const anchor = useMapAnchor();
  const ref = parseScopedThreadKey(id.slice("chat:".length))!;
  const shell = useQuietThreadShell(ref);
  const project = useProject(
    shell === null ? null : scopeProjectRef(ref.environmentId, shell.projectId),
  );
  const status = useMapThreadStatus(ref.environmentId, shell);
  const server = useAtomValue(mapServerAtom(ref.environmentId));
  const elsewhere = ref.environmentId !== usePrimaryEnvironmentId();
  const launched = nested && node.column === "talk";
  return (
    <>
      <div {...anchor("in", id)}>
        <Link
          {...MAP_TARGET}
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(ref)}
          className={cn(
            MAP_ROW_CLASS,
            launched ? "py-1.5" : "py-2",
            node.needsYou && MAP_ASK_CLASS,
          )}
        >
          <MapStatusIcon status={status} />
          <span className="min-w-0 flex-1">
            <MapTitle
              text={shell?.title}
              className={cn(
                "block text-foreground",
                nested ? "leading-5" : "font-medium text-sm leading-5.5",
              )}
            />
            <span className="flex min-w-0 items-center gap-x-1.5 text-muted-foreground text-xs leading-4.5 max-sm:flex-wrap">
              <MapStatusWords status={status} />
              {project ? (
                // One unit, so a wrapped line never ends on the dot.
                <span className="flex min-w-0 items-center gap-1.5">
                  <span aria-hidden>·</span>
                  <span className="truncate">{project.title}</span>
                </span>
              ) : null}
              {elsewhere ? (
                <LaptopIcon
                  role="img"
                  aria-label={server?.label ?? gt`Another machine`}
                  className="size-3.5 shrink-0"
                />
              ) : null}
              <Followers id={id} />
            </span>
          </span>
          <MapHelpers status={status} shell={shell} />
        </Link>
      </div>
      <div className="ps-7">{children}</div>
    </>
  );
}

export const chatCard: MapCard = { Card: ChatCard };
