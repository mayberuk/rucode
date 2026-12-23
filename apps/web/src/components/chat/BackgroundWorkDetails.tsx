import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import {
  ProviderDriverKind,
  type EnvironmentId,
  type OrchestrationV2PendingBackgroundTask,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
<<<<<<< HEAD
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { codexRunThreadId, parseCodexExecCommand } from "@t3tools/shared/codexExecRun";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { T, useGT } from "gt-react";
import { useState } from "react";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
=======
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState, type ComponentProps } from "react";
>>>>>>> refs/upstream-sync/pin

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
<<<<<<< HEAD
import { useQuietThreadShell } from "../../state/entities";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
=======
import { useChildThreadInputs, useQuietThreadShell } from "../../state/entities";
>>>>>>> refs/upstream-sync/pin
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { InlineButton } from "../ui/button";
import { BackgroundWorkStatus } from "./AgentElapsed";
import { CommandOutputPanel, useCommandOutputStreaming } from "./CommandOutputPanel";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { ShellCommandBlock } from "./ShellCommandBlock";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { useThreadNowDisclosure } from "./ThreadNow";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { SubagentTurnItemLink } from "./V2LifecycleRow";
import { WatchedPullRequests } from "./WatchedPullRequests";

<<<<<<< HEAD
function RemoteSubagentOpenButton(props: {
  readonly parentRef: ScopedThreadRef;
  readonly remoteChild: OrchestrationV2RemoteTaskChild;
  readonly title: string;
  readonly onOpened: () => void;
}) {
  const opener = useLinkedThreadOpener(props.parentRef, props.remoteChild, props.title);
  const trigger = useSideThreadTrigger();
  if (!opener) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      {...trigger(
        (intent) => {
          props.onOpened();
          opener.open(intent);
        },
        { panel: opener.mode === "linked" },
      )}
    >
      <T>Open subagent</T>
    </Button>
  );
}

const CODEX_DRIVER = ProviderDriverKind.make("codex");

/**
 * The Codex run a command started and its read-only child thread, once the server has created it.
 * The child's id is derived from the command's item, so no server round trip is needed to look it up.
 */
export function useCodexRun(
  environmentId: EnvironmentId,
  command: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId | undefined;
    readonly text: string | undefined;
  } | null,
) {
  const parsed =
    command?.text === undefined || command.itemId === undefined
      ? null
      : parseCodexExecCommand(command.text);
  const childShell = useQuietThreadShell(
    parsed === null || parsed.ephemeral || command === null || command.itemId === undefined
      ? null
      : scopeThreadRef(environmentId, codexRunThreadId(command.threadId, command.itemId)),
  );
  if (parsed === null) return null;
  return {
    ephemeral: parsed.ephemeral,
    child: childShell === null ? null : { threadId: childShell.id, title: childShell.title },
  };
}

function backgroundTaskSection(
  task: OrchestrationV2PendingBackgroundTask,
  turnItems: ThreadStructure["turnItems"],
  threadId: ThreadId,
  streamsOutput: boolean,
) {
  const item = turnItems.findLast((candidate) =>
    task.itemId === undefined
      ? (candidate.nativeItemRef?.nativeId || candidate.id) === (task.nativeItemId ?? task.taskId)
      : candidate.id === task.itemId,
  );
  const command = task.command ?? (item?.type === "command_execution" ? item.input : undefined);
  const description = task.description?.trim();
  const itemId = task.itemId ?? (item?.type === "command_execution" ? item.id : undefined);
  return {
    task,
    command,
    description: description !== command?.trim() ? description : undefined,
    itemId,
    outputItemId: streamsOutput && item?.status === "running" ? itemId : undefined,
    outputThreadId: task.sourceThreadId ?? item?.threadId ?? threadId,
    childThreadId: task.kind === "subagent" ? task.childThreadId : undefined,
    remoteChild:
      task.kind === "subagent" && item?.type === "subagent" ? item.remoteChild : undefined,
  };
}

function BackgroundTask(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly section: ReturnType<typeof backgroundTaskSection>;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
  readonly onClose: () => void;
}) {
  const {
    task,
    command,
    description,
    itemId,
    outputItemId,
    outputThreadId,
    childThreadId,
    remoteChild,
  } = props.section;
  const gt = useGT();
  const trigger = useSideThreadTrigger();
=======
interface BackgroundWorkCommonProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  /** The single task's text as the line shows it; without it, Details is always offered. */
  readonly lineLabel: string | undefined;
}

