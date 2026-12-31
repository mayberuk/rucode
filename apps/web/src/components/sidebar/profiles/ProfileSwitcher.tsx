import type { SidebarProfile } from "@t3tools/contracts/settings";
import { part, plural, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ClockIcon } from "lucide-react";
import { useRef, useState } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import { Popover, PopoverPopup, PopoverTitle } from "../../ui/popover";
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
  // The id outlives closing, so the popup keeps its place and contents while it fades.
  const [editor, setEditor] = useState({ id: activeId, open: false });
  const tabs = useRef(new Map<string, HTMLDivElement>());
  const compact = items.length >= 3;
  const editing = editor.open && items.some(({ profile }) => profile.id === editor.id);
  const close = () => setEditor((current) => ({ ...current, open: false }));

  return (
    <>
      <ToggleGroup
        aria-label={gt`Workspace`}
        className={cn("w-full", compact && "flex-wrap")}
        value={[activeId]}
        onValueChange={(next) => {
          // Pressing the open workspace again reports an empty selection.
          if (next[0] === undefined) {
            setEditor({ id: activeId, open: !(editing && editor.id === activeId) });
            return;
          }
          close();
          switchTo(next[0]);
        }}
      >
        {items.map(({ profile, waitingCount, lostSince }) => {
          const { name } = profile;
          const Icon = PROFILE_ICONS[profile.icon];
          // A tab showing when it was last heard has no width to spare for the wider spacing.
          const aligned = !compact && !lostSince;
          const icon = (
            <Icon
              className={cn(
                "opacity-100",
                aligned && "mx-0! size-4!",
                PROFILE_ICON_COLORS[profile.iconColor],
              )}
            />
          );
          const active = profile.id === activeId;
          const count = waitingCount ?? 0;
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
          // Beside the arrow, a half-width tab has no room for both the name and the time.
          const shownTime = compact || active ? null : time;
          return (
            <div
              key={profile.id}
              ref={(element) => {
                if (element) tabs.current.set(profile.id, element);
                else tabs.current.delete(profile.id);
              }}
              className={cn(
                "flex min-w-0",
                !compact
                  ? "flex-1 basis-0"
                  : active
                    ? // The open tab's basis is its content, so the row wraps before cutting its name.
                      "max-w-full flex-[999_0_auto]"
                    : "flex-[1_0_2.75rem]",
              )}
            >
              <Tooltip disabled={editing}>
                <TooltipTrigger
                  delay={200}
                  render={
                    <ToggleGroupItem
                      value={profile.id}
                      // Tab enters the group on the open tab, not the first one.
                      data-composite-item-active={active ? "" : undefined}
                      aria-label={label}
                      aria-haspopup={active ? "dialog" : undefined}
                      aria-expanded={active ? editing && editor.id === profile.id : undefined}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        setEditor({ id: profile.id, open: true });
                      }}
                      size="compact"
                      className="min-w-0 flex-auto shrink justify-start overflow-hidden pointer-coarse:min-h-11"
                    />
                  }
                >
                  <span
                    className={cn(
                      // At the toggle's 14px both names don't fit a 248px sidebar in a wide font.
                      "flex min-w-0 flex-1 items-center gap-1 text-xs",
                      // With the name's margin, starts icon and name where the sidebar rows do.
                      !compact && "ms-1",
                      // A 12-hour time needs these pixels in a 248px sidebar.
                      shownTime && "-me-0.5",
                    )}
                  >
                    {time ? (
                      // Over the icon's corner, so it costs the name no width.
                      <span className="relative flex">
                        {icon}
                        <ClockIcon className="absolute end-0 -bottom-1 size-2.5 rounded-full bg-background text-foreground opacity-100" />
                      </span>
                    ) : (
                      icon
                    )}
                    {compact && !active ? null : (
                      <span
                        className={cn(
                          "min-w-0 truncate",
                          !compact && (aligned ? "ms-1" : "ms-0.5"),
                        )}
                        dir="auto"
                      >
                        {name}
                      </span>
                    )}
                    {shownTime ? (
                      <span className="-ms-1 flex min-w-0 flex-1 shrink-[999999] justify-end text-2xs tabular-nums">
                        <span className="truncate">{shownTime}</span>
                      </span>
                    ) : (
                      // As wide empty as full, so a count arriving moves nothing.
                      <span
                        data-slot="workspace-slot"
                        className="ms-auto flex h-4 min-w-4 shrink-0 items-center justify-center"
                      >
                        {active ? (
                          <ChevronDownIcon
                            className={cn(
                              "size-3.5! transition-transform motion-reduce:transition-none",
                              editing && editor.id === profile.id && "rotate-180",
                            )}
                          />
                        ) : count > 0 ? (
                          <span className="text-2xs tabular-nums text-warning-foreground">
                            {count}
                          </span>
                        ) : null}
                      </span>
                    )}
                  </span>
                </TooltipTrigger>
                <TooltipPopup>{active ? statusLabel : label}</TooltipPopup>
              </Tooltip>
            </div>
          );
        })}
      </ToggleGroup>
      <Popover
        open={editing}
        onOpenChange={(open, details) => {
          if (open) return;
          // A press on the open tab toggles the editor itself, so it must not also count as outside.
          const tab = editor.id === activeId ? tabs.current.get(activeId) : undefined;
          const { target } = details.event;
          if (details.reason !== "escape-key" && target instanceof Node && tab?.contains(target)) {
            details.cancel();
            return;
          }
          close();
        }}
      >
        <PopoverPopup anchor={() => tabs.current.get(editor.id) ?? null} align="start" width="md">
          <div className="flex flex-col gap-3">
            <PopoverTitle>{gt`Edit workspace`}</PopoverTitle>
            <ProfileEditor key={editor.id} profileId={editor.id} onClose={close} />
          </div>
        </PopoverPopup>
      </Popover>
    </>
  );
}
