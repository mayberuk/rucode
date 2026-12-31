import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorSnapshot } from "@t3tools/contracts/coordinator";
import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import type { LivePill } from "@t3tools/client-runtime/state/sidebar-profiles/live-facts";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render, type Screen } from "../../../../test/render";
import { makeThreadFixture } from "../../../test-fixtures";
import { CoordinatorTile, type CoordinatorTileProps } from "./CoordinatorTile";
import { DriverFoldList, type DriverFoldListProps, type DriverRowItem } from "./DriverRow";
import { LivePillBadge } from "./LivePillBadge";

const ENV = EnvironmentId.make("environment-devbox");
const COORDINATOR = ThreadId.make("thread-coordinator");
const NOW = new Date(2026, 11, 14, 12, 50).getTime();
const before = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function shell(id: string, title: string, overseenByThreadId: ThreadId | null = COORDINATOR) {
  const fixture = makeThreadFixture({
    environmentId: ENV,
    id: ThreadId.make(id),
    title,
    latestUserMessageAt: before(2),
  });
  return { ...fixture, source: { ...fixture.source, overseenByThreadId } };
}

const question: ThreadAsk = {
  kind: "question",
  text: "Merge the 1.5.0 release?",
  more: 0,
  askedAt: before(25),
};

const snapshot = (coordinatorThreadId: ThreadId | null) =>
  ({ coordinatorThreadId }) as CoordinatorSnapshot;

const live: CoordinatorTileProps["feed"] = {
  kind: "live",
  snapshot: snapshot(COORDINATOR),
  receivedAt: new Date(NOW),
};
const lost: CoordinatorTileProps["feed"] = {
  kind: "lost",
  snapshot: snapshot(COORDINATOR),
  receivedAt: new Date(2026, 11, 14, 11, 0),
  lostSince: new Date(2026, 11, 14, 12, 3),
};
const connected: CoordinatorTileProps["connection"] = { phase: "connected", error: null };
const retrying: CoordinatorTileProps["connection"] = { phase: "reconnecting", error: null };
const failed: CoordinatorTileProps["connection"] = {
  phase: "reconnecting",
  error: "socket closed",
};
const gate: LivePill = { kind: "gate", startedAtMs: null, sourceThreadKey: "key" };
const ci: LivePill = { kind: "ci", startedAtMs: NOW - 14 * 60_000, sourceThreadKey: "key" };

function Tile({ narrow, ...props }: Partial<CoordinatorTileProps> & { narrow?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div style={{ width: narrow ? 248 : 288 }}>
      <CoordinatorTile
        environmentId={ENV}
        name={null}
        feed={live}
        connection={connected}
        ask={question}
        driverCount={2}
        nowMs={NOW}
        expanded={expanded}
        driverListId="drivers"
        onToggleDrivers={() => setExpanded((value) => !value)}
        {...props}
      />
    </div>
  );
}

const tileText = (screen: Screen) =>
  screen.container.querySelector("[data-coordinator-pinned]")!.textContent;
const pillText = (screen: Screen) =>
  screen.container.querySelector("[data-live-pill]")?.textContent;
const path = (screen: Screen) => screen.router!.state.location.pathname;
const tileLink = (screen: Screen) =>
  screen.container.querySelector<HTMLElement>('[data-sidebar-row="coordinator"]')!;

