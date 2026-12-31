import type {
  GlanceAccountRow,
  GlancePool,
  GlanceWindow,
} from "@t3tools/client-runtime/state/account-glance";
import { useAtomValue } from "@effect/atom-react";
import type { AccountIconName, AccountProvider } from "@t3tools/contracts/accounts";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageAccountReading, UsageWindowForecast } from "@t3tools/contracts/usageLedger";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import { paceRemainingPercent } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { Fragment, useState } from "react";
import { type ColorValue, Text, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import {
  useAccountGlance,
  useAccountReadings,
  useAccountSwitchingSettings,
  useEnvironmentLabel,
  useRetryAccountMachine,
  useSetAutomaticSwitching,
} from "../../state/accounts.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { environmentSession, sessionHasScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { openAccountSignInSheet } from "../accounts/AccountSignInScreen.tsx";
import { addAccountChoices } from "../accounts/accountSignInCopy.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { ToggleRow } from "../settings/controls.tsx";
import {
  accountLabel,
  accountStateText,
  forecastText,
  machineNotReportingText,
  meterText,
  mixedAutomaticPress,
  mixedAutomaticText,
  partialUsageText,
  planName,
  poolSentence,
  poolTitle,
  type GlanceClock,
  type GlanceText,
} from "./accountGlanceCopy.ts";
import { PaceTick, UsageLimitsSection, useNowMinuteMs } from "./UsageLimits.tsx";

// The web's lucide account icons as SF Symbols; SF has no feather, anchor or rocket, so those take
// the nearest shape.
const ACCOUNT_SYMBOLS: Record<AccountIconName, string> = {
  house: "house",
  leaf: "leaf",
  briefcase: "briefcase",
  zap: "bolt",
  feather: "pencil.tip",
  star: "star",
  flame: "flame",
  sun: "sun.max",
  moon: "moon",
  cloud: "cloud",
  mountain: "mountain.2",
  anchor: "sailboat",
  rocket: "paperplane",
  gem: "diamond",
  heart: "heart",
  shield: "shield",
};

const ROW_INSET = 28;

/** Connected machines on which this session may sign accounts in. */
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
).pipe(Atom.withLabel("nitro:usage:manageable-machines"));

function toneColor(theme: Theme, tone: GlanceText["tone"]): ColorValue {
  switch (tone) {
    case "neutral":
      return theme.foreground;
    case "muted":
      return theme.secondary;
    case "warning":
      return theme.warningForeground;
  }
}

function ToneText(props: { readonly text: GlanceText; readonly numberOfLines?: number }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={12}
      fontWeight={props.text.tone === "warning" ? "medium" : "regular"}
      color={toneColor(theme, props.text.tone)}
      numberOfLines={props.numberOfLines ?? 0}
      layout={{ flexShrink: 1 }}
    >
      {props.text.text}
    </Text>
  );
}

function AccountSwatch(props: { readonly icon: AccountIconName; readonly color: string }) {
  return (
    <View
      layout={{
        width: 20,
        height: 20,
        justifyContent: "center",
        alignItems: "center",
        overflow: "hidden",
      }}
      style={{ cornerRadius: 6 }}
    >
      <View
        layout={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0 }}
        style={{ background: props.color, opacity: 0.2 }}
      />
      <Icon name={ACCOUNT_SYMBOLS[props.icon]} size={12} color={props.color} />
    </View>
  );
}

function readingWindow(
  readings: ReadonlyArray<UsageAccountReading>,
  row: GlanceAccountRow,
  window: GlanceWindow,
): UsageWindowForecast | null {
  return (
    readings
      .find((reading) => reading.accountKey === row.accountKey)
      ?.windows.find((candidate) => candidate.windowId === window.windowId) ?? null
  );
}

