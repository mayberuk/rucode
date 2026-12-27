import { Link, useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CircleCheckIcon, CircleHelpIcon, TriangleAlertIcon } from "lucide-react";

import { useQuestionInbox } from "../needsYou/useQuestionInbox";
import { useWaitingChats } from "../needsYou/useWaitingChats";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

/** Apart from the sidebar, so that a new count does not render the thread list again. */
export function SidebarNeedsYou() {
  const gt = useGT();
  const { failed, incomplete, skeleton, view } = useQuestionInbox();
  const waiting = view.needsYou + useWaitingChats(view).length;
  const count = waiting === 0 || skeleton ? null : incomplete ? `${waiting}+` : `${waiting}`;
  const label = [gt`Needs you`, count, failed ? gt`Couldn't read every question` : null];
  const place = useLocation({
    select: ({ pathname, hash }) =>
      pathname !== "/needs-you" ? null : hash === "ready-to-try" ? "ready" : "needs-you",
  });
  return (
    <SidebarMenu className="pointer-coarse:mt-2">
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={place === "needs-you"}
          aria-label={label.filter((part) => part !== null).join(" ")}
          render={<Link to="/needs-you" />}
        >
          <CircleHelpIcon aria-hidden />
          <span className="min-w-0 flex-1 truncate text-sidebar-foreground">{gt`Needs you`}</span>
          {failed ? (
            <span className="shrink-0 text-warning-foreground">
              <TriangleAlertIcon aria-hidden className="size-3.5" />
            </span>
          ) : null}
          {count === null ? null : (
            <span className="shrink-0 text-sidebar-foreground text-xs tabular-nums">{count}</span>
          )}
        </SidebarMenuButton>
      </SidebarMenuItem>
      {view.readyCount > 0 ? (
        <SidebarMenuItem>
          <SidebarMenuButton
            isActive={place === "ready"}
            aria-label={`${gt`Ready to try`} ${view.readyCount}`}
            render={<Link to="/needs-you" hash="ready-to-try" />}
          >
            <CircleCheckIcon aria-hidden />
            <span className="min-w-0 flex-1 truncate text-sidebar-foreground">
              {gt`Ready to try`}
            </span>
            <span className="shrink-0 text-sidebar-foreground text-xs tabular-nums">
              {view.readyCount}
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : null}
    </SidebarMenu>
  );
}
