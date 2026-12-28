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
  const [editor] = useState(() => PopoverCreateHandle());
  const compact = items.length >= 3;
  const anyLost = items.some(({ lostSince }) => lostSince !== null);
  const longestName = Math.max(...items.map(({ profile }) => profile.name.length));
  const hasActive = items.some(({ profile }) => profile.id === activeId);

  return (
    <div className="flex items-start gap-1">
      <ToggleGroup
        aria-label={gt`Workspace`}
        className={cn("min-w-0 flex-1", compact && "flex-wrap")}
        value={[activeId]}
        onValueChange={(next) => {
          // Pressing the open workspace again reports an empty selection.
          if (next[0] !== undefined) switchTo(next[0]);
        }}
      >
        {items.map(({ profile, waitingCount, lostSince }) => {
          const { name } = profile;
          const Icon = PROFILE_ICONS[profile.icon];
          const icon = (
            <Icon className={cn("opacity-100", PROFILE_ICON_COLORS[profile.iconColor])} />
          );
          const active = profile.id === activeId;
          const count = waitingCount ?? 0;
          const badge =
            !active && count > 0 ? (
              <Badge size="sm" variant="warning">
                {count}
              </Badge>
            ) : null;
          const time =
            lostSince &&
            formatDayAwareTimestamp(lostSince.toISOString(), timestampFormat, nowMs, undefined, m);
          const statusLabel = time ? gt`${{ name }}, last heard ${{ time }}` : name;
          const label = time
            ? count > 0
              ? gt`${{ name }}, last heard ${{ time }}, ${plural(
                  { count },
                  { one: part`${{ count }} waiting`, other: part`${{ count }} waiting` },
                )} then`
              : statusLabel
            : count > 0
              ? gt`${{ name }}, ${plural(
                  { count },
                  { one: part`${{ count }} waiting`, other: part`${{ count }} waiting` },
                )}`
              : statusLabel;
          return (
            <div
              key={profile.id}
              className={cn(
                "flex items-center",
                compact
                  ? // The open tab's basis must be its content, or the row never wraps for a long name.
                    cn("pointer-coarse:min-w-11", active ? "min-w-17 flex-auto" : "shrink-0")
                  : [
                      "flex-auto",
                      time ? "min-w-0" : "min-w-14",
                      // In a row too narrow for all, this one is cut off first, down to icon and count.
                      !time && (anyLost || name.length === longestName) && "shrink-[999999]",
                    ],
              )}
            >
              <Tooltip>
                <TooltipTrigger
                  delay={200}
                  render={
                    <ToggleGroupItem
                      value={profile.id}
                      aria-label={label}
                      size="compact"
                      className="min-w-0 flex-auto shrink overflow-hidden pointer-coarse:min-h-11"
                    />
                  }
                >
                  <span
                    className={cn("flex min-w-0 items-center", compact ? "gap-0.5" : "gap-1.5")}
                  >
                    {compact && time ? (
                      // Over the icon's corner, so a crowded row gives up no width to it.
                      <span className="relative flex">
                        {icon}
                        <ClockIcon className="absolute end-0 -bottom-1 size-2.5 rounded-full bg-background text-foreground opacity-100" />
                      </span>
                    ) : (
                      icon
                    )}
                    {compact && !active ? (
                      badge
                    ) : (
                      <span className="min-w-0 truncate" dir="auto">
                        {name}
                      </span>
                    )}
                  </span>
                  {!compact &&
                    (time ? (
                      <span className="ms-auto flex min-w-3 shrink-[999999] items-center gap-0.5 text-2xs tabular-nums">
                        <ClockIcon className="size-3" />
                        <span className="truncate">{time}</span>
                      </span>
                    ) : badge ? (
                      <span className="ms-auto flex shrink-0">{badge}</span>
                    ) : null)}
                </TooltipTrigger>
                <TooltipPopup>{active ? statusLabel : label}</TooltipPopup>
              </Tooltip>
            </div>
          );
        })}
      </ToggleGroup>
      {hasActive ? (
        <Popover handle={editor}>
          <PopoverTrigger
            render={
              <Button
                aria-label={gt`Edit workspace`}
                size="icon-xs"
                variant="ghost-muted"
                className={cn(
                  "pointer-coarse:min-h-11 pointer-coarse:min-w-11",
                  compact ? "mt-0.5" : "self-center",
                )}
              >
                <EllipsisIcon />
              </Button>
            }
          />
          <PopoverPopup align="start" width="md">
            <div className="flex flex-col gap-3">
              <PopoverTitle>{gt`Edit workspace`}</PopoverTitle>
              <ProfileEditor key={activeId} profileId={activeId} onClose={() => editor.close()} />
            </div>
          </PopoverPopup>
        </Popover>
      ) : null}
    </div>
  );
}