export interface BackgroundWorkDetailsProps extends BackgroundWorkCommonProps {
  readonly onOpenThread: ComponentProps<typeof SubagentTurnItemLink>["onOpenThread"];
}

function buildBackgroundSections(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  turnItems: ThreadStructure["turnItems"],
  streamsOutput: boolean,
  lineLabel: string | undefined,
  gt: ReturnType<typeof useGT>,
) {
>>>>>>> refs/upstream-sync/pin
  const kindLabel = (kind: string) => {
    switch (kind) {
      case "subagent":
        return gt({ context: "kind of background work" })`subagent`;
      case "command":
        return gt({ context: "kind of background work" })`command`;
      case "monitor":
        return gt({ context: "kind of background work" })`monitor`;
      case "background_task":
        return gt({ context: "kind of background work" })`background task`;
      default:
        return kind.replaceAll("_", " ");
    }
  };
<<<<<<< HEAD
  const [commandOpen, setCommandOpen] = useState(false);
  const run = useCodexRun(props.environmentId, {
    threadId: outputThreadId,
    itemId,
    text: command,
  });
  const descriptionTitle = description || null;
  const title =
    run !== null
      ? (run.child?.title ?? descriptionTitle ?? gt`Codex run`)
      : (descriptionTitle ??
        (command
          ? gt({ context: "title of a background shell command" })`Command`
          : kindLabel(task.kind)));
  const commandHidden = run?.child != null && !commandOpen;
  const indent = run === null ? undefined : "ps-6";
  return (
    <section className="space-y-2 text-sm">
      <div className="flex items-baseline justify-between gap-3">
        {run === null ? (
          <h3 className="font-medium">{title}</h3>
        ) : (
          <h3 className="flex min-w-0 items-center gap-2 font-medium">
            <ProviderInstanceIcon
              driverKind={CODEX_DRIVER}
              displayName="Codex"
              className="size-4 self-center"
              iconClassName="size-4"
            />
            <span className="truncate">{title}</span>
          </h3>
        )}
        <span className="shrink-0 text-xs text-muted-foreground">
          {backgroundWorkHoldsCompletion([task])
            ? gt({ context: "status of background work" })`Waiting`
            : gt({ context: "status of background work" })`Running`}
        </span>
      </div>
      {run?.child != null ? (
        <div className="flex items-baseline gap-3 ps-6">
          <InlineButton
            aria-label={gt`Open agent: ${{ title }}`}
            onClick={() => {
              props.onClose();
              props.onOpenThread(run.child!.threadId);
            }}
          >
            <T>Open agent</T>
          </InlineButton>
          <InlineButton
            tone="muted"
            aria-expanded={commandOpen}
            onClick={() => setCommandOpen(!commandOpen)}
          >
            {commandOpen ? gt`Hide command` : gt`Show command`}
          </InlineButton>
        </div>
      ) : null}
      {run?.ephemeral ? (
        <p className="ps-6 text-muted-foreground">
          <T>
            No transcript: this run was started with{" "}
            <span className="whitespace-nowrap">--ephemeral</span>, so Codex wrote no session log.
          </T>
        </p>
      ) : null}
      {command && !commandHidden ? (
        <div className={indent}>
          <div className="rounded-md border border-border bg-muted/20 p-3 font-mono text-xs whitespace-pre-wrap break-words">
            <ShellCommandBlock command={command} />
          </div>
        </div>
      ) : null}
      {outputItemId ? (
        <div className="font-mono text-xs whitespace-pre-wrap break-words">
          <CommandOutputPanel
            environmentId={props.environmentId}
            threadId={outputThreadId}
            itemId={outputItemId}
          />
        </div>
      ) : null}
      {childThreadId ? (
        <Button
          size="sm"
          variant="outline"
          {...trigger((intent) => {
            props.onClose();
            if (intent === "primary") props.onOpenThread(childThreadId);
            else props.onOpenThread(childThreadId, undefined, intent);
          })}
        >
          <T>Open subagent</T>
        </Button>
      ) : remoteChild ? (
        <RemoteSubagentOpenButton
          parentRef={scopeThreadRef(props.environmentId, props.threadId)}
          remoteChild={remoteChild}
          title={title}
          onOpened={props.onClose}
        />
      ) : null}
    </section>
  );
}

