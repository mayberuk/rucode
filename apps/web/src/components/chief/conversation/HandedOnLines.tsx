import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { WorkspaceMark, type WorkspaceLook } from "./QuestionStrip";

export type HandedOnRow = {
  key: string;
  title: string;
  now: string;
  ended: boolean;
  bar?: ReactNode;
  workspace?: WorkspaceLook | undefined;
};

export function HandedOnLines({
  rows,
  onOpen,
}: {
  rows: ReadonlyArray<HandedOnRow>;
  onOpen: (key: string) => void;
}) {
  const live = rows.filter((row) => !row.ended);
  if (live.length === 0) return null;
  return (
    <ul className="-mt-2 mb-5 flex list-none flex-col">
      {live.map((row) => (
        <li key={row.key}>
          <button
            type="button"
            onClick={() => onOpen(row.key)}
            className="group/handed flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-2 text-left text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:min-h-11"
          >
            <WorkspaceMark workspace={row.workspace} />
            <span className="min-w-0 truncate text-foreground/90">{row.title}</span>
            <span className="ms-auto flex min-w-0 max-w-1/2 items-center gap-2 text-muted-foreground text-xs">
              {row.bar}
              <span className="min-w-0 wrap-anywhere">{row.now}</span>
            </span>
            <ChevronRightIcon
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground opacity-0 group-hover/handed:opacity-100 group-focus-visible/handed:opacity-100 pointer-coarse:opacity-100"
            />
          </button>
        </li>
      ))}
    </ul>
  );
}
