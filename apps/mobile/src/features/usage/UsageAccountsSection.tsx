import type { GlanceAccountRow } from "@t3tools/client-runtime/state/account-glance";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import type { AccountProvider } from "@t3tools/contracts/accounts";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { MenuAction } from "@react-native-menu/menu";
import { useNavigation } from "@react-navigation/native";
import * as Atom from "effect/reactivity/Atom";
import { requireNativeModule } from "expo";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react-native";
import { use, useEffect, useState } from "react";
import { AppState, Platform, Pressable, View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { useNowMinuteMs } from "../../lib/clock";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useAtomValueWhileVisible } from "../home/home-route-visibility";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";
import {
  useAccountGlance,
  useAccountReadings,
  useAccountSwitchingSettings,
  useEnvironmentLabel,
  useRetryAccountMachine,
  useSetAutomaticSwitching,
} from "../../state/accounts";
import { AccountGlanceRow } from "./AccountGlanceRow";
import {
  machineNotReportingText,
  partialUsageText,
  poolSentence,
  poolTitle,
  type GlanceClock,
} from "./accountGlanceCopy";
import { UsageLimitsSection } from "./UsageLimitsPooled";

/** The Usage view a link opens: Accounts replaced Limits, so links asking for limits land here. */
export function usageViewForTab(tab: string | undefined): "accounts" | "cost" {
  return tab === "usage" ? "cost" : "accounts";
}

// iOS formats with the device's 12/24-hour choice; Android keeps it outside the locale.
function systemUses24HourClock() {
  if (Platform.OS !== "android") return undefined;
  return requireNativeModule<{ is24HourFormat(): boolean }>("T3NativeControls").is24HourFormat();
}

function useHour12(): boolean | undefined {
  const [is24Hour, setIs24Hour] = useState(systemUses24HourClock);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads Android's clock preference when the app returns to the foreground
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") setIs24Hour(systemUses24HourClock());
    });
    return () => subscription.remove();
  }, []);
  return is24Hour === undefined ? undefined : !is24Hour;
}

// Instance ids repeat across machines, so a sign-in bound on one must not hide another's.
function boundInstancesByEnvironment(fleet: AccountFleet) {
  const bound = new Map<EnvironmentId, Set<ProviderInstanceId>>();
  for (const account of fleet.accounts) {
    for (const signIn of account.signIns) {
      const instances = bound.get(signIn.environmentId) ?? new Set<ProviderInstanceId>();
      instances.add(signIn.instanceId);
      bound.set(signIn.environmentId, instances);
    }
  }
  return bound;
}

// Sign-in runs on a machine this session can reach and is allowed to manage providers on.
const manageableMachinesAtom = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)]
    .filter(
      ([environmentId, presentation]) =>
        presentation.connection.phase === "connected" &&
        sessionHasScope(
          get(environmentSession.sessionStateAtom(environmentId)),
          AuthProvidersManageScope,
        ),
    )
    .map(([environmentId, presentation]) => ({
      environmentId,
      label: presentation.entry.target.label,
    })),
).pipe(Atom.withLabel("mobile-usage:manageable-machines"));

const SIGN_IN_PROVIDERS: ReadonlyArray<{
  readonly provider: AccountProvider;
  readonly name: string;
}> = [
  { provider: "claudeAgent", name: "Claude" },
  { provider: "codex", name: "Codex" },
];

