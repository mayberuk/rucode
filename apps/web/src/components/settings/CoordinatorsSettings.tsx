import { useAtomValue } from "@effect/atom-react";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  CoordinatorProfile,
  CoordinatorSnapshot,
  GrantAction,
  GrantEntry,
} from "@t3tools/contracts/coordinator";
import { resolveEnvironmentMachineKind, type ServerProvider } from "@t3tools/contracts/server";
import { Link, useSearch } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useLocale } from "gt-react";
import { CircleAlertIcon, OrbitIcon, ServerOffIcon } from "lucide-react";
import { useState } from "react";

import {
  removeCoordinator,
  retireCoordinatorStandingOrder,
  startCoordinatorFresh,
  switchCoordinator,
  updateCoordinator,
  upsertCoordinatorGrantEntry,
  upsertCoordinatorStandingOrder,
} from "../../rpc/coordinator";
import {
  useEnvironmentProviders,
  useEnvironments,
  type EnvironmentPresentation,
} from "../../state/environments";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { showFact, type SettledFeed } from "../coordinator/coordinatorView.logic";
import { UnknownSince } from "../coordinator/UnknownSince";
import {
  refreshCoordinatorFeed,
  useCoordinatorFeed,
  useCoordinatorHomes,
  useCoordinatorNow,
} from "../coordinator/useCoordinator";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import {
  ChiefSettingsSection,
  SaveError,
  SettingsSkeletonRow,
  useSaved,
} from "./ChiefSettingsSection";
import {
  commandOutcome,
  CoordinatorProfileDialog,
  ScopePatternIcon,
} from "./CoordinatorProfileDialog";
import { MachinesSettings } from "./MachinesSettings";
import { MemoryList } from "./MemoryList";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { SettingsGroup } from "./SettingsGroup";
import { WatcherSettingsSection } from "./WatcherSettingsSection";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
} from "./settingsLayout";

const LISTED_PHASES = new Set(["connected", "reconnecting"]);

function environmentLine(
  environment: EnvironmentPresentation,
  all: ReadonlyArray<EnvironmentPresentation>,
) {
  const machineLabel = environment.serverConfig?.environment.host?.machineLabel;
  const login = environment.serverConfig?.host?.login;
  return machineLabel && login
    ? `${machineLabel} · ${login}`
    : settingsScopeEnvironmentLabel(environment, all);
}

