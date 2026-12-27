import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  fixLoopView,
  fixLoopMinutes,
  fixTryMinutes,
  type FixLoopView,
} from "@t3tools/client-runtime/state/fix-loop";
import { combineQuestionInboxes } from "@t3tools/client-runtime/state/question-inbox-view";
import type {
  DispatchFixFaultKind,
  DispatchFixLoop,
  DispatchFixTry,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, T, useLocale, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  CircleDashedIcon,
  CircleStopIcon,
  ClockIcon,
  EyeIcon,
  MessageSquareIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { Fragment } from "react";

import { ContextChip, ContextChipLabel } from "~/components/ContextChip";
import { QuestionInCard } from "~/components/needsYou/QuestionRow";
import { type InboxQuestion, questionKey } from "~/components/needsYou/useQuestionInbox";
import { Button } from "~/components/ui/button";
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

// The answer buttons show dispatch’s labels, so a pick reads the same afterwards.
const PICK_LABELS = new Map<string, string>([
  ["try-again", "Try once more"],
  ["take-over", "Let the main agent fix it"],
]);

function pickLabel(
  key: string,
  loop: DispatchFixLoop,
  locale: string,
  resolve: MessageResolver,
): string | undefined {
  if (key !== "widen") return PICK_LABELS.get(key);
  const files = loop.asked?.widenFiles ?? [];
  if (files.length === 0) return undefined;
  const names = files.join(", ");
  // As the answer button does, which counts a list too long to fit on it.
  if (files.length <= 2 && names.length <= 65)
    return resolve(
      msg`Also let it change ${{ files: new Intl.ListFormat(locale).format(files) }}, then try again`,
    );
  const count = files.length;
  return resolve(
    msg`${plural(
      { count },
      {
        one: "Also let it change one more file, then try again",
        other: part`Also let it change ${{ count }} more files, then try again`,
      },
    )}`,
  );
}

const MOMENT_LABELS = {
  asked: msg("Asked the coordinator"),
  "taken-over": msg("The main agent is fixing it"),
  stopped: msg("The automatic fix stopped. The agent running this step has to restart it."),
  "needs-you": msg("Needs your answer"),
  "gate-failed": msg("Fixed, but the step’s checks failed. The main agent needs to look into it."),
} as const;

// The run reason can contain Verify’s display names alongside dispatch’s original names.
const FAILED_CHECK_LABELS = new Map<string, string>(
  (
    [
      [["executor"], msg("the implementation check")],
      [["unit", "evidence:test-run"], msg("the tests")],
      [["integration"], msg("the integration tests")],
      [["evidence:e2e"], msg("the end-to-end tests")],
      [["design", "evidence:design"], msg("the design check")],
      [["test review", "test-adversary"], msg("the test review")],
      [["ownership"], msg("the check for allowed file changes")],
      [["contract"], msg("the check that the code matches the plan")],
      [["review"], msg("the code review")],
      [["precheck"], msg("the initial check")],
      [["commit identity", "commit-identity"], msg("the commit author check")],
      [["test-policy"], msg("the check for changes to the test rules")],
      [["planted-bug", "planted-bug-branch"], msg("the check that tests catch bugs")],
    ] as const
  ).flatMap(([names, label]) => names.map((name) => [name, label] as const)),
);

function failedCheckSummary(names: string, locale: string, resolve: MessageResolver): string {
  const labels = new Set(
    names
      .split(",")
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean)
      .map((name) => FAILED_CHECK_LABELS.get(name)),
  );
  const checks = [...labels].flatMap((label) => (label === undefined ? [] : [resolve(label)]));
  if (labels.has(undefined))
    checks.push(resolve(checks.length === 0 ? msg("a check") : msg("another check")));
  return new Intl.ListFormat(locale).format(checks);
}

type DispatchFixFault = DispatchFixLoop["faults"][number];

