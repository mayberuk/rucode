import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistrySnapshot,
} from "@t3tools/contracts/accounts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { UsageReadError } from "@t3tools/contracts/usage";
import type {
  UsageAccountReading,
  UsageReadRequest,
  UsageWindowForecast,
} from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import {
  answerRpc,
  CLAUDE_PROVIDER,
  dropConnection,
  ENVIRONMENT_ID as devbox,
  installFakeDriver,
  installFakeEnvironment,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { LeftBar } from "./LeftBar";

await installFakeDriver();
const { appAtomRegistry, AppAtomRegistryProvider } = await import("../../rpc/atomRegistry");
const { accountEnvironment } = await import("../../state/accounts");
const { refreshUsageRead } = await import("../../state/usageInsights");
const { ChiefPanel } = await import("./ChiefPanel");
const { UsageLimits } = await import("./UsageLimits");

const now = new Date(2026, 11, 24, 12).getTime();
const HOUR = 3_600_000;
const utc = (ms: number) => DateTime.makeUnsafe(ms);
const first = AccountKey.make("claudeAgent:aaaaaaaaaaaaaaaa:none");
const second = AccountKey.make("claudeAgent:bbbbbbbbbbbbbbbb:none");
const names = new Map([
  [first, "Home account"],
  [second, "Second account"],
]);
const instanceOf = (key: AccountKey) => ProviderInstanceId.make(key === first ? "home" : "second");

function reading(
  accountKey: AccountKey,
  usedPercent: number,
  extra: Partial<UsageWindowForecast> = {},
  activeSessions = 0,
): UsageAccountReading {
  return {
    accountKey,
    providerInstanceIds: [instanceOf(accountKey)],
    limitedUntil: null,
    activeSessions,
    lastReadingAt: utc(now),
    windows: [
      {
        windowId: "seven_day",
        kind: "weekly",
        label: "Weekly",
        usedPercent,
        resetsAt: utc(new Date(2026, 11, 29, 17).getTime()),
        windowDurationMins: 7 * 24 * 60,
        observedAt: utc(now),
        stale: false,
        pointsPerHour: null,
        pace: null,
        runsOutAt: null,
        unusedAtResetPercent: null,
        ...extra,
      },
    ],
  };
}

type Read = ReadonlyArray<UsageAccountReading> | "failed";

async function setup(
  options: {
    readonly accounts?: ReadonlyArray<AccountKey>;
    readonly read?: Promise<Read>;
    readonly disabled?: boolean;
    readonly panel?: ComponentProps<typeof ChiefPanel>;
    /** Also draws the full bars, which show when the readings are in. */
    readonly besidePanel?: boolean;
  } = {},
) {
  const keys = options.accounts ?? [first, second];
  await using stack = new AsyncDisposableStack();
  vi.setSystemTime(now);
  stack.defer(() => void vi.useRealTimers());
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());
  stack.use(
    installFakeEnvironment([], {
      providers: keys.map((key) => ({
        ...CLAUDE_PROVIDER,
        instanceId: instanceOf(key),
        enabled: !options.disabled,
      })),
      settings: {
        sidebarProfiles: [
          {
            id: "personal",
            name: "Personal",
            environmentIds: [devbox],
            icon: "house",
            iconColor: "violet",
            theme: null,
            coordinatorEnvironmentId: null,
          },
        ],
      },
    }),
  );
  const snapshot: AccountRegistrySnapshot = {
    environmentId: devbox,
    machineScope: "any",
    pools:
      keys.length === 0
        ? []
        : [
            {
              key: AccountPoolKey.make("claudeAgent:personal"),
              provider: "claudeAgent",
              scope: "personal",
              organizationId: null,
              name: null,
              nameUpdatedAt: null,
              accountKeys: keys,
            },
          ],
    accounts: keys.map((key) => ({
      key,
      provider: "claudeAgent",
      organizationId: null,
      planKind: "individual",
      plan: null,
      scope: "personal",
      label: names.get(key)!,
      icon: "house",
      color: "#9a5bd8",
      poolOverride: null,
      createdAt: utc(now),
      updatedAt: utc(now),
    })),
    signIns: keys.map((accountKey) => ({
      instanceId: instanceOf(accountKey),
      accountKey,
      observedAccountKey: accountKey,
      origin: "addAccount",
      status: "signedIn",
      mismatchKind: null,
      loginExpiresAt: null,
      boundaryOverride: false,
      eligibleForAutomatic: true,
      checkedAt: utc(now),
    })),
  };
  stack.use(
    answerRpc(WS_METHODS.accountsSubscribe, () =>
      Stream.concat(Stream.make(snapshot), Stream.never),
    ),
  );
  let read = options.read ?? Promise.resolve([reading(first, 59, {}, 1), reading(second, 1)]);
  let reads = 0;
  stack.use(
    answerRpc(WS_METHODS.usageRead, (input: { request: UsageReadRequest; reach: string }) => {
      reads += 1;
      expect([input.request._tag, input.reach]).toEqual(["accounts", "fleet"]);
      return Effect.promise(() => read).pipe(
        Effect.flatMap((value) => {
          if (value === "failed")
            return Effect.fail(
              new UsageReadError({
                reason: "scanFailed",
                detail: "Could not read usage",
              }),
            );
          return Effect.succeed({
            asOf: utc(now),
            partial: false,
            machines: [
              { environmentId: devbox, label: devbox, state: "answered", lastSeenAt: utc(now) },
            ],
            answers: [
              {
                environmentId: devbox,
                asOf: utc(now),
                status: { state: "ready", reason: null, lastIngestAt: null, otelReceiver: "off" },
                body: { _tag: "accounts", result: value },
              },
            ],
          });
        }),
      );
    }),
  );
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        {options.panel ? <ChiefPanel {...options.panel} /> : null}
        {options.panel && !options.besidePanel ? null : <UsageLimits />}
      </AppAtomRegistryProvider>,
    ),
  );
  const owned = stack.move();
  return {
    screen,
    reads: () => reads,
    holdRefresh() {
      read = new Promise(() => {});
      refreshUsageRead([devbox], { _tag: "accounts" });
    },
    failRefresh() {
      read = Promise.resolve("failed");
      refreshUsageRead([devbox], { _tag: "accounts" });
    },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

const planButton = () => page.getByRole("button", { name: /Personal/ });

describe("UsageLimits", () => {
  it("shows one number for the plan and each account after a press", async () => {
    const home = reading(first, 59, {}, 1);
    const session = reading(first, 46, {
      windowId: "five_hour",
      kind: "session",
      label: "Session",
      resetsAt: utc(now + 3 * HOUR),
      windowDurationMins: 300,
    }).windows[0]!;
    await using _app = await setup({
      read: Promise.resolve([{ ...home, windows: [session, ...home.windows] }, reading(second, 1)]),
    });

    await expect.element(planButton()).toHaveAccessibleName("Personal 70% left resets Tue");
    await expect.element(page.getByText("Home account")).not.toBeInTheDocument();
    await userEvent.click(planButton());

    await expect.element(planButton()).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("Home account")).toBeVisible();
    await expect.element(page.getByText("Second account")).toBeVisible();
    await expect.element(page.getByText("41% left")).toBeVisible();
    await expect.element(page.getByText("99% left")).toBeVisible();
    await expect
      .element(page.getByText("Home account").element().parentElement!)
      .toHaveTextContent("Home accountin use");
    await expect
      .element(page.getByText("Second account").element().parentElement!)
      .toHaveTextContent("Second accountnext");
    await expect.element(page.getByText("Session", { exact: true })).toBeVisible();
    await expect.element(page.getByText("54% left", { exact: true })).toBeVisible();
    expect(page.getByText("Week", { exact: true }).all()).toHaveLength(2);
  });

  it("shows the day it runs out in place of the reset", async () => {
    await using _app = await setup({
      accounts: [first],
      read: Promise.resolve([
        reading(first, 59, { runsOutAt: utc(new Date(2026, 11, 26, 9).getTime()) }, 1),
      ]),
    });

    await expect.element(planButton()).toHaveAccessibleName("Personal 41% left runs out Sat");
  });

  it("shows the plan names without numbers while loading", async () => {
    const { promise, resolve } = Promise.withResolvers<Read>();
    await using app = await setup({ read: promise });

    await expect.element(page.getByText("Personal")).toBeVisible();
    expect(app.screen.container.textContent).not.toContain("%");
    expect(app.screen.container.textContent).not.toContain("Unknown");

    resolve([reading(first, 59), reading(second, 1)]);
    await expect.element(planButton()).toHaveAccessibleName("Personal 70% left resets Tue");
  });

  it("reads Unknown when the reading failed and there is no value", async () => {
    await using _app = await setup({ read: Promise.resolve("failed") });

    await expect.element(planButton()).toHaveAccessibleName("Personal Unknown");
  });

  it("shows an old value with its time", async () => {
    await using _app = await setup({
      read: Promise.resolve([
        reading(first, 59, { observedAt: utc(now - HOUR) }),
        reading(second, 1, { observedAt: utc(now - HOUR) }),
      ]),
    });

    await expect.element(planButton()).toHaveAccessibleName("Personal 70% left at 11:00 AM");
  });

  it("keeps the last plan and account values when the refresh fails", async () => {
    await using app = await setup();
    await expect.element(planButton()).toHaveAccessibleName("Personal 70% left resets Tue");

    app.failRefresh();
    await expect.element(planButton()).toHaveAccessibleName("Personal 70% left at 12:00 PM");
    await userEvent.click(planButton());
    await expect.element(page.getByText("41% left")).toBeVisible();
    await expect.element(page.getByText("99% left")).toBeVisible();
    expect(page.getByText("at 12:00 PM", { exact: true }).all()).toHaveLength(3);
  });

  it("reads Off with no bar for a plan that is switched off", async () => {
    await using app = await setup({ disabled: true });

    await expect.element(page.getByText("Off", { exact: true })).toBeVisible();
    expect(app.screen.container.querySelector('[data-slot="left-bar-track"]')).toBeNull();
  });

  it("renders nothing without accounts", async () => {
    await using app = await setup({ accounts: [], read: Promise.resolve([]) });

    await vi.waitFor(() => {
      const state = appAtomRegistry.get(accountEnvironment.snapshot(devbox));
      expect(state._tag).toBe("Success");
    });
    expect(app.screen.container.querySelector("section")).toBeNull();
  });
});

