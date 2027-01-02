import { minuteTick, toServerClock } from "@t3tools/client-runtime/clock";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
} from "@t3tools/client-runtime/environment";
import { formatCompactRelativeElapsed } from "@t3tools/client-runtime/relative-time";
import type { MapLink } from "@t3tools/client-runtime/state/live-map";
import type { LiveMapServer } from "@t3tools/client-runtime/state/live-map/state";
import { resolveThreadProviderStack } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { sidebarStatusCountsAsWaiting } from "@t3tools/client-runtime/state/sidebar-profiles/status";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { EyeIcon } from "lucide-react";
import { createContext, use, type ReactNode, useState, useSyncExternalStore } from "react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { tickTextContent } from "~/lib/tickTextContent";
import { cn } from "~/lib/utils";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useUiStateStore } from "~/uiStateStore";

import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import { resolveThreadLastVisitedAt, resolveWorkingStartedAt } from "../Sidebar.logic";
import { resolveSidebarThreadStatus, type SidebarProviderEntry } from "../sidebar/SidebarThreadRow";
import { ASK_STATUS } from "../sidebar/profiles/AskMark";
import { watcherLabel } from "../sidebar/rowLabels.logic";
import { resolveThreadStatusPresentation, TopStatusIcon } from "../sidebar/threadRunStatus";
import {
  mapAskKindAtom,
  mapAwayAtom,
  mapDecisionAtom,
  mapHelperCountAtom,
  mapLinksToAtom,
  mapMachineAtom,
  mapServerAtom,
  mapSilentSinceAtom,
  mapWaitsAtom,
  neverWaitsAtom,
  onClientClock,
  severalMachinesAtom,
} from "./liveMapAtoms";
import {
  MAP_AWAY_CLASS,
  MAP_FADE_CLASS,
  MAP_ROW_CLASS,
  MAP_TARGET,
  type MapCard,
  type MapCardProps,
  useMapAnchor,
} from "./mapCard";

