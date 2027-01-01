import { useAtomValue } from "@effect/atom-react";
import type { AccountRegistrySnapshot } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageAccountReading } from "@t3tools/contracts/usageLedger";
import { mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { accountPools } from "../../state/accountPools";
import {
  useAccountFleetWithReadings,
  useAccountSwitchingSettings,
} from "../../state/accountSwitching";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { environmentSessionStatesAtom } from "../../state/session";
import { refreshUsageRead } from "../../state/usageInsights";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { ClaudeAI, OpenAI } from "../Icons";
import { accountDisplayLabel } from "../settings/addAccountDialog.logic";
import { ChiefFold } from "./ChiefFold";
import { LeftBar } from "./LeftBar";
import {
  signInKey,
  timeOrDay,
  type UsagePlan,
  usagePlans,
  usageWhen,
  type UsageWindowLine,
} from "./usageLimits.logic";

const READINGS_REFRESH_INTERVAL_MS = 2 * 60_000;
const LOW_LEFT_PERCENT = 15;
const RUNS_OUT_SOON_MS = 24 * 60 * 60_000;

/** Reads the accounts' usage again every two minutes while the page is on screen. */
export function useRefreshedReadings(environmentIds: ReadonlyArray<EnvironmentId>) {
  const environmentKey = environmentIds.join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer against machines that change without telling this client
  useEffect(() => {
    if (environmentKey === "") return;
    // Keyed on the joined ids: a fresh array each render would restart the interval before it fires.
    const ids = environmentKey.split("\n").map((id) => EnvironmentId.make(id));
    const timer = setInterval(() => {
      if (!document.hidden) refreshUsageRead(ids, { _tag: "accounts" });
    }, READINGS_REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [environmentKey]);
}

/**
 * One bar per plan, for all of its accounts together. Renders nothing without an account.
 * `onlyLow` is one closed line, shown while a plan is close to running out.
 */
export function UsageLimits({
  className,
  onlyLow = false,
}: {
  className?: string;
  onlyLow?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { load, usage, environmentIds } = useAccountFleetWithReadings();
  const { environments } = useEnvironments();
  // No usage is asked for until a host says this session may read it, so nothing is pending yet.
  const awaitingScope = useAtomValue(
    environmentSessionStatesAtom(
      environmentIdsKey(
        environments
          .filter(({ entry, connection }) => entry.enabled && connection.phase === "connected")
          .map(({ environmentId }) => environmentId),
      ),
    ),
    (states) => states.some(AsyncResult.isInitial),
  );
  const settings = useAccountSwitchingSettings();
  const { knownBook } = useAtomValue(accountPools.fleetAtom);
  const workspaces = usePrimarySettings((shared) => shared.sidebarProfiles);
  const timestampFormat = useClientSettings((client) => client.timestampFormat);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const locale = useFormattingLocale();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const [open, setOpen] = useState<string | null>(null);
  const [lastRead, setLastRead] = useState<{
    at: number | null;
    readings: ReadonlyArray<UsageAccountReading>;
  }>({ at: null, readings: [] });
  const [machines, setMachines] = useState<ReadonlyArray<AccountRegistrySnapshot>>([]);

  // A machine that stops answering keeps the accounts it last reported.
  const offline = machines.filter(
    ({ environmentId }) =>
      !load.snapshots.some((snapshot) => snapshot.environmentId === environmentId) &&
      environments.some(
        (environment) => environment.environmentId === environmentId && environment.entry.enabled,
      ),
  );
  const known = [...load.snapshots, ...offline];
  if (
    known.length !== machines.length ||
    known.some((snapshot, index) => snapshot !== machines[index])
  ) {
    setMachines(known);
  }
  const fleet = mergeAccountFleet(known);

  const failed = new Set([
    ...offline.map(({ environmentId }) => environmentId),
    ...usage.failedEnvironments,
    ...usage.missingMachines.map(({ environmentId }) => environmentId),
    ...usage.unavailable.map(({ environmentId }) => environmentId),
  ]);
  const current = (usage.value ?? []).filter(({ windows }) => windows.length > 0);
  const readings = [
    ...current,
    ...lastRead.readings.filter(
      (reading) =>
        !current.some(({ accountKey }) => accountKey === reading.accountKey) &&
        (usage.pending ||
          fleet.accounts.some(
            ({ key, signIns }) =>
              key === reading.accountKey &&
              signIns.length > 0 &&
              signIns.every(({ environmentId }) => failed.has(environmentId)),
          )),
    ),
  ];
  const readAtMs = usage.asOf === null ? null : DateTime.toEpochMillis(usage.asOf);
  if (readAtMs !== null && readAtMs !== lastRead.at) setLastRead({ at: readAtMs, readings });

  useRefreshedReadings(environmentIds);

  const disabled = new Set(
    [...presentations].flatMap(([environmentId, { serverConfig }]) =>
      (serverConfig?.providers ?? [])
        .filter((provider) => !provider.enabled)
        .map((provider) => signInKey(environmentId, provider.instanceId)),
    ),
  );
  const allPlans = usagePlans({
    fleet,
    readings,
    settings,
    book: knownBook,
    workspaces,
    disabled,
    failed,
    now,
  });
  const plans = onlyLow
    ? allPlans.filter(
        ({ left, runsOutAt }) =>
          (left !== null && left <= LOW_LEFT_PERCENT) ||
          (runsOutAt !== null && runsOutAt - now <= RUNS_OUT_SOON_MS),
      )
    : allPlans;
  if (plans.length === 0) return null;
  // A retry of a failed first reading is pending too, and must not look like the first load.
  const loading =
    lastRead.at === null &&
    usage.value === null &&
    (usage.pending || awaitingScope) &&
    usage.failedEnvironments.length === 0;

  const left = (percent: number) => gt`${{ percent }}% left`;
  const runsOut = (at: number, detailed: boolean) =>
    gt`runs out ${{ when: usageWhen(at, now, timestampFormat, locale, detailed) }}`;
  const resets = (at: number, detailed: boolean) =>
    gt`resets ${{ when: usageWhen(at, now, timestampFormat, locale, detailed) }}`;
  const readAt = (at: number) => gt`at ${{ time: timeOrDay(at, now, timestampFormat, locale) }}`;
  const note = (
    line: Pick<UsageWindowLine, "staleAt" | "runsOutAt" | "resetsAt">,
    detailed: boolean,
  ) => {
    if (line.staleAt !== null) return readAt(line.staleAt);
    if (line.runsOutAt !== null) return runsOut(line.runsOutAt, detailed);
    return line.resetsAt === null ? undefined : resets(line.resetsAt, detailed);
  };
  const windowLabel = (line: UsageWindowLine) =>
    line.kind === "session"
      ? gt({ context: "usage limit window of a few hours" })`Session`
      : line.kind === "weekly"
        ? gt({ context: "usage limit window of seven days" })`Week`
        : line.label;

  const planBar = (plan: UsagePlan) => {
    const Icon = plan.provider === "codex" ? OpenAI : ClaudeAI;
    const icon = <Icon aria-hidden className="size-3.5 shrink-0 fill-current text-icon-muted" />;
    if (plan.off) {
      return (
        <LeftBar
          icon={icon}
          label={plan.name}
          left={null}
          mark={null}
          value={gt({ context: "a usage plan that is switched off" })`Off`}
        />
      );
    }
    if (loading) {
      return <LeftBar icon={icon} label={plan.name} left={null} mark={null} value="" />;
    }
    const planNote = plan.left === null ? undefined : note(plan, false);
    return (
      <LeftBar
        icon={icon}
        label={plan.name}
        left={plan.left}
        mark={plan.mark}
        value={plan.left === null ? gt`Unknown` : left(plan.left)}
        {...(planNote === undefined ? {} : { note: planNote })}
        trouble={plan.runsOutAt !== null}
        expanded={open === plan.key}
        onPress={() => setOpen(open === plan.key ? null : plan.key)}
      />
    );
  };

  const bars = (
    <div className="flex flex-col gap-1">
      {plans.map((plan) => (
        <div key={plan.key}>
          {planBar(plan)}
          {open === plan.key && !plan.off && !loading ? (
            <div className="flex flex-col gap-1 ps-6 pt-1 pb-2 text-xs">
              {plan.mark === null ? null : (
                <span className="px-2 text-muted-foreground tabular-nums">
                  {gt`${{ percent: plan.mark }}% of window time left`}
                </span>
              )}
              {plan.accounts.map((account) => {
                const fleetEntry = fleet.accounts.find(({ key }) => key === account.key)!;
                return (
                  <div key={account.key} className="flex flex-col gap-1">
                    <span className="flex gap-2 px-2 pt-1 text-muted-foreground">
                      <span dir="auto" className="min-w-0 flex-1 wrap-anywhere">
                        {accountDisplayLabel(fleetEntry, fleet, m)}
                      </span>
                      {account.turn === "inUse"
                        ? gt({ context: "the account threads are running on" })`in use`
                        : account.turn === "next"
                          ? gt({ context: "the account used after this one" })`next`
                          : null}
                    </span>
                    {account.windows.length === 0 ? (
                      <span className="px-2 text-foreground/80">{gt`Unknown`}</span>
                    ) : null}
                    {account.windows.map((line) => {
                      const lineNote = note(line, true);
                      return (
                        <LeftBar
                          key={line.id}
                          label={windowLabel(line)}
                          left={line.left}
                          mark={line.mark}
                          value={left(line.left)}
                          {...(lineNote === undefined ? {} : { note: lineNote })}
                          trouble={line.runsOutAt !== null}
                        />
                      );
                    })}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
  if (onlyLow) {
    return (
      <ChiefFold title={gt`Usage limits`} count={plans.length}>
        {bars}
      </ChiefFold>
    );
  }
  const section = (
    <ThreadDetailsSection headingId="chief-usage" title={gt`Usage limits`}>
      {bars}
    </ThreadDetailsSection>
  );
  return className === undefined ? section : <div className={className}>{section}</div>;
}
