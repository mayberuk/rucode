import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import {
  applyServerProviderCheckStamps,
  applyUsageLimitSourceCheckStamps,
  serverProviderCheckStamps,
  usageLimitSourceCheckStamps,
  type ServerProvider,
} from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { GlancePool } from "@t3tools/client-runtime/state/account-glance";
import * as DateTime from "effect/DateTime";
import { mSource } from "gt-react-native";
import { isValidElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import SubscriptionUsageIos from "./SubscriptionUsage";
import { SubscriptionUsage as SubscriptionUsageAndroid } from "./SubscriptionUsage.android";
import {
  buildSubscriptionUsageSnapshot,
  subscriptionUsageTimeline,
  type SubscriptionUsageSnapshot,
} from "./subscriptionUsageSnapshot";

// The widget runtimes are native: the doubles keep the layout function and name each element.
vi.mock("expo-widgets", () => ({ createWidget: (_name: string, layout: unknown) => layout }));
vi.mock("@expo/ui/swift-ui", () => ({
  HStack: "HStack",
  ProgressView: "ProgressView",
  Spacer: "Spacer",
  Text: "Text",
  VStack: "VStack",
}));
vi.mock("@expo/ui/swift-ui/modifiers", () => {
  const modifier = (name: string) => (value: unknown) => ({ name, value });
  return Object.fromEntries(
    [
      "accessibilityElement",
      "accessibilityLabel",
      "containerBackground",
      "environment",
      "fixedSize",
      "font",
      "foregroundStyle",
      "frame",
      "layoutPriority",
      "lineLimit",
      "progressViewStyle",
      "tint",
      "widgetURL",
    ].map((name) => [name, modifier(name)]),
  );
});
vi.mock("@expo/ui/jetpack-compose", () => ({
  Box: "Box",
  Button: "Button",
  Column: "Column",
  getMaterialColors: () => ({ error: "material-error", onSurfaceVariant: "material-muted" }),
  Image: "Image",
  Row: "Row",
  Spacer: "Spacer",
  Text: "Text",
}));
vi.mock("@expo/ui/jetpack-compose/modifiers", () => {
  const modifier = () => ({});
  return {
    background: modifier,
    cornerRadius: modifier,
    fillMaxSize: modifier,
    fillMaxWidth: modifier,
    height: modifier,
    padding: modifier,
    paddingAll: modifier,
    size: modifier,
    width: modifier,
  };
});

const checkedAt = "2026-09-05T12:00:00.000Z";
const now = Date.parse(checkedAt);
const window = {
  id: "session",
  kind: "session",
  label: "5 hours",
  usedPercent: 40,
  resetsAt: "2026-09-05T12:10:00.000Z",
} as const;
const limits = { checkedAt, windows: [window] };
const deepLink = "t3code-dev://settings/usage?tab=limits";
function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "private@example.com" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: limits,
    ...overrides,
  };
}
function presentations(providers: readonly ServerProvider[] = [provider()]) {
  return new Map([
    [
      EnvironmentId.make("env"),
      { entry: { target: { label: "Remote" } }, serverConfig: { providers } },
    ],
  ]);
}

