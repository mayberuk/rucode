import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  faultSentence,
  fixLoopMinutes,
  fixLoopView,
  fixTryMinutes,
  type FixLoopView,
} from "@t3tools/client-runtime/state/fix-loop";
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
  type LucideIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { Fragment } from "react";

import { questionKey } from "~/components/needsYou/useQuestionInbox";
import { Button } from "~/components/ui/button";
import { useNowMinute } from "~/hooks/useNowMinute";
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { questionInboxEnvironment } from "~/state/questionInbox";
import { fixedOnTryLabel, fixMinutesLabel } from "../core/cardPresence.logic";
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
  ["try-again", msg("Try once more")],
  ["take-over", msg("Let the main agent fix it")],
]);

function pickLabel(
  key: string,
  loop: DispatchFixLoop,
  locale: string,
  resolve: MessageResolver,
): string | undefined {
  if (key !== "widen") {
    const label = PICK_LABELS.get(key);
    return label === undefined ? undefined : resolve(label);
  }
  const files = loop.asked?.widenFiles ?? [];
  if (files.length === 0) return undefined;
  const names = files.join(", ");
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
  "work-timed-out": msg("The work ran out of time."),
  "work-cut-off": msg("The work stopped before it finished."),
  "work-not-started": msg("The work could not start."),
  "work-spend-limit": msg("The work reached its spending limit."),
  "work-no-changes": msg("The work ended without changing anything."),
  "review-timed-out": msg("The review ran out of time, so nothing was checked."),
  "review-cut-off": msg("The review stopped before it finished, so nothing was checked."),
  "review-spend-limit": msg("The review reached its spending limit, so nothing was checked."),
  "review-round-limit": msg("The review has already been done as many times as allowed."),
  "review-no-answer": msg("The review gave no answer, so nothing was checked."),
  "review-failed": msg("The review did not pass, and it named no problem."),
  "test-review-timed-out": msg("The test review ran out of time, so the tests were not checked."),
  "test-review-cut-off": msg(
    "The test review stopped before it finished, so the tests were not checked.",
  ),
  "test-review-spend-limit": msg(
    "The test review reached its spending limit, so the tests were not checked.",
  ),
  "test-review-round-limit": msg("The test review has already been done as many times as allowed."),
  "test-review-no-answer": msg("The test review gave no answer, so the tests were not checked."),
  "test-review-failed": msg("The test review did not pass, and it named no problem."),
  "contract-failed": msg("What this step built for other code to use does not match the plan."),
  unknown: msg("Something went wrong in this step, and its details could not be read."),
} as const satisfies Record<Exclude<DispatchFixFaultKind, "finding">, unknown>;

const isFinding = ({ kind, text }: DispatchFixFault) => kind === "finding" && text !== "";

/** dispatch writes for agents, so only a reviewer's finding is shown in its own words. */
const faultLine = (fault: DispatchFixFault, resolve: MessageResolver): string =>
  isFinding(fault)
    ? plainText(faultSentence(fault.text))
    : resolve(
        Object.hasOwn(NO_FINDING, fault.kind ?? "")
          ? NO_FINDING[fault.kind as keyof typeof NO_FINDING]
          : NO_FINDING.unknown,
      );

/** Agents write Markdown; the card shows their words as they are. */
const plainText = (text: string) =>
  text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`\n]+)`/g, "$1");

/** The card names what is asked, so the person knows before opening it. */
function questionLine({ loop, question }: FixLoopView, resolve: MessageResolver): string {
  const keys = new Set(question?.options.map(({ key }) => key));
  const count = loop.asked?.widenFiles?.length ?? 0;
  if (keys.has("widen") && count > 0)
    return resolve(
      msg`${plural(
        { count },
        {
          one: "Waiting for your answer: may the fixer change another file the fix needs?",
          other: part`Waiting for your answer: may the fixer change ${{ count }} more files the fix needs?`,
        },
      )}`,
    );
  if (keys.has("try-again") && keys.has("take-over") && !keys.has("widen"))
    return resolve(
      msg("Waiting for your answer: should the fixer try again, or the main agent take over?"),
    );
  return resolve(msg("Waiting for your answer: what should happen next?"));
}

interface NowLine {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly elapsed: string | null;
}

const liveTries = ({ moment, loop }: FixLoopView) =>
  moment === "working"
    ? loop.faults.flatMap(({ task, tries }) =>
        tries
          .slice(-1)
          .filter(({ endedAt }) => endedAt === null)
          .map(({ state, number }) => ({ task, state, number })),
      )
    : [];