export const MapCardsContext = createContext<Readonly<Record<string, MapCard>>>({});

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
  const ended = askKind === null && (shown === null || shown.icon === "done");
  const watcher =
    askKind === null && (ended || shown?.icon === "waiting") && (shell.accountWait ?? null) === null
      ? watcherLabel(shell)
      : null;
  if (watcher !== null) {
    return {
      label:
        watcher.kind === "ci"
          ? gt`Waiting on CI`
          : watcher.kind === "shell"
            ? gt`Waiting on shell`
            : gt`Waiting on monitor`,
      icon: "waiting" as const,
      className: "text-muted-foreground",
      since:
        watcher.startedAtMs === null ? null : watcher.startedAtMs - toServerClock(environmentId, 0),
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
    ended,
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

/** Beside a card's own icon a header's word stays quiet while nothing is wrong. */
export const headerTone = (status: ReturnType<typeof useMapThreadStatus>) =>
  status?.icon === "working" ? undefined : status?.className;

function MapStatusIcon({ status }: { readonly status: ReturnType<typeof useMapThreadStatus> }) {
  return (
    <MapSlot>
      {status?.icon ? (
        <span
          className={cn(
            "[&_svg]:size-4",
            status.icon === "failed" ? "text-error" : status.className,
          )}
        >
          <TopStatusIcon icon={status.icon} />
        </span>
      ) : null}
    </MapSlot>
  );
}

export function MapStatusWords({
  status,
  className,
}: {
  readonly status: ReturnType<typeof useMapThreadStatus>;
  readonly className?: string | undefined;
}) {
  if (status === null) return null;
  return (
    <span className="shrink-0 whitespace-nowrap">
      <span className={className}>{status.label}</span>
      {status.since !== null ? (
        <>
          {status.label ? " " : null}
          <MapSince atMs={status.since} />
        </>
      ) : null}
    </span>
  );
}

/** Steps back while another machine is picked. */
export function useMapAwayClass(machine: string | undefined) {
  const away = useAtomValue(mapAwayAtom(machine ?? ""));
  return cn(MAP_FADE_CLASS, away && MAP_AWAY_CLASS);
}

export function useProviderEntry(
  environmentId: EnvironmentId,
  shell: EnvironmentThreadShell | null,
) {
  const entries = useAtomValue(sidebarProviderEntriesAtom, (all) => all.get(environmentId));
  const instanceId = shell === null ? undefined : resolveThreadProviderStack(shell).at(-1);
  return instanceId === undefined ? undefined : entries?.get(instanceId);
}

export function MapModelIcon({
  entry,
  className,
}: {
  readonly entry: SidebarProviderEntry;
  readonly className: string;
}) {
  return (
    <SharedTooltipTrigger
      label={entry.displayName}
      render={<span role="img" aria-label={entry.displayName} className="inline-flex shrink-0" />}
    >
      <ProviderInstanceIcon
        driverKind={entry.driverKind}
        displayName={entry.displayName}
        acpRegistryAgentId={entry.acpRegistryAgentId}
        acpRegistryIconUrl={entry.acpRegistryIconUrl}
        iconClassName={className}
      />
    </SharedTooltipTrigger>
  );
}

export function MapMachineIcon({ machine }: { readonly machine: string }) {
  const found = useAtomValue(mapMachineAtom(machine));
  if (found === null) return null;
  return (
    // Two machines can share an icon, so the name tells them apart.
    <SharedTooltipTrigger
      label={found.label}
      render={<span role="img" aria-label={found.label} className="inline-flex shrink-0" />}
    >
      <EnvironmentMachineIcon aria-hidden kind={found.machine} className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

/** Where the sidebar has it: the end of a row, small and quiet. */
export function MapCorner({
  environmentId,
  shell,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly shell: EnvironmentThreadShell | null;
  readonly children?: ReactNode;
}) {
  const several = useAtomValue(severalMachinesAtom);
  const elsewhere = environmentId !== usePrimaryEnvironmentId();
  const entry = useProviderEntry(environmentId, shell);
  return (
    <span className="ms-auto inline-flex min-w-0 items-center gap-1 ps-1 text-muted-foreground">
      {children}
      {several && elsewhere ? (
        <span className="inline-flex pe-0.5">
          <MapMachineIcon machine={environmentId} />
        </span>
      ) : null}
      {entry ? <MapModelIcon entry={entry} className="size-3 opacity-60" /> : null}
    </span>
  );
}

/** A dot and what follows it, one unit so that a wrapped line never ends on the dot. */
function MapPart({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <span className={cn("flex items-center gap-1.5", className)}>
      <span aria-hidden>·</span>
      {children}
    </span>
  );
}

export function MapHelperCount({ count }: { readonly count: number }) {
  const gt = useGT();
  return (
    <span className="whitespace-nowrap tabular-nums">
      {count === 1 ? gt`1 helper` : gt`${{ count }} helpers`}
    </span>
  );
}

/** Who follows this node: read out on a wide screen, shown on a phone, which has no lines. */
function Followers({ links }: { readonly links: ReadonlyArray<MapLink> }) {
  const gt = useGT();
  const cards = use(MapCardsContext);
  return links.map((link) => {
    const Badge = cards[link.kind]?.Badge;
    return Badge ? (
      <span key={link.id} className="flex min-w-0 items-center gap-1 pe-1 sm:sr-only">
        <EyeIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="sr-only">{gt`Followed by`}</span>
        <span className="max-w-24 truncate">
          <Badge id={link.from} />
        </span>
      </span>
    ) : null;
  });
}

const refOf = (id: string) => parseScopedThreadKey(id.slice("chat:".length))!;

function ChatCard({ id, node, nested, children }: MapCardProps) {
  const anchor = useMapAnchor();
  const ref = refOf(id);
  const shell = useQuietThreadShell(ref);
  const project = useProject(
    shell === null ? null : scopeProjectRef(ref.environmentId, shell.projectId),
  );
  const status = useMapThreadStatus(ref.environmentId, shell);
  const helpers = useAtomValue(mapHelperCountAtom(scopedThreadKey(ref)));
  const followers = useAtomValue(mapLinksToAtom(id));
  const several = useAtomValue(severalMachinesAtom);
  const elsewhere = ref.environmentId !== usePrimaryEnvironmentId();
  return (
    <>
      <div {...anchor("in", id)} className={useMapAwayClass(ref.environmentId)}>
        <Link
          {...MAP_TARGET}
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(ref)}
          className={cn(MAP_ROW_CLASS, nested ? "py-1.5" : "py-2", node.needsYou && MAP_ASK_CLASS)}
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
              <MapStatusWords status={status} className={status?.className} />
              {project ? (
                <MapPart
                  // A phone's row that names its follower and its machine has no room left for it.
                  className={cn(
                    "min-w-0",
                    several && elsewhere && followers.length > 0 && "max-sm:hidden",
                  )}
                >
                  <span className="truncate">{project.title}</span>
                </MapPart>
              ) : null}
              {helpers > 0 ? (
                <MapPart className="sm:hidden">
                  <MapHelperCount count={helpers} />
                </MapPart>
              ) : null}
              <MapCorner environmentId={ref.environmentId} shell={shell}>
                <Followers links={followers} />
              </MapCorner>
            </span>
          </span>
        </Link>
      </div>
      <div className="ps-7">{children}</div>
    </>
  );
}

function ChatBadge({ id }: { readonly id: string }) {
  return useQuietThreadShell(refOf(id))?.title;
}

function DoneChat({ id }: { readonly id: string }) {
  const ref = refOf(id);
  const shell = useQuietThreadShell(ref);
  return (
    <div className={useMapAwayClass(ref.environmentId)}>
      <Link
        {...MAP_TARGET}
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(ref)}
        className={cn(MAP_ROW_CLASS, "h-7 gap-1.5 px-2 text-xs pointer-coarse:h-11")}
      >
        <MapTitle text={shell?.title} className="min-w-0 flex-1 text-foreground/80" />
        <MapCorner environmentId={ref.environmentId} shell={shell} />
      </Link>
    </div>
  );
}

export const chatCard: MapCard = { Card: ChatCard, Badge: ChatBadge, Done: DoneChat };
