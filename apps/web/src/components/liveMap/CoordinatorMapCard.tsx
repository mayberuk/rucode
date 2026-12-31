import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { OrbitIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";

import { PROFILE_ICON_COLORS, PROFILE_ICONS } from "../sidebar/profiles/profileLook";
import { sidebarProfilesAtom } from "../sidebar/profiles/useSidebarProfiles";
import {
  MAP_ASK_CLASS,
  MAP_ROW_CLASS,
  MapFollowsRow,
  MapHelpers,
  MapSlot,
  MapStatusWords,
  MapTitle,
  useMapHeaderStatus,
  useMapThreadStatus,
} from "./ChatMapCard";
import {
  mapCoordinatorThreadAtom,
  mapCutAtom,
  mapLinksFromAtom,
  mapNodeWordsAtom,
} from "./liveMapAtoms";
import { MAP_TARGET, type MapCard, type MapCardProps, useMapAnchor } from "./mapCard";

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
  const { Icon, color, name } = useCoordinatorLook(id);
  return (
    <>
      <Icon aria-hidden className={cn("size-3.5 shrink-0", color)} />
      <span>{name}</span>
    </>
  );
}

function CoordinatorCard({ id, node, children }: MapCardProps) {
  const anchor = useMapAnchor();
  const { environmentId, Icon, color, name } = useCoordinatorLook(id);
  const threadId = useAtomValue(mapCoordinatorThreadAtom(environmentId));
  const shell = useQuietThreadShell(
    threadId === null ? null : scopeThreadRef(environmentId, threadId),
  );
  const status = useMapHeaderStatus(id, useMapThreadStatus(environmentId, shell));
  const follows = useAtomValue(mapLinksFromAtom(id));
  const cut = useAtomValue(mapCutAtom(environmentId));
  return (
    <>
      <div {...anchor("in", id, color)}>
        <Link
          {...MAP_TARGET}
          to="/coordinator/$environmentId"
          params={{ environmentId }}
          className={cn(MAP_ROW_CLASS, "min-h-10 max-sm:min-h-11", node.needsYou && MAP_ASK_CLASS)}
        >
          <MapSlot>
            <Icon className={cn("size-4", color)} />
          </MapSlot>
          <span className="flex min-w-0 flex-1 items-center gap-2.5 max-sm:flex-col max-sm:items-start max-sm:gap-0 max-sm:py-1">
            <MapTitle
              text={name}
              className="min-w-0 max-w-full font-medium text-sm text-foreground sm:flex-1"
            />
            <MapHelpers status={status} shell={shell} />
          </span>
          <span className="text-xs">
            <MapStatusWords status={status} />
          </span>
        </Link>
      </div>
      <MapFollowsRow linkIds={follows.map((link) => link.id)} tone={color} />
      {follows.length > 0 ? (
        // Parts the followed chats, which have no rows here, from the ones listed below.
        <div className="mx-3 my-1 border-border border-t last:hidden max-sm:hidden" />
      ) : null}
      {children}
      {cut > 0 ? (
        <div className="px-3 py-1 ps-13.5 text-muted-foreground text-xs tabular-nums">+{cut}</div>
      ) : null}
    </>
  );
}

export const coordinatorCard: MapCard = { Card: CoordinatorCard, Badge: CoordinatorBadge };