export function BackgroundWorkDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
  readonly lineLabel: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const streamsOutput = useCommandOutputStreaming(props.environmentId);
  const sections = props.tasks.map((task) =>
    backgroundTaskSection(task, props.turnItems, props.threadId, streamsOutput),
  );
  const [only] = sections.length === 1 ? sections : [];
  const addsToLine =
    only !== undefined &&
    ((!!only.description && only.description !== props.lineLabel) ||
      (!!only.command && only.command.trim() !== props.lineLabel) ||
      only.childThreadId !== undefined ||
      only.remoteChild != null ||
      (only.itemId !== undefined &&
        only.command !== undefined &&
        parseCodexExecCommand(only.command) !== null));
=======
  return tasks
    .filter((task) => !isPullRequestWatchTask(task))
    .map((task) => {
      const itemKey = task.nativeItemId ?? task.taskId;
      const item = turnItems.findLast((candidate) =>
        task.itemId === undefined
          ? candidate.id === itemKey ||
            candidate.nativeItemRef?.nativeId === itemKey ||
            (task.kind === "subagent" &&
              candidate.type === "subagent" &&
              candidate.subagentId === task.taskId)
          : candidate.id === task.itemId,
      );
      const command = task.command ?? (item?.type === "command_execution" ? item.input : undefined);
      const description = task.description?.trim();
      const describedApart = !!description && description !== command?.trim();
      const title = describedApart
        ? description
        : command
          ? gt({ context: "title of a background shell command" })`Command`
          : kindLabel(task.kind);
      const outputItemId =
        streamsOutput && item?.type === "command_execution" && item.status === "running"
          ? item.id
          : undefined;
      const agent = task.kind === "subagent" && item?.type === "subagent" ? item : undefined;
      const childThreadId =
        task.kind === "subagent" ? (task.childThreadId ?? agent?.childThreadId) : undefined;
      const addsToLine =
        (describedApart && description !== lineLabel) ||
        (!!command && command.trim() !== lineLabel) ||
        !!childThreadId ||
        !!agent;
      return {
        task,
        item,
        command,
        commandAsTitle: !!command && !describedApart,
        title,
        outputItemId,
        childThreadId,
        agent,
        addsToLine,
      };
    });
}

function BackgroundWorkBranchRow({
  isLast,
  children,
}: {
  readonly isLast: boolean;
  readonly children: React.ReactNode;
}) {
  return (
    <div className="relative ps-6">
      {/* One opacity group so the spine and rounded branch never double-darken where they meet. */}
      <span
        aria-hidden
        className="pointer-events-none absolute start-2.5 -top-px bottom-0 w-3 text-muted-foreground opacity-45"
      >
        {isLast ? null : <span className="absolute inset-y-0 start-0 border-s border-current" />}
        <span className="absolute start-0 top-0 h-[calc(50%+1px)] w-full rounded-es-md border-s border-b border-current" />
      </span>
      {children}
    </div>
  );
}

function PendingSubagentRow({
  environmentId,
  childThreadId,
  title,
  action,
  onOpenThread,
}: {
  environmentId: EnvironmentId;
  childThreadId: ThreadId | null | undefined;
  title: string;
  action: React.ReactNode;
  onOpenThread: ComponentProps<typeof SubagentTurnItemLink>["onOpenThread"];
}) {
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const child = useQuietThreadShell(
    childThreadId ? scopeThreadRef(environmentId, childThreadId) : null,
  )?.source;
  const status = child?.activityRunStatus ?? child?.status ?? null;
  const displayTitle = formatSubagentDisplayTitle(title);
  return (
    <ThreadDetailsControl
      part="backgroundAgent"
      {...(childThreadId
        ? trigger((intent) => {
            onOpenThread(childThreadId, undefined, intent);
          })
        : { render: <div /> })}
    >
      <span
        dir={textDirection(displayTitle)}
        className="min-w-0 flex-1 truncate text-left text-xs font-normal text-muted-foreground transition-colors group-hover/subagent:text-foreground"
      >
        {displayTitle}
      </span>
      {action ?? (
        <span className="shrink-0 text-xs font-normal text-muted-foreground/70">
          {threadRelationshipStatusLabel(status, m)}
        </span>
      )}
    </ThreadDetailsControl>
  );
}

