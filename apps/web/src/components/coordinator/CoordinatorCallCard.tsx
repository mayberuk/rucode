import {
  isAtomCommandOutcomeUnknown,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  type CallDecision,
  type CoordinatorCall,
  type CoordinatorCallId,
  type EvidenceSource,
} from "@t3tools/contracts/coordinator";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  ArrowUpIcon,
  BookOpenIcon,
  BrainIcon,
  CheckIcon,
  CircleCheckIcon,
  CompassIcon,
  GaugeIcon,
  GitBranchIcon,
  HashIcon,
  LightbulbIcon,
  LockIcon,
  ChevronRightIcon,
  TicketIcon,
  TriangleAlertIcon,
  Undo2Icon,
  type LucideIcon,
} from "lucide-react";
import { useState, type KeyboardEvent, type ReactNode } from "react";

import { askCoordinatorWhy, decideCoordinatorCall } from "../../rpc/coordinator";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useCoordinatorReadOnly } from "./coordinatorReadOnly";
import { EVIDENCE_KIND_LABELS } from "./coordinatorView.logic";

const ASK_WHY_MAX_LENGTH = 500;

const isCoordinatorError = Schema.is(CoordinatorError);

const EVIDENCE_ICONS: Record<EvidenceSource["kind"], LucideIcon> = {
  repo: GitBranchIcon,
  "design-decision": CompassIcon,
  memory: BrainIcon,
  slack: HashIcon,
  confluence: BookOpenIcon,
  jira: TicketIcon,
  "common-sense": LightbulbIcon,
  event: ActivityIcon,
  measurement: GaugeIcon,
};

export type Outcome =
  | { readonly kind: "decided"; readonly call: CoordinatorCall }
  | {
      readonly kind: "unconfirmed";
      readonly decision: CallDecision;
      readonly snapshotAt: string;
    }
  | { readonly kind: "refused"; readonly detail: string | null };

function failureDetail(cause: Cause.Cause<unknown>): string | null {
  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason) && isCoordinatorError(reason.error)) {
      return reason.error.detail;
    }
  }
  return null;
}

function settle(
  result: AtomCommandResult<unknown, unknown>,
  decision: CallDecision,
  snapshotAt: string,
): Outcome | null {
  if (result._tag === "Success") return null;
  if (isAtomCommandOutcomeUnknown(result)) return { kind: "unconfirmed", decision, snapshotAt };
  return { kind: "refused", detail: failureDetail(result.cause) };
}

/**
 * Sends one call decision and keeps what came back. An unconfirmed outcome is only shown for the
 * snapshot it was recorded against: the next snapshot says whether the server applied it.
 */
export function useCallDecision(
  environmentId: EnvironmentId,
  callId: CoordinatorCallId,
  snapshotAt: string,
) {
  const decide = useAtomCommand(decideCoordinatorCall, { reportFailure: false });
  const [state, setState] = useState<{
    readonly pending: boolean;
    readonly outcome: Outcome | null;
  }>({ pending: false, outcome: null });

  const send = async (decision: CallDecision) => {
    setState({ pending: true, outcome: null });
    const result = await decide({ environmentId, input: { callId, decision } });
    setState({
      pending: false,
      outcome:
        result._tag === "Success"
          ? { kind: "decided", call: result.value.call }
          : settle(result, decision, snapshotAt),
    });
  };

  const outcome =
    state.outcome?.kind === "unconfirmed" && state.outcome.snapshotAt !== snapshotAt
      ? null
      : state.outcome;

  return { send, pending: state.pending, outcome };
}

export function DecisionNotice({
  outcome,
  onRetry,
  disabled,
}: {
  readonly outcome: Outcome | null;
  readonly onRetry: (decision: CallDecision) => void;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  if (outcome?.kind === "refused") {
    return (
      <p role="alert" className="mt-2 text-xs text-warning-foreground">
        {outcome.detail ?? gt`The coordinator could not take that decision.`}
      </p>
    );
  }
  if (outcome?.kind === "unconfirmed") {
    return (
      <div className="mt-2 flex items-center gap-2 text-xs text-warning-foreground">
        <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
        <span>{gt`Not confirmed`}</span>
        <Button
          size="compact"
          variant="outline"
          disabled={disabled}
          onClick={() => onRetry(outcome.decision)}
        >
          {gt`Retry`}
        </Button>
      </div>
    );
  }
  return null;
}

const isUrl = (ref: string) => /^https?:\/\//.test(ref);

function EvidenceChip({
  source,
  label,
  tone = "info",
}: {
  readonly source: EvidenceSource;
  readonly label: string;
  readonly tone?: "info" | "warn";
}) {
  const m = useMessages();
  const Icon = EVIDENCE_ICONS[source.kind];
  const link = isUrl(source.ref);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge
            variant={tone === "warn" ? "warning" : "label"}
            size="control"
            data-evidence-kind={source.kind}
            data-evidence-tone={tone}
            {...(link
              ? { render: <a href={source.ref} target="_blank" rel="noreferrer noopener" /> }
              : { tabIndex: 0 })}
          />
        }
      >
        <Icon aria-hidden />
        <span className="truncate">{label}</span>
      </TooltipTrigger>
      <TooltipPopup>{m(EVIDENCE_KIND_LABELS[source.kind])}</TooltipPopup>
    </Tooltip>
  );
}