describe("CoordinatorTile", () => {
  it("draws the live tile and opens the coordinator's chat on click", async () => {
    await using screen = await render(<Tile />);

    expect(tileText(screen)).toBe("Coordinator2 drivers");
    await expect.element(tileLink(screen)).toHaveAccessibleDescription("Has a question");
    expect(path(screen)).toBe("/");

    await userEvent.click(tileLink(screen));

    await expect.poll(() => path(screen)).toBe(`/coordinator/${ENV}`);
  });

  it("shows only the profile name and fold on a healthy row", async () => {
    await using screen = await render(<Tile name="Jarvis" ask={null} />);

    expect(tileText(screen)).toBe("Jarvis2 drivers");
    expect(pillText(screen)).toBeUndefined();
    await expect.element(tileLink(screen)).toHaveAccessibleDescription("");
  });

  it("folds and unfolds the drivers without leaving the open chat", async () => {
    await using screen = await render(<Tile />, { router: `/${ENV}/open-chat` });
    const button = screen.getByRole("button", { name: "2 drivers" });

    await expect.element(button).toHaveAttribute("aria-expanded", "false");
    await expect.element(button).toHaveAttribute("aria-controls", "drivers");
    await userEvent.click(button);
    await expect.element(button).toHaveAttribute("aria-expanded", "true");
    expect(path(screen)).toBe(`/${ENV}/open-chat`);
    await userEvent.click(button);
    await expect.element(button).toHaveAttribute("aria-expanded", "false");
    expect(path(screen)).toBe(`/${ENV}/open-chat`);
    expect(tileLink(screen).contains(button.element())).toBe(false);
  });

  it("shows the drivers it controls only while unfolded", async () => {
    function Folding() {
      const [expanded, setExpanded] = useState(false);
      return (
        <>
          <Tile expanded={expanded} onToggleDrivers={() => setExpanded((value) => !value)} />
          <Fold open={expanded} />
        </>
      );
    }
    await using screen = await render(<Folding />);
    const button = screen.getByRole("button", { name: "2 drivers" });

    expect(rowTexts(screen)).toEqual([]);
    await userEvent.click(button);
    expect(rowTexts(screen)).toEqual(["Driver 0", "Driver 1"]);
    await userEvent.click(button);
    expect(rowTexts(screen)).toEqual([]);
    expect(path(screen)).toBe("/");
  });

  it("names one driver in the singular and offers no control for none", async () => {
    await using screen = await render(<Tile driverCount={1} ask={null} />);
    await expect.element(screen.getByRole("button", { name: "1 driver" })).toBeVisible();
    await screen.rerender(<Tile driverCount={0} ask={null} />);
    expect(tileText(screen)).toBe("Coordinator");
    expect(screen.container.querySelector("button")).toBeNull();
  });

  it("keeps the open fold during refresh and shows the next reported count", async () => {
    await using screen = await render(<Tile feed={{ kind: "loading" }} expanded />);
    expect(tileText(screen)).toBe("Coordinator2 drivers");
    await expect
      .element(screen.getByRole("button", { name: "2 drivers" }))
      .toHaveAttribute("aria-expanded", "true");
    await screen.rerender(<Tile driverCount={3} expanded />);
    expect(tileText(screen)).toBe("Coordinator3 drivers");
    await expect.element(screen.getByRole("img", { name: "Has a question" })).toBeVisible();
  });

  it.each([
    { connection: failed, time: "12:03 PM" },
    { connection: { phase: "error", error: "refused" }, time: "12:03 PM" },
    { connection: { phase: "offline", error: null }, time: "12:03 PM" },
  ] as const)(
    "shows only the offline detail at $time ($connection.phase)",
    async ({ connection, time }) => {
      await using screen = await render(<Tile feed={lost} connection={connection} />);
      expect(tileText(screen)).toBe(`Coordinator2 driversOffline since ${time}`);
      await expect.element(tileLink(screen)).toHaveAccessibleDescription(`Offline since ${time}`);
    },
  );

  it("shows the offline detail before the first snapshot supplies a time", async () => {
    await using screen = await render(
      <Tile
        feed={{ kind: "loading" }}
        connection={{ phase: "offline", error: null }}
        driverCount={0}
      />,
    );

    expect(tileText(screen)).toBe("CoordinatorOffline");
    await expect.element(tileLink(screen)).toHaveAccessibleDescription("Offline");
  });

  it.each([retrying, { ...failed!, awaitingApproval: true }])(
    "keeps the last question during reconnection or approval",
    async (connection) => {
      await using screen = await render(<Tile feed={lost} connection={connection} />);
      expect(tileText(screen)).toBe("Coordinator2 drivers");
      await expect.element(tileLink(screen)).toHaveAccessibleDescription("Has a question");
      await screen.rerender(<Tile ask={{ ...question, more: 1 }} />);
      await expect.element(tileLink(screen)).toHaveAccessibleDescription("2 questions");
    },
  );

  it.each([
    { kind: "failed", detail: "Store failed", retry: () => {} },
    { kind: "unavailable", reason: "no-permission" },
  ] as const)("leaves the row pressable without a count when the feed is $kind", async (feed) => {
    await using screen = await render(<Tile feed={feed} />);
    expect(tileText(screen)).toBe("Coordinator");
    expect(screen.container.querySelector("button")).toBeNull();
    await userEvent.click(tileLink(screen));
    await expect.poll(() => path(screen)).toBe(`/coordinator/${ENV}`);
  });

  it.each([
    { environmentId: null, feed: { kind: "loading" } },
    { feed: { kind: "live", snapshot: snapshot(null), receivedAt: new Date(NOW) } },
    { feed: { kind: "lost", snapshot: snapshot(null), receivedAt: new Date(NOW) } },
    { feed: { kind: "unavailable", reason: "not-configured" } },
    { feed: { kind: "unavailable", reason: "not-supported" } },
  ] as const)(
    "draws no row or driver count when there is no coordinator ($feed.kind)",
    async (props) => {
      await using screen = await render(<Tile {...props} />);
      expect(screen.container.querySelector("[data-coordinator-pinned]")).toBeNull();
      expect(screen.container.querySelector("button")).toBeNull();
    },
  );

  it("keeps the long name and fold accessible at narrow widths", async () => {
    const name = "Coordinator for all the infrastructure and web applications";
    await using screen = await render(<Tile narrow name={name} ask={null} />);
    await expect.element(screen.getByRole("link", { name })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "2 drivers" })).toBeVisible();
  });

  it("tabs to the tile and then the fold button, each with a visible ring", async () => {
    await using screen = await render(<Tile />);
    const button = screen.getByRole("button", { name: "2 drivers" }).element();
    const ring = (element: Element) => getComputedStyle(element).boxShadow;
    const resting = [ring(tileLink(screen)), ring(button)];

    await userEvent.tab();
    expect(document.activeElement).toBe(tileLink(screen));
    await expect.poll(() => ring(tileLink(screen))).not.toBe(resting[0]);

    await userEvent.tab();
    expect(document.activeElement).toBe(button);
    await expect.poll(() => ring(button)).not.toBe(resting[1]);
  });
});

