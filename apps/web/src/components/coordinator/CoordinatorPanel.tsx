import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ChartGanttIcon,
  CheckIcon,
  CompassIcon,
  KeyRoundIcon,
  ServerOffIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";
import { useId, type KeyboardEvent, type ReactNode } from "react";

import { useEnvironmentScopeDenied } from "../../state/session";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { callsBadge, CoordinatorCallsTab } from "./CoordinatorCallsTab";
import { CoordinatorGrantTab } from "./CoordinatorGrantTab";
import { CoordinatorRulesTab, FeedNotice } from "./CoordinatorRulesTab";
import { CoordinatorThreadsTab } from "./CoordinatorThreadsTab";
import { CoordinatorReadOnlyProvider } from "./coordinatorReadOnly";
import { delegateChip, type SettledFeed } from "./coordinatorView.logic";
import {
  useCoordinatorFeed,
  useCoordinatorNow,
  useCoordinatorPanelTab,
  type CoordinatorTab,
} from "./useCoordinator";
import { UnknownSince } from "./UnknownSince";

type Density = "full" | "compact" | "essential";

const TABS = [
  "threads",
  "calls",
  "rules",
  "grant",
] as const satisfies ReadonlyArray<CoordinatorTab>;

function DelegateChip({ feed, now }: { readonly feed: SettledFeed; readonly now: Date }) {
  const gt = useGT();
  const chip = delegateChip(feed, now);

  if (chip.kind === "no-coordinator") return null;
  if (chip.kind === "unknown") return <UnknownSince since={chip.since} source={chip.source} />;
  if (chip.kind === "registered") {
    return (
      <Badge variant="outline" size="sm" data-delegate-chip="registered">
        <CheckIcon aria-hidden />
        {gt`delegate`}
      </Badge>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <Badge variant="warning" size="sm" data-delegate-chip="not-registered" tabIndex={0} />
        }
      >
        <TriangleAlertIcon aria-hidden />
        {gt`not delegate`}
      </TooltipTrigger>
      <TooltipPopup>
        <span className="block">{gt`Dispatch decisions that need a person wait for you`}</span>
        {chip.reason === null ? null : (
          <span className="block text-muted-foreground">{chip.reason}</span>
        )}
      </TooltipPopup>
    </Tooltip>
  );
}

function CallsCount({ feed }: { readonly feed: SettledFeed }) {
  const gt = useGT();
  // A count read from a feed that is gone would claim a number nobody can vouch for.
  if (feed.kind === "lost") return null;
  const { count, waits } = callsBadge(feed.snapshot);
  if (count === 0) return null;
  return (
    <span
      data-calls-badge=""
      className="inline-flex items-center gap-1 text-2xs text-muted-foreground tabular-nums"
    >
      {waits ? (
        <>
          <span aria-hidden data-calls-badge-dot="" className="size-1.5 rounded-full bg-warning" />
          <span className="sr-only">{gt`waiting for you`}</span>
        </>
      ) : null}
      {count}
    </span>
  );
}

