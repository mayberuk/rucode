import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefSnapshot } from "@t3tools/contracts/chief";
import type { CoordinatorSnapshot } from "@t3tools/contracts/coordinator";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import type { ReactNode } from "react";
import { openCommandPalette } from "../../commandPaletteBus";
import type { MapCardProps } from "./mapCard";
import { READY_HASH } from "../needsYou/readyHash";
import { act } from "../../../test/render";
import {
  addSecondEnvironment,
  answerRpc,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
  updateThreadShell,
} from "../../../test/fakeEnvironment";

await installFakeDriver();
const { openApp } = await import("../../../test/openApp");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");
const { chatCard } = await import("./ChatMapCard");
const { coordinatorCard } = await import("./CoordinatorMapCard");
const { liveMapView } = await import("./liveMapAtoms");
const { recordsAtom } = await import("./liveMapState");

const LAPTOP = EnvironmentId.make("environment-laptop");

const NO_CHIEF: ChiefSnapshot = {
  cards: [],
  chiefThreadId: null,
  profile: null,
  comingUp: [],
  done: [],
  finished: [],
  handedOn: [],
  memories: [],
};

const working = (name: string) => ({
  status: "running" as const,
  activeRunId: RunId.make(`${name}-run-0`),
});

const chats = (prefix: string) =>
  Array.from({ length: 60 }, (_, index) => threadWithHistory(`${prefix}:${index}`, 1));

/** Chats that are not done, so each keeps its card. */
const openChats = (prefix: string) =>
  chats(prefix).map((thread) => ({ ...thread, shell: { status: "failed" as const } }));

function install(fixtures: ReturnType<typeof chats>) {
  const stack = new DisposableStack();
  stack.use(installFakeEnvironment(fixtures, { capabilities: { threadFollowers: true } }));
  stack.use(
    answerRpc(WS_METHODS.chiefSubscribe, () =>
      Stream.concat(Stream.succeed(NO_CHIEF), Stream.never),
    ),
  );
  return stack;
}

const card = (environmentId: EnvironmentId, id: string) =>
  document.querySelector<HTMLElement>(`[data-map-node="chat:${environmentId}:${id}"]`)!;

const cardsOf = (environmentId: EnvironmentId) => [
  ...document.querySelectorAll<HTMLElement>(`[data-map-node^="chat:${environmentId}:"]`),
];

