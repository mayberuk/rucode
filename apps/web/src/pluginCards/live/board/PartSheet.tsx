import { Tabs } from "@base-ui/react/tabs";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { getBrowseParentPath } from "@t3tools/client-runtime/state/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type {
  PluginInitiativeBoard,
  PluginInitiativeGate,
  PluginInitiativePart,
  PluginInitiativePhase,
  PluginInitiativeWave,
} from "@t3tools/contracts/pluginCards";
import { msg, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState, type JSX } from "react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { Button } from "~/components/ui/button";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "~/components/ui/sheet";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useOpenInPreferredEditor } from "~/editorPreferences";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { readPluginBranchPlan } from "~/rpc/pluginCards";
import { serverEnvironment } from "~/state/server";
import { formatElapsedDurationLabel } from "~/timestampFormat";

import { BranchPlanDocument } from "./BranchPlanDocument";
import { usePartStatusText } from "./PartRow";
import {
  formatCost,
  mergeRequestLabel,
  partTitle,
  phaseNameWithoutNumber,
  phaseSummary,
} from "./board.logic";
import { CHECK_STATE_LOOK, PHASE_STATE_LOOK } from "./boardLook";
import { useBranchPlan } from "./useBranchPlan";

const NO_EDITORS: readonly EditorId[] = [];
const panelClassName = "min-h-0 flex-1 overflow-y-auto px-3.5 pb-6";
const tabClassName =
  "relative min-h-9 rounded-sm px-2.5 text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-active:text-foreground data-active:after:absolute data-active:after:inset-x-2.5 data-active:after:bottom-0 data-active:after:h-0.5 data-active:after:bg-foreground";

