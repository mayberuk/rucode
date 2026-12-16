import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  resolveEnvironmentMachineKind,
  type CoordinatorProfile,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useGT, useLocale } from "gt-react";
import { CircleAlertIcon, OrbitIcon, ServerOffIcon } from "lucide-react";
import { useState } from "react";

import { removeCoordinator, startCoordinatorFresh } from "../../rpc/coordinator";
import {
  useEnvironmentProviders,
  useEnvironments,
  type EnvironmentPresentation,
} from "../../state/environments";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { CoordinatorGrantTab } from "../coordinator/CoordinatorGrantTab";
import { CoordinatorRulesTab } from "../coordinator/CoordinatorRulesTab";
import { CoordinatorReadOnlyProvider } from "../coordinator/coordinatorReadOnly";
import { showFact, type SettledFeed } from "../coordinator/coordinatorView.logic";
import {
  refreshCoordinatorFeed,
  useCoordinatorFeed,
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import {
  commandOutcome,
  CoordinatorProfileDialog,
  ScopePatternIcon,
} from "./CoordinatorProfileDialog";
import { MachinesSettings } from "./MachinesSettings";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { SettingsPageContainer, SettingsSearchTarget, SettingsSection } from "./settingsLayout";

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

function SkeletonRow() {
  return (
    <div data-skeleton-row="" aria-hidden className="flex min-h-12 items-center gap-3 px-4 py-3">
      <Skeleton className="size-4" />
      <div className="flex flex-1 flex-col gap-2">
        <Skeleton className="h-3 w-1/3" />
        <Skeleton className="h-2.5 w-1/2" />
      </div>
    </div>
  );
}

function SpendMeter({
  environmentId,
  feed,
  budgetUsd,
}: {
  readonly environmentId: EnvironmentId;
  readonly feed: SettledFeed;
  readonly budgetUsd: number;
}) {
  const gt = useGT();
  const locale = useLocale();
  const now = useCoordinatorNow(environmentId);
  const dollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
  const budget = dollars.format(budgetUsd);
  const spend = showFact(feed.snapshot.spend, feed, now);
  if (spend.kind === "unknown") {
    return (
      <span className="w-32 text-end text-xs text-muted-foreground tabular-nums">
        {gt`${{ budget }} a day`}
      </span>
    );
  }
  const { usd } = spend.value;
  const label = gt`${{ spent: dollars.format(usd) }} of ${{ budget }} today`;
  const value = Math.min(budgetUsd, Math.max(0, usd));
  return (
    <span className="flex w-32 flex-col items-end gap-1 text-xs text-muted-foreground tabular-nums">
      <span>{label}</span>
      <span
        role="meter"
        aria-label={gt`Today's spend`}
        aria-valuemin={0}
        aria-valuemax={budgetUsd}
        aria-valuenow={value}
        aria-valuetext={label}
        className="block h-1 w-full overflow-hidden rounded-xs bg-foreground/12"
      >
        <span
          className={usd > budgetUsd ? "block h-full bg-warning" : "block h-full bg-foreground/35"}
          style={{ width: `${(value / budgetUsd) * 100}%` }}
        />
      </span>
    </span>
  );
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
              <li>{gt`Permissions and rules stay. You can create a coordinator here again.`}</li>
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

type OpenDialog = "create" | "edit" | "start-fresh" | "remove" | null;

function CoordinatorRow({
  environment,
  line,
  providers,
}: {
  readonly environment: EnvironmentPresentation;
  readonly line: string;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const { environmentId } = environment;
  const feed = useCoordinatorFeed(environmentId);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const [dialog, setDialog] = useState<OpenDialog>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const machineIcon = (
    <EnvironmentMachineIcon
      kind={resolveEnvironmentMachineKind(environment.serverConfig)}
      className="size-3 shrink-0"
      aria-hidden
    />
  );

  if (feed.kind === "loading") return <SkeletonRow />;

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
    return (
      <div
        data-coordinator-row={environmentId}
        className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2"
      >
        <OrbitIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
        <span className="inline-flex min-w-0 items-center gap-1 text-sm">
          {machineIcon}
          <span className="truncate">{line}</span>
        </span>
        <span role="alert" className="min-w-0 text-xs text-muted-foreground">
          {reason}
        </span>
        {retry === undefined ? null : (
          <Button size="compact" variant="ghost" className="ms-auto" onClick={() => retry()}>
            {gt`Retry`}
          </Button>
        )}
      </div>
    );
  }

  const { profile = null, coordinatorThreadId } = feed.snapshot;
  // An older server's snapshot has no profile key, and none of the calls behind these buttons.
  const outdated = !("profile" in feed.snapshot);
  const updateNote = (
    <span className="ms-auto text-xs text-muted-foreground">{gt`Update this server`}</span>
  );
  const lost = feed.kind === "lost";
  const blocked = lost || denied;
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
          name={profile?.name ?? gt`the coordinator`}
          onClose={() => setDialog(null)}
          onRefused={setNotice}
        />
      ) : null}
      {dialog === "remove" ? (
        <RemoveDialog
          environmentId={environmentId}
          name={profile?.name ?? gt`the coordinator`}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );

  if (coordinatorThreadId === null && profile === null) {
    return (
      <div
        data-coordinator-row={environmentId}
        className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2"
      >
        <OrbitIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
        <span className="text-sm text-muted-foreground">{gt`No coordinator`}</span>
        <span className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          {machineIcon}
          <span className="truncate">{line}</span>
        </span>
        {outdated ? (
          updateNote
        ) : (
          <Button
            size="compact"
            variant="outline"
            className="ms-auto"
            disabled={blocked}
            onClick={() => setDialog("create")}
          >
            {gt`Create`}
          </Button>
        )}
        {dialogs}
      </div>
    );
  }

  return (
    <div
      data-coordinator-row={environmentId}
      className="flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3"
    >
      <OrbitIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-icon-muted" />
      <div className="flex min-w-0 flex-1 basis-48 flex-col gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-sm font-medium">{profile?.name ?? gt`Coordinator`}</span>
          <span className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            {machineIcon}
            <span className="truncate">
              {profile === null ? line : `${line} · ${modelName(profile, providers)}`}
            </span>
          </span>
        </div>
        {profile === null ? null : <ScopeChips scope={profile.scope} />}
      </div>
      {profile === null ? null : (
        <SpendMeter environmentId={environmentId} feed={feed} budgetUsd={profile.dailyBudgetUsd} />
      )}
      <div className="flex items-center gap-0.5">
        {profile === null ? null : (
          <Button
            size="compact"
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
          <>
            <Button
              size="compact"
              variant="ghost"
              disabled={blocked}
              onClick={() => {
                setNotice(null);
                setDialog("start-fresh");
              }}
            >
              {gt`Start fresh`}
            </Button>
            <Button
              size="compact"
              variant="ghost"
              disabled={blocked}
              onClick={() => setDialog("remove")}
            >
              {gt`Remove`}
            </Button>
          </>
        )}
      </div>
      {notice === null ? null : (
        <p
          role="alert"
          className="flex w-full items-center gap-1.5 ps-7 text-xs text-destructive-foreground"
        >
          <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0">{notice}</span>
        </p>
      )}
      {dialogs}
    </div>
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

function EnvironmentPicker({
  value,
  candidates,
  labels,
  onChange,
}: {
  readonly value: EnvironmentId | null;
  readonly candidates: ReadonlyArray<EnvironmentPresentation>;
  readonly labels: ReadonlyMap<EnvironmentId, string>;
  readonly onChange: (next: EnvironmentId) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex min-w-0 items-center gap-1.5 px-3 text-sm text-muted-foreground sm:px-4">
      <span className="shrink-0">{gt`Rules and permissions for`}</span>
      <Select
        value={value}
        onValueChange={(next) => {
          if (next !== null) onChange(next);
        }}
      >
        <SelectTrigger size="sm" className="w-auto max-w-72" aria-label={gt`Environment`}>
          <SelectValue>{(selected: EnvironmentId) => labels.get(selected) ?? null}</SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {candidates.map(({ environmentId }) => (
            <SelectItem hideIndicator key={environmentId} value={environmentId}>
              {labels.get(environmentId)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

function RulesAndPermissions({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  return (
    <CoordinatorReadOnlyProvider value={denied}>
      <CoordinatorRulesTab environmentId={environmentId} />
      <CoordinatorGrantTab environmentId={environmentId} />
    </CoordinatorReadOnlyProvider>
  );
}

export function CoordinatorsSettings() {
  const gt = useGT();
  const { environments, isReady } = useEnvironments();
  const providersById = useEnvironmentProviders();
  const localId = useAtomValue(localEnvironmentIdAtom);
  const chosenId = useSearch({ strict: false, select: (search) => search.environment });
  const navigate = useNavigate();
  const listed = environments.filter(({ connection }) => LISTED_PHASES.has(connection.phase));
  const connecting = environments.filter(
    ({ entry, connection }) => entry.enabled && connection.phase === "connecting",
  ).length;
  const skeletons = isReady ? connecting : Math.max(connecting, 1);
  const labels = new Map(
    listed.map((environment) => [
      environment.environmentId,
      environmentLine(environment, environments),
    ]),
  );
  // A linked server that is not listed must not fall back: edits would land on another one.
  const selected =
    chosenId === undefined
      ? (listed.find(({ environmentId }) => environmentId === localId) ?? listed[0] ?? null)
      : (listed.find(({ environmentId }) => environmentId === chosenId) ?? null);

  return (
    <SettingsPageContainer>
      <SettingsSection id="coordinators" title={gt`Coordinators`}>
        {listed.map((environment) => (
          <CoordinatorRow
            key={environment.environmentId}
            environment={environment}
            line={labels.get(environment.environmentId)!}
            providers={providersById.get(environment.environmentId) ?? []}
          />
        ))}
        {Array.from({ length: skeletons }, (_, index) => (
          <SkeletonRow key={index} />
        ))}
        {listed.length === 0 && skeletons === 0 ? (
          <div className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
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
          </div>
        ) : null}
      </SettingsSection>
      {listed.length > 1 || (selected === null && listed.length > 0) ? (
        <EnvironmentPicker
          value={selected?.environmentId ?? null}
          candidates={listed}
          labels={labels}
          onChange={(environment) =>
            void navigate({
              to: ".",
              search: (previous) => ({ ...previous, environment }),
              replace: true,
              resetScroll: false,
            })
          }
        />
      ) : null}
      {selected === null ? null : (
        <RulesAndPermissions key={selected.environmentId} environmentId={selected.environmentId} />
      )}
      <SettingsSearchTarget id="machines">
        <MachinesSettings />
      </SettingsSearchTarget>
    </SettingsPageContainer>
  );
}
