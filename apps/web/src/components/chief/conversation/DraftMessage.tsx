import type { ChiefCard } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";

import { NotSent } from "./QuestionStrip";

type DraftMessageProps = {
  card: ChiefCard;
  onSend: () => Promise<void>;
  onChange: () => void;
  onFocusMessageBox?: (() => void) | undefined;
};

export function DraftMessage(props: DraftMessageProps) {
  return <Draft key={props.card.id} {...props} />;
}

function Draft({ card, onSend, onChange, onFocusMessageBox }: DraftMessageProps) {
  const gt = useGT();
  const [state, setState] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const draft = card.draft;
  if (!draft) return null;
  const who = draft.to;

  if (state === "sent" || card.status === "answered" || card.status === "acted") {
    return (
      <p
        role="status"
        className="mb-5 flex items-center gap-1.5 px-1 text-muted-foreground text-xs"
      >
        <CheckIcon aria-hidden className="size-3.5 shrink-0" />
        {gt`Sent to ${{ who }}`}
      </p>
    );
  }

  const send = () => {
    setState("sending");
    onSend().then(
      () => setState("sent"),
      () => setState("failed"),
    );
    onFocusMessageBox?.();
  };

  return (
    <div className="mb-5 flex min-w-0 flex-col gap-1 rounded-lg border border-border/60 px-3 py-2.5">
      <p className="text-muted-foreground text-xs">{gt`To ${{ who }}, in your name`}</p>
      <p className="whitespace-pre-wrap break-words text-foreground/90 text-sm leading-relaxed">
        {draft.text}
      </p>
      {state === "failed" ? <NotSent onRetry={send} /> : null}
      <span className="flex gap-1.5 pt-1.5">
        {state === "failed" ? null : (
          <Button size="xs" variant="secondary" disabled={state === "sending"} onClick={send}>
            {gt({ context: "button that sends a message" })`Send`}
          </Button>
        )}
        <Button size="xs" variant="ghost-muted" disabled={state === "sending"} onClick={onChange}>
          {gt`Change it`}
        </Button>
      </span>
    </div>
  );
}
