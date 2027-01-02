import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, OrbitIcon } from "lucide-react";
import { type MouseEventHandler, useId } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import type { CoordinatorFeed } from "../../coordinator/coordinatorView.logic";
import { Button } from "../../ui/button";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { CoordinatorStatus, type useCoordinatorStatus } from "../coordinatorStatus";
import { AskMark, useAskLabel } from "./AskMark";

export interface CoordinatorTileProps {
  readonly environmentId: EnvironmentId | null;
  readonly name: string | null;
  readonly feed: CoordinatorFeed & { readonly lostSince?: Date };
  readonly connection:
    | (Pick<EnvironmentConnectionPresentation, "phase" | "error"> & {
        readonly awaitingApproval?: boolean | undefined;
      })
    | null;
  readonly ask: ThreadAsk | null;
  readonly status?: ReturnType<typeof useCoordinatorStatus>;
  readonly driverCount: number;
  /** The ask that stands for the folded drivers. */
  readonly driverAsk?: ThreadAsk | null;
  readonly nowMs: number;
  readonly expanded: boolean;
  readonly driverListId: string;
  readonly onToggleDrivers: () => void;
  readonly onOpen?: MouseEventHandler<HTMLAnchorElement>;
}

const hasFailed = (connection: CoordinatorTileProps["connection"]) =>
  connection !== null &&
  !connection.awaitingApproval &&
  (connection.phase === "error" ||
    connection.phase === "offline" ||
    (connection.phase === "reconnecting" && connection.error !== null));

function CoordinatorAskTooltip({ ask, words }: { ask: ThreadAsk; words?: string | undefined }) {
  const label = useAskLabel(ask);
  return <TooltipPopup side="right">{words ?? label}</TooltipPopup>;
}

export function CoordinatorTile({
  environmentId,
  name,
  feed,
  connection,
  ask,
  status = null,
  driverCount,
  driverAsk = null,
  nowMs,
  expanded,
  driverListId,
  onToggleDrivers,
  onOpen,
}: CoordinatorTileProps) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const id = useId();
  const reported = feed.kind === "live" || feed.kind === "lost";
  if (
    environmentId === null ||
    (reported && feed.snapshot.coordinatorThreadId === null) ||
    (feed.kind === "unavailable" && feed.reason !== "no-permission")
  ) {
    return null;
  }

  const title = name ?? gt`Coordinator`;
  const count = reported || feed.kind === "loading" ? driverCount : 0;
  const offline = (feed.kind === "lost" || feed.kind === "loading") && hasFailed(connection);
  const lostSince = feed.kind === "lost" ? (feed.lostSince ?? feed.receivedAt) : null;
  const time =
    lostSince === null
      ? null
      : formatDayAwareTimestamp(lostSince.toISOString(), timestampFormat, nowMs, undefined, m);
  const offlineText = offline
    ? time === null
      ? gt`Offline`
      : gt`Offline since ${{ time }}`
    : null;
  const question = reported && offlineText === null ? ask : null;
  const state = feed.kind === "failed" || feed.kind === "unavailable" ? "waiting" : feed.kind;
  const driverMark = question === null && count > 0 && !expanded ? driverAsk : null;
  const driverWords = driverMark === null ? undefined : gt`Waiting on you`;
  const marked = question ?? driverMark;
  // An ask, also one that an unfolded driver shows itself, outranks Waiting.
  const waiting = status?.icon === "waiting" && ask === null && driverAsk === null ? status : null;
  const drivers = gt`${plural({ count }, { one: part`${{ count }} driver`, other: part`${{ count }} drivers` })}`;
  const link = (
    <Link
      to="/coordinator/$environmentId"
      params={{ environmentId }}
      data-sidebar-row="coordinator"
      onClick={onOpen}
      draggable={false}
      aria-labelledby={`${id}-name`}
      aria-describedby={
        offlineText !== null || question !== null || waiting !== null ? `${id}-detail` : undefined
      }
      className="absolute inset-0 rounded-md outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[status=active]:bg-sidebar-row-active"
    />
  );

  return (
    <div data-coordinator-pinned="" data-coordinator-row={state} className="relative">
      {/* Always wrapped, so an arriving ask does not remount the link and drop its focus. */}
      <Tooltip disabled={marked === null}>
        <TooltipTrigger render={link} />
        {marked === null ? null : <CoordinatorAskTooltip ask={marked} words={driverWords} />}
      </Tooltip>
      <div className="pointer-events-none relative flex h-9 min-w-0 items-center gap-2 ps-(--sidebar-row-content-inset) pe-1 select-none any-pointer-coarse:h-11">
        <OrbitIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
        <span
          id={`${id}-name`}
          className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground"
          dir={textDirection(title)}
        >
          {title}
        </span>
        {question !== null ? (
          <span id={`${id}-detail`} className="contents">
            <AskMark ask={question} tooltip={false} />
          </span>
        ) : driverMark !== null ? (
          <AskMark ask={driverMark} words={driverWords} tooltip={false} />
        ) : waiting !== null ? (
          <span id={`${id}-detail`} className="contents">
            <CoordinatorStatus status={waiting} />
          </span>
        ) : null}
        {count > 0 ? (
          <div className="pointer-events-auto flex shrink-0">
            <SharedTooltipTrigger
              label={drivers}
              disabled={waiting === null}
              render={
                <Button
                  variant="ghost-muted"
                  size="micro"
                  aria-label={drivers}
                  aria-expanded={expanded}
                  aria-controls={driverListId}
                  onClick={onToggleDrivers}
                />
              }
            >
              {waiting === null ? drivers : null}
              <ChevronDownIcon aria-hidden className={cn(!expanded && "-rotate-90")} />
            </SharedTooltipTrigger>
          </div>
        ) : null}
      </div>
      {offlineText !== null ? (
        <div
          id={`${id}-detail`}
          className="pointer-events-none relative -mt-1.5 flex min-w-0 items-center gap-2 ps-(--sidebar-row-content-inset) pe-2 pb-1.5 text-xs text-secondary-label"
        >
          <span className="ms-6 min-w-0 truncate">{offlineText}</span>
        </div>
      ) : null}
    </div>
  );
}