/** What is happening now, or null where a try's own row says it or nothing is left to do. */
function nowLine(
  view: FixLoopView,
  failedChecks: string | null,
  now: number,
  locale: string,
  resolve: MessageResolver,
): NowLine | null {
  const { loop, personPicked } = view;
  const line = (icon: LucideIcon, label: string, elapsed: string | null = null) => ({
    icon,
    label,
    elapsed,
  });
  switch (view.moment) {
    case "fixed":
      return null;
    case "working":
      return liveTries(view).length > 0
        ? null
        : line(WrenchIcon, resolve(msg("The fixer is working on it")));
    case "needs-you":
      return line(MessageSquareIcon, questionLine(view, resolve));
    case "taken-over":
      return line(WrenchIcon, resolve(msg("The main agent is fixing it")));
    case "stopped":
      return line(
        CircleStopIcon,
        resolve(msg("The fix stopped. The main agent has to start it again.")),
      );
    case "gate-failed": {
      const checks = failedChecks === null ? "" : failedCheckSummary(failedChecks, locale, resolve);
      return line(
        XIcon,
        checks === ""
          ? resolve(msg("Fixed, but the checks failed. The main agent needs to look into it."))
          : resolve(msg`Fixed, but ${{ checks }} failed. The main agent needs to look into it.`),
      );
    }
    case "asked": {
      const choice = personPicked ?? loop.asked?.answer?.choice;
      if (choice === "try-again" || choice === "widen")
        return line(WrenchIcon, resolve(msg("The fixer tries again next")));
      if (choice === "take-over")
        return line(WrenchIcon, resolve(msg("The main agent fixes it next")));
      if (choice !== undefined)
        return line(WrenchIcon, resolve(msg("The main agent carries on next")));
      // No question was raised, so nobody else has been asked.
      if (loop.asked?.decision == null)
        return line(
          CircleStopIcon,
          resolve(msg("The fix is stuck. The main agent has to decide what to do next.")),
        );
      const startedAt = loop.asked?.at ?? loop.startedAt;
      return line(
        MessageSquareIcon,
        view.withAgent
          ? resolve(msg("Another agent is deciding what to do next"))
          : resolve(msg("The fix is waiting for a decision")),
        fixMinutesLabel(fixLoopMinutes({ ...loop, startedAt, endedAt: null }, now), resolve),
      );
    }
  }
}

function statusLabel(view: FixLoopView, line: NowLine | null, resolve: MessageResolver): string {
  if (view.moment === "fixed") return fixedOnTryLabel(view.triesUsed, resolve);
  if (line !== null) return line.label;
  const labels = liveTries(view).map(({ task, state, number }) => {
    const label = resolve(TRY_PRESENTATION[state].label(number));
    return view.loop.faults.length > 1 && task ? resolve(msg`${{ task }} · ${{ label }}`) : label;
  });
  return [...new Set(labels)].join(" · ");
}