/** The elements the map changed, leaving out running timers. */
function watchMap() {
  const records: MutationRecord[] = [];
  const observer = new MutationObserver((batch) => records.push(...batch));
  observer.observe(document.querySelector('[data-page="map"]')!, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
  return {
    changed: () => {
      records.push(...observer.takeRecords());
      return records
        .map(({ target }) => (target instanceof Element ? target : target.parentElement!))
        .filter((element) => element.closest("[data-map-time]") === null);
    },
    [Symbol.dispose]: () => observer.disconnect(),
  };
}

const COORDINATOR = ThreadId.make("coordinator");
const NOW = Date.parse("2026-12-20T09:00:00.000Z");
const agoMs = (ms: number) => new Date(NOW - ms).toISOString();
const MINUTE = 60_000;

/** A feed with one driver last heard at `heardAt`, and one report from a machine not connected here. */
function driverFeed(heardAt: string): CoordinatorSnapshot {
  const fact = <Value,>(value: Value) => ({
    value,
    source: "rucode-events" as const,
    observedAt: agoMs(0),
    budgetSeconds: null,
  });
  return {
    generatedAt: agoMs(0),
    coordinatorThreadId: COORDINATOR,
    profile: null,
    sources: [],
    threads: [
      {
        threadId: ThreadId.make("driver"),
        projectId: ProjectId.make("rucode"),
        title: "driver",
        link: {
          threadId: ThreadId.make("driver"),
          overseerThreadId: COORDINATOR,
          reason: "dispatch-driver",
          createdAt: agoMs(0),
          createdBy: "auto",
          releasedAt: null,
        },
        provider: fact({ providerKind: "codex", model: null }),
        helpers: fact({ claude: 0, codex: 0 }),
        status: fact(null),
        stage: fact(null),
        health: "ok",
        group: "on-track",
        waitingOn: fact(null),
        nextExpected: fact(null),
        spend: fact(null),
        run: fact(null),
        progress: fact([]),
        pullRequests: fact([]),
        stageClaim: null,
        hold: null,
        lastHeardAt: heardAt,
      },
    ],
    remoteThreads: [
      {
        environmentId: EnvironmentId.make("environment-attic"),
        environmentLabel: "Attic",
        threadId: ThreadId.make("alarm"),
        title: "Alarm setup",
        stage: null,
        waitingOn: null,
        question: "Which alarm?",
        pullRequests: [],
        spendUsd: null,
        reportedAt: agoMs(0),
      },
    ],
    calls: {
      open: [],
      reviewedToday: [],
      implementationToday: [],
      counts: { waitsForYou: 0, toReview: 0 },
    },
    rules: [],
    cacheWindow: { ...fact(null), source: "host" },
    nextBatchAt: null,
    pendingBatch: 0,
    watches: [],
    grant: [],
    standingOrders: [],
    host: { ...fact(null), source: "host" },
    spend: { ...fact(null), source: "coordinator" },
    modelMix: { ...fact(null), source: "coordinator" },
    flags: { open: 0, latest: [] },
    lastWake: null,
    delegate: { ...fact(null), source: "coordinator" },
  };
}

describe("the live map", () => {
  it("says No signal for a working driver unheard for 35 minutes, until it is heard again", async () => {
    // setSystemTime alone fakes only the date, so the app's own timer still fires.
    using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
    vi.setSystemTime(NOW);
    let current = driverFeed(agoMs(5 * MINUTE));
    const subscribers = new Set<Queue.Queue<CoordinatorSnapshot>>();
    const report = (heardAt: string) => {
      current = driverFeed(heardAt);
      for (const queue of subscribers) Queue.offerUnsafe(queue, current);
    };
    const driver = threadWithHistory("driver", 1);
    using _environment = install([
      threadWithHistory("coordinator", 1),
      {
        ...driver,
        shell: {
          ...working("driver"),
          overseenByThreadId: COORDINATOR,
          updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
        },
      },
    ]);
    using _feed = answerRpc(WS_METHODS.coordinatorSubscribe, () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<CoordinatorSnapshot>();
          subscribers.add(queue);
          yield* Queue.offer(queue, current);
          return Stream.fromQueue(queue);
        }),
      ),
    );
    using rendered = vi.spyOn(chatCard as { Card: (props: MapCardProps) => ReactNode }, "Card");
    using headed = vi.spyOn(
      coordinatorCard as { Card: (props: MapCardProps) => ReactNode },
      "Card",
    );
    await using _app = await openApp("/map");
    const header = () =>
      document.querySelector(`[data-map-node="coordinator:${ENVIRONMENT_ID}"] a`)?.textContent ??
      "";
    const text = () => card(ENVIRONMENT_ID, "driver")?.textContent ?? "";
    const key = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("driver")));
    const heard = (at: string) =>
      vi.waitFor(() =>
        expect(appAtomRegistry.get(recordsAtom).records.get(key)?.lastHeardAt).toBe(at),
      );

    await vi.waitFor(() => expect(text()).toContain("Working"));
    await vi.waitFor(() => expect(header()).toContain("Waiting"));
    await heard(current.threads[0]!.lastHeardAt!);
    expect(text()).not.toContain("No signal");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-map-node^='report:']")?.textContent).toContain(
        "Asked coordinator",
      ),
    );

    // Two seconds short of the limit: the app's own timer turns the card, with no event.
    const nearly = agoMs(35 * MINUTE - 2000);
    report(nearly);
    await heard(nearly);
    expect(text()).toContain("Working");
    rendered.mockClear();
    headed.mockClear();
    vi.setSystemTime(NOW + 2000);
    await vi.waitFor(() => expect(text()).toContain("No signal 35m"), { timeout: 6000 });
    expect(headed).not.toHaveBeenCalled();
    expect([...new Set(rendered.mock.calls.map(([props]) => props.id))]).toEqual([
      `chat:${ENVIRONMENT_ID}:driver`,
    ]);

    report(agoMs(0));
    await vi.waitFor(() => expect(text()).toContain("Working"));
    expect(text()).not.toContain("No signal");

    report(agoMs(36 * MINUTE));
    await vi.waitFor(() => expect(text()).toContain("No signal 36m"));
    // The chat's own last change is a sign of life too.
    updateThreadShell("driver", { updatedAt: DateTime.makeUnsafe(agoMs(0)) });
    await vi.waitFor(() => expect(text()).not.toContain("No signal"));
    expect(text()).toContain("Working");

    const done = { status: "completed" as const, activeRunId: null };
    for (const queue of subscribers) Queue.offerUnsafe(queue, { ...current, remoteThreads: [] });
    await vi.waitFor(() => expect(document.querySelector("[data-map-node^='report:']")).toBeNull());

    // The coordinator's own Working wins, and its driver ending does not redraw it.
    updateThreadShell("coordinator", working("coordinator"));
    await vi.waitFor(() => expect(header()).toContain("Working"));
    expect(header()).not.toContain("Waiting");
    headed.mockClear();
    updateThreadShell("driver", done);
    await vi.waitFor(() => expect(text()).not.toContain("Working"));
    expect(headed).not.toHaveBeenCalled();

    updateThreadShell("driver", working("driver"));
    updateThreadShell("coordinator", done);
    await vi.waitFor(() => expect(header()).toContain("Waiting"));
    updateThreadShell("driver", done);
    await vi.waitFor(() => expect(header()).not.toContain("Waiting"));
    expect(header()).toContain("Thread coordinator");

    // The subscription outlives this test, so leave the next one a server with no coordinator.
    for (const queue of subscribers) {
      const empty = { ...current, coordinatorThreadId: null, threads: [], remoteThreads: [] };
      Queue.offerUnsafe(queue, empty);
    }
    await vi.waitFor(() => expect(appAtomRegistry.get(recordsAtom).records.size).toBe(0));
  });

  it("draws only the changed chat's card, and marks a dropped server's chats offline", async () => {
    using rendered = vi.spyOn(chatCard as { Card: (props: MapCardProps) => ReactNode }, "Card");
    const drawn = () => [...new Set(rendered.mock.calls.map(([props]) => props.id))];
    using _environment = install(openChats("near"));
    await using app = await openApp("/map");
    await using laptop = await addSecondEnvironment(
      openChats("far").map((thread, index) =>
        index === 0 ? { ...thread, shell: working("far:0") } : thread,
      ),
      { environmentId: LAPTOP, label: "Laptop" },
    );

    await app.getByRole("button", { name: /\d+ more$/ }).click();
    await vi.waitFor(() => {
      expect(cardsOf(ENVIRONMENT_ID)).toHaveLength(60);
      expect(cardsOf(LAPTOP)).toHaveLength(60);
      expect(card(LAPTOP, "far:0").textContent).toContain("Working");
    });

    // The lists of ids and lines the canvas draws from, which neither change below may touch.
    const reshaped = vi.fn();
    onTestFinished(appAtomRegistry.subscribe(liveMapView.filled, reshaped));
    onTestFinished(appAtomRegistry.subscribe(liveMapView.links, reshaped));
    onTestFinished(appAtomRegistry.subscribe(liveMapView.shown("talk"), reshaped));

    {
      using map = watchMap();
      rendered.mockClear();
      updateThreadShell("near:7", working("near:7"));
      await vi.waitFor(() =>
        expect(card(ENVIRONMENT_ID, "near:7").textContent).toContain("Working"),
      );
      expect(drawn()).toEqual([`chat:${ENVIRONMENT_ID}:near:7`]);
      const target = card(ENVIRONMENT_ID, "near:7");
      expect(map.changed().filter((element) => !target.contains(element))).toEqual([]);
      expect(reshaped).not.toHaveBeenCalled();
    }

    {
      using map = watchMap();
      rendered.mockClear();
      updateThreadShell("near:9", {
        pendingRuntimeRequest: {
          id: "request-1",
          kind: "command",
          createdAt: DateTime.makeUnsafe("2026-12-20T09:00:00.000Z"),
        } as never,
      });
      const count = document.querySelector("[data-map-count]")!;
      await vi.waitFor(() => expect(count.textContent).toBe("1"));
      await vi.waitFor(() =>
        expect(card(ENVIRONMENT_ID, "near:9").textContent).toContain("Approval"),
      );
      expect(drawn()).toEqual([`chat:${ENVIRONMENT_ID}:near:9`]);
      const target = card(ENVIRONMENT_ID, "near:9");
      expect(
        map.changed().filter((element) => !target.contains(element) && !count.contains(element)),
      ).toEqual([]);
      expect(reshaped).not.toHaveBeenCalled();
    }

    laptop.drop();
    await vi.waitFor(() => {
      for (const element of cardsOf(LAPTOP)) {
        expect(element.textContent).toContain("Offline");
        expect(element.textContent).not.toContain("Working");
      }
    });
    expect(cardsOf(LAPTOP)).toHaveLength(60);
    expect(document.querySelector("[data-map-count]")!.textContent).toBe("1+");
  });

  it("counts the same chats and helpers on Chief, on the machines and on the map", async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(1600, 900);
    appAtomRegistry.reset();
    const chief = ThreadId.make("thread-chief");
    const byChief = { launchedFrom: { environmentId: ENVIRONMENT_ID, threadId: chief } };
    const open = (id: string, shell: object = {}) => ({
      ...threadWithHistory(id, 1),
      shell: { ...working(id), ...shell },
    });
    const helper = (id: string, owner: string) => ({
      ...threadWithHistory(id, 0),
      providerSubagentOf: ThreadId.make(owner),
      shell: { status: "running" as const, activityRunStatus: "running" as const },
    });
    using _environment = installFakeEnvironment(
      [
        threadWithHistory(chief, 0),
        open("near:1", byChief),
        open("near:2"),
        threadWithHistory("near:done", 1),
        helper("near:helper", "near:2"),
      ],
      { capabilities: { threadFollowers: true }, settings: { chiefThreadId: chief } },
    );
    using _chief = answerRpc(WS_METHODS.chiefSubscribe, () =>
      Stream.concat(
        Stream.succeed({
          ...NO_CHIEF,
          chiefThreadId: chief,
          profile: {
            on: true,
            createdAt: "2026-12-20T09:00:00.000Z",
            maySettings: true,
            notify: "questions",
          },
        } satisfies ChiefSnapshot),
        Stream.never,
      ),
    );
    await using app = await openApp("/map");
    await using laptop = await addSecondEnvironment(
      [open("far:1", byChief), helper("far:helper:1", "far:1"), helper("far:helper:2", "far:1")],
      { environmentId: LAPTOP, label: "Laptop" },
    );

    const machines = app.getByRole("group", { name: "Machines" });
    const far = machines.getByRole("button", { name: /Laptop/ });
    const near = machines.getByRole("button", { name: /Render scenarios/ });
    await vi.waitFor(() => {
      expect(far.element().textContent).toMatch(/1 chat2 helpers$/);
      expect(near.element().textContent).toMatch(/2 chats1 helper$/);
    });
    expect(cardsOf(LAPTOP)).toHaveLength(1);
    expect(cardsOf(ENVIRONMENT_ID)).toHaveLength(2);
    const chiefCard = () => document.querySelector('[data-map-node="chief:node"]')!;
    expect(chiefCard().textContent).toContain("Follows 2");

    // A phone keeps what is on the pressed machine, and Chief counts what is left.
    await page.viewport(390, 844);
    await far.click();
    await vi.waitFor(() => expect(cardsOf(ENVIRONMENT_ID)).toHaveLength(0));
    expect(cardsOf(LAPTOP)).toHaveLength(1);
    expect(chiefCard().textContent).toContain("Follows 1");
    await far.click();

    laptop.drop();
    await vi.waitFor(() => expect(far.element().textContent).toContain("Offline"));
    expect(far.element().textContent).not.toContain("helper");
  });

  it("says why a finished chat is marked as waiting", async () => {
    using _environment = install(chats("near"));
    await using _app = await openApp("/map");
    const at = DateTime.makeUnsafe("2026-04-18T12:00:00.000Z");
    updateThreadShell("near:3", { latestRunCompletedAt: at, possibleQuestionAt: at });
    await vi.waitFor(() =>
      expect(card(ENVIRONMENT_ID, "near:3").textContent).toContain("May have a question"),
    );
  });

  it("says in one line that nothing is open and keeps the footer", async () => {
    using _environment = install([]);
    await using app = await openApp("/map");

    await expect.element(app.getByText("No open chats")).toBeVisible();
    await expect.element(app.getByText("0 chats")).toBeVisible();
  });

  it("opens from the sidebar, Chief's chat and the command palette", async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(1600, 900);
    const chief = ThreadId.make("thread-chief");
    const mapButton = page.getByRole("button", { name: "Open map" });
    const openFromPalette = async () => {
      openCommandPalette({ query: "map" });
      await page.getByRole("option", { name: "Open map", exact: true }).click();
    };

    {
      appAtomRegistry.reset();
      using _environment = installFakeEnvironment([threadWithHistory(chief, 0)], {
        settings: { chiefThreadId: chief },
      });
      using _chief = answerRpc(WS_METHODS.chiefSubscribe, () =>
        Stream.concat(
          Stream.succeed({
            ...NO_CHIEF,
            chiefThreadId: chief,
            profile: {
              on: true,
              createdAt: "2026-12-20T09:00:00.000Z",
              maySettings: true,
              notify: "questions",
            },
          } satisfies ChiefSnapshot),
          Stream.never,
        ),
      );
      using _pools = answerRpc(WS_METHODS.accountsPoolsSubscribe, () => Stream.never);
      await using app = await openApp("/chief");
      const onMap = () => vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/map"));
      // Needs you without the hash sends an empty list back to Chief.
      const leave = () => act(() => app.router.navigate({ to: "/needs-you", hash: READY_HASH }));

      const header = () => document.querySelector<HTMLElement>("[data-chat-header]");
      await expect.poll(() => header()?.textContent).toBe("ChiefBird's-eye view");
      await page.elementLocator(header()!).getByRole("button", { name: "Open map" }).click();
      await onMap();

      await leave();
      await mapButton.click();
      await onMap();
      await expect.element(mapButton).toHaveAttribute("aria-current", "page");

      await leave();
      await openFromPalette();
      await onMap();

      await page.viewport(390, 844);
      await leave();
      await page.getByRole("button", { name: "Toggle main sidebar" }).first().click();
      await expect.element(mapButton).toBeVisible();
      await mapButton.click();
      await onMap();
      await expect
        .poll(() => document.querySelector('[data-mobile="true"]')?.checkVisibility() ?? false)
        .toBe(false);
      await page.viewport(1600, 900);
    }

    appAtomRegistry.reset();
    using _environment = install([]);
    await using app = await openApp("/needs-you");
    await openFromPalette();
    await vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/map"));
  });
});
