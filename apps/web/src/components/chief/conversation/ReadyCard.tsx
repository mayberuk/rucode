import type { ReadyToTryItem } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";

import { NotSent } from "./QuestionStrip";

type ReadyCardProps = {
  item: ReadyToTryItem;
  onOpen: () => void;
  onAnswer: (works: boolean, text?: string) => Promise<void>;
};

export function ReadyCard(props: ReadyCardProps) {
  return <Ready key={`${props.item.threadId}:${props.item.reportedAt}`} {...props} />;
}

type Verdict = { works: boolean; text?: string; state: "sending" | "sent" | "failed" };

function Ready({ item, onOpen, onAnswer }: ReadyCardProps) {
  const gt = useGT();
  const notQuite = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  const [wrong, setWrong] = useState("");
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const title = item.what ?? item.threadTitle;
  const answered = verdict !== null && verdict.state !== "failed";

  const answer = (works: boolean, text?: string) => {
    const given = { works, ...(text ? { text } : {}) };
    setAsking(false);
    setVerdict({ ...given, state: "sending" });
    (text ? onAnswer(works, text) : onAnswer(works)).then(
      () => setVerdict({ ...given, state: "sent" }),
      () => setVerdict({ ...given, state: "failed" }),
    );
  };
  const cancel = () => {
    flushSync(() => setAsking(false));
    notQuite.current?.focus();
  };

  return (
    <div className="mb-5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 px-1 pt-1 sm:grid-rows-[1fr_auto]">
      {item.picture ? (
        <Popover>
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={gt`Look at the picture`}
                className="h-24 w-18 cursor-pointer overflow-hidden rounded-lg border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:row-span-2 sm:h-32 sm:w-24"
              />
            }
          >
            <img alt={title} src={item.picture} className="w-full" />
          </PopoverTrigger>
          <PopoverPopup side="right" align="end">
            <img
              alt={title}
              src={item.picture}
              className="max-h-[70vh] max-w-full rounded-md object-contain"
            />
          </PopoverPopup>
        </Popover>
      ) : (
        <span className="flex h-24 w-18 items-center justify-center rounded-lg border border-border text-center text-muted-foreground text-xs sm:row-span-2 sm:h-32 sm:w-24">
          {gt`No picture`}
        </span>
      )}
      <div className="flex min-w-0 flex-col gap-1 self-center wrap-anywhere sm:self-end">
        <p className="font-medium text-foreground text-sm">{title}</p>
        {item.how ? <p className="text-foreground/90 text-sm leading-relaxed">{item.how}</p> : null}
      </div>
      <div className="flex min-w-0 flex-col pt-2.5 max-sm:col-span-2 sm:col-start-2 sm:pb-1">
        {verdict?.state === "failed" ? (
          <div className="pb-1.5">
            <NotSent onRetry={() => answer(verdict.works, verdict.text)} />
          </div>
        ) : null}
        <span className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="secondary" onClick={onOpen}>
            {gt({ context: "verb, opens the finished work" })`Open`}
          </Button>
          {answered ? (
            <span role="status" className="flex items-center gap-1.5 text-muted-foreground text-sm">
              <CheckIcon aria-hidden className="size-4 shrink-0" />
              {verdict.works ? gt`It works` : gt`Not quite`}
            </span>
          ) : item.doneAt === null && !asking ? (
            <>
              <Button size="sm" variant="ghost" onClick={() => answer(true)}>
                {gt`It works`}
              </Button>
              <Button
                ref={notQuite}
                size="sm"
                variant="ghost-muted"
                onClick={() => setAsking(true)}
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
                answer(false, wrong.trim());
              }}
            />
            <Button size="sm" variant="secondary" onClick={() => answer(false, wrong.trim())}>
              {gt({ context: "button that sends a message" })`Send`}
            </Button>
            <Button size="sm" variant="ghost-muted" onClick={cancel}>
              {gt`Cancel`}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
