import type { SidebarProfile } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react";
import { ClockIcon, EllipsisIcon } from "lucide-react";
import { useState } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import {
  Popover,
  PopoverCreateHandle,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "../../ui/popover";
import { ToggleGroup, ToggleGroupItem } from "../../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { ProfileEditor } from "./ProfileEditor";
import { PROFILE_ICON_COLORS, PROFILE_ICONS } from "./profileLook";

export interface ProfileSwitcherItem {
  readonly profile: SidebarProfile;
  /** `arrangeWorkspace`'s `waitingCount`; null until the workspace's first list arrives. */
  readonly waitingCount: number | null;
  /** When the coordinator was last heard; null while it is in contact. */
  readonly lostSince: Date | null;
}

interface ProfileSwitcherProps {
  readonly items: ReadonlyArray<ProfileSwitcherItem>;
  readonly activeId: string;
  readonly switchTo: (profileId: string) => void;
  readonly nowMs: number;
}

export function ProfileSwitcher({ items, activeId, switchTo, nowMs }: ProfileSwitcherProps) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  // Detached, so the editor's key presses do not reach the toggle group's arrow-key handling.
  const [editor] = useState(() => PopoverCreateHandle());
  // A time takes the width it needs while the others keep icon and count; four or more cannot.
  const makesRoom = items.length <= 3 && items.some(({ lostSince }) => lostSince !== null);
  const openHasTime = items.some(
    ({ profile, lostSince }) => profile.id === activeId && lostSince !== null,
  );
  // Three can be too many for one narrow row, so they wrap before the open one is cut off.
  const crowded = items.length >= 4 || (items.length === 3 && (!makesRoom || openHasTime));

  return (
    <>
      <ToggleGroup
        aria-label={gt`Workspace`}
        className={cn("w-full", crowded && "flex-wrap")}
        value={[activeId]}
        onValueChange={(next) => {
          // Pressing the open workspace again reports an empty selection.
          if (next[0] !== undefined) switchTo(next[0]);
        }}
      >
        {items.map(({ profile, waitingCount, lostSince }) => {
          const { name } = profile;
          const Icon = PROFILE_ICONS[profile.icon];
          const count = waitingCount ?? 0;
          const time =
            lostSince &&
            formatDayAwareTimestamp(lostSince.toISOString(), timestampFormat, nowMs, undefined, m);
          const label = time
            ? count > 0
              ? gt`${{ name }}, last heard ${{ time }}, ${plural(
                  { count },
                  { one: part`${{ count }} waiting`, other: part`${{ count }} waiting` },
                )} then`
              : gt`${{ name }}, last heard ${{ time }}`
            : count > 0
              ? gt`${{ name }}, ${plural(
                  { count },
                  { one: part`${{ count }} waiting`, other: part`${{ count }} waiting` },
                )}`
              : name;
          return (
            <div
              key={profile.id}
              className={cn(
                "flex items-center gap-0.5",
                makesRoom && time
                  ? crowded && profile.id === activeId
                    ? "min-w-34 flex-1"
                    : "min-w-0 flex-auto"
                  : profile.id === activeId
                    ? cn("flex-1", makesRoom ? "min-w-22" : crowded ? "min-w-24" : "min-w-7")
                    : cn("flex-1", makesRoom ? "min-w-16" : crowded ? "min-w-17" : "min-w-0"),
              )}
            >
              <Tooltip>
                <TooltipTrigger
                  delay={200}
                  render={
                    <ToggleGroupItem
                      value={profile.id}
                      aria-label={label}
                      className="min-w-0 flex-1 shrink overflow-hidden"
                    />
                  }
                >
                  <Icon className={cn("opacity-100", PROFILE_ICON_COLORS[profile.iconColor])} />
                  <span className="min-w-0 shrink-[999] truncate">{name}</span>
                  {time ? (
                    <span className="ms-auto flex min-w-0 items-center gap-1 tabular-nums">
                      <ClockIcon />
                      <span className="truncate">{time}</span>
                    </span>
                  ) : count > 0 ? (
                    <span className="ms-auto flex shrink-0">
                      <Badge size="sm" variant="warning">
                        {count}
                      </Badge>
                    </span>
                  ) : null}
                </TooltipTrigger>
                <TooltipPopup>{label}</TooltipPopup>
              </Tooltip>
              {profile.id === activeId ? (
                <PopoverTrigger
                  handle={editor}
                  render={
                    <Button aria-label={gt`Edit workspace`} size="icon-xs" variant="ghost-muted">
                      <EllipsisIcon />
                    </Button>
                  }
                />
              ) : null}
            </div>
          );
        })}
      </ToggleGroup>
      <Popover handle={editor}>
        <PopoverPopup align="start" width="md">
          <div className="flex flex-col gap-3">
            <PopoverTitle>{gt`Edit workspace`}</PopoverTitle>
            <ProfileEditor profileId={activeId} onClose={() => editor.close()} />
          </div>
        </PopoverPopup>
      </Popover>
    </>
  );
}
