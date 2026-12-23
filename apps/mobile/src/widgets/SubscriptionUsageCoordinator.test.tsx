import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  installed: false,
  published: [] as unknown[],
  republishedActivity: 0,
  nowMs: Date.parse("2026-12-24T14:05:00Z"),
  clockListeners: new Set<() => void>(),
  setNow(time: string) {
    this.nowMs = Date.parse(`2026-12-24T${time}:00Z`);
    for (const listener of this.clockListeners) listener();
  },
  presenceListeners: new Set<() => void>(),
  setInstalled(next: boolean) {
    if (next === this.installed) return;
    this.installed = next;
    for (const listener of this.presenceListeners) listener();
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("expo-linking", () => ({
  createURL: (path: string) => `t3://${path}`,
}));

vi.mock("../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    themeMode: "dark",
    themeAppearance: "dark",
    themeVariablesByAppearance: {
      light: {
        "--color-background": "#ffffff",
        "--color-card": "#f8f8f8",
        "--color-foreground": "#111111",
        "--color-muted-foreground": "#666666",
        "--color-border": "#dddddd",
      },
      dark: {
        "--color-background": "#111111",
        "--color-card": "#1a1a1a",
        "--color-foreground": "#f8f8f8",
        "--color-muted-foreground": "#999999",
        "--color-border": "#333333",
      },
    },
    isReady: true,
  }),
}));

vi.mock("../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentCatalog: {
      catalogValueAtom: Atom.make({ isReady: true }),
    },
  };
});

vi.mock("../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  const codex = {
    instanceId: "codex",
    driver: "codex",
    enabled: true,
    installed: true,
    auth: {},
    usageLimits: {
      checkedAt: "2026-12-24T14:05:00.000Z",
      windows: [{ id: "session", kind: "session", label: "5 hours", usedPercent: 22 }],
    },
  };
  return {
    environmentPresentations: {
      presentationsWithProvidersAtom: Atom.make(
        new Map([
          [
            "devbox",
            { entry: { target: { label: "devbox" } }, serverConfig: { providers: [codex] } },
          ],
        ]),
      ),
    },
  };
});

vi.mock("../state/accounts", async () => {
  const DateTime = await import("effect/DateTime");
  const pools = [
    {
      key: "codex:personal",
      provider: "codex",
      scope: "personal",
      name: null,
      defaultName: { scope: "personal", provider: "codex", ordinal: 1 },
      switching: "automatic",
      coverage: {
        coveredUntil: DateTime.makeUnsafe("2026-12-29T08:00:00Z"),
        gap: null,
        waiting: [],
      },
      rows: [],
    },
  ];
  return { useAccountGlance: () => ({ pools }) };
});

vi.mock("../lib/clock", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useNowMinuteMs: () =>
      useSyncExternalStore(
        (listener) => {
          harness.clockListeners.add(listener);
          return () => harness.clockListeners.delete(listener);
        },
        () => harness.nowMs,
      ),
  };
});

vi.mock("../i18n/formattingLocale", () => ({ useFormattingLocale: () => "en-GB" }));

vi.mock("./publishAgentActivityWidget", () => ({
  republishAgentActivityWidget: async () => {
    harness.republishedActivity += 1;
  },
}));

vi.mock("./publishSubscriptionUsage", () => ({
  publishSubscriptionUsage: async (snapshot: unknown) => {
    harness.published.push(snapshot);
  },
}));

vi.mock("./subscriptionUsageWidgetPresence", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useSubscriptionUsageWidgetInstalled: () =>
      useSyncExternalStore(
        (listener) => {
          harness.presenceListeners.add(listener);
          return () => harness.presenceListeners.delete(listener);
        },
        () => harness.installed,
      ),
  };
});

import { SubscriptionUsageCoordinator } from "./SubscriptionUsageCoordinator";
import type { SubscriptionUsageSnapshot } from "./subscriptionUsageSnapshot";

describe("SubscriptionUsageCoordinator", () => {
  it("skips publishing while no widget is installed and publishes immediately when presence transitions false -> true", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    harness.installed = false;
    harness.published = [];
    harness.republishedActivity = 0;

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<SubscriptionUsageCoordinator />);
      });
      await Promise.resolve();
      expect(harness.published).toEqual([]);

      // Newly adding the widget mounts the publisher and immediately publishes a snapshot.
      await act(async () => {
        harness.setInstalled(true);
      });
      await Promise.resolve();
      expect(harness.published).toHaveLength(1);

      // Removing and re-adding the widget publishes immediately again on false -> true.
      await act(async () => {
        harness.setInstalled(false);
      });
      await Promise.resolve();
      expect(harness.published).toHaveLength(1);

      await act(async () => {
        harness.setInstalled(true);
      });
      await Promise.resolve();
      expect(harness.published).toHaveLength(2);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("publishes the glance pools' coverage, and again only when the lines change", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubEnv("TZ", "UTC");
    harness.installed = true;
    harness.published = [];
    const coverage = () =>
      (harness.published as SubscriptionUsageSnapshot[]).map(
        (snapshot) => snapshot.providers[0]?.coverage?.[0]?.text,
      );

    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => {
        root.render(<SubscriptionUsageCoordinator />);
      });
      expect(coverage()).toEqual(["Covered until Tue 08:00"]);

      await act(async () => harness.setNow("14:06"));
      expect(harness.published).toHaveLength(1);

      // On the day itself the line names only the time.
      await act(async () => {
        harness.nowMs = Date.parse("2026-12-29T07:00:00Z");
        for (const listener of harness.clockListeners) listener();
      });
      expect(coverage().at(-1)).toBe("Covered until 08:00");
      expect(harness.published).toHaveLength(2);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllEnvs();
    }
  });
});
