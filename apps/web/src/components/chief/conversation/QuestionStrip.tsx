import type { ChiefCard, ChiefCardOption } from "@t3tools/contracts/chief";
import type { TimestampFormat, SidebarProfile } from "@t3tools/contracts/settings";
import { matchAnswer } from "@t3tools/shared/chief/answerMatch";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, ClockIcon, TriangleAlertIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { flushSync } from "react-dom";

import { ComposerBanner } from "~/components/chat/ComposerBanner";
import { ComposerOptionRow } from "~/components/chat/ComposerOptionRow";
import { PROFILE_ICON_COLORS, PROFILE_ICONS } from "~/components/sidebar/profiles/profileLook";
import { Button } from "~/components/ui/button";
import { isEditableFocused } from "~/lib/editableFocus";
import { isElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { formatDayAwareTimestamp, formatUpcomingTimestamp } from "~/timestampFormat";

import { LaterMenu } from "./LaterMenu";

// Ignore the second press of a double click after advancing to another question.
const SETTLE_MS = 500;
const BUTTON_LABEL_LIMIT = 24;
const OPEN_LAYERS =
  '[role="dialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]';

type Answer = { kind: "option"; optionKey: string } | { kind: "you-decide" };
type Request = { kind: "answer"; answer: Answer } | { kind: "later"; until: string };
type Send = { state: "sending" | "sent" | "failed"; request: Request };
export type WorkspaceLook = Pick<SidebarProfile, "name" | "icon" | "iconColor">;

const answerId = (answer: Answer) =>
  answer.kind === "option" ? `option:${answer.optionKey}` : "you-decide";

const leadsTo = ({ label, means }: ChiefCardOption) =>
  means.filter((meaning) => meaning.trim() !== label.trim()).join(" ");

// Focus moves to the message box on keydown, where a held key would go on typing, even after the
// strip has closed.
function swallowRepeats(ownerDocument: Document, key: string) {
  const listener = (event: KeyboardEvent) => {
    if (event.key !== key) return;
    if (event.type === "keydown" && event.repeat) {
      event.preventDefault();
      return;
    }
    ownerDocument.removeEventListener("keydown", listener, true);
    ownerDocument.removeEventListener("keyup", listener, true);
  };
  ownerDocument.addEventListener("keydown", listener, true);
  ownerDocument.addEventListener("keyup", listener, true);
}

export function WorkspaceMark({
  workspace,
  showName = false,
}: {
  workspace: WorkspaceLook | undefined;
  showName?: boolean;
}) {
  if (!workspace) return null;
  const Icon = PROFILE_ICONS[workspace.icon];
  return (
    <>
      <Icon
        aria-hidden
        className={cn("size-3.5 shrink-0", PROFILE_ICON_COLORS[workspace.iconColor])}
      />
      <span className={showName ? "text-muted-foreground text-xs wrap-anywhere" : "sr-only"}>
        {workspace.name}
      </span>
    </>
  );
}

export function NotSent({ onRetry }: { onRetry: () => void }) {
  const gt = useGT();
  return (
    <div className="flex items-center gap-2 pt-2 text-foreground text-sm">
      <TriangleAlertIcon aria-hidden className="size-4 shrink-0" />
      <span role="alert">{gt`Not sent`}</span>
      <Button size="sm" variant="secondary" onClick={onRetry}>
        {gt`Try again`}
      </Button>
    </div>
  );
}

export function QuestionStrip({
  card,
  index,
  total,
  typed,
  confirmsTyped = false,
  onStopConfirmingTyped,
  onAnswer,
  onLater,
  onOpenList,
  onStep,
  workspace,
  timestampFormat = "locale",
  onFocusMessageBox,
}: {
  card: ChiefCard;
  index: number;
  total: number;
  typed: string;
  /** The typed line was sent once, and is an answer only when it is sent again. */
  confirmsTyped?: boolean;
  onStopConfirmingTyped?: () => void;
  onAnswer: (answer: Answer) => Promise<void>;
  onLater: (until: string) => Promise<void>;
  onOpenList: () => void;
  onStep: (by: 1 | -1) => void;
  workspace?: WorkspaceLook | undefined;
  timestampFormat?: TimestampFormat;
  onFocusMessageBox?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const ownerDocument = useOwnerWindow().document;
  const textId = useId();
  const answerRef = useRef<HTMLButtonElement>(null);
  const shownAt = useRef<{ id: string; at: number } | null>(null);
  const [shownCard, setShownCard] = useState(card.id);
  const [picked, setPicked] = useState<{ key: string; typed: string } | null>(null);
  const [pressed, setPressed] = useState<string | null>(null);
  // Kept by card, so a send that fails after the person stepped away still shows on its question.
  const [sends, setSends] = useState<ReadonlyMap<string, Send>>(() => new Map());

  if (shownCard !== card.id) {
    setShownCard(card.id);
    setPicked(null);
    setPressed(null);
    setSends((current) => new Map([...current].filter(([, send]) => send.state !== "sent")));
  } else if (picked && picked.typed !== typed) {
    setPicked(null);
    setPressed(null);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the settle clock once a different question is on screen
  useLayoutEffect(() => {
    shownAt.current = { id: card.id, at: Date.now() };
  }, [card.id]);

  const current = sends.get(card.id);
  const pending = current && current.state !== "failed" ? current.request : null;
  const asRows =
    card.options.length > 2 ||
    card.options.some((option) => option.label.length > BUTTON_LABEL_LIMIT);
  const match = picked && !confirmsTyped ? null : matchAnswer(card.options, typed);
  const selected = match?.kind === "option" ? match.key : (picked?.key ?? null);
  const automatic = card.irreversible ? null : card.otherwise;
  const automaticTime = automatic
    ? formatUpcomingTimestamp(automatic.at, timestampFormat, undefined, undefined, m)
    : "";
  const past = card.status === "acted";
  const askedTime = formatDayAwareTimestamp(card.askedAt, timestampFormat, undefined, undefined, m);
  const labelOf = (answer: Answer) =>
    answer.kind === "you-decide"
      ? gt`You decide`
      : (card.options.find((option) => option.key === answer.optionKey)?.label ?? "");
  const confirmLabel = (label: string) => gt`Confirm: ${{ label }}`;
  const typedAnswer: Answer | null =
    match?.kind === "option" ? { kind: "option", optionKey: match.key } : match;
  const armed = confirmsTyped && typedAnswer ? answerId(typedAnswer) : pressed;
  const setArmed = (id: string | null) => {
    setPressed(id);
    onStopConfirmingTyped?.();
  };
  const armedLook = card.irreversible ? "destructive" : "default";
  const settled = () =>
    shownAt.current?.id === card.id && Date.now() - shownAt.current.at >= SETTLE_MS;

  const send = (request: Request) => {
    if (current?.state === "sending") return;
    const cardId = card.id;
    const record = (state: Send["state"]) =>
      setSends((all) => new Map(all).set(cardId, { state, request }));
    record("sending");
    const done = request.kind === "answer" ? onAnswer(request.answer) : onLater(request.until);
    done.then(
      () => record("sent"),
      () => record("failed"),
    );
  };
  const press = (answer: Answer, clicks: number) => {
    if (!settled()) return;
    if (card.irreversible) {
      if (armed !== answerId(answer)) {
        setArmed(answerId(answer));
        return;
      }
      // The second half of a double click is not a second press.
      if (clicks > 1) return;
    }
    setArmed(null);
    send({ kind: "answer", answer });
    onFocusMessageBox?.();
  };
  const pick = (key: string) => {
    if (!settled()) return;
    setPicked({ key, typed });
    setArmed(null);
  };

  const onDigit = useEffectEvent((event: KeyboardEvent) => {
    if (pending || event.defaultPrevented || event.repeat) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (isInSideChatPane(target) || isEditableFocused(target)) return;
    if (isElementOfAnyWindow(target) && target.closest(OPEN_LAYERS)) return;
    if (!settled()) return;
    const option = card.options[Number(event.key) - 1];
    if (!option) return;
    event.preventDefault();
    if (!asRows) {
      swallowRepeats(ownerDocument, event.key);
      press({ kind: "option", optionKey: option.key }, 0);
      return;
    }
    flushSync(() => pick(option.key));
    answerRef.current?.focus();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a document keydown listener for digit shortcuts
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onDigit(event);
    ownerDocument.addEventListener("keydown", listener);
    return () => ownerDocument.removeEventListener("keydown", listener);
  }, [ownerDocument]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Menus and the calendar are portals: their keys bubble here but are theirs.
    if (!isElementOfAnyWindow(event.target) || !event.currentTarget.contains(event.target)) return;
    if (card.irreversible && event.repeat && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setArmed(null);
      onFocusMessageBox?.();
      return;
    }
    if (total < 2 || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    event.preventDefault();
    // The pressed control may not exist on the next question; focus must stay in the strip.
    event.currentTarget.focus();
    onStep(event.key === "ArrowLeft" ? -1 : 1);
  };

  const optionButton = (item: ChiefCardOption, position: number) => {
    const answer: Answer = { kind: "option", optionKey: item.key };
    const lit = match?.kind === "option" && match.key === item.key;
    const isArmed = armed === answerId(answer);
    return (
      <Button
        key={item.key}
        size="sm-multiline"
        className="max-w-full"
        variant={isArmed ? armedLook : lit ? "default" : "secondary"}
        aria-pressed={lit}
        aria-describedby={leadsTo(item) ? `${textId}-${position}` : undefined}
        aria-keyshortcuts={String(position)}
        onClick={(event) => press(answer, event.detail)}
      >
        <span aria-hidden className="text-xs tabular-nums opacity-60">
          {position}
        </span>
        <span className="min-w-0 wrap-anywhere">
          {isArmed ? confirmLabel(item.label) : item.label}
        </span>
        {automatic?.optionKey === item.key ? <ByItself time={automaticTime} past={past} /> : null}
      </Button>
    );
  };

  const youDecide: Answer = { kind: "you-decide" };
  const youDecideArmed = armed === answerId(youDecide);
  const rowsArmed = selected !== null && armed === `option:${selected}`;

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root density="spacious">
        <div
          role="group"
          aria-labelledby={textId}
          tabIndex={-1}
          onKeyDown={onKeyDown}
          // Read by the composer's type-to-focus, which then leaves these digits alone.
          data-pending-user-input-options={pending ? undefined : card.options.length}
          className="flex min-w-0 flex-col gap-1 rounded-md outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <div className="flex min-h-6 min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
            <WorkspaceMark workspace={workspace} />
            <span className="min-w-0 truncate">{card.from}</span>
            <span aria-hidden>·</span>
            <span className="shrink-0 tabular-nums">{gt`asked ${{ time: askedTime }}`}</span>
            {total > 1 ? (
              <Button size="xs" variant="ghost-muted" className="ms-auto" onClick={onOpenList}>
                {gt`${{ position: index + 1 }} of ${{ total }}`}
                <ChevronDownIcon />
              </Button>
            ) : null}
          </div>
          <p id={textId} className="font-medium text-foreground text-sm wrap-anywhere">
            {card.text}
          </p>
          <p className="text-muted-foreground text-sm leading-normal wrap-anywhere">{card.why}</p>
          {pending ? null : (
            <span role="status" className="sr-only">
              {confirmsTyped && typedAnswer ? confirmLabel(labelOf(typedAnswer)) : null}
            </span>
          )}
          {pending ? (
            <p role="status" className="flex items-center gap-1.5 pt-2 text-foreground text-sm">
              {pending.kind === "answer" ? (
                <>
                  <CheckIcon aria-hidden className="size-4 shrink-0" />
                  {labelOf(pending.answer)}
                </>
              ) : (
                <>
                  <ClockIcon aria-hidden className="size-4 shrink-0" />
                  {gt({ context: "put a question off" })`Later`}
                  {" · "}
                  {formatUpcomingTimestamp(pending.until, timestampFormat, undefined, undefined, m)}
                </>
              )}
            </p>
          ) : (
            <>
              {current?.state === "failed" ? (
                <NotSent
                  onRetry={() => {
                    send(current.request);
                    onFocusMessageBox?.();
                  }}
                />
              ) : null}
              {asRows ? (
                <div className="-ms-1.5 pt-1">
                  {card.options.map((item, position) => {
                    const isAutomatic = automatic?.optionKey === item.key;
                    const Icon = past ? CheckIcon : ClockIcon;
                    return (
                      <ComposerOptionRow
                        key={item.key}
                        indicator="radio"
                        selected={selected === item.key}
                        disabled={false}
                        label={item.label}
                        description={[
                          isAutomatic
                            ? past
                              ? gt`Since ${{ time: automaticTime }}`
                              : gt`By itself: ${{ time: automaticTime }}`
                            : "",
                          leadsTo(item),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                        descriptionIcon={
                          isAutomatic ? <Icon aria-hidden className="size-3 shrink-0" /> : undefined
                        }
                        shortcutDigit={position + 1}
                        className="text-start wrap-anywhere pointer-coarse:min-h-11"
                        onClick={() => pick(item.key)}
                      />
                    );
                  })}
                </div>
              ) : (
                card.options.map((item, position) =>
                  leadsTo(item) ? (
                    <p
                      key={item.key}
                      className="text-muted-foreground text-sm leading-normal wrap-anywhere"
                    >
                      <span className="font-medium text-foreground">{item.label}</span>
                      {" · "}
                      <span id={`${textId}-${position + 1}`}>{leadsTo(item)}</span>
                    </p>
                  ) : null,
                )
              )}
              <div className="flex flex-wrap items-center gap-1.5 pt-2">
                {asRows ? (
                  <Button
                    ref={answerRef}
                    size="sm-multiline"
                    className="max-w-full"
                    variant={rowsArmed ? armedLook : "default"}
                    disabled={selected === null}
                    onClick={(event) => {
                      if (selected === null) return;
                      press({ kind: "option", optionKey: selected }, event.detail);
                    }}
                  >
                    <span className="min-w-0 wrap-anywhere">
                      {rowsArmed
                        ? confirmLabel(labelOf({ kind: "option", optionKey: selected }))
                        : gt({ context: "button that sends the chosen option" })`Answer`}
                    </span>
                  </Button>
                ) : (
                  card.options.map((item, position) => optionButton(item, position + 1))
                )}
                <span className="flex max-w-full flex-wrap items-center gap-1.5 sm:ms-auto">
                  <Button
                    size="sm"
                    variant={
                      youDecideArmed
                        ? armedLook
                        : match?.kind === "you-decide"
                          ? "default"
                          : "ghost-muted"
                    }
                    aria-pressed={match?.kind === "you-decide"}
                    onClick={(event) => press(youDecide, event.detail)}
                  >
                    {youDecideArmed ? confirmLabel(gt`You decide`) : gt`You decide`}
                  </Button>
                  <LaterMenu
                    onLater={(until) => {
                      // The menu has to be gone first, or its focus trap takes focus back.
                      flushSync(() => send({ kind: "later", until }));
                      onFocusMessageBox?.();
                    }}
                    timestampFormat={timestampFormat}
                  />
                </span>
              </div>
            </>
          )}
        </div>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function ByItself({ time, past }: { time: string; past: boolean }) {
  const gt = useGT();
  const Icon = past ? CheckIcon : ClockIcon;
  return (
    <span className="ms-0.5 inline-flex items-center gap-1.5 font-normal text-xs tabular-nums opacity-75">
      <Icon aria-hidden className="size-3" />
      <span className="sr-only">{gt`by itself`}, </span>
      {past ? gt`since ${{ time }}` : time}
    </span>
  );
}
