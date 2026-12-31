import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginInitiativeBoard } from "@t3tools/contracts/pluginCards";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon, CircleAlertIcon, LayersIcon, LayoutDashboardIcon } from "lucide-react";
import { useId, useState } from "react";

import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { readPluginBranchPlan } from "~/rpc/pluginCards";

import { PluginCardShell } from "../core/PluginCardShell";
import type { PluginCardRendererProps } from "../core/types";
import { PartSheet } from "../live/board/PartSheet";
import { useInitiativeBoard } from "../live/liveAtoms";
import {
  initiativeCardModel,
  type InitiativeCardBranch,
  type InitiativeCardStage,
  type ReadyInitiativeCard,
} from "./initiativeCard.logic";
import { PluginCardActionButton } from "./shared/PluginCardActionButton";

type BranchSelection = {
  readonly stage: number;
  readonly id: string;
  readonly tab: "plan" | "progress";
};
type OpenBranch = (selection: BranchSelection) => void;

const stageHeadingClass = "flex min-h-8 items-center gap-x-1.5 px-2.5 py-1.5 text-start text-xs";
const progressLook = {
  merged: "border-transparent bg-foreground/45",
  active: "border-foreground/75",
  failed: "border-transparent bg-destructive",
  waiting: "border-dashed border-muted-foreground/55",
  backlog: "border-dashed border-muted-foreground/30",
};

function InitiativeProgress({ model }: { readonly model: ReadyInitiativeCard }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-border px-3 pb-2.5 text-xs tabular-nums">
      <div
        role="img"
        aria-label={model.mergedLabel}
        className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
      >
        {model.stages.map(
          (stage) =>
            stage.cells.length > 0 && (
              <div key={stage.number} className="flex flex-wrap gap-0.5">
                {stage.cells.map((cell) => (
                  <Tooltip key={cell.id}>
                    <TooltipTrigger
                      data-progress-state={cell.state}
                      render={
                        <span
                          className={cn("h-2 w-4 rounded-xs border", progressLook[cell.state])}
                        />
                      }
                    />
                    <TooltipPopup role="tooltip">{cell.label}</TooltipPopup>
                  </Tooltip>
                ))}
              </div>
            ),
        )}
      </div>
      <span aria-hidden className="text-muted-foreground">
        {model.mergedLabel}
      </span>
    </div>
  );
}

function BranchRow({
  row,
  stage,
  branchTab,
  onOpen,
}: {
  readonly row: InitiativeCardBranch;
  readonly stage: number;
  readonly branchTab: BranchSelection["tab"];
  readonly onOpen: OpenBranch;
}) {
  const gt = useGT();
  const stateId = useId();
  const openBranch = (
    <button
      type="button"
      aria-label={
        branchTab === "plan"
          ? gt`Open plan for ${{ title: row.title }}`
          : gt`Details for ${{ title: row.title }}`
      }
      aria-describedby={stateId}
      className="group flex min-h-8 w-full cursor-pointer items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-start hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        onOpen({ stage, id: row.id, tab: branchTab });
      }}
    >
      <span className="min-w-0 wrap-anywhere text-sm text-foreground/90">{row.title}</span>
      <span className="grid w-max max-w-[48%] shrink-0 text-end text-xs tabular-nums">
        <span
          id={stateId}
          className={cn(
            "col-start-1 row-start-1 flex items-center justify-end gap-1.5 wrap-anywhere group-hover:opacity-0 group-focus-visible:opacity-0",
            row.failed ? "text-destructive-foreground" : "text-muted-foreground",
          )}
        >
          {row.failed && <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />}
          <span className="min-w-0">{row.state}</span>
        </span>
        <span
          aria-hidden
          className="invisible col-start-1 row-start-1 self-center wrap-anywhere font-medium group-hover:visible group-focus-visible:visible"
        >
          {branchTab === "plan" ? gt`Open plan` : gt`Branch details`}
        </span>
      </span>
    </button>
  );
  return (
    <li
      data-initiative-branch={row.id}
      className={row.failed ? "rounded-md bg-destructive/10" : undefined}
    >
      {row.detail === null ? (
        openBranch
      ) : (
        <Tooltip>
          <TooltipTrigger render={openBranch} />
          <TooltipPopup role="tooltip">{row.detail}</TooltipPopup>
        </Tooltip>
      )}
      {row.failed && (
        <div className="flex flex-wrap items-center justify-between gap-x-2 px-2.5 pb-1.5 text-xs text-muted-foreground">
          {row.gateDetail !== null && (
            <span className="min-w-0 wrap-anywhere">{row.gateDetail}</span>
          )}
          <div className="ms-auto">
            <Button
              variant="ghost-muted"
              size="compact"
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                onOpen({ stage, id: row.id, tab: "progress" });
              }}
            >
              {gt`Open gate details`}
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}

function StageRows({
  stage,
  branchTab,
  onOpen,
}: {
  readonly stage: InitiativeCardStage;
  readonly branchTab: BranchSelection["tab"];
  readonly onOpen: OpenBranch;
}) {
  const gt = useGT();
  return (
    <ul aria-label={gt`Branches in Stage ${{ number: stage.number }} of the initiative`}>
      {stage.rows.map((row) => (
        <BranchRow
          key={row.id}
          row={row}
          stage={stage.number}
          branchTab={branchTab}
          onOpen={onOpen}
        />
      ))}
    </ul>
  );
}

