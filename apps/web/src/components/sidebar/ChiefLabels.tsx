import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CircleCheckIcon, CircleHelpIcon, type LucideIcon } from "lucide-react";
import type { SyntheticEvent } from "react";

import { cn } from "~/lib/utils";
import { useServerConfigs } from "../../state/entities";
import { useQuestionInbox } from "../needsYou/useQuestionInbox";
import { InlineButton } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** The counts and each server's Chief. Call once for the whole sidebar, not once per row. */
export function useChiefLabels() {
  const { view } = useQuestionInbox();
  const chiefKeys = new Set<string>();
  for (const [environmentId, config] of useServerConfigs()) {
    // Partial configs reach this in tests of other screens that draw the sidebar.
    const chiefThreadId = config.settings?.chiefThreadId;
    if (chiefThreadId) {
      chiefKeys.add(scopedThreadKey(scopeThreadRef(environmentId, chiefThreadId)));
    }
  }
  return { needsYou: view.needsYou, readyCount: view.readyCount, chiefKeys };
}

// The labels sit inside a row that opens its thread and can be dragged.
const keepFromRow = (event: SyntheticEvent) => event.stopPropagation();

function ChiefLabel(props: {
  words: string;
  count: number;
  icon: LucideIcon;
  className: string;
  onOpen: () => void;
}) {
  const name = `${props.words} ${props.count}`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <InlineButton
            tone="muted"
            touchTarget="padded"
            aria-label={name}
            onClick={(event) => {
              keepFromRow(event);
              props.onOpen();
            }}
            onDoubleClick={keepFromRow}
            onKeyDown={keepFromRow}
            onPointerDown={keepFromRow}
          />
        }
      >
        <span className={cn("inline-flex items-center gap-1", props.className)}>
          <props.icon aria-hidden className="size-3" />
          {/* The words need about 200px for both labels; narrower shows the icon and number. */}
          <span className="hidden @[12.5rem]/chief:inline">{props.words}</span>
          <span className="tabular-nums">{props.count}</span>
        </span>
      </TooltipTrigger>
      <TooltipPopup>{name}</TooltipPopup>
    </Tooltip>
  );
}

export function ChiefLabels(props: { needsYou: number; readyCount: number }) {
  const gt = useGT();
  const navigate = useNavigate();
  if (props.needsYou + props.readyCount === 0) return null;
  return (
    <div className="@container/chief w-full min-w-0">
      <div className="flex flex-wrap items-center gap-x-3 text-xs">
        {props.needsYou > 0 ? (
          <ChiefLabel
            words={gt`Needs you`}
            count={props.needsYou}
            icon={CircleHelpIcon}
            className="text-warning-foreground"
            onOpen={() => void navigate({ to: "/needs-you" })}
          />
        ) : null}
        {props.readyCount > 0 ? (
          <ChiefLabel
            words={gt`Ready to try`}
            count={props.readyCount}
            icon={CircleCheckIcon}
            className="text-muted-foreground"
            onOpen={() => void navigate({ to: "/needs-you", hash: "ready-to-try" })}
          />
        ) : null}
      </div>
    </div>
  );
}
