import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ProviderDriverKind,
  type StageValue,
  type CoordinatorThreadRecord,
  type EnvironmentId,
  type ProgressMark,
} from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { isRemoteReportStale } from "@t3tools/shared/coordinator";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  CircleDashedIcon,
  MessageSquareIcon,
  ArrowUpRightIcon,
  BotIcon,
  ChevronRightIcon,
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
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  coordinatorRunMark,
  helpersText,
  resolvedDecisionChips,
  runMark,
  showFact,
  spendTone,
  STAGE_LABELS,
  stageClaimChip,
  type DecisionChip,
  type SettledFeed,
  type ShownFact,
  type StageClaimChip,
} from "./coordinatorView.logic";
import type { DeskRow } from "./coordinatorDesk.logic";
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

    usd: (amount: number) => dollars.format(amount),
  };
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

interface DeskRowProps extends Omit<RowProps, "record"> {
  readonly row: DeskRow;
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
        <CircleDashedIcon aria-hidden />
        <span className="text-muted-foreground">
          {done
            ? gt({ context: "a claimed stage the record does not show" })`Done?`
            : gt({ context: "a claimed stage the record does not show" })`Ready?`}{" "}
          {missing}
        </span>
      </TooltipTrigger>
      <TooltipPopup>{tooltip}</TooltipPopup>
    </Tooltip>
  );
}

function Blocker({ row: { thread, pullRequest }, feed, now }: DeskRowProps) {
  const gt = useGT();
  const m = useMessages();
  if (feed.kind === "lost") return null;
  if ("environmentId" in thread) {
    if (thread.waitingOn) return gt`waits on ${{ label: thread.waitingOn }}`;
  } else {
    const prs = showFact(thread.pullRequests, feed, now);
    if (prs.kind === "unknown") return <UnknownSince {...prs} />;
    // A live null means no blocker. A silent source also sends null, but cannot clear a wait.
    const wait = showFact(
      { ...thread.waitingOn, value: { blocker: thread.waitingOn.value } },
      feed,
      now,
    );
    if (wait.kind === "unknown") return <UnknownSince {...wait} />;
    const { blocker } = wait.value;
    if (blocker) {
      const ms = now.getTime() - Date.parse(blocker.since);
      const age =
        ms >= 3600000 ? gt`${{ hours: Math.floor(ms / 3600000) }}h` : formatDuration(ms, m);
      return gt`waits on ${{ label: blocker.label }} · ${{ age }}`;
    }
    if (!pullRequest && thread.health === "stale" && thread.helper == null) {
      const since = thread.lastHeardAt ?? thread.status.observedAt;
      const age = formatDuration(now.getTime() - Date.parse(since), m);
      return (
        <span className="inline-flex items-center gap-1 tabular-nums">
          <SignalZeroIcon role="img" aria-label={gt`Last heard`} className="size-3" />
          {age}
        </span>
      );
    }
  }
  if (!pullRequest) return null;
  switch (pullRequest.checks) {
    case "passing":
      return gt`Checks passed`;
    case "failing":
      return <span className="text-warning-foreground">{gt`Checks failed`}</span>;
    case "pending":
      return gt`Checks pending`;
    case "unknown":
      return gt`Checks unknown`;
  }
}

function useHelperState(record: CoordinatorThreadRecord, now: Date) {
  const gt = useGT();
  const m = useMessages();
  const running = record.helper?.running === true;
  const since = running ? record.link.createdAt : (record.lastHeardAt ?? record.link.createdAt);
  return {
    running,
    label: running
      ? gt({ context: "a coordinator helper thread that is running" })`Working`
      : gt({ context: "a coordinator helper thread that is not running" })`Idle`,
    age: formatDuration(now.getTime() - Date.parse(since), m),
  };
}

function HelperRunState({
  record,
  now,
}: {
  readonly record: CoordinatorThreadRecord;
  readonly now: Date;
}) {
  const { running, label, age } = useHelperState(record, now);
  return (
    <>
      <span data-helper-state={running ? "working" : "idle"} className="truncate">
        {label}
      </span>
      <span className="tabular-nums">{age}</span>
    </>
  );
}

