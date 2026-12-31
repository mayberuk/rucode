import { useAtomValue } from "@effect/atom-react";
import { deadlineAfter, deadlineStore, toServerClock } from "@t3tools/client-runtime/clock";
import { isAuthorizationFailure } from "@t3tools/client-runtime/rpc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  worstHostPressureLevel,
  type HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, useGT } from "gt-react";
import { CircleAlertIcon, GaugeIcon, TriangleAlertIcon } from "lucide-react";
import { memo, use, useSyncExternalStore } from "react";

import { groupEnvironmentsByMachine } from "@t3tools/client-runtime/machine-identity";
import { coordinatorSnapshotAtomFamily } from "../../rpc/coordinator";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useEnvironmentMachines,
} from "../../state/environments";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { HiddenThreadContext } from "../chat/backgroundThread";
import {
  classifyCoordinatorFailure,
  serverNow,
  type Tone,
} from "../coordinator/coordinatorView.logic";
import { UnknownSince } from "../coordinator/UnknownSince";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { Skeleton } from "../ui/skeleton";
import { SidebarMenuButton } from "../ui/sidebar";
import {
  formatGb,
  lineTones,
  resolveMachine,
  RESOURCES_BUDGET_MS,
  type MachineFeed,
  type MachineNumbers,
  type MachineState,
} from "./machineLine.logic";
import { SidebarMachineCard, TONE_TEXT_CLASS } from "./SidebarMachineCard";

const idleResources = AsyncResult.initial<HostResourcesSnapshot, never>();

interface MachineReading {
  readonly feed: MachineFeed;
  readonly resources: AsyncResult.AsyncResult<HostResourcesSnapshot, unknown>;
  readonly lastGood?: string | undefined;
}

const machineReadingAtom = Atom.family((environmentId: EnvironmentId) => {
  const snapshot = coordinatorSnapshotAtomFamily({ environmentId, input: {} });
  return Atom.make((get): MachineReading => {
    const result = get(snapshot);
    const lastGood = Option.getOrUndefined(get.self<MachineReading>())?.lastGood;
    switch (result._tag) {
      case "Success":
        return {
          feed: { kind: "live", snapshot: result.value },
          resources: idleResources,
          lastGood: result.value.host.value === null ? lastGood : result.value.host.observedAt,
        };
      case "Failure": {
        if (
          isAuthorizationFailure(result.cause) ||
          classifyCoordinatorFailure(result.cause) !== "failed"
        ) {
          return {
            feed: { kind: "unavailable" },
            resources: get(serverEnvironment.liveHostResources({ environmentId, input: {} })),
            lastGood,
          };
        }
        const previous = Option.getOrUndefined(result.previousSuccess);
        return {
          feed:
            previous === undefined
              ? { kind: "failed" }
              : { kind: "lost", snapshot: previous.value },
          resources: idleResources,
          lastGood,
        };
      }
      case "Initial":
        return { feed: { kind: "loading" }, resources: idleResources, lastGood };
    }
  });
});

function readingDeadline({ feed, resources }: MachineReading) {
  if (feed.kind === "unavailable" && resources._tag === "Success") {
    return resources.value.sampledAt + RESOURCES_BUDGET_MS;
  }
  if (feed.kind !== "live") return Infinity;
  const { host, sources } = feed.snapshot;
  const health = sources.find(({ source }) => source === host.source);
  return Math.min(
    host.budgetSeconds === null
      ? Infinity
      : Date.parse(host.observedAt) + host.budgetSeconds * 1000,
    health?.lastHeardAt == null
      ? Infinity
      : Date.parse(health.lastHeardAt) + health.budgetSeconds * 1000,
  );
}

const machineStateAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const reading = get(machineReadingAtom(environmentId));
    // Freshness budgets include their final millisecond, on the reporting server's clock.
    const expiresAt = readingDeadline(reading) + 1 - toServerClock(environmentId, 0);
    if (Number.isFinite(expiresAt)) {
      get.addFinalizer(deadlineStore(expiresAt).subscribe(() => get.refreshSelf()));
    }
    return resolveMachine(
      reading.feed,
      reading.resources,
      serverNow(environmentId, deadlineAfter(0)),
      reading.lastGood,
    );
  }),
);

const machineReadingsAtom = Atom.family((key: string) => {
  const environmentIds: ReadonlyArray<EnvironmentId> = JSON.parse(key);
  return Atom.make(
    (get) =>
      new Map(
        environmentIds.map((environmentId) => [
          environmentId,
          get(machineStateAtom(environmentId)),
        ]),
      ),
  );
});

function subscribeDocumentVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

const readDocumentVisible = () =>
  typeof document === "undefined" || document.visibilityState !== "hidden";

const readServerDocumentVisible = () => true;

interface LoginLine {
  readonly id: string;
  readonly label: string;
  readonly usage: { readonly threads: number; readonly memoryBytes: number | null } | undefined;
  readonly tone: Tone;
}

interface MachineLine {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly state: MachineState;
  readonly logins: ReadonlyArray<LoginLine>;
  readonly warns: boolean;
}

const statePriority = { known: 3, unknown: 2, loading: 1, unreachable: 0 } as const;

