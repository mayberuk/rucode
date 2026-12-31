import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { useThreadActionMenu } from "../../hooks/useThreadActionMenu";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useProject, useThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { canShareWithGuestAtom } from "../chat/guestShareAvailability";
import { OpenMapButton } from "../liveMap/OpenMapButton";
import { useSidebar } from "../ui/sidebar";
import { ChiefRow } from "./ChiefRow";
import { timeOrDay } from "./usageLimits.logic";
import { useChief, useChiefLostSince } from "./useChief";

/** Apart from the sidebar, so that Chief's news does not render the thread list again. */
export function ChiefSidebarRow() {
  const gt = useGT();
  const state = useChief();
  const lostSince = useChiefLostSince();
  const chief = state.status === "ready" ? state.chief : null;
  const row = state.status === "ready" ? state.row : null;
  const server = useEnvironment(chief?.environmentId ?? null)?.label;
  const now = Date.parse(`${useNowMinute()}Z`);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const locale = useFormattingLocale();
  const navigate = useNavigate();
  const active = useLocation({ select: ({ pathname }) => pathname === "/chief" });
  const { isMobile, setOpenMobile } = useSidebar();
  const threadRef = chief === null ? null : scopeThreadRef(chief.environmentId, chief.threadId);
  const thread = useThreadShell(threadRef);
  const project = useProject(
    thread === null ? null : scopeProjectRef(thread.environmentId, thread.projectId),
  );
  const canShareWithGuest = useAtomValue(
    canShareWithGuestAtom(chief?.environmentId ?? ("" as EnvironmentId)),
  );
  const { openMenu } = useThreadActionMenu({
    threadRef,
    projectCwd: project?.workspaceRoot ?? null,
    canShareWithGuest,
  });

  const offline = () => {
    if (server === undefined) return gt`Offline`;
    if (lostSince === null) return gt`${{ server }} offline`;
    const time = timeOrDay(lostSince, now, timestampFormat, locale);
    return gt`${{ server }} offline since ${{ time }}`;
  };
  const line = () => {
    if (row === null) return null;
    const { count } = row;
    switch (row.line) {
      case "set-up":
        return gt`Set up`;
      case "off":
        return gt`Switched off`;
      case "offline":
        return offline();
      case "question":
        return gt`${plural(
          { count },
          { one: part`${{ count }} question`, other: part`${{ count }} questions` },
        )}`;
      case "ready":
        return gt`${{ count }} to try`;
      case null:
        return null;
    }
  };

  const closeOverlay = () => {
    if (isMobile) setOpenMobile(false);
  };

  // The extra 2px on touch keeps the map button's 44px target off the header's above it.
  return (
    <div className="flex items-center gap-1 pointer-coarse:gap-2 pointer-coarse:pt-0.5 pointer-coarse:pe-1.5">
      <div className="min-w-0 flex-1">
        <ChiefRow
          line={line()}
          active={active}
          onMenu={(position, source) =>
            openMenu(position, source, ["change-chief", "switch-off-chief", "copy-thread"])
          }
          onOpen={() => {
            closeOverlay();
            void navigate({ to: "/chief" });
          }}
        />
      </div>
      <OpenMapButton onOpen={closeOverlay} />
    </div>
  );
}
