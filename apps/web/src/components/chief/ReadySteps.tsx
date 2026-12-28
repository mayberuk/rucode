import { useGT } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { allSteps, stepToTry } from "./chiefPanel.logic";

/** The one thing to try, and for older work the way to read the rest of its test. */
export function ReadySteps({
  item,
  className,
}: {
  item: Parameters<typeof stepToTry>[0];
  className?: string;
}) {
  const gt = useGT();
  const [all, setAll] = useState(false);
  const step = stepToTry(item);
  const whole = allSteps(item);
  if (!step) return null;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <p dir="auto" className={cn("wrap-anywhere text-sm leading-relaxed", className)}>
        {all && whole !== null ? <span className="whitespace-pre-line">{whole}</span> : step}
      </p>
      {whole === null ? null : (
        <Button
          size="xs"
          variant="ghost-muted"
          className="-ms-2 pointer-coarse:min-h-11"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? gt`Show less` : gt`Show all steps`}
        </Button>
      )}
    </div>
  );
}
