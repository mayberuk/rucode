import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { PluginInitiativePhase, PluginStepState } from "@t3tools/contracts/pluginCards";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
} from "lucide-react";
import { useId, useRef, useState, type JSX } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useOpenInPreferredEditor } from "~/editorPreferences";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";

import { PHASE_STATE_LOOK } from "./boardLook";
import { parseBranchPlan, type BranchPlanSection, type BranchPlanTask } from "./branchPlan.logic";

const NO_EDITORS: readonly EditorId[] = [];

function withKeys<Value>(values: ReadonlyArray<Value>, identify: (value: Value) => string) {
  const occurrences = new Map<string, number>();
  return values.map((value) => {
    const identity = identify(value);
    const occurrence = (occurrences.get(identity) ?? 0) + 1;
    occurrences.set(identity, occurrence);
    return { key: `${occurrence}:${identity}`, value };
  });
}

function PlanCopyButton({ label, text }: { readonly label: string; readonly text: string }) {
  const gt = useGT();
  const m = useMessages();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy`,
        description: thrownErrorMessage(error, m) ?? error.message,
      }),
  });

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            onClick={() => copyToClipboard(text)}
          />
        }
      >
        {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
      </TooltipTrigger>
      <TooltipPopup role="tooltip">{isCopied ? gt`Copied` : label}</TooltipPopup>
    </Tooltip>
  );
}

function PlanSection({
  section,
  heading,
  id,
  environmentId,
}: {
  readonly section: BranchPlanSection;
  readonly heading: string;
  readonly id: string;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();

  return (
    <section id={id} className="scroll-mt-4 space-y-2">
      <h3
        tabIndex={-1}
        className="text-sm font-semibold focus-visible:outline-2 focus-visible:outline-ring"
      >
        {heading}
      </h3>
      {section.markdown && (
        <ChatMarkdown
          text={section.markdown}
          cwd={undefined}
          environmentId={environmentId}
          isStreaming={false}
          headingLevelOffset={3}
        />
      )}
      {section.more && (
        <>
          <div id={detailId} hidden={!expanded}>
            {expanded && (
              <ChatMarkdown
                text={section.more}
                cwd={undefined}
                environmentId={environmentId}
                isStreaming={false}
                headingLevelOffset={3}
              />
            )}
          </div>
          <Button
            variant="ghost"
            size="compact"
            aria-expanded={expanded}
            aria-controls={detailId}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
            {expanded ? gt`Hide approach` : gt`Show approach`}
          </Button>
        </>
      )}
    </section>
  );
}

function PlanTaskRow({
  task,
  state,
  label,
  environmentId,
}: {
  readonly task: BranchPlanTask;
  readonly state: PluginStepState | undefined;
  readonly label: string | undefined;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const Icon = state === undefined ? null : PHASE_STATE_LOOK[state].icon;
  const files = task.files.length;

  return (
    <li>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={detailId}
        className="grid min-h-8 w-full grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-x-2 rounded-md px-2 py-1.5 text-start hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-expanded:bg-accent"
        onClick={() => setExpanded(!expanded)}
      >
        <span className="wrap-anywhere pt-0.5 text-end text-xs text-muted-foreground tabular-nums">
          {task.id}
        </span>
        <span className="wrap-anywhere text-sm text-foreground">
          {task.name || gt`Unnamed task`}
        </span>
        {Icon && (
          <span
            className={cn(
              "flex max-w-24 items-start gap-1 pt-0.5 text-xs",
              state === "failed" ? PHASE_STATE_LOOK.failed.className : "text-muted-foreground",
            )}
          >
            <Icon aria-hidden className="size-3.5 shrink-0" />
            <span className="wrap-anywhere">{label}</span>
          </span>
        )}
      </button>
      <div id={detailId} hidden={!expanded}>
        {expanded && (
          <div className="min-w-0 space-y-3 px-2 pt-1.5 pb-4 sm:ps-9">
            <p className="wrap-anywhere text-xs text-muted-foreground tabular-nums">
              {[
                task.tier,
                task.highRisk ? gt`High risk` : null,
                gt`${plural({ files }, { one: part`${{ files }} file`, other: part`${{ files }} files` })}`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {task.action && (
              <div className="space-y-1">
                <h5 className="text-xs font-medium text-muted-foreground">{gt`Action`}</h5>
                <ChatMarkdown
                  text={task.action}
                  cwd={undefined}
                  environmentId={environmentId}
                  isStreaming={false}
                  headingLevelOffset={5}
                />
              </div>
            )}
            {task.done.length > 0 && (
              <div className="space-y-1">
                <h5 className="text-xs font-medium text-muted-foreground">{gt`Done when`}</h5>
                <ul className="list-disc space-y-1 ps-5 text-sm">
                  {withKeys(task.done, (criterion) => criterion).map(({ key, value }) => (
                    <li key={key} className="wrap-anywhere">
                      {value}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {files > 0 && (
              <div className="space-y-1">
                <h5 className="text-xs font-medium text-muted-foreground">{gt`Files this task owns`}</h5>
                <ul className="space-y-1 text-xs">
                  {task.files.map((file) => (
                    <li key={file} className="wrap-anywhere">
                      <code>{file}</code>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {task.verify.length > 0 && (
              <div className="space-y-1">
                <h5 className="text-xs font-medium text-muted-foreground">{gt`Verify`}</h5>
                <div className="flex min-w-0 items-start gap-1 rounded-lg border border-border bg-code px-2 py-1">
                  <pre className="min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap py-1 text-xs text-foreground">
                    <code>{task.verify.join("\n")}</code>
                  </pre>
                  <PlanCopyButton label={gt`Copy verify commands`} text={task.verify.join("\n")} />
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

export function BranchPlanDocument({
  plan,
  phases,
  environmentId,
}: {
  readonly plan: { readonly path: string; readonly markdown: string };
  readonly phases: ReadonlyArray<PluginInitiativePhase>;
  readonly environmentId: EnvironmentId;
}): JSX.Element {
  const { sections, steps, lines, costTotal } = parseBranchPlan(plan.markdown);
  const states = new Map(phases.map(({ id, state }) => [id, state]));
  const tasksCount = steps.reduce((total, step) => total + step.tasks.length, 0);
  const stepsCount = steps.length;
  const gt = useGT();
  const messages = useMessages();
  const id = useId();
  const openFileHintId = useId();
  const documentRef = useRef<HTMLDivElement>(null);
  const jumpFocus = useRef<HTMLElement | null>(null);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const availableEditors = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.availableEditors ?? NO_EDITORS,
  );
  const openInPreferredEditor = useOpenInPreferredEditor(environmentId, availableEditors);
  const { path } = plan;
  const headings = {
    objective: gt`Objective`,
    approach: gt`Approach`,
    steps: gt`Steps in the plan`,
    contracts: gt`Contracts`,
    testing: gt`Testing`,
    person: gt`Person-only steps`,
    scope: gt`Out of scope`,
  };
  const statusLabels = {
    done: gt`Done`,
    running: gt`Running`,
    failed: gt`Failed`,
    pending: gt`Pending`,
    stale: gt`Stale`,
  };
  const beforeSteps = sections.filter(({ id }) => id === "objective" || id === "approach");
  const afterSteps = sections.filter(({ id }) => id !== "objective" && id !== "approach");
  const jumpLabel = gt`Jump to section`;

  async function openFile() {
    const result = await openInPreferredEditor(path);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not open plan file`,
        description:
          thrownErrorMessage(error, messages) ?? gt`An error occurred while opening the plan file.`,
      });
    }
  }

  function jumpToSection(section: keyof typeof headings | null) {
    if (section === null) return;
    const target = documentRef.current?.ownerDocument.getElementById(`${id}-${section}`);
    jumpFocus.current = target?.querySelector("h3") ?? null;
    const options = {
      behavior: reducedMotion ? "instant" : "smooth",
      block: "start",
      inline: "nearest",
      container: "nearest",
    } as const;
    target?.scrollIntoView(options);
  }

  return (
    <div ref={documentRef} className="min-w-0 space-y-8 px-2.5 pb-6">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <p className="text-xs text-muted-foreground tabular-nums">
          {gt`${plural({ tasksCount }, { one: part`${{ tasksCount }} task`, other: part`${{ tasksCount }} tasks` })} · ${plural({ stepsCount }, { one: part`${{ stepsCount }} step`, other: part`${{ stepsCount }} steps` })}`}
        </p>
        <div className="min-w-0 flex-1">
          <Select<keyof typeof headings> value={null} onValueChange={jumpToSection}>
            <SelectTrigger aria-label={jumpLabel} size="compact" variant="ghost">
              <SelectValue>{jumpLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup
              alignItemWithTrigger={false}
              finalFocus={() => {
                const target = jumpFocus.current;
                jumpFocus.current = null;
                return target ?? true;
              }}
            >
              {[
                ...beforeSteps.map((section) => section.id),
                "steps" as const,
                ...afterSteps.map((section) => section.id),
              ].map((section) => (
                <SelectItem key={section} value={section}>
                  {headings[section]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="ms-auto flex items-center gap-1">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={gt`Open file`}
                  aria-describedby={openFileHintId}
                  onClick={openFile}
                />
              }
            >
              <ExternalLinkIcon aria-hidden />
            </TooltipTrigger>
            <TooltipPopup id={openFileHintId} role="tooltip">
              {costTotal === null
                ? gt`Open file · ${{ path }} · ${plural({ lines }, { one: part`${{ lines }} line`, other: part`${{ lines }} lines` })}`
                : gt`Open file · ${{ path }} · ${plural({ lines }, { one: part`${{ lines }} line`, other: part`${{ lines }} lines` })} · ${{ costTotal }}`}
            </TooltipPopup>
          </Tooltip>
          <PlanCopyButton label={gt`Copy plan as Markdown`} text={plan.markdown} />
        </div>
      </div>

      {beforeSteps.map((section) => (
        <PlanSection
          key={section.id}
          id={`${id}-${section.id}`}
          section={section}
          heading={headings[section.id]}
          environmentId={environmentId}
        />
      ))}
      <section id={`${id}-steps`} className="scroll-mt-4 space-y-3">
        <h3
          tabIndex={-1}
          className="text-sm font-semibold focus-visible:outline-2 focus-visible:outline-ring"
        >
          {headings.steps}
        </h3>
        {steps.length === 0 && (
          <p className="text-sm text-muted-foreground">{gt`No tasks in this plan`}</p>
        )}
        {steps.map(({ number, tasks }) => {
          const count = tasks.length;
          const done = tasks.filter(({ id }) => states.get(id) === "done").length;
          const hasStatuses = tasks.some(({ id }) => states.has(id));

          return (
            <div key={number} className="space-y-1">
              <h4 className="px-2 text-xs font-medium text-muted-foreground tabular-nums">
                {hasStatuses
                  ? gt`Step ${{ number }} · ${plural({ count }, { one: part`${{ count }} task`, other: part`${{ count }} tasks` })} · ${{ done }} of ${{ count }} done`
                  : gt`Step ${{ number }} · ${plural({ count }, { one: part`${{ count }} task`, other: part`${{ count }} tasks` })}`}
              </h4>
              <ul>
                {withKeys(tasks, (task) => task.id || task.name).map(({ key, value: task }) => {
                  const state = states.get(task.id);
                  return (
                    <PlanTaskRow
                      key={key}
                      task={task}
                      state={state}
                      label={state === undefined ? undefined : statusLabels[state]}
                      environmentId={environmentId}
                    />
                  );
                })}
              </ul>
            </div>
          );
        })}
      </section>
      {afterSteps.map((section) => (
        <PlanSection
          key={section.id}
          id={`${id}-${section.id}`}
          section={section}
          heading={headings[section.id]}
          environmentId={environmentId}
        />
      ))}
    </div>
  );
}