function OptionList({
  call,
  selected,
  chosen,
  onSelect,
  disabled,
}: {
  readonly call: CoordinatorCall;
  readonly selected: string;
  readonly chosen: string | null;
  readonly onSelect: ((key: string) => void) | null;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const mark = (key: string): ReactNode => {
    if (key === chosen) {
      return (
        <Tooltip>
          <TooltipTrigger
            render={<span role="img" aria-label={gt`Chosen`} data-option-mark="chosen" />}
          >
            <CheckIcon aria-hidden />
          </TooltipTrigger>
          <TooltipPopup>{gt`Chosen`}</TooltipPopup>
        </Tooltip>
      );
    }
    if (key === call.recommended && chosen === null) {
      return (
        <Tooltip>
          <TooltipTrigger
            render={<span role="img" aria-label={gt`Recommended`} data-option-mark="recommended" />}
          >
            <CircleCheckIcon aria-hidden />
          </TooltipTrigger>
          <TooltipPopup>{gt`Recommended`}</TooltipPopup>
        </Tooltip>
      );
    }
    return null;
  };

  const keys = call.options.map((option) => option.key);
  const tabbable = keys.includes(selected) ? selected : keys[0];
  const onRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    let next: number | null = null;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = keys.length - 1;
    else if (event.key === "ArrowDown") next = (index + 1) % keys.length;
    else if (event.key === "ArrowUp") next = (index - 1 + keys.length) % keys.length;
    else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      const forward = (event.key === "ArrowRight") !== rtl;
      next = (index + (forward ? 1 : -1) + keys.length) % keys.length;
    }
    if (next === null || onSelect === null) return;
    event.preventDefault();
    onSelect(keys[next]!);
    event.currentTarget.parentElement?.querySelectorAll<HTMLElement>("[role=radio]")[next]?.focus();
  };

  return (
    <div
      role={onSelect === null ? "group" : "radiogroup"}
      aria-label={gt`Options`}
      className="mt-1 flex flex-col gap-0.5"
    >
      {call.options.map((option, index) =>
        onSelect === null ? (
          <Badge
            key={option.key}
            size="control"
            variant={option.key === chosen ? "secondary" : "outline"}
            data-option={option.key}
            className="min-w-0 justify-start"
          >
            {mark(option.key)}
            <span className="truncate">{option.label}</span>
          </Badge>
        ) : (
          <Button
            key={option.key}
            role="radio"
            aria-checked={option.key === selected}
            tabIndex={option.key === tabbable ? 0 : -1}
            size="sm-multiline"
            variant={option.key === selected ? "secondary" : "ghost"}
            disabled={disabled}
            data-option={option.key}
            className="min-w-0 justify-start text-left"
            onClick={() => onSelect(option.key)}
            onKeyDown={(event) => onRadioKeyDown(event, index)}
          >
            {mark(option.key)}
            <span className="min-w-0 wrap-anywhere text-xs">{option.label}</span>
          </Button>
        ),
      )}
    </div>
  );
}

function ComparisonBars({ rows }: { readonly rows: NonNullable<CoordinatorCall["comparison"]> }) {
  const largest = Math.max(...rows.map((row) => row.value));
  return (
    <div
      data-call-comparison=""
      className="mt-2.5 grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1.5 text-xs text-muted-foreground"
    >
      {rows.map((row, index) => (
        <div key={row.label} className="col-span-3 grid grid-cols-subgrid items-center">
          <span>{row.label}</span>
          <span className="h-1.5 rounded-full bg-foreground/8">
            <span
              data-bar-share={largest > 0 ? row.value / largest : 0}
              className={`block h-full rounded-full bg-foreground ${index === 0 ? "" : "opacity-55"}`}
              style={{ width: `${largest > 0 ? (row.value / largest) * 100 : 0}%` }}
            />
          </span>
          <span className="text-right tabular-nums text-foreground/80">
            {row.value} {row.unit}
          </span>
        </div>
      ))}
    </div>
  );
}

