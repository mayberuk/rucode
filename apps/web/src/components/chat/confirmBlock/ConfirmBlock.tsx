import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { PencilIcon, Undo2Icon } from "lucide-react";
import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";

import { isInSideChatPane } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { Button } from "../../ui/button";
import { CheckboxMark } from "../../ui/checkbox";
import { Input } from "../../ui/input";
import { Kbd } from "../../ui/kbd";
import { Textarea } from "../../ui/textarea";
import { ComposerOptionRow } from "../ComposerOptionRow";
import {
  editHeldOption,
  isQuestionAnswered,
  nextUnansweredQuestion,
  setHeldNote,
  setHeldText,
  splitInlineCode,
  toggleHeldPick,
  type ConfirmOption,
  type ConfirmQuestion,
  type ConfirmSection,
  type HeldAnswer,
  type HeldAnswers,
} from "./confirmBlock.logic";
import { useHeldAnswersStore } from "./heldAnswersStore";
import { answerableConfirmMessageIdAtom, endedConfirmMessageIdAtom } from "./useSentAnswers";

const MAX_DIGIT_OPTIONS = 9;
// The same pause ComposerPendingUserInputPanel takes, so a single pick shows before focus moves on.
const ADVANCE_DELAY_MS = 200;

type FocusPlace = "first" | "last" | "selected";

function InlineText({ text }: { text: string }) {
  return splitInlineCode(text).map((segment, index) => (
    // oxlint-disable-next-line react/no-array-index-key -- segments of one static string
    <Fragment key={index}>{segment.code ? <code>{segment.text}</code> : segment.text}</Fragment>
  ));
}

function plainText(text: string): string {
  return splitInlineCode(text)
    .map((segment) => segment.text)
    .join("");
}

// Drawn like ComposerOptionRow's radio: ui/radio-group's Radio only checks inside a RadioGroup.
function OptionRadio({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding sm:size-4 dark:bg-input/32",
        checked ? "shadow-none" : "shadow-xs/5",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-2 before:rounded-full before:bg-primary-foreground sm:before:size-1.5" />
      ) : null}
    </span>
  );
}

function GroupLabel({ children }: { children: ReactNode }) {
  return <div className="pt-3 pb-0.5 text-xs font-medium text-muted-foreground">{children}</div>;
}

type RenderExplanation = (explanation: string) => ReactNode;

function Explanation({
  question,
  render,
}: {
  question: ConfirmQuestion;
  render: RenderExplanation;
}) {
  if (question.explanation === undefined) return null;
  return (
    <div
      data-confirm-explanation
      className="col-start-2 mt-0.5 mb-1 min-w-0 text-muted-foreground [&>:first-child]:mt-0! [&>:last-child]:mb-0!"
    >
      {render(question.explanation)}
    </div>
  );
}

function focusComposerNear(block: HTMLElement | null) {
  if (!block) return;
  const inSideChat = isInSideChatPane(block);
  for (const editor of block.ownerDocument.querySelectorAll<HTMLElement>(
    '[data-testid="composer-editor"]',
  )) {
    if (isInSideChatPane(editor) === inSideChat) {
      editor.focus();
      return;
    }
  }
}

export function ConfirmBlock({
  section,
  mode,
  threadRef,
  messageId,
  renderExplanation,
}: {
  section: ConfirmSection;
  mode: "answerable" | "readonly";
  threadRef: ScopedThreadRef | undefined;
  messageId: string | undefined;
  renderExplanation: RenderExplanation;
}) {
  const canAnswer = mode === "answerable" && threadRef !== undefined && messageId !== undefined;
  const key = canAnswer ? threadKey(threadRef) : null;
  const owner = useAtomValue(answerableConfirmMessageIdAtom(key));
  const ended = useAtomValue(endedConfirmMessageIdAtom(key));
  if (canAnswer && (owner === undefined || owner === messageId)) {
    return (
      <AnswerableConfirmBlock
        questions={section.questions}
        // The composer's send reads held answers under this key.
        threadKey={scopedThreadKey(threadRef)}
        messageId={messageId}
        renderExplanation={renderExplanation}
      />
    );
  }
  return (
    <ReadonlyConfirmBlock
      questions={section.questions}
      endedElsewhere={ended !== null && ended === messageId}
      renderExplanation={renderExplanation}
    />
  );
}

