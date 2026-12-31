import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { ConciergeBellIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";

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
import { useCoordinatorLook } from "./CoordinatorMapCard";
import { mapChiefAtom, mapChildChatCountAtom, mapLinksFromAtom } from "./liveMapAtoms";
import { MAP_TARGET, type MapCard, type MapCardProps, useMapAnchor } from "./mapCard";

function ChiefBadge() {
  const gt = useGT();
  return (
    <>
      <ConciergeBellIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
      <span>{gt`Chief`}</span>
    </>
  );
}

function CoordinatorLine({ linkId, to }: { readonly linkId: string; readonly to: string }) {
  const anchor = useMapAnchor();
  const { Icon, color, name } = useCoordinatorLook(to);
  const count = useAtomValue(mapChildChatCountAtom(to));
  return (
    <div
      {...anchor("out", linkId, color)}
      className="flex min-h-8 items-center gap-2.5 px-3 text-sm max-sm:hidden"
    >
      <MapSlot>
        <Icon className={cn("size-4", color)} />
      </MapSlot>
      <MapTitle text={name} className="min-w-0 flex-1" />
      <span className="text-muted-foreground text-xs tabular-nums">{count}</span>
    </div>
  );
}

function ChiefCard({ id, node, children }: MapCardProps) {
  const gt = useGT();
  const chief = useAtomValue(mapChiefAtom);
  const shell = useQuietThreadShell(
    chief === null ? null : scopeThreadRef(chief.environmentId, chief.threadId),
  );
  const links = useAtomValue(mapLinksFromAtom(id));
  return (
    <>
      <Link
        {...MAP_TARGET}
        to="/chief"
        className={cn(MAP_ROW_CLASS, "min-h-12 py-1.5", node.needsYou && MAP_ASK_CLASS)}
      >
        <MapSlot>
          <ConciergeBellIcon className="size-4.5 text-foreground" />
        </MapSlot>
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-sm text-foreground leading-5">{gt`Chief`}</span>
          <span className="block text-muted-foreground text-xs leading-4.5">
            {chief === null ? null : chief.on ? (
              <ChiefStatus id={id} environmentId={chief.environmentId} shell={shell} />
            ) : (
              gt`Switched off`
            )}
          </span>
        </span>
      </Link>
      {children}
      <MapFollowsRow
        linkIds={links.filter((link) => !link.to.startsWith("coordinator:")).map((link) => link.id)}
        tone="text-muted-foreground"
      />
      {links
        .filter((link) => link.to.startsWith("coordinator:"))
        .map((link) => (
          <CoordinatorLine key={link.id} linkId={link.id} to={link.to} />
        ))}
    </>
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
  return (
    <>
      <MapStatusWords status={status} />
      <MapHelpers status={status} shell={shell} />
    </>
  );
}

export const chiefCard: MapCard = { Card: ChiefCard, Badge: ChiefBadge };