function driver(index: number, overrides: Partial<DriverRowItem> = {}): DriverRowItem {
  return {
    thread: shell(`driver-${index}`, `Driver ${index}`),
    pill: null,
    fact: null,
    spend: null,
    ...overrides,
  };
}

const drivers = (count: number) => Array.from({ length: count }, (_, index) => driver(index));

function Fold(props: Partial<DriverFoldListProps>) {
  return (
    <div style={{ width: props.compact ? 248 : 288 }}>
      <DriverFoldList
        id="drivers"
        open
        drivers={drivers(2)}
        nowMs={NOW}
        compact={false}
        {...props}
      />
    </div>
  );
}

const rowTexts = (screen: Screen) =>
  [...screen.container.querySelectorAll("li a")].map((row) => row.textContent);

describe("DriverFoldList", () => {
  it("lists all drivers without a live mark when no outcome is known", async () => {
    await using screen = await render(<Fold drivers={drivers(10)} />);
    expect(rowTexts(screen)).toEqual(Array.from({ length: 10 }, (_, index) => `Driver ${index}`));
    expect(screen.container.querySelectorAll("[data-live-pill]")).toHaveLength(0);
  });

  it("holds its order while open and takes the new one when reopened", async () => {
    const [first, second] = drivers(2) as [DriverRowItem, DriverRowItem];
    await using screen = await render(<Fold drivers={[first, second]} />);

    await screen.rerender(<Fold drivers={[driver(2), second, first]} />);
    expect(rowTexts(screen)).toEqual(["Driver 0", "Driver 1", "Driver 2"]);

    await screen.rerender(<Fold open={false} drivers={[driver(2), second, first]} />);
    expect(rowTexts(screen)).toEqual([]);
    expect(screen.container.querySelector("#drivers")).not.toBeNull();

    await screen.rerender(<Fold drivers={[driver(2), second, first]} />);
    expect(rowTexts(screen)).toEqual(["Driver 2", "Driver 1", "Driver 0"]);
  });

  it("draws nothing for no drivers", async () => {
    await using screen = await render(<Fold drivers={[]} />);

    expect(screen.container.querySelector("ul")).toBeNull();
  });

  it.each([
    { fact: { kind: "idle", sinceMs: NOW - 38 * 60_000 }, words: "Draft · idle 38m" },
    { fact: { kind: "parts", merged: 2, total: 5 }, words: "2 of 5 branches merged" },
    { fact: { kind: "parts", merged: 0, total: 1 }, words: "0 of 1 branch merged" },
    { fact: { kind: "step", text: "Renumbering migrations" }, words: "Renumbering migrations" },
    {
      fact: {
        kind: "blocker",
        waitingOn: { kind: "usage-limit", label: "Plan limit until 3pm", since: before(5) },
      },
      words: "Plan limit until 3pm",
    },
  ] as const)("words the fact as $words", async ({ fact, words }) => {
    await using screen = await render(<Fold drivers={[driver(0, { fact })]} />);

    expect(rowTexts(screen)).toEqual([`Driver 0${words}`]);
  });

  it.each([
    { estimated: false, words: "$8.40" },
    { estimated: true, words: "~$8.40" },
  ])("reads spend as $words and drops it at 248 px", async ({ estimated, words }) => {
    const items = [driver(0, { spend: { usd: 8.4, estimated } })];
    await using screen = await render(<Fold drivers={items} />);
    expect(rowTexts(screen)).toEqual([`Driver 0${words}`]);

    await screen.rerender(<Fold drivers={items} compact />);
    expect(rowTexts(screen)).toEqual(["Driver 0"]);
  });

  it("drops the title's status prefix", async () => {
    const items = [
      driver(0, {
        thread: shell("driver-0", "(wip) Driver: Round 3 — Sync upstream · 2026-12-27"),
        pill: gate,
      }),
    ];
    await using screen = await render(<Fold drivers={items} />);
    expect(rowTexts(screen)).toEqual(["Sync upstreamGate"]);
  });

  it("shows the name and the cut-off fact in full when the row is focused", async () => {
    const label = "Waiting for the release train to clear the shared staging database";
    const fact = {
      kind: "blocker",
      waitingOn: { kind: "usage-limit", label, since: before(5) },
    } as const;
    await using screen = await render(<Fold drivers={[driver(0, { fact })]} />);

    await userEvent.tab();

    await expect
      .poll(() => document.querySelector('[data-slot="tooltip-popup"]')?.textContent)
      .toBe(`Driver 0${label}`);
    expect(rowTexts(screen)).toEqual([`Driver 0${label}`]);
  });

  it("opens the driver's thread on click", async () => {
    await using screen = await render(<Fold />);

    await userEvent.click(screen.getByRole("link", { name: "Driver 1" }));

    await expect.poll(() => path(screen)).toBe(`/${ENV}/driver-1`);
  });
});

describe("LivePillBadge", () => {
  it.each([
    { pill: gate, compact: false, words: "Gate" },
    { pill: ci, compact: false, words: "CI · 14m" },
    { pill: ci, compact: true, words: "CI" },
    { pill: { ...ci, startedAtMs: null }, compact: false, words: "CI" },
  ])("reads $words", async ({ pill, compact, words }) => {
    await using screen = await render(<LivePillBadge pill={pill} nowMs={NOW} compact={compact} />);

    expect(screen.container.textContent).toBe(words);
  });
});
