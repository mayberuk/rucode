import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { besideKey, type MapColumn, type MapNode } from "@t3tools/client-runtime/state/live-map";
import {
  helperSince,
  helperState,
  type HelperState,
} from "@t3tools/client-runtime/state/live-map/helper";
import { resolveThreadProviderStack } from "@t3tools/client-runtime/state/models";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";
import { BotIcon, ChevronDownIcon } from "lucide-react";
import { use, useId, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { environmentThreadShells } from "~/state/threads";
import { buildThreadRouteParams } from "~/threadRoutes";

import { threadRelationshipStatusLabel } from "../chat/ThreadRelationshipIcon";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import type { SidebarProviderEntry } from "../sidebar/SidebarThreadRow";
import { TopStatusIcon } from "../sidebar/threadRunStatus";
import {
  MapCardsContext,
  MapHelperCount,
  MapMachineIcon,
  MapModelIcon,
  MapSince,
  MapTitle,
  useMapAwayClass,
  useProviderEntry,
} from "./ChatMapCard";
import { liveMapView, mapHelperGroupAtom, mapHelperOwnersAtom } from "./liveMapAtoms";
import { MAP_DIM_CLASS } from "./MapCanvas";
import { MAP_TARGET, useMapAnchor } from "./mapCard";

const FRAME_CLASS = cn("relative rounded-lg border bg-card", MAP_DIM_CLASS);
const FOCUS_CLASS =
  "rounded-lg outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const TEXT_CLASS = "flex items-center gap-2.5 px-2.5 py-1.5 text-xs leading-4";

const STATES: Record<HelperState, { readonly status: string; readonly tone?: string }> = {
  failed: { status: "failed", tone: "text-error-foreground" },
  stopped: { status: "interrupted", tone: "text-warning-foreground" },
  running: { status: "running", tone: "text-info-foreground" },
  waiting: { status: "waiting" },
  queued: { status: "queued" },
  done: { status: "completed", tone: "text-success-foreground" },
};

const helperRef = (id: string) => parseScopedThreadKey(id.slice("helper:".length));

/** One icon for each kind of agent behind a fold. */
const foldedProvidersAtom = Atom.family((ownerId: string) =>
  Atom.make((get): ReadonlyArray<SidebarProviderEntry> => {
    const entries = get(sidebarProviderEntriesAtom);
    const found = new Map<string, SidebarProviderEntry>();
    for (const id of get(mapHelperGroupAtom(ownerId)).folded?.helpers ?? []) {
      const ref = helperRef(id);
      const shell = ref && get(environmentThreadShells.quietThreadShellAtom(ref));
      const instanceId = shell ? resolveThreadProviderStack(shell).at(-1) : undefined;
      const entry = ref && instanceId ? entries.get(ref.environmentId)?.get(instanceId) : undefined;
      if (entry) found.set(`${entry.driverKind} ${entry.acpRegistryAgentId ?? ""}`, entry);
    }
    return [...found].sort(([left], [right]) => (left < right ? -1 : 1)).map(([, entry]) => entry);
  }).pipe(Atom.withEquality(Equal.equals)),
);

function HelperFailedIcon() {
  return <TopStatusIcon icon="failed" className="me-1 inline-block align-[-2px] text-error" />;
}

function Helper({
  id,
  ownerMachine,
  wide,
}: {
  readonly id: string;
  readonly ownerMachine: string | undefined;
  readonly wide: boolean;
}) {
  const node = useAtomValue(liveMapView.node(id));
  if (node === null) return null;
  return node.count === undefined ? (
    <NamedHelper id={id} elsewhere={node.machine !== ownerMachine} wide={wide} />
  ) : (
    <UnnamedHelpers node={node} count={node.count} />
  );
}

/** Running helpers the server counts but has sent no thread for. */
function UnnamedHelpers({ node, count }: { readonly node: MapNode; readonly count: number }) {
  return (
    <div className={cn(useMapAwayClass(node.machine), TEXT_CLASS, "text-muted-foreground")}>
      <BotIcon aria-hidden className="size-4 shrink-0" />
      <MapHelperCount count={count} />
    </div>
  );
}

function NamedHelper({
  id,
  elsewhere,
  wide,
}: {
  readonly id: string;
  readonly elsewhere: boolean;
  readonly wide: boolean;
}) {
  const m = useMessages();
  const ref = helperRef(id)!;
  const shell = useQuietThreadShell(ref);
  const title = useAtomValue(liveMapView.node(id), (node) => node?.words);
  const entry = useProviderEntry(ref.environmentId, shell);
  const awayClass = useMapAwayClass(ref.environmentId);
  if (shell === null) return null;
  const state = helperState(shell.source);
  const { status, tone } = STATES[state];
  return (
    <div className={awayClass}>
      <Link
        {...MAP_TARGET}
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(ref)}
        className={cn(TEXT_CLASS, FOCUS_CLASS, wide && "min-h-11")}
      >
        {entry ? (
          <MapModelIcon entry={entry} className="size-4" />
        ) : (
          <BotIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        )}
        <span className={cn("flex min-w-0 flex-1", wide ? "items-center gap-3" : "flex-col")}>
          <MapTitle text={title} className={cn("min-w-0 text-foreground", wide && "flex-1")} />
          <span className="shrink-0 whitespace-nowrap text-muted-foreground">
            {state === "failed" ? <HelperFailedIcon /> : null}
            <span className={tone}>{threadRelationshipStatusLabel(status, m)}</span>{" "}
            <MapSince atMs={helperSince(shell.source) - toServerClock(ref.environmentId, 0)} />
          </span>
        </span>
        {elsewhere ? (
          <span className="inline-flex self-end text-muted-foreground">
            <MapMachineIcon machine={ref.environmentId} />
          </span>
        ) : null}
      </Link>
    </div>
  );
}