describe("usage limits gone out of date", () => {
  it("keeps the last values with their time when the machine disconnects", async () => {
    await using _app = await setup();
    await expect.element(planButton()).toHaveAccessibleName("Personal 70% left resets Tue");

    using _dropped = await dropConnection();
    await expect.element(planButton()).toHaveAccessibleName("Personal 70% left at 12:00 PM");
    await userEvent.click(planButton());
    await expect.element(page.getByText("Home account")).toBeVisible();
    await expect.element(page.getByText("41% left")).toBeVisible();
  });

  it("stays Unknown and open while a failed first reading is retried", async () => {
    await using app = await setup({ read: Promise.resolve("failed") });
    await expect.element(planButton()).toHaveAccessibleName("Personal Unknown");
    await userEvent.click(planButton());
    await expect.element(page.getByText("Home account")).toBeVisible();

    const before = app.reads();
    app.holdRefresh();
    await vi.waitFor(() => expect(app.reads()).toBeGreaterThan(before));

    expect(planButton().query()?.getAttribute("aria-expanded")).toBe("true");
    expect(page.getByText("Home account").query()).not.toBeNull();
    expect(app.screen.container.textContent).toContain("Unknown");
  });
});

const emptyPanel: ComponentProps<typeof ChiefPanel> = {
  questions: [],
  ready: [],
  more: [],
  underWay: [],
  notMoving: [],
  comingUp: [],
  done: [],
  stale: false,
  onOpenWork: () => {},
  onUndo: async () => {},
  onAnswerQuestion: () => {},
  onOpenReady: () => {},
  onAnswerReady: async () => {},
  onSayWhatIsWrong: () => undefined,
};