function Now({ icon: Icon, label, elapsed }: NowLine) {
  return (
    <div className="flex min-w-0 items-start gap-2.5">
      <span
        data-live
        className="grid size-6 shrink-0 place-items-center rounded-full bg-info/12 text-info-foreground"
      >
        <Icon aria-hidden className="size-3.5" />
      </span>
      <span className="min-w-0 pt-0.5 text-muted-foreground wrap-anywhere">
        {elapsed === null ? (
          <strong className="fix-loop-live-label font-semibold">{label}</strong>
        ) : (
          <T>
            <strong className="fix-loop-live-label font-semibold">
              <Var>{label}</Var>
            </strong>
            {" · "}
            <Var>{elapsed}</Var>
          </T>
        )}
      </span>
    </div>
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
  const live = moment === "working" && endedAt === null;
  const presentation = TRY_PRESENTATION[state];
  const Icon = stopped ? CircleStopIcon : presentation.icon;
  const label = resolve(
    stopped
      ? msg`Try ${{ number }}, stopped`
      : ((state === "failed" ? failedLabel : null) ?? presentation.label)(number),
  );
  const minutes = fixTryMinutes(attempt, now);
  const elapsed =
    minutes === 0 && endedAt === null
      ? resolve(msg("just started"))
      : fixMinutesLabel(minutes, resolve);
  return (
    <li
      className={cn("relative min-w-0", hasNextTry && "after:top-6", hasNextTry && TRY_CONNECTOR)}
    >
      {live ? (
        <Now icon={Icon} label={label} elapsed={elapsed} />
      ) : (
        <div className="flex min-w-0 items-start gap-2.5">
          <span
            className={cn(
              "grid size-6 shrink-0 place-items-center rounded-full bg-foreground/7 text-muted-foreground",
              state === "fixed" && moment !== "gate-failed" && "text-success-foreground",
            )}
          >
            <Icon aria-hidden className="size-3.5" />
          </span>
          <span className="min-w-0 pt-0.5 text-muted-foreground wrap-anywhere">
            {stopped ? label : resolve(msg`${{ label }} · ${{ elapsed }}`)}
          </span>
        </div>
      )}
    </li>
  );
}

const Heading = ({ children }: { children: string }) => (
  <h3 className="min-w-0 font-semibold text-foreground text-sm wrap-anywhere">
    {plainText(children)}
  </h3>
);

function FixLoopContent({
  view,
  line,
  threadRef,
  now,
  resolve,
}: {
  view: FixLoopView;
  line: NowLine | null;
  threadRef: ScopedThreadRef;
  now: number;
  resolve: MessageResolver;
}) {
  const locale = useLocale();
  const { loop, moment, personPicked, question } = view;
  const { step, stepsTotal: total } = loop;
  const isLive = (fault: DispatchFixFault) =>
    moment === "working" && fault.tries.at(-1)?.endedAt === null;
  // What is happening now comes last on the card.
  const faults = [...loop.faults.filter((fault) => !isLive(fault)), ...loop.faults.filter(isLive)];
  const work = faults[0]?.task || loop.title || resolve(msg("Automatic fix"));

  const choice = personPicked === null ? undefined : pickLabel(personPicked, loop, locale, resolve);
  const picked =
    personPicked === null
      ? null
      : choice === undefined
        ? resolve(msg("You answered"))
        : resolve(msg`You chose: ${{ label: choice }}`);
  const answerTime = Date.parse(loop.asked?.answer?.at ?? "");
  const afterAnswer = (entry: DispatchFixTry) => Date.parse(entry.startedAt) >= answerTime;
  const nextTry =
    picked === null ? undefined : faults.flatMap(({ tries }) => tries).find(afterAnswer);
  const lastUnchecked = loop.asked?.reason === "no-start" && faults.length === 1;

  return (
    <PluginCardShell
      label={plainText(work)}
      title={
        // The line that a fixed step folds to already names it.
        moment === "fixed" ? null : (
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 pt-1">
            <Heading>{work}</Heading>
            {total > 1 ? (
              <span className="font-normal text-muted-foreground text-sm">
                {resolve(msg`Step ${{ step }} of ${{ total }}`)}
              </span>
            ) : null}
          </span>
        )
      }
    >
      <div
        className={cn(
          "min-w-0 space-y-3 px-3 pb-3 text-sm leading-relaxed",
          moment === "fixed" && "pt-3",
        )}
      >
        {faults.length === 0 && loop.asked !== null ? (
          <p className="wrap-anywhere">
            {resolve(
              loop.asked.reason === "no-start"
                ? msg("The review’s results could not be read, so the fix could not start.")
                : msg("The fix could not start."),
            )}
          </p>
        ) : null}
        {faults.map((fault, index) => (
          <div key={fault.taskId} className={cn("min-w-0 space-y-2", index > 0 && "pt-2")}>
            {fault.task && (index > 0 || (moment === "fixed" && faults.length > 1)) ? (
              <Heading>{fault.task}</Heading>
            ) : null}
            <p className="wrap-anywhere">{faultLine(fault, resolve)}</p>
            {fault.tries.length > 0 ? (
              <ol aria-label={fault.task || undefined} className="space-y-2">
                {fault.tries.map((attempt, tryIndex) => (
                  <Fragment key={attempt.number}>
                    {attempt === nextTry ? (
                      <li
                        className={cn(
                          "relative ps-8.5 text-muted-foreground wrap-anywhere",
                          tryIndex > 0 && "after:top-0",
                          tryIndex > 0 && TRY_CONNECTOR,
                        )}
                      >
                        {picked}
                      </li>
                    ) : null}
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
                      moment={moment}
                      now={now}
                      resolve={resolve}
                    />
                  </Fragment>
                ))}
              </ol>
            ) : null}
          </div>
        ))}
        {picked !== null && nextTry === undefined ? (
          <p className="ps-8.5 text-muted-foreground wrap-anywhere">{picked}</p>
        ) : null}
        {line === null ? null : <Now {...line} />}
        {question === null ? null : (
          <Button
            variant="secondary"
            size="sm-touch"
            // In light themes the card has the button's own colour, so the button takes the page's.
            className="ms-8.5 not-dark:bg-background not-dark:hover:bg-background/80"
            render={
              <Link
                to="/needs-you"
                search={{
                  question: questionKey({ ...question, environmentId: threadRef.environmentId }),
                }}
              />
            }
          >
            {resolve(msg({ context: "verb, opens the question" })`Answer`)}
          </Button>
        )}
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
  const now = toServerClock(threadRef.environmentId, Date.parse(`${useNowMinute()}:00Z`));
  const line = nowLine(view, failedChecks, now, locale, resolve);
  return (
    <>
      <span role="status" className="sr-only">
        {statusLabel(view, line, resolve)}
      </span>
      {collapsed ? null : (
        <FixLoopContent view={view} line={line} threadRef={threadRef} now={now} resolve={resolve} />
      )}
    </>
  );
}
