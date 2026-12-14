import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ProviderDriverKind,
  type CoordinatorPullRequest,
  type CoordinatorThreadRecord,
  type EnvironmentId,
  type ProgressMark,
} from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  BotIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleXIcon,
  ClockIcon,
  MessageCircleQuestionIcon,
  OrbitIcon,
  SignalZeroIcon,
  UserIcon,
} from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { releaseThread } from "~/rpc/coordinator";
import { useProject } from "~/state/entities";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { providerClients } from "../settings/providerDriverMeta";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  resolvedDecisionChips,
  runMark,
  showFact,
  SOURCE_LABELS,
  spendTone,
  STAGE_LABELS,
  stageClaimChip,
  threadRowValue,
  type DecisionChip,
  type SettledFeed,
  type ShownFact,
  type StageClaimChip,
} from "./coordinatorView.logic";
import { isUrl } from "./CoordinatorCallCard";
import { ReconnectingGate } from "./CoordinatorRulesTab";
import { useCoordinatorReadOnly } from "./coordinatorReadOnly";
import { StageTrack } from "./StageTrack";
import { UnknownSince } from "./UnknownSince";

/** A release is one store write; this long without a reply means the request or its answer was lost. */
export const RELEASE_UNCONFIRMED_AFTER_MS = 10_000;
const PIPS_MAX = 8;
const DECISIONS_SHOWN = 3;

type ReleaseState =
  | { readonly kind: "idle" }
  | { readonly kind: "pending" }
  | { readonly kind: "failed"; readonly detail: string }
  | { readonly kind: "unconfirmed"; readonly seenSnapshotAt: string | null };

interface RowProps {
  readonly record: CoordinatorThreadRecord;
  readonly feed: SettledFeed;
  readonly now: Date;
  readonly environmentId: EnvironmentId;
}

function useFormatters(now: Date) {
  const m = useMessages();
  const locale = useLocale();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const dollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  });
  return {
    time: (iso: string) =>
      formatDayAwareTimestamp(iso, timestampFormat, now.getTime(), undefined, m),
    elapsed: (iso: string) => formatDuration(now.getTime() - Date.parse(iso), m),
    usd: (amount: number) => dollars.format(amount),
  };
}

function useRightValue(
  record: CoordinatorThreadRecord,
  feed: SettledFeed,
  now: Date,
): { readonly content: ReactNode; readonly warning: boolean; readonly tooltip: string } | null {
  const gt = useGT();
  const m = useMessages();
  const format = useFormatters(now);
  const value = threadRowValue(record, feed, now);
  switch (value.kind) {
    case "spend": {
      const percent = Math.round((value.usd / value.ceilingUsd) * 100);
      const ceiling = format.usd(value.ceilingUsd);
      return {
        content: `${format.usd(value.usd)} / ${ceiling}`,
        warning: true,
        tooltip: gt`Spend ${{ percent }}% of the ${{ ceiling }} ceiling`,
      };
    }
    case "waiting-on-you":
      return {
        content: (
          <>
            <ClockIcon aria-hidden className="size-3 shrink-0" />
            {format.elapsed(value.since)}
          </>
        ),
        warning: true,
        tooltip: gt`Waiting on you since ${{ time: format.time(value.since) }}`,
      };
    case "no-word":
      return {
        content: (
          <>
            <SignalZeroIcon aria-hidden className="size-3 shrink-0" />
            {format.elapsed(value.since)}
          </>
        ),
        warning: true,
        tooltip: gt`Last heard ${{ time: format.time(value.since) }} · ${{
          source: m(SOURCE_LABELS[record.status.source]),
        }} not answering`,
      };
    case "until": {
      const content = gt`until ${{ time: format.time(value.at) }}`;
      return { content, warning: false, tooltip: record.hold?.reason ?? content };
    }
    case "due": {
      const time = format.time(value.at);
      const next = showFact(record.nextExpected, feed, now);
      const label = next.kind === "known" ? (next.value?.label ?? null) : null;
      const content = value.estimate
        ? gt({ context: "an estimated time, about 14:45" })`~${{ time }}`
        : gt({ context: "a deadline, by 14:20" })`by ${{ time }}`;
      return { content, warning: false, tooltip: label === null ? content : label };
    }
    case "checks-green":
      return {
        content: gt`checks green`,
        warning: false,
        tooltip: gt`Pull request #${{ number: value.pullRequest }} has every check passing`,
      };
    case "none":
      return null;
  }
}

