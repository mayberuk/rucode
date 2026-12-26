import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  fixLoopView,
  fixLoopMinutes,
  fixTryMinutes,
  type FixLoopView,
} from "@t3tools/client-runtime/state/fix-loop";
import type { DispatchFixLoop, DispatchFixTry, ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import {
  CheckIcon,
  CircleDashedIcon,
  ClockIcon,
  EyeIcon,
  MessageSquareIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { Fragment } from "react";

import { ContextChip, ContextChipLabel } from "~/components/ContextChip";
import { QuestionRow } from "~/components/needsYou/QuestionRow";
import { useNowMinute } from "~/hooks/useNowMinute";
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { useQuietThreadShellSelector } from "~/state/entities";
import { useEnvironmentConnected } from "~/state/environments";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { questionInboxEnvironment } from "~/state/questionInbox";
import { buildThreadRouteParams } from "~/threadRoutes";
import { fixMinutesLabel, fixedStepLabel } from "../core/cardPresence.logic";
import { PluginCardShell } from "../core/PluginCardShell";

const TRY_PRESENTATION = {
  waiting: { icon: ClockIcon, label: (n: number) => msg`Try ${{ n }}, waiting its turn` },
  fixing: { icon: WrenchIcon, label: (n: number) => msg`Try ${{ n }}, fixing now` },
  checking: { icon: CircleDashedIcon, label: (n: number) => msg`Try ${{ n }}, checking` },
  reviewing: { icon: EyeIcon, label: (n: number) => msg`Try ${{ n }}, reviewer checking` },
  failed: { icon: XIcon, label: (n: number) => msg`Try ${{ n }}, still there` },
  fixed: { icon: CheckIcon, label: (n: number) => msg`Try ${{ n }}, fixed` },
} satisfies Record<DispatchFixTry["state"], unknown>;

const PICK_LABELS = new Map<string, string>([
  ["try-again", msg("Try again")],
  ["take-over", msg("The driver takes over")],
  ["allow-outside", msg("Let it change the other file")],
]);

const MOMENT_LABELS = {
  asked: msg("Asked the coordinator"),
  "taken-over": msg("The driver is fixing it"),
  stopped: msg("The fixer stopped. It goes on when the driver restarts it."),
  "needs-you": msg("The coordinator needs your pick"),
  "gate-failed": msg("Fixed, but the step’s checks failed"),
} as const;

function momentLabel(view: FixLoopView, resolve: MessageResolver): string {
  if (view.moment === "fixed") return fixedStepLabel(view.loop, view.triesUsed, resolve);
  if (view.moment !== "working") return resolve(MOMENT_LABELS[view.moment]);
  const current = view.loop.faults.flatMap(({ tries }) => tries.slice(-1));
  const live = current.filter(({ endedAt }) => endedAt === null);
  const shown = live.length > 0 ? live : current.slice(-1);
  return shown.length === 0
    ? resolve(msg("Working"))
    : shown.map(({ state, number }) => resolve(TRY_PRESENTATION[state].label(number))).join(" · ");
}

function StepProgress({ view, label }: { view: FixLoopView; label: string }) {
  const { step, stepsTotal } = view.loop;
  const complete = view.moment === "fixed" || view.moment === "gate-failed";
  const held = view.moment === "asked" || view.moment === "needs-you" || view.moment === "stopped";
  const done = complete ? step : step - 1;
  const currentColor = held ? "bg-info/40" : "bg-info-foreground";
  const track = "h-1.5 min-w-0 overflow-hidden rounded-full bg-foreground/12";
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuenow={step}
      aria-valuemax={stepsTotal}
      className="flex gap-1"
    >
      {stepsTotal > 12 ? (
        <div className={cn("flex flex-1", track)}>
          <span className="bg-foreground/60" style={{ width: `${(done / stepsTotal) * 100}%` }} />
          {complete ? null : (
            <span className={currentColor} style={{ width: `${100 / stepsTotal}%` }} />
          )}
        </div>
      ) : (
        Array.from({ length: stepsTotal }, (_, index) => {
          const state = index < done ? "done" : index === done && !complete ? "current" : "pending";
          return (
            <span
              key={index + 1}
              data-step-state={state}
              className={cn(
                "flex-1",
                track,
                state === "done" && "bg-foreground/60",
                state === "current" && currentColor,
              )}
            />
          );
        })
      )}
    </div>
  );
}

function CoordinatorChip({ threadRef }: { threadRef: ScopedThreadRef }) {
  const overseer = useQuietThreadShellSelector(
    threadRef,
    (shell) => shell?.source.overseenByThreadId ?? null,
  );
  const connected = useEnvironmentConnected(threadRef.environmentId);
  const ref =
    overseer === null ? null : { environmentId: threadRef.environmentId, threadId: overseer };
  const shellTitle = useQuietThreadShellSelector(ref, (shell) => shell?.title ?? null);
  const lookup = useEnvironmentQuery(
    ref !== null && connected && shellTitle === null
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId: ref.environmentId,
          input: { threadIds: [ref.threadId] },
        })
      : null,
  );
  const title = shellTitle ?? (overseer === null ? null : lookup.data?.[overseer]?.title);
  if (ref === null || !connected || !title) return null;
  return (
    <ContextChip
      kind="neutral"
      render={<Link to="/$environmentId/$threadId" params={buildThreadRouteParams(ref)} />}
      className="mt-1 min-h-8 gap-1.5 rounded-lg border border-foreground/14 px-2.5 text-sm max-sm:min-h-11"
    >
      <MessageSquareIcon aria-hidden className="text-muted-foreground" />
      <ContextChipLabel
        dir="auto"
        className="self-center max-sm:whitespace-normal max-sm:wrap-anywhere"
      >
        {title}
      </ContextChipLabel>
    </ContextChip>
  );
}