function GlanceMeter(props: {
  readonly window: GlanceWindow;
  readonly source: UsageWindowForecast | null;
  readonly color: string;
  readonly clock: GlanceClock;
}) {
  const { window, source, clock } = props;
  const theme = useTheme();
  const m = useMessages();
  const text = meterText(window, source?.observedAt ?? null, clock, m);
  const timeLeft =
    window.resetsAt === null || source?.windowDurationMins == null
      ? null
      : paceRemainingPercent(
          {
            id: window.windowId,
            kind: window.kind,
            label: source.label,
            usedPercent: 100 - window.leftPercent,
            resetsAt: DateTime.formatIso(window.resetsAt),
            windowDurationMins: source.windowDurationMins,
          },
          DateTime.toEpochMillis(clock.now),
        );
  return (
    <View layout={{ flex: 1, gap: 4 }}>
      <View layout={{ flexDirection: "row", alignItems: "baseline", gap: 4 }}>
        <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
          {text.name}
        </Text>
        <Text fontSize={12} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
          {text.left}
        </Text>
        {text.when === null ? null : (
          <Text fontSize={12} color={theme.secondary} numberOfLines={1} layout={{ flexShrink: 1 }}>
            {`· ${text.when}`}
          </Text>
        )}
      </View>
      <View
        layout={{ height: 10, flexDirection: "row", overflow: "hidden" }}
        style={{ background: theme.subtle, cornerRadius: 5 }}
      >
        <View
          layout={{ flex: window.leftPercent }}
          style={{ background: props.color, cornerRadius: 5, opacity: window.stale ? 0.4 : 1 }}
        />
        <View layout={{ flex: 100 - window.leftPercent }} />
        <PaceTick timeLeft={timeLeft} inset={0} />
      </View>
    </View>
  );
}

function AccountRow(props: {
  readonly row: GlanceAccountRow;
  readonly pool: GlancePool;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly clock: GlanceClock;
  /** Readings are still on their way, so a row without meters waits rather than settles. */
  readonly waiting: boolean;
  readonly machineLabel: (environmentId: EnvironmentId) => string;
  /** Set when this connection may sign the account in again on the machine that lost it. */
  readonly onSignIn?: (() => void) | undefined;
}) {
  const { row, clock } = props;
  const theme = useTheme();
  const m = useMessages();
  const state = accountStateText(row.state, clock, props.machineLabel, m);
  const forecast = forecastText(row.forecast, props.pool, clock, m);
  const plan = planName(props.pool.provider, row.plan);
  // A lapsed sign-in's last reading is its forecast line; meters would repeat it as if current.
  const meters =
    row.forecast._tag === "lastReading"
      ? []
      : [row.fiveHour, row.weekly].filter((window) => window !== null);
  return (
    <View layout={{ gap: 4, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <AccountSwatch icon={row.icon} color={row.color} />
        <Text
          fontSize={14}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flexShrink: 1 }}
        >
          {accountLabel(row, m)}
        </Text>
        {plan === null ? null : (
          <Text fontSize={12} color={theme.secondary} numberOfLines={1} layout={{ flexShrink: 1 }}>
            {plan}
          </Text>
        )}
        <View layout={{ flex: 1 }} />
        {state === null ? null : (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1 }}>
            {state.tone === "warning" ? (
              <Icon name="exclamationmark.triangle" size={13} color={theme.warningForeground} />
            ) : null}
            <ToneText text={state} numberOfLines={1} />
          </View>
        )}
        {props.onSignIn === undefined ? null : (
          <Pressable
            onPress={props.onSignIn}
            layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
            style={{ background: theme.subtleStrong, cornerRadius: 14 }}
          >
            <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
              {m(msg("Sign in"))}
            </Text>
          </Pressable>
        )}
      </View>
      {forecast === null ? null : (
        <View layout={{ paddingLeft: ROW_INSET }}>
          <ToneText text={forecast} />
        </View>
      )}
      {meters.length > 0 ? (
        <View layout={{ flexDirection: "row", gap: 12, paddingLeft: ROW_INSET, paddingTop: 2 }}>
          {meters.map((window) => (
            <GlanceMeter
              key={window.windowId}
              window={window}
              source={readingWindow(props.readings, row, window)}
              color={row.color}
              clock={clock}
            />
          ))}
          {meters.length === 1 ? <View layout={{ flex: 1 }} /> : null}
        </View>
      ) : props.waiting && row.fiveHour === null && row.weekly === null ? (
        <WaitingLine inset={ROW_INSET} />
      ) : null}
    </View>
  );
}

function WaitingLine(props: { readonly inset: number }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: props.inset }}>
      <Icon name="clock" size={12} color={theme.secondary} />
      <Text fontSize={12} color={theme.secondary}>
        {m(msg("Loading usage…"))}
      </Text>
    </View>
  );
}

