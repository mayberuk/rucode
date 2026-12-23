import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { Platform } from "nitro-ui-core";

import { useNowMinuteMs } from "../features/usage/UsageLimits.tsx";
import {
  useFormattingLocale,
  useLocale,
  useMessages,
  type MessageResolver,
} from "../i18n/messages.ts";
import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";
import { t3Platform } from "../platform/native.ts";
import {
  environmentCatalog,
  environmentPresentations,
  environmentShell,
} from "../state/environments.ts";
import { useAccountGlance } from "../state/accounts.ts";
import { preferencesAtom, preferencesLoadedAtom } from "../state/preferences.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { serverEnvironment } from "../state/server.ts";
import { themeFor } from "../ui/theme.ts";
import { republishAppShortcuts } from "../features/shortcuts/appShortcutsRuntime.ts";
import { republishAgentActivityWidget } from "./agentActivityWidget.ts";
import {
  buildSubscriptionUsageSnapshot,
  subscriptionUsageDeadlines,
  WIDGET_REFRESH_INTERVAL,
  type SubscriptionUsageSnapshot,
  type WidgetPoolCoverage,
} from "./subscriptionUsageSnapshot.ts";
import {
  createWidgetPresenceTracker,
  installGatedSubscriptionUsageRefresh,
} from "./subscriptionUsageWidgetGate.ts";
import {
  homeWidgetSourcesAtom,
  publishHomeWidgets,
  syncHomeWidgetEdits,
} from "./homeWidgetsRuntime.ts";
import { createWidgetTheme } from "./widgetTheme.ts";

// Defer initial widget IPC/disk work past cold launch (<500ms) and coalesce bursts during hydration.
const INITIAL_WIDGET_PUBLISH_DELAY_MS = 750;
const WIDGET_PUBLISH_DEBOUNCE_MS = 300;

// Provider presentations change on every limits reply; rebuild the widget once they settle.
const settledPresentationsAtom = environmentPresentations.presentationsWithProvidersAtom.pipe(
  Atom.debounce(`${WIDGET_PUBLISH_DEBOUNCE_MS} millis`),
);

const snapshotAtoms = new Map<string, ReturnType<typeof makeSnapshotAtom>>();

interface SnapshotSource {
  readonly build: (poolCoverage?: WidgetPoolCoverage) => SubscriptionUsageSnapshot;
  /** The snapshot without pool coverage, serialized. */
  readonly key: string;
}

function makeSnapshotAtom(resolve: MessageResolver) {
<<<<<<< HEAD
  return Atom.make((get): SnapshotSource => {
    const presentations = get(environmentPresentations.presentationsWithProvidersAtom);
    const build = (poolCoverage?: WidgetPoolCoverage) =>
      buildSubscriptionUsageSnapshot(
        presentations,
        "t3nitro://settings/usage?tab=limits",
        Platform.OS === "android" ? Infinity : 6,
        resolve,
        poolCoverage,
      );
    return { build, key: JSON.stringify(build()) };
  }).pipe(Atom.withEquality((a: SnapshotSource, b: SnapshotSource) => a.key === b.key));
=======
  return Atom.make((get) =>
    buildSubscriptionUsageSnapshot(
      get(settledPresentationsAtom),
      "t3nitro://settings/usage?tab=limits",
      Platform.OS === "android" ? Infinity : 6,
      resolve,
    ),
  ).pipe(Atom.withEquality((a, b) => JSON.stringify(a) === JSON.stringify(b)));
>>>>>>> refs/upstream-sync/pin
}

function snapshotAtom(locale: string, resolve: MessageResolver) {
  let atom = snapshotAtoms.get(locale);
  if (atom === undefined) {
    atom = makeSnapshotAtom(resolve);
    snapshotAtoms.set(locale, atom);
  }
  return atom;
}

const shellSettledAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const shell = get(environmentShell.stateValueAtom(environmentId));
    return shell.status === "live" || Option.isSome(shell.error);
  }),
);

const refreshableEnvironmentsAtom = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)]
    .filter(
      ([environmentId, presentation]) =>
        presentation.connection.phase === "connected" && get(shellSettledAtom(environmentId)),
    )
    .map(([environmentId]) => environmentId),
);

const subscriptionUsageWidgetPresence = createWidgetPresenceTracker(() =>
  t3Platform().hasInstalledWidget("SubscriptionUsage"),
);

function installSubscriptionUsageRefresh(): () => void {
  let stop: (() => void) | undefined;
  // Past cold launch, like the first publish: the widget check is IPC with the widget host.
  const initialTimer = setTimeout(() => {
    stop = installGatedSubscriptionUsageRefresh({
      isAppActive: () => currentAppState() === "active",
      isCatalogReady: () => appAtomRegistry.get(environmentCatalog.catalogValueAtom).isReady,
      getRefreshableEnvironments: () => appAtomRegistry.get(refreshableEnvironmentsAtom),
      refreshEnvironment: (environmentId: EnvironmentId) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.refreshProviders,
          { environmentId, input: { limitsOnly: true } },
          { label: serverEnvironment.refreshProviders.label, reportFailure: false },
        ),
      subscribeCatalog: (onChange) =>
        appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, onChange),
      subscribeEnvironments: (onChange) =>
        appAtomRegistry.subscribe(refreshableEnvironmentsAtom, onChange),
      subscribeAppState: (onChange) => onAppStateChange(onChange),
      startInterval: (run) => {
        const timer = setInterval(run, WIDGET_REFRESH_INTERVAL);
        return () => clearInterval(timer);
      },
      widgetPresence: subscriptionUsageWidgetPresence,
    });
  }, INITIAL_WIDGET_PUBLISH_DELAY_MS);
  return () => {
    clearTimeout(initialTimer);
    stop?.();
  };
}

