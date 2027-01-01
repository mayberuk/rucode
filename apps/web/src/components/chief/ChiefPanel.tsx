import type { ReadyToTryItem } from "@t3tools/contracts/questionInbox";
import { isAtomCommandOutcomeUnknown } from "@t3tools/client-runtime/state/runtime";
import type { ChiefComingUp, ChiefDone } from "@t3tools/contracts/chief";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { ChevronDownIcon, MessageCircleQuestionIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS as ROW } from "../chat/threadDetailsPanelStyles";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { ChiefFold } from "./ChiefFold";
import { ReadyActions, useReadyVerdict } from "./conversation/ReadyActions";
import { ReadyPicture } from "./ReadyPicture";
import { ReadySteps } from "./ReadySteps";
import { TriedMark } from "./TriedMark";
import { timeOrDay } from "./usageLimits.logic";
import { UsageLimits } from "./UsageLimits";

const DONE_SHOWN = 8;

type UndoState =
  | "pending"
  | "failed"
  | { readonly awaitingSnapshot: ReadonlyArray<ChiefDone> | null };

interface ChiefPanelWork {
  readonly key: string;
  readonly title: string;
  /** One or two words, such as "Testing". */
  readonly state: string;
}

export interface ChiefPanelReady {
  readonly key: string;
  readonly title: string;
  /** Null for older work, which was saved without one. */
  readonly firstStep: string | null;
  /** The report's whole text, which can explain more than this one thing. */
  readonly how: string | null;
  readonly picture: string | null;
  readonly triedMark?: ReadyToTryItem["triedMark"];
  /** A later report of the same work starts unanswered. */
  readonly reportedAt: string;
}

interface ReadyHandlers {
  readonly onOpenReady: (key: string) => void;
  readonly onAnswerReady: (key: string, works: boolean, text?: string) => Promise<void>;
  /** Set for work that can't be sent back from here: says what is wrong in the work's own chat. */
  readonly onSayWhatIsWrong: (key: string) => (() => void) | undefined;
}

function Row({
  title,
  trailing,
  label,
  onPress,
}: {
  title: string;
  trailing?: ReactNode;
  label?: string;
  onPress: () => void;
}) {
  return (
    <ThreadDetailsControl
      variant="ghost"
      multiline
      aria-label={label}
      onClick={onPress}
      className="group/chief-item pointer-coarse:min-h-11"
    >
      <span
        dir="auto"
        className="line-clamp-1 min-w-0 flex-1 whitespace-normal wrap-anywhere text-foreground/90 group-focus-visible/chief-item:line-clamp-none"
      >
        {title}
      </span>
      {trailing}
    </ThreadDetailsControl>
  );
}

