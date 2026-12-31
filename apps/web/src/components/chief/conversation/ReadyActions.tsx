import type { ReadyToTryItem } from "@t3tools/contracts/questionInbox";
import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";

import { NotSent } from "./QuestionStrip";

interface Verdict {
  readonly works: boolean;
  readonly text?: string;
  readonly state: "sending" | "sent" | "failed";
}

/** What the person said about one ready item, kept while its buttons are off screen. */
export function useReadyVerdict(onAnswer: (works: boolean, text?: string) => Promise<void>) {
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const answer = (works: boolean, text?: string) => {
    const given = { works, ...(text ? { text } : {}) };
    setVerdict({ ...given, state: "sending" });
    (text ? onAnswer(works, text) : onAnswer(works)).then(
      () => setVerdict({ ...given, state: "sent" }),
      () => setVerdict({ ...given, state: "failed" }),
    );
  };
  return { verdict, answer };
}

export function ReadyActions({
  item,
  verdict,
  answer,
  onOpen,
  onNotQuite,
}: ReturnType<typeof useReadyVerdict> & {
  item: Pick<ReadyToTryItem, "doneAt">;
  onOpen: () => void;
  /** Says what is wrong elsewhere instead of asking for it here. */
  onNotQuite?: () => void;
}) {
  const gt = useGT();
  const notQuite = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  const [wrong, setWrong] = useState("");
  const answered = verdict !== null && verdict.state !== "failed";
  const send = () => {
    setAsking(false);
    answer(false, wrong.trim());
  };
  const cancel = () => {
    flushSync(() => setAsking(false));
    notQuite.current?.focus();
  };

  return (
    <>
      {verdict?.state === "failed" ? (
        <div className="pb-1.5">
          <NotSent onRetry={() => answer(verdict.works, verdict.text)} />
        </div>
      ) : null}
      <span className="flex flex-wrap items-center gap-1.5">
        <Button size="sm-touch" variant="secondary" onClick={onOpen}>
          {gt({ context: "verb, opens the finished work" })`Open`}
        </Button>
        {answered ? (
          <span role="status" className="flex items-center gap-1.5 text-muted-foreground text-sm">
            <CheckIcon aria-hidden className="size-4 shrink-0" />
            {verdict.works ? gt`It works` : gt`Not quite`}
          </span>
        ) : item.doneAt === null && !asking ? (
          <>
            <Button size="sm-touch" variant="ghost" onClick={() => answer(true)}>
              {gt`It works`}
            </Button>
            <Button
              ref={notQuite}
              size="sm-touch"
              variant="ghost-muted"
              onClick={onNotQuite ?? (() => setAsking(true))}
            >
              {gt`Not quite`}
            </Button>
          </>
        ) : null}
      </span>
      {asking ? (
        // Not a form: this sits inside the message box's own, and the page reloads on a nested submit.
        <div
          role="group"
          aria-label={gt`What went wrong?`}
          className="flex flex-wrap items-center gap-1.5 pt-1.5"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            cancel();
          }}
        >
          <Input
            autoFocus
            className="min-w-0 flex-[1_0_min(100%,12rem)] pointer-coarse:[&_[data-slot=input]]:min-h-11"
            aria-label={gt`What went wrong?`}
            placeholder={gt`What went wrong?`}
            value={wrong}
            onChange={(event) => setWrong(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              send();
            }}
          />
          <Button size="sm-touch" variant="secondary" onClick={send}>
            {gt({ context: "button that sends a message" })`Send`}
          </Button>
          <Button size="sm-touch" variant="ghost-muted" onClick={cancel}>
            {gt`Cancel`}
          </Button>
        </div>
      ) : null}
    </>
  );
}
