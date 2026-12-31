import type {
  PendingInboxAnswer,
  PendingInboxItem,
  PendingInboxPrompt,
  PendingInboxQuestion,
} from "@t3tools/contracts/pendingRequestInbox";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  CircleCheckIcon,
  CircleIcon,
  SquareCheckIcon,
  SquareIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { APP_BASE_NAME } from "~/branding";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";
import {
  buildAnswer,
  canSend,
  cardMode,
  isOptionSelected,
  toggleOption,
  type PanelCardState,
  type PanelDecision,
  type PanelDraft,
} from "./pendingPanel.logic";

const approvalKindLabels = {
  command: msg({ context: "noun, shell command awaiting approval" })`Command`,
  "file-change": msg("File change"),
  "file-read": msg("File to read"),
  permission: msg("Permission request"),
  "mcp-elicitation": msg("App access request"),
} satisfies Record<Extract<PendingInboxPrompt, { type: "approval" }>["requestKind"], unknown>;

const decisionLabels = {
  accept: msg({ context: "verb, approves an agent's request" })`Allow`,
  decline: msg({ context: "verb, refuses an agent's request" })`Deny`,
} satisfies Record<PanelDecision, unknown>;

export function PendingPanelCard({
  item,
  card,
  onSubmit,
}: {
  item: PendingInboxItem;
  card: PanelCardState | undefined;
  onSubmit: (item: PendingInboxItem, answer: PendingInboxAnswer) => void;
}) {
  const m = useMessages();
  const [draft, setDraft] = useState<PanelDraft>({});
  const mode = card?.status === "notAnswerable" ? "answer-in-rucode" : cardMode(item);
  const sending = card?.status === "sending";
  const settled = card?.status === "answered" || card?.status === "answeredInRucode";
  const { prompt } = item;
  let selection = "";
  if (card?.status === "answered") {
    if (card.decision) {
      selection = m(decisionLabels[card.decision]);
    } else if (prompt.type === "questions") {
      selection = prompt.questions
        .flatMap((question) =>
          question.options
            .filter((option) => isOptionSelected(draft, question, option.value))
            .map((option) => option.label),
        )
        .join(" · ");
    }
  }

  const tapOption = (question: PendingInboxQuestion, optionValue: string) => {
    const next = toggleOption(draft, question, optionValue);
    setDraft(next);
    if (mode !== "one-tap") return;
    const answer = buildAnswer(item, next);
    if (answer !== null) onSubmit(item, answer);
  };

  const send = () => {
    const answer = buildAnswer(item, draft);
    if (answer !== null) onSubmit(item, answer);
  };

  return (
    <article
      className="flex flex-col gap-3 py-5 [&_button]:min-h-11"
      aria-label={`${item.projectName} · ${item.threadTitle}`}
    >
      <div className="flex min-w-0 items-baseline gap-1.5 text-sm">
        <span className="shrink-0 text-secondary-label" dir={textDirection(item.projectName)}>
          {item.projectName}
        </span>
        <span aria-hidden className="text-secondary-label">
          ·
        </span>
        <span className="min-w-0 truncate text-foreground" dir={textDirection(item.threadTitle)}>
          {item.threadTitle}
        </span>
      </div>

      <div className="grid grid-cols-1">
        {/* Reserve the prompt's space so a second tap can't hit a card that moved up. */}
        <div
          className={cn(
            "col-start-1 row-start-1 flex min-w-0 flex-col gap-3",
            settled && "invisible",
          )}
          inert={settled}
        >
          {prompt.type === "approval" ? (
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">
                {m(approvalKindLabels[prompt.requestKind])}
              </span>
              <p
                className="font-mono whitespace-pre-wrap text-base wrap-anywhere text-foreground"
                dir={textDirection(prompt.prompt)}
              >
                {prompt.prompt}
              </p>
              {prompt.reason ? (
                <p
                  className="whitespace-pre-wrap text-sm wrap-anywhere text-muted-foreground"
                  dir={textDirection(prompt.reason)}
                >
                  {prompt.reason}
                </p>
              ) : null}
            </div>
          ) : (
            prompt.questions.map((question) => (
              <section key={question.id} className="flex flex-col gap-2">
                <div className="flex flex-col gap-0.5">
                  {question.header ? (
                    <span
                      className="text-xs font-medium text-muted-foreground"
                      dir={textDirection(question.header)}
                    >
                      {question.header}
                    </span>
                  ) : null}
                  <p
                    className="whitespace-pre-wrap text-base wrap-anywhere text-foreground"
                    dir={textDirection(question.question)}
                  >
                    {question.question}
                  </p>
                </div>
                {mode === "answer-in-rucode" ? null : (
                  <div className="flex flex-wrap gap-2 [&_button]:h-auto">
                    {question.options.map((option) => {
                      const selected = isOptionSelected(draft, question, option.value);
                      const marked = mode === "one-tap" ? sending && selected : selected;
                      return (
                        <Button
                          key={option.value}
                          size="xl"
                          variant="outline"
                          className="max-w-full"
                          disabled={sending}
                          aria-pressed={mode === "one-tap" ? undefined : selected}
                          data-pressed={marked ? "" : undefined}
                          onClick={() => tapOption(question, option.value)}
                        >
                          {mode === "one-tap" ? null : (
                            <OptionMark multiSelect={question.multiSelect} selected={selected} />
                          )}
                          <span className="flex min-w-0 flex-col py-1 text-start">
                            <span className="truncate" dir={textDirection(option.label)}>
                              {option.label}
                            </span>
                            {option.description ? (
                              <span
                                className="text-xs font-normal whitespace-normal wrap-anywhere text-muted-foreground"
                                dir={textDirection(option.description)}
                              >
                                {option.description}
                              </span>
                            ) : null}
                          </span>
                        </Button>
                      );
                    })}
                  </div>
                )}
              </section>
            ))
          )}

          <CardFooter
            item={item}
            card={card}
            mode={mode}
            draft={draft}
            onSend={send}
            onDecide={(decision) => onSubmit(item, { type: "decision", decision })}
          />
        </div>
        <div role="status" className="col-start-1 row-start-1 min-w-0 self-start">
          {settled ? (
            <StatusLine>
              <CheckIcon aria-hidden className="size-4 shrink-0" />
              {selection ? (
                <span className="truncate text-foreground" dir={textDirection(selection)}>
                  {selection}
                </span>
              ) : null}
              {selection ? <span aria-hidden>·</span> : null}
              <span className="shrink-0">
                {card.status === "answered" ? (
                  <T>Answered</T>
                ) : (
                  <T>
                    Answered in <Var>{APP_BASE_NAME}</Var>
                  </T>
                )}
              </span>
            </StatusLine>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function OptionMark({ multiSelect, selected }: { multiSelect: boolean; selected: boolean }) {
  if (multiSelect) return selected ? <SquareCheckIcon /> : <SquareIcon />;
  return selected ? <CircleCheckIcon /> : <CircleIcon />;
}

function CardFooter({
  item,
  card,
  mode,
  draft,
  onSend,
  onDecide,
}: {
  item: PendingInboxItem;
  card: PanelCardState | undefined;
  mode: ReturnType<typeof cardMode>;
  draft: PanelDraft;
  onSend: () => void;
  onDecide: (decision: PanelDecision) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const sending = card?.status === "sending";

  if (mode === "answer-in-rucode") {
    return (
      <StatusLine>
        <T>
          Answer in <Var>{APP_BASE_NAME}</Var>
        </T>
      </StatusLine>
    );
  }

  const notSent =
    card?.status === "notSent" ? (
      <StatusLine tone="warning">
        <TriangleAlertIcon aria-hidden className="size-4" />
        <T>Not sent. Tap to try again</T>
      </StatusLine>
    ) : null;

  if (mode === "approval") {
    const decision = card?.status === "sending" ? card.decision : null;
    return (
      <div className="flex flex-col gap-2">
        {notSent}
        <div className="flex flex-wrap gap-6">
          <Button
            size="xl"
            variant="outline"
            disabled={sending}
            data-pressed={decision === "decline" ? "" : undefined}
            onClick={() => onDecide("decline")}
          >
            {m(decisionLabels.decline)}
          </Button>
          <Button
            size="xl"
            variant="outline"
            disabled={sending}
            data-pressed={decision === "accept" ? "" : undefined}
            onClick={() => onDecide("accept")}
          >
            {m(decisionLabels.accept)}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {notSent}
      {mode === "select-and-send" ? (
        <div className="flex justify-end">
          <Button size="xl" disabled={sending || !canSend(item, draft)} onClick={onSend}>
            {gt({ context: "verb, sends the selected answers" })`Send`}
          </Button>
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        <T>
          Other answer? Use <Var>{APP_BASE_NAME}</Var>
        </T>
      </p>
    </div>
  );
}

function StatusLine({
  tone = "muted",
  children,
}: {
  tone?: "muted" | "warning";
  children: ReactNode;
}) {
  return (
    <p
      className={
        tone === "warning"
          ? "flex items-center gap-1.5 text-sm text-warning-foreground"
          : "flex items-center gap-1.5 text-sm text-muted-foreground"
      }
    >
      {children}
    </p>
  );
}