function HelperFold({
  ownerId,
  open,
  children,
}: {
  readonly ownerId: string;
  readonly open: boolean;
  readonly children: ReactNode;
}) {
  const setOpened = useAtomSet(liveMapView.opened(besideKey(ownerId)));
  return (
    <button
      type="button"
      {...MAP_TARGET}
      aria-expanded={open}
      onClick={() => setOpened(!open)}
      className={cn(
        FOCUS_CLASS,
        "flex h-7.5 w-full cursor-pointer items-center gap-2 whitespace-nowrap px-2.5 text-start text-muted-foreground text-xs hover:text-foreground pointer-coarse:h-11",
      )}
    >
      {children}
      <ChevronDownIcon
        aria-hidden
        className={cn(
          "ms-auto size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
          !open && "-rotate-90 rtl:rotate-90",
        )}
      />
    </button>
  );
}

function FoldedHelpers({ ownerId }: { readonly ownerId: string }) {
  const gt = useGT();
  const { folded } = useAtomValue(mapHelperGroupAtom(ownerId));
  const providers = useAtomValue(foldedProvidersAtom(ownerId));
  if (folded === null) return null;
  return (
    <>
      <span className="flex gap-1.5">
        {providers.map((entry) => (
          <MapModelIcon key={entry.instanceId} entry={entry} className="size-3.5" />
        ))}
      </span>
      <MapHelperCount count={folded.count} />
      {folded.failed > 0 ? (
        <span className="text-error-foreground tabular-nums">
          <HelperFailedIcon />
          {gt`${{ count: folded.failed }} failed`}
        </span>
      ) : null}
      {folded.stopped > 0 ? (
        <span className="text-warning-foreground tabular-nums">
          {gt`${{ count: folded.stopped }} stopped`}
        </span>
      ) : null}
    </>
  );
}