function StartFreshDialog({
  environmentId,
  name,
  onClose,
  onRefused,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly onClose: () => void;
  readonly onRefused: (detail: string) => void;
}) {
  const gt = useGT();
  const startFresh = useAtomCommand(startCoordinatorFresh, { reportFailure: false });
  const [busy, setBusy] = useState(false);

  const confirm = async () => {
    setBusy(true);
    const outcome = commandOutcome(await startFresh({ environmentId, input: {} }));
    setBusy(false);
    if (outcome.kind === "unknown") refreshCoordinatorFeed(environmentId);
    if (outcome.kind === "refused") {
      onRefused(outcome.detail ?? gt`The coordinator did not start fresh.`);
    }
    onClose();
  };

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Start ${{ name }} fresh?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {gt`Its next turn opens a new session. The chat stays.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {gt`Cancel`}
          </Button>
          <Button disabled={busy} onClick={() => void confirm()}>
            {gt`Start fresh`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function RemoveDialog({
  environmentId,
  name,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const remove = useAtomCommand(removeCoordinator, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    const outcome = commandOutcome(await remove({ environmentId, input: {} }));
    setBusy(false);
    if (outcome.kind === "refused") {
      setError(outcome.detail ?? gt`The coordinator was not removed.`);
      return;
    }
    if (outcome.kind === "unknown") refreshCoordinatorFeed(environmentId);
    onClose();
  };

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Remove ${{ name }}?`}</AlertDialogTitle>
          <AlertDialogDescription render={<div />}>
            <ul className="list-disc space-y-1 ps-4">
              <li>{gt`Its threads are released and its open calls close.`}</li>
              <li>{gt`Its chat moves to Settled.`}</li>
              <li>{gt`Permissions and what it remembers stay. You can create a coordinator here again.`}</li>
            </ul>
          </AlertDialogDescription>
          {error === null ? null : (
            <p
              role="alert"
              className="flex items-center gap-1.5 text-xs text-destructive-foreground"
            >
              <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
              <span className="min-w-0">{error}</span>
            </p>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {gt`Cancel`}
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void confirm()}>
            {busy ? gt`Removing…` : gt`Remove`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function modelName(profile: CoordinatorProfile, providers: ReadonlyArray<ServerProvider>) {
  return (
    providers
      .find((provider) => provider.instanceId === profile.providerInstanceId)
      ?.models.find((model) => model.slug === profile.model)?.name ?? profile.model
  );
}

function ScopeChips({ scope }: { readonly scope: CoordinatorProfile["scope"] }) {
  const gt = useGT();
  if (scope.patterns.length === 0 && !scope.unmatched) return null;
  return (
    <ul aria-label={gt`Scope`} className="flex flex-wrap gap-1">
      {scope.patterns.map((pattern) => (
        <li key={pattern}>
          <Badge variant="outline">
            <ScopePatternIcon pattern={pattern} />
            {pattern}
          </Badge>
        </li>
      ))}
      {scope.unmatched ? (
        <li>
          <span className="inline-flex h-4.5 items-center text-xs text-muted-foreground">
            {gt`anything unmatched`}
          </span>
        </li>
      ) : null}
    </ul>
  );
}

function DailyLimitRow({
  environmentId,
  feed,
  profile,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly feed: SettledFeed;
  readonly profile: CoordinatorProfile;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const now = useCoordinatorNow(environmentId);
  const update = useAtomCommand(updateCoordinator, { reportFailure: false });
  const saved = useSaved(profile.dailyBudgetUsd, feed.snapshot);
  const [draft, setDraft] = useState<string | null>(null);
  const dollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
  const stops = profile.limitStops === true;
  const spend = showFact(feed.snapshot.spend, feed, now);

  const apply = (evenIfUnchanged: boolean) => {
    const usd = draft === null ? saved.value : Number(draft);
    setDraft(null);
    if (!(usd > 0) || (usd === saved.value && !evenIfUnchanged)) return;
    void saved.save(
      usd,
      () => update({ environmentId, input: { dailyBudgetUsd: usd } }),
      () => refreshCoordinatorFeed(environmentId),
    );
  };

  return (
    <SettingsRow
      title={gt`Daily limit`}
      description={
        !stops ? (
          gt`${{ budget: dollars.format(profile.dailyBudgetUsd) }} a day, not stopping work`
        ) : spend.kind === "unknown" ? (
          <UnknownSince since={spend.since} source={spend.source} />
        ) : (
          gt`${{ spent: dollars.format(spend.value.usd) }} used today`
        )
      }
      control={
        <>
          {stops ? null : (
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || saved.busy}
              onClick={() => apply(true)}
            >
              {gt`Save`}
            </Button>
          )}
          <Input
            aria-label={gt`Daily limit in dollars`}
            inputMode="decimal"
            className="w-24 text-end"
            disabled={disabled || saved.busy}
            value={`$${draft ?? saved.value}`}
            onChange={(event) => setDraft(event.target.value.replace(/[^\d.]/g, ""))}
            // An unchanged limit is sent only by Save or Enter: sending it makes an old one stop work.
            onBlur={() => apply(false)}
            onKeyDown={(event) => {
              if (event.key === "Enter") apply(!stops);
              if (event.key === "Escape") setDraft(null);
            }}
          />
        </>
      }
    >
      <SaveError error={saved.error} />
    </SettingsRow>
  );
}

function CoordinatingRow({
  environmentId,
  snapshot,
  profile,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: CoordinatorSnapshot;
  readonly profile: CoordinatorProfile;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const switchOn = useAtomCommand(switchCoordinator, { reportFailure: false });
  const saved = useSaved(profile.switchedOffAt == null, snapshot);
  const title = gt`Coordinate this workspace`;
  return (
    <SettingsRow
      title={title}
      description={
        snapshot.runState === "limit"
          ? gt`Stopped at today's limit`
          : snapshot.runState === "stopping"
            ? gt`Stopping…`
            : undefined
      }
      control={
        <Switch
          aria-label={title}
          checked={saved.value}
          disabled={disabled || saved.busy}
          onCheckedChange={(on) =>
            void saved.save(
              on,
              () => switchOn({ environmentId, input: { on } }),
              () => refreshCoordinatorFeed(environmentId),
            )
          }
        />
      }
    >
      <SaveError error={saved.error} />
    </SettingsRow>
  );
}

const repositoryName = (glob: string) => {
  const parts = glob.split("/");
  return parts.slice(parts.at(-1)?.includes("*") ? -2 : -1).join("/");
};

const repositoryNames = (entries: ReadonlyArray<GrantEntry>) =>
  [
    ...new Set(entries.flatMap((entry) => entry.limits.repositories ?? []).map(repositoryName)),
  ].join(", ");

const entryInput = (entry: GrantEntry, enabled: boolean) => ({
  id: entry.id,
  section: entry.section,
  action: entry.action,
  label: entry.label,
  words: entry.words,
  saidOn: entry.saidOn,
  limits: entry.limits,
  enabled,
});

function GrantSwitch({
  environmentId,
  snapshot,
  title,
  value,
  raises,
  alsoRaises,
  alsoLowers,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: CoordinatorSnapshot;
  readonly title: string;
  readonly value: string;
  /** The entries this switch's words name: it turns these on and off. */
  readonly raises: ReadonlyArray<GrantEntry>;
  /** Entries its line names only while it is off: it turns these back on. */
  readonly alsoRaises: ReadonlyArray<GrantEntry>;
  /** Entries it turns off with its own. */
  readonly alsoLowers: ReadonlyArray<GrantEntry>;
  readonly disabled: boolean;
}) {
  const upsert = useAtomCommand(upsertCoordinatorGrantEntry, { reportFailure: false });
  const saved = useSaved(
    raises.some((entry) => entry.enabled),
    snapshot,
  );
  const press = (enabled: boolean) => {
    const targets = [...raises, ...(enabled ? alsoRaises : alsoLowers)].filter(
      (entry) => entry.enabled !== enabled,
    );
    void saved.save(
      enabled,
      async () => {
        let result: AtomCommandResult<unknown, unknown> = AsyncResult.success(null);
        for (const entry of targets) {
          result = await upsert({ environmentId, input: entryInput(entry, enabled) });
          if (result._tag !== "Success") break;
        }
        return result;
      },
      () => refreshCoordinatorFeed(environmentId),
    );
  };
  return (
    <li className="flex flex-col">
      <div className="flex min-h-10 items-center gap-4">
        <span className="min-w-0 flex-1">
          <span className="block text-sm text-foreground/90">{title}</span>
          {value === "" ? null : (
            <span className="block text-xs wrap-anywhere text-muted-foreground">{value}</span>
          )}
        </span>
        <Switch
          aria-label={title}
          checked={saved.value}
          disabled={disabled || raises.length === 0 || saved.busy}
          onCheckedChange={press}
        />
      </div>
      <SaveError error={saved.error} />
    </li>
  );
}

function GrantSwitches({
  environmentId,
  snapshot,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: CoordinatorSnapshot;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const allowed = snapshot.grant.filter(
    (entry) => entry.section === "without-asking" && entry.retiredAt === null,
  );
  const of = (...actions: ReadonlyArray<GrantAction>) =>
    allowed.filter((entry) => actions.includes(entry.action));
  const merges = of("merge");
  const releases = of("publish");
  // While merging is off its line names every release, so switching it on may restore them.
  const merging = merges.some((entry) => entry.enabled);
  const released = repositoryNames(merging ? releases.filter((entry) => entry.enabled) : releases);
  const raise = of("raise-spend-ceiling");
  const percent = Math.round((raise[0]?.limits.maxRaiseFraction ?? 0.25) * 100);
  const restarts = of("restart-rucode", "stop-process");
  const switches = [
    {
      key: "drivers",
      title: gt`Start and stop its own drivers`,
      value: gt`Approved work`,
      raises: of("start-driver"),
    },
    {
      key: "answers",
      title: gt`Answer its drivers' questions`,
      value: "",
      raises: of("answer-dispatch-decision"),
    },
    {
      key: "drafts",
      title: gt`Open draft pull requests`,
      value: repositoryNames(of("open-draft-pull-request")),
      raises: of("open-draft-pull-request"),
    },
    {
      key: "merges",
      title: gt`Merge when checks pass`,
      value: [
        repositoryNames(merges),
        released === "" ? "" : gt`also releases ${{ repositories: released }}`,
      ]
        .filter((part) => part !== "")
        .join(" · "),
      raises: merges,
      alsoRaises: merging ? [] : releases,
      alsoLowers: releases,
    },
    {
      key: "spend",
      title: gt`Go ${{ percent }}% over a plan's cost`,
      value: "",
      raises: raise,
    },
    {
      key: "jobs",
      title: gt`Restart RuCode and stop stuck jobs`,
      value: restarts.some((entry) => entry.limits.requireIdle !== undefined)
        ? gt`Restarts only when nothing else is running`
        : "",
      raises: restarts,
    },
  ];
  return (
    <SettingsRow title={gt`Without asking you, it may`}>
      <ul className="flex flex-col pt-1">
        {switches.map(({ key, ...entry }) => (
          <GrantSwitch
            key={key}
            alsoRaises={[]}
            alsoLowers={[]}
            {...entry}
            environmentId={environmentId}
            snapshot={snapshot}
            disabled={disabled}
          />
        ))}
      </ul>
    </SettingsRow>
  );
}

function CoordinatorMemory({
  environmentId,
  snapshot,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: CoordinatorSnapshot;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const upsert = useAtomCommand(upsertCoordinatorStandingOrder, { reportFailure: false });
  const retire = useAtomCommand(retireCoordinatorStandingOrder, { reportFailure: false });
  return (
    <SettingsRow title={gt`What it remembers`}>
      <MemoryList
        items={snapshot.standingOrders
          .filter((order) => order.retiredAt === null)
          .map((order) => ({
            id: order.id,
            text: order.text,
            at: order.createdAt,
            note: order.scope.kind === "threads" ? gt`Some threads` : undefined,
            order,
          }))}
        disabled={disabled}
        onAdd={(text) =>
          upsert({ environmentId, input: { text, scope: { kind: "all-overseen" } } })
        }
        onForget={({ order }) => retire({ environmentId, input: { id: order.id } })}
        onRestore={({ order }) =>
          upsert({ environmentId, input: { id: order.id, text: order.text, scope: order.scope } })
        }
        onUnknown={() => refreshCoordinatorFeed(environmentId)}
      />
    </SettingsRow>
  );
}

type OpenDialog = "create" | "edit" | "start-fresh" | "remove" | null;

const scrollHere = (node: HTMLDivElement | null) => node?.scrollIntoView({ block: "start" });

function CoordinatorSection({
  environment,
  line,
  providers,
  focused,
}: {
  readonly environment: EnvironmentPresentation;
  readonly line: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** A link named this server, so the page opens on it. */
  readonly focused: boolean;
}) {
  const gt = useGT();
  const { environmentId } = environment;
  const feed = useCoordinatorFeed(environmentId);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const [dialog, setDialog] = useState<OpenDialog>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const icon = <OrbitIcon aria-hidden className="size-4 text-muted-foreground" />;
  const runsOn = (model: string | null) => (
    <span className="inline-flex min-w-0 items-center gap-1 text-sm text-muted-foreground">
      <EnvironmentMachineIcon
        kind={resolveEnvironmentMachineKind(environment.serverConfig)}
        className="size-3 shrink-0"
        aria-hidden
      />
      <span className="min-w-0 wrap-anywhere @min-[32rem]/settings-row:truncate">
        {model === null ? line : `${line} · ${model}`}
      </span>
    </span>
  );

  if (feed.kind === "loading") {
    return (
      <SettingsGroup>
        <SettingsSkeletonRow />
      </SettingsGroup>
    );
  }

  const section = (title: string, rows: React.ReactNode) => (
    <div data-coordinator-row={environmentId} ref={focused ? scrollHere : undefined}>
      <SettingsSection title={title} icon={icon}>
        {rows}
      </SettingsSection>
    </div>
  );

  if (feed.kind === "failed" || feed.kind === "unavailable") {
    const reason =
      feed.kind === "failed"
        ? feed.detail
        : feed.reason === "not-supported"
          ? gt`This server has no coordinator.`
          : feed.reason === "not-configured"
            ? gt`The coordinator is not set up on this server.`
            : gt`You do not have permission to see the coordinator.`;
    const retry = feed.retry;
    return section(
      gt`Coordinator`,
      <SettingsRow
        title={runsOn(null)}
        description={<span role="alert">{reason}</span>}
        control={
          retry === undefined ? undefined : (
            <Button size="sm" variant="ghost" onClick={() => retry()}>
              {gt`Retry`}
            </Button>
          )
        }
      />,
    );
  }

  const { snapshot } = feed;
  const { profile = null, coordinatorThreadId } = snapshot;
  // An older server's snapshot has no profile key, and none of the calls behind these buttons.
  const outdated = !("profile" in snapshot);
  const updateNote = (
    <span className="text-xs text-muted-foreground">{gt`Update this server`}</span>
  );
  const blocked = feed.kind === "lost" || denied;
  const name = profile?.name ?? gt`the coordinator`;
  const dialogs = (
    <>
      {dialog === "create" || dialog === "edit" ? (
        <CoordinatorProfileDialog
          environmentId={environmentId}
          environmentLabel={line}
          profile={dialog === "edit" ? profile : null}
          providers={providers}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "start-fresh" ? (
        <StartFreshDialog
          environmentId={environmentId}
          name={name}
          onClose={() => setDialog(null)}
          onRefused={setNotice}
        />
      ) : null}
      {dialog === "remove" ? (
        <RemoveDialog environmentId={environmentId} name={name} onClose={() => setDialog(null)} />
      ) : null}
    </>
  );

  if (coordinatorThreadId === null && profile === null) {
    return section(
      gt`Coordinator`,
      <>
        <SettingsRow
          title={gt`No coordinator`}
          description={runsOn(null)}
          control={
            outdated ? (
              updateNote
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={blocked}
                onClick={() => setDialog("create")}
              >
                {gt`Create`}
              </Button>
            )
          }
        />
        {dialogs}
      </>,
    );
  }

  return section(
    profile?.name ?? gt`Coordinator`,
    <>
      {profile === null || snapshot.runState === undefined ? null : (
        <CoordinatingRow
          environmentId={environmentId}
          snapshot={snapshot}
          profile={profile}
          disabled={blocked}
        />
      )}
      <SettingsRow
        title={gt`Runs on`}
        control={
          <div className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 @min-[32rem]/settings-row:contents">
            <div className="w-full min-w-0 @min-[32rem]/settings-row:contents">
              {runsOn(profile === null ? null : modelName(profile, providers))}
            </div>
            {profile === null ? null : (
              <Button
                size="sm"
                variant="ghost"
                disabled={blocked}
                onClick={() => setDialog("edit")}
              >
                {gt`Edit`}
              </Button>
            )}
            {outdated ? (
              updateNote
            ) : (
              <Button
                size="sm"
                variant="ghost"
                disabled={blocked}
                onClick={() => {
                  setNotice(null);
                  setDialog("start-fresh");
                }}
              >
                {gt`Start fresh`}
              </Button>
            )}
          </div>
        }
      >
        {profile === null ? null : <ScopeChips scope={profile.scope} />}
        {notice === null ? null : (
          <p role="alert" className="flex items-center gap-1.5 text-xs text-destructive-foreground">
            <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0">{notice}</span>
          </p>
        )}
      </SettingsRow>
      {profile === null ? null : (
        <DailyLimitRow
          environmentId={environmentId}
          feed={feed}
          profile={profile}
          disabled={blocked}
        />
      )}
      <GrantSwitches environmentId={environmentId} snapshot={snapshot} disabled={blocked} />
      <SettingsRow
        title={gt`Always asks first`}
        description={gt`Secrets, posts in your name, making a repository public, merges anywhere else`}
      />
      <CoordinatorMemory environmentId={environmentId} snapshot={snapshot} disabled={blocked} />
      {outdated ? null : (
        <SettingsRow
          title={gt`Remove coordinator`}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={blocked}
              onClick={() => setDialog("remove")}
            >
              {gt`Remove…`}
            </Button>
          }
        />
      )}
      {dialogs}
    </>,
  );
}

export function CoordinatorsSettings() {
  const gt = useGT();
  const { environments, isReady } = useEnvironments();
  const providersById = useEnvironmentProviders();
  const homes = useCoordinatorHomes();
  const localId = useAtomValue(localEnvironmentIdAtom);
  const chosenId = useSearch({ strict: false, select: (search) => search.environment });
  // An offline server with a coordinator stays, showing what it last said.
  const remembered = new Set(homes.map((home) => home.environmentId));
  const listed = environments
    .filter(
      ({ environmentId, entry, connection }) =>
        LISTED_PHASES.has(connection.phase) || (entry.enabled && remembered.has(environmentId)),
    )
    .toSorted((a, b) => Number(b.environmentId === localId) - Number(a.environmentId === localId));
  const connecting = environments.filter(
    ({ environmentId, entry, connection }) =>
      entry.enabled && connection.phase === "connecting" && !remembered.has(environmentId),
  ).length;
  const skeletons = isReady ? connecting : Math.max(connecting, 1);
  const lines = new Map(
    environments.map((environment) => [
      environment.environmentId,
      environmentLine(environment, environments),
    ]),
  );
  const workspaceNames = new Map<string, string>(lines);
  for (const { environmentId, profile, feed } of homes) {
    if (profile?.name) workspaceNames.set(environmentId, profile.name);
    if (feed.kind !== "live" && feed.kind !== "lost") continue;
    for (const [id, name] of Object.entries(feed.snapshot.workspaceNames ?? {})) {
      workspaceNames.set(id, name);
    }
  }

  return (
    <SettingsPageContainer>
      <ChiefSettingsSection workspaceNames={workspaceNames} />
      <WatcherSettingsSection />
      <SettingsSearchTarget id="coordinators" className="flex flex-col gap-8">
        {listed.map((environment) => (
          <CoordinatorSection
            key={environment.environmentId}
            environment={environment}
            line={lines.get(environment.environmentId)!}
            providers={providersById.get(environment.environmentId) ?? []}
            focused={environment.environmentId === chosenId}
          />
        ))}
        {Array.from({ length: skeletons }, (_, index) => (
          <SettingsGroup key={index}>
            <SettingsSkeletonRow />
          </SettingsGroup>
        ))}
        {listed.length === 0 && skeletons === 0 ? (
          <SettingsGroup className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
            <ServerOffIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
            <span className="text-sm text-muted-foreground">{gt`No server connected`}</span>
            <Button
              size="compact"
              variant="outline"
              className="ms-auto"
              render={<Link to="/settings/connections" />}
            >
              {gt`Connect a server`}
            </Button>
          </SettingsGroup>
        ) : null}
      </SettingsSearchTarget>
      <SettingsSearchTarget id="machines">
        <MachinesSettings />
      </SettingsSearchTarget>
    </SettingsPageContainer>
  );
}
