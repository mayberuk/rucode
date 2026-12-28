import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, MessageCircleQuestionIcon, OrbitIcon } from "lucide-react";
import { type MouseEventHandler, useId } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import type { CoordinatorFeed } from "../../coordinator/coordinatorView.logic";
import { Button } from "../../ui/button";
import { AskWords, useAskWords } from "./AskLine";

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
  readonly driverCount: number;
  readonly driverAsking?: boolean;
  readonly nowMs: number;
  readonly expanded: boolean;
  readonly driverListId: string;
  readonly onToggleDrivers: () => void;
  readonly onOpen?: MouseEventHandler<HTMLAnchorElement>;
  readonly onOpenAsk?: (() => void) | undefined;
}

const hasFailed = (connection: CoordinatorTileProps["connection"]) =>
  connection !== null &&
  !connection.awaitingApproval &&
  (connection.phase === "error" ||
    connection.phase === "offline" ||
    (connection.phase === "reconnecting" && connection.error !== null));

function CoordinatorQuestion({
  ask,
  onOpen,
}: {
  ask: ThreadAsk;
  onOpen: (() => void) | undefined;
}) {
  const text = useAskWords(ask);
  return (
    <>
      <MessageCircleQuestionIcon
        aria-hidden
        className="ms-px size-3.5 shrink-0 text-warning-foreground"
      />
      <AskWords text={text} onOpen={onOpen} />
    </>
  );
}

export function CoordinatorTile({
  environmentId,
  name,
  feed,
  connection,
  ask,
  driverCount,
  driverAsking = false,
  nowMs,
  expanded,
  driverListId,
  onToggleDrivers,
  onOpen,
  onOpenAsk,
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
  const hasDetail = offlineText !== null || question !== null;
  const state = feed.kind === "failed" || feed.kind === "unavailable" ? "waiting" : feed.kind;

  return (
    <div data-coordinator-pinned="" data-coordinator-row={state} className="relative">
      <Link
        to="/coordinator/$environmentId"
        params={{ environmentId }}
        data-sidebar-row="coordinator"
        onClick={onOpen}
        draggable={false}
        aria-labelledby={`${id}-name`}
        aria-describedby={hasDetail ? `${id}-detail` : undefined}
        className="absolute inset-0 rounded-md outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[status=active]:bg-sidebar-row-active"
      />
      <div className="pointer-events-none relative flex h-9 min-w-0 items-center gap-2 ps-(--sidebar-row-content-inset) pe-1 select-none any-pointer-coarse:h-11">
        <OrbitIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
        <span
          id={`${id}-name`}
          className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground"
          dir={textDirection(title)}
        >
          {title}
        </span>
        {count > 0 && driverAsking && !expanded ? (
          <MessageCircleQuestionIcon
            role="img"
            aria-label={gt`Waiting on you`}
            className="size-3.5 shrink-0 text-warning-foreground"
          />
        ) : null}
        {count > 0 ? (
          <div className="pointer-events-auto shrink-0">
            <Button
              variant="ghost-muted"
              size="micro"
              aria-expanded={expanded}
              aria-controls={driverListId}
              onClick={onToggleDrivers}
            >
              {gt`${plural({ count }, { one: part`${{ count }} driver`, other: part`${{ count }} drivers` })}`}
              <ChevronDownIcon aria-hidden className={cn(!expanded && "-rotate-90")} />
            </Button>
          </div>
        ) : null}
      </div>
      {hasDetail ? (
        <div
          id={`${id}-detail`}
          className={cn(
            "pointer-events-none relative -mt-1.5 flex min-w-0 items-center gap-2 ps-(--sidebar-row-content-inset) pe-2 pb-1.5 text-xs text-secondary-label",
            question !== null && "any-pointer-coarse:mt-0 any-pointer-coarse:[&_button]:min-h-11",
          )}
        >
          {question === null ? (
            <span className="ms-6 min-w-0 truncate">{offlineText}</span>
          ) : (
            <CoordinatorQuestion ask={question} onOpen={onOpenAsk} />
          )}
        </div>
      ) : null}
    </div>
  );
}