function HelperGroup({ ownerId, wide }: { readonly ownerId: string; readonly wide: boolean }) {
  const gt = useGT();
  const anchor = useMapAnchor();
  const group = useAtomValue(mapHelperGroupAtom(ownerId));
  const machine = useAtomValue(liveMapView.node(ownerId), (node) => node?.machine);
  const foldAway = useMapAwayClass(machine);
  const key = besideKey(ownerId);
  const fold =
    group.opened || group.folded !== null || group.more > 0 || group.done > 0 ? (
      <div className={foldAway}>
        <HelperFold ownerId={ownerId} open={group.opened}>
          {group.opened ? (
            gt`Show fewer`
          ) : group.folded !== null ? (
            <FoldedHelpers ownerId={ownerId} />
          ) : (
            <>
              {group.more > 0 ? (
                <span className="tabular-nums">{gt`${{ count: group.more }} more`}</span>
              ) : null}
              {group.done > 0 ? (
                <span className="flex items-center gap-1.5 tabular-nums">
                  <TopStatusIcon icon="done" className="text-success-foreground" />
                  {gt`${{ count: group.done }} done`}
                </span>
              ) : null}
            </>
          )}
        </HelperFold>
      </div>
    ) : null;
  if (wide) {
    return (
      <div className="rounded-xl border bg-card py-0.5">
        {group.shown.map((id) => (
          <Helper key={id} id={id} ownerMachine={machine} wide />
        ))}
        {fold}
      </div>
    );
  }
  return (
    <div data-map-beside={ownerId} className="flex flex-col gap-1.5">
      {group.shown.map((id) => (
        <div key={id} data-map-frame={id} {...anchor("in", id)} className={FRAME_CLASS}>
          <Helper id={id} ownerMachine={machine} wide={false} />
        </div>
      ))}
      {fold === null || group.opened ? (
        fold
      ) : (
        <div data-map-frame={key} data-map-fold={key} className={FRAME_CLASS}>
          {fold}
        </div>
      )}
    </div>
  );
}

/** The helpers of a column's chats, each group level with its chat. */
export function HelperColumn({ column }: { readonly column: "talk" | "coordinators" }) {
  const gt = useGT();
  const titleId = useId();
  const owners = useAtomValue(mapHelperOwnersAtom(column));
  if (owners.length === 0) return null;
  return (
    <section
      aria-labelledby={titleId}
      data-map-helpers
      className={cn(
        "relative z-1 row-start-2 flex w-56 flex-col",
        column === "talk" ? "col-start-1" : "col-start-4",
      )}
    >
      <h2
        id={titleId}
        className="h-7 px-2.5 font-medium text-muted-foreground text-xs"
      >{gt`Helpers`}</h2>
      {owners.map((id) => (
        <HelperGroup key={id} ownerId={id} wide={false} />
      ))}
    </section>
  );
}

function OwnerName({ id }: { readonly id: string }) {
  const cards = use(MapCardsContext);
  const kind = useAtomValue(liveMapView.node(id), (node) => node?.kind);
  const Badge = kind === undefined ? undefined : cards[kind]?.Badge;
  return Badge ? <Badge id={id} /> : null;
}

const COLUMNS: ReadonlyArray<MapColumn> = ["chief", "talk", "coordinators"];
const allOwnersAtom = Atom.make((get) =>
  COLUMNS.flatMap((column) => get(mapHelperOwnersAtom(column))),
);

/** Every helper under the cards, for a phone. */
export function HelperList() {
  const gt = useGT();
  const titleId = useId();
  const owners = useAtomValue(allOwnersAtom);
  if (owners.length === 0) return null;
  return (
    <section aria-labelledby={titleId}>
      <h2
        id={titleId}
        className="px-3 pb-2.5 font-medium text-muted-foreground text-xs"
      >{gt`Helpers`}</h2>
      <div className="flex flex-col gap-4">
        {owners.map((id) => (
          <div key={id}>
            <h3 dir="auto" className="truncate px-3 pb-1.5 text-foreground text-xs">
              <OwnerName id={id} />
            </h3>
            <HelperGroup ownerId={id} wide />
          </div>
        ))}
      </div>
    </section>
  );
}