function TryRow({
  attempt,
  moment,
  now,
  resolve,
}: {
  attempt: DispatchFixTry;
  moment: FixLoopView["moment"];
  now: number;
  resolve: MessageResolver;
}) {
  const { number, state, endedAt } = attempt;
  const stopped = moment === "stopped" && endedAt === null;
  const live =
    moment === "working" &&
    endedAt === null &&
    (state === "fixing" || state === "checking" || state === "reviewing");
  const presentation = TRY_PRESENTATION[state];
  const Icon = stopped ? ClockIcon : presentation.icon;
  const label = resolve(stopped ? msg`Try ${{ number }}` : presentation.label(number));
  const minutes = fixTryMinutes(attempt, now);
  const elapsed = minutes === 0 ? resolve(msg("just started")) : fixMinutesLabel(minutes, resolve);
  return (
    <li className="relative flex min-w-0 items-start gap-2.5 not-last:after:absolute not-last:after:-bottom-1.5 not-last:after:start-2.75 not-last:after:top-6.5 not-last:after:w-px not-last:after:bg-foreground/14">
      <span
        data-live={live || undefined}
        className={cn(
          "grid size-6 shrink-0 place-items-center rounded-full bg-foreground/7 text-muted-foreground data-live:bg-info/12 data-live:text-info-foreground",
          state === "fixed" && moment !== "gate-failed" && "text-success",
        )}
      >
        <Icon aria-hidden className="size-3.5" />
      </span>
      <span className="min-w-0 pt-0.5 text-muted-foreground wrap-anywhere">
        {resolve(msg`${{ label }} · ${{ elapsed }}`)}
      </span>
    </li>
  );
}

function FixLoopTrail({
  view,
  now,
  resolve,
}: {
  view: FixLoopView;
  now: number;
  resolve: MessageResolver;
}) {
  const { loop, personPicked } = view;
  const choice = personPicked === null ? undefined : PICK_LABELS.get(personPicked);
  const picked =
    personPicked === null
      ? null
      : choice === undefined
        ? resolve(msg("You answered"))
        : resolve(msg`You picked “${{ label: resolve(choice) }}”`);
  const answerAt = loop.asked?.answer?.at;
  const answerTime = answerAt === undefined ? Number.NaN : Date.parse(answerAt);
  const afterAnswer = (entry: DispatchFixTry) => Date.parse(entry.startedAt) >= answerTime;
  const nextFault =
    picked === null ? -1 : loop.faults.findIndex(({ tries }) => tries.some(afterAnswer));
  const pickedRow =
    picked === null ? null : (
      <li className="ps-8.5 text-muted-foreground wrap-anywhere">{picked}</li>
    );
  return (
    <>
      {loop.faults.map((fault, index) => {
        const nextTry = index === nextFault ? fault.tries.find(afterAnswer) : undefined;
        return (
          <div key={fault.taskId} className="min-w-0 space-y-2">
            <p className="font-medium wrap-anywhere">
              {loop.faults.length > 1 && fault.task
                ? resolve(msg`${{ task: fault.task }} · ${{ fault: fault.text }}`)
                : fault.text}
            </p>
            <ol aria-label={fault.task || undefined} className="space-y-2">
              {fault.tries.map((attempt) => (
                <Fragment key={attempt.number}>
                  {attempt === nextTry ? pickedRow : null}
                  <TryRow attempt={attempt} moment={view.moment} now={now} resolve={resolve} />
                </Fragment>
              ))}
              {nextFault === -1 && index === loop.faults.length - 1 ? pickedRow : null}
            </ol>
          </div>
        );
      })}
    </>
  );
}