function RowSummary({
  children,
  disclosure,
  ...props
}: DeskRowProps & { children: ReactNode; disclosure?: ReactNode }) {
  const {
    row: { thread, pullRequest },
    feed,
    now,
  } = props;
  const m = useMessages();
  const remote = "environmentId" in thread;
  const helperRun = !remote && thread.helper != null && feed.kind === "live";
  const stage: ShownFact<StageValue> = remote
    ? thread.stage === null || feed.kind === "lost"
      ? { kind: "unknown", since: thread.reportedAt, source: "status-tool" }
      : {
          kind: "known",
          value: { stage: thread.stage, step: null, stageSource: "status-tool" },
          observedAt: thread.reportedAt,
        }
    : showFact(thread.stage, feed, now);
  const claim = !remote && stage.kind === "known" ? stageClaimChip(thread) : null;
  const staleRemote = remote && isRemoteReportStale(thread.reportedAt, now);
  const pr = feed.kind === "live" ? pullRequest : null;
  const Icon = pr ? PullRequestGlyph.pullRequest : MessageSquareIcon;
  const title = pr?.title || thread.title;
  const number = pr?.url.includes("/merge_requests/") ? "!" : "#";
  const Tag = pr && isUrl(pr.url) ? "a" : "span";
  return (
    <div className="flex min-h-11 flex-col gap-1 px-2.5 py-1.5">
      <div
        className={cn(
          "flex min-w-0 items-center gap-2",
          pr
            ? "group-hover/row:pe-18 group-focus-within/row:pe-18"
            : "group-hover/row:pe-12 group-focus-within/row:pe-12",
        )}
      >
        <Icon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        {pr ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Tag
                  data-pull-request={pr.number}
                  {...(Tag === "a"
                    ? { href: pr.url, target: "_blank", rel: "noreferrer noopener" }
                    : {})}
                  className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground tabular-nums hover:underline"
                />
              }
            >
              <span>
                {number}
                {pr.number}
              </span>
              <span className="truncate text-sm text-foreground/85 group-data-stale/row:text-foreground/60">
                {title}
              </span>
            </TooltipTrigger>
            <TooltipPopup>{title}</TooltipPopup>
          </Tooltip>
        ) : (
          children
        )}
      </div>
      <div
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 ps-5 text-xs text-muted-foreground",
          claim && "gap-x-1",
        )}
      >
        {helperRun ? (
          <HelperRunState record={thread} now={now} />
        ) : (
          <>
            <StageTrack stage={stage} size="row" />
            {stage.kind === "unknown" ? (
              <UnknownSince {...stage} />
            ) : (
              <span data-stage-label="" className="truncate">
                {m(STAGE_LABELS[stage.value.stage])}
              </span>
            )}
          </>
        )}
        {claim ? <StageClaim claim={claim} now={now} /> : null}
        <span className="ms-auto flex min-w-0 items-center gap-1.5">
          <span data-row-value="" className="truncate empty:hidden">
            {staleRemote ? null : <Blocker {...props} />}
          </span>
          {disclosure}
        </span>
      </div>
      {remote ? (
        <span className="flex flex-wrap items-center justify-between gap-x-1.5 ps-5 text-xs text-muted-foreground">
          <span className="truncate">{thread.environmentLabel}</span>
          {staleRemote && stage.kind === "known" ? (
            <UnknownSince since={thread.reportedAt} source="status-tool" />
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

function OpenThreadButton({
  record,
  environmentId,
}: {
  readonly record: CoordinatorThreadRecord;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Open ${{ title: record.title }}`}
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, record.threadId)),
              })
            }
          />
        }
      >
        <ArrowUpRightIcon />
      </TooltipTrigger>
      <TooltipPopup>{gt`Open thread`}</TooltipPopup>
    </Tooltip>
  );
}

function HelperRow({ record, feed, now, environmentId }: RowProps) {
  const gt = useGT();
  const m = useMessages();
  const { running, label, age } = useHelperState(record, now);
  let state: ReactNode;
  if (feed.kind === "lost") {
    state = (
      <UnknownSince
        since={record.lastHeardAt ?? record.status.observedAt}
        source={record.status.source}
      />
    );
  } else if (runMark(record, feed, now) === "needs-you") {
    const wait = showFact(record.waitingOn, feed, now);
    const person = wait.kind === "known" && wait.value?.kind === "person" ? wait.value : null;
    const since = person?.since ?? record.status.observedAt;
    state = (
      <span
        data-helper-state="waiting"
        className="flex min-w-0 flex-1 items-center gap-1.5 text-warning-foreground"
      >
        <ClockIcon aria-hidden className="size-3 shrink-0" />
        <span className="truncate">{person?.label ?? gt`Needs you`}</span>
        <span className="ms-auto shrink-0 tabular-nums">
          {formatDuration(now.getTime() - Date.parse(since), m)}
        </span>
      </span>
    );
  } else {
    state = (
      <>
        <span data-helper-state={running ? "working" : "idle"} className="truncate">
          {label}
        </span>
        <span className="ms-auto shrink-0 tabular-nums">{age}</span>
      </>
    );
  }
  return (
    <div
      data-helper-row={record.threadId}
      className="group/row relative min-w-0 rounded-lg hover:bg-foreground/5"
    >
      <div className="flex min-h-11 flex-col justify-center gap-1 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-2 group-focus-within/row:pe-7 group-hover/row:pe-7">
          <MessageSquareIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
          <span className="truncate text-sm text-foreground/85">{record.title}</span>
        </div>
        <div className="flex min-w-0 items-center gap-1.5 ps-5 text-xs text-muted-foreground">
          {state}
        </div>
      </div>
      <span className="absolute end-1 top-1 z-[2] flex opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100">
        <OpenThreadButton record={record} environmentId={environmentId} />
      </span>
    </div>
  );
}

export function CoordinatorThreadRow(props: DeskRowProps) {
  const thread = props.row.thread;
  if ("environmentId" in thread) {
    return (
      <div data-thread-row={thread.threadId} className="min-w-0 rounded-lg hover:bg-foreground/5">
        <RowSummary {...props}>
          <Tooltip>
            <TooltipTrigger
              render={<span className="truncate text-sm text-foreground/85" tabIndex={0} />}
            >
              {thread.title}
            </TooltipTrigger>
            <TooltipPopup>{thread.title}</TooltipPopup>
          </Tooltip>
        </RowSummary>
      </div>
    );
  }
  return <LocalRow {...props} record={thread} />;
}

function LocalRow(props: DeskRowProps & RowProps) {
  const { record, feed, now, environmentId } = props;
  const { helpers } = props.row;
  const gt = useGT();
  const m = useMessages();
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const [helpersChoice, setHelpersChoice] = useState<{
    open: boolean;
    waiting: boolean;
  } | null>(null);
  const helpersWaiting = helpers.some((helper) => runMark(helper, feed, now) === "needs-you");
  let helpersOpen = helpersWaiting;
  if (helpersChoice !== null) {
    if (helpersChoice.waiting === helpersWaiting) {
      helpersOpen = helpersChoice.open;
    } else {
      setHelpersChoice(null);
    }
  }
  const release = useRelease(record, feed, environmentId);
  const dim = coordinatorRunMark({ record, helpers }, feed, now) === "stale";
  const readOnly = useCoordinatorReadOnly();
  const coordinatorThreadId = feed.snapshot.coordinatorThreadId;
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
  const disclosure =
    helpers.length > 0 ? (
      <CollapsibleTrigger
        render={<Button size="micro" variant="ghost-muted" className="group" />}
        data-helpers-toggle=""
      >
        {helpersWaiting && feed.kind === "live" ? (
          <ClockIcon role="img" aria-label={gt`Needs you`} className="text-warning-foreground" />
        ) : (
          <BotIcon aria-hidden />
        )}
        {helpersText(helpers.length, m)}
        <ChevronRightIcon aria-hidden className="group-data-panel-open:rotate-90" />
      </CollapsibleTrigger>
    ) : null;

  return (
    <Collapsible
      open={helpersOpen}
      onOpenChange={(open) => setHelpersChoice({ open, waiting: helpersWaiting })}
    >
      <div
        data-thread-row={record.threadId}
        data-stale={dim ? "" : undefined}
        data-expanded={expanded ? "" : undefined}
        className="group/row relative min-w-0 rounded-lg hover:bg-foreground/5 data-expanded:bg-foreground/5"
      >
        <RowSummary {...props} disclosure={disclosure}>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={expanded ? detailsId : undefined}
                  onClick={() => setExpanded(!expanded)}
                  className={cn(
                    "min-w-0 truncate text-start text-sm",
                    dim ? "text-foreground/60" : "text-foreground/85",
                  )}
                />
              }
            >
              {record.title}
            </TooltipTrigger>
            <TooltipPopup>{record.title}</TooltipPopup>
          </Tooltip>
        </RowSummary>
        <span className="absolute end-1 top-1 z-[2] hidden group-focus-within/row:flex group-hover/row:flex">
          {props.row.pullRequest && feed.kind === "live" ? (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Details for ${{ title: record.title }}`}
              aria-expanded={expanded}
              aria-controls={expanded ? detailsId : undefined}
              onClick={() => setExpanded(!expanded)}
            >
              <ChevronDownIcon className={expanded ? "rotate-180" : undefined} />
            </Button>
          ) : null}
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
          <OpenThreadButton record={record} environmentId={environmentId} />
        </span>
        <ReleaseStatus state={release.state} retry={release.run} />
        {expanded ? (
          <div id={detailsId} className="relative z-[1] px-2.5 pt-0.5 pb-2">
            <ThreadDetails record={record} feed={feed} now={now} environmentId={environmentId} />
            {record.link.createdBy === "person" ? (
              <div className="mt-2 flex">
                <ReconnectingGate lost={feed.kind === "lost"}>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={readOnly || feed.kind === "lost" || release.state.kind === "pending"}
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
      {helpers.length > 0 ? (
        <CollapsiblePanel>
          <div data-helpers-of={record.threadId} className="ms-4.25 border-s border-border ps-1">
            {helpers.map((helper) => (
              <HelperRow
                key={helper.threadId}
                record={helper}
                feed={feed}
                now={now}
                environmentId={environmentId}
              />
            ))}
          </div>
        </CollapsiblePanel>
      ) : null}
    </Collapsible>
  );
}