function StageClaim({ claim, now }: { readonly claim: StageClaimChip; readonly now: Date }) {
  const gt = useGT();
  const format = useFormatters(now);
  const time = format.time(claim.at);
  const done = claim.stage === "done";
  const missing =
    claim.missing === "done-needs-evidence"
      ? gt({ context: "a claimed done stage lacks a merge" })`no merge`
      : gt({ context: "a claimed ready stage lacks a passed gate" })`no pass`;
  let tooltip: string;
  if (claim.by === "status-tool") {
    tooltip = done
      ? gt`Reported done at ${{ time }} by the thread's status; no merged part or pull request yet`
      : gt`Reported ready to merge at ${{ time }} by the thread's status; no passed gate or checks yet`;
  } else {
    tooltip = done
      ? gt`Reported done at ${{ time }} by the coordinator; no merged part or pull request yet`
      : gt`Reported ready to merge at ${{ time }} by the coordinator; no passed gate or checks yet`;
  }
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={<Badge variant="outline" size="sm" tabIndex={0} data-stage-claim={claim.stage} />}
      >
        <span className="inline-flex items-center gap-1 text-muted-foreground">
          <CircleDashedIcon aria-hidden />
          <span>
            {done
              ? gt({ context: "a claimed stage the record does not show" })`Done?`
              : gt({ context: "a claimed stage the record does not show" })`Ready?`}
          </span>{" "}
          <span>{missing}</span>
        </span>
      </TooltipTrigger>
      <TooltipPopup>{tooltip}</TooltipPopup>
    </Tooltip>
  );
}

const PULL_REQUEST_ICON = {
  open: PullRequestGlyph.pullRequest,
  merged: PullRequestGlyph.merged,
  closed: PullRequestGlyph.closed,
} as const;

function ChecksIcon({ checks }: { readonly checks: CoordinatorPullRequest["checks"] }) {
  const gt = useGT();
  switch (checks) {
    case "passing":
      return <CircleCheckIcon role="img" aria-label={gt`Checks passing`} className="size-3.5" />;
    case "failing":
      return (
        <CircleXIcon
          role="img"
          aria-label={gt`Checks failing`}
          className="size-3.5 text-error-foreground"
        />
      );
    case "pending":
      return <CircleDotIcon role="img" aria-label={gt`Checks running`} className="size-3.5" />;
    case "unknown":
      return (
        <CircleDashedIcon
          role="img"
          aria-label={gt`Checks unknown`}
          className="size-3.5 text-icon-muted"
        />
      );
  }
}

function PullRequestChip({ pullRequest }: { readonly pullRequest: CoordinatorPullRequest }) {
  const Icon = PULL_REQUEST_ICON[pullRequest.state];
  const open = pullRequest.state === "open";
  const Chip = isUrl(pullRequest.url) ? "a" : "span";
  return (
    <Chip
      {...(Chip === "a" ? { href: pullRequest.url, target: "_blank", rel: "noreferrer" } : {})}
      data-pull-request={pullRequest.number}
      data-state={pullRequest.state}
      className={cn(
        "flex h-7 min-w-0 items-center gap-2 rounded-lg border border-border bg-foreground/5 px-2 text-xs outline-none",
        Chip === "a" &&
          "hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        open ? "text-foreground/80" : "text-muted-foreground",
      )}
    >
      <Icon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
      <span className="shrink-0 text-muted-foreground tabular-nums">#{pullRequest.number}</span>
      <span className="min-w-0 flex-1 truncate">{pullRequest.title}</span>
      {open ? <ChecksIcon checks={pullRequest.checks} /> : null}
    </Chip>
  );
}