export function BackgroundWorkDetailsTrigger(props: BackgroundWorkCommonProps) {
  const gt = useGT();
  const { open, setOpen, panelId } = useThreadNowDisclosure();
  const streamsOutput = useCommandOutputStreaming(props.environmentId);
  const sections = buildBackgroundSections(
    props.tasks,
    props.turnItems,
    streamsOutput,
    props.lineLabel,
    gt,
  );
  const [only] = props.tasks.length === 1 ? sections : [];
>>>>>>> refs/upstream-sync/pin
  const [outputSeenFor, setOutputSeenFor] = useState<TurnItemId | null>(null);
  // Only the output says whether a running command has printed anything, so watch it until the
  // first text arrives, then stop. A silent command sends nothing after the first frame.
  const probedItemId =
<<<<<<< HEAD
    only && !addsToLine && only.outputItemId !== outputSeenFor ? only.outputItemId : undefined;
=======
    !open && only && !only.addsToLine && only.outputItemId !== outputSeenFor
      ? only.outputItemId
      : undefined;
>>>>>>> refs/upstream-sync/pin
  const probe = useEnvironmentQuery<CommandOutputView, unknown>(
    only && probedItemId
      ? orchestrationEnvironment.v2.commandOutput({
          environmentId: props.environmentId,
          input: {
            threadId: only.outputThreadId,
            itemId: probedItemId,
          },
        })
      : null,
  );
  if (probedItemId && probe.data && probe.data.output.text.length > 0) {
    setOutputSeenFor(probedItemId);
  }
  const repeatsLine =
    !!only &&
    !addsToLine &&
    probe.error === null &&
    (!only.outputItemId || only.outputItemId !== outputSeenFor);
  return (
<<<<<<< HEAD
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        // Opening a dialog that only repeats the line is noise, unless the line is cut off.
        render={
          <InlineButton
            className={repeatsLine ? "hidden in-data-text-cut-off:inline-flex" : undefined}
          />
        }
      >
        <T>Details</T>
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Background work</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-5">
            {sections.map((section) => (
              <BackgroundTask
                key={section.task.taskId}
                environmentId={props.environmentId}
                threadId={props.threadId}
                section={section}
                onOpenThread={props.onOpenThread}
                onClose={() => setOpen(false)}
              />
            ))}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
=======
    <InlineButton
      aria-expanded={open}
      aria-controls={panelId}
      // Expanding details that only repeat the line is noise, unless the line is cut off or already open.
      className={!open && repeatsLine ? "hidden in-data-text-cut-off:inline-flex" : undefined}
      onClick={() => setOpen(!open)}
    >
      {open ? <T>Hide</T> : <T>Details</T>}
    </InlineButton>
>>>>>>> refs/upstream-sync/pin
  );
}

