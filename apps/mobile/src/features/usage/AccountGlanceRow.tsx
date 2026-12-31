import IconAnchor from "@tabler/icons-react-native/IconAnchor";
import IconBolt from "@tabler/icons-react-native/IconBolt";
import IconBriefcase from "@tabler/icons-react-native/IconBriefcase";
import IconCloud from "@tabler/icons-react-native/IconCloud";
import IconDiamond from "@tabler/icons-react-native/IconDiamond";
import IconFeather from "@tabler/icons-react-native/IconFeather";
import IconFlame from "@tabler/icons-react-native/IconFlame";
import IconHeart from "@tabler/icons-react-native/IconHeart";
import IconHome from "@tabler/icons-react-native/IconHome";
import IconLeaf from "@tabler/icons-react-native/IconLeaf";
import IconMoon from "@tabler/icons-react-native/IconMoon";
import IconMountain from "@tabler/icons-react-native/IconMountain";
import IconRocket from "@tabler/icons-react-native/IconRocket";
import IconShield from "@tabler/icons-react-native/IconShield";
import IconStar from "@tabler/icons-react-native/IconStar";
import IconSun from "@tabler/icons-react-native/IconSun";
import type { Icon } from "@tabler/icons-react-native/types";
import type {
  GlanceAccountRow,
  GlancePool,
  GlanceWindow,
} from "@t3tools/client-runtime/state/account-glance";
import type { AccountIconName } from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageAccountReading, UsageWindowForecast } from "@t3tools/contracts/usageLedger";
import { paceRemainingPercent } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import {
  accountLabel,
  accountStateText,
  forecastText,
  meterText,
  planName,
  type GlanceClock,
  type GlanceTone,
} from "./accountGlanceCopy";

// The web's lucide account icons, drawn from the Tabler set the app already ships on both platforms.
const ACCOUNT_ICONS: Record<AccountIconName, Icon> = {
  house: IconHome,
  leaf: IconLeaf,
  briefcase: IconBriefcase,
  zap: IconBolt,
  feather: IconFeather,
  star: IconStar,
  flame: IconFlame,
  sun: IconSun,
  moon: IconMoon,
  cloud: IconCloud,
  mountain: IconMountain,
  anchor: IconAnchor,
  rocket: IconRocket,
  gem: IconDiamond,
  heart: IconHeart,
  shield: IconShield,
};

const TONE_CLASS: Record<GlanceTone, string> = {
  neutral: "text-foreground",
  muted: "text-foreground-muted",
  warning: "font-t3-medium text-warning-foreground",
};