function InitiativeStage({
  stage,
  active,
  branchTab,
  onOpen,
}: {
  readonly stage: InitiativeCardStage;
  readonly active: boolean;
  readonly branchTab: BranchSelection["tab"];
  readonly onOpen: OpenBranch;
}) {
  const label = (
    <span className="min-w-0 wrap-anywhere">
      <span className="font-medium">{stage.label}</span>
      <span className="text-muted-foreground tabular-nums">{` · ${stage.summary}`}</span>
    </span>
  );
  if (active) {
    return (
      <div>
        <h4 className={stageHeadingClass}>{label}</h4>
        <StageRows stage={stage} branchTab={branchTab} onOpen={onOpen} />
      </div>
    );
  }
  return (
    <Collapsible>
      <CollapsibleTrigger
        className={cn(
          "group w-full rounded-md hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          stageHeadingClass,
        )}
      >
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground group-aria-expanded:rotate-90 rtl:-scale-x-100"
        />
        {label}
      </CollapsibleTrigger>
      <CollapsiblePanel animate={false}>
        <StageRows stage={stage} branchTab={branchTab} onOpen={onOpen} />
      </CollapsiblePanel>
    </Collapsible>
  );
}

function InitiativeBranchSheet({
  selection,
  environmentId,
  board,
  onClose,
}: {
  readonly selection: BranchSelection;
  readonly environmentId: EnvironmentId;
  readonly board: PluginInitiativeBoard;
  readonly onClose: () => void;
}) {
  const now = useNowMinute();
  const wave = board.waves.find(({ number }) => number === selection.stage);
  const part = wave?.parts.find(({ id }) => id === selection.id);
  if (wave === undefined || part === undefined) return null;
  return (
    <PartSheet
      part={part}
      wave={wave}
      board={board}
      now={`${now}:00Z`}
      environmentId={environmentId}
      initialTab={selection.tab}
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    />
  );
}

export function InitiativeCard({
  card,
  environmentId,
  threadRef,
}: PluginCardRendererProps<"dispatch.initiative">) {
  const gt = useGT();
  const messages = useMessages();
  const view = useInitiativeBoard(environmentId, card.data.slug);
  const canReadPlan = useAtomValue(readPluginBranchPlan.permissionAtom(environmentId)) === true;
  const [selection, setSelection] = useState<BranchSelection | null>(null);
  const model = initiativeCardModel(card.data, view, messages);
  const title = card.data.title || view.board?.title;
  const ready = "board" in model ? model : null;

  return (
    <div data-scene="initiative-card">
      <PluginCardShell
        label={gt`Initiative`}
        title={
          <div className="flex min-w-0 flex-col gap-1.5">
            <span className="flex items-center gap-1.5 text-muted-foreground">
              <LayersIcon aria-hidden className="size-3.5" />
              {gt`Initiative`}
            </span>
            {title && <h3 className="wrap-anywhere text-sm font-semibold">{title}</h3>}
          </div>
        }
      >
        {model.mode === "loading" && (
          <div
            role="status"
            aria-busy="true"
            aria-label={gt`Loading the initiative`}
            className="space-y-2 px-3 pt-1 pb-3"
          >
            <div aria-hidden className="h-2 w-24 rounded-sm bg-muted-foreground/15" />
            <div aria-hidden className="h-3 w-1/2 rounded-sm bg-muted-foreground/15" />
          </div>
        )}
        {model.mode === "unavailable" && (
          <p className="px-3 py-1 text-xs text-muted-foreground" role="status">
            {gt`Initiative details can't be read right now`}
          </p>
        )}
        {ready &&
          (ready.total === 0 ? (
            <p className="px-3 py-1 text-xs text-muted-foreground">{gt`There are no branches in the initiative yet`}</p>
          ) : (
            <>
              <InitiativeProgress model={ready} />
              {ready.mode === "done" && (
                <p className="px-3 pt-2 text-xs">
                  {!ready.allMerged
                    ? gt`The initiative was closed before every branch merged`
                    : ready.stages.length === 1
                      ? gt`The only stage in the initiative merged`
                      : gt`All ${{ total: ready.stages.length }} stages in the initiative merged`}
                </p>
              )}
              <div className="px-1 pt-1">
                {ready.stages.map((stage) => (
                  <InitiativeStage
                    key={stage.number}
                    stage={stage}
                    active={stage.number === ready.activeStage}
                    branchTab={canReadPlan ? "plan" : "progress"}
                    onOpen={setSelection}
                  />
                ))}
              </div>
            </>
          ))}
        {model.mode !== "loading" && (
          <footer className="flex flex-wrap items-center justify-between gap-2 px-2 py-2">
            <Button
              variant="ghost-muted"
              size="compact"
              render={<Link to="/board" search={{ environmentId, slug: card.data.slug }} />}
            >
              <LayoutDashboardIcon aria-hidden />
              {gt`Open board`}
            </Button>
            {ready?.showApproval && (
              <div className="ms-auto flex flex-wrap justify-end gap-2">
                <PluginCardActionButton
                  card={card}
                  actionId="request-changes"
                  threadRef={threadRef}
                  variant="outline"
                  size="sm"
                />
                <PluginCardActionButton
                  card={card}
                  actionId="approve"
                  threadRef={threadRef}
                  variant="default"
                  size="sm"
                />
              </div>
            )}
          </footer>
        )}
      </PluginCardShell>
      {ready && selection && (
        <InitiativeBranchSheet
          environmentId={environmentId}
          board={ready.board}
          selection={selection}
          onClose={() => setSelection(null)}
        />
      )}
    </div>
  );
}
