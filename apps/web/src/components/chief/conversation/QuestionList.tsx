import type { ChiefCard, ChiefComingUp } from "@t3tools/contracts/chief";
import type { TimestampFormat, SidebarProfile } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react";
import { ClockIcon, XIcon } from "lucide-react";
import { useEffect, useRef, type KeyboardEvent } from "react";

import { ComposerBanner } from "~/components/chat/ComposerBanner";
import { Button } from "~/components/ui/button";
import { formatDayAwareTimestamp, formatUpcomingTimestamp } from "~/timestampFormat";

import { WorkspaceMark, type WorkspaceLook } from "./QuestionStrip";

export function QuestionList({
  current,
  later,
  comingUp,
  onPick,
  onBringBack,
  onClose,
  workspaces = [],
  timestampFormat = "locale",
  onFocusMessageBox,
}: {
  current: ReadonlyArray<ChiefCard>;
  later: ReadonlyArray<ChiefCard>;
  comingUp: ReadonlyArray<ChiefComingUp>;
  onPick: (cardId: string) => void;
  onBringBack: (cardId: string) => void;
  onClose: () => void;
  workspaces?: ReadonlyArray<WorkspaceLook & Pick<SidebarProfile, "id">> | undefined;
  timestampFormat?: TimestampFormat;
  onFocusMessageBox?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const list = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus into the list when it mounts
  useEffect(() => {
    const firstRow = list.current?.querySelector<HTMLElement>("[data-question-row]");
    (firstRow ?? list.current)?.focus();
  }, []);

  const workspaceOf = (card: ChiefCard) => workspaces.find(({ id }) => id === card.workspaceId);
  const close = () => {
    onClose();
    onFocusMessageBox?.();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-question-row]")];
    const from = rows.indexOf(event.target as HTMLElement);
    const by = event.key === "ArrowDown" ? 1 : -1;
    rows[from === -1 ? 0 : (from + by + rows.length) % rows.length]?.focus();
  };

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root density="spacious">
        <div
          ref={list}
          role="dialog"
          tabIndex={-1}
          aria-label={gt`All questions`}
          onKeyDown={onKeyDown}
        >
          <div className="flex justify-end">
            <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Close`} onClick={close}>
              <XIcon />
            </Button>
          </div>
          <ComposerBanner.Scroll>
            <ul className="flex flex-col">
              {current.map((card) => (
                <li key={card.id}>
                  <button
                    type="button"
                    data-question-row
                    onClick={() => {
                      onPick(card.id);
                      close();
                    }}
                    className="flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-1.5 text-start text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:min-h-11"
                  >
                    <span className="min-w-0 wrap-anywhere">
                      <span className="block text-foreground">{card.short}</span>
                      <span className="flex items-center gap-1.5 empty:hidden">
                        <WorkspaceMark workspace={workspaceOf(card)} showName />
                      </span>
                    </span>
                    <span className="ms-auto shrink-0 text-muted-foreground text-xs tabular-nums">
                      {formatDayAwareTimestamp(
                        card.askedAt,
                        timestampFormat,
                        undefined,
                        undefined,
                        m,
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {later.length > 0 ? (
              <>
                <p className="px-1.5 pt-2 text-muted-foreground text-xs">
                  {gt({ context: "questions that were put off" })`Later`}
                </p>
                <ul className="flex flex-col">
                  {later.map((card) => {
                    const until =
                      card.laterUntil ?? comingUp.find((entry) => entry.cardId === card.id)?.at;
                    const otherwise = card.irreversible ? null : card.otherwise;
                    const label = card.options.find(
                      (option) => option.key === otherwise?.optionKey,
                    )?.label;
                    return (
                      <li
                        key={card.id}
                        className="flex min-h-9 min-w-0 flex-wrap items-center gap-x-2.5 px-1.5 text-sm"
                      >
                        <span className="min-w-0 flex-1 basis-48 wrap-anywhere">
                          <span className="block text-foreground">{card.short}</span>
                          <span className="flex items-center gap-1.5 empty:hidden">
                            <WorkspaceMark workspace={workspaceOf(card)} showName />
                          </span>
                          {otherwise && label ? (
                            <span className="flex items-center gap-1 text-muted-foreground text-xs tabular-nums">
                              <ClockIcon aria-hidden className="size-3 shrink-0" />
                              {formatUpcomingTimestamp(
                                otherwise.at,
                                timestampFormat,
                                undefined,
                                undefined,
                                m,
                              )}
                              : {label}
                            </span>
                          ) : null}
                        </span>
                        <span className="ms-auto flex shrink-0 items-center gap-2.5">
                          {until ? (
                            <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                              {formatUpcomingTimestamp(
                                until,
                                timestampFormat,
                                undefined,
                                undefined,
                                m,
                              )}
                            </span>
                          ) : null}
                          <Button
                            size="xs"
                            variant="ghost-muted"
                            data-question-row
                            aria-label={gt`Bring back: ${{ question: card.short }}`}
                            onClick={() => {
                              onBringBack(card.id);
                              close();
                            }}
                          >
                            {gt`Bring back`}
                          </Button>
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : null}
          </ComposerBanner.Scroll>
        </div>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