function ReadonlyConfirmBlock({
  questions,
  endedElsewhere,
  renderExplanation,
}: {
  questions: ReadonlyArray<ConfirmQuestion>;
  endedElsewhere: boolean;
  renderExplanation: RenderExplanation;
}) {
  const gt = useGT();
  return (
    <div
      role="group"
      aria-label={gt`Questions from the agent`}
      className="mt-4 border-t border-border/60"
    >
      {questions.map((question, position) => (
        <Fragment key={question.number}>
          {questions[position - 1]?.groupLabel !== question.groupLabel ? (
            <GroupLabel>{question.groupLabel}</GroupLabel>
          ) : null}
          <div
            data-confirm-row={question.number}
            className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2 py-1.5 text-sm leading-relaxed"
          >
            <span className="text-muted-foreground tabular-nums">{question.number}</span>
            <span className="min-w-0 text-muted-foreground">
              <InlineText text={question.text} />
            </span>
            <Explanation question={question} render={renderExplanation} />
          </div>
        </Fragment>
      ))}
      {endedElsewhere ? (
        <div className="ms-7 text-xs text-muted-foreground">{gt`No answer needed any more`}</div>
      ) : null}
    </div>
  );
}

function AnswerableConfirmBlock({
  questions,
  threadKey,
  messageId,
  renderExplanation,
}: {
  questions: ReadonlyArray<ConfirmQuestion>;
  threadKey: string;
  messageId: string;
  renderExplanation: RenderExplanation;
}) {
  const gt = useGT();
  const held = useHeldAnswersStore((state) => state.heldFor(threadKey, messageId));
  const [active, setActive] = useState<number | null>(null);
  const [editing, setEditing] = useState<{ number: number; option: number } | null>(null);
  const [noteOpen, setNoteOpen] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const advanceTimerRef = useRef<number | null>(null);
  // Set once an edit or note is kept or dropped, so the blur its removal can fire does nothing.
  const fieldSettledRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels a pending move to the next question when the block unmounts
  useEffect(
    () => () => {
      if (advanceTimerRef.current !== null) window.clearTimeout(advanceTimerRef.current);
    },
    [],
  );

  const questionOf = (number: number) => questions.find((question) => question.number === number);
  const change = (update: (current: HeldAnswers) => HeldAnswers) =>
    useHeldAnswersStore.getState().update(threadKey, messageId, questions, update);
  const latestHeld = () => useHeldAnswersStore.getState().heldFor(threadKey, messageId);
  const rowOf = (number: number) =>
    rootRef.current?.querySelector<HTMLElement>(`[data-confirm-row="${number}"]`) ?? null;
  const optionButtons = (row: HTMLElement | null) => [
    ...(row?.querySelectorAll<HTMLElement>("[data-confirm-option] > button[aria-pressed]") ?? []),
  ];
  const shownLabel = (question: ConfirmQuestion, option: ConfirmOption) =>
    question.kind === "yes-no" ? (option.reply === "yes" ? gt`Yes` : gt`No`) : option.label;

  const focusQuestion = (number: number, place: FocusPlace) => {
    flushSync(() => setActive(number));
    const row = rowOf(number);
    const answerField = row?.querySelector<HTMLElement>("[data-confirm-answer]");
    if (answerField) {
      answerField.focus();
      return;
    }
    const buttons = optionButtons(row);
    const target =
      place === "last"
        ? buttons.at(-1)
        : place === "selected"
          ? (buttons.find((button) => button.getAttribute("aria-pressed") === "true") ?? buttons[0])
          : buttons[0];
    target?.focus();
  };

  const scheduleAdvance = (number: number) => {
    if (advanceTimerRef.current !== null) window.clearTimeout(advanceTimerRef.current);
    advanceTimerRef.current = window.setTimeout(() => {
      advanceTimerRef.current = null;
      if (!rowOf(number)?.contains(document.activeElement)) return;
      const next = nextUnansweredQuestion(questions, latestHeld(), number);
      if (next !== null) focusQuestion(next, "selected");
    }, ADVANCE_DELAY_MS);
  };

  const pick = (question: ConfirmQuestion, optionIndex: number) => {
    change((current) => toggleHeldPick(question, current, optionIndex));
    if (!question.multiple && latestHeld()[question.number]?.picks.includes(optionIndex)) {
      scheduleAdvance(question.number);
    }
  };

  const startEdit = (number: number, option: number) => {
    fieldSettledRef.current = false;
    flushSync(() => {
      setNoteOpen(null);
      setEditing({ number, option });
      setActive(number);
    });
    const input = rowOf(number)?.querySelector<HTMLInputElement>("input[data-confirm-field]");
    input?.focus();
    input?.select();
  };

  const finishEdit = (value: string | null, refocus: boolean) => {
    if (!editing || fieldSettledRef.current) return;
    fieldSettledRef.current = true;
    const { number, option } = editing;
    const question = questionOf(number);
    const finish = () => {
      if (question && value !== null) {
        const unchanged = value.trim() === shownLabel(question, question.options[option]!);
        change((current) => editHeldOption(question, current, option, unchanged ? "" : value));
      }
      setEditing(null);
    };
    if (!refocus) {
      finish();
      return;
    }
    flushSync(finish);
    optionButtons(rowOf(number))[option]?.focus();
  };

  const openNote = (number: number) => {
    fieldSettledRef.current = false;
    flushSync(() => {
      setEditing(null);
      setNoteOpen(number);
      setActive(number);
    });
    rowOf(number)?.querySelector<HTMLElement>("textarea[data-confirm-field]")?.focus();
  };

  const finishNote = (value: string | null, refocus: boolean) => {
    if (noteOpen === null || fieldSettledRef.current) return;
    fieldSettledRef.current = true;
    const number = noteOpen;
    const question = questionOf(number);
    const finish = () => {
      if (question && value !== null) change((current) => setHeldNote(question, current, value));
      setNoteOpen(null);
    };
    if (!refocus) {
      finish();
      return;
    }
    flushSync(finish);
    focusQuestion(number, "selected");
  };

  const send = () => {
    if (useHeldAnswersStore.getState().requestSend(threadKey)) return;
    focusComposerNear(rootRef.current);
  };

  const leaveFromEdge = (row: HTMLElement, backwards: boolean) => {
    // Tab's default runs from the focused element, so focusing the edge lets it leave the block.
    const stops = [
      ...row.querySelectorAll<HTMLElement>(
        "[data-confirm-answer], [data-confirm-option] > button[aria-pressed]",
      ),
    ];
    (backwards ? stops[0] : stops.at(-1))?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (!(event.target instanceof HTMLElement)) return;
    const target = event.target;
    if (target.closest("[data-confirm-field], [data-confirm-explanation]")) return;
    const row = target.closest<HTMLElement>("[data-confirm-row]");
    const question = row ? questionOf(Number(row.dataset.confirmRow)) : undefined;
    if (!row || !question) return;
    const position = questions.indexOf(question);
    const optionElement = target.closest<HTMLElement>("[data-confirm-option]");
    const optionIndex = optionElement ? Number(optionElement.dataset.confirmOption) : null;
    const horizontal = question.kind === "yes-no";

    if (event.key === "Tab") {
      const next = questions[position + (event.shiftKey ? -1 : 1)];
      if (next) {
        event.preventDefault();
        focusQuestion(next.number, "selected");
      } else {
        leaveFromEdge(row, event.shiftKey);
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const sibling = !horizontal && optionIndex !== null && optionButtons(row)[optionIndex + step];
      if (sibling) {
        sibling.focus();
        return;
      }
      const next = questions[position + step];
      if (next) focusQuestion(next.number, step > 0 ? "first" : "last");
      return;
    }
    if (event.key === "Enter") {
      // Enter would otherwise click the focused option; Shift+Enter neither picks nor sends.
      event.preventDefault();
      if (!event.shiftKey) send();
      return;
    }
    if (optionIndex === null) return;
    if (horizontal && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      optionButtons(row)[optionIndex + (event.key === "ArrowRight" ? 1 : -1)]?.focus();
      return;
    }
    if (/^[1-9]$/.test(event.key)) {
      event.preventDefault();
      const digitIndex = Number(event.key) - 1;
      if (!event.repeat && digitIndex < question.options.length) pick(question, digitIndex);
      return;
    }
    if (event.key === "e" || event.key === "E") {
      event.preventDefault();
      startEdit(question.number, optionIndex);
      return;
    }
    if (event.key === "n" || event.key === "N") {
      event.preventDefault();
      openNote(question.number);
    }
  };

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) {
      return;
    }
    setActive(null);
  };

  const handleFieldKeyDown = (
    event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
    finish: (value: string | null, refocus: boolean) => void,
  ) => {
    if (event.nativeEvent.isComposing) return;
    if (
      event.key === "Enter" &&
      !(event.currentTarget instanceof HTMLTextAreaElement && event.shiftKey)
    ) {
      event.preventDefault();
      finish(event.currentTarget.value, true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      finish(null, true);
    }
  };

  const indicator = (question: ConfirmQuestion, selected: boolean) =>
    question.multiple ? (
      <CheckboxMark checked={selected} variant="contrast" />
    ) : (
      <OptionRadio checked={selected} />
    );

  const renderOption = (
    question: ConfirmQuestion,
    option: ConfirmOption,
    index: number,
    answer: HeldAnswer | undefined,
  ) => {
    const selected = answer?.picks.includes(index) ?? false;
    const edit = answer?.edits[index];
    const label = edit ?? shownLabel(question, option);
    if (editing?.number === question.number && editing.option === index) {
      return (
        <div key={index} className="flex w-full items-center gap-2.5 py-1 ps-2 sm:ps-1.5">
          <span className="flex h-5 shrink-0 items-center">{indicator(question, selected)}</span>
          <div className="min-w-0 flex-1">
            <Input
              data-confirm-field
              size="sm"
              defaultValue={label}
              aria-label={gt`Edit option ${{ number: index + 1 }}`}
              onKeyDown={(event) => handleFieldKeyDown(event, finishEdit)}
              onBlur={(event) => finishEdit(event.currentTarget.value, false)}
            />
          </div>
        </div>
      );
    }
    const marks = [
      option.suggested ? gt`my pick` : null,
      edit !== undefined ? gt({ context: "mark on an answer the user rewrote" })`edited` : null,
    ].filter((mark) => mark !== null);
    return (
      <div
        key={index}
        data-confirm-option={index}
        className={cn(
          "group/option flex min-w-0 items-center",
          question.kind !== "yes-no" && "w-full",
        )}
        // Focus moves in the click instead: moving it on press collapses the question that had it,
        // which shifts this row out from under the pointer before the click lands.
        onMouseDown={(event) => event.preventDefault()}
      >
        <ComposerOptionRow
          indicator={question.multiple ? "checkbox" : "radio"}
          selected={selected}
          disabled={false}
          label={plainText(label)}
          description={marks.length > 0 ? marks.join(" · ") : undefined}
          shortcutDigit={active === question.number && index < MAX_DIGIT_OPTIONS ? index + 1 : null}
          className="text-start"
          onClick={() => {
            optionButtons(rowOf(question.number))[index]?.focus();
            pick(question, index);
          }}
        />
        <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 ease-out group-focus-within/option:opacity-100 group-hover/option:opacity-100 pointer-coarse:opacity-100 motion-reduce:transition-none">
          {edit !== undefined ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              tabIndex={-1}
              aria-label={gt`Undo edit`}
              title={gt`Undo edit`}
              onClick={() => change((current) => editHeldOption(question, current, index, ""))}
            >
              <Undo2Icon />
            </Button>
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            tabIndex={-1}
            aria-label={gt`Edit option`}
            title={gt`Edit option`}
            onClick={() => startEdit(question.number, index)}
          >
            <PencilIcon />
          </Button>
        </span>
      </div>
    );
  };

  const renderNote = (question: ConfirmQuestion, answer: HeldAnswer | undefined) => {
    if (noteOpen === question.number) {
      return (
        <div className="mt-1.5">
          <Textarea
            data-confirm-field
            size="sm"
            rows={2}
            defaultValue={answer?.note ?? ""}
            placeholder={gt`A note for the agent on this answer`}
            aria-label={gt`Note on question ${{ number: question.number }}`}
            onKeyDown={(event) => handleFieldKeyDown(event, finishNote)}
            onBlur={(event) => finishNote(event.currentTarget.value, false)}
          />
          <div className="mt-1 text-2xs text-muted-foreground">
            {gt`Enter keeps the note · Esc closes`}
          </div>
        </div>
      );
    }
    if (answer?.note) {
      return (
        <div className="mt-0.5 flex min-h-7 items-center gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 wrap-anywhere">{gt`Note: ${{ note: answer.note }}`}</span>
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            tabIndex={-1}
            onClick={() => openNote(question.number)}
          >
            {gt({ context: "verb, edits the user's note on an answer" })`Change`}
          </Button>
        </div>
      );
    }
    if (active !== question.number) return null;
    return (
      <div className="mt-0.5 flex min-h-7 items-center">
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          tabIndex={-1}
          onClick={() => openNote(question.number)}
        >
          {gt`Add note`}
        </Button>
      </div>
    );
  };

  const renderCollapsed = (question: ConfirmQuestion, answer: HeldAnswer | undefined) => {
    const picks = answer?.picks ?? [];
    const first = picks[0];
    const summary =
      question.kind === "open"
        ? (answer?.text?.trim() ?? "")
        : first === undefined
          ? ""
          : (answer?.edits[first] ?? shownLabel(question, question.options[first]!));
    return (
      <>
        <button
          type="button"
          className="group/done grid w-full cursor-pointer grid-cols-[1.25rem_minmax(0,1fr)_auto] items-baseline gap-x-2 rounded-md text-start text-sm leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
          onFocus={() => focusQuestion(question.number, "selected")}
          onClick={() => focusQuestion(question.number, "selected")}
        >
          <span className="text-muted-foreground tabular-nums">{question.number}</span>
          <span className="min-w-0 text-muted-foreground/70 transition-colors duration-150 ease-out group-hover/done:text-foreground motion-reduce:transition-none">
            <InlineText text={question.text} />
          </span>
          <span className="max-w-75 min-w-0 ps-2 text-end font-medium wrap-anywhere text-foreground">
            <InlineText text={summary} />
            {picks.length > 1 ? (
              <span className="ms-1 font-normal whitespace-nowrap text-muted-foreground tabular-nums">
                {`+${picks.length - 1}`}
              </span>
            ) : null}
          </span>
        </button>
        {answer?.note ? (
          <div className="ms-7 mt-0.5 text-xs wrap-anywhere text-muted-foreground">
            {gt`Note: ${{ note: answer.note }}`}
          </div>
        ) : null}
      </>
    );
  };

  const renderExpanded = (question: ConfirmQuestion, answer: HeldAnswer | undefined) => (
    <div className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2 text-sm leading-relaxed">
      <span className="text-muted-foreground tabular-nums group-focus-within/question:text-foreground">
        {question.number}
      </span>
      <span className="min-w-0 text-foreground/90">
        <InlineText text={question.text} />
        {question.multiple ? <span className="text-muted-foreground"> {gt`Pick any`}</span> : null}
      </span>
      <Explanation question={question} render={renderExplanation} />
      <div className="col-start-2 mt-1 min-w-0">
        {question.kind === "open" ? (
          <Input
            data-confirm-answer
            size="sm"
            value={answer?.text ?? ""}
            placeholder={gt`Type your answer`}
            aria-label={gt`Answer to question ${{ number: question.number }}`}
            onChange={(event) =>
              change((current) => setHeldText(question, current, event.currentTarget.value))
            }
          />
        ) : (
          <div
            role="group"
            aria-label={gt`Answers to question ${{ number: question.number }}`}
            className={cn(
              "min-w-0",
              question.kind === "yes-no" ? "flex flex-wrap gap-1" : "flex flex-col",
            )}
          >
            {question.options.map((option, index) => renderOption(question, option, index, answer))}
          </div>
        )}
        {renderNote(question, answer)}
      </div>
    </div>
  );

  const hintQuestion = questionOf(active ?? questions[0]?.number ?? 0);
  const digitCount = Math.min(MAX_DIGIT_OPTIONS, hintQuestion?.options.length ?? 0);

  return (
    <div
      ref={rootRef}
      role="group"
      aria-label={gt`Questions from the agent`}
      className="group/confirm mt-4 border-t border-border/60"
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
    >
      {questions.map((question, position) => {
        const answer = held[question.number];
        const expanded =
          !isQuestionAnswered(question, answer) ||
          active === question.number ||
          noteOpen === question.number ||
          editing?.number === question.number;
        return (
          <Fragment key={question.number}>
            {questions[position - 1]?.groupLabel !== question.groupLabel ? (
              <GroupLabel>{question.groupLabel}</GroupLabel>
            ) : null}
            <div
              data-confirm-row={question.number}
              data-confirm-state={expanded ? "open" : "answered"}
              className="group/question py-1.5"
              onFocus={() => setActive(question.number)}
            >
              {expanded ? renderExpanded(question, answer) : renderCollapsed(question, answer)}
            </div>
          </Fragment>
        );
      })}
      <div
        aria-hidden
        data-confirm-hints
        className="mt-0.5 flex h-7 items-center gap-3.5 overflow-hidden text-xs whitespace-nowrap text-muted-foreground opacity-0 transition-opacity duration-150 ease-out group-focus-within/confirm:opacity-100 motion-reduce:transition-none"
      >
        {digitCount > 0 ? (
          <span className="flex items-center gap-1">
            <Kbd>1</Kbd>
            {digitCount > 1 ? (
              <>
                {"–"}
                <Kbd>{digitCount}</Kbd>
              </>
            ) : null}
            <span className="ms-0.5">{gt({
              context: "keyboard hint, picks an answer",
            })`pick`}</span>
          </span>
        ) : null}
        {digitCount > 0 ? (
          <span className="flex items-center gap-1">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd>
            <span className="ms-0.5">
              {gt({ context: "keyboard hint, moves between answers" })`move`}
            </span>
          </span>
        ) : null}
        <span className="flex items-center gap-1">
          <Kbd>Tab</Kbd>
          <span className="ms-0.5">
            {gt({ context: "keyboard hint, goes to the next question" })`next`}
          </span>
        </span>
        {digitCount > 0 ? (
          <>
            <span className="flex items-center gap-1">
              <Kbd>E</Kbd>
              <span className="ms-0.5">
                {gt({ context: "keyboard hint, edits an answer" })`edit`}
              </span>
            </span>
            <span className="flex items-center gap-1">
              <Kbd>N</Kbd>
              <span className="ms-0.5">
                {gt({ context: "keyboard hint, adds a note to an answer" })`note`}
              </span>
            </span>
          </>
        ) : null}
        <span className="flex items-center gap-1">
          <Kbd>Enter</Kbd>
          <span className="ms-0.5">
            {gt({ context: "keyboard hint, sends every answer" })`send all`}
          </span>
        </span>
      </div>
    </div>
  );
}