function ReverseChip({ reverse }: { readonly reverse: CoordinatorCall["reverse"] }) {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge
            variant={reverse.reversible ? "outline" : "warning"}
            size="control"
            tabIndex={0}
            data-call-reverse={reverse.reversible ? "reversible" : "irreversible"}
          />
        }
      >
        <Undo2Icon aria-hidden />
        {reverse.reversible ? (
          reverse.undoEstimate === null ? (
            <span>{gt`undo`}</span>
          ) : (
            <span>{gt`undo ≈ ${{ estimate: reverse.undoEstimate }}`}</span>
          )
        ) : (
          <span>{gt`can't undo`}</span>
        )}
      </TooltipTrigger>
      <TooltipPopup>{reverse.cost}</TooltipPopup>
    </Tooltip>
  );
}

function AskWhy({
  environmentId,
  call,
  open,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly call: CoordinatorCall;
  readonly open: boolean;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const ask = useAtomCommand(askCoordinatorWhy, { reportFailure: false });
  const [question, setQuestion] = useState("");
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [asked, setAsked] = useState<CoordinatorCall["askWhy"] | null>(null);

  // The reply carries the entry the server just recorded; the snapshot repeats it a moment later.
  const entries = asked !== null && asked.length > call.askWhy.length ? asked : call.askWhy;
  if (!open && entries.length === 0) return null;

  const submit = async () => {
    const text = question.trim();
    if (text === "" || sending) return;
    setSending(true);
    setFailed(null);
    const result = await ask({ environmentId, input: { callId: call.id, question: text } });
    setSending(false);
    if (result._tag === "Success") {
      setQuestion("");
      setAsked(result.value.call.askWhy);
    } else {
      setFailed(failureDetail(result.cause) ?? gt`The question was not sent.`);
    }
  };

  return (
    <div data-call-ask="" className="mt-2 rounded-lg bg-foreground/4 p-2 text-xs">
      {entries.map((entry) => (
        <div key={entry.at} className="mb-2 space-y-1">
          <p className="text-right text-foreground">{entry.question}</p>
          <p className="text-muted-foreground">
            {entry.answeredAt === null ? gt`Coordinator is answering…` : entry.answer}
          </p>
        </div>
      ))}
      {failed !== null && (
        <p role="alert" className="mb-2 text-warning-foreground">
          {failed}
        </p>
      )}
      {open && (
        <form
          className="flex items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Input
            size="compact"
            aria-label={gt`Ask about this call`}
            placeholder={gt`Ask about this call`}
            maxLength={ASK_WHY_MAX_LENGTH}
            value={question}
            disabled={disabled || sending}
            onChange={(event) => setQuestion(event.target.value)}
          />
          <Button
            type="submit"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Send question`}
            disabled={disabled || sending || question.trim() === ""}
          >
            <ArrowUpIcon />
          </Button>
        </form>
      )}
    </div>
  );
}

export function ReconnectingGate({
  lost,
  children,
}: {
  readonly lost: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const readOnly = useCoordinatorReadOnly();
  if (!lost && !readOnly) return children;
  return (
    <Tooltip>
      <TooltipTrigger delay={200} render={<span tabIndex={0} className="inline-flex" />}>
        {children}
      </TooltipTrigger>
      <TooltipPopup>{lost ? gt`Reconnecting` : gt`Read-only access`}</TooltipPopup>
    </Tooltip>
  );
}

export type CallGroup = "waits" | "review";

export function CoordinatorCallCard({
  environmentId,
  call,
  group,
  snapshotAt,
  reconnecting,
}: {
  readonly environmentId: EnvironmentId;
  readonly call: CoordinatorCall;
  readonly group: CallGroup;
  readonly snapshotAt: string;
  readonly reconnecting: boolean;
}) {
  const gt = useGT();
  const { send, pending, outcome } = useCallDecision(environmentId, call.id, snapshotAt);
  const [picked, setPicked] = useState<string | null>(null);
  const [whyOpen, setWhyOpen] = useState(false);
  const [askOpen, setAskOpen] = useState(false);
  const readOnly = useCoordinatorReadOnly();

  const selected = picked ?? call.recommended;
  const decided = outcome?.kind === "decided" ? outcome.call : null;
  const chosen = decided?.chosen ?? call.chosen;
  const busy = pending || decided !== null || reconnecting || readOnly;
  const unconfirmed = outcome?.kind === "unconfirmed";

  const actions = (
    <div className="mt-2 flex flex-wrap items-center gap-1">
      {group === "waits" ? (
        <>
          <Button
            size="compact"
            disabled={busy || unconfirmed}
            onClick={() => void send({ action: "approve", option: selected })}
          >
            {gt`Approve`}
          </Button>
          <Button
            size="compact"
            variant="outline"
            disabled={busy || unconfirmed}
            onClick={() => void send({ action: "not-now" })}
          >
            {gt`Not now`}
          </Button>
        </>
      ) : (
        <>
          <Button
            size="compact"
            variant="outline"
            disabled={busy || unconfirmed}
            onClick={() => void send({ action: "keep" })}
          >
            <CheckIcon />
            {gt`Keep`}
          </Button>
          <Button
            size="compact"
            variant="ghost"
            disabled={busy || unconfirmed}
            onClick={() => void send({ action: "reverse" })}
          >
            <Undo2Icon />
            {gt`Reverse`}
          </Button>
        </>
      )}
      {group === "waits" ? (
        <Button
          size="compact"
          variant="ghost-muted"
          className="ms-auto"
          aria-expanded={whyOpen}
          onClick={() => setWhyOpen((open) => !open)}
        >
          {gt`Why`}
          <ChevronRightIcon className={whyOpen ? "rotate-90" : undefined} />
        </Button>
      ) : (
        <Button
          size="compact"
          variant="ghost"
          aria-expanded={askOpen}
          disabled={reconnecting || readOnly}
          onClick={() => setAskOpen((open) => !open)}
        >
          {gt`Ask why`}
        </Button>
      )}
    </div>
  );

  return (
    <article
      data-call-id={call.id}
      data-call-group={group}
      className="min-w-0 rounded-lg px-2.5 pt-1.5 pb-2 hover:bg-foreground/5"
    >
      <div className="flex items-start gap-1">
        <p className="min-w-0 flex-1 wrap-anywhere font-medium text-foreground text-sm">
          {call.question}
        </p>
        {call.repeats && call.repeats > 1 ? (
          <span className="text-xs tabular-nums text-muted-foreground">×{call.repeats}</span>
        ) : null}
      </div>
      <OptionList
        call={call}
        selected={selected}
        chosen={chosen}
        onSelect={group === "waits" && chosen === null ? setPicked : null}
        disabled={busy}
      />
      {reconnecting ? (
        <Tooltip>
          <TooltipTrigger render={<div tabIndex={0} data-call-reconnecting="" />}>
            {actions}
          </TooltipTrigger>
          <TooltipPopup>{gt`Reconnecting`}</TooltipPopup>
        </Tooltip>
      ) : readOnly ? (
        <Tooltip>
          <TooltipTrigger render={<div tabIndex={0} data-call-read-only="" />}>
            {actions}
          </TooltipTrigger>
          <TooltipPopup>{gt`Read-only access`}</TooltipPopup>
        </Tooltip>
      ) : (
        actions
      )}
      {whyOpen || askOpen ? (
        <>
          {call.comparison !== null && <ComparisonBars rows={call.comparison} />}
          <ul className="mt-2 space-y-1.5">
            {call.why.map((reason) => (
              <li key={reason.text} className="text-xs leading-4.5 text-secondary-label">
                {reason.text}{" "}
                <span className="inline-flex align-middle">
                  <EvidenceChip source={reason.source} label={reason.source.label} />
                </span>
              </li>
            ))}
          </ul>
          <ul data-call-rejected="" className="mt-2 space-y-0.5 text-xs text-muted-foreground">
            {call.rejected.map((entry) => (
              <li key={`${entry.option ?? ""}:${entry.text}`}>
                {entry.option !== null && (
                  <span className="font-medium">
                    {call.options.find((option) => option.key === entry.option)?.label ??
                      entry.option}
                    {": "}
                  </span>
                )}
                {entry.text}
              </li>
            ))}
          </ul>
          <div className="mt-2.5 flex flex-wrap gap-1">
            <ReverseChip reverse={call.reverse} />
            {call.evidence.map((item) => (
              <EvidenceChip
                key={`${item.source.kind}:${item.label}`}
                source={item.source}
                label={item.label}
                tone={item.tone}
              />
            ))}
            {call.outsideGrant && (
              <Badge variant="warning" size="control" data-call-outside-grant="">
                <LockIcon aria-hidden />
                {gt`outside grant`}
              </Badge>
            )}
            {call.evidenceNote === "no-work-tool-evidence" && (
              <Badge variant="label" size="control" data-call-evidence-note="">
                {gt`no work-tool evidence`}
              </Badge>
            )}
          </div>
        </>
      ) : null}
      <DecisionNotice
        outcome={outcome}
        disabled={pending || reconnecting || readOnly}
        onRetry={send}
      />
      <AskWhy
        environmentId={environmentId}
        call={call}
        open={askOpen}
        disabled={reconnecting || readOnly}
      />
    </article>
  );
}