function ProgressMarks({ mark }: { readonly mark: ProgressMark }) {
  const gt = useGT();
  const { done, total } = mark;
  const label = {
    phases: gt`${{ done }} of ${{ total }} phases`,
    waves: gt`${{ done }} of ${{ total }} waves`,
    "review-rounds": gt`${{ done }} of ${{ total }} review rounds`,
    fixes: gt`${{ done }} of ${{ total }} fixes`,
    workers: gt`${{ done }} of ${{ total }} workers`,
  }[mark.kind];
  const pips = total <= PIPS_MAX;
  return (
    <span className="inline-flex items-center gap-1.5" data-progress={mark.kind}>
      <span aria-hidden className={cn("inline-flex items-center", pips ? "gap-0.75" : "gap-px")}>
        {Array.from({ length: total }, (_, index) => (
          <span
            key={index}
            data-pip={pips ? (index < done ? "on" : "off") : undefined}
            data-cell={pips ? undefined : index < done ? "on" : "off"}
            className={cn(
              pips ? "size-1.5 rounded-full" : "h-2.5 w-0.5 rounded-xs",
              index < done ? "bg-foreground/70" : "bg-muted-foreground/25",
            )}
          />
        ))}
      </span>
      <span>{label}</span>
    </span>
  );
}

function Helpers({ claude, codex }: { readonly claude: number; readonly codex: number }) {
  const gt = useGT();
  const monograms = [
    ...Array.from({ length: codex }, () => "X"),
    ...Array.from({ length: claude }, () => "C"),
  ];
  const parts = [
    codex > 0 ? gt`${{ count: codex }} Codex` : null,
    claude > 0 ? gt`${{ count: claude }} Claude` : null,
  ].filter((entry) => entry !== null);
  if (parts.length === 0) return <span className="text-muted-foreground">{gt`None`}</span>;
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden className="inline-flex gap-0.5">
        {monograms.map((letter, index) => (
          <span
            // oxlint-disable-next-line react/no-array-index-key -- identical monograms in a fixed order
            key={index}
            data-monogram={letter}
            className="grid size-4 place-items-center rounded-full bg-foreground/8 text-3xs font-semibold text-foreground/80"
          >
            {letter}
          </span>
        ))}
      </span>
      <span>{parts.join(", ")}</span>
    </span>
  );
}

const CHOOSER_ICON = {
  coordinator: OrbitIcon,
  person: UserIcon,
  agent: BotIcon,
  default: ClockIcon,
} as const;

function DecisionChips({
  chips,
  now,
}: {
  readonly chips: ReadonlyArray<DecisionChip>;
  readonly now: Date;
}) {
  const gt = useGT();
  const format = useFormatters(now);
  const newest = [...chips].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const shown = newest.slice(0, DECISIONS_SHOWN);
  const hidden = newest.length - shown.length;
  const chooserName = {
    coordinator: gt({ context: "who chose a decision" })`the coordinator`,
    person: gt({ context: "who chose a decision" })`you`,
    agent: gt({ context: "who chose a decision" })`an agent`,
    default: gt({ context: "who chose a decision" })`its default`,
  };
  const describe = (chip: DecisionChip) => {
    const time = format.time(chip.at);
    const chooser = chooserName[chip.chooser];
    switch (chip.state) {
      case "answered":
        return gt`Answered by ${{ chooser }} at ${{ time }}`;
      case "defaulted":
        return gt`Defaulted at ${{ time }}`;
      case "superseded":
        return gt`Superseded at ${{ time }}, last chosen by ${{ chooser }}`;
    }
  };
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-1">
      {shown.map((chip) => {
        const Icon = CHOOSER_ICON[chip.chooser];
        return (
          <Tooltip key={chip.id}>
            <TooltipTrigger
              delay={200}
              render={
                <Badge
                  variant="outline"
                  size="sm"
                  tabIndex={0}
                  data-decision={chip.id}
                  data-chooser={chip.chooser}
                />
              }
            >
              <Icon role="img" aria-label={chooserName[chip.chooser]} />
              <span>{chip.kind}</span>
            </TooltipTrigger>
            <TooltipPopup>{describe(chip)}</TooltipPopup>
          </Tooltip>
        );
      })}
      {hidden > 0 ? <span className="text-muted-foreground tabular-nums">+{hidden}</span> : null}
    </span>
  );
}

function Detail({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="col-span-2 grid grid-cols-subgrid border-t border-foreground/6 py-1 first:border-t-0">
      <dt className="whitespace-nowrap text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0 text-end text-foreground/80 tabular-nums">{children}</dd>
    </div>
  );
}

