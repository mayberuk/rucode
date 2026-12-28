import { openQuestions } from "@t3tools/client-runtime/state/chief/view";
import { part, plural, useGT } from "gt-react";
import type { ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useSwitchedOffChiefCards } from "./useChief";

/** Chief's own questions are listed nowhere else while it is switched off. */
export function ChiefQuestionsWaiting({ children }: { children?: ReactNode }) {
  const gt = useGT();
  const cards = useSwitchedOffChiefCards();
  const count = openQuestions(cards, `${useNowMinute()}:00Z`).current.length;
  if (count === 0) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 text-sm">
      <span className="min-w-0 wrap-anywhere">
        {gt`${plural(
          { count },
          {
            one: part`${{ count }} question is waiting. Switch Chief on to see it.`,
            other: part`${{ count }} questions are waiting. Switch Chief on to see them.`,
          },
        )}`}
      </span>
      {children}
    </div>
  );
}
