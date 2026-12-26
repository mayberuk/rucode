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

/**
 * The counts and each server's Chief. `needsYou` is 0 while an answer can still be undone and
 * nothing else waits, and null for no label. Call once for the whole sidebar, not once per row.
 */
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
  const answerHeld = [...view.questions, ...view.parked].some((item) => item.pending !== null);
  const needsYou = view.needsYou > 0 ? view.needsYou : answerHeld ? 0 : null;
  return { needsYou, readyCount: view.readyCount, chiefKeys };
}

// The labels sit inside a row that opens its thread and can be dragged.
const keepFromRow = (event: SyntheticEvent) => event.stopPropagation();

function ChiefLabel(props: {
  words: string;
  name: string;
  count: number;
  icon: LucideIcon;
  className: string;
  onOpen: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <InlineButton
            tone="muted"
            touchTarget="padded"
            aria-label={props.name}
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
          {props.count > 0 ? <span className="tabular-nums">{props.count}</span> : null}
        </span>
      </TooltipTrigger>
      <TooltipPopup>{props.name}</TooltipPopup>
    </Tooltip>
  );
}

/** A `needsYou` of 0 shows the words without a number; null shows no label. */
export function ChiefLabels(props: { needsYou: number | null; readyCount: number }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { needsYou, readyCount } = props;
  if (needsYou === null && readyCount === 0) return null;
  return (
    <div className="@container/chief w-full min-w-0">
      <div className="flex flex-wrap items-center gap-x-3 text-xs">
        {needsYou !== null ? (
          <ChiefLabel
            words={gt`Needs you`}
            name={needsYou > 0 ? `${gt`Needs you`} ${needsYou}` : gt`Needs you, nothing waiting`}
            count={needsYou}
            icon={CircleHelpIcon}
            className="text-warning-foreground"
            onOpen={() => void navigate({ to: "/needs-you" })}
          />
        ) : null}
        {readyCount > 0 ? (
          <ChiefLabel
            words={gt`Ready to try`}
            name={`${gt`Ready to try`} ${readyCount}`}
            count={readyCount}
            icon={CircleCheckIcon}
            className="text-muted-foreground"
            onOpen={() => void navigate({ to: "/needs-you", hash: "ready-to-try" })}
          />
        ) : null}
      </div>
    </div>
  );
}