function FactValue<A>({
  shown,
  children,
}: {
  readonly shown: ShownFact<A>;
  readonly children: (value: A) => ReactNode;
}) {
  return shown.kind === "unknown" ? (
    <UnknownSince since={shown.since} source={shown.source} />
  ) : (
    children(shown.value)
  );
}

function ThreadDetails({ record, feed, now, environmentId }: RowProps) {
  const gt = useGT();
  const format = useFormatters(now);
  const project = useProject(scopeProjectRef(environmentId, record.projectId));
  const waitingOn = showFact(record.waitingOn, feed, now);
  const provider = showFact(record.provider, feed, now);
  const spend = showFact(record.spend, feed, now);
  const progress = showFact(record.progress, feed, now);
  const helpers = showFact(record.helpers, feed, now);
  const run = showFact(record.run, feed, now);
  const status = showFact(record.status, feed, now);
  const nextExpected = showFact(record.nextExpected, feed, now);
  const decisions = resolvedDecisionChips(run, feed.snapshot.coordinatorThreadId);

  return (
    <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 text-xs">
      {project === null ? null : <Detail label={gt`Project`}>{project.title}</Detail>}
      {waitingOn.kind === "known" && waitingOn.value?.kind === "person" ? (
        <Detail label={gt`Why yours`}>{waitingOn.value.label}</Detail>
      ) : null}
      <Detail label={gt({ context: "the agent driving a thread" })`Driver`}>
        <FactValue shown={provider}>
          {(value) => {
            const kind = ProviderDriverKind.make(value.providerKind);
            const name = providerClients.get(kind)?.label ?? value.providerKind;
            return (
              <span className="inline-flex items-center gap-1.5">
                <ProviderInstanceIcon driverKind={kind} displayName={name} size="compact" />
                <span className="truncate">{value.model ?? name}</span>
              </span>
            );
          }}
        </FactValue>
      </Detail>
      <Detail label={gt`Spend`}>
        <FactValue shown={spend}>
          {(value) => {
            const used = format.usd(value.usd);
            if (value.ceilingUsd === null) return used;
            const warning = spendTone(value) === "warning";
            const fill = value.ceilingUsd > 0 ? Math.min(1, value.usd / value.ceilingUsd) : 1;
            return (
              <Tooltip>
                <TooltipTrigger
                  delay={200}
                  render={
                    <span
                      tabIndex={0}
                      data-spend=""
                      className="inline-flex items-center justify-end gap-1.5"
                    />
                  }
                >
                  <span
                    aria-hidden
                    className="relative h-1 w-11 shrink-0 overflow-hidden rounded-full bg-muted-foreground/25"
                  >
                    <span
                      className={cn(
                        "absolute inset-y-0 start-0 rounded-full",
                        warning ? "bg-warning" : "bg-foreground/70",
                      )}
                      style={{ width: `${Math.round(fill * 100)}%` }}
                    />
                  </span>
                  <span className={cn(warning && "text-warning-foreground")}>
                    {gt`${{ used }} of ${{ ceiling: format.usd(value.ceilingUsd) }}`}
                  </span>
                </TooltipTrigger>
                <TooltipPopup>
                  {gt`Driver ${{ driver: format.usd(value.driverUsd) }} · helpers ${{
                    helpers: format.usd(value.helpersUsd),
                  }}`}
                </TooltipPopup>
              </Tooltip>
            );
          }}
        </FactValue>
      </Detail>
      {progress.kind === "known" && progress.value.length === 0 ? null : (
        <Detail label={gt`Progress`}>
          <FactValue shown={progress}>
            {(marks) => (
              <span className="inline-flex flex-col items-end gap-1">
                {marks.map((mark) => (
                  <ProgressMarks key={mark.kind} mark={mark} />
                ))}
              </span>
            )}
          </FactValue>
        </Detail>
      )}
      <Detail label={gt`Helpers`}>
        <FactValue shown={helpers}>
          {(value) => <Helpers claude={value.claude} codex={value.codex} />}
        </FactValue>
      </Detail>
      {/* readFact reads a null value as unknown; for these nullable facts null means nothing is pending. */}
      {record.run.value === null || (run.kind === "known" && decisions.length === 0) ? null : (
        <Detail label={gt`Decisions`}>
          <FactValue shown={run}>{() => <DecisionChips chips={decisions} now={now} />}</FactValue>
        </Detail>
      )}
      {status.kind === "known" && status.value.update === null ? null : (
        <Detail label={gt`Status`}>
          <FactValue shown={status}>
            {(value) => <span className="text-pretty">{value.update}</span>}
          </FactValue>
        </Detail>
      )}
      {record.lastHeardAt === null ? null : (
        <Detail label={gt`Last heard`}>{format.time(record.lastHeardAt)}</Detail>
      )}
      {record.nextExpected.value === null ? null : (
        <Detail label={gt`Next expected`}>
          <FactValue shown={nextExpected}>
            {(value) => {
              if (value === null) return null;
              const time = format.time(value.dueAt);
              const when =
                value.basis === "coordinator"
                  ? gt({ context: "an estimated time, about 14:45" })`~${{ time }}`
                  : gt({ context: "a deadline, by 14:20" })`by ${{ time }}`;
              return `${value.label} · ${when}`;
            }}
          </FactValue>
        </Detail>
      )}
    </dl>
  );
}

