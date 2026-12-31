import {
  keptSummaryAnswer,
  keptSummaryTarget,
  type KeptSummaryAnswer,
} from "@t3tools/client-runtime/state/question-inbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { KeptSummaryInput } from "@t3tools/contracts/questionInbox";
import { T } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { createContext, use, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import type { TimelineEntry } from "../../session-logic";
import { questionInboxEnvironment } from "../../state/questionInbox";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { WorkLogDetails } from "./WorkLog";

type Answer = { readonly status: "loading" } | KeptSummaryAnswer;

interface Kept {
  readonly open: boolean;
  readonly answer: Answer | undefined;
  readonly toggle: () => void;
  readonly retry: () => void;
}

const CompactionKeptContext = createContext<((rowId: string) => Kept | null) | null>(null);

const nothingAsked = (threadKey: string) => ({
  threadKey,
  open: new Set<string>(),
  answers: new Map<string, Answer>(),
});

/** Holds what was opened above the virtualized rows, for as long as the thread is shown. */
export function CompactionKeptProvider({
  environmentId,
  threadKey,
  entries,
  children,
}: {
  environmentId: EnvironmentId;
  threadKey: string;
  entries: ReadonlyArray<TimelineEntry>;
  children: ReactNode;
}) {
  const request = useAtomCommand(questionInboxEnvironment.keptSummary, { reportFailure: false });
  const targets = new Map(
    entries.flatMap((entry) => {
      const target = entry.kind === "work" ? keptSummaryTarget(entry.entry.projectedItem) : null;
      return target ? [[entry.id, target] as const] : [];
    }),
  );
  const [stored, setState] = useState(() => nothingAsked(threadKey));
  const state = stored.threadKey === threadKey ? stored : nothingAsked(threadKey);
  if (state !== stored) setState(state);

  const load = async (rowId: string, input: KeptSummaryInput) => {
    const record = (answer: Answer) =>
      setState((previous) =>
        previous.threadKey === threadKey
          ? { ...previous, answers: new Map(previous.answers).set(rowId, answer) }
          : previous,
      );
    record({ status: "loading" });
    record(keptSummaryAnswer(await request({ environmentId, input })));
  };

  const kept = (rowId: string): Kept | null => {
    const target = targets.get(rowId);
    if (!target) return null;
    const open = state.open.has(rowId);
    const answer = state.answers.get(rowId);
    return {
      open,
      answer,
      toggle: () => {
        const next = new Set(state.open);
        if (open) next.delete(rowId);
        else next.add(rowId);
        setState((previous) => ({ ...previous, open: next }));
        if (!open && !answer) void load(rowId, target);
      },
      retry: () => void load(rowId, target),
    };
  };

  return <CompactionKeptContext value={kept}>{children}</CompactionKeptContext>;
}

/** Null when the row has no kept text to open. */
export function useCompactionKept(rowId: string) {
  return use(CompactionKeptContext)?.(rowId) ?? null;
}

export function CompactionKeptMark({ kept }: { kept: Kept }) {
  return (
    <span
      className={cn(
        "flex size-4 shrink-0 items-center justify-center",
        !kept.open &&
          "opacity-0 transition-opacity group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:opacity-100 pointer-coarse:opacity-100",
      )}
    >
      {kept.open && kept.answer?.status === "loading" ? (
        <Spinner size="xs" tone="muted" />
      ) : (
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-icon-muted opacity-70 transition-transform duration-200",
            kept.open && "rotate-90",
          )}
        />
      )}
    </span>
  );
}

export function CompactionKeptText({
  kept: { answer, retry },
  cwd,
  threadRef,
}: {
  kept: Kept;
  cwd: string | undefined;
  threadRef: ScopedThreadRef | undefined;
}) {
  if (!answer || answer.status === "loading") return null;
  return (
    <WorkLogDetails>
      {answer.status === "failed" ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <T>Could not load</T>
          <InlineButton onClick={retry}>
            <T>Retry</T>
          </InlineButton>
        </p>
      ) : answer.status === "empty" ? (
        <p className="text-sm text-muted-foreground">
          <T>Nothing found</T>
        </p>
      ) : (
        // An agent wrote this text, so any HTML in it stays text.
        <ChatMarkdown text={answer.text} cwd={cwd} threadRef={threadRef} parseRawHtml={false} />
      )}
    </WorkLogDetails>
  );
}