const headings = (container: HTMLElement) =>
  [...container.querySelectorAll("section")].map(
    (section) =>
      section.getAttribute("aria-label") ??
      document.getElementById(section.getAttribute("aria-labelledby")!)?.textContent,
  );

const usageLine = () => page.getByRole("button", { name: /^Usage limits/ });
const nearlyOut = () => Promise.resolve([reading(first, 95), reading(second, 96)]);

describe("ChiefPanel usage placement", () => {
  it("orders the sections as agreed", async () => {
    await using app = await setup({
      read: nearlyOut(),
      panel: {
        ...emptyPanel,
        questions: [{ key: "limit", title: "Raise the limit?" }],
        done: [
          {
            id: "one",
            at: DateTime.formatIso(utc(now)),
            title: "Renamed an account",
            why: "Easier to find",
            from: null,
            to: null,
            environmentId: devbox,
            undo: "available",
          },
        ],
        comingUp: [
          {
            id: "pilot",
            at: new Date(2027, 0, 4, 9).toISOString(),
            title: "Pilot starts",
            kind: "reminder",
            cardId: null,
            workspaceId: null,
          },
        ],
        underWay: [{ key: "fix", title: "Fix idle builds", state: "Building" }],
        notMoving: [{ key: "logs", title: "Move the logs", state: "Paused" }],
        ready: [
          {
            key: "notes",
            title: "Edit your notes",
            firstStep: "Open Notes",
            how: null,
            picture: null,
            reportedAt: "2026-12-28T12:00:00.000Z",
          },
        ],
        more: [
          {
            key: "old",
            title: "Older work",
            firstStep: null,
            how: null,
            picture: null,
            reportedAt: "2026-12-28T12:00:00.000Z",
          },
        ],
      },
    });
    await expect.element(usageLine()).toBeVisible();

    expect(headings(app.screen.container)).toEqual([
      "Waiting for your answer",
      "Ready to try",
      "More to try",
      "Under way",
      "Not moving",
      "Usage limits",
      "Coming up",
      "Done for you",
    ]);
  });

  it("shows only the usage limits when a plan is nearly out and every section is empty", async () => {
    await using app = await setup({ read: nearlyOut(), panel: emptyPanel });
    await expect.element(usageLine()).toBeVisible();

    expect(headings(app.screen.container)).toEqual(["Usage limits"]);
    await expect.element(page.getByRole("status")).not.toBeInTheDocument();
    await userEvent.click(usageLine());
    await expect.element(planButton()).toBeVisible();
  });

  it("leaves the usage limits out while there is plenty left", async () => {
    await using _app = await setup({
      read: Promise.resolve([reading(first, 59), reading(second, 1)]),
      panel: emptyPanel,
      besidePanel: true,
    });
    await expect.element(planButton()).toBeVisible();

    await expect.element(usageLine()).not.toBeInTheDocument();
  });
});

describe("LeftBar", () => {
  it("says by how much an overrun plan is past it", async () => {
    await using _screen = await render(
      <LeftBar label="Time" left={0} mark={20} value="0 h left" over="7 h over" />,
    );

    await expect.element(page.getByText("7 h over")).toBeVisible();
    await expect.element(page.getByText("0 h left")).not.toBeInTheDocument();
  });
});
