import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, HostResourcesSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { CircleAlertIcon, GaugeIcon } from "lucide-react";
import { memo, use, useSyncExternalStore } from "react";

import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useEnvironmentMachines,
} from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { useCoordinatorFeed, useCoordinatorNow } from "../coordinator/useCoordinator";
import { UnknownSince } from "../coordinator/UnknownSince";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { Skeleton } from "../ui/skeleton";
import { SidebarMenuButton } from "../ui/sidebar";
import {
  formatGb,
  lineTones,
  resolveMachine,
  usesHostPoll,
  type MachineNumbers,
} from "./machineLine.logic";
import { SidebarMachineCard, TONE_TEXT_CLASS } from "./SidebarMachineCard";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("sidebar:machine-lines:idle"));

function subscribeDocumentVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

const readDocumentVisible = () =>
  typeof document === "undefined" || document.visibilityState !== "hidden";

const readServerDocumentVisible = () => true;

const ROW_CLASS =
  "flex h-7 w-full items-center gap-(--sidebar-control-gap) px-(--sidebar-row-content-inset) text-xs text-sidebar-muted-foreground/80";

function MachineName({
  environmentId,
  name,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
}) {
  const kind = useEnvironmentMachines().get(environmentId) ?? "server";
  return (
    <>
      <EnvironmentMachineIcon aria-hidden kind={kind} className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{name}</span>
    </>
  );
}

function MachineLoad({ numbers }: { readonly numbers: MachineNumbers }) {
  const gt = useGT();
  const tones = lineTones(numbers);
  return (
    <span className="shrink-0 whitespace-nowrap tabular-nums" data-machine-load="">
      <span className={TONE_TEXT_CLASS[tones.busy]} data-tone={tones.busy}>
        {tones.busy === "normal" ? null : (
          <GaugeIcon aria-hidden className="mr-0.5 inline size-3 align-[-2px]" />
        )}
        {`${numbers.busy ?? "?"}/${numbers.threads}`}
      </span>
      {" · "}
      <span className={TONE_TEXT_CLASS[tones.memory]} data-tone={tones.memory}>
        {tones.memory === "normal" ? null : (
          <GaugeIcon aria-hidden className="mr-0.5 inline size-3 align-[-2px]" />
        )}
        {gt`${{ gb: formatGb(numbers.usedBytes) }} GB`}
      </span>
    </span>
  );
}

function SidebarMachineLine({
  environmentId,
  name,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
}) {
  const gt = useGT();
  const hiddenThread = use(HiddenThreadContext);
  const documentVisible = useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentVisible,
    readServerDocumentVisible,
  );
  const active = !hiddenThread && documentVisible;
  const feed = useCoordinatorFeed(active ? environmentId : null);
  const resources = useAtomValue(
    active && usesHostPoll(feed)
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  const now = useCoordinatorNow(environmentId);
  const state = resolveMachine(feed, resources, now);

  if (state.kind === "known") {
    const { numbers, detail } = state;
    const label = gt`${{ name }}, ${{ busy: numbers.busy ?? 0 }} of ${{ threads: numbers.threads }} threads, ${{ used: formatGb(numbers.usedBytes) }} of ${{ total: formatGb(numbers.totalBytes) }} GB memory`;
    return (
      <PreviewCard>
        <PreviewCardTrigger
          delay={200}
          render={
            <SidebarMenuButton size="sm" aria-label={label} data-machine-line={environmentId} />
          }
        >
          <MachineName environmentId={environmentId} name={name} />
          <MachineLoad numbers={numbers} />
        </PreviewCardTrigger>
        <PreviewCardPopup align="start" side="top">
          <SidebarMachineCard name={name} numbers={numbers} detail={detail} />
        </PreviewCardPopup>
      </PreviewCard>
    );
  }

  return (
    <div className={ROW_CLASS} data-machine-line={environmentId}>
      <MachineName environmentId={environmentId} name={name} />
      {state.kind === "loading" ? (
        <Skeleton aria-hidden className="h-3 w-14 shrink-0" />
      ) : state.kind === "unreachable" ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
          <CircleAlertIcon aria-hidden className="size-3.5" />
          {gt`unreachable`}
        </span>
      ) : (
        <span className="shrink-0">
          <UnknownSince since={state.since} source={state.source} />
        </span>
      )}
    </div>
  );
}

export const SidebarMachineLines = memo(function SidebarMachineLines() {
  const environmentIds = useConnectedEnvironmentIds();
  const identities = useEnvironmentIdentities();
  if (environmentIds.length === 0) return null;
  const nameById = new Map(identities.map((identity) => [identity.environmentId, identity.label]));
  return (
    <div className="flex flex-col" data-machine-lines="">
      {environmentIds.map((environmentId) => (
        <SidebarMachineLine
          key={environmentId}
          environmentId={environmentId}
          name={nameById.get(environmentId) ?? environmentId}
        />
      ))}
    </div>
  );
});