function AskedCoordinator({
  view,
  threadRef,
  now,
  resolve,
}: {
  view: FixLoopView;
  threadRef: ScopedThreadRef;
  now: number;
  resolve: MessageResolver;
}) {
  const startedAt = view.loop.asked?.at ?? view.loop.startedAt;
  const minutes = fixLoopMinutes({ ...view.loop, startedAt, endedAt: null }, now);
  return (
    <div className="flex min-w-0 items-start gap-2.5">
      <MessageSquareIcon aria-hidden className="mt-1 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 wrap-anywhere">
        <p>
          {resolve(msg`Asked the coordinator · ${{ elapsed: fixMinutesLabel(minutes, resolve) }}`)}
        </p>
        <CoordinatorChip threadRef={threadRef} />
      </div>
    </div>
  );
}

function FixLoopContent({
  view,
  threadRef,
  status,
  resolve,
}: {
  view: FixLoopView;
  threadRef: ScopedThreadRef;
  status: string;
  resolve: MessageResolver;
}) {
  const now = toServerClock(threadRef.environmentId, Date.parse(`${useNowMinute()}:00Z`));
  const { step, stepsTotal: total, title } = view.loop;
  const stepLabel = resolve(msg`Step ${{ step }} of ${{ total }}`);
  const heading = title ? resolve(msg`Step ${{ step }} of ${{ total }} · ${{ title }}`) : stepLabel;

  return (
    <PluginCardShell
      label={heading}
      title={<span className="py-1 text-sm wrap-anywhere">{heading}</span>}
    >
      <div className="min-w-0 space-y-3 px-3 pb-3 text-sm leading-relaxed">
        <StepProgress view={view} label={stepLabel} />
        <FixLoopTrail view={view} now={now} resolve={resolve} />
        {view.moment === "asked" ? (
          <AskedCoordinator view={view} threadRef={threadRef} now={now} resolve={resolve} />
        ) : view.question !== null ? (
          <div className="min-w-0 border-t border-foreground/10 pt-2.5">
            <h3 className="font-medium text-primary dark:text-primary-foreground">{status}</h3>
            <ul>
              <QuestionRow
                question={{ ...view.question, environmentId: threadRef.environmentId }}
                environmentName={null}
                inCard
              />
            </ul>
          </div>
        ) : view.moment === "gate-failed" ||
          view.moment === "stopped" ||
          view.moment === "taken-over" ? (
          <p
            className={cn(
              "flex items-start gap-2.5 text-muted-foreground wrap-anywhere",
              view.moment === "gate-failed" && "text-destructive-foreground",
            )}
          >
            {view.moment === "gate-failed" ? (
              <XIcon aria-hidden className="mt-1 size-4 shrink-0 text-destructive-foreground" />
            ) : null}
            {status}
          </p>
        ) : null}
      </div>
    </PluginCardShell>
  );
}

export function FixLoopCard({
  loop,
  threadRef,
  collapsed,
}: {
  loop: DispatchFixLoop;
  threadRef: ScopedThreadRef;
  collapsed: boolean;
}) {
  const resolve = useMessages();
  const inbox = useEnvironmentQuery(
    loop.state === "asked"
      ? questionInboxEnvironment.stateAtomFamily({
          environmentId: threadRef.environmentId,
          input: {},
        })
      : null,
  );
  const view = fixLoopView(loop, threadRef.threadId, inbox.isSuccess ? inbox.data : null);
  const status = momentLabel(view, resolve);
  return (
    <>
      <span role="status" className="sr-only">
        {status}
      </span>
      {collapsed ? null : (
        <FixLoopContent view={view} threadRef={threadRef} status={status} resolve={resolve} />
      )}
    </>
  );
}
