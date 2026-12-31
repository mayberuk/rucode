import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DispatchInstructionEntry,
  DispatchInstructionGiveResult,
  DispatchInstructionKind,
  DispatchInstructionList,
} from "@t3tools/contracts/dispatchInstruction";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { useId, useState } from "react";

import { useEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import { Spinner } from "../../ui/spinner";
import { Textarea } from "../../ui/textarea";
import { Toggle, ToggleGroup } from "../../ui/toggle-group";
import { dispatchInstructionAtoms } from "./instructionState";
import {
  INSTRUCTION_KINDS,
  INSTRUCTION_TEXT_MAX_BYTES,
  canSendInstruction,
  draftProblem,
  entryForInstruction,
  giveInputFor,
  initialInstructionState,
  instructionCommandOutcome,
  instructionHistory,
  instructionStep,
  instructionTextBytes,
  isInstructionSlug,
  newInstructionRequestId,
  previewInputFor,
  refusalBlocksSending,
  type InstructionEvent,
  type InstructionRefusal,
  type InstructionState,
} from "./instructionDialog.logic";

const noInstructions = Atom.make(AsyncResult.initial<DispatchInstructionList, never>());

export function InstructionDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly slug?: string;
  readonly onClose: () => void;
}) {
  const { environmentId, threadId, threadTitle, slug, onClose } = props;
  const gt = useGT();
  const environment = useEnvironment(environmentId);
  const environmentLabel = environment?.label ?? environmentId;
  const slugId = useId();
  const textId = useId();
  const textHintId = useId();
  const permitted =
    useAtomValue(dispatchInstructionAtoms.give.permissionAtom(environmentId)) === true;
  const previewInstruction = useAtomCommand(dispatchInstructionAtoms.preview, {
    reportFailure: false,
  });
  const giveInstruction = useAtomCommand(dispatchInstructionAtoms.give, {
    reportFailure: false,
  });
  const [state, setState] = useState<InstructionState>(() =>
    initialInstructionState({ requestId: newInstructionRequestId(), slug: slug ?? "" }),
  );
  const { draft } = state;

  // A slug typed by hand is only known to be the right run once it has been reviewed.
  const subscribedSlug =
    slug ?? (state.tag === "editing" || state.tag === "refused" ? null : draft.slug);
  const listResult = useAtomValue(
    subscribedSlug === null || !isInstructionSlug(subscribedSlug)
      ? noInstructions
      : dispatchInstructionAtoms.instructions({
          environmentId,
          input: { slug: subscribedSlug, threadId },
        }),
  );
  const entries = AsyncResult.isSuccess(listResult) ? listResult.value.entries : [];

  const apply = (event: InstructionEvent) => setState((current) => instructionStep(current, event));

  const review = async () => {
    const next = instructionStep(state, { type: "reviewRequested" });
    if (next.tag !== "previewing") return;
    setState(next);
    const result = await previewInstruction({
      environmentId,
      input: previewInputFor(next.draft, threadId),
    });
    apply({
      type: "previewSettled",
      draft: next.draft,
      outcome: instructionCommandOutcome(result),
    });
  };

  const send = async () => {
    const input = giveInputFor(state, threadId);
    const next = instructionStep(state, { type: "sendRequested" });
    if (input === null || next.tag !== "giving") return;
    setState(next);
    const result = await giveInstruction({ environmentId, input });
    apply({ type: "giveSettled", outcome: instructionCommandOutcome(result) });
  };

  const kindLabels: Record<DispatchInstructionKind, string> = {
    stop: gt({ context: "instruction to a run's thread" })`Stop`,
    hold: gt({ context: "instruction to a run's thread" })`Hold`,
    resume: gt({ context: "instruction to a run's thread" })`Resume`,
    note: gt({ context: "instruction to a run's thread" })`Note`,
  };
  const kindSentences: Record<DispatchInstructionKind, string> = {
    stop: gt`Ask the thread to stop what it is doing.`,
    hold: gt`Ask the thread to pause until you send Resume.`,
    resume: gt`Ask a thread on hold to carry on.`,
    note: gt`Send the thread a message to read before it acts further.`,
  };

  const refusalText = (refusal: InstructionRefusal): string => {
    switch (refusal.kind) {
      case "operator_unconfirmed":
        return gt`The instruction changed after you reviewed it. Review it again.`;
      case "account_mismatch":
        return gt`This run was started under a different account than this machine's login.`;
      case "thread_not_driver":
        return gt`That thread is not the driver of this run, so dispatch will not take instructions for it.`;
      case "run_unknown":
        return gt`Dispatch does not know a run with that name.`;
      case "text_required":
        return gt`A note needs text.`;
      case "request_id_reused":
        return gt`This request was already used for a different instruction. Close this dialog and start again.`;
      case "actor_unbound":
        return gt`Dispatch does not know who is giving this instruction on this machine.`;
      case "locked":
        return gt`Dispatch is busy with another change. Try again in a moment.`;
      case "dp-missing":
      case "dp-incompatible":
        return gt`Dispatch needs to be installed or updated on ${{ environment: environmentLabel }} before it can take instructions.`;
      case "other":
        return refusal.message === "" ? gt`Dispatch refused the instruction.` : refusal.message;
    }
  };

  const entryStateLabel = (entry: DispatchInstructionEntry | null): string => {
    switch (entry?.state ?? "pending") {
      case "pending":
        return gt`Waiting for the driver to check it`;
      case "accepted":
        return gt`Accepted`;
      case "declined":
        return gt`Declined`;
    }
  };

  const deliveryText = (delivery: DispatchInstructionGiveResult["delivery"]): string => {
    switch (delivery) {
      case "started":
      case "restarted":
        return gt`Delivered to the thread.`;
      case "steered":
        return gt`Delivered into the thread's running turn.`;
      case "queued":
        return gt`Queued for the thread.`;
      case "failed":
        return gt`Recorded but not delivered`;
    }
  };

  const bytes = instructionTextBytes(draft.text);
  const problem = draftProblem(draft);
  const blocked =
    state.tag === "refused" && refusalBlocksSending(state.refusal) ? state.refusal : null;
  const isForm = state.tag === "editing" || (state.tag === "refused" && blocked === null);
  // Delivering again keeps the sent view up instead of flashing back to the review.
  const sentResult =
    state.tag === "sent" ? state.result : state.tag === "giving" ? state.previous : null;
  const isReview =
    sentResult === null &&
    (state.tag === "previewing" ||
      state.tag === "confirming" ||
      state.tag === "giving" ||
      state.tag === "unknown");
  const sentEntry =
    sentResult === null ? null : entryForInstruction(entries, sentResult.instruction.id);
  const history = instructionHistory(entries, sentResult?.instruction.id ?? null);
  const busy = state.tag === "giving";
  const preview = "preview" in state ? state.preview : null;

  const title =
    sentResult !== null
      ? gt`Instruction sent`
      : isReview
        ? gt`Review the instruction`
        : gt`Send an instruction`;

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>
            {sentResult !== null
              ? gt`Dispatch recorded it for ${{ run: draft.slug }}.`
              : draft.slug === ""
                ? gt`Goes to ${{ thread: threadTitle }} once you confirm it.`
                : gt`Goes to ${{ thread: threadTitle }} in the ${{ run: draft.slug }} run once you confirm it.`}
          </AlertDialogDescription>

          {isForm ? (
            <div className="mt-2 flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={slugId}>{gt`Run`}</Label>
                <Input
                  id={slugId}
                  value={draft.slug}
                  readOnly={slug !== undefined}
                  aria-invalid={draft.slug !== "" && problem === "slug"}
                  onChange={(event) =>
                    apply({ type: "edited", patch: { slug: event.target.value.trim() } })
                  }
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>{gt`What to tell it`}</Label>
                <ToggleGroup
                  aria-label={gt`What to tell it`}
                  value={[draft.kind]}
                  onValueChange={(next) => {
                    const kind = INSTRUCTION_KINDS.find((candidate) => candidate === next[0]);
                    if (kind !== undefined) apply({ type: "edited", patch: { kind } });
                  }}
                >
                  {INSTRUCTION_KINDS.map((kind) => (
                    <Toggle key={kind} value={kind}>
                      {kindLabels[kind]}
                    </Toggle>
                  ))}
                </ToggleGroup>
                <p className="text-xs text-muted-foreground">{kindSentences[draft.kind]}</p>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={textId}>
                  {draft.kind === "note" ? gt`Text` : gt`Text (optional)`}
                </Label>
                <Textarea
                  id={textId}
                  rows={4}
                  value={draft.text}
                  aria-invalid={problem === "text-too-long"}
                  aria-describedby={textHintId}
                  onChange={(event) =>
                    apply({ type: "edited", patch: { text: event.target.value } })
                  }
                />
                <p
                  id={textHintId}
                  className={
                    problem === "text-too-long"
                      ? "text-xs text-destructive-foreground"
                      : "text-xs text-muted-foreground"
                  }
                >
                  {gt`${{ used: bytes }} of ${{ max: INSTRUCTION_TEXT_MAX_BYTES }} bytes`}
                </p>
              </div>
              {state.tag === "refused" ? (
                <p role="alert" className="text-sm text-destructive-foreground">
                  {refusalText(state.refusal)}
                </p>
              ) : null}
              {state.tag === "editing" && state.previewUnreachable ? (
                <p role="alert" className="text-sm text-destructive-foreground">
                  {gt`We could not reach dispatch to review this. Try again.`}
                </p>
              ) : null}
            </div>
          ) : null}

          {blocked !== null ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {refusalText(blocked)}
            </p>
          ) : null}

          {isReview ? (
            <dl className="mt-2 flex flex-col gap-3 text-sm">
              <div className="flex flex-col gap-1">
                <dt className="text-xs text-muted-foreground">{gt`Instruction`}</dt>
                <dd className="font-medium">{kindLabels[draft.kind]}</dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt className="text-xs text-muted-foreground">{gt`Text, exactly as it will be sent`}</dt>
                <dd>
                  {draft.text === "" ? (
                    <span className="text-muted-foreground">{gt`No text`}</span>
                  ) : (
                    <pre className="max-h-48 overflow-y-auto rounded-lg border border-border bg-muted/32 p-3 font-mono text-xs whitespace-pre-wrap select-text wrap-anywhere">
                      {draft.text}
                    </pre>
                  )}
                </dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt className="text-xs text-muted-foreground">{gt`Thread`}</dt>
                <dd className="select-text wrap-anywhere">
                  {threadTitle}
                  <span className="block font-mono text-xs text-muted-foreground">{threadId}</span>
                </dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt className="text-xs text-muted-foreground">{gt`Run`}</dt>
                <dd className="select-text wrap-anywhere">{draft.slug}</dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt className="text-xs text-muted-foreground">{gt`Account and environment`}</dt>
                <dd className="select-text wrap-anywhere">
                  {preview === null
                    ? environmentLabel
                    : gt`${{ account: preview.account }} on ${{ environment: environmentLabel }}`}
                </dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt className="text-xs text-muted-foreground">{gt`Dispatch's confirmation`}</dt>
                <dd>
                  {preview === null ? (
                    <span className="flex items-center gap-2 text-muted-foreground" role="status">
                      <Spinner size="sm" tone="muted" />
                      {gt`Asking dispatch for the confirmation`}
                    </span>
                  ) : (
                    <code className="block font-mono text-xs select-text wrap-anywhere">
                      {preview.confirm}
                    </code>
                  )}
                </dd>
              </div>
            </dl>
          ) : null}

          {state.tag === "giving" && state.previous === null ? (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner size="sm" tone="muted" />
              {gt`Sending`}
            </p>
          ) : null}
          {state.tag === "unknown" ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {gt`We could not tell whether it was recorded. Sending again is safe; it will not be recorded twice.`}
            </p>
          ) : null}

          {sentResult !== null ? (
            <div className="mt-2 flex flex-col gap-3 text-sm">
              <div className="flex flex-col gap-0.5" role="status">
                <span className="font-medium">
                  {kindLabels[sentResult.instruction.kind]} · {entryStateLabel(sentEntry)}
                </span>
                {sentEntry?.ack?.note ? (
                  <span className="text-muted-foreground select-text wrap-anywhere">
                    {sentEntry.ack.note}
                  </span>
                ) : null}
                {sentEntry !== null && !sentEntry.verified ? (
                  <span className="text-muted-foreground">
                    {gt`Dispatch could not verify this record.`}
                  </span>
                ) : null}
              </div>
              <div className="flex flex-col gap-0.5">
                <span>{deliveryText(sentResult.delivery)}</span>
                {sentResult.delivery === "failed" ? (
                  <span className="text-muted-foreground">
                    {gt`Dispatch has it. The thread has not seen it yet.`}
                  </span>
                ) : null}
                {sentResult.delivery === "failed" && sentResult.deliveryMessage !== null ? (
                  <span className="text-muted-foreground select-text wrap-anywhere">
                    {sentResult.deliveryMessage}
                  </span>
                ) : null}
                {state.tag === "sent" && state.redeliverFailed ? (
                  <span role="alert" className="text-destructive-foreground">
                    {gt`Delivering again did not work. You can try once more.`}
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          {history.length > 0 && (isForm || sentResult !== null) ? (
            <div className="mt-2 flex flex-col gap-1.5">
              <p className="text-xs font-medium text-muted-foreground">{gt`Earlier instructions`}</p>
              <ul className="flex flex-col gap-1 text-sm">
                {history.map((entry) => (
                  <li key={entry.instruction.id} className="flex flex-col">
                    <span>
                      {kindLabels[entry.instruction.kind]} · {entryStateLabel(entry)}
                    </span>
                    {entry.instruction.text === "" ? null : (
                      <span className="truncate text-xs text-muted-foreground">
                        {entry.instruction.text}
                      </span>
                    )}
                    {entry.ack?.note ? (
                      <span className="truncate text-xs text-muted-foreground">
                        {entry.ack.note}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </AlertDialogHeader>

        <AlertDialogFooter>
          {sentResult !== null ? (
            <>
              {sentResult.delivery === "failed" ? (
                <Button variant="outline" disabled={busy} onClick={() => void send()}>
                  {gt`Deliver again`}
                </Button>
              ) : null}
              <AlertDialogClose render={<Button />}>{gt`Close`}</AlertDialogClose>
            </>
          ) : blocked !== null ? (
            <AlertDialogClose render={<Button variant="outline" />}>{gt`Close`}</AlertDialogClose>
          ) : isReview ? (
            <>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => apply({ type: "edited", patch: {} })}
              >
                {gt`Edit`}
              </Button>
              <Button
                disabled={!permitted || !canSendInstruction(state)}
                onClick={() => void send()}
              >
                {state.tag === "unknown" ? gt`Send again` : gt`Send instruction`}
              </Button>
            </>
          ) : (
            <>
              <AlertDialogClose
                render={<Button variant="outline" />}
              >{gt`Cancel`}</AlertDialogClose>
              <Button disabled={!permitted || problem !== null} onClick={() => void review()}>
                {gt`Review`}
              </Button>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
