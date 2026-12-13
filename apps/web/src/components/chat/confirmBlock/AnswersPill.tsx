import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { trimMessageText } from "@t3tools/shared/model";
import { useGT } from "gt-react";
import { ArrowDownIcon, EraserIcon, ListChecksIcon } from "lucide-react";
import { useLayoutEffect, useState } from "react";

import { Button } from "../../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { composerFloatingLayerProps } from "../composerEventScope";
import { composeOutgoingPrompt, type HeldComment } from "../comments/heldComments.logic";
import { answeredCount, buildAnswersBlock, nextUnansweredQuestion } from "./confirmBlock.logic";
import { useHeldAnswersStore } from "./heldAnswersStore";
import { answerableConfirmMessageIdAtom } from "./useSentAnswers";

export function useComposerAnswers(threadRef: ScopedThreadRef) {
  const heldKey = scopedThreadKey(threadRef);
  const held = useHeldAnswersStore((state) => state.byThread[heldKey]);
  const latest = useAtomValue(answerableConfirmMessageIdAtom(held ? threadKey(threadRef) : null));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synced history invalidates answers persisted before this client saw the reply
  useLayoutEffect(() => {
    if (!held || latest === undefined || held.messageId === latest) return;
    const store = useHeldAnswersStore.getState();
    if (store.byThread[heldKey] === held) store.clear(heldKey);
  }, [latest, heldKey, held]);

  if (!held || held.messageId !== latest) return null;
  const answersBlock = buildAnswersBlock(held.questions, held.answers);
  return answersBlock ? { ...held, answersBlock } : null;
}

export function AnswersPill({
  threadKey,
  revealAssistantMessage,
  held,
  comments,
  typed,
}: {
  threadKey: string;
  revealAssistantMessage: (messageId: string) => Promise<HTMLElement | null>;
  held: NonNullable<ReturnType<typeof useComposerAnswers>>;
  comments: ReadonlyArray<HeldComment>;
  typed: string;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { messageId, questions, answers, answersBlock } = held;
  const count = answeredCount(questions, answers);
  const total = questions.length;
  const next = nextUnansweredQuestion(questions, answers, 0);
  const title = gt`What the agent receives`;
  const goToQuestion = async () => {
    setOpen(false);
    const source = await revealAssistantMessage(messageId);
    const row = source?.querySelector<HTMLElement>(`[data-confirm-row="${next}"]`);
    row
      ?.querySelector<HTMLElement>(
        "[data-confirm-answer], [data-confirm-option] > button[aria-pressed]",
      )
      ?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-chat-composer-collapsed-controls="true"
        render={<Button variant="ghost-muted" size="sm" />}
        aria-label={gt`Answers, ${{ count }} of ${{ total }}`}
      >
        <ListChecksIcon />
        <span>{gt`Answers`}</span>
        <span className="font-normal tabular-nums">{gt`${{ count }} of ${{ total }}`}</span>
      </PopoverTrigger>
      <PopoverPopup
        {...composerFloatingLayerProps}
        aria-label={title}
        side="top"
        align="start"
        padding="none"
        className="w-100 max-w-[calc(100vw-2rem)]"
      >
        <div className="p-1">
          <div className="px-2 pt-1.5 pb-1 text-xs font-medium text-muted-foreground">{title}</div>
          <pre className="mx-2 mb-1.5 max-h-44 overflow-y-auto font-mono text-xs/4.5 wrap-anywhere whitespace-pre-wrap text-(--code-foreground)">
            {open && trimMessageText(composeOutgoingPrompt({ comments, answersBlock, typed }))}
          </pre>
          <div className="mx-2 my-1 h-px bg-border" />
          <div className="flex flex-col">
            {next !== null && (
              <Button variant="ghost" size="sm" onClick={goToQuestion}>
                <ArrowDownIcon />
                <span className="flex-1 text-start">{gt`Go to question ${{ number: next }}`}</span>
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => useHeldAnswersStore.getState().clear(threadKey)}
            >
              <EraserIcon />
              <span className="flex-1 text-start">{gt`Clear answers`}</span>
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