export function useSidebarMachines(enabled = true) {
  const hiddenThread = use(HiddenThreadContext);
  const documentVisible = useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentVisible,
    readServerDocumentVisible,
  );
  const ids = useConnectedEnvironmentIds();
  const identities = useEnvironmentIdentities();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const pressures = useAtomValue(environmentHostPressureAtom);
  const labels = new Map(identities.map(({ environmentId, label }) => [environmentId, label]));
  const entries = ids.flatMap((environmentId) => {
    const config = presentations.get(environmentId)?.serverConfig;
    if (config?.environment.devServer === true) return [];
    return [
      {
        environmentId,
        label: labels.get(environmentId) ?? environmentId,
        machineKey: config?.environment.host?.machineKey ?? null,
        machineLabel: config?.environment.host?.machineLabel ?? null,
        login: config?.host?.login ?? null,
        devServer: false,
      },
    ];
  });
  const active = enabled && !hiddenThread && documentVisible && entries.length > 0;
  const readings = useAtomValue(
    machineReadingsAtom(
      JSON.stringify(active ? entries.map(({ environmentId }) => environmentId) : []),
    ),
  );
  const machines = groupEnvironmentsByMachine(entries).map(
    ({ machineLabel, logins }): MachineLine => {
      const first = logins[0]!;
      let state: MachineState = { kind: "unreachable" };
      const loginById = new Map<string, { label: string; login: string | null; tone: Tone }>();
      for (const login of logins) {
        const candidate = readings.get(login.environmentId) ?? { kind: "loading" as const };
        if (
          statePriority[candidate.kind] > statePriority[state.kind] ||
          (candidate.kind === "known" &&
            state.kind === "known" &&
            candidate.detail.platform !== null &&
            state.detail.platform === null) ||
          (candidate.kind === "known" &&
            state.kind === "known" &&
            candidate.detail.groups?.kind === "login" &&
            state.detail.groups?.kind !== "login")
        ) {
          state = candidate;
        }
        const pressure = active ? pressures.get(login.environmentId) : undefined;
        const level = pressure === undefined ? "none" : worstHostPressureLevel(pressure);
        const id =
          login.login === null ? `environment:${login.environmentId}` : `login:${login.login}`;
        const previous = loginById.get(id);
        const tone = level === "severe" ? "critical" : level === "elevated" ? "warning" : "normal";
        if (previous === undefined || tone === "critical" || previous.tone === "normal") {
          loginById.set(id, { label: login.login ?? login.label, login: login.login, tone });
        }
      }
      const tones = state.kind === "known" ? lineTones(state.numbers) : null;
      const usage =
        state.kind === "known" && state.detail.groups?.kind === "login"
          ? new Map(state.detail.groups.rows.map((row) => [row.label, row]))
          : null;
      return {
        environmentId: first.environmentId,
        name: machineLabel,
        state,
        logins:
          loginById.size < 2
            ? []
            : [...loginById].map(([id, { label, login, tone }]) => ({
                id,
                label,
                tone,
                usage: login === null ? undefined : usage?.get(login),
              })),
        warns:
          (tones !== null && (tones.busy !== "normal" || tones.memory !== "normal")) ||
          [...loginById.values()].some(({ tone }) => tone !== "normal"),
      };
    },
  );
  return { machines, warns: machines.some((machine) => machine.warns) };
}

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

function SidebarMachineLine({ environmentId, name, state }: MachineLine) {
  const gt = useGT();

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
        <PreviewCardPopup
          side="top"
          collisionAvoidance={{ side: "none" }}
          className="max-h-(--available-height) overflow-auto"
        >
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

function MachineLoginLine({ label, tone, usage }: LoginLine) {
  const gt = useGT();
  const threads =
    usage === undefined
      ? null
      : gt`${plural(
          { count: usage.threads },
          {
            one: part`${{ count: usage.threads }} thread`,
            other: part`${{ count: usage.threads }} threads`,
          },
        )}`;
  const memory = usage?.memoryBytes == null ? null : gt`${{ gb: formatGb(usage.memoryBytes) }} GB`;
  return (
    <div
      className="flex h-6.5 items-center gap-2 ps-8 pe-(--sidebar-row-content-inset) text-xs text-sidebar-muted-foreground/80"
      data-machine-login={label}
      data-tone={tone}
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {tone !== "normal" ? (
        <TriangleAlertIcon
          className={`size-3 shrink-0 ${TONE_TEXT_CLASS[tone]}`}
          aria-label={gt`Pressure`}
        />
      ) : null}
      {threads !== null ? (
        <span
          className={`shrink-0 whitespace-nowrap tabular-nums ${tone === "normal" ? "" : TONE_TEXT_CLASS[tone]}`}
        >
          {threads}
          {memory === null ? null : ` · ${memory}`}
        </span>
      ) : null}
    </div>
  );
}

export const SidebarMachineLines = memo(function SidebarMachineLines({
  machines,
}: {
  readonly machines: ReadonlyArray<MachineLine>;
}) {
  if (machines.length === 0) return null;
  return (
    <div
      className="flex max-h-56 flex-col overflow-y-auto border-b border-sidebar-border pb-1"
      data-machine-lines=""
    >
      {machines.map((machine) => (
        <div key={machine.environmentId}>
          <SidebarMachineLine {...machine} />
          {machine.logins.map((login) => (
            <MachineLoginLine key={login.id} {...login} />
          ))}
        </div>
      ))}
    </div>
  );
});