function AddAccountRow(props: {
  readonly machines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly onPick: (provider: AccountProvider, environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const several = props.machines.length > 1;
  const actions: MenuAction[] = props.machines.flatMap((machine) =>
    SIGN_IN_PROVIDERS.map(({ provider, name }) => ({
      id: `${provider}\n${machine.environmentId}`,
      title: name,
      ...(several ? { subtitle: machine.label } : {}),
    })),
  );
  return (
    <ListSection>
      <Menu
        accessible
        accessibilityRole="button"
        accessibilityLabel={gt`Add account`}
        title={gt`Add account`}
        actions={actions}
        onPressAction={({ nativeEvent }) => {
          const [provider, environmentId] = nativeEvent.event.split("\n");
          const picked = SIGN_IN_PROVIDERS.find((entry) => entry.provider === provider);
          const machine = props.machines.find((entry) => entry.environmentId === environmentId);
          if (picked && machine) props.onPick(picked.provider, machine.environmentId);
        }}
      >
        <ListActionRow icon="plus" label={gt`Add account`} onPress={() => {}} />
      </Menu>
    </ListSection>
  );
}

function MachineFailureRow(props: {
  readonly label: string;
  readonly first: boolean;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <View
      className={cn(
        "flex-row items-center gap-2 px-4 py-2.5",
        !props.first && "border-t border-border-subtle",
      )}
    >
      <SymbolView
        name="exclamationmark.triangle"
        size={14}
        tintColorClassName="accent-warning-foreground"
      />
      <Text className="min-w-0 flex-1 text-sm text-warning-foreground" numberOfLines={2}>
        {machineNotReportingText(props.label, m)}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Retry ${{ machine: props.label }}`}
        onPress={props.onRetry}
        className="rounded-full bg-subtle-strong px-3 py-1.5 active:opacity-70"
      >
        <Text className="text-sm font-t3-medium text-foreground">
          <T>Retry</T>
        </Text>
      </Pressable>
    </View>
  );
}

export function UsageAccountsSection(props: {
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly wide?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const visible = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const clock: GlanceClock = {
    now: DateTime.makeUnsafe(useNowMinuteMs(visible)),
    locale,
    hour12: useHour12(),
  };
  const { pools, fleet, pending, failedEnvironments } = useAccountGlance();
  const readings = useAccountReadings();
  const switching = useAccountSwitchingSettings();
  const setAutomatic = useSetAutomaticSwitching();
  const retry = useRetryAccountMachine();
  const labelOf = useEnvironmentLabel();
  const navigation = useNavigation();
  const machines = useAtomValueWhileVisible(manageableMachinesAtom, visible);
  const canManage = (environmentId: EnvironmentId) =>
    machines.some((machine) => machine.environmentId === environmentId);
  const signInAgain = (target: GlanceAccountRow["signInTarget"]) =>
    target === null || !canManage(target.environmentId)
      ? {}
      : {
          onSignIn: () =>
            navigation.navigate("AccountSignIn", {
              mode: "again",
              environmentId: target.environmentId,
              instanceId: target.instanceId,
              accountKey: target.accountKey,
            }),
        };
  const hasAccounts = fleet.accounts.length > 0;
  const addAccount =
    machines.length === 0 ? null : (
      <AddAccountRow
        machines={machines}
        onPick={(provider, environmentId) =>
          navigation.navigate("AccountSignIn", { mode: "add", provider, environmentId })
        }
      />
    );
  const answered = readings.machines.filter((machine) => machine.state === "answered").length;
  const failures = failedEnvironments.map((environmentId, index) => (
    <MachineFailureRow
      key={environmentId}
      label={labelOf(environmentId)}
      first={index === 0 && !hasAccounts}
      onRetry={() => retry(environmentId)}
    />
  ));

  return (
    <View className="gap-6">
      {hasAccounts || failures.length > 0 ? (
        <ListSection
          {...(readings.partial && readings.machines.length > 0
            ? { footer: partialUsageText(answered, readings.machines.length, m) }
            : {})}
        >
          {hasAccounts ? (
            <ListToggleRow
              label={gt`Automatic switching`}
              {...(switching.canWrite
                ? {}
                : { description: gt`This connection cannot change settings.` })}
              value={switching.automatic}
              disabled={!switching.canWrite}
              onValueChange={setAutomatic}
            />
          ) : null}
          {failures}
        </ListSection>
      ) : null}
      {pending && pools.length === 0 ? (
        <View className="flex-row items-center gap-1.5 px-2">
          <SymbolView name="clock" size={14} tintColorClassName="accent-foreground-muted" />
          <Text className="text-sm text-foreground-muted">
            <T>Loading usage…</T>
          </Text>
        </View>
      ) : null}
      {pools.map((pool) => {
        const sentence = poolSentence(pool, clock, m);
        return (
          <ListSection
            key={pool.key}
            title={poolTitle(pool, m)}
            titleIcon={<ProviderIcon provider={pool.provider} size={16} />}
            {...(sentence === null
              ? {}
              : {
                  trailing: (
                    <View className="shrink flex-row items-center gap-1 px-2">
                      <SymbolView
                        name={sentence.tone === "warning" ? "timer" : "checkmark.circle"}
                        size={13}
                        tintColorClassName={
                          sentence.tone === "warning"
                            ? "accent-warning-foreground"
                            : "accent-foreground-muted"
                        }
                      />
                      <Text
                        textRole="footnote"
                        numberOfLines={1}
                        className={cn(
                          "shrink tabular-nums",
                          sentence.tone === "warning"
                            ? "font-t3-medium text-warning-foreground"
                            : "text-foreground-muted",
                        )}
                      >
                        {sentence.text}
                      </Text>
                    </View>
                  ),
                })}
          >
            {pool.rows.map((row, index) => (
              <AccountGlanceRow
                key={row.accountKey}
                row={row}
                pool={pool}
                readings={readings.readings}
                clock={clock}
                waiting={readings.pending}
                machineLabel={labelOf}
                first={index === 0}
                {...signInAgain(row.signInTarget)}
              />
            ))}
          </ListSection>
        );
      })}
      {hasAccounts ? addAccount : null}
      <UsageLimitsSection
        now={props.now}
        failedLabels={props.failedLabels}
        selectedEnvironmentIds={props.selectedEnvironmentIds}
        wide={props.wide ?? false}
        hideInstances={boundInstancesByEnvironment(fleet)}
      />
      {hasAccounts ? null : addAccount}
    </View>
  );
}