describe("subscription widget snapshots", () => {
  it("uses provider data and its observation time without exposing account emails", () => {
    const snapshot = buildSubscriptionUsageSnapshot(
      presentations([provider({ displayName: "private@example.com" })]),
      deepLink,
    );
    expect(snapshot.checkedAt).toBe(now);
    expect(snapshot.providers[0]).toMatchObject({
      name: "Codex",
      windows: [{ remaining: 60 }],
      expiresAt: now + 10 * 60_000,
    });
    expect(snapshot.url).toBe(deepLink);
    expect(JSON.stringify(snapshot)).not.toContain("private@example.com");
  });
  it("uses the freshest copy of an account across environments before pooling", () => {
    const input = presentations();
    input.set(EnvironmentId.make("other"), {
      entry: { target: { label: "Other" } },
      serverConfig: {
        providers: [
          provider({
            usageLimits: {
              checkedAt: new Date(now + 60_000).toISOString(),
              windows: [{ ...window, usedPercent: 80 }],
            },
          }),
        ],
      },
    });
    const snapshot = buildSubscriptionUsageSnapshot(input, deepLink);
    expect(snapshot.providers[0]?.detail).toBe("Subscription remaining");
    expect(snapshot.providers[0]?.windows[0]?.remaining).toBe(20);
  });
  it("extends widget expiry after unchanged polls via check-stamp deltas without resending catalogs", () => {
    const farReset = "2026-09-05T18:00:00.000Z";
    const models = Array.from({ length: 20 }, (_, index) => ({
      slug: `model-${index}`,
      name: `Model ${index}`,
      isCustom: false,
      capabilities: null,
    }));
    const initialProvider = provider({
      models,
      usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
    });
    const initialHub: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy",
      label: "Team Hub",
      checkedAt,
      accounts: [
        {
          id: "claude-acc",
          driver: ProviderDriverKind.make("claudeAgent"),
          email: "claude@example.com",
          models: ["claude-sonnet"],
          usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
        },
      ],
    };

    const makePresentations = (
      providers: ReadonlyArray<ServerProvider>,
      usageLimitSources: ReadonlyArray<UsageLimitSourceSnapshot>,
    ) =>
      new Map([
        [
          EnvironmentId.make("env"),
          {
            entry: { target: { label: "Remote" } },
            serverConfig: { providers, usageLimitSources },
          },
        ],
      ]);

    const before = buildSubscriptionUsageSnapshot(
      makePresentations([initialProvider], [initialHub]),
      deepLink,
    );
    expect(before.checkedAt).toBe(now);
    expect(before.providers.map((entry) => entry.expiresAt)).toEqual([
      now + 15 * 60_000,
      now + 15 * 60_000,
    ]);

    const tenMinutesLater = "2026-09-05T12:10:00.000Z";
    const tenMinutesLaterMs = Date.parse(tenMinutesLater);
    const providerStamps = serverProviderCheckStamps(
      [initialProvider],
      [
        {
          ...initialProvider,
          checkedAt: tenMinutesLater,
          usageLimits: { ...initialProvider.usageLimits!, checkedAt: tenMinutesLater },
        },
      ],
    );
    const sourceStamps = usageLimitSourceCheckStamps(
      [initialHub],
      [
        {
          ...initialHub,
          checkedAt: tenMinutesLater,
          accounts: [
            {
              ...initialHub.accounts[0]!,
              usageLimits: { ...initialHub.accounts[0]!.usageLimits, checkedAt: tenMinutesLater },
            },
          ],
        },
      ],
    );

    const updatedProviders = applyServerProviderCheckStamps([initialProvider], providerStamps);
    const updatedSources = applyUsageLimitSourceCheckStamps([initialHub], sourceStamps);
    expect(updatedProviders[0]?.models).toBe(models);
    expect(updatedSources[0]?.accounts[0]?.models).toBe(initialHub.accounts[0]?.models);

    const after = buildSubscriptionUsageSnapshot(
      makePresentations(updatedProviders, updatedSources),
      deepLink,
    );
    expect(after.checkedAt).toBe(tenMinutesLaterMs);
    expect(after.providers.map((entry) => entry.expiresAt)).toEqual([
      tenMinutesLaterMs + 15 * 60_000,
      tenMinutesLaterMs + 15 * 60_000,
    ]);
  });
});

const days = { Thu: 24, Fri: 25, Tue: 29 } as const;

/** `"Thu 14:05"` in the mock's week of 21 December 2026, in UTC. */
function at(time: string): DateTime.Utc {
  const [day, clock] = time.split(" ") as [keyof typeof days, string];
  return DateTime.makeUnsafe(`2026-12-${days[day]}T${clock}:00Z`);
}

const mockNow = DateTime.toEpochMillis(at("Thu 14:05"));
const clock = { now: at("Thu 14:05"), locale: "en-GB", timeZone: "UTC", hour12: false };

const coveredUntil = (time: string) => ({ coveredUntil: at(time), gap: null, waiting: [] });
const gap = (start: string, end: string) => ({
  coveredUntil: null,
  gap: { start: at(start), end: at(end) },
  waiting: [],
});

function glancePool(
  provider: "claudeAgent" | "codex",
  scope: "personal" | "work",
  coverage: GlancePool["coverage"],
): GlancePool {
  return {
    key: `${provider}:${scope}` as GlancePool["key"],
    provider,
    scope,
    name: null,
    defaultName: { scope, provider, ordinal: 1 },
    switching: "automatic",
    coverage,
    rows: [],
  };
}

const mockPools = [
  glancePool("claudeAgent", "personal", coveredUntil("Fri 09:00")),
  glancePool("codex", "personal", coveredUntil("Tue 08:00")),
  glancePool("claudeAgent", "work", gap("Thu 14:40", "Thu 16:20")),
];