function useRelease(
  record: CoordinatorThreadRecord,
  feed: SettledFeed,
  environmentId: EnvironmentId,
) {
  const release = useAtomCommand(releaseThread, { reportFailure: false });
  const [state, setState] = useState<ReleaseState>({ kind: "idle" });
  const attempt = useRef(0);
  const snapshotAt = feed.snapshot.generatedAt;

  // A reply that never came is settled by the first snapshot after the wait ran out.
  if (state.kind === "unconfirmed" && state.seenSnapshotAt === null) {
    setState({ kind: "unconfirmed", seenSnapshotAt: snapshotAt });
  } else if (state.kind === "unconfirmed" && state.seenSnapshotAt !== snapshotAt) {
    setState({ kind: "idle" });
  }

  const run = () => {
    attempt.current += 1;
    const current = attempt.current;
    setState({ kind: "pending" });
    const timer = setTimeout(() => {
      if (attempt.current === current) setState({ kind: "unconfirmed", seenSnapshotAt: null });
    }, RELEASE_UNCONFIRMED_AFTER_MS);
    void release({ environmentId, input: { threadId: record.threadId } }).then((result) => {
      clearTimeout(timer);
      if (attempt.current !== current) return;
      setState(
        result._tag === "Success"
          ? { kind: "idle" }
          : { kind: "failed", detail: formatEnvironmentQueryError(result.cause) },
      );
    });
  };

  return { state, run } as const;
}

function ReleaseStatus({
  state,
  retry,
}: {
  readonly state: ReleaseState;
  readonly retry: () => void;
}) {
  const gt = useGT();
  if (state.kind === "failed") {
    return (
      <p
        role="alert"
        data-release-status="failed"
        className="px-2.5 pb-1.5 text-xs text-error-foreground"
      >
        {gt`Couldn't stop coordinating: ${{ detail: state.detail }}`}
      </p>
    );
  }
  if (state.kind === "unconfirmed") {
    return (
      <div
        data-release-status="unconfirmed"
        className="flex items-center gap-2 px-2.5 pb-1.5 text-xs text-warning-foreground"
      >
        <span>{gt({ context: "a request whose result never arrived" })`Not confirmed`}</span>
        <Button size="micro" variant="outline" onClick={retry}>
          {gt`Retry`}
        </Button>
      </div>
    );
  }
  return null;
}

