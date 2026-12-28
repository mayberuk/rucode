import { isAtomCommandOutcomeUnknown } from "@t3tools/client-runtime/state/runtime";
import type { ChiefComingUp, ChiefDone } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { timeOrDay } from "./usageLimits.logic";
import { UsageLimits } from "./UsageLimits";

const UNDER_WAY_SHOWN = 5;
const DONE_SHOWN = 8;

type UndoState =
  | "pending"
  | "failed"
  | { readonly awaitingSnapshot: ReadonlyArray<ChiefDone> | null };

interface ChiefPanelItem {
  readonly key: string;
  readonly title: string;
  readonly icon?: ReactNode;
}

function Row({
  icon,
  title,
  detail,
  stuck = false,
  trailing,
  label,
  onPress,
}: {
  icon?: ReactNode;
  title: string;
  detail?: string;
  stuck?: boolean;
  trailing?: ReactNode;
  label?: string;
  onPress: () => void;
}) {
  const gt = useGT();
  return (
    <ThreadDetailsControl
      variant="ghost"
      multiline
      aria-label={label}
      onClick={onPress}
      className="group/chief-item pointer-coarse:min-h-11"
    >
      {icon}
      <span className="min-w-0 flex-1">
        <span
          dir="auto"
          className="block truncate text-foreground/90 group-focus-visible/chief-item:wrap-anywhere group-focus-visible/chief-item:whitespace-normal"
        >
          {title}
        </span>
        {detail === undefined ? null : (
          <span className="flex min-w-0 items-center gap-1 text-xs font-normal text-muted-foreground">
            {stuck ? (
              <TriangleAlertIcon aria-label={gt`Trouble`} className="size-3 shrink-0" />
            ) : null}
            <span className="truncate">{detail}</span>
          </span>
        )}
      </span>
      {trailing}
    </ThreadDetailsControl>
  );
}

