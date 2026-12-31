import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { trimMessageText } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { ArrowDownIcon, EraserIcon, ListChecksIcon } from "lucide-react";
import { useLayoutEffect, useState } from "react";

import { environmentThreadDetails } from "../../../state/threads";
import type { ChatMessage } from "../../../types";
import { Button } from "../../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { composerFloatingLayerProps } from "../composerEventScope";
import { composeOutgoingPrompt, type HeldComment } from "../comments/heldComments.logic";
import {
  answeredCount,
  buildAnswersBlock,
  nextUnansweredQuestion,
  parseConfirmSection,
  questionsStillWait,
  type HeldAnswers,
} from "./confirmBlock.logic";
import { useHeldAnswersStore } from "./heldAnswersStore";
import { answerableConfirmMessageIdAtom } from "./useSentAnswers";

const noAnswerableQuestions = Atom.make(null);
const answerableQuestionsAtom = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) => {
    const messageId = get(answerableConfirmMessageIdAtom(key));
    if (!messageId) return null;
    const items = get(environmentThreadDetails.timelineVisibleTurnItemsAtom(ref)).map(
      ({ item }) => item,
    );
    const index = items.findLastIndex(
      (item) => item.type === "assistant_message" && item.messageId === messageId,
    );
    const reply = items[index];
    if (reply?.type !== "assistant_message") return null;
    const projection = get(environmentThreadDetails.quietThreadAtom(ref))?.projection;
    if (projection && !questionsStillWait(reply.text, items.slice(index + 1), projection)) {
      return null;
    }
    const section = parseConfirmSection(reply.text);
    return (
      section && {
        messageId,
        questions: section.questions,
        completedAt: DateTime.formatIso(reply.completedAt ?? reply.updatedAt),
      }
    );
  }).pipe(Atom.setIdleTTL(0));
});

const emptyAnswers: HeldAnswers = {};

export function useComposerAnswers(
  threadRef: ScopedThreadRef,
  showUnanswered: boolean,
  optimisticUserMessages: ReadonlyArray<ChatMessage>,
) {
  const heldKey = scopedThreadKey(threadRef);
  const held = useHeldAnswersStore((state) => state.byThread[heldKey]);
  const latest = useAtomValue(answerableConfirmMessageIdAtom(held ? threadKey(threadRef) : null));
  const current = held?.messageId === latest ? held : undefined;
  const unanswered = useAtomValue(
    showUnanswered && !current
      ? answerableQuestionsAtom(threadKey(threadRef))
      : noAnswerableQuestions,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synced history invalidates answers persisted before this client saw the reply
  useLayoutEffect(() => {
    if (!held || latest === undefined || held.messageId === latest) return;
    const store = useHeldAnswersStore.getState();
    if (store.byThread[heldKey] === held) store.clear(heldKey);
  }, [latest, heldKey, held]);

  if (current)
    return { ...current, answersBlock: buildAnswersBlock(current.questions, current.answers) };
  if (!unanswered) return null;

  const { messageId, questions, completedAt } = unanswered;
  // The send clears held answers on success, before live history necessarily includes the reply.
  const replied = optimisticUserMessages.some(({ createdAt }) => createdAt >= completedAt);
  return replied ? null : { messageId, questions, answers: emptyAnswers, answersBlock: "" };
}

export function AnswersPill({
  threadKey,
  revealAssistantMessage,
  draft,
  comments,
  typed,
}: {
  threadKey: string;
  revealAssistantMessage: (messageId: string) => Promise<HTMLElement | null>;
  draft: NonNullable<ReturnType<typeof useComposerAnswers>>;
  comments: ReadonlyArray<HeldComment>;
  typed: string;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { messageId, questions, answers, answersBlock } = draft;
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
        className="@max-[22rem]/composer-surface:-mx-0.5"
        render={<Button variant="ghost-muted" size="sm" />}
        aria-label={gt`Answers, ${{ count }} of ${{ total }}`}
      >
        <ListChecksIcon className="@max-[22rem]/composer-surface:hidden" />
        <span className="@max-[30rem]/composer-surface:hidden">{gt`Answers`}</span>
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
              onClick={() => {
                setOpen(false);
                useHeldAnswersStore.getState().clear(threadKey);
              }}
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
