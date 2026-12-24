import "~/index.css";

import { EnvironmentId, ThreadId, type CoordinatorSnapshot } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import type { LivePill } from "@t3tools/client-runtime/state/sidebar-profiles/live-facts";
import { useRef, useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { useRightPanelStore } from "~/rightPanelStore";

import { render, type Screen } from "../../../../test/render";
import { makeThreadFixture } from "../../../test-fixtures";
import { ChatCanvasContext } from "../../chat/ChatCanvasContext";
import { resolveChatCanvasLayout } from "../../chat/chatCanvasLayout";
import { ThreadDetailsCard } from "../../chat/ThreadDetailsCard";
import { PopoverCreateHandle } from "../../ui/popover";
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

const coordinatorThread = shell("thread-coordinator", "Coordinator", null);

const question: ThreadAsk = {
  kind: "question",
  text: "Merge the 1.5.0 release?",
  more: 0,
  askedAt: before(25),
};

function arrangement(
  overrides: {
    ask?: ThreadAsk | null;
    drivers?: number;
    waiting?: ReadonlyArray<EnvironmentThreadShell>;
    coordinator?: null;
  } = {},
): CoordinatorTileProps["arrangement"] {
  return {
    coordinator:
      overrides.coordinator === null
        ? null
        : {
            thread: coordinatorThread,
            ask: overrides.ask === undefined ? question : overrides.ask,
          },
    drivers: Array.from({ length: overrides.drivers ?? 2 }, (_, index) =>
      shell(`driver-${index}`, `Driver ${index}`),
    ),
    waiting: (overrides.waiting ?? []).map((thread) => ({ thread, ask: question })),
  };
}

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

interface TileOptions extends Partial<CoordinatorTileProps> {
  readonly onSettings?: () => void;
}

function Tile({ onSettings, ...props }: TileOptions) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div style={{ width: props.compact ? 248 : 288 }}>
      <CoordinatorTile
        login="devbox · biruk"
        environmentId={ENV}
        name={null}
        feed={live}
        connection={connected}
        arrangement={arrangement()}
        pill={null}
        nowMs={NOW}
        compact={false}
        expanded={expanded}
        driverListId="drivers"
        onToggleDrivers={() => setExpanded((value) => !value)}
        onOpenWorkspaceSettings={onSettings ?? (() => {})}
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
const spinner = (screen: Screen) => screen.container.querySelector('[class*="animate-spin"]');
const tileLink = (screen: Screen) =>
  screen.container.querySelector<HTMLElement>('[data-sidebar-row="coordinator"]')!;
const height = (screen: Screen) =>
  screen.container.querySelector("[data-coordinator-pinned]")!.getBoundingClientRect().height;

describe("CoordinatorTile", () => {
  it("draws the live tile and opens the coordinator's chat on click", async () => {
    await using screen = await render(<Tile />);

    expect(tileText(screen)).toContain("devbox · biruk");
    expect(tileText(screen)).toContain("Coordinator");
    expect(tileText(screen)).toContain("Merge the 1.5.0 release?");
    expect(tileText(screen)).toContain("25m");
    expect(tileText(screen)).toContain("2m");
    expect(height(screen)).toBe(78);
    expect(path(screen)).toBe("/");

    await userEvent.click(tileLink(screen));

    await expect.poll(() => path(screen)).toBe(`/coordinator/${ENV}`);
  });

  it("is 60 px without a third line, and takes the profile's name and pill", async () => {
    await using screen = await render(
      <Tile name="Jarvis" arrangement={arrangement({ ask: null })} pill={ci} />,
    );

    expect(height(screen)).toBe(60);
    expect(tileText(screen)).toContain("Jarvis");
    expect(pillText(screen)).toBe("CI · 14m");
  });

  it.each([
    ["approval", "Waiting for approval"],
    ["failed", "Run failed"],
  ] as const)("words a %s ask that has no text, and counts the rest", async (kind, words) => {
    await using screen = await render(
      <Tile arrangement={arrangement({ ask: { kind, text: null, more: 2, askedAt: null } })} />,
    );

    expect(tileText(screen)).toContain(`${words}+2 more`);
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

  it.each([
    { waiting: [shell("asking", "Asking")], compact: false, label: "2 more drivers" },
    { waiting: [shell("asking", "Asking")], compact: true, label: "2 drivers" },
    { waiting: [shell("other", "Other", null)], compact: false, label: "2 drivers" },
  ])("labels the fold $label", async ({ waiting, compact, label }) => {
    await using screen = await render(
      <Tile arrangement={arrangement({ waiting })} compact={compact} />,
    );

    await expect.element(screen.getByRole("button", { name: label, exact: true })).toBeVisible();
  });

  it("names one driver in the singular and offers no control for none", async () => {
    await using screen = await render(<Tile arrangement={arrangement({ drivers: 1 })} />);
    await expect.element(screen.getByRole("button", { name: "1 driver" })).toBeVisible();

    await screen.rerender(<Tile arrangement={arrangement({ drivers: 0 })} />);
    expect(screen.container.querySelector("button")).toBeNull();
  });

  it.each(["connecting", "connected"] as const)(
    "shows only the name while the first report loads (%s), then the report",
    async (phase) => {
      await using screen = await render(
        <Tile feed={{ kind: "loading" }} connection={{ phase, error: null }} pill={gate} />,
      );

      expect(tileText(screen)).toBe("devbox · birukCoordinator");
      expect(screen.container.querySelector("button")).toBeNull();

      await screen.rerender(<Tile pill={gate} />);
      expect(tileText(screen)).toContain("Merge the 1.5.0 release?");
      expect(pillText(screen)).toBe("Gate");
      await expect.element(screen.getByRole("button", { name: "2 drivers" })).toBeVisible();
    },
  );

  it("keeps the last question as of the loss, without a pill, and recovers", async () => {
    await using screen = await render(<Tile feed={lost} connection={retrying} pill={ci} />);

    expect(tileText(screen)).toContain("Merge the 1.5.0 release?");
    expect(tileText(screen)).toMatch(/as of 12:03/);
    expect(tileText(screen)).not.toContain("Offline");
    expect(pillText(screen)).toBeUndefined();
    expect(spinner(screen)).toBeNull();
    await expect.element(screen.getByRole("button", { name: "2 drivers" })).toBeVisible();

    await screen.rerender(
      <Tile
        pill={ci}
        arrangement={arrangement({ ask: { ...question, text: "Ship the hotfix now?" } })}
      />,
    );
    expect(tileText(screen)).not.toContain("as of");
    expect(tileText(screen)).toContain("Ship the hotfix now?");
    expect(tileText(screen)).not.toContain("Merge the 1.5.0 release?");
    expect(pillText(screen)).toBe("CI · 14m");
    expect(spinner(screen)).not.toBeNull();

    await screen.rerender(<Tile feed={lost} connection={retrying} pill={ci} />);
    await userEvent.click(tileLink(screen));
    await expect.poll(() => path(screen)).toBe(`/coordinator/${ENV}`);
  });

  it("dates a loss with no recorded start from the last report", async () => {
    const receivedAt = new Date(2026, 11, 14, 11, 0);
    await using screen = await render(
      <Tile feed={{ kind: "lost", snapshot: snapshot(COORDINATOR), receivedAt }} />,
    );

    expect(tileText(screen)).toContain("as of 11:00");
  });

  it("is not Offline while the connection awaits approval", async () => {
    await using screen = await render(
      <Tile feed={lost} connection={{ ...failed!, awaitingApproval: true }} />,
    );

    expect(tileText(screen)).not.toContain("Offline");
  });

  it.each([
    failed,
    { phase: "error", error: "refused" },
    { phase: "offline", error: null },
  ] as const)("says Offline and how long when the connection is $phase", async (connection) => {
    await using screen = await render(<Tile feed={lost} connection={connection} />);

    expect(tileText(screen)).toContain("Offline · 47m");
    expect(tileText(screen)).toContain("Merge the 1.5.0 release?");
  });

  it("says Offline on the third line when there is no question", async () => {
    await using screen = await render(
      <Tile feed={lost} connection={failed} arrangement={arrangement({ ask: null })} />,
    );

    expect(tileText(screen)).toContain("Offline · 47m");
    expect(height(screen)).toBe(78);
  });

  it.each([
    { feed: { kind: "loading" }, connection: failed },
    { feed: { kind: "loading" }, connection: { phase: "available", error: null } },
    { feed: { kind: "loading" }, connection: null },
    { feed: { kind: "failed", detail: "boom", retry: () => {} }, connection: connected },
    { feed: { kind: "unavailable", reason: "no-permission" }, connection: connected },
  ] as const)("waits for a first report that never came ($feed.kind)", async (props) => {
    await using screen = await render(<Tile {...props} pill={gate} />);

    expect(tileText(screen)).toBe("devbox · birukCoordinatorWaiting for first report");
  });

  it.each([
    { environmentId: null, feed: { kind: "loading" } },
    { feed: { kind: "live", snapshot: snapshot(null), receivedAt: new Date(NOW) } },
    { feed: { kind: "lost", snapshot: snapshot(null), receivedAt: new Date(NOW) } },
    { feed: { kind: "unavailable", reason: "not-configured" } },
    { feed: { kind: "unavailable", reason: "not-supported" } },
  ] as const)("says the login has no coordinator and offers settings", async (props) => {
    let opened = 0;
    await using screen = await render(
      <Tile
        {...props}
        arrangement={arrangement({ coordinator: null })}
        onSettings={() => opened++}
      />,
    );

    expect(tileText(screen)).toContain("No coordinator");
    expect(screen.container.querySelector("a")).toBeNull();
    expect(screen.container.querySelectorAll("button")).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Open workspace settings" }));
    expect(opened).toBe(1);
  });

  it.each([null, "Jarvis"])(
    "keeps the name (%s), login and question age at 248 px and drops pill minutes",
    async (name) => {
      await using screen = await render(<Tile compact name={name} pill={ci} />);

      expect(pillText(screen)).toBe("CI");
      for (const words of ["devbox · biruk", name ?? "Coordinator", "25m"]) {
        expect(tileText(screen)).toContain(words);
      }
    },
  );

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
        environmentId={ENV}
        coordinatorThreadId={COORDINATOR}
        nowMs={NOW}
        compact={false}
        stale={false}
        {...props}
      />
    </div>
  );
}

const rowTexts = (screen: Screen) =>
  [...screen.container.querySelectorAll("li a")].map((row) => row.textContent);

const coordinatorRef = scopeThreadRef(ENV, COORDINATOR);

/** The coordinator chat's details card, where its Lineage is listed. */
function LineageCard({ inline }: { inline: boolean }) {
  const anchor = useRef<HTMLDivElement>(null);
  const [handle] = useState(() => PopoverCreateHandle());
  const container = { width: 1200, height: 800 };
  const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;
  return (
    <ChatCanvasContext
      value={{
        container,
        lane: { padding: 48, minChatWidth: 640 },
        layout: resolveChatCanvasLayout({ container, preview: null }),
        previewKey: null,
        measureDetailsCard: () => {},
        detailsCardTopInset: 0,
        preferredDetailsCard: placement,
        detailsCardPlacement: inline ? placement : null,
      }}
    >
      <div ref={anchor} />
      <ThreadDetailsCard threadRef={coordinatorRef} anchor={anchor} handle={handle} contentKey="">
        {() => <p>Lineage</p>}
      </ThreadDetailsCard>
    </ChatCanvasContext>
  );
}

describe("DriverFoldList", () => {
  it.each([
    { count: 5, rows: 5, more: null },
    { count: 6, rows: 5, more: "+1 more" },
    { count: 10, rows: 5, more: "+5 more" },
  ])("shows $rows of $count drivers", async ({ count, rows, more }) => {
    await using screen = await render(<Fold drivers={drivers(count)} />);

    const expected = Array.from({ length: rows }, (_, index) => `Driver ${index}`);
    expect(rowTexts(screen)).toEqual(more === null ? expected : [...expected, more]);
  });

  it.each([
    { card: "a popover", inline: false },
    { card: "an inline panel", inline: true },
  ])(
    "shows the coordinator's Lineage from the row naming the rest, with the card as $card",
    async ({ inline }) => {
      useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
      useRightPanelStore.getState().setThreadPanelOpen(coordinatorRef, "inline", false);
      await using screen = await render(
        <>
          <Fold drivers={drivers(10)} />
          <LineageCard inline={inline} />
        </>,
      );
      await expect.element(page.getByText("Lineage")).not.toBeInTheDocument();

      await userEvent.click(screen.getByRole("link", { name: "+5 more" }));

      await expect.poll(() => path(screen)).toBe(`/coordinator/${ENV}`);
      await expect.element(page.getByText("Lineage")).toBeVisible();
    },
  );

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
    { fact: { kind: "parts", merged: 2, total: 5 }, words: "2 of 5 parts merged" },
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
    const items = [driver(0, { spend: { usd: 8.4, estimated }, pill: ci })];
    await using screen = await render(<Fold drivers={items} />);
    expect(rowTexts(screen)).toEqual([`Driver 0CI · 14m${words}`]);

    await screen.rerender(<Fold drivers={items} compact />);
    expect(rowTexts(screen)).toEqual(["Driver 0CI"]);
  });

  it("drops the title's status prefix, and its pill once contact is lost", async () => {
    const items = [driver(0, { thread: shell("driver-0", "(wip) Sync upstream"), pill: gate })];
    await using screen = await render(<Fold drivers={items} />);
    expect(rowTexts(screen)).toEqual(["Sync upstreamGate"]);

    await screen.rerender(<Fold drivers={items} stale />);
    expect(rowTexts(screen)).toEqual(["Sync upstream"]);
  });

  it("shows a cut-off fact in full when the row is focused", async () => {
    const label = "Waiting for the release train to clear the shared staging database";
    const fact = {
      kind: "blocker",
      waitingOn: { kind: "usage-limit", label, since: before(5) },
    } as const;
    await using screen = await render(<Fold drivers={[driver(0, { fact })]} />);

    await userEvent.tab();

    await expect
      .poll(() => document.querySelector('[data-slot="tooltip-popup"]')?.textContent)
      .toBe(label);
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