function TabStrip({
  environmentId,
  feed,
  now,
  tab,
  onTab,
  panelId,
}: {
  readonly environmentId: EnvironmentId;
  readonly feed: SettledFeed | null;
  readonly now: Date;
  readonly tab: CoordinatorTab;
  readonly onTab: (tab: CoordinatorTab) => void;
  readonly panelId: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const labels: Record<CoordinatorTab, string> = {
    threads: gt`Threads`,
    calls: gt`Calls`,
    rules: gt`Rules`,
    grant: gt`What I may do`,
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    let next: number | null = null;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = TABS.length - 1;
    else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      const forward = (event.key === "ArrowRight") !== rtl;
      next = (index + (forward ? 1 : -1) + TABS.length) % TABS.length;
    }
    if (next === null) return;
    event.preventDefault();
    onTab(TABS[next]!);
    const tabButtons = event.currentTarget
      .closest("[role=tablist]")
      ?.querySelectorAll<HTMLElement>("[role=tab]");
    tabButtons?.[next]?.focus();
  };

  return (
    <div
      data-coordinator-strip=""
      className="flex flex-wrap items-center gap-x-1 gap-y-1 border-b border-border p-2"
    >
      <div role="tablist" aria-label={gt`Coordinator`} className="flex items-center gap-0.5">
        {TABS.map((id, index) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`${panelId}-tab-${id}`}
            aria-selected={tab === id}
            aria-controls={`${panelId}-panel`}
            tabIndex={tab === id ? 0 : -1}
            data-coordinator-tab={id}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium whitespace-nowrap text-foreground/65 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-selected:bg-foreground/8 aria-selected:text-foreground"
            onClick={() => onTab(id)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {labels[id]}
            {id === "calls" && feed !== null ? <CallsCount feed={feed} /> : null}
          </button>
        ))}
      </div>
      <div className="ms-auto flex items-center gap-1.5">
        {feed === null ? null : <DelegateChip feed={feed} now={now} />}
        {feed?.kind === "lost" ? (
          <UnknownSince since={feed.snapshot.generatedAt} source="coordinator" />
        ) : null}
        <Tooltip>
          <TooltipTrigger
            delay={200}
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Open board`}
                onClick={() =>
                  void navigate({
                    to: "/coordinator/board",
                    search: { environment: environmentId },
                  })
                }
              />
            }
          >
            <ChartGanttIcon />
          </TooltipTrigger>
          <TooltipPopup>{gt`Open board`}</TooltipPopup>
        </Tooltip>
      </div>
    </div>
  );
}

function PanelMessage({
  icon: Icon,
  title,
  hint,
  state,
}: {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly hint?: ReactNode;
  readonly state: string;
}) {
  return (
    <div
      data-coordinator-state={state}
      className="flex flex-col items-center px-6 pt-8 pb-6 text-center"
    >
      <Icon aria-hidden className="size-4 text-icon-muted" />
      <p className="mt-2 text-sm font-medium text-foreground/80">{title}</p>
      {hint === undefined ? null : <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function EmptyGrant() {
  const gt = useGT();
  return (
    <PanelMessage
      state="grant-empty"
      icon={KeyRoundIcon}
      title={gt`Nothing granted yet`}
      hint={gt`What you let the coordinator do without asking appears here.`}
    />
  );
}

function TabContent({
  tab,
  environmentId,
  feed,
}: {
  readonly tab: CoordinatorTab;
  readonly environmentId: EnvironmentId;
  readonly feed: SettledFeed | null;
}) {
  if (tab === "threads") return <CoordinatorThreadsTab environmentId={environmentId} />;
  if (tab === "calls") return <CoordinatorCallsTab environmentId={environmentId} />;
  if (tab === "rules") return <CoordinatorRulesTab environmentId={environmentId} />;
  if (feed !== null && feed.snapshot.grant.every((entry) => entry.retiredAt !== null)) {
    return <EmptyGrant />;
  }
  return <CoordinatorGrantTab environmentId={environmentId} />;
}

/** The coordinator thread's overseen threads, calls, rules and grant, with the board one click away. */
export function CoordinatorPanel({
  environmentId,
  density = "full",
}: {
  readonly environmentId: EnvironmentId;
  readonly density?: Density;
}) {
  const gt = useGT();
  const panelId = useId();
  const feed = useCoordinatorFeed(environmentId);
  const now = useCoordinatorNow(environmentId);
  // Denied, not "not yet granted": controls stay usable until the host answers, and the server refuses a write either way.
  const readOnly = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const [storedTab, setTab] = useCoordinatorPanelTab(environmentId);
  const full = density === "full";
  const tab = full ? storedTab : "threads";
  const settled = feed.kind === "live" || feed.kind === "lost" ? feed : null;

  if (feed.kind === "unavailable") {
    if (feed.reason === "not-configured") {
      return (
        <PanelMessage
          state="not-configured"
          icon={ServerOffIcon}
          title={gt`The coordinator is not running here`}
        />
      );
    }
    if (feed.reason === "not-supported") {
      return (
        <PanelMessage
          state="not-supported"
          icon={ServerOffIcon}
          title={gt`This server has no coordinator`}
        />
      );
    }
    return (
      <PanelMessage
        state="no-permission"
        icon={ServerOffIcon}
        title={gt`You do not have permission to see the coordinator`}
      />
    );
  }
  if (feed.kind === "failed") return <FeedNotice feed={feed} />;
  if (feed.kind === "live" && feed.snapshot.coordinatorThreadId === null) {
    return (
      <PanelMessage
        state="no-coordinator"
        icon={CompassIcon}
        title={gt`No coordinator set`}
        hint={gt`Choose “Make coordinator” from a thread's menu.`}
      />
    );
  }

  return (
    <div data-coordinator-panel="" data-density={density} className="flex flex-col">
      {full ? (
        <TabStrip
          environmentId={environmentId}
          feed={settled}
          now={now}
          tab={tab}
          onTab={setTab}
          panelId={panelId}
        />
      ) : null}
      <div
        data-coordinator-panel-body=""
        className="max-h-96 overflow-y-auto"
        role={full ? "tabpanel" : undefined}
        id={full ? `${panelId}-panel` : undefined}
        aria-labelledby={full ? `${panelId}-tab-${tab}` : undefined}
      >
        <CoordinatorReadOnlyProvider value={readOnly}>
          <TabContent tab={tab} environmentId={environmentId} feed={settled} />
        </CoordinatorReadOnlyProvider>
      </div>
    </div>
  );
}