export function ChiefPanel({
  ready,
  notMoving,
  underWay,
  comingUp,
  done,
  stale,
  asOf,
  onOpenWork,
  onUndo,
  onStart,
}: {
  /** Every list is null until the first snapshot arrives or fails. */
  ready: ReadonlyArray<ChiefPanelItem> | null;
  notMoving: ReadonlyArray<ChiefPanelItem & { readonly why: string }> | null;
  underWay: ReadonlyArray<
    ChiefPanelItem & { readonly now: string; readonly stuck?: boolean }
  > | null;
  comingUp: ReadonlyArray<ChiefComingUp> | null;
  done: ReadonlyArray<ChiefDone> | null;
  stale: boolean;
  /** When the values kept while stale were read. */
  asOf?: string;
  onOpenWork: (key: string) => void;
  onUndo: (doneId: string) => Promise<void>;
  /** Opens the answers for a ready item's key or a put-off question's card id. */
  onStart: (key: string) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const timestampFormat = useClientSettings((client) => client.timestampFormat);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const [allMoving, setAllMoving] = useState(false);
  const [doneOpen, setDoneOpen] = useState(false);
  const [allDone, setAllDone] = useState(false);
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

  const when = (at: string) => timeOrDay(Date.parse(at), now, timestampFormat, locale);
  const readAt =
    stale && asOf !== undefined ? (
      <span className="text-2xs text-muted-foreground tabular-nums">{gt`at ${{ time: asOf }}`}</span>
    ) : null;
  const loading = [ready, notMoving, underWay, comingUp, done].every((list) => list === null);
  const doneNewest = (done ?? []).toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const moving = (underWay ?? []).toSorted((a, b) => Number(!!b.stuck) - Number(!!a.stuck));

  return (
    <div className="flex flex-col">
      {loading ? (
        <div role="status" aria-label={gt`Loading`} className="flex flex-col gap-3 px-4.5 py-3">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : null}
      {ready?.length ? (
        <ThreadDetailsSection headingId="chief-ready" title={gt`Ready to try`} actions={readAt}>
          <div className="flex flex-col">
            {ready.map((item) => (
              <Row
                key={item.key}
                icon={item.icon}
                title={item.title}
                label={gt`Open ${{ title: item.title }}`}
                trailing={<span className="text-xs text-muted-foreground">{gt`Open`}</span>}
                onPress={() => onStart(item.key)}
              />
            ))}
          </div>
        </ThreadDetailsSection>
      ) : null}
      {notMoving?.length ? (
        <ThreadDetailsSection headingId="chief-not-moving" title={gt`Not moving`} actions={readAt}>
          <div className="flex flex-col">
            {notMoving.map((item) => (
              <Row
                key={item.key}
                icon={item.icon}
                title={item.title}
                detail={item.why}
                onPress={() => onOpenWork(item.key)}
              />
            ))}
          </div>
        </ThreadDetailsSection>
      ) : null}
      {underWay?.length ? (
        <ThreadDetailsSection headingId="chief-under-way" title={gt`Under way`} actions={readAt}>
          <div className="flex flex-col">
            {moving.slice(0, allMoving ? undefined : UNDER_WAY_SHOWN).map((item) => (
              <Row
                key={item.key}
                icon={item.icon}
                title={item.title}
                detail={item.now}
                stuck={item.stuck ?? false}
                onPress={() => onOpenWork(item.key)}
              />
            ))}
            {allMoving || underWay.length <= UNDER_WAY_SHOWN ? null : (
              <ThreadDetailsControl
                variant="ghost"
                tone="muted"
                className="pointer-coarse:h-11"
                onClick={() => setAllMoving(true)}
              >
                <span className="ms-6 text-xs">
                  {gt`${{ count: underWay.length - UNDER_WAY_SHOWN }} more`}
                </span>
              </ThreadDetailsControl>
            )}
          </div>
        </ThreadDetailsSection>
      ) : null}
      <UsageLimits />
      {comingUp?.length ? (
        <ThreadDetailsSection headingId="chief-coming-up" title={gt`Coming up`} actions={readAt}>
          <div className="flex flex-col">
            {comingUp
              .toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at))
              .map((item) => {
                const time = (
                  <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
                    {when(item.at)}
                  </span>
                );
                return item.kind === "reminder" ? (
                  <div key={item.id} className="flex h-8 min-w-0 items-center gap-2.5 px-2.5">
                    <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground/80">
                      {item.title}
                    </span>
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
                        ? onStart(item.cardId)
                        : onOpenWork(item.id)
                    }
                  />
                );
              })}
          </div>
        </ThreadDetailsSection>
      ) : null}
      {doneNewest.length ? (
        <ThreadDetailsSection headingId="chief-done" title={gt`Done for you`} showHeading={false}>
          <div className="flex flex-col">
            <ThreadDetailsControl
              variant="ghost"
              aria-expanded={doneOpen}
              onClick={() => setDoneOpen(!doneOpen)}
              className="pointer-coarse:h-11"
            >
              <span className="min-w-0 flex-1 truncate">{gt`Done for you`}</span>
              {readAt}
              <span className="text-xs font-normal text-muted-foreground tabular-nums">
                {doneNewest.length}
              </span>
              <ChevronDownIcon
                aria-hidden
                className={cn("size-3.5 shrink-0 text-muted-foreground", !doneOpen && "-rotate-90")}
              />
            </ThreadDetailsControl>
            {doneOpen ? (
              <ul className="flex list-none flex-col">
                {doneNewest.slice(0, allDone ? undefined : DONE_SHOWN).map((item) => {
                  const state = item.undo === "available" ? undos.get(item.id) : undefined;
                  const failed = state === "failed";
                  return (
                    <li key={item.id} className="flex min-w-0 items-start gap-2 py-1.5 ps-2.5 pe-1">
                      <span className="min-w-0 flex-1">
                        <span className="block wrap-anywhere text-sm leading-4.5 text-foreground/90">
                          {item.title}
                        </span>
                        <span className="block text-pretty text-xs leading-4 text-muted-foreground tabular-nums">
                          {when(item.at)}
                          {" · "}
                          <span>
                            {failed ? gt`Not undone` : item.undo === "done" ? gt`Undone` : item.why}
                          </span>
                        </span>
                      </span>
                      {item.undo === "available" ? (
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          aria-label={
                            failed
                              ? gt`Try again: ${{ title: item.title }}`
                              : gt`Undo: ${{ title: item.title }}`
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
                })}
              </ul>
            ) : null}
            {doneOpen && !allDone && doneNewest.length > DONE_SHOWN ? (
              <ThreadDetailsControl
                variant="ghost"
                tone="muted"
                className="pointer-coarse:h-11"
                onClick={() => setAllDone(true)}
              >
                <span className="text-xs">{gt`Earlier`}</span>
              </ThreadDetailsControl>
            ) : null}
          </div>
        </ThreadDetailsSection>
      ) : null}
    </div>
  );
}
