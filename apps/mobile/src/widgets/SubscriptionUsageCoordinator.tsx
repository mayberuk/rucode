import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useLocale, useMessages } from "gt-react-native";
import * as Linking from "expo-linking";
import { useEffect, useEffectEvent } from "react";
import { Platform } from "react-native";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { environmentCatalog } from "../connection/catalog";
import { environmentPresentations } from "../state/presentation";
import { republishAgentActivityWidget } from "./publishAgentActivityWidget";
import { publishSubscriptionUsage } from "./publishSubscriptionUsage";
import {
  buildSubscriptionUsageSnapshot,
  type SubscriptionUsageSnapshot,
  type WidgetPoolCoverage,
} from "./subscriptionUsageSnapshot";
import { useSubscriptionUsageWidgetInstalled } from "./subscriptionUsageWidgetPresence";
import { createWidgetTheme } from "./widgetTheme";
import type { MessageResolver } from "../i18n/messages";
import * as DateTime from "effect/DateTime";
import { useFormattingLocale } from "../i18n/formattingLocale";
import { useNowMinuteMs } from "../lib/clock";
import { useAccountGlance } from "../state/accounts";

// Isolate quota changes from the much busier thread/config presentation stream.
// One atom per UI language, so a language switch republishes the widget's copy.
const snapshotAtoms = new Map<string, ReturnType<typeof makeSnapshotAtom>>();

interface SnapshotSource {
  readonly build: (poolCoverage?: WidgetPoolCoverage) => SubscriptionUsageSnapshot;
  /** The snapshot without pool coverage, serialized. */
  readonly key: string;
}

function makeSnapshotAtom(resolve: MessageResolver) {
  return Atom.make((get): SnapshotSource => {
    const presentations = get(environmentPresentations.presentationsWithProvidersAtom);
    const build = (poolCoverage?: WidgetPoolCoverage) =>
      buildSubscriptionUsageSnapshot(
        presentations,
        Linking.createURL("settings/usage", { queryParams: { tab: "limits" } }),
        Platform.OS === "android" ? Infinity : 6,
        resolve,
        poolCoverage,
      );
    return { build, key: JSON.stringify(build()) };
  }).pipe(Atom.withEquality((a: SnapshotSource, b: SnapshotSource) => a.key === b.key));
}

function snapshotAtom(locale: string, resolve: MessageResolver) {
  let atom = snapshotAtoms.get(locale);
  if (atom === undefined) {
    atom = makeSnapshotAtom(resolve);
    snapshotAtoms.set(locale, atom);
  }
  return atom;
}

function SubscriptionUsagePublisher({
  locale,
  resolve,
}: {
  readonly locale: string;
  readonly resolve: MessageResolver;
}) {
  const {
    themeMode,
    themeAppearance,
    themeVariablesByAppearance,
    isReady: appearanceReady,
  } = useAppearancePreferences();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const { build } = useAtomValue(snapshotAtom(locale, resolve));
  const { pools } = useAccountGlance();
  const clock = {
    now: DateTime.makeUnsafe(useNowMinuteMs()),
    locale: useFormattingLocale(),
  };
  // Serialized so the minute tick republishes only when the widget's content changes.
  const content = JSON.stringify({
    ...build({ pools, clock }),
    theme: createWidgetTheme(themeMode, themeVariablesByAppearance),
  });
  const androidAppearance = Platform.OS === "android" ? themeAppearance : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes subscription usage and theme to the native home screen widget
  useEffect(() => {
    if (!catalog.isReady || !appearanceReady) return;
    void Promise.resolve()
      .then(() => publishSubscriptionUsage(JSON.parse(content) as SubscriptionUsageSnapshot))
      .catch((error: unknown) => {
        console.warn("Could not update subscription usage widget", error);
      });
  }, [
    catalog.isReady,
    appearanceReady,
    content,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Android stores resolved colors; System appearance changes must republish them.
    androidAppearance,
  ]);
  return null;
}

export function SubscriptionUsageCoordinator() {
  const resolve = useMessages();
  const locale = useLocale();
  const widgetInstalled = useSubscriptionUsageWidgetInstalled();
  const republishActivity = useEffectEvent(() => {
    republishAgentActivityWidget(resolve).catch((error: unknown) => {
      console.warn("Could not update agent activity widget", error);
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- republishes the agent activity widget's copy in the new UI language
  useEffect(
    () => republishActivity(),
    [
      // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the widget's copy follows the UI language.
      locale,
    ],
  );
  if (!widgetInstalled) return null;
  return <SubscriptionUsagePublisher locale={locale} resolve={resolve} />;
}