<<<<<<< HEAD
interface PublisherProps {
  /** The snapshot, serialized so it republishes only when its content changes. */
  readonly content: string;
  readonly hasPublishedOnceRef: RefObject<boolean>;
}

function SnapshotPublisher({ content, hasPublishedOnceRef }: PublisherProps) {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const preferences = useAtomValue(preferencesAtom);
=======
function widgetTheme(preferences: typeof preferencesAtom extends Atom.Atom<infer A> ? A : never) {
  const light = themeFor(preferences.lightThemeId, "light").variables;
  const dark = themeFor(preferences.darkThemeId, "dark").variables;
  return createWidgetTheme(preferences.theme, { light, dark });
}

/**
 * Publishes throttled, deferred subscription usage and agent activity snapshots to native
 * Home Screen widgets (iOS WidgetKit & Android AppWidgetProvider).
 */
export function WidgetSyncCoordinator() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const preferences = useAtomValue(preferencesAtom);
  const resolve = useMessages();
  const locale = useLocale();
  const snapshot = useAtomValue(snapshotAtom(locale, resolve));
  const homeWidgetSources = useAtomValue(homeWidgetSourcesAtom);
  const hasPublishedOnceRef = useRef(false);

  // Quota refresher for the usage widget: only while one is installed, after thread shells settle.
  useEffect(() => installSubscriptionUsageRefresh(), []);
>>>>>>> refs/upstream-sync/pin

  useEffect(() => {
    if (!catalog.isReady || !preferencesLoaded) return;
    const delay = hasPublishedOnceRef.current
      ? WIDGET_PUBLISH_DEBOUNCE_MS
      : INITIAL_WIDGET_PUBLISH_DELAY_MS;
    const timer = setTimeout(() => {
      hasPublishedOnceRef.current = true;
      try {
<<<<<<< HEAD
        const snapshot = JSON.parse(content) as SubscriptionUsageSnapshot;
        const light = themeFor(preferences.lightThemeId, "light").variables;
        const dark = themeFor(preferences.darkThemeId, "dark").variables;
        const payload = {
          ...snapshot,
          theme: createWidgetTheme(preferences.theme, { light, dark }),
        };
=======
        const theme = widgetTheme(preferences);
>>>>>>> refs/upstream-sync/pin
        const deadlines = subscriptionUsageDeadlines(snapshot, Date.now());
        t3Platform().setWidgetSnapshot(
          "SubscriptionUsage",
          JSON.stringify({ ...snapshot, theme }),
          deadlines,
        );
      } catch {
        // Non-fatal if widget host is unavailable.
      }
    }, delay);
    return () => clearTimeout(timer);
<<<<<<< HEAD
  }, [
    catalog.isReady,
    preferencesLoaded,
    content,
    preferences.theme,
    preferences.lightThemeId,
    preferences.darkThemeId,
    hasPublishedOnceRef,
  ]);
=======
  }, [catalog.isReady, preferencesLoaded, snapshot, preferences]);

  // Always published, even with no widget placed: the widget picker reads this list.
  useEffect(() => {
    if (!catalog.isReady || !preferencesLoaded) return;
    const timer = setTimeout(() => {
      try {
        publishHomeWidgets(homeWidgetSources, widgetTheme(preferences), resolve);
      } catch {
        // Non-fatal if widget host is unavailable.
      }
    }, INITIAL_WIDGET_PUBLISH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [catalog.isReady, preferencesLoaded, homeWidgetSources, preferences, resolve]);

  // Taps on interactive widgets wait on the phone until the app is back in front.
  useEffect(
    () =>
      onAppStateChange((state) => {
        if (state === "active") void syncHomeWidgetEdits();
      }),
    [],
  );
>>>>>>> refs/upstream-sync/pin

  return null;
}

// Mounted only with a widget installed, so cold launch opens no account streams without one.
function CoverageSnapshotPublisher({
  build,
  hasPublishedOnceRef,
}: {
  readonly build: (poolCoverage: WidgetPoolCoverage) => SubscriptionUsageSnapshot;
  readonly hasPublishedOnceRef: RefObject<boolean>;
}) {
  const { pools } = useAccountGlance();
  const clock = {
    now: DateTime.makeUnsafe(useNowMinuteMs()),
    locale: useFormattingLocale(),
  };
  return (
    <SnapshotPublisher
      content={JSON.stringify(build({ pools, clock }))}
      hasPublishedOnceRef={hasPublishedOnceRef}
    />
  );
}

/**
 * Publishes throttled, deferred subscription usage and agent activity snapshots to native
 * Home Screen widgets (iOS WidgetKit & Android AppWidgetProvider).
 */
export function WidgetSyncCoordinator() {
  const resolve = useMessages();
  const locale = useLocale();
  const { build, key } = useAtomValue(snapshotAtom(locale, resolve));
  const widgetInstalled = useSyncExternalStore(
    subscriptionUsageWidgetPresence.subscribe,
    subscriptionUsageWidgetPresence.getSnapshot,
  );
  const hasPublishedOnceRef = useRef(false);

  // Quota refresher for the usage widget: only while one is installed, after thread shells settle.
  useEffect(() => installSubscriptionUsageRefresh(), []);

  useEffect(() => {
    republishAgentActivityWidget(resolve);
    republishAppShortcuts();
  }, [resolve]);

  return widgetInstalled ? (
    <CoverageSnapshotPublisher build={build} hasPublishedOnceRef={hasPublishedOnceRef} />
  ) : (
    <SnapshotPublisher content={key} hasPublishedOnceRef={hasPublishedOnceRef} />
  );
}