const mockLimits = {
  checkedAt: "2026-12-24T14:05:00.000Z",
  windows: [{ ...window, resetsAt: "2026-12-24T15:40:00.000Z" }],
};

function mockPresentations() {
  return presentations([
    provider({ usageLimits: mockLimits }),
    provider({
      instanceId: ProviderInstanceId.make("claude"),
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: mockLimits,
    }),
  ]);
}

const covered = (pools: ReadonlyArray<GlancePool>) =>
  buildSubscriptionUsageSnapshot(mockPresentations(), deepLink, 6, undefined, { pools, clock });

const coverageOf = (snapshot: SubscriptionUsageSnapshot) =>
  Object.fromEntries(snapshot.providers.map((entry) => [entry.name, entry.coverage]));

describe("subscription widget pool coverage", () => {
  it("lists each pool under its provider, naming it only beside another pool", () => {
    expect(coverageOf(covered(mockPools))).toEqual({
      Codex: [{ text: "Covered until Tue 08:00", attention: false, rank: 2 }],
      Claude: [
        { text: "Personal Claude · Covered until Fri 09:00", attention: false, rank: 1 },
        { text: "Work Claude · Gap 14:40–16:20", attention: true, rank: 0 },
      ],
    });
  });

  it.each([
    {
      name: "the earliest gap first, whatever the glance order",
      pools: [
        glancePool("claudeAgent", "personal", gap("Thu 23:30", "Fri 01:10")),
        glancePool("claudeAgent", "work", gap("Thu 14:40", "Thu 16:20")),
      ],
      expected: [
        { text: "Personal Claude · Gap 23:30–Fri 01:10", attention: true, rank: 1 },
        { text: "Work Claude · Gap 14:40–16:20", attention: true, rank: 0 },
      ],
    },
    {
      name: "the earliest end of coverage first",
      pools: [
        glancePool("claudeAgent", "personal", coveredUntil("Tue 08:00")),
        glancePool("claudeAgent", "work", coveredUntil("Fri 09:00")),
      ],
      expected: [
        { text: "Personal Claude · Covered until Tue 08:00", attention: false, rank: 1 },
        { text: "Work Claude · Covered until Fri 09:00", attention: false, rank: 0 },
      ],
    },
  ])("ranks $name", ({ pools, expected }) => {
    expect(coverageOf(covered(pools)).Claude).toEqual(expected);
  });

  it.each([
    { name: "there are no pools", pools: [] },
    { name: "a pool has no readings", pools: [glancePool("claudeAgent", "personal", null)] },
    {
      name: "a pool has nothing forecast",
      pools: [glancePool("codex", "personal", { coveredUntil: null, gap: null, waiting: [] })],
    },
  ])("publishes as before when $name", ({ pools }) => {
    const snapshot = covered(pools);
    expect(snapshot).toStrictEqual(buildSubscriptionUsageSnapshot(mockPresentations(), deepLink));
    expect(snapshot.providers.map((entry) => "coverage" in entry)).toEqual([false, false]);
  });

  it("drops the lines with the windows once the snapshot expires", () => {
    const [current, expired] = subscriptionUsageTimeline(covered(mockPools), mockNow, mSource);
    expect(current?.props.providers.map((entry) => entry.coverage?.length)).toEqual([1, 2]);
    expect(expired?.date.getTime()).toBe(mockNow + 15 * 60_000);
    for (const entry of expired!.props.providers) {
      expect(entry).toMatchObject({ detail: "Open T3 to refresh", windows: [] });
      expect("coverage" in entry).toBe(false);
    }
  });
});

interface RenderedText {
  readonly text: string;
  /** A SwiftUI foreground style or a Compose text color. */
  readonly color: unknown;
}

function textsOf(node: ReactNode, found: RenderedText[] = []): RenderedText[] {
  if (Array.isArray(node)) {
    for (const child of node) textsOf(child, found);
  } else if (isValidElement<Record<string, unknown>>(node)) {
    const { children, color, modifiers } = node.props;
    if (node.type === "Text") {
      const style = (modifiers as Array<{ name?: string; value?: unknown }> | undefined)?.find(
        (modifier) => modifier.name === "foregroundStyle",
      );
      found.push({ text: [children].flat().join(""), color: color ?? style?.value });
    } else {
      textsOf(children as ReactNode, found);
    }
  }
  return found;
}

const coverageTexts = (node: ReactNode) =>
  textsOf(node).filter((entry) => /Covered|Gap/.test(entry.text));

