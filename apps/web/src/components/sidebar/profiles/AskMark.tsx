import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import { plural, part, useGT } from "gt-react";

import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { resolveThreadStatusPresentation, TopStatusIcon } from "../threadRunStatus";

export const ASK_STATUS = {
  question: "input",
  "possible-question": "input",
  approval: "approval",
  action: "action",
  request: "request",
  decision: "decision",
  held: "held",
  failed: "failed",
} as const satisfies Record<ThreadAsk["kind"], string>;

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

/** What an ask's icon says in words: its kind and how many wait, never what is asked. */
export function useAskLabel(ask: ThreadAsk): string {
  const gt = useGT();
  const kindWords = useAskWords({ ...ask, text: null });
  if (ask.kind === "possible-question") return gt`May have a question`;
  if (ask.more === 0) return kindWords;
  const count = ask.more + 1;
  return ask.kind === "action"
    ? gt`${plural({ count }, { one: part`${{ count }} action waiting on you`, other: part`${{ count }} actions waiting on you` })}`
    : gt`${plural({ count }, { one: part`${{ count }} question`, other: part`${{ count }} questions` })}`;
}

/** The one still icon a row shows for what it waits on. `tooltip` is off inside a row that has its own. */
export function AskMark({
  ask,
  tooltip = true,
  words,
}: {
  ask: ThreadAsk;
  tooltip?: boolean;
  /** Said instead of the ask's own label, when the mark stands for another row's ask. */
  words?: string | undefined;
}) {
  const gt = useGT();
  const askLabel = useAskLabel(ask);
  const label = words ?? askLabel;
  const presentation = resolveThreadStatusPresentation(gt, {
    status: ASK_STATUS[ask.kind],
    goal: false,
    woke: false,
    unread: false,
  });
  if (presentation === null) return null;
  const mark = (
    <span
      role="img"
      aria-label={label}
      data-ask={words === undefined ? ask.kind : undefined}
      className="inline-flex shrink-0"
    >
      <TopStatusIcon icon={presentation.icon} className={presentation.className} />
    </span>
  );
  // Below the title, clear of the row's hover buttons above it.
  return tooltip ? <SharedTooltipTrigger side="bottom" render={mark} label={label} /> : mark;
}