/** One overseen thread: its title, one value, and its stage, with the rest behind expand. */
export function CoordinatorThreadRow({ record, feed, now, environmentId }: RowProps) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const right = useRightValue(record, feed, now);
  const release = useRelease(record, feed, environmentId);
  const readOnly = useCoordinatorReadOnly();
  const stage = showFact(record.stage, feed, now);
  const dim = runMark(record, feed, now) === "stale";
  const claim = stage.kind === "known" ? stageClaimChip(record) : null;
  const pullRequests = showFact(record.pullRequests, feed, now);
  const coordinatorThreadId = feed.snapshot.coordinatorThreadId;
  const overlay = stage.kind === "known" ? stage.value.stage : null;
  const warnsStage = overlay === "blocked" || overlay === "fixing";

  const askAboutThis = () => {
    if (coordinatorThreadId === null) return;
    useComposerDraftStore
      .getState()
      .addThreadContexts(
        scopeThreadRef(environmentId, coordinatorThreadId),
        [threadContextRecord(scopeThreadRef(environmentId, record.threadId), record.title)],
        { insertAtCaret: false },
      );
  };
  const openThread = () => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, record.threadId)),
    });
  };

  const titleButtonProps = {
    type: "button",
    "aria-expanded": expanded,
    "aria-controls": expanded ? detailsId : undefined,
    onClick: () => setExpanded((open) => !open),
    className: cn(
      "min-w-0 text-start text-sm leading-5 font-medium text-pretty outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring",
      dim ? "text-foreground/60" : "text-foreground/80",
    ),
  } as const;

  return (
    <div
      data-thread-row={record.threadId}
      data-stale={dim ? "" : undefined}
      data-expanded={expanded ? "" : undefined}
      className="group/row relative rounded-lg hover:bg-black/[0.035] data-expanded:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-expanded:bg-white/[0.08]"
    >
      <div className="relative grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-2.5 py-1.5">
        {right === null ? (
          <button {...titleButtonProps}>{record.title}</button>
        ) : (
          <Tooltip>
            <TooltipTrigger delay={400} render={<button {...titleButtonProps} />}>
              {record.title}
            </TooltipTrigger>
            <TooltipPopup side="left" sideOffset={16}>
              {right.tooltip}
            </TooltipPopup>
          </Tooltip>
        )}
        <span
          data-row-value=""
          className={cn(
            "inline-flex items-center justify-end gap-1 self-start text-xs leading-5 whitespace-nowrap tabular-nums group-focus-within/row:invisible group-hover/row:invisible",
            right?.warning ? "text-warning-foreground" : "text-muted-foreground",
          )}
        >
          {right?.content}
        </span>
        <span className="relative z-[1] col-span-2 flex min-w-0 items-center gap-2 justify-self-start">
          <StageTrack stage={stage} size="row" />
          {stage.kind === "unknown" ? (
            <UnknownSince since={stage.since} source={stage.source} />
          ) : (
            <span
              aria-hidden
              data-stage-label=""
              className={cn(
                "truncate text-xs",
                warnsStage ? "text-warning-foreground" : "text-muted-foreground",
              )}
            >
              {m(STAGE_LABELS[stage.value.stage])}
            </span>
          )}
          {claim === null ? null : <StageClaim claim={claim} now={now} />}
        </span>
      </div>
      <span className="absolute end-1 top-1 z-[2] hidden group-focus-within/row:flex group-hover/row:flex">
        {coordinatorThreadId === null ? null : (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Ask about ${{ title: record.title }}`}
                  onClick={askAboutThis}
                />
              }
            >
              <MessageCircleQuestionIcon />
            </TooltipTrigger>
            <TooltipPopup>{gt`Ask about this`}</TooltipPopup>
          </Tooltip>
        )}
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Open ${{ title: record.title }}`}
                onClick={openThread}
              />
            }
          >
            <ArrowUpRightIcon />
          </TooltipTrigger>
          <TooltipPopup>{gt`Open thread`}</TooltipPopup>
        </Tooltip>
      </span>
      {pullRequests.kind === "unknown" ? (
        <div className="px-2.5 pb-1.5" data-pull-requests="unknown">
          <UnknownSince since={pullRequests.since} source={pullRequests.source} />
        </div>
      ) : pullRequests.value.length > 0 ? (
        <div className="relative z-[1] flex flex-col gap-1 px-2.5 pb-1.5">
          {pullRequests.value.map((pullRequest) => (
            <PullRequestChip key={pullRequest.url} pullRequest={pullRequest} />
          ))}
        </div>
      ) : null}
      <ReleaseStatus state={release.state} retry={release.run} />
      {expanded ? (
        <div id={detailsId} className="relative z-[1] px-2.5 pt-0.5 pb-2">
          <ThreadDetails record={record} feed={feed} now={now} environmentId={environmentId} />
          {record.link.createdBy === "person" ? (
            <div className="mt-2 flex">
              <ReconnectingGate lost={false}>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={readOnly || release.state.kind === "pending"}
                  onClick={release.run}
                >
                  {gt`Stop coordinating`}
                </Button>
              </ReconnectingGate>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
