import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { EyeIcon, OrbitIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";

import { PROFILE_ICON_COLORS, PROFILE_ICONS } from "../sidebar/profiles/profileLook";
import { sidebarProfilesAtom } from "../sidebar/profiles/useSidebarProfiles";
import {
  headerTone,
  MAP_ASK_CLASS,
  MapCorner,
  MapSlot,
  MapStatusWords,
  MapTitle,
  useMapAwayClass,
  useMapHeaderStatus,
  useMapThreadStatus,
} from "./ChatMapCard";
import { mapCoordinatorThreadAtom, mapFollowsAtom, mapNodeWordsAtom } from "./liveMapAtoms";
import {
  MAP_ROW_CLASS,
  MAP_TARGET,
  type MapCard,
  type MapCardProps,
  useMapAnchor,
} from "./mapCard";

/** The sidebar workspace's look for a coordinator, or its own name under a plain icon. */
export function useCoordinatorLook(id: string) {
  const gt = useGT();
  const environmentId = EnvironmentId.make(id.slice("coordinator:".length));
  const profile = useAtomValue(sidebarProfilesAtom).find(
    (entry) => entry.coordinatorEnvironmentId === environmentId,
  );
  const words = useAtomValue(mapNodeWordsAtom(id));
  return {
    environmentId,
    Icon: profile ? PROFILE_ICONS[profile.icon] : OrbitIcon,
    color: profile ? PROFILE_ICON_COLORS[profile.iconColor] : "text-muted-foreground",
    name: profile?.name || words || gt`Coordinator`,
  };
}

function CoordinatorBadge({ id }: { readonly id: string }) {
  return useCoordinatorLook(id).name;
}

function CoordinatorCard({ id, node, children }: MapCardProps) {
  const gt = useGT();
  const anchor = useMapAnchor();
  const { environmentId, Icon, color, name } = useCoordinatorLook(id);
  const threadId = useAtomValue(mapCoordinatorThreadAtom(environmentId));
  const shell = useQuietThreadShell(
    threadId === null ? null : scopeThreadRef(environmentId, threadId),
  );
  const status = useMapHeaderStatus(id, useMapThreadStatus(environmentId, shell));
  const follows = useAtomValue(mapFollowsAtom(id));
  const awayClass = useMapAwayClass(environmentId);
  return (
    <>
      <div {...anchor("in", id)} className={awayClass}>
        <Link
          {...MAP_TARGET}
          to="/coordinator/$environmentId"
          params={{ environmentId }}
          className={cn(MAP_ROW_CLASS, "min-h-10 max-sm:min-h-11", node.needsYou && MAP_ASK_CLASS)}
        >
          <MapSlot>
            <Icon className={cn("size-4", color)} />
          </MapSlot>
          <MapTitle text={name} className="min-w-0 flex-1 font-medium text-foreground text-sm" />
          <span className="text-muted-foreground text-xs">
            <MapStatusWords status={status} className={headerTone(status)} />
          </span>
          <MapCorner environmentId={environmentId} shell={shell} />
        </Link>
      </div>
      <div className="relative ps-7">
        <span
          aria-hidden
          className="absolute start-7.5 top-0 bottom-7 w-px bg-border only:hidden"
        />
        {follows.length > 0 ? (
          // A phone draws no lines, so there each followed chat names its follower instead.
          <div
            className={cn(
              awayClass,
              "relative flex min-h-9 items-center gap-2.5 px-3 text-muted-foreground text-xs tabular-nums max-sm:hidden",
            )}
          >
            {follows.map((link) => (
              // Each line needs its own anchor, so they are stacked at the row's edge.
              <span
                key={link.id}
                {...anchor("out", link.id)}
                className="absolute inset-y-0 start-0 w-0"
              />
            ))}
            <MapSlot>
              <EyeIcon className="size-4 text-icon-muted" />
            </MapSlot>
            {gt`Follows ${{ count: follows.length }}`}
          </div>
        ) : null}
        {children}
      </div>
    </>
  );
}

export const coordinatorCard: MapCard = { Card: CoordinatorCard, Badge: CoordinatorBadge };