const NO_FINDING = {
  "work-timed-out": msg("The agent doing this step ran out of time."),
  "work-cut-off": msg("The agent doing this step stopped before it finished."),
  "work-not-started": msg("The agent doing this step could not start."),
  "work-spend-limit": msg("The agent doing this step reached its spending limit."),
  "work-no-changes": msg("The agent doing this step finished without changing anything."),
  "review-timed-out": msg("The review ran out of time, so nothing was checked."),
  "review-cut-off": msg("The review stopped before it finished, so nothing was checked."),
  "review-spend-limit": msg("The review reached its spending limit, so nothing was checked."),
  "review-round-limit": msg("The review has already run as many times as allowed."),
  "review-no-answer": msg("The review gave no answer, so nothing was checked."),
  "review-failed": msg("The review did not pass, and it named no problem."),
  "test-review-timed-out": msg("The test review ran out of time, so the tests were not checked."),
  "test-review-cut-off": msg(
    "The test review stopped before it finished, so the tests were not checked.",
  ),
  "test-review-spend-limit": msg(
    "The test review reached its spending limit, so the tests were not checked.",
  ),
  "test-review-round-limit": msg("The test review has already run as many times as allowed."),
  "test-review-no-answer": msg("The test review gave no answer, so the tests were not checked."),
  "test-review-failed": msg("The test review did not pass, and it named no problem."),
  "contract-failed": msg("What this step built for other code to use does not match the plan."),
  unknown: msg("Something went wrong in this step, and its details could not be read."),
} as const satisfies Record<Exclude<DispatchFixFaultKind, "finding">, unknown>;

const isFinding = ({ kind, text }: DispatchFixFault) => kind === "finding" && text !== "";

/** Whether fixers had something to work on, which a step whose review never answered lacks. */
const couldBeFixed = (fault: DispatchFixFault) =>
  isFinding(fault) || fault.kind?.endsWith("-failed") === true;

/** dispatch writes for agents, so only a reviewer's finding is shown in its own words. */
const faultLine = (fault: DispatchFixFault, resolve: MessageResolver): string =>
  isFinding(fault)
    ? plainText(fault.text)
    : resolve(
        Object.hasOwn(NO_FINDING, fault.kind ?? "")
          ? NO_FINDING[fault.kind as keyof typeof NO_FINDING]
          : NO_FINDING.unknown,
      );

/** Why the loop stopped, or null where the faults and tries above the question already say it. */
function stopReason({ asked, faults }: DispatchFixLoop, resolve: MessageResolver): string | null {
  const count = asked?.widenFiles?.length ?? 0;
  switch (asked?.reason) {
    case "outside":
      return count === 0
        ? resolve(msg("The fix needs permission to change more files."))
        : resolve(
            msg`${plural(
              { count },
              {
                one: "The fix needs permission to change one more file.",
                other: part`The fix needs permission to change ${{ count }} more files.`,
              },
            )}`,
          );
    case "disagree":
      return resolve(msg("The fixer and the reviewer do not agree on whether this is fixed."));
    case "time":
      return resolve(msg("The automatic fix ran out of time."));
    case "no-start":
      if (faults.length === 0)
        return resolve(msg("The review’s results could not be read, so the fix could not start."));
      if (!faults.some(couldBeFixed)) return null;
      return faults.some(({ tries }) => tries.length > 0)
        ? resolve(msg("The automatic fix stopped before its last change was checked."))
        : resolve(msg("The automatic fix could not start."));
    default:
      return null;
  }
}

/** "Step 1 of 1" says nothing, so a one-step plan with one fault is headed by its task. */
const headedByTask = (loop: DispatchFixLoop) =>
  loop.stepsTotal === 1 && loop.faults.length === 1 && loop.title !== "";

/** Agents write Markdown; the card shows their words as they are. */
const plainText = (text: string) =>
  text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`\n]+)`/g, "$1");

function momentLabel(
  view: FixLoopView,
  failedChecks: string | null,
  locale: string,
  resolve: MessageResolver,
): string {
  if (view.moment === "fixed") return fixedStepLabel(view.loop, view.triesUsed, resolve);
  if (view.moment === "gate-failed" && failedChecks !== null) {
    const checks = failedCheckSummary(failedChecks, locale, resolve);
    if (checks)
      return resolve(msg`Fixed, but ${{ checks }} failed. The main agent needs to look into it.`);
  }
  // The loop still reads as asking until the run takes up the person's answer.
  const answered = view.moment === "asked" && view.personPicked !== null;
  if (answered) return resolve(msg("The run picks up your answer next."));
  if (view.moment !== "working") return resolve(MOMENT_LABELS[view.moment]);
  const { faults } = view.loop;
  const current = faults.flatMap(({ task, tries }) =>
    tries.slice(-1).map((attempt) => ({ task, attempt })),
  );
  const live = current.filter(({ attempt }) => attempt.endedAt === null);
  const shown = live.length > 0 ? live : current.slice(-1);
  if (shown.length === 0) return resolve(msg("Working"));
  const labels = shown.map(({ task, attempt: { state, number } }) => {
    const label = resolve(TRY_PRESENTATION[state].label(number));
    return faults.length > 1 && task ? resolve(msg`${{ task }} · ${{ label }}`) : label;
  });
  return [...new Set(labels)].join(" · ");
}

