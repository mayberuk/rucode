import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { WaypointsIcon } from "lucide-react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function OpenMapButton({ onOpen }: { onOpen?: () => void }) {
  const gt = useGT();
  const navigate = useNavigate();
  const active = useLocation({ select: ({ pathname }) => pathname === "/map" });
  const label = gt`Open map`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-current={active ? "page" : undefined}
          aria-label={label}
          className="[-webkit-app-region:no-drag]"
          data-pressed={active ? "" : undefined}
          onClick={() => {
            onOpen?.();
            void navigate({ to: "/map" });
          }}
          size="icon-sm"
          variant="ghost"
        />
      }
      label={label}
    >
      <WaypointsIcon />
    </SharedTooltipTrigger>
  );
}
