import type { ChiefCard } from "@t3tools/contracts/chief";
import { useGT } from "gt-react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";

export function AnsweredLine({
  card,
  onChange,
}: {
  card: ChiefCard;
  onChange: (cardId: string) => void;
}) {
  const gt = useGT();
  const answer = card.answer;
  if (!answer) return null;
  const text =
    answer.text ??
    card.options.find((option) => option.key === answer.optionKey)?.label ??
    gt`You decide`;
  const byPerson = answer.by === "person";
  const who = { person: gt`You`, chief: gt`Chief decided`, time: gt`By itself` }[answer.by];

  return (
    <div className="flex flex-col items-end gap-1 pb-4">
      <div
        className={cn(
          "min-w-0 max-w-[80%] rounded-2xl p-3 text-sm",
          byPerson ? "bg-message text-message-foreground" : "border border-border/60",
        )}
      >
        <p className="mb-1.5 border-current/25 border-s-2 ps-2 text-xs leading-normal opacity-70 wrap-anywhere">
          {card.text}
        </p>
        <p className="whitespace-pre-wrap break-words leading-relaxed">{text}</p>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground text-xs">{who}</span>
        {card.irreversible ? null : (
          <Button size="xs" variant="ghost-muted" onClick={() => onChange(card.id)}>
            {gt`Change answer`}
          </Button>
        )}
      </div>
    </div>
  );
}