/** Opens in place, with one thing to try and a way to say how it went. */
export function ReadyItem({
  item,
  open,
  onToggle,
  onOpenReady,
  onAnswerReady,
  onSayWhatIsWrong,
}: { item: ChiefPanelReady; open: boolean; onToggle: () => void } & ReadyHandlers) {
  const verdict = useReadyVerdict((works, text) => onAnswerReady(item.key, works, text));
  const onNotQuite = onSayWhatIsWrong(item.key);
  const id = useId();
  return (
    <div className="flex flex-col">
      <ThreadDetailsControl
        variant="ghost"
        multiline
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={onToggle}
        className="items-start pointer-coarse:min-h-11"
      >
        <span className="min-w-0 flex-1 whitespace-normal">
          <span dir="auto" className="block wrap-anywhere text-foreground/90">
            {item.title}
          </span>
          {open || item.firstStep === null ? null : (
            <span
              dir="auto"
              className="mt-0.5 block text-xs font-normal wrap-anywhere text-muted-foreground"
            >
              {item.firstStep}
            </span>
          )}
          <TriedMark mark={item.triedMark} />
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn("mt-0.5 size-3.5 shrink-0 text-muted-foreground", !open && "-rotate-90")}
        />
      </ThreadDetailsControl>
      {open ? (
        <div id={id} className="flex flex-col gap-2.5 px-2.5 pt-0.5 pb-3">
          {item.picture ? (
            <ReadyPicture src={item.picture} title={item.title} className="h-32 w-24" />
          ) : null}
          <ReadySteps item={item} />
          <div className="-ms-px flex flex-col">
            <ReadyActions
              {...verdict}
              item={{ doneAt: null }}
              onOpen={() => onOpenReady(item.key)}
              {...(onNotQuite ? { onNotQuite } : {})}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Done rows and how each one's Undo is going. Call it where it outlives the list. */
export function useDoneRows({
  done,
  stale,
  onUndo,
}: {
  done: ReadonlyArray<ChiefDone> | null;
  stale: boolean;
  onUndo: (doneId: string) => Promise<void>;
}) {
  const gt = useGT();
  const [undos, setUndos] = useState<ReadonlyMap<string, UndoState>>(new Map());

  const markUndo = (id: string, state: UndoState | null) =>
    setUndos((previous) => {
      const next = new Map(previous);
      if (state === null) next.delete(id);
      else next.set(id, state);
      return next;
    });
  const undo = async (id: string) => {
    markUndo(id, "pending");
    try {
      await onUndo(id);
      markUndo(id, null);
    } catch (error) {
      markUndo(
        id,
        isAtomCommandOutcomeUnknown(AsyncResult.fail(error))
          ? { awaitingSnapshot: done }
          : "failed",
      );
    }
  };

  return (item: ChiefDone, when: string) => {
    const state = item.undo === "available" ? undos.get(item.id) : undefined;
    const failed = state === "failed";
    return (
      <li
        key={item.id}
        className="flex min-w-0 items-start gap-2 border border-transparent py-1.5 ps-2.5 pe-1"
      >
        <span className="min-w-0 flex-1">
          <span className="block wrap-anywhere leading-4.5 text-foreground/90">{item.title}</span>
          <span className="block text-pretty text-xs leading-4 text-muted-foreground tabular-nums">
            {when}
            {" · "}
            <span>{failed ? gt`Not undone` : item.undo === "done" ? gt`Undone` : item.why}</span>
          </span>
        </span>
        {item.undo === "available" ? (
          <Button
            size="xs"
            variant="ghost-muted"
            aria-label={
              failed ? gt`Try again: ${{ title: item.title }}` : gt`Undo: ${{ title: item.title }}`
            }
            disabled={
              stale ||
              state === "pending" ||
              (typeof state === "object" && state.awaitingSnapshot === done)
            }
            onClick={() => void undo(item.id)}
          >
            {failed ? gt`Try again` : gt`Undo`}
          </Button>
        ) : null}
      </li>
    );
  };
}

export function ChiefPanel({
  questions,
  ready,
  more,
  underWay,
  notMoving,
  comingUp,
  done,
  stale,
  asOf,
  onOpenWork,
  onUndo,
  onAnswerQuestion,
  ...readyHandlers
}: ReadyHandlers & {
  /** Every list is null until the first snapshot arrives or fails. */
  questions: ReadonlyArray<{ readonly key: string; readonly title: string }> | null;
  ready: ReadonlyArray<ChiefPanelReady> | null;
  /** What is ready but was not saved with a plain name and a first step, or did not fit. */
  more: ReadonlyArray<ChiefPanelReady> | null;
  underWay: ReadonlyArray<ChiefPanelWork> | null;
  notMoving: ReadonlyArray<ChiefPanelWork> | null;
  comingUp: ReadonlyArray<ChiefComingUp> | null;
  done: ReadonlyArray<ChiefDone> | null;
  stale: boolean;
  /** When the values kept while stale were read. */
  asOf?: string;
  onOpenWork: (key: string) => void;
  onUndo: (doneId: string) => Promise<void>;
  onAnswerQuestion: (cardId: string) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const timestampFormat = useClientSettings((client) => client.timestampFormat);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const [allDone, setAllDone] = useState(false);
  const [openReady, setOpenReady] = useState<string | null>(null);
  const doneRow = useDoneRows({ done, stale, onUndo });

  const when = (at: string) => timeOrDay(Date.parse(at), now, timestampFormat, locale);
  const readAt =
    stale && asOf !== undefined ? (
      <span className="text-2xs text-muted-foreground tabular-nums">{gt`at ${{ time: asOf }}`}</span>
    ) : null;
  const loading = [questions, ready, underWay, comingUp, done].every((list) => list === null);
  const doneNewest = (done ?? []).toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const readyRow = (item: ChiefPanelReady) => (
    <ReadyItem
      key={`${item.key}:${item.reportedAt}`}
      item={item}
      open={openReady === item.key}
      onToggle={() => setOpenReady(openReady === item.key ? null : item.key)}
      {...readyHandlers}
    />
  );
  const workRow = (item: ChiefPanelWork) => (
    <Row
      key={item.key}
      title={item.title}
      trailing={
        <span className="shrink-0 text-xs font-normal text-muted-foreground">{item.state}</span>
      }
      onPress={() => onOpenWork(item.key)}
    />
  );

  return (
    <div className="flex flex-col">
      {loading ? (
        <div role="status" aria-label={gt`Loading`} className="flex flex-col gap-3 px-4.5 py-3">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : null}
      {questions?.length ? (
        <ThreadDetailsSection
          headingId="chief-questions"
          title={gt`Waiting for your answer`}
          actions={readAt}
        >
          <div className="flex flex-col">
            {questions.map(({ key, title }) => (
              <ThreadDetailsControl
                key={key}
                variant="ghost"
                multiline
                aria-label={gt`Answer now: ${{ title }}`}
                onClick={() => onAnswerQuestion(key)}
                className="items-start pointer-coarse:min-h-11"
              >
                <MessageCircleQuestionIcon
                  aria-hidden
                  className="size-4 shrink-0 text-warning-foreground"
                />
                <span
                  dir="auto"
                  className="min-w-0 flex-1 whitespace-normal wrap-anywhere text-foreground"
                >
                  {title}
                </span>
              </ThreadDetailsControl>
            ))}
          </div>
        </ThreadDetailsSection>
      ) : null}
      {ready?.length ? (
        <ThreadDetailsSection
          headingId="chief-ready"
          title={gt`Ready to try`}
          actions={questions?.length ? null : readAt}
        >
          <div className="flex flex-col">{ready.map(readyRow)}</div>
        </ThreadDetailsSection>
      ) : null}
      <div className="border-border/65 px-2 py-2 empty:hidden [section~&]:border-t">
        {readAt && !questions?.length && !ready?.length ? (
          <p className="px-2.5 pb-1">{readAt}</p>
        ) : null}
        {more?.length ? (
          <ChiefFold title={gt`More to try`} count={more.length}>
            {more.map(readyRow)}
          </ChiefFold>
        ) : null}
        {underWay?.length ? (
          <ChiefFold title={gt`Under way`} count={underWay.length}>
            {underWay.map(workRow)}
          </ChiefFold>
        ) : null}
        {notMoving?.length ? (
          <ChiefFold title={gt`Not moving`} count={notMoving.length}>
            {notMoving.map(workRow)}
          </ChiefFold>
        ) : null}
        <UsageLimits onlyLow />
        {comingUp?.length ? (
          <ChiefFold title={gt`Coming up`} count={comingUp.length}>
            {comingUp
              .toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at))
              .map((item) => {
                const time = (
                  <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
                    {when(item.at)}
                  </span>
                );
                return item.kind === "reminder" ? (
                  <div key={item.id} className={cn("flex items-center", ROW)}>
                    <span className="min-w-0 flex-1 truncate text-foreground/90">{item.title}</span>
                    {time}
                  </div>
                ) : (
                  <Row
                    key={item.id}
                    title={item.title}
                    trailing={time}
                    {...(item.kind === "question"
                      ? { label: gt`Answer now: ${{ title: item.title }}` }
                      : {})}
                    onPress={() =>
                      item.kind === "question" && item.cardId !== null
                        ? onAnswerQuestion(item.cardId)
                        : onOpenWork(item.id)
                    }
                  />
                );
              })}
          </ChiefFold>
        ) : null}
        {doneNewest.length ? (
          <ChiefFold title={gt`Done for you`} count={doneNewest.length}>
            <ul className="flex list-none flex-col text-sm">
              {doneNewest
                .slice(0, allDone ? undefined : DONE_SHOWN)
                .map((item) => doneRow(item, when(item.at)))}
            </ul>
            {!allDone && doneNewest.length > DONE_SHOWN ? (
              <ThreadDetailsControl
                variant="ghost"
                tone="muted"
                className="pointer-coarse:h-11"
                onClick={() => setAllDone(true)}
              >
                <span className="text-xs">{gt`Earlier`}</span>
              </ThreadDetailsControl>
            ) : null}
          </ChiefFold>
        ) : null}
      </div>
    </div>
  );
}
