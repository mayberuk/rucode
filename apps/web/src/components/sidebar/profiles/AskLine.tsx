import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import { plural, part, useGT, useMessages } from "gt-react";
import { MessageCircleQuestionIcon, ShieldQuestionIcon } from "lucide-react";
import type { SyntheticEvent } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { formatElapsedDurationLabel } from "~/timestampFormat";
import { InlineButton } from "../../ui/button";

const stopRow = (event: SyntheticEvent) => event.stopPropagation();

/** The ask's own text, or what its kind says when it has none. */
export function useAskWords(ask: ThreadAsk): string {
  const gt = useGT();
  const fallback: Record<ThreadAsk["kind"], string> = {
    question: gt`Has a question`,
    "possible-question": gt`Has a question`,
    approval: gt`Needs approval`,
    action: gt`Waiting on you`,
    request: gt`Has a request`,
    decision: gt`Needs a decision`,
    held: gt`Message held`,
    failed: gt`Run failed`,
  };
  return ask.text ?? fallback[ask.kind];
}

/** The ask's words, which open the chat at the message that asks when `onOpen` can. */
export function AskWords({ text, onOpen }: { text: string; onOpen?: (() => void) | undefined }) {
  const className = "min-w-0 truncate text-sidebar-foreground/90";
  if (onOpen === undefined) {
    return (
      <span className={className} dir={textDirection(text)}>
        {text}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={cn(
        className,
        "pointer-events-auto cursor-pointer text-start underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring",
      )}
      dir={textDirection(text)}
      onClick={(event) => {
        // The row selects threads on these.
        if (event.metaKey || event.ctrlKey || event.shiftKey) return;
        event.stopPropagation();
        onOpen();
      }}
    >
      {text}
    </button>
  );
}

/** A waiting tile's third line: what is asked, how many more wait behind it, and for how long. */
export function AskLine({
  ask,
  nowMs,
  compact,
  onOpen,
  onDismiss,
}: {
  ask: ThreadAsk;
  nowMs: number;
  compact: boolean;
  onOpen?: (() => void) | undefined;
  onDismiss?: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const Icon = ask.kind === "approval" ? ShieldQuestionIcon : MessageCircleQuestionIcon;
  const text = useAskWords(ask);
  const count = ask.more;
  const spokenMore =
    ask.kind === "action"
      ? gt`${plural({ count }, { one: part`${{ count }} more action`, other: part`${{ count }} more actions` })}`
      : gt`${plural({ count }, { one: part`${{ count }} more question`, other: part`${{ count }} more questions` })}`;
  const age = ask.askedAt === null ? "" : formatElapsedDurationLabel(ask.askedAt, nowMs, messages);

  return (
    <div className="group/ask flex h-4 min-w-0 items-center gap-1.5 text-secondary-label text-xs">
      <Icon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
      <AskWords text={text} onOpen={onOpen} />
      {count > 0 ? (
        <span className="shrink-0">
          <span aria-hidden>{compact ? `+${count}` : gt`+${{ count }} more`}</span>
          <span className="sr-only">{spokenMore}</span>
        </span>
      ) : null}
      {ask.kind === "possible-question" && onDismiss ? (
        // Screen-reader-only rather than hidden, so it stays a keyboard stop while out of sight.
        <span className="sr-only shrink-0 focus-within:not-sr-only group-hover/ask:not-sr-only group-focus-visible/sidebar-row:not-sr-only group-has-[:focus-visible]/sidebar-row:not-sr-only group-any-hover/sidebar-row:not-sr-only any-pointer-coarse:not-sr-only">
          <InlineButton
            // A 24px tap target that grows downward, clear of the title line above.
            className="any-pointer-coarse:relative any-pointer-coarse:after:absolute any-pointer-coarse:after:inset-x-0 any-pointer-coarse:after:top-0 any-pointer-coarse:after:h-6"
            tone="muted"
            aria-label={gt`Dismiss possible question`}
            onClick={(event) => {
              event.stopPropagation();
              onDismiss();
            }}
            onPointerDown={stopRow}
          >
            {gt`Dismiss`}
          </InlineButton>
        </span>
      ) : null}
      {age ? (
        <span className="ml-auto shrink-0 tabular-nums text-sidebar-foreground">{age}</span>
      ) : null}
    </div>
  );
}