function PartPhases({ phases }: { readonly phases: ReadonlyArray<PluginInitiativePhase> }) {
  const gt = useGT();
  const { done, total, next } = phaseSummary(phases);
  const labels = {
    done: gt`Done`,
    running: gt`Running`,
    failed: gt`Failed`,
    stale: gt`Stale`,
    pending: gt`Pending`,
  };

  return (
    <section>
      <h3 className="px-2.5 pb-1 text-xs font-medium text-muted-foreground">
        {gt`Tasks · ${{ done }} of ${{ total }} done`}
      </h3>
      <ul>
        {phases.map((phase, index) => {
          const { icon: Icon, className } = PHASE_STATE_LOOK[phase.state];
          const status = phase === next ? gt`Next` : labels[phase.state];
          return (
            <li
              key={phase.id}
              className="flex min-h-7 flex-wrap items-start gap-x-2.5 gap-y-0 px-2.5 py-1"
            >
              <Icon aria-hidden className={cn("size-4 shrink-0", className)} />
              <span className="min-w-24 flex-1 wrap-anywhere text-sm text-foreground/90">
                {phaseNameWithoutNumber(phase.name, index + 1) || gt`Task ${{ number: index + 1 }}`}
              </span>
              <span className="pt-0.5 text-xs tabular-nums text-muted-foreground">
                {phase.attempt === null
                  ? status
                  : gt`${{ status }} · attempt ${{ attempt: phase.attempt }}`}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function PartGate({
  gate,
  age,
}: {
  readonly gate: PluginInitiativeGate;
  readonly age: string | null;
}) {
  const gt = useGT();
  const state = { passed: gt`passed`, failed: gt`failed`, running: gt`running` }[gate.state];
  const checkLabels = {
    pass: gt`Passed`,
    fail: gt`Failed`,
    running: gt`Running`,
    pending: gt`Pending`,
    stale: gt`Stale`,
    skipped: gt`Skipped`,
  };

  return (
    <section>
      <h3 className="px-2.5 pb-1 text-xs font-medium text-muted-foreground">
        {age === null ? gt`Gate · ${{ state }}` : gt`Gate · ${{ state }} · ${{ age }}`}
      </h3>
      {gate.checks.length === 0 ? (
        <p className="px-2.5 text-xs text-muted-foreground">{gt`No check details yet`}</p>
      ) : (
        <ul>
          {gate.checks.map((check) => {
            const { icon: Icon, className } = CHECK_STATE_LOOK[check.state];
            return (
              <li key={check.id} className="flex min-h-7 items-start gap-2.5 px-2.5 py-1">
                <Icon
                  role="img"
                  aria-label={checkLabels[check.state]}
                  className={cn("mt-0.5 size-4 shrink-0", className)}
                />
                <div className="min-w-0">
                  <p className="break-words text-sm text-foreground/90">{check.id}</p>
                  {check.summary ? (
                    <p className="break-words text-xs text-muted-foreground">{check.summary}</p>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function BranchReferences({ part }: { readonly part: PluginInitiativePart }) {
  const gt = useGT();
  const m = useMessages();
  const { branch, mergeRequest } = part;
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    },
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy`,
        description: thrownErrorMessage(error, m) ?? error.message,
      }),
  });
  if (!branch && mergeRequest === null) {
    return (
      <p className="text-xs text-muted-foreground">{gt`Branch and merge request come when the work starts`}</p>
    );
  }
  const copyLabel = isCopied ? gt`Copied` : gt`Copy branch name`;
  return (
    <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
      {branch && (
        <div className="flex min-w-0 items-center gap-1">
          <code className="min-w-0 wrap-anywhere text-foreground/80">{branch}</code>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={copyLabel}
                  onClick={() => copyToClipboard(branch)}
                />
              }
            >
              {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
            </TooltipTrigger>
            <TooltipPopup role="tooltip">{copyLabel}</TooltipPopup>
          </Tooltip>
        </div>
      )}
      {mergeRequest &&
        (mergeRequest.url ? (
          <a
            href={mergeRequest.url}
            target="_blank"
            rel="noreferrer"
            className="wrap-anywhere text-foreground/80 underline underline-offset-4 hover:text-foreground"
          >
            {mergeRequestLabel(mergeRequest)}
          </a>
        ) : (
          <span className="wrap-anywhere">{mergeRequestLabel(mergeRequest)}</span>
        ))}
    </div>
  );
}

function BranchProgress({
  part,
  now,
}: {
  readonly part: PluginInitiativePart;
  readonly now: string;
}) {
  const gt = useGT();
  const { gate, phases } = part;
  const nowMs = Date.parse(now);
  function ageLabel(date: string | null) {
    const age = date === null ? "" : formatElapsedDurationLabel(date, nowMs);
    if (!age) return null;
    return age === "just now" ? gt`just now` : gt`${{ age }} ago`;
  }
  return (
    <div className="flex flex-col gap-5">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 px-2.5 text-xs text-muted-foreground">
        <dt>{gt`Started`}</dt>
        <dd className="tabular-nums">{ageLabel(part.startedAt) ?? gt`Not started`}</dd>
        <dt>{gt`Last activity`}</dt>
        <dd className="tabular-nums">{ageLabel(part.lastEventAt) ?? gt`No activity yet`}</dd>
        <dt>{gt`Cost`}</dt>
        <dd className="tabular-nums">{formatCost(part.cost) ?? gt`Nothing spent yet`}</dd>
      </dl>
      {phases.length > 0 && <PartPhases phases={phases} />}
      {gate && <PartGate gate={gate} age={ageLabel(gate.at)} />}
    </div>
  );
}

function DraftingPlan({
  part,
  wave,
  board,
}: {
  readonly part: PluginInitiativePart;
  readonly wave: PluginInitiativeWave;
  readonly board: PluginInitiativeBoard;
}) {
  const gt = useGT();
  const { backlog, repo } = part;
  const { number, stage } = wave;
  const plans = stage?.plans;
  return (
    <div className="space-y-4 px-2.5">
      <h3 className="text-sm font-semibold">
        {backlog && number > 1
          ? gt`The plan for this branch in the initiative is drafted while Stage ${{ previous: number - 1 }} finishes`
          : gt`The plan for this branch in the initiative is being drafted`}
      </h3>
      {plans && (
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
          <span aria-hidden className="flex w-16 min-w-0 gap-0.5">
            {Array.from({ length: plans.total }, (_, index) => (
              <span
                key={index}
                className={cn(
                  "h-1 max-w-[9px] min-w-0 flex-1 rounded-full",
                  index < plans.written ? "bg-foreground/60" : "bg-muted-foreground/22",
                )}
              />
            ))}
          </span>
          {gt`Stage ${{ number }} plans · ${{ written: plans.written }} of ${{ total: plans.total }} written`}
        </p>
      )}
      {backlog && (
        <section className="space-y-2 border-t border-border pt-3">
          <h4 className="text-xs font-medium text-muted-foreground">{gt`Backlog entry`}</h4>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 text-xs">
            <dt className="text-muted-foreground">{gt`Outcome`}</dt>
            <dd className="wrap-anywhere">{backlog.outcome || gt`No outcome recorded`}</dd>
            <dt className="text-muted-foreground">{gt`Depends on`}</dt>
            <dd className="wrap-anywhere">
              {backlog.dependsOn.map((id) => partTitle(board, id)).join(" · ") ||
                gt`No dependencies`}
            </dd>
            <dt className="text-muted-foreground">{gt`Repository`}</dt>
            <dd className="wrap-anywhere">{repo || gt`Unknown`}</dd>
          </dl>
        </section>
      )}
    </div>
  );
}

function PlanReadFailure({
  cause,
  environmentId,
  path,
  retry,
}: {
  readonly cause: string | null;
  readonly environmentId: EnvironmentId;
  readonly path: string | null;
  readonly retry: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const availableEditors = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.availableEditors ?? NO_EDITORS,
  );
  const openInPreferredEditor = useOpenInPreferredEditor(environmentId, availableEditors);

  async function openFolder(file: string) {
    const result = await openInPreferredEditor(getBrowseParentPath(file) ?? ".");
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not open plan folder`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`An error occurred while opening the plan folder.`,
      });
    }
  }

  return (
    <div className="space-y-3 px-2.5">
      <div role="alert" className="space-y-1.5">
        <h3 className="text-sm font-semibold">{gt`The plan for this branch can't be read`}</h3>
        <p className="wrap-anywhere text-sm text-muted-foreground">
          {cause || gt`The server could not find a readable plan file.`}
        </p>
      </div>
      {path && (
        <code
          tabIndex={0}
          className="inline-block max-w-full wrap-anywhere rounded-sm bg-muted/45 px-1.5 py-1 text-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          {path}
        </code>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="compact"
          onClick={(event) => {
            event.currentTarget.closest<HTMLElement>('[role="tabpanel"]')?.focus();
            retry();
          }}
        >
          {gt`Retry`}
        </Button>
        {path && (
          <Button
            variant="outline"
            size="compact"
            onClick={() => openFolder(path)}
          >{gt`Open folder`}</Button>
        )}
      </div>
    </div>
  );
}

function BranchPlanPanel({
  board,
  environmentId,
  part,
  wave,
  request,
}: {
  readonly board: PluginInitiativeBoard;
  readonly environmentId: EnvironmentId;
  readonly part: PluginInitiativePart;
  readonly wave: PluginInitiativeWave;
  readonly request: ReturnType<typeof useBranchPlan>;
}) {
  const gt = useGT();
  if (request.status === "loading") {
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label={gt`Loading the plan`}
        className="space-y-4 px-2.5"
      >
        <div aria-hidden className="h-3 w-36 rounded-sm bg-muted-foreground/15" />
        <div aria-hidden className="space-y-2 pt-4">
          <div className="h-3 w-20 rounded-sm bg-muted-foreground/15" />
          <div className="h-3 w-full rounded-sm bg-muted-foreground/15" />
          <div className="h-3 w-3/4 rounded-sm bg-muted-foreground/15" />
        </div>
      </div>
    );
  }
  if (request.status === "failed") {
    return (
      <PlanReadFailure
        cause={request.message}
        path={null}
        environmentId={environmentId}
        retry={request.retry}
      />
    );
  }
  const { plan, retry } = request;
  switch (plan.state) {
    case "written":
      return <BranchPlanDocument plan={plan} phases={part.phases} environmentId={environmentId} />;
    case "drafting":
      return <DraftingPlan part={part} wave={wave} board={board} />;
    case "missing":
      return (
        <PlanReadFailure
          cause={plan.cause}
          path={plan.path}
          environmentId={environmentId}
          retry={retry}
        />
      );
  }
}

type PartSheetProps = {
  readonly part: PluginInitiativePart;
  readonly wave: PluginInitiativeWave;
  readonly board: PluginInitiativeBoard;
  readonly now: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly initialTab?: "progress" | "plan";
};

function BranchDetailsTabs({
  part,
  wave,
  board,
  now,
  open,
  environmentId,
  initialTab = "progress",
}: Omit<PartSheetProps, "onOpenChange">) {
  const gt = useGT();
  const canReadPlan = useAtomValue(readPluginBranchPlan.permissionAtom(environmentId)) === true;
  const [planSelected, setPlanSelected] = useState(canReadPlan && initialTab === "plan");
  const showPlan = canReadPlan && planSelected;
  const request = useBranchPlan(environmentId, board.slug, part, open && showPlan);
  return (
    <Tabs.Root
      value={showPlan ? "plan" : "progress"}
      onValueChange={(value) => setPlanSelected(value === "plan")}
      className="flex min-h-0 flex-1 flex-col gap-4"
      data-slot="sheet-panel"
    >
      <Tabs.List aria-label={gt`Branch details`} className="flex shrink-0 gap-1 px-3.5">
        <Tabs.Tab value="progress" className={tabClassName}>
          {gt`Progress`}
        </Tabs.Tab>
        {canReadPlan && (
          <Tabs.Tab value="plan" className={tabClassName}>
            {gt`Plan`}
          </Tabs.Tab>
        )}
      </Tabs.List>
      <Tabs.Panel value="progress" className={panelClassName}>
        <BranchProgress part={part} now={now} />
      </Tabs.Panel>
      {canReadPlan && (
        <Tabs.Panel value="plan" className={panelClassName}>
          <BranchPlanPanel
            request={request}
            part={part}
            wave={wave}
            board={board}
            environmentId={environmentId}
          />
        </Tabs.Panel>
      )}
    </Tabs.Root>
  );
}

export function PartSheet(props: PartSheetProps): JSX.Element {
  const { part, wave, board, open, onOpenChange, environmentId } = props;
  const gt = useGT();
  const status = usePartStatusText()(part);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const mrUrl = part.mergeRequest?.url;
  const branchKey = JSON.stringify([environmentId, board.slug, part.id]);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup
        side="right"
        data-scene="plan-sheet"
        {...(reducedMotion ? { transitionDurationMs: 0 } : {})}
      >
        <SheetHeader>
          <div className="pe-10">
            <SheetTitle className="wrap-anywhere">{partTitle(board, part.id)}</SheetTitle>
          </div>
          <SheetDescription className="wrap-anywhere">
            {part.repo
              ? gt`Branch in Stage ${{ number: wave.number }} of the initiative · ${{ repo: part.repo }} · ${{ status }}`
              : gt`Branch in Stage ${{ number: wave.number }} of the initiative · ${{ status }}`}
          </SheetDescription>
          <BranchReferences key={branchKey} part={part} />
        </SheetHeader>
        <BranchDetailsTabs key={branchKey} {...props} />
        {mrUrl && (
          <div
            className="flex shrink-0 justify-end gap-2 border-t bg-muted/72 px-6 py-4"
            data-slot="sheet-footer"
          >
            <Button
              variant="outline"
              size="sm"
              render={<a href={mrUrl} target="_blank" rel="noreferrer" />}
            >
              <PullRequestGlyph.pullRequest />
              {gt`Open MR`}
            </Button>
          </div>
        )}
      </SheetPopup>
    </Sheet>
  );
}
