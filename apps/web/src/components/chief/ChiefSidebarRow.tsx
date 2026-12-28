import { useLocation, useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useEnvironment } from "../../state/environments";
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

  const offline = () => {
    if (server === undefined) return gt`Offline`;
    if (lostSince === null) return gt`${{ server }} offline`;
    const time = timeOrDay(lostSince, now, timestampFormat, locale);
    return gt`${{ server }} offline since ${{ time }}`;
  };
  const line = () => {
    if (row === null) return null;
    const count = Number(row.text);
    switch (row.line) {
      case "set-up":
        return gt`Set up`;
      case "off":
        return gt`Switched off`;
      case "offline":
        return offline();
      case "ready":
        return gt`${plural(
          { count },
          {
            one: part`${{ count }} thing ready to try`,
            other: part`${{ count }} things ready to try`,
          },
        )}`;
      case "under-way":
        return gt`${plural(
          { count },
          {
            one: part`${{ count }} thing under way`,
            other: part`${{ count }} things under way`,
          },
        )}`;
      case "question":
        return null;
      case null:
        return gt`Nothing under way`;
    }
  };
  const asking = row?.line === "question";

  return (
    <ChiefRow
      line={line()}
      text={asking ? row.text : null}
      count={asking ? row.count : null}
      active={active}
      onOpen={() => {
        if (isMobile) setOpenMobile(false);
        void navigate({ to: "/chief" });
      }}
    />
  );
}
