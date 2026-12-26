import { commandCompoundChips } from "@t3tools/shared/commandViews";
import { useGT } from "gt-react";
import type { JSX } from "react";

import { cn } from "~/lib/utils";

export function CommandCompoundChips({
  command,
}: {
  readonly command: string;
}): JSX.Element | null {
  const gt = useGT();
  const chips = commandCompoundChips(command);
  if (chips.length === 0) return null;

  return (
    <span className="flex max-w-1/2 shrink-0 items-center gap-1">
      {chips.map((chip, index) =>
        chip.kind === "others" ? (
          <span
            key="others"
            className="shrink-0 whitespace-nowrap text-2xs text-muted-foreground"
          >{gt`+${{ count: chip.count }} more`}</span>
        ) : (
          <span
            // oxlint-disable-next-line react/no-array-index-key -- identical shell pieces can repeat
            key={index}
            className={cn(
              "min-w-0 max-w-48 truncate rounded-sm px-1 font-mono text-2xs text-muted-foreground",
              chip.kind === "filter"
                ? "border border-dashed border-foreground/30"
                : "bg-foreground/6",
            )}
            // oxlint-disable-next-line t3code/no-native-title-tooltip -- chips sit inside the row's focus target
            title={chip.text}
          >
            {chip.kind === "runAs"
              ? gt`as ${{ user: chip.text.slice("sudo -u ".length) }}`
              : chip.text}
          </span>
        ),
      )}
    </span>
  );
}
