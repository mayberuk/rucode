import { ClockArrowUpIcon } from "lucide-react";
import { useMessages } from "gt-react";
import { useState } from "react";

import { resolveServerSelfUpdateCapability } from "~/versionSkew";
import { ServerUpdateWaiting, waitingUpdateLabel } from "../ServerUpdateAction";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import type { UpdateEverythingMachine } from "./updateEverything.logic";

export function SidebarUpdateWaiting({
  machines,
}: {
  readonly machines: ReadonlyArray<UpdateEverythingMachine>;
}) {
  const m = useMessages();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [open, setOpen] = useState(false);
  const waiting = machines.flatMap((machine) =>
    machine.connected && machine.updateState.status === "waiting"
      ? [{ ...machine, updateState: machine.updateState }]
      : [],
  );
  if (waiting.length === 0) return null;
  const label = waiting
    .map((machine) => `${machine.label}: ${waitingUpdateLabel(machine.updateState, m)}`)
    .join("\n");
  return (
    <SidebarMenuItem
      data-sidebar-update=""
      className="ms-auto shrink-0 [[data-sidebar-update]+&]:ms-0"
    >
      <Popover open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={<SidebarMenuButton size="icon" type="button" aria-label={label} />}
            />
          }
          label={label}
        >
          <ClockArrowUpIcon className="size-4" />
        </SharedTooltipTrigger>
        <PopoverPopup side="top" align="end" padding="compact" width="sm">
          <div className="flex flex-col gap-3">
            {waiting.map((machine) => (
              <div key={machine.environmentId} className="min-w-0 text-xs">
                <div dir="auto" className="truncate text-muted-foreground">
                  {machine.label}
                </div>
                <ServerUpdateWaiting
                  environmentId={machine.environmentId}
                  serverLabel={machine.label}
                  selfUpdate={resolveServerSelfUpdateCapability(machine.serverConfig)}
                  state={machine.updateState}
                  onOpenThread={() => {
                    setOpen(false);
                    if (isMobile) setOpenMobile(false);
                  }}
                  // The popover would cover the question that follows.
                  onUpdateNow={() => setOpen(false)}
                />
              </div>
            ))}
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}
