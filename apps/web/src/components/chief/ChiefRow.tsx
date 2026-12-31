import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { T } from "gt-react";
import { ConciergeBellIcon } from "lucide-react";
import { useRef } from "react";

import { contextMenuSourceOf, openContextMenuFromKeyboard } from "~/contextMenuSource";
import { useLongPress } from "~/hooks/useLongPress";
import { cn } from "~/lib/utils";

export function ChiefRow({
  line,
  active,
  onOpen,
  onMenu,
}: {
  line: string | null;
  active: boolean;
  onOpen: () => void;
  onMenu: (position: { x: number; y: number }, source: ContextMenuSource) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  // iPhone Safari sends no context-menu event for a held finger.
  const hold = useLongPress(() => {
    const rect = ref.current?.getBoundingClientRect();
    if (rect) onMenu({ x: rect.left, y: rect.bottom + 4 }, "mouse");
  });
  return (
    <button
      {...hold}
      ref={ref}
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={onOpen}
      onKeyDown={openContextMenuFromKeyboard}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
      }}
      className={cn(
        "flex w-full cursor-pointer select-none flex-col rounded-md px-(--sidebar-row-content-inset) py-1.5 text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11",
        active && "bg-sidebar-row-active",
      )}
    >
      <span className="flex h-5 w-full items-center gap-2">
        <ConciergeBellIcon
          aria-hidden
          className={cn("size-4 shrink-0", active ? "text-sidebar-foreground" : "text-icon-muted")}
        />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground">
          <T>Chief</T>
        </span>
      </span>
      {line !== null ? (
        <span
          className={cn(
            "mt-0.5 flex h-4 w-full min-w-0 items-center ps-6 text-xs",
            active ? "text-sidebar-foreground/75" : "text-secondary-label",
          )}
        >
          <span className="truncate">{line}</span>
        </span>
      ) : null}
    </button>
  );
}
