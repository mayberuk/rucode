import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { ConciergeBellIcon, EyeIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";

import {
  headerTone,
  MAP_ASK_CLASS,
  MapCorner,
  MapHelperCount,
  MapSlot,
  MapStatusWords,
  useMapAwayClass,
  useMapHeaderStatus,
  useMapThreadStatus,
} from "./ChatMapCard";
import {
  mapChiefAtom,
  mapFollowsAtom,
  mapHelperCountAtom,
  severalMachinesAtom,
} from "./liveMapAtoms";
import {
  MAP_ROW_CLASS,
  MAP_TARGET,
  type MapCard,
  type MapCardProps,
  useMapAnchor,
} from "./mapCard";

function ChiefBadge() {
  const gt = useGT();
  return gt`Chief`;
}

function ChiefCard({ id, node }: MapCardProps) {
  const gt = useGT();
  const anchor = useMapAnchor();
  const chief = useAtomValue(mapChiefAtom);
  const ref = chief === null ? null : scopeThreadRef(chief.environmentId, chief.threadId);
  const shell = useQuietThreadShell(ref);
  const follows = useAtomValue(mapFollowsAtom(id)).length;
  const helpers = useAtomValue(mapHelperCountAtom(ref === null ? "" : scopedThreadKey(ref)));
  const several = useAtomValue(severalMachinesAtom);
  return (
    <div
      {...anchor("in", id)}
      className={cn(
        useMapAwayClass(chief?.environmentId),
        "sm:w-max sm:max-w-96",
        several ? "sm:min-w-69.5" : "sm:min-w-61.5",
      )}
    >
      <Link
        {...MAP_TARGET}
        to="/chief"
        className={cn(MAP_ROW_CLASS, "min-h-12 py-1.5", node.needsYou && MAP_ASK_CLASS)}
      >
        <MapSlot>
          <ConciergeBellIcon className="size-4.5 text-foreground" />
        </MapSlot>
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-foreground text-sm leading-5">{gt`Chief`}</span>
          <span className="flex items-center gap-x-3 text-muted-foreground text-xs leading-4.5">
            {chief === null ? null : chief.on ? (
              <ChiefStatus id={id} environmentId={chief.environmentId} shell={shell} />
            ) : (
              gt`Switched off`
            )}
            {follows > 0 ? (
              <span className="flex items-center gap-1 whitespace-nowrap tabular-nums">
                <EyeIcon aria-hidden className="size-3.5 text-icon-muted" />
                {gt`Follows ${{ count: follows }}`}
              </span>
            ) : null}
            {helpers > 0 ? <MapHelperCount count={helpers} /> : null}
            {chief === null ? null : (
              <MapCorner environmentId={chief.environmentId} shell={shell} />
            )}
          </span>
        </span>
      </Link>
    </div>
  );
}

function ChiefStatus({
  id,
  environmentId,
  shell,
}: {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly shell: EnvironmentThreadShell | null;
}) {
  const status = useMapHeaderStatus(id, useMapThreadStatus(environmentId, shell));
  return <MapStatusWords status={status} className={headerTone(status)} />;
}

export const chiefCard: MapCard = { Card: ChiefCard, Badge: ChiefBadge };