function PoolSection(props: {
  readonly pool: GlancePool;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly clock: GlanceClock;
  readonly waiting: boolean;
  readonly machineLabel: (environmentId: EnvironmentId) => string;
  readonly signInAgain: (
    row: GlanceAccountRow,
    provider: AccountProvider,
  ) => (() => void) | undefined;
}) {
  const { pool, clock } = props;
  const theme = useTheme();
  const m = useMessages();
  const sentence = poolSentence(pool, clock, m);
  return (
    <View layout={{ gap: 8 }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 4,
          paddingRight: 4,
        }}
      >
        <ProviderIcon driver={pool.provider} size={16} />
        <Text
          fontSize={16}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flexShrink: 1 }}
        >
          {poolTitle(pool, m)}
        </Text>
        <View layout={{ flex: 1 }} />
        {sentence === null ? null : (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1 }}>
            <Icon
              name={sentence.tone === "warning" ? "timer" : "checkmark.circle"}
              size={13}
              color={toneColor(theme, sentence.tone)}
            />
            <ToneText text={sentence} numberOfLines={1} />
          </View>
        )}
      </View>
      <View
        layout={{ overflow: "hidden" }}
        style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
      >
        {pool.rows.map((row, index) => (
          <Fragment key={row.accountKey}>
            {index === 0 ? null : (
              <View
                layout={{ height: 1, marginLeft: 16 + ROW_INSET }}
                style={{ background: theme.separator }}
              />
            )}
            <AccountRow
              row={row}
              pool={pool}
              readings={props.readings}
              clock={clock}
              waiting={props.waiting}
              machineLabel={props.machineLabel}
              onSignIn={props.signInAgain(row, pool.provider)}
            />
          </Fragment>
        ))}
      </View>
    </View>
  );
}

function MachineFailureRow(props: { readonly label: string; readonly onRetry: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 56,
        paddingLeft: 18,
        paddingRight: 12,
        paddingTop: 8,
        paddingBottom: 8,
      }}
    >
      <Icon name="exclamationmark.triangle" size={16} color={theme.warningForeground} />
      <Text
        fontSize={15}
        fontWeight="medium"
        color={theme.warningForeground}
        numberOfLines={2}
        layout={{ flex: 1 }}
      >
        {machineNotReportingText(props.label, m)}
      </Text>
      <Button label={m(msg("Retry"))} tone="secondary" compact onPress={props.onRetry} />
    </View>
  );
}

/** `automatic` is null while the machines disagree; the row then offers a pill that sets them all. */
function AutomaticSwitchingRow(props: {
  readonly automatic: boolean | null;
  readonly canWrite: boolean;
  readonly onChange: (automatic: boolean) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [lastPick, setLastPick] = useState<boolean | null>(null);
  const title = m(msg("Automatic switching"));
  const description = props.canWrite
    ? undefined
    : m(msg("This connection cannot change settings."));
  if (props.automatic !== null) {
    return (
      <ToggleRow
        title={title}
        {...(description === undefined ? {} : { description })}
        value={props.automatic}
        disabled={!props.canWrite}
        onChange={props.onChange}
      />
    );
  }
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        minHeight: 48,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text
          fontSize={17}
          color={props.canWrite ? theme.foreground : theme.tertiary}
          numberOfLines={0}
        >
          {title}
        </Text>
        {description === undefined ? null : (
          <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
            {description}
          </Text>
        )}
      </View>
      <Button
        label={mixedAutomaticText(lastPick, m)}
        tone="secondary"
        compact
        disabled={!props.canWrite}
        onPress={() => {
          const next = mixedAutomaticPress(lastPick);
          setLastPick(next);
          props.onChange(next);
        }}
      />
    </View>
  );
}

/** Which account is signing in again, at the top of the sign-in sheet. */
function AccountIdentity(props: {
  readonly row: GlanceAccountRow;
  readonly provider: AccountProvider;
}) {
  const theme = useTheme();
  const m = useMessages();
  const plan = planName(props.provider, props.row.plan);
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <AccountSwatch icon={props.row.icon} color={props.row.color} />
      <Text
        fontSize={15}
        fontWeight="medium"
        color={theme.foreground}
        numberOfLines={1}
        layout={{ flexShrink: 1 }}
      >
        {accountLabel(props.row, m)}
      </Text>
      {plan === null ? null : (
        <Text fontSize={12} color={theme.secondary} numberOfLines={1} layout={{ flexShrink: 1 }}>
          {plan}
        </Text>
      )}
    </View>
  );
}

