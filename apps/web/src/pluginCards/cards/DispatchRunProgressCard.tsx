import { toServerClock } from "@t3tools/client-runtime/clock";
import { formatWorkingDurationLabel } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DispatchRunChild } from "@t3tools/contracts/pluginCards";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, CircleAlertIcon, CopyIcon, XIcon } from "lucide-react";
import { Fragment, useId } from "react";

import { ProviderInstanceIcon } from "~/components/chat/ProviderInstanceIcon";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { PluginCardShell } from "../core/PluginCardShell";
import { PluginCardStep } from "../core/PluginCardStep";
import type { PluginCardRendererProps } from "../core/types";
import { FixLoopCard } from "./FixLoopCard";
import { engineDriverKind } from "../live/agentModels.logic";
import {
  childDotClassName,
  childElapsedMs,
  childOverflowLabel,
  childRoleLabel,
  childStateLabel,
  childTurnsLabel,
  childrenByPhase,
  outcomeLabel,
  outcomeTone,
  runStepTrailing,
  runSummary,
  runTarget,
  settledReason,
  taskName,
  toneClassName,
  visibleChildren,
} from "./dispatchCards.logic";

function CopyPathButton({ path }: { path: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>();
  const label = isCopied ? gt`Copied` : gt`Copy path`;
  return (
    <span className="flex opacity-0 group-focus-within/child:opacity-100 group-hover/child:opacity-100 pointer-coarse:opacity-100">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-micro"
              variant="ghost-muted"
              aria-label={label}
              onClick={() => copyToClipboard(path, undefined)}
            />
          }
        >
          {isCopied ? (
            <CheckIcon className="size-3 text-success" />
          ) : (
            <CopyIcon className="size-3" />
          )}
        </TooltipTrigger>
        <TooltipPopup>{label}</TooltipPopup>
      </Tooltip>
    </span>
  );
}

// Minutes are the finest unit shown, so a live row re-renders once a minute.
function ChildElapsed({
  child,
  environmentId,
}: {
  child: DispatchRunChild;
  environmentId: EnvironmentId;
}) {
  const messages = useMessages();
  const nowMs = toServerClock(environmentId, Date.parse(`${useNowMinute()}:00Z`));
  const elapsed = childElapsedMs(child, nowMs);
  if (elapsed === null) return null;
  return (
    <span className="shrink-0 text-muted-foreground tabular-nums">
      {formatWorkingDurationLabel(elapsed, messages)}
    </span>
  );
}

function ChildRow({
  child,
  environmentId,
}: {
  child: DispatchRunChild;
  environmentId: EnvironmentId;
}) {
  const messages = useMessages();
  const detailId = useId();
  const driverKind = engineDriverKind(child.engine);
  const roleLabel = childRoleLabel(child.role, messages);
  const stateLabel = childStateLabel(child.state, messages);
  const activity = child.activity?.trim() ?? "";
  const hasDetail = activity !== "" || child.turns !== null;
  const glyph =
    child.state === "failed" ? (
      <XIcon className="size-2.5" strokeWidth={3} />
    ) : child.state === "stale" ? (
      <CircleAlertIcon className="size-2.5" strokeWidth={3} />
    ) : null;
  const rowProps = {
    "data-run-child": child.id,
    tabIndex: hasDetail ? 0 : undefined,
    className:
      "group/child ms-7 flex min-h-6 min-w-0 items-center gap-1.5 rounded-sm text-xs whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
  };
  const content = (
    <>
      <span
        role="img"
        aria-label={stateLabel}
        className={cn(
          "grid shrink-0 place-items-center rounded-full text-white",
          glyph === null ? "size-2" : "size-3.5",
          childDotClassName(child.state),
        )}
      >
        {glyph}
      </span>
      {driverKind === null ? null : (
        <ProviderInstanceIcon
          driverKind={driverKind}
          displayName={roleLabel}
          size="compact"
          showBadge={false}
        />
      )}
      <span className="min-w-0 truncate text-foreground/80">{roleLabel}</span>
      <span className="ms-auto flex shrink-0 items-center gap-1.5">
        <ChildElapsed child={child} environmentId={environmentId} />
        {child.transcriptPath === null ? null : <CopyPathButton path={child.transcriptPath} />}
      </span>
    </>
  );
  if (!hasDetail) return <div {...rowProps}>{content}</div>;
  const turnsLabel = child.turns === null ? null : childTurnsLabel(child.turns, messages);
  return (
    <>
      <Tooltip>
        <TooltipTrigger aria-describedby={detailId} render={<div {...rowProps} />}>
          {content}
        </TooltipTrigger>
        <TooltipPopup role="tooltip" side="bottom">
          <div className="flex max-w-80 flex-col gap-0.5">
            {activity === "" ? null : <span className="wrap-anywhere">{activity}</span>}
            {turnsLabel === null ? null : (
              <span className="text-muted-foreground tabular-nums">{turnsLabel}</span>
            )}
          </div>
        </TooltipPopup>
      </Tooltip>
      <span id={detailId} className="sr-only">
        {[activity, turnsLabel].filter((part) => part !== null && part !== "").join(". ")}
      </span>
    </>
  );
}