function BackgroundWorkDetailsContent(
  props: BackgroundWorkDetailsProps & { readonly panelId: string },
) {
  const gt = useGT();
  const subagentsId = useId();
  const streamsOutput = useCommandOutputStreaming(props.environmentId);
  const parentRef = scopeThreadRef(props.environmentId, props.threadId);
  const requests = useChildThreadInputs(parentRef);
  const watches = props.tasks.filter(isPullRequestWatchTask);
  const sections = buildBackgroundSections(
    props.tasks,
    props.turnItems,
    streamsOutput,
    props.lineLabel,
    gt,
  );
  const agents = sections
    .filter((row) => row.task.kind === "subagent")
    .map((row) => {
      const remote = row.agent?.remoteChild;
      const request = requests.find(
        (child) =>
          child.environmentId === (remote?.environmentId ?? props.environmentId) &&
          child.id === (remote?.threadId ?? row.childThreadId),
      );
      const action = request ? (
        <span className="text-info-foreground group-hover/subagent:underline underline-offset-2">
          {request.hasPendingApprovals ? <T>Open approval</T> : <T>Open question</T>}
        </span>
      ) : null;
      return { ...row, action };
    })
    .sort((a, b) => Number(!!b.action) - Number(!!a.action));
  const other = sections.filter((row) => row.task.kind !== "subagent");
  const showSubagentsHeading = other.length > 0 || watches.length > 0;
  return (
    <div
      id={props.panelId}
      role="region"
      aria-label={gt`Background work`}
      className="grid grid-rows-[1fr] opacity-100 transition-[grid-template-rows,opacity] duration-200 ease-out starting:grid-rows-[0fr] starting:opacity-0 motion-reduce:transition-none"
    >
      <div className="min-h-0 overflow-hidden">
        <div className="relative mb-1.5 max-h-96 overflow-y-auto pe-0.5 [&>section:not(:first-child)]:pt-1">
          {agents.length > 0 ? (
            <section aria-labelledby={subagentsId}>
              <h3
                id={subagentsId}
                className={cn(
                  "flex min-h-5 items-center ps-6 text-xs font-medium text-muted-foreground/75",
                  !showSubagentsHeading && "sr-only",
                )}
              >
                {gt`Subagents`}
              </h3>
              {agents.map(({ task, agent, title, childThreadId, action }, index) => {
                const isLast =
                  index === agents.length - 1 && other.length === 0 && watches.length === 0;
                const row = !agent ? (
                  <PendingSubagentRow
                    environmentId={props.environmentId}
                    childThreadId={childThreadId}
                    title={title}
                    action={action}
                    onOpenThread={props.onOpenThread}
                  />
                ) : (
                  <SubagentTurnItemLink
                    parentRef={parentRef}
                    item={agent}
                    onOpenThread={props.onOpenThread}
                    background={{
                      action,
                      fallbackTitle: title,
                      childThreadId,
                    }}
                  />
                );
                return (
                  <BackgroundWorkBranchRow key={task.taskId} isLast={isLast}>
                    {row}
                  </BackgroundWorkBranchRow>
                );
              })}
            </section>
          ) : null}
          {other.length > 0 ? (
            <section
              aria-label={
                other.every((row) => row.task.kind === "command") ? gt`Commands` : gt`Tasks`
              }
            >
              {other.map(({ task, title, command, commandAsTitle, outputItemId, item }, index) => {
                const isLast = index === other.length - 1 && watches.length === 0;
                const waiting = item?.status === "waiting" || backgroundWorkHoldsCompletion([task]);
                const status = (
                  <BackgroundWorkStatus
                    label={
                      waiting
                        ? gt({ context: "status of background work" })`Waiting`
                        : gt({ context: "status of background work" })`Running`
                    }
                    timing={
                      item?.startedAt
                        ? {
                            status: waiting && item.status === "running" ? "waiting" : item.status,
                            startedAt: DateTime.formatIso(item.startedAt),
                            completedAt: null,
                          }
                        : null
                    }
                  />
                );
                return (
                  <BackgroundWorkBranchRow key={task.taskId} isLast={isLast}>
                    <div className="space-y-1 px-1.5 py-0.5 text-xs">
                      {!commandAsTitle ? (
                        <div className="flex items-baseline gap-2">
                          <span className="font-medium text-muted-foreground wrap-anywhere">
                            {title}
                          </span>
                          {status}
                        </div>
                      ) : null}
                      {command || outputItemId ? (
                        <ShellCommandBlock
                          command={command && commandDisplayText(command)}
                          status={commandAsTitle ? status : null}
                        >
                          {outputItemId ? (
                            <CommandOutputPanel
                              environmentId={props.environmentId}
                              threadId={task.sourceThreadId ?? item?.threadId ?? props.threadId}
                              itemId={outputItemId}
                              resizable={props.tasks.length > 1 ? "compact" : "full"}
                            />
                          ) : null}
                        </ShellCommandBlock>
                      ) : null}
                    </div>
                  </BackgroundWorkBranchRow>
                );
              })}
            </section>
          ) : null}
          {watches.length > 0 ? (
            <div className="ps-6">
              <WatchedPullRequests threadRef={parentRef} tasks={watches} />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function BackgroundWorkDetailsPanel(props: BackgroundWorkDetailsProps) {
  const { open, panelId } = useThreadNowDisclosure();
  if (!open) return null;
  return <BackgroundWorkDetailsContent {...props} panelId={panelId} />;
}