export function AccountSwatch(props: { readonly icon: AccountIconName; readonly color: string }) {
  const AccountIcon = ACCOUNT_ICONS[props.icon];
  return (
    <View className="size-5 items-center justify-center overflow-hidden rounded-md">
      <View
        pointerEvents="none"
        className="absolute inset-0"
        style={{ backgroundColor: props.color, opacity: 0.2 }}
      />
      <AccountIcon size={12} color={props.color} strokeWidth={2} />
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

// Drawn like the Limits rows: two clipped copies of one bar leave a see-through gap at the tick.
function GlanceMeter(props: {
  readonly window: GlanceWindow;
  readonly source: UsageWindowForecast | null;
  readonly color: string;
  readonly clock: GlanceClock;
}) {
  const { window, source, clock } = props;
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
  const [barWidth, setBarWidth] = useState(0);
  const tickX =
    timeLeft === null || barWidth < 6
      ? null
      : Math.min(Math.max((barWidth * timeLeft) / 100, 3), barWidth - 3);
  const bar = (
    <View
      className="h-2.5 flex-row overflow-hidden rounded-full bg-subtle"
      style={barWidth > 0 ? { width: barWidth } : undefined}
    >
      <View
        className="h-full rounded-full"
        style={{
          flex: window.leftPercent,
          backgroundColor: props.color,
          opacity: window.stale ? 0.4 : 1,
        }}
      />
      <View style={{ flex: 100 - window.leftPercent }} />
    </View>
  );
  return (
    <View className="min-w-0 flex-1 gap-1">
      <Text className="text-xs tabular-nums text-foreground-muted" numberOfLines={1}>
        {text.name} <Text className="font-t3-medium text-foreground">{text.left}</Text>
        {text.when === null ? null : ` · ${text.when}`}
      </Text>
      <View
        className="h-2.5 justify-center"
        onLayout={(event) => setBarWidth(event.nativeEvent.layout.width)}
      >
        {tickX === null ? (
          bar
        ) : (
          <View className="h-2.5">
            {(
              [
                [0, tickX - 3],
                [tickX + 3, barWidth],
              ] as const
            ).map(([start, end]) => (
              <View
                key={start}
                className="absolute top-0 bottom-0 overflow-hidden"
                style={{ left: start, width: end - start }}
              >
                <View style={{ marginLeft: -start }}>{bar}</View>
              </View>
            ))}
          </View>
        )}
        {tickX !== null ? (
          <View
            className="absolute top-0 bottom-0 w-0.5 rounded-full bg-foreground"
            style={{ left: tickX - 1 }}
          />
        ) : null}
      </View>
    </View>
  );
}

export function AccountGlanceRow(props: {
  readonly row: GlanceAccountRow;
  readonly pool: GlancePool;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly clock: GlanceClock;
  /** Readings are still on their way, so a row without meters waits rather than settles. */
  readonly waiting: boolean;
  readonly machineLabel: (environmentId: EnvironmentId) => string;
  readonly first: boolean;
  /** Set when this connection may sign the account in again on the machine that lost it. */
  readonly onSignIn?: () => void;
}) {
  const { row, clock } = props;
  const gt = useGT();
  const m = useMessages();
  const state = accountStateText(row.state, clock, props.machineLabel, m);
  const forecast = forecastText(row.forecast, props.pool, clock, m);
  const plan = planName(props.pool.provider, row.plan);
  // A lapsed sign-in's last reading is its forecast line; meters would repeat it as if current.
  const meters =
    row.forecast._tag === "lastReading"
      ? []
      : [row.fiveHour, row.weekly].filter((window) => window !== null);
  const name = accountLabel(row, m);
  // A grouped row hides its children from assistive tech, which would hide the Sign in pill.
  return (
    <View
      accessible={props.onSignIn === undefined}
      className={cn("gap-1 px-4 py-3", !props.first && "border-t border-border-subtle")}
    >
      <View className="flex-row items-center gap-2">
        <AccountSwatch icon={row.icon} color={row.color} />
        <Text className="shrink text-sm font-t3-medium text-foreground" numberOfLines={1}>
          {name}
        </Text>
        {plan === null ? null : (
          <Text className="shrink text-xs text-foreground-muted" numberOfLines={1}>
            {plan}
          </Text>
        )}
        <View className="min-w-0 flex-1" />
        {state === null ? null : (
          <View className="shrink flex-row items-center gap-1">
            {state.tone === "warning" ? (
              <SymbolView
                name="exclamationmark.triangle"
                size={13}
                tintColorClassName="accent-warning-foreground"
              />
            ) : null}
            <Text className={cn("shrink text-xs", TONE_CLASS[state.tone])} numberOfLines={1}>
              {state.text}
            </Text>
          </View>
        )}
        {props.onSignIn === undefined ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Sign in to ${{ account: name }}`}
            hitSlop={8}
            onPress={props.onSignIn}
            className="rounded-full bg-subtle-strong px-3 py-1 active:opacity-70"
          >
            <Text className="text-xs font-t3-medium text-foreground">
              <T>Sign in</T>
            </Text>
          </Pressable>
        )}
      </View>
      {forecast === null ? null : (
        <Text className={cn("pl-7 text-xs", TONE_CLASS[forecast.tone])}>{forecast.text}</Text>
      )}
      {meters.length > 0 ? (
        <View className="flex-row gap-3 pl-7 pt-0.5">
          {meters.map((window) => (
            <GlanceMeter
              key={window.windowId}
              window={window}
              source={readingWindow(props.readings, row, window)}
              color={row.color}
              clock={clock}
            />
          ))}
          {meters.length === 1 ? <View className="min-w-0 flex-1" /> : null}
        </View>
      ) : props.waiting && row.fiveHour === null && row.weekly === null ? (
        <View className="flex-row items-center gap-1.5 pl-7">
          <SymbolView name="clock" size={12} tintColorClassName="accent-foreground-muted" />
          <Text className="text-xs text-foreground-muted">
            <T>Loading usage…</T>
          </Text>
        </View>
      ) : null}
    </View>
  );
}