function PhaseChildren({
  items,
  hiddenByServer,
  environmentId,
}: {
  items: ReadonlyArray<DispatchRunChild> | undefined;
  hiddenByServer: number;
  environmentId: EnvironmentId;
}) {
  const messages = useMessages();
  const { shown, hidden } = visibleChildren(items, hiddenByServer);
  return (
    <>
      {hidden === 0 ? null : (
        <div className="ms-7 flex min-h-6 items-center text-xs text-muted-foreground tabular-nums">
          {childOverflowLabel(hidden, messages)}
        </div>
      )}
      {shown.map((child) => (
        <ChildRow key={child.id} child={child} environmentId={environmentId} />
      ))}
    </>
  );
}

export function DispatchRunProgressCard(
  props: PluginCardRendererProps<"dispatch.runProgress"> & { readonly collapsed?: boolean },
) {
  const gt = useGT();
  const { fixLoop: loop, unreadable } = props.card.data;
  // Older servers can report an unknown run outcome in the reason even when checks failed.
  const failedChecks =
    props.card.data.reason === "dp reported no outcome" ? null : props.card.data.reason;
  if (unreadable === true)
    return (
      <p className="text-muted-foreground text-sm">
        {gt`This run's progress can't be read, so it isn't known whether the work goes on. Ask the main agent to check.`}
      </p>
    );
  return loop === undefined ? (
    <RunProgressCard {...props} />
  ) : (
    <FixLoopCard
      loop={loop}
      failedChecks={failedChecks}
      threadRef={props.threadRef}
      collapsed={props.collapsed ?? false}
    />
  );
}

function RunProgressCard({ card, environmentId }: PluginCardRendererProps<"dispatch.runProgress">) {
  const gt = useGT();
  const messages = useMessages();
  const data = card.data;
  const children = childrenByPhase(data.children);
  const reason = settledReason(data);
  return (
    <PluginCardShell
      label={gt({ context: "noun, one agent run of a plan part" })`Run`}
      title={
        <span className="inline-flex min-w-0 items-center gap-x-3">
          <span className="shrink-0">
            {gt({ context: "noun, one agent run of a plan part" })`Run`}
          </span>
          <span className="min-w-0 truncate font-normal text-muted-foreground">
            {runTarget(data, messages)}
          </span>
          <span className="shrink-0 font-normal text-muted-foreground">
            {runSummary(data, messages)}
          </span>
        </span>
      }
      actions={
        <span className={cn("text-xs font-medium", toneClassName(outcomeTone(data.outcome)))}>
          {outcomeLabel(data.outcome, messages)}
        </span>
      }
    >
      <div className="px-2 pb-2">
        {data.phases.map((phase) => (
          <Fragment key={phase.id}>
            <PluginCardStep
              state={phase.state}
              label={taskName(phase, messages)}
              trailing={runStepTrailing(phase, messages)}
            />
            <PhaseChildren
              items={children.get(phase.id)}
              hiddenByServer={data.childrenHidden?.[phase.id] ?? 0}
              environmentId={environmentId}
            />
          </Fragment>
        ))}
      </div>
      {reason === null ? null : (
        <p className="px-3 pb-2.5 text-xs text-muted-foreground">{reason}</p>
      )}
    </PluginCardShell>
  );
}
