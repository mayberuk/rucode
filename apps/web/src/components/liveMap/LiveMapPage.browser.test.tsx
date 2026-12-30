import { type ChiefSnapshot, EnvironmentId, RunId, ThreadId, WS_METHODS } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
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
const { liveMapView } = await import("./liveMapAtoms");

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

describe("the live map", () => {
  it("draws only the changed chat's card, and marks a dropped server's chats offline", async () => {
    using rendered = vi.spyOn(chatCard as { Card: (props: MapCardProps) => ReactNode }, "Card");
    const drawn = () => [...new Set(rendered.mock.calls.map(([props]) => props.id))];
    using _environment = install(chats("near"));
    await using app = await openApp("/map");
    await using laptop = await addSecondEnvironment(
      chats("far").map((thread, index) =>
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
    onTestFinished(appAtomRegistry.subscribe(liveMapView.columns, reshaped));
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
      await expect.poll(() => header()?.textContent).toBe("Chief");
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