function StepProgress({ view, label }: { view: FixLoopView; label: string }) {
  const { step, stepsTotal } = view.loop;
  const complete = view.moment === "fixed" || view.moment === "gate-failed";
  const held = view.moment === "asked" || view.moment === "needs-you" || view.moment === "stopped";
  const done = complete ? step : step - 1;
  const currentColor =
    view.moment === "needs-you"
      ? "bg-primary"
      : held
        ? "bg-info-foreground/65"
        : "bg-info-foreground";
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

const notFixed = (n: number) => msg`Try ${{ n }}, not fixed`;
const notChecked = (n: number) => msg`Try ${{ n }}, not checked`;

const TRY_CONNECTOR =
  "after:absolute after:-bottom-2 after:start-2.75 after:w-px after:bg-foreground/14";

function TryRow({
  attempt,
  failedLabel,
  hasNextTry,
  moment,
  now,
  resolve,
}: {
  attempt: DispatchFixTry;
  /** Said of a failed try in place of "still there", which only a problem that was named can be. */
  failedLabel: ((n: number) => ReturnType<typeof TRY_PRESENTATION.failed.label>) | null;
  hasNextTry: boolean;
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
  const Icon = stopped ? CircleStopIcon : presentation.icon;
  const label = resolve(
    stopped
      ? msg`Try ${{ number }}, stopped`
      : ((state === "failed" ? failedLabel : null) ?? presentation.label)(number),
  );
  const minutes = fixTryMinutes(attempt, now);
  const elapsed =
    minutes === 0
      ? resolve(endedAt === null ? msg("just started") : msg("under a minute"))
      : fixMinutesLabel(minutes, resolve);
  return (
    <li
      className={cn(
        "relative flex min-w-0 items-start gap-2.5",
        hasNextTry && "after:top-6",
        hasNextTry && TRY_CONNECTOR,
      )}
    >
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
        {stopped ? (
          label
        ) : live ? (
          <T>
            <strong className="fix-loop-live-label font-semibold">
              <Var>{label}</Var>
            </strong>
            {" · "}
            <Var>{elapsed}</Var>
          </T>
        ) : (
          resolve(msg`${{ label }} · ${{ elapsed }}`)
        )}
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
  const locale = useLocale();
  const choice = personPicked === null ? undefined : pickLabel(personPicked, loop, locale, resolve);
  const picked =
    personPicked === null
      ? null
      : choice === undefined
        ? resolve(msg("You answered"))
        : resolve(msg`You picked “${{ label: choice }}”`);
  const answerAt = loop.asked?.answer?.at;
  const answerTime = answerAt === undefined ? Number.NaN : Date.parse(answerAt);
  const afterAnswer = (entry: DispatchFixTry) => Date.parse(entry.startedAt) >= answerTime;
  const nextFault =
    picked === null ? -1 : loop.faults.findIndex(({ tries }) => tries.some(afterAnswer));
  const pickedRow = (connect: boolean) =>
    picked === null ? null : (
      <li
        className={cn(
          "relative ps-8.5 text-muted-foreground wrap-anywhere",
          connect && "after:top-0",
          connect && TRY_CONNECTOR,
        )}
      >
        {picked}
      </li>
    );
  return (
    <>
      {loop.faults.map((fault, index) => {
        const nextTry = index === nextFault ? fault.tries.find(afterAnswer) : undefined;
        const task = fault.task || (loop.faults.length === 1 ? loop.title : "");
        // Where the card's heading is this task, the name is not written twice.
        const heading = headedByTask(loop) && task === loop.title;
        const pickedHere = picked !== null && nextFault === -1 && index === loop.faults.length - 1;
        const lastUnchecked = loop.asked?.reason === "no-start" && loop.faults.length === 1;
        return (
          <div key={fault.taskId} className="min-w-0 space-y-2">
            <div>
              {task && !heading ? (
                <p className="text-xs text-muted-foreground wrap-anywhere">{plainText(task)}</p>
              ) : null}
              <p className="font-medium wrap-anywhere">{faultLine(fault, resolve)}</p>
            </div>
            {fault.tries.length > 0 || pickedHere ? (
              <ol aria-label={task || undefined} className="space-y-2">
                {fault.tries.map((attempt, tryIndex) => (
                  <Fragment key={attempt.number}>
                    {attempt === nextTry ? pickedRow(tryIndex > 0) : null}
                    <TryRow
                      attempt={attempt}
                      failedLabel={
                        lastUnchecked && tryIndex + 1 === fault.tries.length
                          ? notChecked
                          : isFinding(fault)
                            ? null
                            : notFixed
                      }
                      hasNextTry={tryIndex + 1 < fault.tries.length}
                      moment={view.moment}
                      now={now}
                      resolve={resolve}
                    />
                  </Fragment>
                ))}
                {pickedHere ? pickedRow(false) : null}
              </ol>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

// No button variant's edge or fill reaches 3:1 on the page in every built-in theme (outline: 1.11
// in T3 Chat dark, primary: 2.16), so the card strengthens the outline; 80% is 3.21 at worst.
const ANSWER_PANEL =
  "-mx-3 bg-background pt-3 [&_ul:first-child]:pt-1.5 [&_ul_button]:border-muted-foreground/80 pointer-fine:[&_span>[data-slot=inline-button]]:min-h-7";

function NeedsYou({
  loop,
  question,
  resolve,
}: {
  loop: DispatchFixLoop;
  question: InboxQuestion;
  resolve: MessageResolver;
}) {
  // The question's own `why` is dispatch's text, and it repeats the fault and tries above.
  const { why: _why, ...asked } = question;
  const reason = stopReason(loop, resolve);

  return (
    <div className="min-w-0 space-y-1.5">
      <div className={ANSWER_PANEL}>
        <QuestionInCard
          key={asked.id}
          question={{
            ...asked,
            question: resolve(msg("What should happen next?")),
            ...(reason === null ? {} : { why: reason }),
          }}
        />
      </div>
      <Button
        variant="ghost"
        size="sm-touch"
        className="-ms-2.5 text-muted-foreground"
        render={<Link to="/needs-you" search={{ question: questionKey(asked) }} />}
      >
        {resolve(msg("Open in Needs you"))}
      </Button>
    </div>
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
  question,
  threadRef,
  status,
  resolve,
}: {
  view: FixLoopView;
  question: InboxQuestion | null;
  threadRef: ScopedThreadRef;
  status: string;
  resolve: MessageResolver;
}) {
  const now = toServerClock(threadRef.environmentId, Date.parse(`${useNowMinute()}:00Z`));
  const { step, stepsTotal: total } = view.loop;
  const stepLabel = resolve(msg`Step ${{ step }} of ${{ total }}`);
  const fixed = view.moment === "fixed";
  const heading =
    question !== null ? (
      <span className="flex flex-wrap items-baseline gap-x-3 py-1">
        <h3 className="font-semibold text-sm">{status}</h3>
        {total > 1 ? <span className="text-muted-foreground">{stepLabel}</span> : null}
      </span>
    ) : (
      <span className="py-1 text-sm wrap-anywhere">
        {headedByTask(view.loop) ? plainText(view.loop.title) : stepLabel}
      </span>
    );

  return (
    <PluginCardShell label={fixed ? status : stepLabel} title={fixed ? null : heading}>
      <div className={cn("min-w-0 space-y-3 px-3 pb-3 text-sm leading-relaxed", fixed && "pt-3")}>
        {total > 1 ? <StepProgress view={view} label={stepLabel} /> : null}
        <FixLoopTrail view={view} now={now} resolve={resolve} />
        {view.moment === "asked" && view.personPicked === null ? (
          <AskedCoordinator view={view} threadRef={threadRef} now={now} resolve={resolve} />
        ) : question !== null ? (
          <NeedsYou loop={view.loop} question={question} resolve={resolve} />
        ) : view.moment === "asked" ||
          view.moment === "gate-failed" ||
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
  failedChecks,
  threadRef,
  collapsed,
}: {
  loop: DispatchFixLoop;
  failedChecks: string | null;
  threadRef: ScopedThreadRef;
  collapsed: boolean;
}) {
  const resolve = useMessages();
  const locale = useLocale();
  const inbox = useEnvironmentQuery(
    loop.state === "asked"
      ? questionInboxEnvironment.stateAtomFamily({
          environmentId: threadRef.environmentId,
          input: {},
        })
      : null,
  );
  const view = fixLoopView(loop, threadRef.threadId, inbox.isSuccess ? inbox.data : null);
  const status = momentLabel(view, failedChecks, locale, resolve);
  // Combined as the Needs you page does it, which decides what may be closed.
  const question =
    view.question === null || !inbox.isSuccess
      ? null
      : (combineQuestionInboxes([
          { environmentId: threadRef.environmentId, state: inbox.data },
        ]).questions.find(({ id }) => id === view.question?.id) ?? null);
  return (
    <>
      <span role="status" className="sr-only">
        {status}
      </span>
      {collapsed ? null : (
        <FixLoopContent
          view={view}
          question={question}
          threadRef={threadRef}
          status={status}
          resolve={resolve}
        />
      )}
    </>
  );
}