/** One native menu picks both the provider and the machine. */
function AddAccountRow(props: {
  readonly machines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly fleet: AccountFleet;
}) {
  const theme = useTheme();
  const m = useMessages();
  const title = m(msg("Add account"));
  const choices = addAccountChoices(props.machines);
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        minHeight: 48,
        paddingLeft: 18,
        paddingRight: 18,
      }}
    >
      <Icon name="plus" size={22} color={theme.primary} />
      <Text fontSize={17} color={theme.primary} layout={{ flex: 1 }}>
        {title}
      </Text>
      <MenuOverlay
        accessibilityTitle={title}
        items={choices.map((choice) => ({
          id: choice.id,
          title: choice.title,
          ...(choice.subtitle === undefined ? {} : { subtitle: choice.subtitle }),
          group: "",
          on: false,
        }))}
        onSelect={(id) => {
          const choice = choices.find((candidate) => candidate.id === id);
          if (choice === undefined) return;
          const { provider, machine } = choice;
          openAccountSignInSheet({
            mode: { _tag: "add", provider, environmentId: machine.environmentId },
            provider,
            machine: machine.label,
            fleet: props.fleet,
          });
        }}
      />
    </View>
  );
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

/**
 * The first Usage view: Automatic switching, each pool's accounts, then the limits of provider
 * instances no registered account covers.
 */
export function UsageAccounts(props: {
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
}) {
  const m = useMessages();
  const clock: GlanceClock = {
    now: DateTime.makeUnsafe(useNowMinuteMs()),
    locale: useFormattingLocale(),
  };
  const { pools, fleet, pending, failedEnvironments } = useAccountGlance();
  const readings = useAccountReadings();
  const switching = useAccountSwitchingSettings();
  const setAutomatic = useSetAutomaticSwitching();
  const retry = useRetryAccountMachine();
  const labelOf = useEnvironmentLabel();
  const machines = useAtomValue(manageableMachinesAtom);
  const hasAccounts = fleet.accounts.length > 0;
  const answered = readings.machines.filter((machine) => machine.state === "answered").length;
  const failures = failedEnvironments.map((environmentId) => (
    <MachineFailureRow
      key={environmentId}
      label={labelOf(environmentId)}
      onRetry={() => retry(environmentId)}
    />
  ));
  const signInAgain = (row: GlanceAccountRow, provider: AccountProvider) => {
    const target = row.signInTarget;
    if (
      target === null ||
      !machines.some((machine) => machine.environmentId === target.environmentId)
    ) {
      return undefined;
    }
    return () =>
      void openAccountSignInSheet({
        mode: { _tag: "again", ...target },
        provider,
        machine: labelOf(target.environmentId),
        fleet,
        identity: <AccountIdentity row={row} provider={provider} />,
      });
  };
  const addAccount =
    machines.length === 0 ? null : (
      <GroupedSection>
        <AddAccountRow machines={machines} fleet={fleet} />
      </GroupedSection>
    );

  return (
    <View layout={{ gap: 24 }}>
      {hasAccounts || failures.length > 0 ? (
        <GroupedSection
          {...(readings.partial && readings.machines.length > 0
            ? { footer: partialUsageText(answered, readings.machines.length, m) }
            : {})}
        >
          {hasAccounts ? (
            <AutomaticSwitchingRow
              key="automatic"
              automatic={switching.automatic}
              canWrite={switching.canWrite}
              onChange={setAutomatic}
            />
          ) : null}
          {failures}
        </GroupedSection>
      ) : null}
      {pending && pools.length === 0 ? <WaitingLine inset={8} /> : null}
      {pools.map((pool) => (
        <PoolSection
          key={pool.key}
          pool={pool}
          readings={readings.readings}
          clock={clock}
          waiting={readings.pending}
          machineLabel={labelOf}
          signInAgain={signInAgain}
        />
      ))}
      {hasAccounts ? addAccount : null}
      <UsageLimitsSection
        now={props.now}
        failedLabels={props.failedLabels}
        selectedEnvironmentIds={props.selectedEnvironmentIds}
        hideInstances={boundInstancesByEnvironment(fleet)}
      />
      {hasAccounts ? null : addAccount}
    </View>
  );
}