const palette = {
  background: "#111111",
  foreground: "#eeeeee",
  secondary: "#999999",
  track: "#333333",
  danger: "#ff0000",
};
const themed = (): SubscriptionUsageSnapshot => ({
  ...covered(mockPools),
  theme: { mode: "dark", light: palette, dark: palette },
});

const personalLine = { text: "Personal Claude · Covered until Fri 09:00", color: "#999999" };
const gapLine = { text: "Work Claude · Gap 14:40–16:20", color: "#ff0000" };
const codexLine = { text: "Covered until Tue 08:00", color: "#999999" };

describe("subscription widget coverage lines", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const renderIos = (widgetFamily: string, snapshot = themed(), date = mockNow) => {
    vi.useFakeTimers({ now: date });
    return (SubscriptionUsageIos as unknown as (...args: unknown[]) => ReactNode)(snapshot, {
      widgetFamily,
      widgetRenderingMode: "fullColor",
      colorScheme: "dark",
      date: new Date(date),
    });
  };

  it.each([
    { family: "systemMedium", lines: [codexLine, personalLine, gapLine] },
    { family: "systemLarge", lines: [codexLine, personalLine, gapLine] },
    { family: "systemSmall", lines: [gapLine] },
  ])("shows $family its iOS lines", ({ family, lines }) => {
    expect(coverageTexts(renderIos(family))).toEqual(lines);
  });

  it("shows an accessory only the most urgent line, without a palette", () => {
    expect(coverageTexts(renderIos("accessoryRectangular"))).toEqual([
      { text: "Work Claude · Gap 14:40–16:20", color: "#fca5a5" },
    ]);
  });

  // Two windows per provider: the heights leave no room for both those and the lines.
  const twoWindows = (): SubscriptionUsageSnapshot => ({
    ...themed(),
    providers: themed().providers.map((entry) => ({
      ...entry,
      windows: [
        { kind: "session", label: "5h", remaining: 60, reset: `${entry.name} resets soon` },
        { kind: "weekly", label: "Week", remaining: 80, reset: `${entry.name} resets later` },
      ],
    })),
  });
  const percents = (node: ReactNode) =>
    textsOf(node)
      .map((entry) => entry.text)
      .filter((text) => /%/.test(text));
  const resets = (node: ReactNode) =>
    textsOf(node)
      .map((entry) => entry.text)
      .filter((text) => / resets /.test(text));

  it("makes room on a small widget by showing one window beside the urgent line", () => {
    expect(percents(renderIos("systemSmall", twoWindows()))).toEqual([
      "60% left",
      "80% left",
      "60% left",
    ]);
  });

  it("makes room on a medium widget by leaving out reset times", () => {
    expect(resets(renderIos("systemMedium", twoWindows()))).toEqual([]);
    expect(resets(renderIos("systemLarge", twoWindows()))).toHaveLength(4);
  });

  it("drops the iOS lines from a stale snapshot and asks to refresh", () => {
    const rendered = renderIos("systemLarge", themed(), mockNow + 15 * 60_000);
    expect(coverageTexts(rendered)).toEqual([]);
    expect(textsOf(rendered).map((entry) => entry.text)).toContain("Open T3 to refresh");
  });

  const renderAndroid = (width: number, date = mockNow, height = 400) => {
    vi.useFakeTimers({ now: date });
    return SubscriptionUsageAndroid(themed(), {
      width,
      height,
      colorScheme: "dark",
    } as never);
  };

  it.each([
    {
      name: "a wide widget",
      width: 320,
      lines: [{ text: "Codex  Covered until Tue 08:00", color: "#999999" }, personalLine, gapLine],
    },
    { name: "a narrow widget", width: 180, lines: [gapLine] },
  ])("shows $name its Android lines", ({ width, lines }) => {
    expect(coverageTexts(renderAndroid(width))).toEqual(lines);
  });

  it("keeps the window rows on a short Android widget, with only the urgent line", () => {
    const rendered = renderAndroid(320, mockNow, 124);
    expect(coverageTexts(rendered)).toEqual([gapLine]);
    expect(
      textsOf(rendered)
        .map((entry) => entry.text)
        .filter((text) => /(Codex|Claude) 5 hours/.test(text)),
    ).toEqual(["Codex 5 hours", "Claude 5 hours"]);
  });

  it("drops the Android lines from a stale snapshot and asks to refresh", () => {
    const rendered = renderAndroid(320, mockNow + 15 * 60_000);
    expect(coverageTexts(rendered)).toEqual([]);
    expect(textsOf(rendered).map((entry) => entry.text)).toContain("Open T3 to refresh");
  });
});
