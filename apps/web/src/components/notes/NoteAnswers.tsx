import type { NoteAsk } from "@t3tools/contracts/note";
import { useGT } from "gt-react";

import { Button } from "~/components/ui/button";

/** The writer's open question, with its answers as buttons. */
export function NoteAnswers(props: {
  ask: NoteAsk;
  disabledAnswer: string | null;
  onAnswer: (label: string) => void;
}) {
  const gt = useGT();
  return (
    <section className="rounded-xl border border-border p-3.5">
      <h3 className="mb-1 font-medium text-muted-foreground text-xs">{gt`Not sure`}</h3>
      <p className="text-pretty">{props.ask.question}</p>
      <div className="mt-2.5 flex flex-wrap gap-2">
        {props.ask.answers.map(({ label }) => (
          <Button
            key={label}
            variant="secondary"
            size="multiline"
            disabled={props.disabledAnswer === label}
            onClick={() => props.onAnswer(label)}
          >
            {label}
          </Button>
        ))}
      </div>
    </section>
  );
}
